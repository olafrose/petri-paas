import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { builds, type Database, publishEvent } from "@petri/database";
import { maskSecrets, type SecretBox } from "@petri/deployment-core";
import {
	type JobHandler,
	RUNTIME_LOGS_READY,
	type RuntimeLogsResult,
	runtimeLogsPath,
} from "@petri/jobs";
import { DockerApiError, type DockerRuntime } from "@petri/runtime";
import { desc, eq } from "drizzle-orm";
import { secretValues } from "./app-runtime.ts";
import { publicUnit, unitsOf } from "./units.ts";

/** At most this much output per answer; older lines are cut. */
export const MAX_RUNTIME_LOG_BYTES = 1024 * 1024;
/** Answers older than this were read, or nobody waits for them anymore. */
const KEEP_ANSWERS_MS = 5 * 60 * 1000;

/**
 * Answers the API's request for an app's last lines of output: writes
 * them to the logs volume and says so. The API has no Docker access.
 * The app's secret settings are masked: an app that prints its own
 * secret shouldn't hand it to everyone who reads its output. For an app
 * from a Compose file: the service asked for, or else the public one.
 */
export function deploymentLogsHandler(deps: {
	db: Database;
	runtime: DockerRuntime;
	settings: { logsDir: string; secrets: SecretBox };
}): JobHandler<"deployment.logs"> {
	const { db, runtime, settings } = deps;
	return async (job) => {
		const { deploymentId, requestId, lines, service } = job.data;
		const path = runtimeLogsPath(settings.logsDir, requestId);
		await mkdir(dirname(path), { recursive: true });
		await removeOldAnswers(dirname(path));

		const result: RuntimeLogsResult = {
			deploymentId,
			container: null,
			service: null,
			text: "",
			truncated: false,
			writtenAt: new Date().toISOString(),
		};
		const unit = await unitFor(db, deploymentId, service);
		result.service = unit.service;
		const container = await runtime.inspectContainer(unit.container);
		if (container) {
			const output = await runtime
				.logs(deploymentId, lines, unit.container)
				.catch((error) => {
					// Removed in the meantime.
					if (error instanceof DockerApiError && error.status === 404)
						return null;
					throw error;
				});
			if (output !== null) {
				const secrets = await secretValues(db, settings.secrets, deploymentId);
				const { text, truncated } = keepEnd(
					shortenTimes(maskSecrets(output, secrets)),
				);
				Object.assign(result, {
					container: { status: container.status, running: container.running },
					text,
					truncated,
				});
			}
		}

		// Written whole or not at all: the API may look for it any moment.
		const partial = `${path}.partial`;
		await writeFile(partial, JSON.stringify(result));
		await rename(partial, path);
		await publishEvent(db, { type: RUNTIME_LOGS_READY, requestId });
	};
}

/**
 * The container whose output to read: of the build the deployment runs
 * (its latest live one; else its latest, e.g. after a failed start).
 */
async function unitFor(
	db: Database,
	deploymentId: string,
	service: string | undefined,
) {
	const [build] = await db
		.select({ id: builds.id, services: builds.services })
		.from(builds)
		.where(eq(builds.deploymentId, deploymentId))
		.orderBy(
			desc(eq(builds.status, "succeeded")),
			desc(builds.createdAt),
			desc(builds.id),
		)
		.limit(1);
	const units = unitsOf(deploymentId, build?.id ?? "", build?.services ?? null);
	return (
		units.find((unit) => service && unit.service === service) ??
		publicUnit(units)
	);
}

/** Docker's times (2026-11-09T21:04:05.123456789Z) to whole seconds. */
export function shortenTimes(text: string): string {
	return text.replace(/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\.\d+Z /gm, "$1Z ");
}

/** The end of the text, within MAX_RUNTIME_LOG_BYTES, cut at a line. */
export function keepEnd(text: string, maxBytes = MAX_RUNTIME_LOG_BYTES) {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.length <= maxBytes) return { text, truncated: false };
	let start = bytes.length - maxBytes;
	// Not inside a character: skip UTF-8 continuation bytes.
	while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
	const end = bytes.subarray(start).toString("utf8");
	const newline = end.indexOf("\n");
	return {
		text: newline === -1 ? end : end.slice(newline + 1),
		truncated: true,
	};
}

async function removeOldAnswers(dir: string) {
	const cutoff = Date.now() - KEEP_ANSWERS_MS;
	for (const name of await readdir(dir)) {
		const file = join(dir, name);
		const info = await stat(file).catch(() => null);
		if (info && info.mtimeMs < cutoff) await rm(file, { force: true });
	}
}
