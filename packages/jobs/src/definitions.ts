import type { QueueOptions } from "pg-boss";
import { z } from "zod";

/**
 * Every job type: its payload schema and queue settings. Payloads are
 * validated when sent and again when processed.
 */
export const jobs = {
	/** Round trip through the worker; used to check that it is alive. */
	"system.ping": {
		data: z.object({ requestedAt: z.iso.datetime() }),
		queue: {
			retryLimit: 2,
			retryDelay: 5,
			expireInSeconds: 60,
			retentionSeconds: 24 * 60 * 60,
			deleteAfterSeconds: 24 * 60 * 60,
		},
	},
	/** Fetch, build, run and health-check one build of a deployment. */
	"deployment.run": {
		data: z.object({ deploymentId: z.uuid(), buildId: z.uuid() }),
		queue: {
			// A failed build fails the deployment; the owner redeploys. The
			// one retry covers a worker that died mid-job.
			retryLimit: 1,
			retryDelay: 10,
			// Longer than the build timeout for each of an app's at most five
			// services (15 minutes each), plus the other steps.
			expireInSeconds: 90 * 60,
			retentionSeconds: 7 * 24 * 60 * 60,
			deleteAfterSeconds: 7 * 24 * 60 * 60,
		},
	},
	/** Stops a deployment's app (the API already set it to `stopped`). */
	"deployment.stop": {
		data: z.object({ deploymentId: z.uuid() }),
		queue: {
			retryLimit: 3,
			retryDelay: 5,
			expireInSeconds: 2 * 60,
			retentionSeconds: 7 * 24 * 60 * 60,
			deleteAfterSeconds: 7 * 24 * 60 * 60,
		},
	},
	/**
	 * Starts a stopped app again and health-checks it; no rebuild. Its
	 * container is created anew if its settings changed, or always with
	 * `recreate` (a restart).
	 */
	"deployment.start": {
		data: z.object({
			deploymentId: z.uuid(),
			recreate: z.boolean().optional(),
		}),
		queue: {
			// A failed start fails the deployment; the retry covers a worker
			// that died mid-job.
			retryLimit: 1,
			retryDelay: 10,
			// Longer than the health check timeout.
			expireInSeconds: 5 * 60,
			retentionSeconds: 7 * 24 * 60 * 60,
			deleteAfterSeconds: 7 * 24 * 60 * 60,
		},
	},
	/**
	 * Routes a ready deployment at its current subdomain, after the owner
	 * changed it. The route keeps its id, so the old address goes with it.
	 */
	"deployment.route": {
		data: z.object({ deploymentId: z.uuid() }),
		queue: {
			// The route sync puts it right a few minutes later at worst.
			retryLimit: 3,
			retryDelay: 5,
			expireInSeconds: 2 * 60,
			retentionSeconds: 7 * 24 * 60 * 60,
			deleteAfterSeconds: 7 * 24 * 60 * 60,
		},
	},
	/** Removes a deployment's container, network and images. */
	"deployment.delete": {
		data: z.object({ deploymentId: z.uuid() }),
		queue: {
			// Nothing else finishes a deletion: keep trying through a Docker
			// outage (about an hour in total).
			retryLimit: 8,
			retryDelay: 15,
			retryBackoff: true,
			retryDelayMax: 15 * 60,
			expireInSeconds: 5 * 60,
			retentionSeconds: 7 * 24 * 60 * 60,
			deleteAfterSeconds: 7 * 24 * 60 * 60,
		},
	},
	/**
	 * Expires temporary deployments past their time and removes what they
	 * ran on (see the worker's expiry.ts). Scheduled every five minutes;
	 * the next run picks up whatever this one couldn't finish.
	 */
	"deployment.expire": {
		data: z.object({}),
		queue: {
			retryLimit: 0,
			expireInSeconds: 4 * 60,
			retentionSeconds: 24 * 60 * 60,
			deleteAfterSeconds: 24 * 60 * 60,
		},
	},
	/**
	 * Compares the database with Docker and repairs what went wrong
	 * outside a request (see the worker's reconcile.ts). Scheduled every
	 * five minutes and sent once when the worker starts.
	 */
	"deployment.reconcile": {
		data: z.object({}),
		queue: {
			retryLimit: 0,
			expireInSeconds: 4 * 60,
			retentionSeconds: 24 * 60 * 60,
			deleteAfterSeconds: 24 * 60 * 60,
		},
	},
	/**
	 * Writes the last lines of a deployment's app output to the logs
	 * volume (see runtime-logs.ts), for the API, which has no Docker
	 * access. Someone is waiting for the answer: no retries, and an old
	 * job is pointless.
	 */
	"deployment.logs": {
		data: z.object({
			deploymentId: z.uuid(),
			requestId: z.uuid(),
			lines: z.int().min(1).max(1000),
			/** A service of a Compose app; by default its public one. */
			service: z.string().optional(),
		}),
		queue: {
			retryLimit: 0,
			expireInSeconds: 30,
			retentionSeconds: 60 * 60,
			deleteAfterSeconds: 60 * 60,
		},
	},
} satisfies Record<string, { data: z.ZodType; queue: QueueOptions }>;

export type JobName = keyof typeof jobs;
export type JobData<Name extends JobName> = z.infer<
	(typeof jobs)[Name]["data"]
>;
