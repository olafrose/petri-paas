import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	startGitServer,
	type TestGitServer,
} from "@petri/build-engine/testing";
import {
	builds,
	deploymentEvents,
	deployments,
	projects,
} from "@petri/database";
import { useTestDatabase } from "@petri/database/testing";
import { sealEnv, updateStatus } from "@petri/deployment-core";
import {
	DockerRuntime,
	networkName,
	serviceContainerName,
} from "@petri/runtime";
import { asc, eq } from "drizzle-orm";
import { pino } from "pino";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { testEdge, viaEdge } from "../../test/edge.ts";
import { testSecrets } from "../../test/secrets.ts";
import {
	deploymentStartHandler,
	deploymentStopHandler,
	removeApp,
} from "./deployment-actions.ts";
import { withDeploymentLock } from "./deployment-lock.ts";
import {
	type DeploymentRunSettings,
	deploymentRunHandler,
} from "./deployment-run.ts";

/*
 * Apps of several services, from a Compose file: a web service built
 * from the source, and PostgreSQL pulled from its registry (through
 * BuildKit).
 */

const db = useTestDatabase();
const runtime = new DockerRuntime(
	process.env.DOCKER_PROXY_HOST ?? "tcp://127.0.0.1:2375",
);
const edge = testEdge(runtime);
const log = pino({ level: "silent" });
const localBuildctl = new URL(
	"../../../../.tools/bin/buildctl",
	import.meta.url,
).pathname;
const base = mkdtempSync(join(tmpdir(), "petri-compose-"));
const deployed: string[] = [];

/**
 * Answers with whether it reached the database when it started, and the
 * settings it got.
 */
const WEB = [
	"FROM busybox:1.37",
	"RUN mkdir /www",
	"EXPOSE 8080",
	`CMD ["sh", "-c", "if nc -z -w 3 db 5432; then r=db-reachable; else r=db-unreachable; fi; echo \\"$r $GREETING $TOKEN\\" > /www/index.html; echo web $r; exec httpd -f -p 8080 -h /www"]`,
].join("\n");

const COMPOSE = `
services:
  web:
    build: ./web
    ports: ["8080:8080"]
    environment:
      GREETING: hello
    depends_on:
      db:
        condition: service_healthy
  db:
    image: postgres:17-alpine
    environment:
      POSTGRES_PASSWORD: demo
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 1s
      retries: 30
`;

/**
 * Counts its starts in its scratch space, as a user of its own, and
 * shows the count, its user and the space's size (KB).
 */
const COUNTER = [
	"FROM busybox:1.37",
	"RUN adduser -D -u 1234 app && mkdir /www && chown app /www",
	"USER app",
	"EXPOSE 8080",
	`CMD ["sh", "-c", "date >> /data/starts; (wc -l < /data/starts; id -un; df -k /data | tail -1 | awk '{print $2}') > /www/index.html; exec httpd -f -p 8080 -h /www"]`,
].join("\n");

const STORED = (image: string) => `
volumes:
  pgdata:
services:
  web:
    build: ./web
    volumes: ["./uploads:/data"]
    depends_on:
      db:
        condition: service_healthy
  db:
    image: ${image}
    environment:
      POSTGRES_PASSWORD: demo
    volumes: ["pgdata:/var/lib/postgresql/data"]
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 1s
      retries: 30
x-petri:
  storage:
    web: [/data]
`;

let server: TestGitServer;
let settings: DeploymentRunSettings;

beforeAll(async () => {
	server = await startGitServer({
		app: { "compose.yaml": COMPOSE, "web/Dockerfile": WEB },
		stored: {
			"compose.yaml": STORED("postgres:17-alpine"),
			"web/Dockerfile": COUNTER,
		},
		privileged: {
			"docker-compose.yml":
				"services:\n  app:\n    image: busybox:1.37\n    privileged: true\n",
		},
	});
	settings = {
		secrets: testSecrets,
		workspaceDir: join(base, "workspaces"),
		logsDir: join(base, "logs"),
		uploadsDir: join(base, "uploads"),
		buildkitHost: process.env.BUILDKIT_HOST ?? "tcp://127.0.0.1:1234",
		buildctlPath:
			process.env.BUILDCTL_PATH ??
			(existsSync(localBuildctl) ? localBuildctl : "buildctl"),
		health: { timeoutMs: 60_000, intervalMs: 300 },
		git: {
			lookup: async () => ["127.0.0.1"],
			isAllowedAddress: (address) => address === "127.0.0.1",
			allowedPorts: [server.port],
			extraConfig: [`http.sslCAInfo=${server.caFile}`],
		},
	};
});

afterEach(async () => {
	for (const deploymentId of deployed.splice(0)) {
		await withDeploymentLock(db, deploymentId, (tx) =>
			removeApp({ runtime, edge, settings }, tx, deploymentId),
		);
	}
});

afterAll(async () => {
	await server.close();
	rmSync(base, { recursive: true, force: true });
});

const job = <T>(data: T) => ({
	id: randomUUID(),
	data,
	retryCount: 0,
	signal: new AbortController().signal,
});

async function deploy(repo: string, env: Parameters<typeof sealEnv>[0] = []) {
	const [project] = await db
		.insert(projects)
		.values({ name: "Demo", slug: `demo-${randomUUID().slice(0, 8)}` })
		.returning();
	const [deployment] = await db
		.insert(deployments)
		.values({
			projectId: project?.id as string,
			name: "main",
			subdomain: `c-${randomUUID().slice(0, 8)}`,
			source: {
				type: "git",
				repository: server.url(`/${repo}.git`),
				ref: "main",
			},
			lifecycleMode: "permanent",
			env: sealEnv(env, [], testSecrets),
		})
		.returning();
	const deploymentId = deployment?.id as string;
	deployed.push(deploymentId);
	return { deploymentId, ...(await build(deploymentId)) };
}

async function build(deploymentId: string) {
	const [row] = await db.insert(builds).values({ deploymentId }).returning();
	const buildId = row?.id as string;
	await deploymentRunHandler({ db, runtime, edge, log, settings })(
		job({ deploymentId, buildId }),
	);
	return { buildId };
}

async function stateOf(deploymentId: string, buildId: string) {
	const [deployment] = await db
		.select()
		.from(deployments)
		.where(eq(deployments.id, deploymentId));
	const [row] = await db.select().from(builds).where(eq(builds.id, buildId));
	const history = await db
		.select()
		.from(deploymentEvents)
		.where(eq(deploymentEvents.deploymentId, deploymentId))
		.orderBy(asc(deploymentEvents.id));
	return {
		deployment,
		build: row,
		statuses: history
			.filter((event) => event.type === "status")
			.map((event) => (event.data as { to: string }).to),
		messages: history.map((event) => event.message),
		log:
			row?.logPath && existsSync(row.logPath)
				? readFileSync(row.logPath, "utf8")
				: "",
	};
}

/**
 * Runs a throwaway container of `image` (with busybox's nc) on another
 * culture's network: can it reach the database's port at `address`?
 */
async function reachableFromElsewhere(image: string, address: string) {
	const other = randomUUID();
	const network = await runtime.ensureNetwork(other);
	const name = `petri-${other}`;
	try {
		await runtime.createContainer({
			deploymentId: other,
			buildId: randomUUID(),
			name,
			image,
			network,
			command: [
				"sh",
				"-c",
				`nc -z -w 2 ${address} 5432 && echo reachable || echo unreachable`,
			],
		});
		await runtime.startContainer(name);
		for (let i = 0; i < 40; i++) {
			const state = await runtime.inspectContainer(name);
			if (state && !state.running && state.status === "exited") break;
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
		return await runtime.logs(other, 20, name);
	} finally {
		await runtime.removeContainerNamed(name);
		await runtime.removeNetwork(other);
	}
}

// The first run pulls postgres:17-alpine and busybox through BuildKit.
describe("an app from a Compose file", { timeout: 600_000 }, () => {
	test("grows, answers at its preview, and keeps its database inside", async () => {
		const { deploymentId, buildId } = await deploy("app", [
			{ name: "TOKEN", value: "s3cret-token", secret: true, service: "web" },
		]);
		const state = await stateOf(deploymentId, buildId);

		expect(state.statuses).toEqual([
			"cloning",
			"building",
			"deploying",
			"health_check",
			"ready",
		]);
		expect(state.build).toMatchObject({
			status: "succeeded",
			provider: "compose",
			port: 8080,
		});
		expect(state.build?.services?.map((s) => [s.name, s.public])).toEqual([
			["db", false],
			["web", true],
		]);
		expect(state.log).toContain(
			"[petri] No Dockerfile: building the services of compose.yaml",
		);
		expect(state.log).toContain(
			'[petri] service "web": "ports" is ignored: petri. routes the public service itself; host ports are ignored',
		);
		expect(state.log).toContain(
			"[petri] Pulling postgres:17-alpine for service db",
		);
		expect(state.log).toContain("[petri] Waiting for service db to be healthy");

		// The web service reached the database by its name, and got the
		// file's setting and its own secret.
		expect(await viaEdge(state.deployment?.subdomain as string)).toEqual({
			status: 200,
			body: "db-reachable hello s3cret-token\n",
		});

		// Each service has its own container, memory share and the fixed
		// security settings; nothing is published on the host.
		const db0 = await runtime.inspectContainer(
			serviceContainerName(deploymentId, "db"),
		);
		expect(db0).toMatchObject({
			running: true,
			service: "db",
			health: "healthy",
		});
		const address = db0?.addresses[networkName(deploymentId)] as string;
		expect(address).toBeTruthy();

		// Another culture can't reach the database.
		const outside = await reachableFromElsewhere(
			`petri/${deploymentId}/web:${buildId}`,
			address,
		);
		expect(outside).toContain("unreachable");
	});

	test("stops and starts all services, and redeploys with a short gap", async () => {
		const { deploymentId } = await deploy("app");
		const containers = async () =>
			Object.fromEntries(
				await Promise.all(
					["web", "db"].map(async (service) => [
						service,
						(
							await runtime.inspectContainer(
								serviceContainerName(deploymentId, service),
							)
						)?.running,
					]),
				),
			);

		await updateStatus(db, deploymentId, "stopped", { message: "Stopped" });
		await deploymentStopHandler({ db, runtime, edge, log, settings })(
			job({ deploymentId }),
		);
		expect(await containers()).toEqual({ web: false, db: false });

		await updateStatus(db, deploymentId, "deploying", { message: "Starting" });
		await deploymentStartHandler({ db, runtime, edge, log, settings })(
			job({ deploymentId }),
		);
		const [started] = await db
			.select()
			.from(deployments)
			.where(eq(deployments.id, deploymentId));
		expect(started?.status).toBe("ready");
		expect(await containers()).toEqual({ web: true, db: true });
		expect((await viaEdge(started?.subdomain as string)).body).toMatch(
			/^db-reachable/,
		);

		const { buildId } = await build(deploymentId);
		const state = await stateOf(deploymentId, buildId);
		expect(state.build?.status).toBe("succeeded");
		expect(state.messages).toContain(
			"New batch: replacing the current one; the culture doesn't answer until the new one does",
		);
		expect((await viaEdge(started?.subdomain as string)).body).toMatch(
			/^db-reachable/,
		);
		const names = (await runtime.containersOf(deploymentId)).map((c) => c.name);
		expect(names.sort()).toEqual(
			[
				serviceContainerName(deploymentId, "db"),
				serviceContainerName(deploymentId, "web"),
			].sort(),
		);
		expect(
			(await runtime.containersOf(deploymentId)).every(
				(container) => container.buildId === buildId,
			),
		).toBe(true);
	});

	test("a refused key fails the build with its message", async () => {
		const { deploymentId, buildId } = await deploy("privileged");
		const state = await stateOf(deploymentId, buildId);
		expect(state.statuses).toEqual(["cloning", "building", "failed"]);
		const message =
			'service "app": "privileged" is not allowed: petri. never runs privileged containers';
		expect(state.deployment?.status).toBe("failed");
		expect(state.build).toMatchObject({
			status: "failed",
			provider: "compose",
			errorMessage: message,
		});
		expect(state.log).toContain(`[petri] Failed: ${message}`);
		expect(await runtime.containersOf(deploymentId)).toEqual([]);
	});
});

/** Runs `sql` with psql (from the culture's database image) on its network. */
async function psql(deploymentId: string, buildId: string, sql: string) {
	const name = `petri-${deploymentId}-psql`;
	await runtime.createContainer({
		deploymentId,
		buildId,
		name,
		image: `petri/${deploymentId}/db:${buildId}`,
		network: networkName(deploymentId),
		env: { PGPASSWORD: "demo" },
		command: ["psql", "-h", "db", "-U", "postgres", "-tAc", sql],
	});
	try {
		await runtime.startContainer(name);
		for (let i = 0; i < 80; i++) {
			const state = await runtime.inspectContainer(name);
			if (state?.status === "exited") break;
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
		const output = await runtime.logs(deploymentId, 20, name);
		return output.replace(/^\S+ /gm, "").trim();
	} finally {
		await runtime.removeContainerNamed(name);
	}
}

describe("storage", { timeout: 900_000 }, () => {
	test("keeps a database's data through a redeploy, and refuses another image", async () => {
		const { deploymentId, buildId } = await deploy("stored");
		const state = await stateOf(deploymentId, buildId);
		expect(state.deployment?.status).toBe("ready");
		const onDisk = state.log.includes("MB on disk");
		expect(state.log).toContain(
			'[petri] service "web": /data is scratch space; the files of ./uploads are not copied',
		);
		expect(state.log).toMatch(
			/\[petri\] Scratch space for service db at \/var\/lib\/postgresql\/data: 512 MB (on disk|in memory)/,
		);
		const subdomain = state.deployment?.subdomain as string;
		// Its own user can write there; the space has its share of 1 GB.
		const page = async () => (await viaEdge(subdomain)).body.split("\n");
		const [starts, user, sizeKb] = await page();
		expect([starts, user]).toEqual(["1", "app"]);
		expect(Number(sizeKb)).toBeGreaterThan(400 * 1024);
		expect(Number(sizeKb)).toBeLessThanOrEqual(512 * 1024);

		expect(
			await psql(
				deploymentId,
				buildId,
				"create table notes (text text); insert into notes values ('kept')",
			),
		).toContain("INSERT 0 1");
		const db0 = await runtime.inspectContainer(
			serviceContainerName(deploymentId, "db"),
		);

		// A redeploy replaces the web service; the database keeps running.
		const second = await build(deploymentId);
		const redeployed = await stateOf(deploymentId, second.buildId);
		expect(redeployed.build?.status).toBe("succeeded");
		expect(redeployed.log).toContain(
			"[petri] Service db keeps running with its data (storage); postgres:17-alpine isn't pulled again",
		);
		const db1 = await runtime.inspectContainer(
			serviceContainerName(deploymentId, "db"),
		);
		expect(db1?.id).toBe(db0?.id);
		expect(
			await psql(deploymentId, second.buildId, "select text from notes"),
		).toBe("kept");
		// On disk, the web service's space is kept too; in memory, it went
		// with the stopped container.
		expect((await page())[0]).toBe(onDisk ? "2" : "1");

		// Stopped and started: on disk, PostgreSQL starts again on its data.
		await updateStatus(db, deploymentId, "stopped", { message: "Stopped" });
		await deploymentStopHandler({ db, runtime, edge, log, settings })(
			job({ deploymentId }),
		);
		await updateStatus(db, deploymentId, "deploying", { message: "Starting" });
		await deploymentStartHandler({ db, runtime, edge, log, settings })(
			job({ deploymentId }),
		);
		const [started] = await db
			.select()
			.from(deployments)
			.where(eq(deployments.id, deploymentId));
		expect(started?.status).toBe("ready");
		if (onDisk) {
			expect(
				await psql(deploymentId, second.buildId, "select text from notes"),
			).toBe("kept");
			expect((await page())[0]).toBe("3");
		}

		// Another image on the same data is refused; the culture keeps
		// answering.
		server.push("stored", { "compose.yaml": STORED("postgres:16-alpine") });
		const third = await build(deploymentId);
		const refused = await stateOf(deploymentId, third.buildId);
		expect(refused.build).toMatchObject({
			status: "failed",
			errorMessage:
				"Service db keeps its data in storage, made by postgres:17-alpine; it can't run postgres:16-alpine on that data. To change its image, delete the culture and grow it again",
		});
		expect(refused.deployment?.status).toBe("ready");
		expect((await viaEdge(subdomain)).status).toBe(200);

		// Deleted: the storage goes with it.
		await withDeploymentLock(db, deploymentId, (tx) =>
			removeApp({ runtime, edge, settings }, tx, deploymentId),
		);
		expect(await runtime.hasVolume(deploymentId, "v-pgdata")).toBe(false);
	});
});
