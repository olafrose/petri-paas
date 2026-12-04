import type { StoredService } from "@petri/database";
import {
	type ContainerState,
	containerName,
	type DockerRuntime,
	nextContainerName,
	oldContainerName,
	type StorageMount,
	serviceContainerName,
} from "@petri/runtime";
import { type AppSettings, imageName, StepFailure } from "./app-runtime.ts";

/*
 * An app runs as one container, or, from a Compose file, as one per
 * service. A unit is one of them; the jobs that start, check and remove
 * an app go through its units in start order, so both kinds take the
 * same path.
 */

export interface Unit {
	/** Null for an app of one container. */
	service: string | null;
	container: string;
	image: string;
	/** Gets the route and the HTTP health check. */
	public: boolean;
	/** What the Compose file says about it; null for one container. */
	spec: StoredService | null;
}

/** The units of one build, in start order: the public one last of its peers. */
export function unitsOf(
	deploymentId: string,
	buildId: string,
	services: readonly StoredService[] | null,
): Unit[] {
	if (!services) {
		return [
			{
				service: null,
				container: containerName(deploymentId),
				image: imageName(deploymentId, buildId),
				public: true,
				spec: null,
			},
		];
	}
	return services.map((service) => ({
		service: service.name,
		container: serviceContainerName(deploymentId, service.name),
		image: imageName(deploymentId, buildId, service.name),
		public: service.public,
		spec: service,
	}));
}

export function publicUnit(units: readonly Unit[]): Unit {
	const unit = units.find((candidate) => candidate.public);
	if (!unit) throw new Error("an app has a public unit");
	return unit;
}

/** "the app", or "service db", for messages. */
export const unitLabel = (unit: Pick<Unit, "service">) =>
	unit.service ? `service ${unit.service}` : "the app";

export interface StartOptions {
	runtime: DockerRuntime;
	deploymentId: string;
	buildId: string;
	units: readonly Unit[];
	network: string;
	app: AppSettings;
	signal: AbortSignal;
	note: (line: string) => void;
	/** How long a service may take to become healthy or to finish. */
	timeoutMs: number;
	/** Names to give the containers instead of the units' own. */
	name?: (unit: Unit) => string;
	/**
	 * Containers that keep running as they are (services with storage, on
	 * a redeploy); the others still wait for them as `depends_on` asks.
	 */
	keep?: ReadonlySet<string>;
}

/**
 * Creates (or keeps, if current) and starts each unit's container, in
 * order: each only once the services it depends on are as its
 * `depends_on` asks (started, healthy, or finished successfully).
 * Returns the containers' ids, by container name.
 */
export async function startUnits(
	options: StartOptions,
): Promise<Map<string, string>> {
	const { runtime, units, app } = options;
	const ids = new Map<string, string>();
	const nameOf = options.name ?? ((unit: Unit) => unit.container);
	for (const unit of units) {
		for (const dependency of unit.spec?.dependsOn ?? []) {
			const target = units.find((u) => u.service === dependency.service);
			if (!target || dependency.condition === "service_started") continue;
			await waitFor(options, target, nameOf(target), dependency.condition);
		}
		const name = nameOf(unit);
		const spec = unit.spec;
		if (options.keep?.has(name)) {
			const kept = await runtime.inspectContainer(name);
			if (!kept)
				throw new StepFailure(`The container of ${unitLabel(unit)} is gone`);
			ids.set(name, kept.id);
			continue;
		}
		const { storage, fresh } = await ensureStorage(options, unit);
		const id = await runtime.createContainer({
			deploymentId: options.deploymentId,
			buildId: options.buildId,
			name,
			image: unit.image,
			network: options.network,
			// The culture's settings win over the Compose file's.
			env: { ...spec?.environment, ...app.envFor(unit.service) },
			envRevision: app.revision,
			...(spec && {
				service: spec.name,
				...(spec.command && { command: spec.command }),
				...(spec.entrypoint && { entrypoint: spec.entrypoint }),
				...(spec.healthcheck && { healthcheck: spec.healthcheck }),
				limits: { memoryBytes: spec.memoryBytes },
				storage,
			}),
		});
		// A new volume belongs to root unless the image has the directory.
		if (fresh.length > 0 && !(await runtime.runsAsRoot(unit.image))) {
			await runtime.giveToContainerUser(name, fresh);
		}
		ids.set(name, id);
		// Started again after a stop: a crash must show as a crash.
		await runtime.disableRestarts(options.deploymentId, name);
		if (spec) options.note(`Starting service ${spec.name}`);
		await runtime.startContainer(name);
	}
	return ids;
}

/**
 * The unit's volumes, created if missing (a new culture, or one whose
 * Compose file got a volume); existing ones keep their data. Returns the
 * mounts, and the paths of new volumes on disk.
 */
async function ensureStorage(options: StartOptions, unit: Unit) {
	const storage: StorageMount[] = [];
	const fresh: string[] = [];
	for (const mount of unit.spec?.storage ?? []) {
		const volume = await options.runtime.ensureVolume(
			options.deploymentId,
			mount.volume,
			mount.sizeBytes,
		);
		storage.push({ volume: volume.name, path: mount.path });
		if (!volume.created) continue;
		const size = `${Math.round(mount.sizeBytes / 1024 / 1024)} MB`;
		if (volume.kind === "disk") {
			fresh.push(mount.path);
			options.note(
				`Scratch space for ${unitLabel(unit)} at ${mount.path}: ${size} on disk`,
			);
		} else {
			options.note(
				`Scratch space for ${unitLabel(unit)} at ${mount.path}: ${size} in memory (this host's Docker volumes have no disk quotas): it counts against the service's memory and is lost when the service stops`,
			);
		}
	}
	return { storage, fresh };
}

/** Waits until the service is healthy, or has finished successfully. */
async function waitFor(
	options: StartOptions,
	unit: Unit,
	name: string,
	condition: "service_healthy" | "service_completed_successfully",
) {
	const { runtime, signal } = options;
	const label = unitLabel(unit);
	options.note(
		condition === "service_healthy"
			? `Waiting for ${label} to be healthy`
			: `Waiting for ${label} to finish`,
	);
	const deadline = Date.now() + options.timeoutMs;
	while (Date.now() < deadline) {
		signal.throwIfAborted();
		const state = await runtime.inspectContainer(name);
		if (!state) throw new StepFailure(`The container of ${label} is gone`);
		if (condition === "service_completed_successfully") {
			if (!state.running && state.status === "exited") {
				if (state.exitCode === 0) return;
				throw new StepFailure(stoppedReason(label, state));
			}
		} else {
			if (state.health === "healthy") return;
			if (state.health === null) {
				throw new StepFailure(
					`${capitalize(label)} has no healthcheck, but another service waits for it to be healthy`,
				);
			}
			if (!state.running && state.status !== "created") {
				throw new StepFailure(stoppedReason(label, state));
			}
			if (state.health === "unhealthy") {
				throw new StepFailure(`${capitalize(label)} is unhealthy`);
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 500));
	}
	throw new StepFailure(
		condition === "service_healthy"
			? `${capitalize(label)} did not become healthy in time`
			: `${capitalize(label)} did not finish in time`,
	);
}

export function stoppedReason(label: string, state: ContainerState): string {
	return state.oomKilled
		? `${capitalize(label)} was stopped for using more memory than allowed`
		: `${capitalize(label)} stopped with exit code ${state.exitCode}`;
}

const capitalize = (text: string) =>
	text.charAt(0).toUpperCase() + text.slice(1);

const isOld = (name: string) => name.endsWith(oldContainerName(""));

/**
 * A switch to a new batch (deployment-run's `switchWithGap`) holds the
 * deployment's lock throughout, so an old batch found under the lock is
 * from one the worker didn't finish: the new batch's containers go, and
 * the old ones get their names back and start again. Returns whether
 * there was one.
 */
export async function recoverInterruptedSwitch(
	runtime: DockerRuntime,
	deploymentId: string,
): Promise<boolean> {
	const containers = await runtime.containersOf(deploymentId);
	const old = containers.filter((container) => isOld(container.name));
	if (old.length === 0) return false;
	// Build ids sort by time. A service with storage that kept running
	// stays: it runs an earlier build, not the new one.
	const oldBuild = old
		.map((container) => container.buildId ?? "")
		.sort()
		.at(-1) as string;
	const next = nextContainerName(deploymentId);
	for (const container of containers) {
		if (isOld(container.name) || container.name === next) continue;
		if (container.buildId === null || container.buildId > oldBuild) {
			await runtime.removeContainerNamed(container.name);
		}
	}
	for (const container of old) {
		const name = container.name.slice(0, -oldContainerName("").length);
		await runtime.renameContainer(container.name, name);
		await runtime.startContainer(name);
	}
	return true;
}

/**
 * The containers the deployment runs now: not a new batch next to them,
 * nor an old one kept during a switch.
 */
export async function currentContainers(
	runtime: DockerRuntime,
	deploymentId: string,
) {
	const next = nextContainerName(deploymentId);
	return (await runtime.containersOf(deploymentId)).filter(
		(container) => container.name !== next && !isOld(container.name),
	);
}
