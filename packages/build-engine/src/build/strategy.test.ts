import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { BuildError, chooseStrategy } from "./buildkit.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function context(files: Record<string, string> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "petri-strategy-"));
	dirs.push(dir);
	for (const [name, content] of Object.entries(files)) {
		writeFileSync(join(dir, name), content);
	}
	return dir;
}

async function refusal(promise: Promise<unknown>): Promise<BuildError> {
	const error = await promise.then(
		() => null,
		(caught: unknown) => caught,
	);
	expect(error).toBeInstanceOf(BuildError);
	return error as BuildError;
}

describe("auto", () => {
	test("builds the Dockerfile if there is one", async () => {
		const dir = context({ Dockerfile: "FROM scratch\n", "package.json": "{}" });
		expect(await chooseStrategy(dir, "auto")).toEqual({
			provider: "dockerfile",
			reason: "Building the Dockerfile",
		});
	});

	test("uses buildpacks without one", async () => {
		const dir = context({ "package.json": "{}" });
		expect(await chooseStrategy(dir, "auto")).toEqual({
			provider: "buildpack",
			reason: "No Dockerfile: building with buildpacks (Paketo)",
		});
	});

	test("refuses a Dockerfile that is a link or a directory", async () => {
		const linked = context();
		symlinkSync("/etc/passwd", join(linked, "Dockerfile"));
		const directory = context();
		mkdirSync(join(directory, "Dockerfile"));
		for (const dir of [linked, directory]) {
			const error = await refusal(chooseStrategy(dir, "auto"));
			expect(error.code).toBe("no_dockerfile");
			expect(error.message).toContain("regular file");
		}
	});
});

describe("compose", () => {
	test("auto picks a Compose file without a Dockerfile", async () => {
		const dir = context({
			"docker-compose.yml": "services: {}\n",
			"compose.yaml": "services: {}\n",
		});
		expect(await chooseStrategy(dir, "auto")).toEqual({
			provider: "compose",
			reason: "No Dockerfile: building the services of compose.yaml",
			composeFile: "compose.yaml",
		});
		const both = context({
			Dockerfile: "FROM scratch\n",
			"compose.yaml": "services: {}\n",
		});
		expect(await chooseStrategy(both, "auto")).toMatchObject({
			provider: "dockerfile",
		});
	});

	test("compose uses the named file, even next to a Dockerfile", async () => {
		const dir = context({
			Dockerfile: "FROM scratch\n",
			"demo.yml": "services: {}\n",
		});
		expect(await chooseStrategy(dir, "compose", "demo.yml")).toMatchObject({
			provider: "compose",
			composeFile: "demo.yml",
		});
		const missing = await refusal(chooseStrategy(dir, "compose"));
		expect(missing.code).toBe("invalid_compose");
		expect(missing.message).toMatch(/^No Compose file found/);
	});

	test("refuses a Compose file that leads out of the build directory", async () => {
		const dir = context();
		symlinkSync("/etc", join(dir, "etc"));
		const error = await refusal(chooseStrategy(dir, "compose", "etc/hosts"));
		expect(error.message).toContain("points outside the build directory");
	});
});

describe("chosen", () => {
	test("dockerfile needs one", async () => {
		const error = await refusal(chooseStrategy(context(), "dockerfile"));
		expect(error.code).toBe("no_dockerfile");
		expect(error.message).toContain('build.strategy "auto"');
		expect(
			await chooseStrategy(context({ Dockerfile: "" }), "dockerfile"),
		).toMatchObject({ provider: "dockerfile" });
	});

	test("buildpacks ignores a Dockerfile", async () => {
		const dir = context({ Dockerfile: "FROM scratch\n" });
		expect(await chooseStrategy(dir, "buildpacks")).toEqual({
			provider: "buildpack",
			reason: "Building with buildpacks (build.strategy: buildpacks)",
		});
	});
});
