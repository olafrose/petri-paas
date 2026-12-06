import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildImage } from "@petri/build-engine";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
	vi,
} from "vitest";
import { DockerApiError, DockerClient } from "./docker-client.ts";
import {
	bridgeName,
	createBody,
	DockerRuntime,
	KEPT_CAPABILITIES,
	OOM_SCORE_ADJ,
	STORAGE_CAPABILITIES,
} from "./docker-runtime.ts";

// Both started by `pnpm dev:infra` (and in CI).
const dockerHost = process.env.DOCKER_PROXY_HOST ?? "tcp://127.0.0.1:2375";
const buildkitHost = process.env.BUILDKIT_HOST ?? "tcp://127.0.0.1:1234";
const localBuildctl = new URL("../../../.tools/bin/buildctl", import.meta.url)
	.pathname;
const buildctlPath =
	process.env.BUILDCTL_PATH ??
	(existsSync(localBuildctl) ? localBuildctl : "buildctl");

const runtime = new DockerRuntime(dockerHost);
const docker = new DockerClient(dockerHost);
const workDir = mkdtempSync(join(tmpdir(), "petri-runtime-"));
const created: string[] = [];
const images: Record<
	"web" | "crash" | "user",
	{ name: string; archive: string }
> = {
	user: {
		name: `petri-test/user:${randomUUID()}`,
		archive: join(workDir, "user.tar"),
	},
	web: {
		name: `petri-test/web:${randomUUID()}`,
		archive: join(workDir, "web.tar"),
	},
	crash: {
		name: `petri-test/crash:${randomUUID()}`,
		archive: join(workDir, "crash.tar"),
	},
};

async function build(kind: keyof typeof images, dockerfile: string) {
	const source = join(workDir, kind);
	rmSync(source, { recursive: true, force: true });
	mkdirSync(source);
	writeFileSync(join(source, "Dockerfile"), dockerfile);
	await buildImage({
		sourceDir: source,
		imageName: images[kind].name,
		outputFile: images[kind].archive,
		buildkitHost,
		buildctlPath,
	});
}

beforeAll(async () => {
	await build(
		"web",
		[
			"FROM busybox:1.37",
			"RUN mkdir /www && echo hello-from-petri > /www/index.html",
			'CMD ["sh", "-c", "echo started; exec httpd -f -p 8080 -h /www"]',
		].join("\n"),
	);
	await build(
		"crash",
		'FROM busybox:1.37\nCMD ["sh", "-c", "echo crashing; exit 7"]\n',
	);
	await build(
		"user",
		"FROM busybox:1.37\nRUN adduser -D -u 1234 app && mkdir /data\nUSER app\n",
	);
}, 180_000);

afterEach(async () => {
	for (const id of created.splice(0)) {
		await runtime.removeContainers(id);
		await runtime.removeNetwork(id);
		await runtime.removeVolumes(id);
	}
});

afterAll(async () => {
	await runtime.removeImage(images.web.name);
	await runtime.removeImage(images.crash.name);
	await runtime.removeImage(images.user.name);
	rmSync(workDir, { recursive: true, force: true });
});

/** A fresh deployment id, cleaned up after the test. */
function deployment() {
	const id = randomUUID();
	created.push(id);
	return id;
}

async function runWeb(deploymentId: string, buildId = "build-1") {
	await runtime.loadImage(images.web.archive, images.web.name);
	const network = await runtime.ensureNetwork(deploymentId);
	const containerId = await runtime.createContainer({
		deploymentId,
		buildId,
		image: images.web.name,
		network,
	});
	await runtime.start(deploymentId);
	return { network, containerId };
}

describe("images and networks", { timeout: 60_000 }, () => {
	test("loads an image archive from BuildKit", async () => {
		const id = await runtime.loadImage(images.web.archive, images.web.name);
		expect(id).toMatch(/^sha256:[0-9a-f]{64}$/);
	});

	test("a deployment's network is created once", async () => {
		const id = deployment();
		const first = await runtime.ensureNetwork(id);
		const second = await runtime.ensureNetwork(id);
		expect(second).toBe(first);
	});

	test("its host interface is named for the firewall", async () => {
		const id = deployment();
		const network = await runtime.ensureNetwork(id);
		const { body } = await docker.call<{ Options: Record<string, string> }>(
			"GET",
			`/networks/${network}`,
		);
		const bridge = body.Options["com.docker.network.bridge.name"];
		expect(bridge).toBe(bridgeName(id));
		expect(bridge).toMatch(/^pa-[0-9a-f]{12}$/);
	});
});

describe("containers", { timeout: 60_000 }, () => {
	test("run with the fixed security settings and limits", async () => {
		const id = deployment();
		const { network } = await runWeb(id);
		const { body } = await docker.call<{
			HostConfig: Record<string, unknown>;
			Config: { Labels: Record<string, string> };
		}>("GET", `/containers/petri-${id}/json`);

		expect(body.HostConfig).toMatchObject({
			Memory: 512 * 1024 * 1024,
			MemorySwap: 512 * 1024 * 1024,
			NanoCpus: 1e9,
			PidsLimit: 256,
			CapDrop: ["ALL"],
			Privileged: false,
			PublishAllPorts: false,
			Init: true,
			OomScoreAdj: OOM_SCORE_ADJ,
			NetworkMode: network,
		});
		expect([...(body.HostConfig.CapAdd as string[])].sort()).toEqual(
			[...KEPT_CAPABILITIES].sort(),
		);
		expect(body.HostConfig.SecurityOpt).toContain("no-new-privileges:true");
		expect(body.HostConfig.PortBindings ?? {}).toEqual({});
		expect(body.HostConfig.Binds ?? []).toEqual([]);
		expect(body.Config.Labels).toMatchObject({
			"dev.petri.managed": "true",
			"dev.petri.deployment": id,
			"dev.petri.build": "build-1",
		});
	});

	test("are reachable on their network and answer", async () => {
		const id = deployment();
		const { network } = await runWeb(id);
		const state = await runtime.inspect(id);
		expect(state?.running).toBe(true);
		const address = state?.addresses[network];
		expect(address).toMatch(/^\d+\.\d+\.\d+\.\d+$/);

		// From the host, the bridge network is reachable (Linux).
		await vi.waitFor(
			async () => {
				const response = await fetch(`http://${address}:8080/`);
				expect(await response.text()).toBe("hello-from-petri\n");
			},
			{ timeout: 10_000, interval: 250 },
		);
		expect(await runtime.logs(id)).toContain("started");
	});

	test("creating again for the same build reuses the container", async () => {
		const id = deployment();
		const { network, containerId } = await runWeb(id);
		const again = await runtime.createContainer({
			deploymentId: id,
			buildId: "build-1",
			image: images.web.name,
			network,
		});
		expect(again).toBe(containerId);
	});

	test("a new build replaces the old container", async () => {
		const id = deployment();
		const { network, containerId } = await runWeb(id);
		const replaced = await runtime.createContainer({
			deploymentId: id,
			buildId: "build-2",
			image: images.web.name,
			network,
		});
		expect(replaced).not.toBe(containerId);
		expect((await runtime.inspect(id))?.buildId).toBe("build-2");
	});

	test("restart automatically only once enabled", async () => {
		const id = deployment();
		await runWeb(id);
		const policy = async () => (await runtime.inspect(id))?.restartPolicy;
		expect(await policy()).toBe("no");
		await runtime.enableRestarts(id);
		expect(await policy()).toBe("unless-stopped");
		await runtime.disableRestarts(id);
		expect(await policy()).toBe("no");
	});

	test("stop, start and remove", async () => {
		const id = deployment();
		await runWeb(id);
		await runtime.stop(id, 2);
		expect((await runtime.inspect(id))?.running).toBe(false);
		await runtime.stop(id, 2); // already stopped: fine
		await runtime.start(id);
		expect((await runtime.inspect(id))?.running).toBe(true);
		await runtime.removeContainer(id);
		expect(await runtime.inspect(id)).toBeNull();
		await runtime.removeContainer(id); // already gone: fine
	});

	test("joining and leaving another network, each twice", async () => {
		const id = deployment();
		await runWeb(id);
		const other = deployment();
		const network = await runtime.ensureNetwork(other);
		const container = `petri-${id}`;

		await runtime.connect(network, container);
		await runtime.connect(network, container); // already connected: fine
		expect(await runtime.networksOf(container)).toEqual(
			expect.arrayContaining([`petri-${id}`, network]),
		);
		await runtime.disconnect(network, container);
		await runtime.disconnect(network, container); // not connected: fine
		expect(await runtime.networksOf(container)).toEqual([`petri-${id}`]);
	});

	test("a crashing app is reported with its exit code", async () => {
		const id = deployment();
		await runtime.loadImage(images.crash.archive, images.crash.name);
		const network = await runtime.ensureNetwork(id);
		await runtime.createContainer({
			deploymentId: id,
			buildId: "b",
			image: images.crash.name,
			network,
		});
		await runtime.start(id);
		await vi.waitFor(
			async () => {
				const state = await runtime.inspect(id);
				expect(state?.exitCode).toBe(7);
			},
			{ timeout: 10_000, interval: 100 },
		);
		expect(await runtime.logs(id)).toContain("crashing");
	});
});

/** Runs `script` in a container of `image` and returns its output. */
async function runOnce(
	deploymentId: string,
	image: string,
	script: string,
	spec: Partial<Parameters<DockerRuntime["createContainer"]>[0]> = {},
) {
	const network = await runtime.ensureNetwork(deploymentId);
	const name = `petri-${deploymentId}-once`;
	await runtime.createContainer({
		deploymentId,
		buildId: "build-1",
		name,
		image,
		network,
		command: ["sh", "-c", script],
		...spec,
	});
	return {
		name,
		output: async () => {
			await runtime.startContainer(name);
			await vi.waitFor(
				async () => {
					const state = await runtime.inspectContainer(name);
					expect(state?.status).toBe("exited");
				},
				{ timeout: 20_000, interval: 200 },
			);
			const output = await runtime.logs(deploymentId, 50, name);
			await runtime.removeContainerNamed(name);
			return output;
		},
	};
}

describe("storage", { timeout: 60_000 }, () => {
	test("a volume has its size, and keeps its data", async () => {
		const id = deployment();
		const volume = await runtime.ensureVolume(id, "v-data", 16 * 1024 * 1024);
		expect(volume.created).toBe(true);
		const again = await runtime.ensureVolume(id, "v-data", 32 * 1024 * 1024);
		expect(again).toEqual({ ...volume, created: false });
		expect(await runtime.hasVolume(id, "v-data")).toBe(true);
		const storage = [{ volume: volume.name, path: "/data" }];

		await runtime.loadImage(images.web.archive, images.web.name);
		const first = await runOnce(
			id,
			images.web.name,
			"echo kept > /data/note; dd if=/dev/zero of=/data/big bs=1M count=32 2>&1 | grep -o 'No space left on device'",
			{ storage },
		);
		const output = await first.output();
		// Writing past the size fails instead of filling the host's disk.
		expect(output).toMatch(/No space left on device/);

		if (volume.kind === "disk") {
			// In memory, the data goes when no container mounts it.
			const second = await runOnce(id, images.web.name, "cat /data/note", {
				storage,
			});
			expect(await second.output()).toContain("kept");
		}
		expect(await runtime.removeVolumes(id)).toEqual([volume.name]);
		expect(await runtime.hasVolume(id, "v-data")).toBe(false);
	});

	test("containers with storage keep the capabilities a database needs", async () => {
		const id = deployment();
		await runtime.loadImage(images.web.archive, images.web.name);
		const volume = await runtime.ensureVolume(id, "v-db", 16 * 1024 * 1024);
		const once = await runOnce(id, images.web.name, "true", {
			storage: [{ volume: volume.name, path: "/data" }],
		});
		const { body } = await docker.call<{ HostConfig: { CapAdd: string[] } }>(
			"GET",
			`/containers/${once.name}/json`,
		);
		expect([...body.HostConfig.CapAdd].sort()).toEqual(
			[...KEPT_CAPABILITIES, ...STORAGE_CAPABILITIES].sort(),
		);
		await runtime.removeContainerNamed(once.name);
	});

	test("a directory goes to the user the image runs as", async () => {
		const id = deployment();
		await runtime.loadImage(images.user.archive, images.user.name);
		expect(await runtime.runsAsRoot(images.user.name)).toBe(false);
		expect(await runtime.runsAsRoot(images.web.name)).toBe(true);
		const once = await runOnce(
			id,
			images.user.name,
			"touch /data/x && echo writable; stat -c %U /data",
		);
		await runtime.giveToContainerUser(once.name, ["/data"]);
		expect(await once.output()).toMatch(/writable\n\S+ app\n/);
	});
});

describe("the socket proxy", () => {
	test("blocks running commands in apps, builds and system information", async () => {
		const id = deployment();
		await runWeb(id);
		// Creating an exec session falls under the containers API, but it
		// can't be started or inspected, so no command ever runs.
		const { body } = await docker.call<{ Id: string }>(
			"POST",
			`/containers/petri-${id}/exec`,
			{ json: { Cmd: ["id"], AttachStdout: true } },
		);
		for (const [method, path] of [
			["POST", `/exec/${body.Id}/start`],
			["GET", `/exec/${body.Id}/json`],
			["GET", "/info"],
			["POST", "/build"],
			["POST", "/swarm/init"],
		] as const) {
			const error = await docker.call(method, path, { json: {} }).then(
				() => null,
				(caught: unknown) => caught,
			);
			expect(error, `${method} ${path}`).toBeInstanceOf(DockerApiError);
			expect((error as DockerApiError).status, `${method} ${path}`).toBe(403);
		}
	}, 60_000);
});

test("callers cannot loosen the security settings", () => {
	const body = createBody({
		deploymentId: "d",
		buildId: "b",
		image: "x",
		network: "n",
		// Not part of ContainerSpec; a sloppy or malicious caller.
		...({ HostConfig: { Privileged: true }, privileged: true } as object),
	});
	expect(body.HostConfig.Privileged).toBe(false);
	expect(body.HostConfig.CapDrop).toEqual(["ALL"]);
	expect(body.HostConfig.Binds).toEqual([]);
	expect(body.HostConfig.Mounts).toEqual([]);
});

test("a service keeps the fixed settings and gets its name on the network", () => {
	const body = createBody({
		deploymentId: "d",
		buildId: "b",
		service: "db",
		image: "x",
		network: "n",
		command: ["postgres"],
		healthcheck: { test: ["CMD-SHELL", "pg_isready"], intervalNs: 1e9 },
		limits: { memoryBytes: 256 * 1024 * 1024 },
	});
	expect(body.NetworkingConfig).toEqual({
		EndpointsConfig: { n: { Aliases: ["db"] } },
	});
	expect(body.Labels["dev.petri.service"]).toBe("db");
	expect(body.Cmd).toEqual(["postgres"]);
	expect(body.Healthcheck).toMatchObject({ Interval: 1e9, Retries: 0 });
	expect(body.HostConfig).toMatchObject({
		Memory: 256 * 1024 * 1024,
		Privileged: false,
		CapDrop: ["ALL"],
		Binds: [],
		PortBindings: {},
	});
});
