import { BuildError, SourceError } from "@petri/build-engine";
import { type Database, deployments, type Transaction } from "@petri/database";
import {
	DeploymentNotFoundError,
	maskSecrets,
	openEnv,
	type SecretBox,
	UnknownSecretKeyError,
} from "@petri/deployment-core";
import {
	type DockerRuntime,
	type HealthCheckResult,
	LimitsNotEnforcedError,
	waitForHealthy,
} from "@petri/runtime";
import { eq } from "drizzle-orm";

/*
 * Running and checking a deployment's app: shared by the jobs that start
 * it (deployment.run, deployment.start) and the one that removes it.
 */

/** A step failed for a reason worth showing the owner. */
export class StepFailure extends Error {
	constructor(message: string) {
		super(message);
		this.name = "StepFailure";
	}
}

/** Errors whose message is written for the owner. */
export function ownerMessage(error: unknown): string | null {
	if (
		error instanceof StepFailure ||
		error instanceof SourceError ||
		error instanceof BuildError ||
		error instanceof LimitsNotEnforcedError
	) {
		return error.message;
	}
	return null;
}

/** The image of one build of a deployment, or of one of its services. */
export const imageName = (
	deploymentId: string,
	buildId: string,
	service?: string | null,
) =>
	service
		? `petri/${deploymentId}/${service}:${buildId}`
		: `petri/${deploymentId}:${buildId}`;

export interface HealthSettings {
	/** Set when the worker runs in a container (see WORKER_CONTAINER). */
	workerContainer?: string | undefined;
	health?: { timeoutMs?: number; intervalMs?: number };
}

/** The configured port, or the one the image declares with EXPOSE. */
export async function choosePort(
	runtime: DockerRuntime,
	imageName: string,
	configured: number | null,
	note: (line: string) => void,
): Promise<number> {
	if (configured) return configured;
	const exposed = await runtime.exposedPorts(imageName);
	const [first] = exposed;
	if (first === undefined) {
		throw new StepFailure(
			"No port known: set build.port, or add EXPOSE <port> to the Dockerfile",
		);
	}
	if (exposed.length > 1) {
		note(
			`The image exposes ${exposed.join(", ")}; using ${first} (set build.port to choose)`,
		);
	}
	return first;
}

/**
 * Waits for the app to answer. An app that stops, even before it got an
 * address, is a failed check like any other, so callers keep its output.
 */
export async function checkHealth(
	runtime: DockerRuntime,
	settings: HealthSettings,
	/** The app's container: `containerName` or `nextContainerName`. */
	container: string,
	network: string,
	port: number,
	signal: AbortSignal,
): Promise<HealthCheckResult> {
	// In a container, the worker must join the app's network to reach it.
	if (settings.workerContainer) {
		await runtime.connect(network, settings.workerContainer);
	}
	try {
		let address: string;
		try {
			address = await waitForAddress(runtime, container, network);
		} catch (error) {
			if (!(error instanceof StepFailure)) throw error;
			return { healthy: false, reason: error.message, attempts: 0 };
		}
		return await waitForHealthy({
			url: `http://${address}:${port}/`,
			signal,
			...settings.health,
			isRunning: async () => {
				const current = await runtime.inspectContainer(container);
				return {
					running: current?.running ?? false,
					exitCode: current?.exitCode ?? -1,
					oomKilled: current?.oomKilled ?? false,
				};
			},
		});
	} finally {
		if (settings.workerContainer) {
			await runtime
				.disconnect(network, settings.workerContainer)
				.catch(() => {});
		}
	}
}

/**
 * The app's address on its network. A container that already stopped has
 * none; report why it stopped instead.
 */
async function waitForAddress(
	runtime: DockerRuntime,
	container: string,
	network: string,
): Promise<string> {
	for (let attempt = 0; attempt < 20; attempt++) {
		const state = await runtime.inspectContainer(container);
		const address = state?.addresses[network];
		if (state?.running && address) return address;
		if (state && !state.running && state.status !== "created") {
			throw new StepFailure(
				state.oomKilled
					? "The app was stopped for using more memory than allowed"
					: `The app stopped with exit code ${state.exitCode}`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
	throw new StepFailure("The app's container did not get a network address");
}

/** What an app is started with: its settings, as they are now. */
export interface AppSettings {
	/** The environment of the app, or of one of its services. */
	envFor: (service: string | null) => Record<string, string>;
	/** All secret values, to mask in the app's output. */
	secrets: string[];
	/** The settings' revision (`deployments.envRevision`). */
	revision: number;
}

/**
 * The deployment's current settings, with its secrets decrypted. Read
 * right before a container is created, so a change made during a build
 * is in it.
 */
export async function appSettings(
	db: Database | Transaction,
	box: SecretBox,
	deploymentId: string,
): Promise<AppSettings> {
	const [row] = await db
		.select({ env: deployments.env, revision: deployments.envRevision })
		.from(deployments)
		.where(eq(deployments.id, deploymentId));
	if (!row) throw new DeploymentNotFoundError(deploymentId);
	try {
		// The settings for all services, and those of each service.
		const shared = openEnv(row.env, box);
		const secrets = [...shared.secrets];
		const services = new Map<string, Record<string, string>>();
		for (const entry of row.env) {
			if (!entry.service || services.has(entry.service)) continue;
			const opened = openEnv(row.env, box, entry.service);
			services.set(entry.service, opened.env);
			secrets.push(...opened.secrets);
		}
		return {
			envFor: (service) => (service && services.get(service)) || shared.env,
			secrets: [...new Set(secrets)],
			revision: row.revision,
		};
	} catch (error) {
		throw new StepFailure(
			error instanceof UnknownSecretKeyError
				? "A secret setting was encrypted with a key the server no longer has; set it again"
				: "A secret setting can't be decrypted; set it again",
		);
	}
}

/**
 * The secret values of the deployment's settings, to mask in its output.
 * Best effort: a secret that can't be decrypted can't have reached the
 * app either.
 */
export async function secretValues(
	db: Database | Transaction,
	box: SecretBox,
	deploymentId: string,
): Promise<string[]> {
	const [row] = await db
		.select({ env: deployments.env })
		.from(deployments)
		.where(eq(deployments.id, deploymentId));
	const values: string[] = [];
	for (const entry of row?.env ?? []) {
		if (!entry.secret) continue;
		try {
			values.push(box.decrypt(entry.name, entry.sealed));
		} catch {
			// See above.
		}
	}
	return values;
}

/** The app's last lines of output, with its secrets masked. */
export async function lastOutput(
	runtime: DockerRuntime,
	deploymentId: string,
	secrets: readonly string[],
	container?: string,
): Promise<string> {
	const output = await runtime
		.logs(deploymentId, 50, container)
		.catch(() => "");
	return maskSecrets(output, secrets);
}
