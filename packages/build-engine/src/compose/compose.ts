import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import { parse as parseYaml } from "yaml";
import { BuildError, IMAGE_REFERENCE } from "../build/buildkit.ts";

/*
 * Reads a Compose file as a description of an app's services. petri.
 * never runs `docker compose`: it creates each container itself, with
 * its fixed security settings, so only what it can do safely is
 * accepted. Everything that reaches the host (privileged mode, host
 * networks and paths, devices, capabilities) is refused, naming the
 * service and the key; what doesn't matter here is ignored with a note.
 */

export { COMPOSE_FILES } from "./files.ts";

export const COMPOSE_LIMITS = {
	/** Services per culture. */
	services: 5,
	/** Memory of all of a culture's services together. */
	memoryBytes: 1536 * 1024 * 1024,
	/** Least memory a service may get. */
	minServiceMemoryBytes: 32 * 1024 * 1024,
	/** Scratch space of all of a culture's volumes together. */
	storageBytes: 1024 * 1024 * 1024,
	/** Volumes per culture. */
	volumes: 8,
} as const;

export type DependsCondition =
	| "service_started"
	| "service_healthy"
	| "service_completed_successfully";

/** A Compose `healthcheck`, in Docker's units (nanoseconds). */
export interface ServiceHealthcheck {
	test: string[];
	intervalNs?: number;
	timeoutNs?: number;
	startPeriodNs?: number;
	retries?: number;
}

export interface ComposeService {
	/** Also its host name on the culture's network. */
	name: string;
	/** Built from the source; paths relative to the Compose file's directory. */
	build?: {
		context: string;
		/** Relative to `context`. */
		dockerfile: string;
		target?: string;
		args: Record<string, string>;
	};
	/** Pulled (through BuildKit) instead of built. */
	image?: string;
	command?: string[];
	entrypoint?: string[];
	environment: Record<string, string>;
	dependsOn: { service: string; condition: DependsCondition }[];
	healthcheck?: ServiceHealthcheck;
	/** Its share of the culture's memory. */
	memoryBytes: number;
	/** Scratch space mounted into it. */
	storage: ServiceStorage[];
	/** The one service that gets the route and the HTTP health check. */
	public: boolean;
}

/**
 * A path of a service that is the culture's scratch space: a volume kept
 * while the culture lives, of a fixed size. Services that name the same
 * Compose volume share it.
 */
export interface ServiceStorage {
	/**
	 * The volume's key within the culture: `v-<name>` for a Compose
	 * volume, `p-<service>-<hash of the path>` for one of its own.
	 */
	volume: string;
	/** Absolute, in the container. */
	path: string;
	/** The volume's share of the culture's scratch space. */
	sizeBytes: number;
}

export interface ComposeApp {
	/** In start order: each after the services it depends on. */
	services: ComposeService[];
	/** From `x-petri`: the public service's HTTP port. */
	port?: number;
	/** What was ignored, for the build log. */
	notes: string[];
}

/**
 * Service names: also host names, container names (`petri-<id>-<name>`)
 * and image names, which must be lower case. `next` is the name of a
 * new batch's container (see the runtime's `nextContainerName`).
 */
const SERVICE_NAME = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const MAX_SERVICE_NAME = 32;
const RESERVED_SERVICES = new Set(["next"]);

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/** Keys that would reach the host or the Docker daemon. */
const REFUSED_KEYS: Record<string, string> = {
	privileged: "petri. never runs privileged containers",
	network_mode: "every service runs on the culture's own network",
	pid: "services can't share the host's or another container's processes",
	ipc: "services can't share the host's or another container's memory",
	uts: "services can't share the host's names",
	userns_mode: "services can't use the host's user namespace",
	cgroup: "services can't use the host's control groups",
	cgroup_parent: "services can't use the host's control groups",
	cap_add: "petri. sets the capabilities itself",
	devices: "services get no host devices",
	device_cgroup_rules: "services get no host devices",
	gpus: "services get no host devices",
	security_opt: "petri. sets the security options itself",
	sysctls: "petri. sets the kernel settings itself",
	runtime: "petri. chooses the container runtime",
	isolation: "petri. chooses the container runtime",
	volumes_from: "services can't take another container's storage",
	env_file:
		"petri. reads no other files: write the values in `environment`, or use the culture's settings",
	extends: "petri. reads no other files: write the service out",
	secrets: "use the culture's settings for secrets",
	configs: "write the values in `environment`, or use the culture's settings",
};

/** Keys petri. ignores, with what to say about them. */
const IGNORED_KEYS: Record<string, string> = {
	ports: "petri. routes the public service itself; host ports are ignored",
	expose: "services reach each other on every port",
	networks: "all services share the culture's network",
	restart: "petri. restarts services itself once the app is healthy",
	container_name: "petri. names the containers",
	deploy: "limits come from petri. and `x-petri`",
	mem_limit: "memory comes from `x-petri`",
	cpus: "petri. sets the CPU limit",
};

const ACCEPTED_KEYS = new Set([
	"build",
	"image",
	"command",
	"entrypoint",
	"environment",
	"depends_on",
	"healthcheck",
	"volumes",
]);

const TOP_LEVEL_REFUSED: Record<string, string> = {
	include: "petri. reads no other files",
	secrets: "use the culture's settings for secrets",
	configs: "write the values in `environment`, or use the culture's settings",
};

const TOP_LEVEL_IGNORED: Record<string, string | null> = {
	name: null,
	version: null,
	networks: "all services share the culture's network",
	// Said per service that uses one.
	volumes: null,
};

/** The Compose file can't be used; the message names what and why. */
function refuse(message: string): never {
	throw new BuildError("invalid_compose", message);
}

type Mapping = Record<string, unknown>;

const isMapping = (value: unknown): value is Mapping =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Larger Compose files are refused unread. */
const MAX_COMPOSE_BYTES = 256 * 1024;

/**
 * Reads the Compose file `file` (as `chooseStrategy` found it) in the
 * build directory `context`.
 */
export async function loadCompose(
	context: string,
	file: string,
): Promise<ComposeApp> {
	const path = join(context, file);
	if ((await stat(path)).size > MAX_COMPOSE_BYTES) {
		refuse(`${file} is larger than ${MAX_COMPOSE_BYTES / 1024} KB`);
	}
	return parseCompose(await readFile(path, "utf8"), file);
}

/**
 * Reads a Compose file's text. `file` is its path in the source, for
 * messages.
 */
export function parseCompose(text: string, file: string): ComposeApp {
	let document: unknown;
	try {
		// Merge keys (`<<: *defaults`) as Compose reads them.
		document = parseYaml(text, { merge: true, maxAliasCount: 100 });
	} catch (error) {
		refuse(
			`${file} is not valid YAML: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
		);
	}
	if (!isMapping(document)) refuse(`${file} has no services`);
	const notes: string[] = [];
	const declaredVolumes = new Set<string>();

	for (const [key, value] of Object.entries(document)) {
		if (key === "services" || key === "x-petri") continue;
		const refused = TOP_LEVEL_REFUSED[key];
		if (refused) refuse(`${file}: "${key}" is not supported: ${refused}`);
		if (key.startsWith("x-")) continue;
		if (key === "volumes" && isMapping(value)) {
			for (const [volume, config] of Object.entries(value)) {
				if (
					isMapping(config) &&
					(config.driver_opts ||
						config.external ||
						(config.driver !== undefined && config.driver !== "local"))
				) {
					refuse(
						`${file}: volume "${volume}": drivers, driver options and external volumes are not supported: petri. creates the culture's scratch space itself`,
					);
				}
				declaredVolumes.add(volume);
			}
		}
		const ignored = TOP_LEVEL_IGNORED[key];
		if (ignored === null) continue;
		notes.push(`${file}: "${key}" is ignored: ${ignored ?? "not supported"}`);
	}

	const services = document.services;
	if (!isMapping(services) || Object.keys(services).length === 0) {
		refuse(`${file} has no services`);
	}
	const names = Object.keys(services);
	if (names.length > COMPOSE_LIMITS.services) {
		refuse(
			`${file} has ${names.length} services; a culture may have at most ${COMPOSE_LIMITS.services}`,
		);
	}

	const options = readOptions(document["x-petri"], names, notes);
	const parsed = names.map((name) =>
		readService(name, services[name], names, notes),
	);
	const ordered = startOrder(parsed);
	const publicService = choosePublic(parsed, options.public);
	const memory = shareMemory(parsed, options.memory);
	const storage = readStorage(
		names.map((name) => [name, (services[name] as Mapping).volumes]),
		declaredVolumes,
		options.storage,
		notes,
	);

	return {
		services: ordered.map((service) => ({
			...service,
			memoryBytes: memory.get(service.name) ?? 0,
			storage: storage.get(service.name) ?? [],
			public: service.name === publicService,
		})),
		...(options.port !== undefined && { port: options.port }),
		notes,
	};
}

type ParsedService = Omit<ComposeService, "memoryBytes" | "public" | "storage">;

function readService(
	name: string,
	value: unknown,
	names: readonly string[],
	notes: string[],
): ParsedService {
	const where = `service "${name}"`;
	if (!SERVICE_NAME.test(name) || name.length > MAX_SERVICE_NAME) {
		refuse(
			`${where}: service names must be lower-case letters and digits, joined by single - or _, at most ${MAX_SERVICE_NAME} characters`,
		);
	}
	if (RESERVED_SERVICES.has(name)) {
		refuse(`${where}: "${name}" is reserved by petri.; rename the service`);
	}
	if (!isMapping(value)) refuse(`${where} must be a mapping`);
	const service = interpolate(value, where) as Mapping;

	for (const key of Object.keys(service)) {
		const refused = REFUSED_KEYS[key];
		if (refused) refuse(`${where}: "${key}" is not allowed: ${refused}`);
		if (ACCEPTED_KEYS.has(key) || key.startsWith("x-")) continue;
		notes.push(
			`${where}: "${key}" is ignored: ${IGNORED_KEYS[key] ?? "not supported by petri."}`,
		);
	}

	const result: ParsedService = {
		name,
		environment: readEnvironment(service.environment, where),
		dependsOn: readDependsOn(service.depends_on, where, name, names),
	};
	if (service.build !== undefined) {
		result.build = readBuild(service.build, where, notes);
		if (service.image !== undefined) {
			notes.push(
				`${where}: built from the source; "image" only names the result and is ignored`,
			);
		}
	} else if (service.image !== undefined) {
		if (
			typeof service.image !== "string" ||
			!IMAGE_REFERENCE.test(service.image)
		) {
			refuse(`${where}: "image" is not a valid image reference`);
		}
		result.image = service.image;
	} else {
		refuse(`${where} needs "build" or "image"`);
	}
	if (service.command !== undefined && service.command !== null) {
		result.command = readCommand(service.command, `${where}: "command"`);
	}
	if (service.entrypoint !== undefined && service.entrypoint !== null) {
		result.entrypoint = readCommand(
			service.entrypoint,
			`${where}: "entrypoint"`,
		);
	}
	if (service.healthcheck !== undefined) {
		const healthcheck = readHealthcheck(service.healthcheck, where);
		if (healthcheck) result.healthcheck = healthcheck;
	}
	return result;
}

/**
 * Compose fills in `${VAR}` and `$VAR` from the shell and `.env` of
 * whoever runs it; petri. has neither, so variables are refused rather
 * than silently left empty. `$$` stands for `$`, as in Compose.
 */
function interpolate(value: unknown, where: string, path = ""): unknown {
	if (typeof value === "string") {
		if (/\$(?!\$)/.test(value.replaceAll("$$", ""))) {
			refuse(
				`${where}: ${path || "a value"} uses a variable ($…); petri. doesn't fill them in: write the value, or use the culture's settings`,
			);
		}
		return value.replaceAll("$$", "$");
	}
	if (Array.isArray(value)) {
		return value.map((item, index) =>
			interpolate(item, where, `${path}[${index}]`),
		);
	}
	if (isMapping(value)) {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				interpolate(item, where, path ? `${path}.${key}` : `"${key}"`),
			]),
		);
	}
	return value;
}

function scalar(value: unknown): string | null {
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}
	return null;
}

function readEnvironment(value: unknown, where: string) {
	const env: Record<string, string> = {};
	if (value === undefined || value === null) return env;
	const set = (name: string, raw: unknown) => {
		if (!ENV_NAME.test(name)) {
			refuse(`${where}: "${name}" is not a valid environment variable name`);
		}
		const text = scalar(raw);
		if (text === null) {
			refuse(
				`${where}: environment variable ${name} has no value (Compose would take it from the shell); write the value, or use the culture's settings`,
			);
		}
		env[name] = text;
	};
	if (Array.isArray(value)) {
		for (const item of value) {
			if (typeof item !== "string") {
				refuse(`${where}: "environment" entries must be NAME=value`);
			}
			const equals = item.indexOf("=");
			if (equals === -1) set(item, null);
			else set(item.slice(0, equals), item.slice(equals + 1));
		}
	} else if (isMapping(value)) {
		for (const [name, raw] of Object.entries(value)) set(name, raw);
	} else {
		refuse(`${where}: "environment" must be a mapping or a list`);
	}
	return env;
}

const CONDITIONS = new Set<DependsCondition>([
	"service_started",
	"service_healthy",
	"service_completed_successfully",
]);

function readDependsOn(
	value: unknown,
	where: string,
	self: string,
	names: readonly string[],
): ParsedService["dependsOn"] {
	if (value === undefined || value === null) return [];
	let entries: [string, DependsCondition][];
	if (Array.isArray(value)) {
		entries = value.map((item) => {
			if (typeof item !== "string") {
				refuse(`${where}: "depends_on" must list service names`);
			}
			return [item, "service_started"];
		});
	} else if (isMapping(value)) {
		entries = Object.entries(value).map(([service, config]) => {
			const condition =
				isMapping(config) && config.condition !== undefined
					? config.condition
					: "service_started";
			if (!CONDITIONS.has(condition as DependsCondition)) {
				refuse(
					`${where}: depends_on "${service}": unknown condition ${String(condition)}`,
				);
			}
			return [service, condition as DependsCondition];
		});
	} else {
		refuse(`${where}: "depends_on" must be a list or a mapping`);
	}
	for (const [service] of entries) {
		if (service === self) refuse(`${where} depends on itself`);
		if (!names.includes(service)) {
			refuse(`${where} depends on "${service}", which is not a service`);
		}
	}
	return entries.map(([service, condition]) => ({ service, condition }));
}

const BUILD_KEYS = new Set(["context", "dockerfile", "args", "target"]);

function readBuild(value: unknown, where: string, notes: string[]) {
	const build = typeof value === "string" ? { context: value } : value;
	if (!isMapping(build))
		refuse(`${where}: "build" must be a path or a mapping`);
	for (const key of Object.keys(build)) {
		if (key === "dockerfile_inline") {
			refuse(
				`${where}: build "dockerfile_inline" is not supported; add a Dockerfile`,
			);
		}
		if (!BUILD_KEYS.has(key) && !key.startsWith("x-")) {
			notes.push(`${where}: build "${key}" is ignored`);
		}
	}
	const context = build.context ?? ".";
	if (typeof context !== "string" || !isRelativePath(context)) {
		refuse(
			`${where}: build "context" must be a directory in the source, relative to the Compose file`,
		);
	}
	const dockerfile = build.dockerfile ?? "Dockerfile";
	if (typeof dockerfile !== "string" || !isRelativePath(dockerfile)) {
		refuse(
			`${where}: build "dockerfile" must be a file in the source, relative to the build context`,
		);
	}
	const args: Record<string, string> = {};
	if (Array.isArray(build.args)) {
		for (const item of build.args) {
			const text = scalar(item) ?? "";
			const equals = text.indexOf("=");
			if (equals === -1) {
				refuse(`${where}: build argument ${text} has no value; write it`);
			}
			args[text.slice(0, equals)] = text.slice(equals + 1);
		}
	} else if (isMapping(build.args)) {
		for (const [name, raw] of Object.entries(build.args)) {
			const text = scalar(raw);
			if (text === null) {
				refuse(`${where}: build argument ${name} has no value; write it`);
			}
			args[name] = text;
		}
	} else if (build.args !== undefined && build.args !== null) {
		refuse(`${where}: build "args" must be a mapping or a list`);
	}
	for (const name of Object.keys(args)) {
		if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
			refuse(`${where}: "${name}" is not a valid build argument name`);
		}
	}
	const target = build.target;
	if (
		target !== undefined &&
		(typeof target !== "string" || !/^[A-Za-z0-9_.-]+$/.test(target))
	) {
		refuse(`${where}: build "target" must be a stage name`);
	}
	return {
		context: posix.normalize(context),
		dockerfile: posix.normalize(dockerfile),
		...(target !== undefined && { target }),
		args,
	};
}

/** Relative, without URLs (Git contexts) or a home directory. */
function isRelativePath(path: string) {
	return (
		path.length > 0 &&
		path.length <= 255 &&
		!path.startsWith("/") &&
		!path.startsWith("~") &&
		!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(path) &&
		!path.includes("\0")
	);
}

function readCommand(value: unknown, where: string): string[] {
	if (typeof value === "string") return splitWords(value, where);
	if (Array.isArray(value)) {
		return value.map((item) => {
			const text = scalar(item);
			if (text === null)
				refuse(`${where} must be a string or a list of strings`);
			return text;
		});
	}
	refuse(`${where} must be a string or a list of strings`);
}

/** Splits a command like a POSIX shell would, as Compose does. */
export function splitWords(text: string, where = "command"): string[] {
	const words: string[] = [];
	let word = "";
	let inWord = false;
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < text.length; i++) {
		const char = text[i] as string;
		if (quote === "'") {
			if (char === "'") quote = null;
			else word += char;
		} else if (quote === '"') {
			if (char === '"') quote = null;
			else if (
				char === "\\" &&
				i + 1 < text.length &&
				'"\\$`'.includes(text[i + 1] as string)
			) {
				word += text[++i];
			} else word += char;
		} else if (char === "'" || char === '"') {
			quote = char;
			inWord = true;
		} else if (char === "\\" && i + 1 < text.length) {
			word += text[++i];
			inWord = true;
		} else if (/\s/.test(char)) {
			if (inWord) words.push(word);
			word = "";
			inWord = false;
		} else {
			word += char;
			inWord = true;
		}
	}
	if (quote) refuse(`${where} has an unclosed quote`);
	if (inWord) words.push(word);
	return words;
}

function readHealthcheck(
	value: unknown,
	where: string,
): ServiceHealthcheck | null {
	if (!isMapping(value)) refuse(`${where}: "healthcheck" must be a mapping`);
	if (value.disable === true) return null;
	let test: string[];
	if (typeof value.test === "string") {
		test = ["CMD-SHELL", value.test];
	} else if (Array.isArray(value.test) && value.test.length > 0) {
		test = value.test.map((item) => scalar(item) ?? "");
		if (test[0] === "NONE") return null;
		if (test[0] !== "CMD" && test[0] !== "CMD-SHELL") {
			refuse(
				`${where}: healthcheck "test" must start with CMD, CMD-SHELL or NONE`,
			);
		}
	} else {
		refuse(`${where}: healthcheck needs a "test"`);
	}
	const result: ServiceHealthcheck = { test };
	const durations = {
		interval: "intervalNs",
		timeout: "timeoutNs",
		start_period: "startPeriodNs",
	} as const;
	for (const [key, field] of Object.entries(durations)) {
		if (value[key] === undefined) continue;
		result[field] = parseDuration(value[key], `${where}: healthcheck "${key}"`);
	}
	if (value.retries !== undefined) {
		if (!Number.isInteger(value.retries) || (value.retries as number) < 1) {
			refuse(`${where}: healthcheck "retries" must be a positive number`);
		}
		result.retries = value.retries as number;
	}
	return result;
}

const DURATION_UNITS: Record<string, number> = {
	h: 3600e9,
	m: 60e9,
	s: 1e9,
	ms: 1e6,
	us: 1e3,
	ns: 1,
};

/** A Compose duration (`1m30s`, `500ms`) in nanoseconds. */
export function parseDuration(value: unknown, where = "duration"): number {
	const text = scalar(value);
	if (text === null || !/^(\d+(\.\d+)?(h|ms|m|s|us|ns))+$/.test(text)) {
		refuse(`${where} must be a duration like 10s or 1m30s`);
	}
	let total = 0;
	for (const [, amount, , unit] of text.matchAll(
		/(\d+(\.\d+)?)(h|ms|m|s|us|ns)/g,
	)) {
		total += Number(amount) * (DURATION_UNITS[unit as string] ?? 0);
	}
	return Math.round(total);
}

const VOLUME_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

/** A service's mount, as the Compose file writes it. */
interface Mount {
	/** A Compose volume's name; none for a path of the service's own. */
	volume?: string;
	/** A path on the host, which petri. never mounts. */
	hostPath?: string;
	target: string;
}

function readMount(item: unknown, where: string): Mount {
	if (typeof item === "string") {
		// SOURCE:TARGET[:MODE], or only TARGET for a volume of its own.
		const parts = item.split(":");
		if (parts.length === 1) return { target: item };
		const [source, target] = parts as [string, string];
		return /^[./~]/.test(source)
			? { hostPath: source, target }
			: { volume: source, target };
	}
	if (!isMapping(item)) {
		refuse(`${where}: "volumes" entries must be strings or mappings`);
	}
	const type = item.type ?? "volume";
	const source = typeof item.source === "string" ? item.source : undefined;
	const target = item.target;
	if (typeof target !== "string") {
		refuse(`${where}: a volume needs a "target" path`);
	}
	if (type === "bind") return { hostPath: source ?? "?", target };
	if (type === "volume") {
		return source === undefined ? { target } : { volume: source, target };
	}
	// Scratch space too, but in memory under Compose.
	if (type === "tmpfs") return { target };
	refuse(
		`${where}: volumes of type "${String(type)}" are not supported; use a volume`,
	);
}

/** An absolute path in the container, normalized. */
function containerPath(path: string, where: string) {
	if (
		!path.startsWith("/") ||
		path.includes("\0") ||
		path.length > 255 ||
		posix.normalize(path) === "/"
	) {
		refuse(`${where}: "${path}" is not an absolute path in the container`);
	}
	return posix.normalize(path).replace(/\/$/, "");
}

/**
 * Named volumes, a service's volumes of its own, and the paths `x-petri`
 * lists become the culture's scratch space: one volume each, sharing
 * the culture's space equally. A host path is refused, unless `x-petri`
 * lists its target: then it is scratch space too, without the host's
 * files.
 */
function readStorage(
	services: [string, unknown][],
	declared: ReadonlySet<string>,
	listed: Map<string, string[]>,
	notes: string[],
): Map<string, ServiceStorage[]> {
	const byService = new Map<string, Omit<ServiceStorage, "sizeBytes">[]>();
	for (const [name, value] of services) {
		const where = `service "${name}"`;
		const paths = new Map<string, string>();
		const add = (volume: string, path: string) => {
			if (paths.has(path)) {
				refuse(`${where}: "${path}" is mounted twice`);
			}
			paths.set(path, volume);
		};
		const own = (path: string) =>
			`p-${name}-${createHash("sha256").update(path).digest("hex").slice(0, 12)}`;
		const wanted = new Set(listed.get(name) ?? []);
		if (value !== undefined && value !== null) {
			if (!Array.isArray(value)) refuse(`${where}: "volumes" must be a list`);
			for (const item of interpolate(value, where) as unknown[]) {
				const mount = readMount(item, where);
				const target = containerPath(mount.target, where);
				if (mount.hostPath !== undefined) {
					if (!wanted.has(target)) {
						refuse(
							`${where}: volume "${mount.hostPath}:${target}" is a host path; services get no host paths. For scratch space there instead, add to the Compose file: x-petri: { storage: { ${name}: [${target}] } }`,
						);
					}
					notes.push(
						`${where}: ${target} is scratch space; the files of ${mount.hostPath} are not copied`,
					);
					continue; // added from the list below
				}
				if (mount.volume !== undefined) {
					if (!VOLUME_NAME.test(mount.volume) || mount.volume.length > 64) {
						refuse(`${where}: "${mount.volume}" is not a valid volume name`);
					}
					if (!declared.has(mount.volume)) {
						refuse(
							`${where} uses volume "${mount.volume}", which the top-level "volumes" doesn't declare`,
						);
					}
					add(`v-${mount.volume}`, target);
				} else {
					add(own(target), target);
				}
			}
		}
		for (const path of wanted) {
			if (!paths.has(path)) add(own(path), path);
		}
		byService.set(
			name,
			[...paths].map(([path, volume]) => ({ volume, path })),
		);
	}

	const volumes = new Set(
		[...byService.values()].flat().map((mount) => mount.volume),
	);
	if (volumes.size > COMPOSE_LIMITS.volumes) {
		refuse(
			`The services have ${volumes.size} volumes; a culture may have at most ${COMPOSE_LIMITS.volumes}`,
		);
	}
	const MB = 1024 * 1024;
	const sizeBytes =
		Math.floor(COMPOSE_LIMITS.storageBytes / Math.max(volumes.size, 1) / MB) *
		MB;
	return new Map(
		[...byService].map(([name, mounts]) => [
			name,
			mounts.map((mount) => ({ ...mount, sizeBytes })),
		]),
	);
}

interface PetriOptions {
	public?: string;
	port?: number;
	memory: Map<string, number>;
	/** Paths of each service that are scratch space. */
	storage: Map<string, string[]>;
}

function readOptions(
	value: unknown,
	names: readonly string[],
	notes: string[],
): PetriOptions {
	const options: PetriOptions = { memory: new Map(), storage: new Map() };
	if (value === undefined || value === null) return options;
	if (!isMapping(value)) refuse(`"x-petri" must be a mapping`);
	const settings = interpolate(value, `"x-petri"`) as Mapping;
	for (const key of Object.keys(settings)) {
		if (!["public", "port", "memory", "storage"].includes(key)) {
			notes.push(`"x-petri": "${key}" is ignored: not known to this version`);
		}
	}
	if (settings.public !== undefined) {
		if (
			typeof settings.public !== "string" ||
			!names.includes(settings.public)
		) {
			refuse(
				`"x-petri": public must name one of the services (${names.join(", ")})`,
			);
		}
		options.public = settings.public;
	}
	if (settings.port !== undefined) {
		const port = settings.port;
		if (
			!Number.isInteger(port) ||
			(port as number) < 1 ||
			(port as number) > 65535
		) {
			refuse(`"x-petri": port must be a port number`);
		}
		options.port = port as number;
	}
	if (settings.memory !== undefined) {
		if (!isMapping(settings.memory)) {
			refuse(`"x-petri": memory must map services to sizes, e.g. db: 256m`);
		}
		for (const [service, size] of Object.entries(settings.memory)) {
			if (!names.includes(service)) {
				refuse(`"x-petri": memory names "${service}", which is not a service`);
			}
			options.memory.set(
				service,
				parseSize(size, `"x-petri": memory of "${service}"`),
			);
		}
	}
	if (settings.storage !== undefined) {
		const where = `"x-petri": storage`;
		if (!isMapping(settings.storage)) {
			refuse(`${where} must map services to paths, e.g. api: [/data]`);
		}
		for (const [service, paths] of Object.entries(settings.storage)) {
			if (!names.includes(service)) {
				refuse(`${where} names "${service}", which is not a service`);
			}
			const list = typeof paths === "string" ? [paths] : paths;
			if (!Array.isArray(list) || list.some((p) => typeof p !== "string")) {
				refuse(`${where} of "${service}" must be a list of paths`);
			}
			options.storage.set(
				service,
				(list as string[]).map((path) =>
					containerPath(path, `${where} of "${service}"`),
				),
			);
		}
	}
	return options;
}

const SIZE_UNITS: Record<string, number> = {
	"": 1,
	b: 1,
	k: 1024,
	kb: 1024,
	m: 1024 ** 2,
	mb: 1024 ** 2,
	g: 1024 ** 3,
	gb: 1024 ** 3,
};

/** A Compose size (`256m`, `1g`, bytes) in bytes. */
export function parseSize(value: unknown, where = "size"): number {
	const text = scalar(value)?.toLowerCase() ?? "";
	const match = /^(\d+(?:\.\d+)?)\s*([kmg]?b?)$/.exec(text);
	if (!match) refuse(`${where} must be a size like 256m or 1g`);
	return Math.floor(Number(match[1]) * (SIZE_UNITS[match[2] as string] ?? 1));
}

/** Named in `x-petri`, or else the one service nothing depends on. */
function choosePublic(services: ParsedService[], named: string | undefined) {
	if (named) return named;
	if (services.length === 1) return services[0]?.name as string;
	const dependedOn = new Set(
		services.flatMap((service) => service.dependsOn.map((d) => d.service)),
	);
	const candidates = services.filter(
		(service) => !dependedOn.has(service.name),
	);
	if (candidates.length !== 1) {
		refuse(
			`Can't tell which service is the app's web interface${candidates.length > 1 ? ` (${candidates.map((s) => s.name).join(", ")})` : ""}: add an "x-petri" section with "public: <service>"`,
		);
	}
	return candidates[0]?.name as string;
}

/** `x-petri`'s sizes, and an equal share of the rest for the others. */
function shareMemory(services: ParsedService[], given: Map<string, number>) {
	const budget = COMPOSE_LIMITS.memoryBytes;
	const mib = (bytes: number) => `${Math.floor(bytes / 1024 / 1024)} MB`;
	let assigned = 0;
	for (const size of given.values()) assigned += size;
	const others = services.filter((service) => !given.has(service.name));
	const share =
		others.length > 0
			? Math.floor((budget - assigned) / others.length / 1024 / 1024) *
				1024 *
				1024
			: 0;
	const memory = new Map(given);
	for (const service of others) memory.set(service.name, share);
	if (
		assigned > budget ||
		(others.length > 0 && share < COMPOSE_LIMITS.minServiceMemoryBytes)
	) {
		refuse(
			`"x-petri": the services' memory adds up to more than the culture's ${mib(budget)}`,
		);
	}
	for (const [service, size] of memory) {
		if (size < COMPOSE_LIMITS.minServiceMemoryBytes) {
			refuse(
				`"x-petri": memory of "${service}" must be at least ${mib(COMPOSE_LIMITS.minServiceMemoryBytes)}`,
			);
		}
	}
	return memory;
}

/** Each service after those it depends on; the file's order otherwise. */
function startOrder(services: ParsedService[]): ParsedService[] {
	const ordered: ParsedService[] = [];
	const state = new Map<string, "visiting" | "done">();
	const byName = new Map(services.map((service) => [service.name, service]));
	const visit = (service: ParsedService, path: string[]) => {
		const seen = state.get(service.name);
		if (seen === "done") return;
		if (seen === "visiting") {
			refuse(
				`The services depend on each other in a circle: ${[...path, service.name].join(" → ")}`,
			);
		}
		state.set(service.name, "visiting");
		for (const dependency of service.dependsOn) {
			const next = byName.get(dependency.service);
			if (next) visit(next, [...path, service.name]);
		}
		state.set(service.name, "done");
		ordered.push(service);
	};
	for (const service of services) visit(service, []);
	return ordered;
}
