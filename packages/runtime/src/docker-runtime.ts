import { createReadStream } from "node:fs";
import { posix } from "node:path";
import { Readable } from "node:stream";
import { DockerApiError, DockerClient } from "./docker-client.ts";

/** Labels on everything petri. creates, so it can be found again. */
export const LABELS = {
	managed: "dev.petri.managed",
	deployment: "dev.petri.deployment",
	build: "dev.petri.build",
	/** The deployment's settings revision the container was created with. */
	envRevision: "dev.petri.env-revision",
	/** The Compose service it runs; absent for an app of one container. */
	service: "dev.petri.service",
} as const;

export interface ResourceLimits {
	memoryBytes: number;
	/** CPU cores, e.g. 1 or 0.5. */
	cpus: number;
	/** Maximum number of processes. */
	pids: number;
}

export const DEFAULT_LIMITS: ResourceLimits = {
	memoryBytes: 512 * 1024 * 1024,
	cpus: 1,
	pids: 256,
};

/**
 * What a running container may write to its own files (its writable
 * layer, outside storage). Docker can't enforce it without XFS quotas
 * for its storage, so the worker measures and stops the app.
 */
export const WRITABLE_LIMIT_BYTES = 1024 ** 3;

/**
 * Capabilities an app keeps. Everything else, including Docker's defaults
 * like NET_RAW, MKNOD and SYS_CHROOT, is dropped. The first four are what
 * common images (e.g. nginx) need to switch to an unprivileged user and
 * listen on port 80; KILL lets the init process (tini, running as root)
 * pass a stop signal on to an app that switched users, which otherwise
 * makes tini give up and the app die without shutting down. It reaches
 * only the container's own processes.
 */
export const KEPT_CAPABILITIES = [
	"CHOWN",
	"SETUID",
	"SETGID",
	"NET_BIND_SERVICE",
	"KILL",
] as const;

/**
 * What a container with storage keeps on top: images like PostgreSQL's
 * set up their data directory as root before switching users, which
 * needs DAC_OVERRIDE and FOWNER once the directory belongs to that user
 * (the second start on kept data). Both are among Docker's defaults, and
 * neither reaches beyond the container.
 */
export const STORAGE_CAPABILITIES = ["DAC_OVERRIDE", "FOWNER"] as const;

/**
 * Apps are the first the kernel ends when the host runs out of memory,
 * before petri.'s own services (which keep Docker's 0). Each app's own
 * limit is the usual bound; this matters when their sum is more than the
 * host has.
 */
export const OOM_SCORE_ADJ = 500;

/** A volume of the deployment, mounted into the container. */
export interface StorageMount {
	/** The volume's name (`volumeName`). */
	volume: string;
	/** Absolute, in the container. */
	path: string;
}

/**
 * Where a volume's data lives: on disk with a quota, or, on a host
 * whose Docker volumes have no quotas, in memory (counted against the
 * memory of the container that writes it, and gone when no container
 * mounts it).
 */
export type VolumeKind = "disk" | "memory";

/** A Compose `healthcheck`, as Docker runs it (durations in nanoseconds). */
export interface Healthcheck {
	test: string[];
	intervalNs?: number;
	timeoutNs?: number;
	startPeriodNs?: number;
	retries?: number;
}

export interface ContainerSpec {
	deploymentId: string;
	buildId: string;
	/**
	 * The container's name; by default the deployment's (`containerName`),
	 * or the service's (`serviceContainerName`).
	 */
	name?: string;
	/**
	 * A Compose service: the other services on the network reach it by
	 * this name.
	 */
	service?: string;
	image: string;
	/** Network from `ensureNetwork`. */
	network: string;
	env?: Record<string, string>;
	/** The revision of the deployment's settings that `env` comes from. */
	envRevision?: number;
	/** Replace the image's command or entrypoint. */
	command?: string[];
	entrypoint?: string[];
	/** Run by Docker; its result is the container's health. */
	healthcheck?: Healthcheck;
	limits?: Partial<ResourceLimits>;
	/** Volumes from `ensureVolume`. */
	storage?: StorageMount[];
}

export interface ContainerState {
	id: string;
	status:
		| "created"
		| "running"
		| "paused"
		| "restarting"
		| "removing"
		| "exited"
		| "dead";
	running: boolean;
	exitCode: number;
	oomKilled: boolean;
	error: string;
	buildId: string | null;
	/** The Compose service it runs; null for an app of one container. */
	service: string | null;
	/** Null for containers from before settings existed. */
	envRevision: number | null;
	/** The result of its `healthcheck`; null without one. */
	health: "starting" | "healthy" | "unhealthy" | null;
	/** How often Docker restarted it since it was last started. */
	restartCount: number;
	/** "no" until the app passed its health check, then "unless-stopped". */
	restartPolicy: string;
	/** IP address per network name. */
	addresses: Record<string, string>;
}

/** The host silently ignored a resource limit; the app must not run. */
export class LimitsNotEnforcedError extends Error {
	constructor(missing: string[]) {
		super(
			`Docker did not apply the ${missing.join(", ")} limit. The host kernel lacks the cgroup controller for it (on a Raspberry Pi: add "cgroup_enable=memory" to /boot/firmware/cmdline.txt and reboot).`,
		);
		this.name = "LimitsNotEnforcedError";
	}
}

interface InspectResponse {
	Id: string;
	Config: { Labels: Record<string, string> | null };
	State: {
		Status: ContainerState["status"];
		Running: boolean;
		ExitCode: number;
		OOMKilled: boolean;
		Error: string;
		Health?: { Status: "starting" | "healthy" | "unhealthy" } | null;
	};
	RestartCount: number;
	HostConfig: { RestartPolicy: { Name: string } };
	NetworkSettings: { Networks: Record<string, { IPAddress: string }> | null };
}

/** The deployment's container; other containers on its network reach it by this name. */
export const containerName = (deploymentId: string) => `petri-${deploymentId}`;
/**
 * A new version of a ready deployment, started next to the running one
 * until it passes its health check (see `renameContainer`).
 */
export const nextContainerName = (deploymentId: string) =>
	`petri-${deploymentId}-next`;
/**
 * A service of a deployment from a Compose file. Its service name is an
 * alias on the deployment's network, so services reach it as under
 * Compose (`db:5432`).
 */
export const serviceContainerName = (deploymentId: string, service: string) =>
	`petri-${deploymentId}-${service}`;
/**
 * A service's container while a new batch replaces it: stopped, and kept
 * to start again if the new one fails.
 */
export const oldContainerName = (name: string) => `${name}.old`;
/** The deployment's own network (see `ensureNetwork`). */
export const networkName = (deploymentId: string) => `petri-${deploymentId}`;
/** A volume of the deployment; `key` is unique within it. */
export const volumeName = (deploymentId: string, key: string) =>
	`petri-${deploymentId}-${key}`;

/**
 * Prefix of the host interface of every app network. The host firewall
 * (infrastructure/firewall/petri.nft) filters traffic from interfaces
 * named like this: keep the two in sync.
 */
export const APP_BRIDGE_PREFIX = "pa-";

/**
 * The host interface of the deployment's network: the prefix and the
 * last 12 hex digits of its id (the random part of a UUIDv7), within
 * Linux's 15-character limit.
 */
export const bridgeName = (deploymentId: string) =>
	`${APP_BRIDGE_PREFIX}${deploymentId.replaceAll("-", "").slice(-12)}`;

/**
 * Runs deployments as Docker containers. Every operation is safe to
 * repeat: a retried job finds what an earlier attempt created instead of
 * creating duplicates.
 *
 * The security settings of a container are fixed here and cannot be
 * changed by callers: the Docker socket proxy limits which API sections
 * the worker may use, but not what a container-create request contains.
 */
export class DockerRuntime {
	readonly #docker: DockerClient;

	constructor(dockerHost: string) {
		this.#docker = new DockerClient(dockerHost);
	}

	/** Loads an image archive (from BuildKit) and returns the image id. */
	async loadImage(archivePath: string, imageName: string): Promise<string> {
		const response = await this.#docker.stream("POST", "/images/load", {
			query: { quiet: true },
			stream: createReadStream(archivePath),
			contentType: "application/x-tar",
		});
		let output = "";
		for await (const chunk of response) output += String(chunk);
		for (const line of output.split("\n")) {
			if (!line.trim()) continue;
			const message = JSON.parse(line) as { error?: string };
			if (message.error) {
				throw new DockerApiError(
					500,
					`Loading the image failed: ${message.error}`,
				);
			}
		}
		const { body } = await this.#docker.call<{ Id: string }>(
			"GET",
			`/images/${encodeURIComponent(imageName)}/json`,
		);
		return body.Id;
	}

	async imageId(imageName: string): Promise<string> {
		const { body } = await this.#docker.call<{ Id: string }>(
			"GET",
			`/images/${encodeURIComponent(imageName)}/json`,
		);
		return body.Id;
	}

	/** TCP ports the image declares with EXPOSE, lowest first. */
	async exposedPorts(imageName: string): Promise<number[]> {
		const { body } = await this.#docker.call<{
			Config: { ExposedPorts?: Record<string, unknown> | null };
		}>("GET", `/images/${encodeURIComponent(imageName)}/json`);
		return Object.keys(body.Config.ExposedPorts ?? {})
			.filter((key) => key.endsWith("/tcp"))
			.map((key) => Number.parseInt(key, 10))
			.filter((port) => port > 0 && port < 65536)
			.sort((a, b) => a - b);
	}

	async removeImage(imageName: string): Promise<void> {
		await this.#docker.call(
			"DELETE",
			`/images/${encodeURIComponent(imageName)}`,
			{
				query: { force: true },
				accept: [404, 409],
			},
		);
	}

	/** Gives an image another tag (e.g. for a later build that keeps it). */
	async tagImage(imageName: string, newName: string): Promise<void> {
		const colon = newName.lastIndexOf(":");
		await this.#docker.call(
			"POST",
			`/images/${encodeURIComponent(imageName)}/tag`,
			{
				query: { repo: newName.slice(0, colon), tag: newName.slice(colon + 1) },
			},
		);
	}

	/** Whether the image runs as root (its USER is unset, root or 0). */
	async runsAsRoot(imageName: string): Promise<boolean> {
		const { body } = await this.#docker.call<{ Config: { User?: string } }>(
			"GET",
			`/images/${encodeURIComponent(imageName)}/json`,
		);
		const user = (body.Config.User ?? "").split(":")[0] ?? "";
		return user === "" || user === "root" || user === "0";
	}

	/** Null until a volume was created: whether volumes can have quotas. */
	#quotas: boolean | null = null;

	/**
	 * The deployment's volume `key`, of `sizeBytes`; created if missing.
	 * An existing one is kept as it is, data and size. Docker's local
	 * volumes have a size only where they are on XFS with project quotas;
	 * elsewhere the volume is in memory (`VolumeKind`).
	 */
	async ensureVolume(
		deploymentId: string,
		key: string,
		sizeBytes: number,
	): Promise<{ name: string; created: boolean; kind: VolumeKind }> {
		const name = volumeName(deploymentId, key);
		const existing = await this.#docker.call<{
			Options: Record<string, string> | null;
		}>("GET", `/volumes/${encodeURIComponent(name)}`, { accept: [404] });
		if (existing.status !== 404) {
			const kind = existing.body.Options?.type === "tmpfs" ? "memory" : "disk";
			return { name, created: false, kind };
		}
		const create = (options: Record<string, string>) =>
			this.#docker.call("POST", "/volumes/create", {
				json: {
					Name: name,
					Driver: "local",
					DriverOpts: options,
					Labels: {
						[LABELS.managed]: "true",
						[LABELS.deployment]: deploymentId,
					},
				},
			});
		if (this.#quotas !== false) {
			try {
				await create({ size: String(sizeBytes) });
				this.#quotas = true;
				return { name, created: true, kind: "disk" };
			} catch (error) {
				if (
					!(error instanceof DockerApiError) ||
					!/quota/i.test(error.message)
				) {
					throw error;
				}
				this.#quotas = false;
			}
		}
		// World-writable, as the image's user may be anyone; files belong
		// to whoever writes them.
		await create({
			type: "tmpfs",
			device: "tmpfs",
			o: `size=${sizeBytes},mode=1777`,
		});
		return { name, created: true, kind: "memory" };
	}

	/** Whether the deployment's volume `key` exists (with its data). */
	async hasVolume(deploymentId: string, key: string): Promise<boolean> {
		const { status } = await this.#docker.call(
			"GET",
			`/volumes/${encodeURIComponent(volumeName(deploymentId, key))}`,
			{ accept: [404] },
		);
		return status !== 404;
	}

	/** Removes the deployment's volumes, except those named in `keep`. */
	async removeVolumes(
		deploymentId: string,
		keep: readonly string[] = [],
	): Promise<string[]> {
		const removed: string[] = [];
		for (const volume of await this.#listVolumes([
			`${LABELS.managed}=true`,
			`${LABELS.deployment}=${deploymentId}`,
		])) {
			if (keep.includes(volume.name)) continue;
			await this.removeVolume(volume.name);
			removed.push(volume.name);
		}
		return removed;
	}

	async removeVolume(name: string): Promise<void> {
		await this.#docker.call("DELETE", `/volumes/${encodeURIComponent(name)}`, {
			accept: [404],
		});
	}

	/** Every volume petri. created (by its labels). */
	listVolumes(): Promise<ManagedResource[]> {
		return this.#listVolumes([`${LABELS.managed}=true`]);
	}

	async #listVolumes(labels: string[]): Promise<ManagedResource[]> {
		const { body } = await this.#docker.call<{
			Volumes: { Name: string; Labels: Record<string, string> | null }[] | null;
		}>("GET", "/volumes", { query: { filters: { label: labels } } });
		return (body.Volumes ?? []).flatMap((volume) => {
			const deploymentId = volume.Labels?.[LABELS.deployment];
			if (!deploymentId) return [];
			return [
				{ name: volume.Name, deploymentId, buildId: null, service: null },
			];
		});
	}

	/**
	 * Gives the mount points of new volumes to the user the container runs
	 * as (resolved by Docker in the container's own user database), so an
	 * app that doesn't run as root can write there. Docker gives a new
	 * volume the owner of the image's directory at that path, or root if
	 * the image has none. Call on a created container, before it starts.
	 */
	async giveToContainerUser(name: string, paths: string[]): Promise<void> {
		for (const path of paths) {
			await this.#docker.call(
				"PUT",
				`/containers/${encodeURIComponent(name)}/archive`,
				{
					query: { path: posix.dirname(path), copyUIDGID: true },
					stream: Readable.from([directoryTar(posix.basename(path))]),
					contentType: "application/x-tar",
				},
			);
		}
	}

	/** The deployment's own network; created if missing. */
	async ensureNetwork(deploymentId: string): Promise<string> {
		const name = networkName(deploymentId);
		const existing = await this.#docker.call(
			"GET",
			`/networks/${encodeURIComponent(name)}`,
			{ accept: [404] },
		);
		if (existing.status !== 404) return name;
		await this.#docker.call("POST", "/networks/create", {
			json: {
				Name: name,
				Driver: "bridge",
				Options: { "com.docker.network.bridge.name": bridgeName(deploymentId) },
				Labels: {
					[LABELS.managed]: "true",
					[LABELS.deployment]: deploymentId,
				},
			},
			accept: [409], // created concurrently
		});
		return name;
	}

	async removeNetwork(deploymentId: string): Promise<void> {
		await this.#docker.call(
			"DELETE",
			`/networks/${encodeURIComponent(networkName(deploymentId))}`,
			{ accept: [404] },
		);
	}

	/** Attaches another container (the worker, the edge proxy) to a network. */
	async connect(network: string, containerId: string): Promise<void> {
		await this.#docker.call(
			"POST",
			`/networks/${encodeURIComponent(network)}/connect`,
			{
				json: { Container: containerId },
				accept: [403, 409], // already connected
			},
		);
	}

	/** Detaches a container from a network; fine if it isn't attached. */
	async disconnect(network: string, containerId: string): Promise<void> {
		try {
			await this.#docker.call(
				"POST",
				`/networks/${encodeURIComponent(network)}/disconnect`,
				{ json: { Container: containerId, Force: true }, accept: [404] },
			);
		} catch (error) {
			// Docker reports "is not connected" as a 500.
			if (
				error instanceof DockerApiError &&
				/is not connected to/.test(error.message)
			) {
				return;
			}
			throw error;
		}
	}

	/** Names of the networks a container (e.g. the edge proxy) is on. */
	async networksOf(containerId: string): Promise<string[]> {
		const { body } = await this.#docker.call<{
			NetworkSettings: { Networks: Record<string, unknown> | null };
		}>("GET", `/containers/${encodeURIComponent(containerId)}/json`);
		return Object.keys(body.NetworkSettings.Networks ?? {});
	}

	/**
	 * Creates the deployment's container (or the one named in the spec), or
	 * returns the existing one if it already runs this build. A container
	 * of another build is replaced.
	 */
	async createContainer(spec: ContainerSpec): Promise<string> {
		const name =
			spec.name ??
			(spec.service
				? serviceContainerName(spec.deploymentId, spec.service)
				: containerName(spec.deploymentId));
		const existing = await this.inspectContainer(name);
		if (
			existing?.buildId === spec.buildId &&
			existing.envRevision === (spec.envRevision ?? null)
		) {
			return existing.id;
		}
		if (existing) await this.removeContainerNamed(name);

		const request = createBody(spec);
		const { body } = await this.#docker.call<{ Id: string }>(
			"POST",
			"/containers/create",
			{ query: { name }, json: request },
		);
		await this.#verifyLimits(name, request.HostConfig);
		return body.Id;
	}

	/**
	 * Docker accepts limits the kernel can't enforce and drops them with
	 * only a warning (e.g. no memory cgroup on a Raspberry Pi). Refuse to
	 * run an app without them.
	 */
	async #verifyLimits(
		name: string,
		requested: ReturnType<typeof createBody>["HostConfig"],
	) {
		const { body } = await this.#docker.call<{
			HostConfig: {
				Memory: number;
				NanoCpus: number;
				PidsLimit: number | null;
			};
		}>("GET", `/containers/${encodeURIComponent(name)}/json`);
		const missing: string[] = [];
		if (body.HostConfig.Memory !== requested.Memory) missing.push("memory");
		if (body.HostConfig.NanoCpus !== requested.NanoCpus) missing.push("CPU");
		if (body.HostConfig.PidsLimit !== requested.PidsLimit)
			missing.push("process");
		if (missing.length > 0) {
			await this.removeContainerNamed(name);
			throw new LimitsNotEnforcedError(missing);
		}
	}

	async start(deploymentId: string): Promise<void> {
		await this.startContainer(containerName(deploymentId));
	}

	async startContainer(name: string): Promise<void> {
		await this.#docker.call(
			"POST",
			`/containers/${encodeURIComponent(name)}/start`,
			{ accept: [304] }, // already running
		);
	}

	/**
	 * Restarts the app if it crashes or the host reboots. Call once the app
	 * passed its health check.
	 */
	async enableRestarts(
		deploymentId: string,
		name = containerName(deploymentId),
	): Promise<void> {
		await this.#setRestartPolicy(name, "unless-stopped");
	}

	/**
	 * Back to no restarts, before starting a stopped app again: until it
	 * passes its health check, a crash must show as a crash.
	 */
	async disableRestarts(
		deploymentId: string,
		name = containerName(deploymentId),
	): Promise<void> {
		await this.#setRestartPolicy(name, "no");
	}

	async #setRestartPolicy(name: string, policy: "no" | "unless-stopped") {
		await this.#docker.call(
			"POST",
			`/containers/${encodeURIComponent(name)}/update`,
			{ json: { RestartPolicy: { Name: policy } } },
		);
	}

	/** Stops all of the deployment's containers (each of its services). */
	async stop(deploymentId: string, timeoutSeconds = 10): Promise<void> {
		const names = new Set([
			containerName(deploymentId),
			...(await this.containersOf(deploymentId)).map((c) => c.name),
		]);
		await Promise.all(
			[...names].map((name) => this.stopContainer(name, timeoutSeconds)),
		);
	}

	async stopContainer(name: string, timeoutSeconds = 10): Promise<void> {
		await this.#docker.call(
			"POST",
			`/containers/${encodeURIComponent(name)}/stop`,
			{ query: { t: timeoutSeconds }, accept: [304, 404] },
		);
	}

	async removeContainer(deploymentId: string): Promise<void> {
		await this.removeContainerNamed(containerName(deploymentId));
	}

	/**
	 * Removes a container and its anonymous volumes (those an image
	 * declares with VOLUME, e.g. a database's data directory).
	 */
	async removeContainerNamed(name: string): Promise<void> {
		await this.#docker.call(
			"DELETE",
			`/containers/${encodeURIComponent(name)}`,
			{
				query: { force: true, v: true },
				accept: [404],
			},
		);
	}

	/** Removes every container of the deployment, whatever its name. */
	async removeContainers(deploymentId: string): Promise<void> {
		const names = new Set([
			containerName(deploymentId),
			...(await this.containersOf(deploymentId)).map((c) => c.name),
		]);
		for (const name of names) await this.removeContainerNamed(name);
	}

	/**
	 * Gives a container another name. Other containers on its network
	 * reach it by the new name from then on.
	 */
	async renameContainer(name: string, newName: string): Promise<void> {
		await this.#docker.call(
			"POST",
			`/containers/${encodeURIComponent(name)}/rename`,
			{ query: { name: newName } },
		);
	}

	/** The deployment's container, or null if there is none. */
	inspect(deploymentId: string): Promise<ContainerState | null> {
		return this.inspectContainer(containerName(deploymentId));
	}

	/** The container with this name, or null if there is none. */
	async inspectContainer(name: string): Promise<ContainerState | null> {
		const { status, body } = await this.#docker.call<InspectResponse>(
			"GET",
			`/containers/${encodeURIComponent(name)}/json`,
			{ accept: [404] },
		);
		if (status === 404) return null;
		return {
			id: body.Id,
			status: body.State.Status,
			running: body.State.Running,
			exitCode: body.State.ExitCode,
			oomKilled: body.State.OOMKilled,
			error: body.State.Error,
			buildId: body.Config.Labels?.[LABELS.build] ?? null,
			service: body.Config.Labels?.[LABELS.service] ?? null,
			envRevision: parseRevision(body.Config.Labels?.[LABELS.envRevision]),
			health: body.State.Health?.Status ?? null,
			restartCount: body.RestartCount,
			restartPolicy: body.HostConfig.RestartPolicy.Name,
			addresses: Object.fromEntries(
				Object.entries(body.NetworkSettings.Networks ?? {}).map(
					([name, info]) => [name, info.IPAddress],
				),
			),
		};
	}

	/**
	 * Every container petri. created (by its labels), running or not.
	 * Other containers on the host are never listed.
	 */
	async listContainers(): Promise<ManagedResource[]> {
		return this.#listContainers([`${LABELS.managed}=true`]);
	}

	/** The deployment's containers, running or not, by their labels. */
	containersOf(deploymentId: string): Promise<ManagedResource[]> {
		return this.#listContainers([
			`${LABELS.managed}=true`,
			`${LABELS.deployment}=${deploymentId}`,
		]);
	}

	async #listContainers(labels: string[]): Promise<ManagedResource[]> {
		const { body } = await this.#docker.call<
			{
				Names: string[];
				Labels: Record<string, string> | null;
			}[]
		>("GET", "/containers/json", {
			query: { all: true, filters: { label: labels } },
		});
		return body.flatMap((container) => {
			const deploymentId = container.Labels?.[LABELS.deployment];
			const name = container.Names[0]?.replace(/^\//, "");
			if (!deploymentId || !name) return [];
			return [
				{
					name,
					deploymentId,
					buildId: container.Labels?.[LABELS.build] ?? null,
					service: container.Labels?.[LABELS.service] ?? null,
				},
			];
		});
	}

	/**
	 * Running containers and how much each wrote to its own filesystem
	 * (its writable layer, without volumes). Docker walks the layers to
	 * count, so this takes a moment with many files.
	 */
	async writableSizes(): Promise<(ManagedResource & { bytes: number })[]> {
		const { body } = await this.#docker.call<
			{
				Names: string[];
				Labels: Record<string, string> | null;
				SizeRw?: number;
			}[]
		>("GET", "/containers/json", {
			query: {
				size: true,
				filters: { label: [`${LABELS.managed}=true`] },
			},
		});
		return body.flatMap((container) => {
			const deploymentId = container.Labels?.[LABELS.deployment];
			const name = container.Names[0]?.replace(/^\//, "");
			if (!deploymentId || !name) return [];
			return [
				{
					name,
					deploymentId,
					buildId: container.Labels?.[LABELS.build] ?? null,
					service: container.Labels?.[LABELS.service] ?? null,
					bytes: container.SizeRw ?? 0,
				},
			];
		});
	}

	/** Every network petri. created (by its labels). */
	async listNetworks(): Promise<ManagedResource[]> {
		const { body } = await this.#docker.call<
			{ Name: string; Labels: Record<string, string> | null }[]
		>("GET", "/networks", {
			query: { filters: { label: [`${LABELS.managed}=true`] } },
		});
		return body.flatMap((network) => {
			const deploymentId = network.Labels?.[LABELS.deployment];
			if (!deploymentId) return [];
			return [
				{
					name: network.Name,
					deploymentId,
					buildId: null,
					service: null,
				},
			];
		});
	}

	/**
	 * Every image of a build, by its tag: images come from BuildKit
	 * without petri.'s labels.
	 */
	async listImages(): Promise<ManagedResource[]> {
		const { body } = await this.#docker.call<{ RepoTags: string[] | null }[]>(
			"GET",
			"/images/json",
			{
				query: { filters: { reference: ["petri/*"] } },
			},
		);
		return body.flatMap((image) =>
			(image.RepoTags ?? []).flatMap((tag) => {
				const match = IMAGE_TAG.exec(tag);
				if (!match?.[1] || !match[3]) return [];
				return [
					{
						name: tag,
						deploymentId: match[1],
						buildId: match[3],
						service: match[2] ?? null,
					},
				];
			}),
		);
	}

	/** The last lines of the container's output. */
	async logs(
		deploymentId: string,
		tail = 200,
		name = containerName(deploymentId),
	): Promise<string> {
		const response = await this.#docker.stream(
			"GET",
			`/containers/${encodeURIComponent(name)}/logs`,
			{ query: { stdout: true, stderr: true, tail, timestamps: true } },
		);
		return demultiplex(Buffer.concat(await collect(response)));
	}
}

/** A container, network or image petri. created, as listed by Docker. */
export interface ManagedResource {
	/** The container's or network's name, or the image's tag. */
	name: string;
	deploymentId: string;
	/** The build it runs (containers) or was built by (images). */
	buildId: string | null;
	/** The Compose service it runs or is the image of. */
	service: string | null;
}

function parseRevision(label: string | undefined): number | null {
	if (label === undefined) return null;
	const revision = Number(label);
	return Number.isInteger(revision) ? revision : null;
}

/**
 * `petri/<deployment id>:<build id>`, or `petri/<deployment id>/<service>:
 * <build id>` for a service (see the worker's `imageName`).
 */
const IMAGE_TAG =
	/^petri\/([0-9a-f-]{36})(?:\/([a-z0-9]+(?:[-_][a-z0-9]+)*))?:([0-9a-f-]{36})$/;

/**
 * A tar archive of one empty directory: extracted with `copyUIDGID`, it
 * gives an existing directory to the container's user.
 */
export function directoryTar(name: string): Buffer {
	const header = Buffer.alloc(512);
	const field = (offset: number, length: number, value: string) =>
		header.write(value.slice(0, length), offset, "utf8");
	const octal = (offset: number, length: number, value: number) =>
		field(offset, length, `${value.toString(8).padStart(length - 1, "0")}\0`);
	field(0, 100, `${name}/`);
	octal(100, 8, 0o755);
	octal(108, 8, 0);
	octal(116, 8, 0);
	octal(124, 12, 0);
	octal(136, 12, Math.floor(Date.now() / 1000));
	field(148, 8, "        ");
	field(156, 1, "5"); // directory
	field(257, 6, "ustar\0");
	field(263, 2, "00");
	let sum = 0;
	for (const byte of header) sum += byte;
	field(148, 8, `${sum.toString(8).padStart(6, "0")}\0 `);
	// The archive ends with two empty blocks.
	return Buffer.concat([header, Buffer.alloc(1024)]);
}

/** The container-create request. The only place security settings are set. */
export function createBody(spec: ContainerSpec) {
	const limits = { ...DEFAULT_LIMITS, ...spec.limits };
	const storage = spec.storage ?? [];
	return {
		Image: spec.image,
		Env: Object.entries(spec.env ?? {}).map(
			([key, value]) => `${key}=${value}`,
		),
		...(spec.command && { Cmd: spec.command }),
		...(spec.entrypoint && { Entrypoint: spec.entrypoint }),
		...(spec.healthcheck && {
			Healthcheck: {
				Test: spec.healthcheck.test,
				Interval: spec.healthcheck.intervalNs ?? 0,
				Timeout: spec.healthcheck.timeoutNs ?? 0,
				StartPeriod: spec.healthcheck.startPeriodNs ?? 0,
				Retries: spec.healthcheck.retries ?? 0,
			},
		}),
		Labels: {
			[LABELS.managed]: "true",
			[LABELS.deployment]: spec.deploymentId,
			[LABELS.build]: spec.buildId,
			...(spec.envRevision !== undefined && {
				[LABELS.envRevision]: String(spec.envRevision),
			}),
			...(spec.service && { [LABELS.service]: spec.service }),
		},
		// The service's name on the network, as under Compose.
		...(spec.service && {
			NetworkingConfig: {
				EndpointsConfig: { [spec.network]: { Aliases: [spec.service] } },
			},
		}),
		HostConfig: {
			NetworkMode: spec.network,
			Memory: limits.memoryBytes,
			MemorySwap: limits.memoryBytes, // no swap on top
			NanoCpus: Math.round(limits.cpus * 1e9),
			PidsLimit: limits.pids,
			CapDrop: ["ALL"],
			CapAdd: [
				...KEPT_CAPABILITIES,
				...(storage.length > 0 ? STORAGE_CAPABILITIES : []),
			],
			SecurityOpt: ["no-new-privileges:true"],
			OomScoreAdj: OOM_SCORE_ADJ,
			Privileged: false,
			// No host ports, paths or devices; only the deployment's volumes.
			PublishAllPorts: false,
			PortBindings: {},
			Binds: [],
			Mounts: storage.map((mount) => ({
				Type: "volume",
				Source: mount.volume,
				Target: mount.path,
			})),
			Devices: [],
			// Reaps zombie processes; apps don't need their own init.
			Init: true,
			// No restarts until the app proved healthy (see enableRestarts):
			// otherwise a crash on start becomes an endless restart loop
			// that looks like a running app.
			RestartPolicy: { Name: "no" },
			LogConfig: {
				Type: "json-file",
				Config: { "max-size": "10m", "max-file": "3" },
			},
		},
	};
}

function collect(stream: AsyncIterable<Buffer | string>): Promise<Buffer[]> {
	return (async () => {
		const chunks: Buffer[] = [];
		for await (const chunk of stream) chunks.push(Buffer.from(chunk));
		return chunks;
	})();
}

/** Docker's log stream frames: 8-byte header (stream, size) + payload. */
function demultiplex(data: Buffer): string {
	let output = "";
	let offset = 0;
	while (offset + 8 <= data.length) {
		const size = data.readUInt32BE(offset + 4);
		output += data.subarray(offset + 8, offset + 8 + size).toString("utf8");
		offset += 8 + size;
	}
	return output;
}
