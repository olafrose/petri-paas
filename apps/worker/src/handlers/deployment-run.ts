import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, posix } from "node:path";
import {
	type BuildProvider,
	buildImage,
	chooseBuild,
	extractZip,
	fetchGitSource,
	type GitFetchOptions,
	loadCompose,
	pullImage,
} from "@petri/build-engine";
import {
	builds,
	type Database,
	type DeploymentSource,
	type DeploymentStatus,
	deployments,
	type StoredService,
} from "@petri/database";
import type { SecretBox } from "@petri/deployment-core";
import {
	changeStatus,
	DeploymentNotFoundError,
	InvalidTransitionError,
	isBuildStep,
	previewUrl,
	recordBuildEvent,
	updateStatus,
} from "@petri/deployment-core";
import type { JobHandler } from "@petri/jobs";
import {
	containerName,
	DEFAULT_HEALTH_TIMEOUT_MS,
	DockerApiError,
	type DockerRuntime,
	networkName,
	nextContainerName,
	oldContainerName,
	volumeName,
} from "@petri/runtime";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import type { Logger } from "pino";
import type { EdgeRouting, Routable } from "../edge-routing.ts";
import { routableNow } from "../route-sync.ts";
import {
	type AppSettings,
	appSettings,
	checkHealth,
	choosePort,
	type HealthSettings,
	imageName,
	lastOutput,
	ownerMessage,
	StepFailure,
} from "./app-runtime.ts";
import { withDeploymentLock } from "./deployment-lock.ts";
import { ensureFreeSpace } from "./disk.ts";
import {
	currentContainers,
	publicUnit,
	recoverInterruptedSwitch,
	startUnits,
	type Unit,
	unitLabel,
	unitsOf,
} from "./units.ts";

export interface DeploymentRunSettings extends HealthSettings {
	workspaceDir: string;
	logsDir: string;
	uploadsDir: string;
	buildkitHost: string;
	/** Client certificates for a BuildKit on another machine. */
	buildkitTlsDir?: string | undefined;
	buildctlPath: string;
	buildTimeoutMs?: number;
	/** Decrypts the apps' secret settings. */
	secrets: SecretBox;
	/**
	 * Builds are refused while one of these paths' disks has less than
	 * `minBytes` free (see ensureFreeSpace). Unset: not checked.
	 */
	freeSpace?: { paths: string[]; minBytes: number };
	/** For tests: options passed through to the Git fetch. */
	git?: Partial<GitFetchOptions>;
}

interface Deps {
	db: Database;
	runtime: DockerRuntime;
	edge: EdgeRouting;
	log: Logger;
	settings: DeploymentRunSettings;
}

type DeploymentRow = typeof deployments.$inferSelect;

/** One build of a deployment, as both ways of running it need it. */
interface Run extends Deps {
	job: Parameters<JobHandler<"deployment.run">>[0];
	deployment: DeploymentRow;
	buildId: string;
	/** What this build is built from (see `builds.source`). */
	source: DeploymentSource;
}

/** Builds that haven't ended yet. */
const UNFINISHED = ["queued", "running"] as const;

/**
 * Runs one build of a deployment: fetch → build → start → health check →
 * ready. Each step is recorded in the deployment's history.
 *
 * A deployment that isn't running (new, stopped, failed, expired) goes
 * through the build statuses from `queued`; on failure it ends as
 * `failed`. A ready one (a redeploy) stays ready: the new version is
 * built and started next to it and replaces it only once healthy.
 *
 * Either way, a failure keeps the build log and removes whatever this
 * attempt started. If the owner stops or deletes the deployment
 * meanwhile, the job notices and stops.
 */
export function deploymentRunHandler(deps: Deps): JobHandler<"deployment.run"> {
	const { db } = deps;

	return async (job) => {
		const { deploymentId, buildId } = job.data;
		const log = deps.log.child({ deploymentId, buildId });
		const [deployment] = await db
			.select()
			.from(deployments)
			.where(eq(deployments.id, deploymentId));
		if (!deployment) {
			log.info("deployment no longer exists; nothing to do");
			return;
		}
		const [build] = await db
			.select()
			.from(builds)
			.where(eq(builds.id, buildId));
		if (!build) {
			log.info("build no longer exists; nothing to do");
			return;
		}
		const run: Run = {
			...deps,
			log,
			job,
			deployment,
			buildId,
			source: build.source ?? deployment.source,
		};

		if (
			deployment.status === "ready" &&
			(UNFINISHED as readonly string[]).includes(build.status)
		) {
			await runNextToReady(run);
			return;
		}

		let status: DeploymentStatus = deployment.status;
		if (isBuildStep(status)) {
			// An earlier attempt died mid-way (worker restart). Start over.
			await updateStatus(db, deploymentId, "failed", {
				message: `The worker stopped during "${status}"; starting over`,
				expectedFrom: [status],
			});
			await updateStatus(db, deploymentId, "queued", {
				message: "Retrying",
				expectedFrom: ["failed"],
			});
			status = "queued";
		}
		if (status !== "queued") {
			log.info({ status }, "deployment is not queued; nothing to do");
			// E.g. a redeploy of a ready deployment that was stopped before
			// its job began.
			await db
				.update(builds)
				.set({ status: "cancelled", finishedAt: new Date() })
				.where(and(eq(builds.id, buildId), inArray(builds.status, UNFINISHED)));
			await removeUnusedUpload(run, deployment.source);
			return;
		}
		await runQueued(run);
	};
}

/**
 * The deployment goes through the build statuses, from `queued` to
 * `ready` or `failed`. An app it ran before (stopped, failed) is replaced
 * when the new one is created.
 */
async function runQueued(run: Run) {
	const { db, runtime, edge, deployment, buildId, log } = run;
	const deploymentId = deployment.id;
	const workspace = await openWorkspace(run);
	const { note } = workspace;
	let current: DeploymentStatus = "queued";
	const created: Created = {
		containers: false,
		network: false,
		images: [],
		route: false,
	};
	let units: Unit[] = [];
	let app: AppSettings | undefined;

	const advance = async (
		to: DeploymentStatus,
		message: string,
		extra: Parameters<typeof updateStatus>[3] = { message },
	) => {
		await updateStatus(db, deploymentId, to, {
			...extra,
			message,
			expectedFrom: [current],
		});
		current = to;
		note(message);
	};

	try {
		await advance("cloning", "Fetching source");
		await markRunning(run, workspace);
		const fetchWatch = watchStatus(db, deploymentId, "cloning", run.job.signal);
		await fetchSource(run, workspace, fetchWatch.signal).finally(
			fetchWatch.stop,
		);

		await advance("building", "Building image");
		const buildWatch = watchStatus(
			db,
			deploymentId,
			"building",
			run.job.signal,
		);
		const built = await buildFromSource(
			run,
			workspace,
			buildWatch.signal,
			await currentBuild(run),
		).finally(buildWatch.stop);
		units = built.units;

		await advance("deploying", "Starting the app");
		created.images = units;
		const { imageId, port } = await loadImages(run, workspace, built);
		const network = await runtime.ensureNetwork(deploymentId);
		created.network = true;
		app = await appSettings(db, run.settings.secrets, deploymentId);
		created.containers = true;
		await removeOtherContainers(run, units);
		const ids = await startUnits({
			runtime,
			deploymentId,
			buildId,
			units,
			network,
			app,
			signal: run.job.signal,
			note,
			timeoutMs: healthTimeout(run),
		});
		const entry = publicUnit(units);

		await advance(
			"health_check",
			`Waiting for the app to answer on port ${port}`,
			{
				message: "",
				updates: {
					imageId,
					containerId: ids.get(entry.container) ?? null,
					runningEnvRevision: app.revision,
				},
			},
		);
		const healthy = await checkHealth(
			runtime,
			run.settings,
			entry.container,
			network,
			port,
			run.job.signal,
		);
		if (!healthy.healthy) throw new StepFailure(healthy.reason);

		// Routed only now: a broken app is never reachable. Under the
		// deployment's lock, at the subdomain it has now: the owner may
		// have moved it meanwhile.
		for (const unit of units) {
			await runtime.enableRestarts(deploymentId, unit.container);
		}
		const url = await withDeploymentLock(db, deploymentId, async (tx) => {
			const now = await routableNow(tx, deploymentId);
			if (!now) throw new DeploymentNotFoundError(deploymentId);
			created.route = true;
			const routeId = await edge.publish(now, port, entry.container);
			const url = previewUrl(edge.settings.previewBaseUrl, now.subdomain);
			await changeStatus(tx, deploymentId, "ready", {
				message: `Ready at ${url}`,
				data: { url },
				expectedFrom: [current],
				updates: { routeId, source: run.source },
			});
			return url;
		});
		current = "ready";
		note(`Ready at ${url}`);
		await db
			.update(builds)
			.set({ status: "succeeded", finishedAt: new Date(), imageId })
			.where(eq(builds.id, buildId));
		await removeOldVersions(run, units);
		log.info("deployment ready");
	} catch (error) {
		if (created.containers && app) {
			await noteOutput(run, units, app.secrets, note);
		}
		await removeCreated(run, created);

		const [now] = await db
			.select({ status: deployments.status })
			.from(deployments)
			.where(eq(deployments.id, deploymentId));
		const changedElsewhere =
			error instanceof InvalidTransitionError ||
			(now !== undefined && now.status !== current);
		if (changedElsewhere) {
			// Changed elsewhere, e.g. deleted by the owner. Stop quietly.
			note(`Stopped: the deployment is now "${now?.status ?? "gone"}"`);
			await finishBuild(run, { status: "cancelled" });
			return;
		}

		const reason = failureReason(run, error, current);
		note(`Failed: ${reason}`);
		await finishBuild(run, { status: "failed", errorMessage: reason });
		try {
			await updateStatus(db, deploymentId, "failed", {
				message: reason,
				data: { step: current },
				expectedFrom: [current],
			});
		} catch (statusError) {
			if (!(statusError instanceof InvalidTransitionError)) throw statusError;
		}
	} finally {
		await workspace.close();
	}
}

/**
 * A redeploy of a ready deployment: it stays ready, and the old version
 * keeps answering while the new one is built.
 *
 * An app of one container is started next to the old one on its network
 * (`nextContainerName`). Once the new app passes its health check, the
 * route switches to it and the old app is removed; the new one then
 * takes the deployment's container name. A failure removes only the new
 * app.
 *
 * Services of a Compose app reach each other by name, which can't point
 * to two batches at once: the old batch is stopped for the switch (see
 * `switchWithGap`), so the app doesn't answer for the seconds the new
 * one takes to start.
 *
 * The steps go to the history without changing the status.
 */
async function runNextToReady(run: Run) {
	const { db, runtime, edge, settings, deployment, buildId, log } = run;
	const deploymentId = deployment.id;
	const next = nextContainerName(deploymentId);
	const network = networkName(deploymentId);
	const workspace = await openWorkspace(run);
	const { note } = workspace;
	// Stopping or deleting the deployment cancels the new version.
	const watch = watchStatus(db, deploymentId, "ready", run.job.signal);
	const previous = await currentBuild(run);
	let step: DeploymentStatus = "cloning";
	const created = { images: [] as Unit[], container: false };
	let routedToNext = false;
	let oldRemoved = false;
	/** The deployment as the switch routed it. */
	let routed: Routable = deployment;
	let app: AppSettings | undefined;

	const record = async (
		message: string,
		data: Record<string, unknown> = {},
	) => {
		note(message);
		await recordBuildEvent(db, deploymentId, {
			message,
			data: { buildId, ...data },
		});
	};

	try {
		await markRunning(run, workspace);
		await record("Growing a new batch; the current one keeps answering");
		await record("New batch: fetching source", { step });
		await fetchSource(run, workspace, watch.signal);

		step = "building";
		await record("New batch: building image", { step });
		const built = await buildFromSource(
			run,
			workspace,
			watch.signal,
			previous,
			{
				keep: true,
			},
		);

		step = "deploying";
		created.images = built.units;
		const { imageId, port } = await loadImages(run, workspace, built);
		app = await appSettings(db, settings.secrets, deploymentId);
		if (built.services || previous?.services) {
			watch.stop();
			await switchWithGap(run, workspace, {
				built,
				previous,
				imageId,
				port,
				app,
				record,
				onSwitched: () => {
					oldRemoved = true;
				},
			});
			note("Ready with the new batch");
			await removeOldVersions(run, built.units);
			log.info("redeployed");
			return;
		}

		await record("New batch: starting the app", { step });
		const [unit] = built.units;
		if (!unit) throw new Error("an app has a unit");
		// The network exists while the deployment is ready; if it was
		// deleted meanwhile, creating the container fails, as it should.
		await runtime.createContainer({
			deploymentId,
			buildId,
			name: next,
			image: unit.image,
			network,
			env: app.envFor(null),
			envRevision: app.revision,
		});
		created.container = true;
		await runtime.startContainer(next);

		step = "health_check";
		await record(`New batch: waiting for the app to answer on port ${port}`, {
			step,
		});
		const healthy = await checkHealth(
			runtime,
			settings,
			next,
			network,
			port,
			watch.signal,
		);
		if (!healthy.healthy) {
			const output = await lastOutput(runtime, deploymentId, app.secrets, next);
			if (output) note(`Last output of the app:\n${output}`);
			throw new StepFailure(healthy.reason);
		}
		watch.stop();

		// The switch, holding the deployment's lock: a stop, start or
		// delete, a move to another subdomain, and the route sync wait
		// for it. Routed at the subdomain it has now.
		await withDeploymentLock(db, deploymentId, async (tx) => {
			const now = await routableNow(tx, deploymentId);
			if (now?.status !== "ready") throw new Cancelled();
			routed = now;
			const url = previewUrl(edge.settings.previewBaseUrl, now.subdomain);

			await runtime.enableRestarts(deploymentId, next);
			routedToNext = true;
			await edge.publish(now, port, next);
			await runtime.removeContainer(deploymentId);
			oldRemoved = true;
			await runtime.renameContainer(next, containerName(deploymentId));
			const routeId = await edge.publish(now, port);
			routedToNext = false;

			const container = await runtime.inspect(deploymentId);
			await tx
				.update(builds)
				.set({ status: "succeeded", finishedAt: new Date(), imageId })
				.where(eq(builds.id, buildId));
			await tx
				.update(deployments)
				.set({
					source: run.source,
					imageId,
					containerId: container?.id ?? null,
					runningEnvRevision: app?.revision ?? null,
					routeId,
				})
				.where(eq(deployments.id, deploymentId));
			await recordBuildEvent(tx, deploymentId, {
				message: `Ready at ${url} with the new batch`,
				data: { buildId, url },
			});
		});
		note("Ready with the new batch");
		await removeOldVersions(run, built.units);
		log.info("redeployed");
	} catch (error) {
		if (oldRemoved || error instanceof RestoreFailed) {
			// Rare: Docker failed between removing the old app and naming
			// the new one, or starting the old batch again. Rather than
			// guess what runs, start clean.
			await switchFailed(run, workspace, created.images, error);
			return;
		}
		if (routedToNext && previous?.port) {
			await edge
				.publish(routed, previous.port)
				.catch((err) => log.warn({ err }, "restoring the route failed"));
		}
		if (created.container) {
			await runtime
				.removeContainerNamed(next)
				.catch((err) => log.warn({ err }, "removing the new app failed"));
		}
		for (const unit of created.images) {
			await runtime
				.removeImage(unit.image)
				.catch((err) => log.warn({ err }, "removing the new image failed"));
		}

		const [now] = await db
			.select({ status: deployments.status })
			.from(deployments)
			.where(eq(deployments.id, deploymentId));
		if (error instanceof Cancelled || now?.status !== "ready") {
			const status = now?.status ?? "gone";
			note(`Stopped: the deployment is now "${status}"`);
			await finishBuild(run, { status: "cancelled" });
			await recordBuildEvent(db, deploymentId, {
				message: `New batch cancelled: the culture is now ${status}`,
				data: { buildId },
			});
			return;
		}

		const reason = failureReason(run, error, step);
		note(`Failed: ${reason}`);
		await finishBuild(run, { status: "failed", errorMessage: reason });
		await recordBuildEvent(db, deploymentId, {
			message: `New batch failed: ${reason}. The current one keeps answering`,
			data: { buildId, step, failed: true },
		});
	} finally {
		watch.stop();
		await workspace.close();
	}
}

/**
 * Replaces the running batch with the new one, holding the deployment's
 * lock throughout: the old containers are stopped and kept under another
 * name (`oldContainerName`), the new ones started under the services'
 * names. Once the public one answers, the old ones are removed. If it
 * doesn't, the new ones are removed and the old ones started again; the
 * error is thrown on.
 */
async function switchWithGap(
	run: Run,
	workspace: Workspace,
	options: {
		built: Built;
		previous: CurrentBuild | null;
		imageId: string;
		port: number;
		app: AppSettings;
		record: (message: string, data?: Record<string, unknown>) => Promise<void>;
		/** The new batch answers; the old one is about to go. */
		onSwitched: () => void;
	},
) {
	const { db, runtime, edge, settings, deployment, buildId } = run;
	const { built, previous, imageId, port, app, record } = options;
	const deploymentId = deployment.id;
	const network = networkName(deploymentId);
	const { note } = workspace;
	const units = built.units;
	const entry = publicUnit(units);

	await withDeploymentLock(db, deploymentId, async (tx) => {
		const now = await routableNow(tx, deploymentId);
		if (now?.status !== "ready") throw new Cancelled();
		// A switch the worker didn't finish (a retried job).
		await recoverInterruptedSwitch(runtime, deploymentId);
		await record(
			"New batch: replacing the current one; the culture doesn't answer until the new one does",
			{ step: "deploying" },
		);
		// Services with storage that keep running stay out of the switch.
		const old = (await currentContainers(runtime, deploymentId)).filter(
			(container) => !built.kept.has(container.name),
		);
		for (const container of old) {
			await runtime.stopContainer(container.name);
			await runtime.renameContainer(
				container.name,
				oldContainerName(container.name),
			);
		}

		let routeId: string;
		let containerId: string | null;
		try {
			const ids = await startUnits({
				runtime,
				deploymentId,
				buildId,
				units,
				network,
				app,
				signal: run.job.signal,
				note,
				timeoutMs: healthTimeout(run),
				keep: built.kept,
			});
			await record(`New batch: waiting for the app to answer on port ${port}`, {
				step: "health_check",
			});
			const healthy = await checkHealth(
				runtime,
				settings,
				entry.container,
				network,
				port,
				run.job.signal,
			);
			if (!healthy.healthy) throw new StepFailure(healthy.reason);
			for (const unit of units) {
				if (built.kept.has(unit.container)) continue;
				await runtime.enableRestarts(deploymentId, unit.container);
			}
			routeId = await edge.publish(now, port, entry.container);
			containerId = ids.get(entry.container) ?? null;
		} catch (error) {
			await noteOutput(run, units, app.secrets, note);
			for (const unit of units) {
				if (built.kept.has(unit.container)) continue;
				await runtime.removeContainerNamed(unit.container);
			}
			await restoreOld(run, old, previous, now).catch((restoreError) => {
				throw new RestoreFailed(restoreError);
			});
			throw error;
		}
		options.onSwitched();
		for (const container of old) {
			await runtime.removeContainerNamed(oldContainerName(container.name));
		}

		const url = previewUrl(edge.settings.previewBaseUrl, now.subdomain);
		await tx
			.update(builds)
			.set({ status: "succeeded", finishedAt: new Date(), imageId })
			.where(eq(builds.id, buildId));
		await tx
			.update(deployments)
			.set({
				source: run.source,
				imageId,
				containerId,
				runningEnvRevision: app.revision,
				routeId,
			})
			.where(eq(deployments.id, deploymentId));
		await recordBuildEvent(tx, deploymentId, {
			message: `Ready at ${url} with the new batch`,
			data: { buildId, url },
		});
	});
}

/** Starts the old batch again, under its own names, and routes to it. */
async function restoreOld(
	run: Run,
	old: { name: string }[],
	previous: CurrentBuild | null,
	routable: Routable,
) {
	const { runtime, edge, deployment } = run;
	// Dependencies first, as they were started.
	const order = previous
		? unitsOf(deployment.id, previous.id, previous.services).map(
				(unit) => unit.container,
			)
		: [];
	const rank = (name: string) =>
		order.includes(name) ? order.indexOf(name) : order.length;
	const sorted = [...old].sort((a, b) => rank(a.name) - rank(b.name));
	for (const container of sorted) {
		await runtime.renameContainer(
			oldContainerName(container.name),
			container.name,
		);
		await runtime.startContainer(container.name);
	}
	if (previous?.port) {
		const entry = previous.services
			? publicUnit(unitsOf(deployment.id, previous.id, previous.services))
			: null;
		await edge.publish(routable, previous.port, entry?.container);
	}
}

/** Starting the old batch again failed: the culture fails. */
class RestoreFailed extends Error {
	constructor(cause: unknown) {
		super("Starting the current batch again failed", { cause });
	}
}

/** The deployment changed status while its new version was being built. */
class Cancelled extends Error {}

/**
 * The old app is gone and the new one may be half switched: remove both
 * and fail the deployment, so the owner can redeploy from a clean state.
 */
async function switchFailed(
	run: Run,
	workspace: Workspace,
	images: Unit[],
	error: unknown,
) {
	const { db, runtime, edge, deployment, log } = run;
	const deploymentId = deployment.id;
	log.error({ err: error }, "switching to the new version failed");
	await edge.unpublish(deploymentId).catch(() => {});
	await runtime.removeContainers(deploymentId).catch(() => {});
	for (const unit of images) {
		await runtime.removeImage(unit.image).catch(() => {});
	}
	const reason = "Switching to the new batch failed; see the worker logs";
	workspace.note(`Failed: ${reason}`);
	await finishBuild(run, { status: "failed", errorMessage: reason });
	try {
		await updateStatus(db, deploymentId, "failed", {
			message: reason,
			data: { step: "deploying", buildId: run.buildId },
			expectedFrom: ["ready"],
			updates: { routeId: null, containerId: null, imageId: null },
		});
	} catch (statusError) {
		if (!(statusError instanceof InvalidTransitionError)) throw statusError;
	}
}

interface Workspace {
	source: string;
	/** Image archives from BuildKit go here. */
	dir: string;
	logPath: string;
	note: (line: string) => void;
	write: (text: string) => void;
	close: () => Promise<void>;
}

/** A fresh directory for the build and its log, opened for appending. */
async function openWorkspace(run: Run): Promise<Workspace> {
	const { settings, buildId } = run;
	const workspace = join(settings.workspaceDir, buildId);
	const source = join(workspace, "source");
	const logPath = join(settings.logsDir, `${buildId}.log`);
	await rm(workspace, { recursive: true, force: true });
	await mkdir(source, { recursive: true });
	await mkdir(settings.logsDir, { recursive: true });
	const buildLog = createWriteStream(logPath, { flags: "a", mode: 0o640 });
	return {
		source,
		dir: workspace,
		logPath,
		note: (line) => buildLog.write(`[petri] ${line}\n`),
		write: (text) => buildLog.write(text),
		close: async () => {
			await new Promise((resolve) => buildLog.end(resolve));
			await rm(workspace, { recursive: true, force: true });
		},
	};
}

/** Where BuildKit writes the unit's image. */
const archiveOf = (workspace: Workspace, unit: Unit) =>
	join(workspace.dir, unit.service ? `image-${unit.service}.tar` : "image.tar");

async function markRunning(run: Run, workspace: Workspace) {
	await run.db
		.update(builds)
		.set({
			status: "running",
			startedAt: new Date(),
			logPath: workspace.logPath,
		})
		.where(eq(builds.id, run.buildId));
}

async function fetchSource(
	run: Run,
	workspace: Workspace,
	signal: AbortSignal,
) {
	const { db, source, settings, buildId } = run;
	if (settings.freeSpace) {
		await ensureFreeSpace(
			settings.freeSpace.paths,
			settings.freeSpace.minBytes,
		);
	}
	if (source.type === "git") {
		const { commit } = await fetchGitSource({
			repository: source.repository,
			ref: source.ref,
			destination: workspace.source,
			signal,
			onOutput: workspace.note,
			...settings.git,
		});
		await db.update(builds).set({ commit }).where(eq(builds.id, buildId));
		workspace.note(`Fetched ${source.ref} at ${commit}`);
	} else {
		const archive = join(settings.uploadsDir, `${source.uploadId}.zip`);
		const { files } = await extractZip(archive, workspace.source);
		workspace.note(`Extracted ${files} files`);
	}
}

/** What a build produced: the images of its units. */
interface Built {
	units: Unit[];
	/** The Compose app's services; null for an app of one container. */
	services: StoredService[] | null;
	/** The public service's port, from the Compose file's `x-petri`. */
	port?: number;
	/**
	 * Containers of services with storage that keep running through a
	 * redeploy; their images are the current ones, under this build's tag.
	 */
	kept: Set<string>;
}

/**
 * Builds the image, or for a Compose file each service's image (or pulls
 * it), one after another: each under the build limits.
 *
 * A pulled service with storage (a database) can't change its image on
 * its data: that is refused while the data exists. With `keep` (a
 * redeploy of a ready culture), such a service whose image is the same
 * keeps running as it is: two of them on one volume would corrupt it.
 */
async function buildFromSource(
	run: Run,
	workspace: Workspace,
	signal: AbortSignal,
	previous: CurrentBuild | null,
	{ keep = false }: { keep?: boolean } = {},
): Promise<Built> {
	const { db, settings, deployment, source, buildId } = run;
	const options = deployment.buildOptions;
	const common = {
		buildkitHost: settings.buildkitHost,
		buildkitTlsDir: settings.buildkitTlsDir,
		buildctlPath: settings.buildctlPath,
		signal,
		...(settings.buildTimeoutMs && { timeoutMs: settings.buildTimeoutMs }),
		onLog: (line: string) => workspace.write(`${line}\n`),
	};
	let provider: BuildProvider | null = null;
	try {
		const { context, choice } = await chooseBuild({
			sourceDir: workspace.source,
			directory: source.directory,
			strategy: options.strategy,
			composeFile: options.compose,
		});
		workspace.note(choice.reason);
		provider = choice.provider;

		if (choice.provider !== "compose" || !choice.composeFile) {
			const units = unitsOf(deployment.id, buildId, null);
			const [unit] = units;
			if (!unit) throw new Error("an app has a unit");
			await buildImage({
				...common,
				sourceDir: workspace.source,
				directory: source.directory,
				imageName: unit.image,
				outputFile: archiveOf(workspace, unit),
				strategy:
					choice.provider === "dockerfile" ? "dockerfile" : "buildpacks",
				buildArgs: options.args,
				port: deployment.internalPort ?? undefined,
			});
			return { units, services: null, kept: new Set() };
		}

		const compose = await loadCompose(context, choice.composeFile);
		for (const line of compose.notes) workspace.note(line);
		const services: StoredService[] = compose.services.map((service) => ({
			name: service.name,
			public: service.public,
			image: service.image ?? null,
			...(service.command && { command: service.command }),
			...(service.entrypoint && { entrypoint: service.entrypoint }),
			environment: service.environment,
			dependsOn: service.dependsOn,
			...(service.healthcheck && { healthcheck: service.healthcheck }),
			memoryBytes: service.memoryBytes,
			...(service.storage.length > 0 && { storage: service.storage }),
		}));
		await db.update(builds).set({ services }).where(eq(builds.id, buildId));
		const units = unitsOf(deployment.id, buildId, services);
		const kept = await keptServices(run, services, previous, keep);

		// The Compose file's paths are relative to its directory.
		const composeDir = posix.join(
			source.directory ?? "",
			posix.dirname(choice.composeFile),
		);
		for (const service of compose.services) {
			const unit = units.find((u) => u.service === service.name);
			if (!unit) throw new Error("a service has a unit");
			if (service.build) {
				workspace.note(`Building service ${service.name}`);
				await buildImage({
					...common,
					sourceDir: workspace.source,
					directory: posix.join(composeDir, service.build.context),
					dockerfile: service.build.dockerfile,
					target: service.build.target,
					imageName: unit.image,
					outputFile: archiveOf(workspace, unit),
					// The culture's build arguments apply to every service.
					buildArgs: { ...service.build.args, ...options.args },
				});
			} else if (kept.has(unit.container) && previous) {
				workspace.note(
					`Service ${service.name} keeps running with its data (storage); ${service.image} isn't pulled again`,
				);
				await run.runtime.tagImage(
					imageName(deployment.id, previous.id, service.name),
					unit.image,
				);
			} else if (service.image) {
				workspace.note(`Pulling ${service.image} for service ${service.name}`);
				await pullImage({
					...common,
					image: service.image,
					imageName: unit.image,
					outputFile: archiveOf(workspace, unit),
				});
			}
		}
		return {
			units,
			services,
			...(compose.port !== undefined && { port: compose.port }),
			kept,
		};
	} finally {
		// Also for a failed build: it says what failed.
		if (provider) {
			await db.update(builds).set({ provider }).where(eq(builds.id, buildId));
		}
	}
}

/**
 * The containers of pulled services with storage that keep running
 * (with `keep`); refuses a new image for one whose data exists.
 */
async function keptServices(
	run: Run,
	services: StoredService[],
	previous: CurrentBuild | null,
	keep: boolean,
): Promise<Set<string>> {
	const { runtime, deployment } = run;
	const kept = new Set<string>();
	const units = unitsOf(deployment.id, run.buildId, services);
	for (const service of services) {
		const before = previous?.services?.find((s) => s.name === service.name);
		if (!service.image || !service.storage || !before?.image) continue;
		const withData = await Promise.all(
			service.storage.map((mount) =>
				runtime.hasVolume(deployment.id, mount.volume),
			),
		);
		if (!withData.some(Boolean)) continue;
		if (before.image !== service.image) {
			throw new StepFailure(
				`Service ${service.name} keeps its data in storage, made by ${before.image}; it can't run ${service.image} on that data. To change its image, delete the culture and grow it again`,
			);
		}
		const container = units.find((u) => u.service === service.name)?.container;
		if (!keep || !container) continue;
		// Its container may be from an earlier build still, kept then too.
		if ((await runtime.inspectContainer(container))?.running) {
			kept.add(container);
		}
	}
	return kept;
}

/**
 * Loads the built images into Docker and finds the app's port. Returns
 * the public unit's image id.
 */
async function loadImages(run: Run, workspace: Workspace, built: Built) {
	const { db, runtime, deployment, buildId } = run;
	let imageId = "";
	for (const unit of built.units) {
		if (built.kept.has(unit.container)) {
			if (unit.public) imageId = await runtime.imageId(unit.image);
			continue;
		}
		const archive = archiveOf(workspace, unit);
		const id = await runtime.loadImage(archive, unit.image);
		await rm(archive, { force: true });
		if (unit.public) imageId = id;
	}
	const port = await choosePort(
		runtime,
		publicUnit(built.units).image,
		built.port ?? deployment.internalPort,
		workspace.note,
	);
	await db.update(builds).set({ port }).where(eq(builds.id, buildId));
	return { imageId, port };
}

/** The build the deployment runs, to go back to it. */
interface CurrentBuild {
	id: string;
	port: number | null;
	services: StoredService[] | null;
}

/** The latest live build: the version that answers now. */
async function currentBuild(run: Run): Promise<CurrentBuild | null> {
	const [build] = await run.db
		.select({ id: builds.id, port: builds.port, services: builds.services })
		.from(builds)
		.where(
			and(
				eq(builds.deploymentId, run.deployment.id),
				eq(builds.status, "succeeded"),
			),
		)
		.orderBy(desc(builds.createdAt), desc(builds.id))
		.limit(1);
	if (!build) return null;
	return { ...build, port: build.port ?? run.deployment.internalPort };
}

/** How long a service may take to become healthy (`depends_on`). */
const healthTimeout = (run: Run) =>
	run.settings.health?.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;

/**
 * Containers of an earlier build that the new one doesn't replace by
 * name (e.g. a service that is gone, or the one container of an app that
 * now has several): the deployment isn't running, so they go.
 */
async function removeOtherContainers(run: Run, units: Unit[]) {
	const names = new Set(units.map((unit) => unit.container));
	for (const container of await run.runtime.containersOf(run.deployment.id)) {
		if (names.has(container.name)) continue;
		await run.runtime.removeContainerNamed(container.name);
	}
}

/**
 * The last output of the public unit, and of any service that stopped:
 * what tells the owner why the app didn't start.
 */
async function noteOutput(
	run: Run,
	units: Unit[],
	secrets: readonly string[],
	note: (line: string) => void,
) {
	for (const unit of units) {
		if (!unit.public) {
			const state = await run.runtime
				.inspectContainer(unit.container)
				.catch(() => null);
			if (!state || state.running || state.status === "created") continue;
		}
		const output = await lastOutput(
			run.runtime,
			run.deployment.id,
			secrets,
			unit.container,
		);
		if (output) note(`Last output of ${unitLabel(unit)}:\n${output}`);
	}
}

async function finishBuild(
	run: Run,
	result: { status: "failed" | "cancelled"; errorMessage?: string },
) {
	await run.db
		.update(builds)
		.set({ ...result, finishedAt: new Date() })
		.where(eq(builds.id, run.buildId));
	await removeUnusedUpload(run, run.deployment.source);
}

function failureReason(run: Run, error: unknown, step: DeploymentStatus) {
	const message = ownerMessage(error);
	if (!message) run.log.error({ err: error, step }, "deployment step failed");
	return message ?? "An internal error occurred; see the worker logs";
}

/**
 * The new version is live: the images of earlier builds, volumes its
 * units no longer use, and an archive it replaced are no longer needed.
 */
async function removeOldVersions(run: Run, units: readonly Unit[]) {
	const { db, runtime, deployment, buildId, log } = run;
	try {
		const older = await db
			.select({ id: builds.id, services: builds.services })
			.from(builds)
			.where(
				and(
					eq(builds.deploymentId, deployment.id),
					eq(builds.status, "succeeded"),
					ne(builds.id, buildId),
				),
			);
		for (const build of older) {
			for (const unit of unitsOf(deployment.id, build.id, build.services)) {
				await runtime.removeImage(unit.image);
			}
		}
		const removed = await runtime.removeVolumes(
			deployment.id,
			units.flatMap((unit) =>
				(unit.spec?.storage ?? []).map((mount) =>
					volumeName(deployment.id, mount.volume),
				),
			),
		);
		if (removed.length > 0) {
			log.info({ volumes: removed }, "removed volumes no longer used");
		}
		await removeUnusedUpload(run, run.source, deployment.source);
	} catch (error) {
		// The reconciliation job (reconcile.ts) removes leftovers.
		log.warn({ err: error }, "removing the old version failed");
	}
}

/**
 * Removes the archive of `unused` unless it is the one `kept` (by
 * default: this build's archive, unless the deployment still uses it).
 */
async function removeUnusedUpload(
	run: Run,
	kept: DeploymentSource,
	unused: DeploymentSource = run.source,
) {
	if (unused.type !== "zip") return;
	if (kept.type === "zip" && kept.uploadId === unused.uploadId) return;
	await rm(join(run.settings.uploadsDir, `${unused.uploadId}.zip`), {
		force: true,
	});
}

/**
 * Aborts when the deployment leaves the given status (e.g. the owner
 * deleted it), so a long fetch or build stops early instead of running to
 * the end. Call `stop()` when the step is done.
 */
function watchStatus(
	db: Database,
	deploymentId: string,
	expected: DeploymentStatus,
	parent: AbortSignal,
	intervalMs = 2000,
) {
	const controller = new AbortController();
	const timer = setInterval(async () => {
		const [row] = await db
			.select({ status: deployments.status })
			.from(deployments)
			.where(eq(deployments.id, deploymentId))
			.catch(() => []);
		if (row && row.status !== expected) controller.abort();
	}, intervalMs);
	return {
		signal: AbortSignal.any([parent, controller.signal]),
		stop: () => clearInterval(timer),
	};
}

/** What this attempt created, so a failure removes exactly that. */
interface Created {
	containers: boolean;
	network: boolean;
	/** The units whose images were built. */
	images: Unit[];
	route: boolean;
}

async function removeCreated(run: Run, created: Created) {
	const { runtime, edge, deployment, log } = run;
	try {
		// First: the edge proxy on the network keeps it from being removed.
		if (created.route) await edge.unpublish(deployment.id);
		if (created.containers) await runtime.removeContainers(deployment.id);
		if (created.network) await runtime.removeNetwork(deployment.id);
		for (const unit of created.images) await runtime.removeImage(unit.image);
	} catch (error) {
		// The reconciliation job (reconcile.ts) removes leftovers.
		log.warn(
			{ err: error instanceof DockerApiError ? error.message : error },
			"cleanup failed",
		);
	}
}
