import { loadConfigOrExit } from "@petri/config";
import { createDatabase } from "@petri/database";
import { SecretBox } from "@petri/deployment-core";
import { CaddyEdgeProxy } from "@petri/edge-proxy";
import { JobQueue } from "@petri/jobs";
import { DockerRuntime } from "@petri/runtime";
import { pino } from "pino";
import { workerConfigSchema } from "./config.ts";
import { EdgeRouting } from "./edge-routing.ts";
import { stopOverWritableLimit } from "./handlers/disk.ts";
import { registerHandlers } from "./handlers/index.ts";
import { syncRoutes } from "./route-sync.ts";
import { missingSecretKeys } from "./secret-keys.ts";

/** How often routes are checked against the database. */
const ROUTE_SYNC_MS = 30_000;
/** How often the apps' writable layers are measured. */
const DISK_WATCH_MS = 30_000;

// The API applies database migrations on startup; the worker relies on it.
const config = loadConfigOrExit(workerConfigSchema);
const log = pino({ level: config.LOG_LEVEL, base: { service: "worker" } });
const db = createDatabase(config.DATABASE_URL);

// Without the keys its secrets were encrypted with, no app with secrets
// could start again: refuse to run rather than fail them one by one.
const secrets = new SecretBox(config.SECRETS_KEY);
const missing = await missingSecretKeys(db, secrets);
if (missing.length > 0) {
	log.fatal(
		{ missing },
		"SECRETS_KEY lacks the keys of stored secrets: add them (new key first, old ones after), or enter these cultures' secrets again",
	);
	await db.$client.end();
	process.exit(1);
}
if (!secrets.canEncrypt)
	log.info("SECRETS_KEY is not set: apps can't have secrets");

const runtime = new DockerRuntime(config.DOCKER_HOST);
const edge = new EdgeRouting(
	new CaddyEdgeProxy(config.EDGE_ADMIN_SOCKET),
	runtime,
	{
		previewBaseUrl: config.PREVIEW_BASE_URL,
		edgeContainer: config.EDGE_CONTAINER,
		trustedProxies: config.EDGE_TRUSTED_PROXIES,
	},
);

// Caddy keeps routes only in memory; bring them back after it restarted.
// A failed sync doesn't stop the worker: builds go on, the next try fixes
// the routes.
let syncing = false;
async function sync() {
	if (syncing) return;
	syncing = true;
	try {
		await syncRoutes(db, edge, log);
	} catch (error) {
		log.error({ err: error }, "edge proxy route sync failed");
	} finally {
		syncing = false;
	}
}
await sync();
const syncTimer = setInterval(sync, ROUTE_SYNC_MS);

// Docker can't limit what an app writes to its container's own files:
// one that wrote too much is stopped. A run that is still busy is not
// overlapped.
let watching = false;
async function watchDisk() {
	if (watching) return;
	watching = true;
	try {
		const stopped = await stopOverWritableLimit({ db, runtime, edge, log });
		if (stopped.length > 0)
			log.warn({ stopped }, "stopped apps over their disk limit");
	} catch (error) {
		log.error({ err: error }, "disk watch failed");
	} finally {
		watching = false;
	}
}
const diskTimer = setInterval(watchDisk, DISK_WATCH_MS);

const queue = await JobQueue.start({
	connectionString: config.DATABASE_URL,
	onError: (error) => log.error({ err: error }, "job queue error"),
});
await registerHandlers(queue, {
	db,
	log,
	runtime,
	edge,
	settings: {
		workspaceDir: config.WORKSPACE_DIR,
		logsDir: config.LOGS_DIR,
		uploadsDir: config.UPLOADS_DIR,
		buildkitHost: config.BUILDKIT_HOST,
		buildkitTlsDir: config.BUILDKIT_TLS_DIR,
		buildctlPath: config.BUILDCTL_PATH,
		workerContainer: config.WORKER_CONTAINER,
		secrets,
		// The worker's root is on Docker's disk, even in a container.
		freeSpace: {
			paths: ["/", config.WORKSPACE_DIR],
			minBytes: config.MIN_FREE_DISK_GB * 1024 ** 3,
		},
	},
});
// Every five minutes, once across all workers.
await queue.schedule("deployment.expire", "*/5 * * * *", {});
await queue.schedule("deployment.reconcile", "*/5 * * * *", {});
// And now: whatever happened while no worker ran (e.g. the host restarted).
await queue.send("deployment.reconcile", {});
log.info("worker started");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, async () => {
		log.info({ signal }, "shutting down; waiting for running jobs");
		clearInterval(syncTimer);
		clearInterval(diskTimer);
		// Jobs still running after the timeout are retried by the next worker.
		await queue.stop({ graceful: true, timeoutMs: 30_000 });
		await db.$client.end();
		log.info("worker stopped");
	});
}
