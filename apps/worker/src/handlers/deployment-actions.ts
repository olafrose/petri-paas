import { createWriteStream, type WriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
	builds,
	type Database,
	type DeploymentStatus,
	deployments,
	type Transaction,
} from "@petri/database";
import {
	changeStatus,
	DeploymentNotFoundError,
	InvalidTransitionError,
	previewUrl,
	updateStatus,
} from "@petri/deployment-core";
import type { JobHandler } from "@petri/jobs";
import {
	DEFAULT_HEALTH_TIMEOUT_MS,
	type DockerRuntime,
	networkName,
} from "@petri/runtime";
import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import type { EdgeRouting } from "../edge-routing.ts";
import { routableNow } from "../route-sync.ts";
import {
	type AppSettings,
	appSettings,
	checkHealth,
	choosePort,
	lastOutput,
	ownerMessage,
	StepFailure,
} from "./app-runtime.ts";
import { withDeploymentLock } from "./deployment-lock.ts";
import type { DeploymentRunSettings } from "./deployment-run.ts";
import { currentContainers, publicUnit, startUnits, unitsOf } from "./units.ts";

/*
 * The owner's actions on a deployment. The API sets the new status and
 * queues the job in one transaction; the job does the Docker part. Each
 * job first checks that the deployment is still in that status, so a job
 * that arrives late (the owner already started it again, or deleted it)
 * does nothing.
 */

export type DeploymentActionSettings = Pick<
	DeploymentRunSettings,
	"logsDir" | "uploadsDir" | "workerContainer" | "health" | "secrets"
>;

interface Deps {
	db: Database;
	runtime: DockerRuntime;
	edge: EdgeRouting;
	log: Logger;
	settings: DeploymentActionSettings;
}

async function findDeployment(
	db: Database | Transaction,
	deploymentId: string,
) {
	const [row] = await db
		.select()
		.from(deployments)
		.where(eq(deployments.id, deploymentId));
	return row;
}

/**
 * Takes the app off its preview hostname and stops it. Its container and
 * image are kept for starting it again.
 */
export function deploymentStopHandler(
	deps: Deps,
): JobHandler<"deployment.stop"> {
	const { db, runtime, edge } = deps;

	return async (job) => {
		const { deploymentId } = job.data;
		const log = deps.log.child({ deploymentId });
		await withDeploymentLock(db, deploymentId, async (tx) => {
			const deployment = await findDeployment(tx, deploymentId);
			if (deployment?.status !== "stopped") {
				log.info(
					{ status: deployment?.status },
					"deployment is not stopped; nothing to do",
				);
				return;
			}
			await edge.unpublish(deploymentId);
			await tx
				.update(deployments)
				.set({ routeId: null })
				.where(eq(deployments.id, deploymentId));
			// With restarts enabled ("unless-stopped"), it also stays stopped
			// when Docker or the host restarts.
			await runtime.stop(deploymentId);
			log.info("app stopped");
		});
	};
}

/**
 * Starts a stopped app again, without a rebuild, and health-checks it as
 * on its first start: deploying → health_check → ready, or failed with
 * the reason. The app's output on a failed start goes to the log of the
 * build it runs; its container is kept, stopped.
 *
 * If the settings changed since the container was created, or for a
 * restart (`recreate`, from ready), a new container from the same image
 * replaces it: settings are fixed when a container is created. An app
 * from a Compose file is all of its services, started in order.
 */
export function deploymentStartHandler(
	deps: Deps,
): JobHandler<"deployment.start"> {
	const { db, runtime, edge, settings } = deps;

	return async (job) => {
		const { deploymentId, recreate = false } = job.data;
		const log = deps.log.child({ deploymentId });
		let current: DeploymentStatus | undefined;
		let published = false;
		let app: AppSettings | undefined;
		let buildLog: WriteStream | undefined;
		const note = (line: string) => buildLog?.write(`[petri] ${line}\n`);

		try {
			const started = await withDeploymentLock(db, deploymentId, async (tx) => {
				const deployment = await findDeployment(tx, deploymentId);
				// `health_check`: an earlier attempt died during the check.
				if (
					deployment?.status !== "deploying" &&
					deployment?.status !== "health_check"
				) {
					log.info(
						{ status: deployment?.status },
						"deployment is not starting; nothing to do",
					);
					return null;
				}
				current = deployment.status;

				// The build its containers run: the latest of theirs. A service
				// with storage that kept running through a redeploy is still
				// labeled with an earlier one (build ids sort by time).
				const buildId = (await currentContainers(runtime, deploymentId))
					.flatMap((container) =>
						container.buildId ? [container.buildId] : [],
					)
					.sort()
					.at(-1);
				if (!buildId) {
					throw new StepFailure(
						"The app's container no longer exists; deploy it again",
					);
				}
				buildLog = createWriteStream(join(settings.logsDir, `${buildId}.log`), {
					flags: "a",
					mode: 0o640,
				});
				const [build] = await tx
					.select({ port: builds.port, services: builds.services })
					.from(builds)
					.where(eq(builds.id, buildId));
				const units = unitsOf(deploymentId, buildId, build?.services ?? null);
				const entry = publicUnit(units);
				for (const unit of units) {
					if (!(await runtime.inspectContainer(unit.container))) {
						throw new StepFailure(
							unit.service
								? `The container of service ${unit.service} no longer exists; deploy it again`
								: "The app's container no longer exists; deploy it again",
						);
					}
				}
				app = await appSettings(tx, settings.secrets, deploymentId);
				const revision = app.revision;
				// Containers from before settings existed ran with none.
				const changed = await Promise.all(
					units.map(async (unit) => {
						const state = await runtime.inspectContainer(unit.container);
						return (state?.envRevision ?? 0) !== revision;
					}),
				);
				// A Compose app's services start afresh from their images, with
				// the definition of the build it runs (a service kept through a
				// redeploy runs an earlier one); their storage is kept.
				const compose = units.some((unit) => unit.service);
				const fresh = recreate || compose || changed.some(Boolean);
				if (fresh) {
					note(
						recreate
							? "Restarting the app with its current settings"
							: compose
								? "Starting the services afresh from their images"
								: "The settings changed: starting new containers with them",
					);
					// A restart comes from ready: still routed to the old one.
					await edge.unpublish(deploymentId);
					for (const unit of units) {
						await runtime.removeContainerNamed(unit.container);
					}
				} else {
					note("Starting the app again");
				}
				const ids = await startUnits({
					runtime,
					deploymentId,
					buildId,
					units,
					network: await runtime.ensureNetwork(deploymentId),
					app,
					signal: job.signal,
					note,
					timeoutMs: settings.health?.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
				});
				await tx
					.update(deployments)
					.set({
						containerId: ids.get(entry.container) ?? null,
						...(fresh ? { routeId: null } : {}),
						runningEnvRevision: revision,
					})
					.where(eq(deployments.id, deploymentId));
				const port =
					build?.port ??
					(await choosePort(
						runtime,
						entry.image,
						deployment.internalPort,
						note,
					));
				if (current === "deploying") {
					const message = `Waiting for the app to answer on port ${port}`;
					await changeStatus(tx, deploymentId, "health_check", {
						message,
						expectedFrom: ["deploying"],
					});
					current = "health_check";
					note(message);
				}
				return { port, entry, units };
			});
			if (!started) return;

			const healthy = await checkHealth(
				runtime,
				settings,
				started.entry.container,
				networkName(deploymentId),
				started.port,
				job.signal,
			);
			if (!healthy.healthy) {
				const output = await lastOutput(
					runtime,
					deploymentId,
					app?.secrets ?? [],
					started.entry.container,
				);
				if (output)
					buildLog?.write(`[petri] Last output of the app:\n${output}`);
				throw new StepFailure(healthy.reason);
			}

			for (const unit of started.units) {
				await runtime.enableRestarts(deploymentId, unit.container);
			}
			// At the subdomain it has now: the owner may have moved it
			// during the health check.
			await withDeploymentLock(db, deploymentId, async (tx) => {
				const now = await routableNow(tx, deploymentId);
				if (!now) throw new DeploymentNotFoundError(deploymentId);
				published = true;
				const routeId = await edge.publish(
					now,
					started.port,
					started.entry.container,
				);
				const url = previewUrl(edge.settings.previewBaseUrl, now.subdomain);
				await changeStatus(tx, deploymentId, "ready", {
					message: `Ready at ${url}`,
					data: { url },
					expectedFrom: ["health_check"],
					updates: { routeId },
				});
			});
			note("Ready");
			log.info("deployment ready");
		} catch (error) {
			if (published) {
				// Otherwise the next route sync removes it.
				await edge
					.unpublish(deploymentId)
					.catch((err) => log.warn({ err }, "removing the route failed"));
			}
			// Failed before knowing the status: let the job retry.
			if (current === undefined) throw error;
			const now = await findDeployment(db, deploymentId);
			if (error instanceof InvalidTransitionError || now?.status !== current) {
				// Changed elsewhere, e.g. deleted by the owner. Stop quietly.
				note(`Stopped: the deployment is now "${now?.status ?? "gone"}"`);
				return;
			}

			await runtime.stop(deploymentId, 2).catch(() => {});
			const message = ownerMessage(error);
			if (!message) log.error({ err: error, step: current }, "start failed");
			const reason =
				message ?? "An internal error occurred; see the worker logs";
			note(`Failed: ${reason}`);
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
			if (buildLog) {
				const stream = buildLog;
				await new Promise((resolve) => stream.end(resolve));
			}
		}
	};
}

/**
 * Removes what a deployment ran on: its route, containers (and a new
 * version being grown next to them), network, volumes and the images of
 * all its builds. Anything already gone is skipped. Returns its builds.
 */
export async function removeApp(
	{
		runtime,
		edge,
		settings,
	}: Pick<Deps, "runtime" | "edge"> & {
		settings: Pick<DeploymentActionSettings, "workerContainer">;
	},
	tx: Transaction,
	deploymentId: string,
) {
	// Left connected if the worker died during a health check; the
	// network can't be removed while it is.
	if (settings.workerContainer) {
		await runtime
			.disconnect(networkName(deploymentId), settings.workerContainer)
			.catch(() => {});
	}
	// Also takes the edge proxy off the network, which is needed to
	// remove it.
	await edge.unpublish(deploymentId);
	// Its services, and a new version that was being grown next to it
	// (a redeploy).
	await runtime.removeContainers(deploymentId);
	await runtime.removeNetwork(deploymentId);
	// Its scratch space: gone with the culture.
	await runtime.removeVolumes(deploymentId);
	const buildRows = await tx
		.select({ id: builds.id, source: builds.source, services: builds.services })
		.from(builds)
		.where(eq(builds.deploymentId, deploymentId));
	for (const build of buildRows) {
		for (const unit of unitsOf(deploymentId, build.id, build.services)) {
			await runtime.removeImage(unit.image);
		}
	}
	return buildRows;
}

/**
 * Removes everything the deployment ran on (`removeApp`) and its
 * uploaded archives. The deployment, its builds, history and build logs
 * remain; it ends as `deleted`.
 *
 * Errors are thrown so the job is retried. A deployment job still running
 * notices the deletion and removes whatever it creates itself.
 */
export function deploymentDeleteHandler(
	deps: Deps,
): JobHandler<"deployment.delete"> {
	const { db, settings } = deps;

	return async (job) => {
		const { deploymentId } = job.data;
		const log = deps.log.child({ deploymentId });
		await withDeploymentLock(db, deploymentId, async (tx) => {
			const deployment = await findDeployment(tx, deploymentId);
			if (deployment?.status !== "deleting") {
				log.info(
					{ status: deployment?.status },
					"deployment is not being deleted; nothing to do",
				);
				return;
			}

			const buildRows = await removeApp(deps, tx, deploymentId);
			const sources = [deployment.source, ...buildRows.map((b) => b.source)];
			// Each redeploy with a new archive brought its own.
			for (const source of sources) {
				if (source?.type !== "zip") continue;
				await rm(join(settings.uploadsDir, `${source.uploadId}.zip`), {
					force: true,
				});
			}

			await changeStatus(tx, deploymentId, "deleted", {
				message: "Deleted",
				expectedFrom: ["deleting"],
				updates: { imageId: null, containerId: null, routeId: null },
			});
			log.info("deployment deleted");
		});
	};
}
