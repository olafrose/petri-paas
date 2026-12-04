import { expect, test } from "@playwright/test";
import {
	expectLabWords,
	fixtureZip,
	imageFixture,
	loadedWidth,
	statusStamp,
	unique,
} from "./helpers.ts";

test("the API's validation shows next to the field", async ({ page }) => {
	await page.goto("/admin/cultures/new");
	await page.getByLabel("Repository").fill("http://plain-http.example.com/app");
	await page.getByLabel("Experiment").fill(unique("e2e"));
	await page.getByRole("button", { name: "Grow culture" }).click();

	await expect(page.getByText("Please check the marked fields.")).toBeVisible();
	const repository = page.getByLabel("Repository");
	await expect(repository).toHaveAttribute("aria-invalid", "true");
	await expect(repository).toHaveAccessibleDescription("Invalid URL");
	await expect(page).toHaveURL(/\/admin\/cultures\/new$/);
});

test("deploy a ZIP, open it, stop, start and delete it", async ({
	page,
	context,
	browser,
}) => {
	const project = unique("e2e");
	await page.goto("/admin/cultures/new");
	await page.getByRole("button", { name: "ZIP upload" }).click();
	await page.getByLabel("ZIP archive").setInputFiles(fixtureZip("hello"));
	await page.getByLabel("Experiment").fill(project);
	await page.getByLabel("Name").fill("first");
	await page.getByRole("button", { name: "Grow culture" }).click();

	// The culture page follows the build live, without reloading.
	await expect(page).toHaveURL(/\/admin\/cultures\/[0-9a-f-]+$/);
	await expect(statusStamp(page)).toHaveText("ready", { timeout: 90_000 });
	await expect(page.getByText(/^Ready at http/)).toBeVisible();
	await expectLabWords(page);
	await expect(page.locator("pre").last()).toContainText(
		"[petri] Building image",
	);

	// The app's own output, fetched through the worker.
	const output = page.locator("section", { hasText: "App output" });
	await expect(output.locator("pre")).toContainText(
		/\d\d:\d\d:\d\dZ hello app started/,
	);
	await expect(output.getByText(/app running/)).toBeVisible();
	await output.getByRole("button", { name: "Refresh" }).click();
	await expect(output.locator("pre")).toContainText("hello app started");

	// The preview answers through the edge proxy.
	const url = await page.locator("dd a[target=_blank]").getAttribute("href");
	expect(url).toContain(`${project}-first.`);
	const preview = await context.newPage();
	await preview.goto(url as string);
	await expect(preview.getByRole("heading")).toHaveText(
		"Hello from an end-to-end test",
	);
	await preview.close();

	// Featured on its experiment's page, it appears in the public gallery.
	await page
		.getByRole("link", { name: new RegExp(`EXP-\\d+ ${project}`) })
		.click();
	await expect(page.getByRole("heading", { name: "Cultures" })).toBeVisible();
	await expectLabWords(page);
	await page.getByRole("link", { name: "Edit" }).click();
	await page.getByLabel("Description").fill("Says hello.");
	await page.getByLabel("Notes").fill("SECRET-NOTE: never public");
	await page
		.getByLabel("Featured culture")
		.selectOption({ label: "first (ready)" });
	await page.getByRole("button", { name: "Save" }).click();
	await expect(page.getByText("In the gallery, with “first”.")).toBeVisible();
	await page.getByLabel("Upload image").setInputFiles(imageFixture);
	await expect(page.getByRole("img", { name: /^Preview of/ })).toBeVisible();

	// The card shows the image, served publicly: a signed-out visitor,
	// without JavaScript (the gallery is server-rendered).
	const visitor = await browser.newContext({
		storageState: { cookies: [], origins: [] },
		javaScriptEnabled: false,
	});
	const gallery = await visitor.newPage();
	await gallery.goto("/");
	const card = gallery.locator("li", { hasText: "Says hello." });
	await expect(card).toBeVisible();
	const image = card.locator("img");
	await expect(image).toHaveAttribute(
		"src",
		/^\/api\/v1\/gallery\/.+\/image\?v=\d+$/,
	);
	await expect.poll(() => image.evaluate(loadedWidth)).toBe(40);
	await expect(card.getByText("first", { exact: true })).toBeVisible();
	await expect(card.getByText("ready")).toBeVisible();

	// Try it opens the app.
	const [app] = await Promise.all([
		visitor.waitForEvent("page"),
		card.getByRole("link", { name: /^Try / }).click(),
	]);
	await expect(app.getByRole("heading")).toHaveText(
		"Hello from an end-to-end test",
	);
	await app.close();

	// Nothing private reaches the public pages: notes, ids, the source.
	// (The admin page open in `page` is the project's: its id ends the URL.)
	const projectId = new URL(page.url()).pathname.split("/").pop() as string;
	const listed = await gallery.content();
	expect(listed).not.toContain("SECRET-NOTE");
	expect(listed).not.toContain(projectId);
	expect(listed).not.toMatch(/uploadId|projectId|featuredDeploymentId/);

	// Its own page, for sharing: the link preview shows its image.
	await card.getByRole("link", { name: project, exact: true }).click();
	await expect(gallery).toHaveURL(new RegExp(`/experiments/${project}$`));
	await expect(gallery.getByRole("heading", { level: 1 })).toHaveText(project);
	const meta = (property: string) =>
		gallery.locator(`meta[property="${property}"]`).getAttribute("content");
	expect(await meta("og:title")).toBe(project);
	expect(await meta("og:description")).toBe("Says hello.");
	expect(await meta("og:image")).toMatch(
		new RegExp(
			`^http://localhost:\\d+/api/v1/gallery/${project}/image\\?v=\\d+$`,
		),
	);
	const html = await gallery.content();
	expect(html).not.toContain("SECRET-NOTE");
	expect(html).not.toContain(projectId);
	await visitor.close();

	// Listed on the overview, with a link to open it.
	await page.goto("/admin");
	const entry = page.locator("li", { hasText: project }).first();
	await expect(entry.getByText("ready")).toBeVisible();
	await expect(entry.getByRole("link", { name: "Open ↗" })).toBeVisible();
	await entry.getByRole("link", { name: "first" }).click();

	await page.getByRole("button", { name: "Stop" }).click();
	await expect(statusStamp(page)).toHaveText("stopped", { timeout: 30_000 });
	// The status changes when stopping is asked for; the app itself stops
	// a moment later. The output is a snapshot: refresh until it shows.
	await expect(async () => {
		await output.getByRole("button", { name: "Refresh" }).click();
		await expect(output.getByText(/app exited/)).toBeVisible({ timeout: 2000 });
	}).toPass({ timeout: 20_000 });
	await expect(output.locator("pre")).toContainText("hello app started");

	await page.getByRole("button", { name: "Start" }).click();
	await expect(statusStamp(page)).toHaveText("ready", { timeout: 60_000 });

	page.once("dialog", (dialog) => dialog.accept());
	await page.getByRole("button", { name: "Delete" }).click();
	await expect(statusStamp(page)).toHaveText("deleted", { timeout: 60_000 });
	await expect(page.getByRole("button", { name: "Start" })).toHaveCount(0);
	await expect(
		output.getByText("The app was removed with the deployment."),
	).toBeVisible();

	// With its deployment gone, the experiment can be deleted too.
	await page
		.getByRole("link", { name: new RegExp(`EXP-\\d+ ${project}`) })
		.click();
	await expect(
		page.getByText("1 deleted culture (history kept)"),
	).toBeVisible();
	page.once("dialog", (dialog) => dialog.accept());
	await page.getByRole("button", { name: "Delete experiment" }).click();
	await expect(page).toHaveURL((url) => url.pathname === "/admin");
	await expect(page.getByText(project)).toHaveCount(0);
});

test("a culture's lifecycle: time left, extend, permanent and back", async ({
	page,
}) => {
	const project = unique("e2e-lifecycle");
	await page.goto("/admin/cultures/new");
	await page.getByRole("button", { name: "ZIP upload" }).click();
	await page.getByLabel("ZIP archive").setInputFiles(fixtureZip("hello"));
	await page.getByLabel("Experiment").fill(project);
	await page.locator("input[name=ttlHours]").fill("5");
	await page.getByRole("button", { name: "Grow culture" }).click();
	await expect(page).toHaveURL(/\/admin\/cultures\/[0-9a-f-]+$/);
	const culture = page.url();
	const lifecycle = page.locator("dd", { hasText: "temporary" });
	await expect(lifecycle).toContainText("expires in 5 hours");

	// The experiment marks it: it expires within a day.
	await page
		.getByRole("link", { name: new RegExp(`EXP-\\d+ ${project}`) })
		.click();
	await expect(page.getByText("expires in 5 hours")).toBeVisible();

	await page.goto(culture);
	await page.getByRole("button", { name: "Extend" }).click();
	await expect(lifecycle).toContainText("expires in 48 hours");
	await expect(page.getByText("Extended: expires in 48 hours")).toBeVisible();
	await page
		.getByRole("link", { name: new RegExp(`EXP-\\d+ ${project}`) })
		.click();
	await expect(page.getByRole("heading", { name: "Cultures" })).toBeVisible();
	await expect(page.getByText(/expires in/)).toHaveCount(0);

	// Switch to permanent and back.
	await page.goto(culture);
	await page.getByRole("button", { name: "Keep" }).click();
	const permanent = page.locator("dd", { hasText: "permanent" });
	await expect(permanent).toBeVisible();
	await expect(permanent).not.toContainText("expires in");
	await expect(page.getByRole("button", { name: "Extend" })).toHaveCount(0);
	await expect(page.getByText("Kept: permanent, no expiry")).toBeVisible();
	await expectLabWords(page);

	await page.getByRole("button", { name: "Make temporary" }).click();
	await expect(lifecycle).toContainText("expires in 48 hours");
	await expect(
		page.getByText("Temporary again: expires in 48 hours"),
	).toBeVisible();
	await expect(
		page.getByRole("button", { name: "Make temporary" }),
	).toHaveCount(0);

	page.once("dialog", (dialog) => dialog.accept());
	await page.getByRole("button", { name: "Delete" }).click();
	await expect(statusStamp(page)).toHaveText("deleted", { timeout: 60_000 });
});

test("redeploy a new version to the same address", async ({
	page,
	context,
}) => {
	const project = unique("e2e-redeploy");
	await page.goto("/admin/cultures/new");
	await page.getByRole("button", { name: "ZIP upload" }).click();
	await page.getByLabel("ZIP archive").setInputFiles(fixtureZip("hello"));
	await page.getByLabel("Experiment").fill(project);
	await page.getByRole("button", { name: "Grow culture" }).click();
	await expect(statusStamp(page)).toHaveText("ready", { timeout: 90_000 });
	const url = (await page
		.locator("dd a[target=_blank]")
		.getAttribute("href")) as string;

	// A new archive, with a changed page.
	await page
		.getByLabel("New archive (optional)")
		.setInputFiles(
			fixtureZip("hello", (_, text) =>
				text.replace("Hello from", "Hello again from"),
			),
		);
	await page.getByRole("button", { name: "Redeploy" }).click();
	// The culture stays ready while the new batch grows.
	await expect(
		page.getByText("growing a new batch", { exact: true }),
	).toBeVisible();
	await expect(statusStamp(page)).toHaveText("ready");
	// One build at a time.
	await expect(page.getByRole("button", { name: "Redeploy" })).toHaveCount(0);
	await expect(page.getByText(/with the new batch$/)).toBeVisible({
		timeout: 90_000,
	});
	await expect(
		page.getByText("growing a new batch", { exact: true }),
	).toHaveCount(0);
	await expectLabWords(page);

	const builds = page.locator("section", { hasText: "Builds" }).locator("li");
	await expect(builds).toHaveCount(2);
	await expect(builds.getByText("succeeded")).toHaveCount(2);

	// Same address, new version.
	const preview = await context.newPage();
	await preview.goto(url);
	await expect(preview.getByRole("heading")).toHaveText(
		"Hello again from an end-to-end test",
	);
	await preview.close();

	page.once("dialog", (dialog) => dialog.accept());
	await page.getByRole("button", { name: "Delete" }).click();
	await expect(statusStamp(page)).toHaveText("deleted", { timeout: 60_000 });
});

test("settings and secrets reach the app; a restart applies a change", async ({
	page,
	context,
}) => {
	const secret = "s3cret-weather-key";
	const project = unique("e2e-settings");
	await page.goto("/admin/cultures/new");
	await page.getByRole("button", { name: "ZIP upload" }).click();
	await page.getByLabel("ZIP archive").setInputFiles(fixtureZip("settings"));
	await page.getByLabel("Experiment").fill(project);
	const settings = page.getByRole("group", { name: "Settings" });
	await settings.getByRole("button", { name: "Add setting" }).click();
	await settings.getByLabel("Name 1").fill("GREETING");
	await settings.getByLabel("Value 1").fill("hello");
	await settings.getByRole("button", { name: "Add setting" }).click();
	await settings.getByLabel("Name 2").fill("WEATHER_KEY");
	await settings.getByLabel("Value 2").fill(secret);
	await settings.getByRole("checkbox").nth(1).check();
	await expect(settings.getByLabel("Value 2")).toHaveAttribute(
		"type",
		"password",
	);
	await page.getByRole("button", { name: "Grow culture" }).click();
	await expect(statusStamp(page)).toHaveText("ready", { timeout: 90_000 });

	// Shown by name; the secret's value never.
	const section = page.locator("section", {
		has: page.getByRole("heading", { name: "Settings" }),
	});
	await expect(section.getByText("hello", { exact: true })).toBeVisible();
	await expect(section.getByText("secret, set")).toBeVisible();
	expect(await page.content()).not.toContain(secret);
	// The app printed it; its output shows it masked.
	const output = page.locator("section", { hasText: "App output" });
	await expect(output.locator("pre")).toContainText("key is ***");

	const url = (await page
		.locator("dd a[target=_blank]")
		.getAttribute("href")) as string;
	const preview = await context.newPage();
	await preview.goto(url);
	await expect(preview.getByRole("heading")).toHaveText(`hello ${secret}`);

	// A change, with the secret left as it is, waits for a restart.
	await section.getByRole("button", { name: "Edit settings" }).click();
	await expect(settings.getByLabel("Value 2")).toHaveAttribute(
		"placeholder",
		"unchanged",
	);
	await settings.getByLabel("Value 1").fill("bonjour");
	await page.getByRole("button", { name: "Save settings" }).click();
	await expect(section.getByText("bonjour", { exact: true })).toBeVisible();
	await expect(
		page.getByText("settings changed", { exact: true }),
	).toBeVisible();
	await section.getByRole("button", { name: "Restart" }).click();
	await expect(page.getByText("settings changed", { exact: true })).toHaveCount(
		0,
		{
			timeout: 60_000,
		},
	);
	await expect(statusStamp(page)).toHaveText("ready", { timeout: 60_000 });
	await preview.reload();
	await expect(preview.getByRole("heading")).toHaveText(`bonjour ${secret}`);
	await preview.close();

	page.once("dialog", (dialog) => dialog.accept());
	await page.getByRole("button", { name: "Delete" }).click();
	await expect(statusStamp(page)).toHaveText("deleted", { timeout: 60_000 });
});

test("rename a culture and move it to another address", async ({
	page,
	context,
}) => {
	const project = unique("e2e-rename");
	await page.goto("/admin/cultures/new");
	await page.getByRole("button", { name: "ZIP upload" }).click();
	await page.getByLabel("ZIP archive").setInputFiles(fixtureZip("hello"));
	await page.getByLabel("Experiment").fill(project);
	await page.getByLabel("Name").fill("typo");
	await page.getByRole("button", { name: "Grow culture" }).click();
	await expect(statusStamp(page)).toHaveText("ready", { timeout: 90_000 });
	const oldUrl = (await page
		.locator("dd a[target=_blank]")
		.getAttribute("href")) as string;

	// The new address shows before saving.
	const subdomain = unique("e2e-moved");
	await page.getByRole("button", { name: "Rename" }).click();
	await page.getByLabel("Name").fill("fixed");
	await page.getByLabel("Subdomain").fill(subdomain);
	await expect(page.getByText("New address:")).toContainText(`//${subdomain}.`);
	await page.getByRole("button", { name: "Save" }).click();

	await expect(page.getByRole("heading", { level: 1 })).toHaveText("fixed");
	await expect(page.getByText('Renamed from "typo" to "fixed"')).toBeVisible();
	await expect(page.getByText(/^Moved from http/)).toBeVisible();
	await expectLabWords(page);
	const newUrl = (await page
		.locator("dd a[target=_blank]")
		.getAttribute("href")) as string;
	expect(newUrl).toContain(`//${subdomain}.`);

	// The worker moves the route within moments.
	const preview = await context.newPage();
	await expect(async () => {
		await preview.goto(newUrl);
		await expect(preview.getByRole("heading")).toHaveText(
			"Hello from an end-to-end test",
			{ timeout: 1000 },
		);
	}).toPass({ timeout: 30_000 });
	await preview.goto(oldUrl);
	await expect(preview.locator("body")).toHaveText(
		"No preview at this address.",
	);
	await preview.close();

	// Its experiment lists it by its new name.
	await page
		.getByRole("link", { name: new RegExp(`EXP-\\d+ ${project}`) })
		.click();
	await expect(page.getByRole("heading", { name: "Cultures" })).toBeVisible();
	await expect(page.getByText("fixed")).toBeVisible();
	await expect(page.getByText("typo")).toHaveCount(0);

	await page.getByText("fixed").click();
	page.once("dialog", (dialog) => dialog.accept());
	await page.getByRole("button", { name: "Delete" }).click();
	await expect(statusStamp(page)).toHaveText("deleted", { timeout: 60_000 });
});

test("an experiment with cultures can't be deleted yet", async ({ page }) => {
	const project = unique("e2e-keep");
	await page.goto("/admin/cultures/new");
	await page.getByRole("button", { name: "ZIP upload" }).click();
	await page.getByLabel("ZIP archive").setInputFiles(fixtureZip("hello"));
	await page.getByLabel("Experiment").fill(project);
	await page.getByRole("button", { name: "Grow culture" }).click();
	await expect(page).toHaveURL(/\/admin\/cultures\/[0-9a-f-]+$/);

	await page
		.getByRole("link", { name: new RegExp(`EXP-\\d+ ${project}`) })
		.click();
	const remove = page.getByRole("button", { name: "Delete experiment" });
	await expect(remove).toBeDisabled();
	await expect(remove).toHaveAccessibleDescription(/^Delete its culture first/);
});

test("pages speak of experiments and cultures", async ({ page }) => {
	for (const path of [
		"/",
		"/admin",
		"/admin/cultures/new",
		"/admin/experiments/new",
		"/admin/api-keys",
		"/admin/settings",
		"/admin/access-requests",
	]) {
		await page.goto(path);
		await expectLabWords(page);
	}
});

test("the old admin paths lead to the new ones", async ({ page }) => {
	await page.goto("/admin/deploy?project=some-experiment");
	await expect(page).toHaveURL(
		/\/admin\/cultures\/new\?project=some-experiment$/,
	);
	await expect(page.getByLabel("Experiment")).toHaveValue("some-experiment");
	await page.goto("/admin/projects/new");
	await expect(page).toHaveURL(/\/admin\/experiments\/new$/);
});
