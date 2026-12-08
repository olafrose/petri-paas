import { statfs } from "node:fs/promises";
import { type Database, deployments } from "@petri/database";
import { changeStatus } from "@petri/deployment-core";
import {
	type DockerRuntime,
	type ManagedResource,
	WRITABLE_LIMIT_BYTES,
} from "@petri/runtime";
import { eq } from "drizzle-orm";
import type { Logger } from "pino";
import type { EdgeRouting } from "../edge-routing.ts";
import { StepFailure } from "./app-runtime.ts";
import { withDeploymentLock } from "./deployment-lock.ts";
import { record } from "./reconcile.ts";

/*
 * Docker can't limit what a container writes to its own filesystem (its
 * writable layer) unless its storage is XFS with project quotas, which
 * petri. doesn't require. So the worker watches: a running app that
 * wrote more than WRITABLE_LIMIT_BYTES is stopped, and builds are refused
 * while a disk they fill has less than MIN_FREE_BYTES free.
 */

/** Free space a build needs before it starts, on each disk it fills. */
export const MIN_FREE_BYTES = 5 * 1024 ** 3;

const size = (bytes: number) =>
	bytes < 1024 ** 3
		? `${Math.round(bytes / 1024 ** 2)} MB`
		: `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/** statfs's type of a tmpfs. */
const TMPFS_MAGIC = 0x01021994;

/**
 * Bytes available to unprivileged writers on the path's filesystem, or
 * null if it is in memory (e.g. a development machine's /tmp): that's not
 * the disk, and it has a size of its own.
 */
export async function freeBytes(path: string): Promise<number | null> {
	const stats = await statfs(path);
	if (stats.type === TMPFS_MAGIC) return null;
	return stats.bavail * stats.bsize;
}

/**
 * Refuses a build while a disk is almost full. `paths` are on the disks
 * a build fills: the worker's own root is on Docker's (images, the apps'
 * writable layers), the workspaces on that of the volumes.
 */
export async function ensureFreeSpace(
	paths: readonly string[],
	min = MIN_FREE_BYTES,
	free = freeBytes,
) {
	for (const path of paths) {
		const available = await free(path);
		if (available !== null && available < min) {
			throw new StepFailure(
				`petri.'s disk is almost full (${size(available)} free; a build needs ${size(min)}). Delete cultures that are no longer needed, or give the host more disk, then redeploy`,
			);
		}
	}
}

interface Deps {
	db: Database;
	runtime: DockerRuntime;
	edge: EdgeRouting;
	log: Logger;
}

/**
 * Stops the apps that wrote more than `limit` to their containers' own
 * files. A ready culture fails, with the reason in its history; one in a
 * build step fails there when its container stops. Returns the cultures.
 * Containers of cultures this database doesn't know are left alone.
 */
export async function stopOverWritableLimit(
	deps: Deps,
	limit = WRITABLE_LIMIT_BYTES,
): Promise<string[]> {
	const over = (await deps.runtime.writableSizes()).filter(
		(container) => container.bytes > limit,
	);
	const stopped: string[] = [];
	for (const id of new Set(over.map((container) => container.deploymentId))) {
		const containers = over.filter((c) => c.deploymentId === id);
		try {
			if (await stop(deps, id, containers, limit)) stopped.push(id);
		} catch (error) {
			deps.log.warn(
				{ err: error, deploymentId: id },
				"stopping an app over its disk limit failed",
			);
		}
	}
	return stopped;
}

async function stop(
	deps: Deps,
	id: string,
	containers: (ManagedResource & { bytes: number })[],
	limit: number,
) {
	const { db, runtime, edge } = deps;
	return withDeploymentLock(db, id, async (tx) => {
		const [row] = await tx
			.select({ status: deployments.status })
			.from(deployments)
			.where(eq(deployments.id, id));
		const [first] = containers;
		// Another database's (tests and end-to-end runs share Docker).
		if (!row || !first) return false;
		const who = first.service ? `Service ${first.service}` : "The app";
		const message = `${who} wrote ${size(first.bytes)} to its container's own files, more than the ${size(limit)} allowed, and was stopped. Keep data in storage, or write less`;
		const data = { diskLimit: true, bytes: first.bytes, limit };
		if (row.status === "ready") {
			await runtime.stop(id, 10);
			await edge.unpublish(id);
			await changeStatus(tx, id, "failed", {
				message,
				data,
				expectedFrom: ["ready"],
				updates: { routeId: null },
			});
			return true;
		}
		for (const container of containers) {
			await runtime.stopContainer(container.name, 10);
		}
		await record(tx, id, { message, data });
		return true;
	});
}
