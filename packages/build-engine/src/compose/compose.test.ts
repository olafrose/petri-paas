import { describe, expect, test } from "vitest";
import { BuildError } from "../build/buildkit.ts";
import {
	COMPOSE_LIMITS,
	parseCompose,
	parseDuration,
	parseSize,
	splitWords,
} from "./compose.ts";

const MB = 1024 * 1024;

function refusal(text: string): string {
	try {
		parseCompose(text, "compose.yaml");
	} catch (error) {
		expect(error).toBeInstanceOf(BuildError);
		expect((error as BuildError).code).toBe("invalid_compose");
		return (error as BuildError).message;
	}
	throw new Error("expected the file to be refused");
}

describe("parseCompose", () => {
	test("reads a web app with an API and a database", () => {
		const app = parseCompose(
			`
services:
  web:
    build: ./web
    environment:
      API_URL: http://api:8080
    ports: ["3000:3000"]
    depends_on: [api]
  api:
    build:
      context: api
      dockerfile: Api.Dockerfile
      args:
        CONFIGURATION: Release
    environment:
      - ConnectionStrings__Db=Host=db;Password=demo
    depends_on:
      db:
        condition: service_healthy
  db:
    image: postgres:17
    environment:
      POSTGRES_PASSWORD: demo
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U postgres"]
      interval: 2s
      retries: 10
`,
			"compose.yaml",
		);
		expect(app.services.map((s) => s.name)).toEqual(["db", "api", "web"]);
		const [db, api, web] = app.services;
		expect(web).toMatchObject({
			public: true,
			build: { context: "web", dockerfile: "Dockerfile", args: {} },
			environment: { API_URL: "http://api:8080" },
			memoryBytes: 512 * MB,
		});
		expect(api).toMatchObject({
			public: false,
			build: {
				context: "api",
				dockerfile: "Api.Dockerfile",
				args: { CONFIGURATION: "Release" },
			},
			environment: { ConnectionStrings__Db: "Host=db;Password=demo" },
			dependsOn: [{ service: "db", condition: "service_healthy" }],
		});
		expect(db).toMatchObject({
			image: "postgres:17",
			healthcheck: {
				test: ["CMD-SHELL", "pg_isready -U postgres"],
				intervalNs: 2e9,
				retries: 10,
			},
		});
		expect(app.notes).toEqual([
			'service "web": "ports" is ignored: petri. routes the public service itself; host ports are ignored',
		]);
	});

	test("takes the public service, its port and memory from x-petri", () => {
		const app = parseCompose(
			`
services:
  web: { image: nginx }
  worker: { image: busybox, command: sleep infinity }
x-petri:
  public: web
  port: 8080
  memory:
    worker: 64m
`,
			"compose.yaml",
		);
		expect(app.port).toBe(8080);
		expect(app.services.find((s) => s.public)?.name).toBe("web");
		expect(app.services.map((s) => s.memoryBytes)).toEqual([
			COMPOSE_LIMITS.memoryBytes - 64 * MB,
			64 * MB,
		]);
		expect(app.services[1]?.command).toEqual(["sleep", "infinity"]);
	});

	test("needs x-petri when the public service is unclear", () => {
		expect(
			refusal(`
services:
  web: { image: nginx }
  admin: { image: nginx }
`),
		).toMatch(
			/\(web, admin\): add an "x-petri" section with "public: <service>"/,
		);
	});

	test.each([
		["privileged: true", /"privileged" is not allowed/],
		["network_mode: host", /"network_mode" is not allowed/],
		["pid: host", /"pid" is not allowed/],
		["ipc: host", /"ipc" is not allowed/],
		["cap_add: [SYS_ADMIN]", /"cap_add" is not allowed/],
		["devices: [/dev/kmsg]", /"devices" is not allowed/],
		["security_opt: [seccomp=unconfined]", /"security_opt" is not allowed/],
		["env_file: .env", /"env_file" is not allowed/],
		["volumes: [/var/run/docker.sock:/var/run/docker.sock]", /is a host path/],
		["volumes: [./data:/data]", /is a host path/],
		["volumes: [{ type: bind, source: /etc, target: /etc }]", /is a host path/],
	])("refuses %s, naming the service", (line, message) => {
		const text = refusal(`
services:
  app:
    image: nginx
    ${line}
`);
		expect(text).toMatch(/^service "app": /);
		expect(text).toMatch(message);
	});

	test("refuses variables, and keeps $$ as $", () => {
		expect(
			refusal(`
services:
  app:
    image: nginx
    environment:
      TOKEN: \${TOKEN:-demo}
`),
		).toBe(
			`service "app": "environment".TOKEN uses a variable ($…); petri. doesn't fill them in: write the value, or use the culture's settings`,
		);
		expect(refusal("services:\n  app: { image: $IMAGE }\n")).toMatch(
			/uses a variable/,
		);
		const app = parseCompose(
			"services:\n  app:\n    image: nginx\n    command: echo $$HOME\n",
			"compose.yaml",
		);
		expect(app.services[0]?.command).toEqual(["echo", "$HOME"]);
	});

	test("refuses environment variables without a value", () => {
		expect(
			refusal(
				"services:\n  app:\n    image: nginx\n    environment: [TOKEN]\n",
			),
		).toMatch(/TOKEN has no value/);
	});

	test("refuses circles, unknown services and too many services", () => {
		expect(
			refusal(`
services:
  a: { image: x, depends_on: [b] }
  b: { image: x, depends_on: [a] }
`),
		).toMatch(/in a circle: a → b → a/);
		expect(refusal("services:\n  a: { image: x, depends_on: [db] }\n")).toBe(
			'service "a" depends on "db", which is not a service',
		);
		const six = Array.from({ length: 6 }, (_, i) => `  s${i}: { image: x }`);
		expect(refusal(`services:\n${six.join("\n")}\n`)).toMatch(/at most 5/);
	});

	test("refuses service names petri. can't use", () => {
		expect(refusal("services:\n  Web: { image: x }\n")).toMatch(
			/lower-case letters/,
		);
		expect(refusal("services:\n  next: { image: x }\n")).toMatch(/reserved/);
	});

	test("refuses image references that aren't one", () => {
		expect(
			refusal('services:\n  a: { image: "nginx\\nRUN rm -rf /" }\n'),
		).toMatch(/not a valid image reference/);
	});

	test("refuses build contexts outside the source", () => {
		expect(refusal("services:\n  a: { build: /etc }\n")).toMatch(
			/must be a directory in the source/,
		);
		expect(
			refusal("services:\n  a: { build: 'https://github.com/x/y.git' }\n"),
		).toMatch(/must be a directory in the source/);
	});

	test("refuses more memory than the culture has", () => {
		expect(
			refusal(`
services:
  a: { image: x }
  b: { image: x, depends_on: [a] }
x-petri:
  memory: { a: 1g, b: 1g }
`),
		).toMatch(/more than the culture's 1536 MB/);
	});

	test("ignores what doesn't matter, with a note", () => {
		const app = parseCompose(
			`
name: demo
version: "3.9"
networks: { back: {} }
volumes: { data: {} }
services:
  db:
    image: postgres
    restart: always
    volumes: [data:/var/lib/postgresql/data]
`,
			"compose.yaml",
		);
		expect(app.notes).toEqual([
			'compose.yaml: "networks" is ignored: all services share the culture\'s network',
			'service "db": "restart" is ignored: petri. restarts services itself once the app is healthy',
		]);
	});

	test("makes volumes and the paths x-petri lists scratch space", () => {
		const app = parseCompose(
			`
volumes:
  pgdata:
services:
  db:
    image: postgres:17-alpine
    volumes:
      - pgdata:/var/lib/postgresql/data/
  api:
    image: api
    depends_on: [db]
    volumes:
      - ./docs-inbox:/documents:rw
      - type: volume
        target: /cache
  web:
    image: web
    depends_on: [api]
x-petri:
  storage:
    api: [/documents]
    web: /tmp/uploads
`,
			"compose.yaml",
		);
		const storage = Object.fromEntries(
			app.services.map((service) => [service.name, service.storage]),
		);
		const share = COMPOSE_LIMITS.storageBytes / 4;
		expect(storage.db).toEqual([
			{
				volume: "v-pgdata",
				path: "/var/lib/postgresql/data",
				sizeBytes: share,
			},
		]);
		expect(storage.api?.map((mount) => mount.path)).toEqual([
			"/cache",
			"/documents",
		]);
		expect(storage.api?.[0]?.volume).toMatch(/^p-api-[0-9a-f]{12}$/);
		expect(storage.web).toMatchObject([
			{ path: "/tmp/uploads", sizeBytes: share },
		]);
		expect(app.notes).toEqual([
			'service "api": /documents is scratch space; the files of ./docs-inbox are not copied',
		]);
	});

	test("shares a named volume between services", () => {
		const app = parseCompose(
			`
volumes: { shared: {} }
services:
  a: { image: x, volumes: ["shared:/data"] }
  b: { image: x, depends_on: [a], volumes: ["shared:/srv/data"] }
`,
			"compose.yaml",
		);
		expect(app.services.map((s) => s.storage)).toEqual([
			[
				{
					volume: "v-shared",
					path: "/data",
					sizeBytes: COMPOSE_LIMITS.storageBytes,
				},
			],
			[
				{
					volume: "v-shared",
					path: "/srv/data",
					sizeBytes: COMPOSE_LIMITS.storageBytes,
				},
			],
		]);
	});

	test.each([
		[
			"services:\n  app: { image: x, volumes: ['./data:/data'] }\n",
			'service "app": volume "./data:/data" is a host path; services get no host paths. For scratch space there instead, add to the Compose file: x-petri: { storage: { app: [/data] } }',
		],
		[
			"services:\n  app: { image: x, volumes: ['data:/data'] }\n",
			'service "app" uses volume "data", which the top-level "volumes" doesn\'t declare',
		],
		[
			"volumes: { data: { driver: nfs } }\nservices:\n  app: { image: x }\n",
			/drivers, driver options and external volumes are not supported/,
		],
		[
			"services:\n  app: { image: x, volumes: ['relative:path:ro'] }\n",
			/"path" is not an absolute path/,
		],
		[
			"services:\n  app: { image: x, volumes: [/data, /data/] }\n",
			'service "app": "/data" is mounted twice',
		],
		[
			"services:\n  app: { image: x, volumes: [{ type: npipe, target: /x }] }\n",
			/volumes of type "npipe" are not supported/,
		],
		[
			"services:\n  app: { image: x }\nx-petri: { storage: { other: [/data] } }\n",
			/names "other", which is not a service/,
		],
		[
			"services:\n  app: { image: x }\nx-petri: { storage: { app: [/] } }\n",
			/"\/" is not an absolute path/,
		],
		[
			`services:\n  app:\n    image: x\n    volumes: [${Array.from({ length: 9 }, (_, i) => `/d${i}`).join(", ")}]\n`,
			/9 volumes; a culture may have at most 8/,
		],
	])("refuses storage it can't give: %#", (text, message) => {
		expect(refusal(text)).toMatch(message);
	});

	test("reads merge keys", () => {
		const app = parseCompose(
			`
x-common: &common
  environment: { MODE: demo }
services:
  app:
    <<: *common
    image: nginx
`,
			"compose.yaml",
		);
		expect(app.services[0]?.environment).toEqual({ MODE: "demo" });
	});

	test("refuses what isn't a Compose file", () => {
		expect(refusal("just text")).toBe("compose.yaml has no services");
		expect(refusal("services: [")).toMatch(/is not valid YAML/);
	});
});

test("splitWords splits like a shell", () => {
	expect(splitWords(`sh -c 'echo "a b"' "c d" e\\ f`)).toEqual([
		"sh",
		"-c",
		'echo "a b"',
		"c d",
		"e f",
	]);
	expect(splitWords('""')).toEqual([""]);
});

test("parseDuration and parseSize", () => {
	expect(parseDuration("1m30s")).toBe(90e9);
	expect(parseDuration("500ms")).toBe(5e8);
	expect(parseSize("256m")).toBe(256 * MB);
	expect(parseSize("1g")).toBe(1024 * MB);
	expect(parseSize(1024)).toBe(1024);
});
