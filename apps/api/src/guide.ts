import { TTL_HOURS } from "@petri/contracts";
import type { Access } from "./access.ts";

/** An endpoint the guide names, with the access it claims. */
export interface GuideEndpoint {
	method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
	/** As registered, e.g. /api/v1/deployments/:id */
	path: string;
	access: Access;
	text: string;
}

/** The endpoints table; a test checks each against the real routes. */
export const GUIDE_ENDPOINTS: GuideEndpoint[] = [
	{
		method: "POST",
		path: "/api/v1/access-requests",
		access: "public",
		text: "Ask the owner for a key",
	},
	{
		method: "POST",
		path: "/api/v1/access-requests/token",
		access: "public",
		text: "Collect the key once granted",
	},
	{
		method: "GET",
		path: "/api/v1/api-keys/current",
		access: "apiKey",
		text: "Your key: name, scopes, expiry",
	},
	{
		method: "GET",
		path: "/api/v1/settings",
		access: { scope: "deploy:read" },
		text: "Limits in force (upload size, build time, memory, TTL)",
	},
	{
		method: "GET",
		path: "/api/v1/projects",
		access: { scope: "deploy:read" },
		text: "Experiments",
	},
	{
		method: "PATCH",
		path: "/api/v1/projects/:id",
		access: { scope: "deploy:update" },
		text: "Describe an experiment (name, description, notes)",
	},
	{
		method: "POST",
		path: "/api/v1/deployments",
		access: { scope: "deploy:create" },
		text: "Grow a culture from Git",
	},
	{
		method: "POST",
		path: "/api/v1/deployments/upload",
		access: { scope: "deploy:create" },
		text: "Grow a culture from a ZIP archive",
	},
	{
		method: "GET",
		path: "/api/v1/deployments",
		access: { scope: "deploy:read" },
		text: "Cultures (`?project=<slug>`, `?status=`)",
	},
	{
		method: "GET",
		path: "/api/v1/deployments/:id",
		access: { scope: "deploy:read" },
		text: "One culture: `status`, `url`, `latestBuild`; `?wait=60` for the next change",
	},
	{
		method: "GET",
		path: "/api/v1/deployments/:id/events",
		access: { scope: "deploy:read" },
		text: "Its history (`?after=<id>`)",
	},
	{
		method: "GET",
		path: "/api/v1/deployments/:id/events/stream",
		access: { scope: "deploy:read" },
		text: "The same, live (Server-Sent Events)",
	},
	{
		method: "GET",
		path: "/api/v1/deployments/:id/logs",
		access: { scope: "deploy:read" },
		text: "Build log (`?build=<id>`); `?source=runtime` for the app's output",
	},
	{
		method: "GET",
		path: "/api/v1/deployments/:id/builds",
		access: { scope: "deploy:read" },
		text: "Its builds, newest first, with commit and result",
	},
	{
		method: "PATCH",
		path: "/api/v1/deployments/:id",
		access: { scope: "deploy:update" },
		text: 'Rename, move or extend it (`{"name": ...}`, `{"subdomain": ...}`, `{"lifecycle": {"mode": "temporary", "ttlHours": 48}}`)',
	},
	{
		method: "POST",
		path: "/api/v1/deployments/:id/redeploy",
		access: { scope: "deploy:update" },
		text: 'Build again from Git (`{"ref": ...}` to change it)',
	},
	{
		method: "POST",
		path: "/api/v1/deployments/:id/upload",
		access: { scope: "deploy:update" },
		text: "Build again from a new ZIP archive",
	},
	{
		method: "PUT",
		path: "/api/v1/deployments/:id/env",
		access: { scope: "deploy:update" },
		text: "Replace its settings (environment variables, secrets)",
	},
	{
		method: "POST",
		path: "/api/v1/deployments/:id/restart",
		access: { scope: "deploy:update" },
		text: "Restart with the current settings, no build",
	},
	{
		method: "POST",
		path: "/api/v1/deployments/:id/stop",
		access: { scope: "deploy:update" },
		text: "Stop",
	},
	{
		method: "POST",
		path: "/api/v1/deployments/:id/start",
		access: { scope: "deploy:update" },
		text: "Start again",
	},
	{
		method: "DELETE",
		path: "/api/v1/deployments/:id",
		access: { scope: "deploy:delete" },
		text: "Delete (the history stays)",
	},
];

const accessText = (access: Access) =>
	access === "public"
		? "no key"
		: access === "owner"
			? "owner only"
			: access === "apiKey"
				? "any key"
				: `\`${access.scope}\``;

/**
 * How to use petri., for coding assistants: one page, in Markdown,
 * with this instance's addresses.
 */
export function renderGuide({
	publicUrl,
	previewBaseUrl,
}: {
	publicUrl: string;
	previewBaseUrl: string;
}): string {
	const api = new URL("/api/v1", publicUrl).toString();
	const previewHost = new URL(previewBaseUrl).host;
	const previewScheme = new URL(previewBaseUrl).protocol;
	const table = GUIDE_ENDPOINTS.map(
		(e) =>
			`| \`${e.method} ${e.path}\` | ${accessText(e.access)} | ${e.text} |`,
	).join("\n");

	return `# petri. — a guide for coding assistants

petri. (${publicUrl}) is a personal lab for trying out apps. Read this
page in full before you start; it is short.

## Words

- An **experiment** is one idea, with a number (EXP-007), a description
  and the owner's notes. The API calls it a **project**.
- A **culture** is one running version of an experiment, built from Git
  or a ZIP archive, at its own address. The API calls it a
  **deployment**. An experiment grows many cultures.
- The **gallery** (${publicUrl}) shows the experiments the owner chose,
  publicly.

Talk to your user in petri.'s words (experiment, culture); call the API
by its own (project, deployment).

## 1. Get access

You need an API key. Ask for one, and let the owner grant it:

\`\`\`sh
curl -X POST ${api}/access-requests \\
  -H 'content-type: application/json' \\
  -d '{"name": "<you> on <machine>", "scopes": ["deploy:read", "deploy:create", "deploy:update"], "reason": "<what for>"}'
\`\`\`

The answer holds \`userCode\`, \`reviewUrl\`, \`pollToken\`, \`expiresAt\`
(15 minutes) and \`interval\` (seconds).

1. Show your user the **code and the link**, and ask them to grant the
   request there. Never show the poll token.
2. Every \`interval\` seconds, \`POST ${api}/access-requests/token\` with
   \`{"pollToken": "..."}\`. It answers \`{"status": "pending"}\` until
   the owner decides, then \`denied\`, \`expired\`, or \`granted\` with
   the key in \`key\`. Polling faster answers 429 \`slow_down\`.
3. The key is given out **once**. Keep it where your user's secrets
   live (an environment variable, a credentials file outside the
   repository); never print it, commit it or put it in a culture.
   Send it as \`Authorization: Bearer <key>\`.

Ask only for the scopes you need. \`deploy:delete\` is rarely needed;
the owner may grant fewer scopes than you asked for.

To see what a key may do, before trying, and when it expires:

\`\`\`sh
curl ${api}/api-keys/current -H "Authorization: Bearer $PETRI_KEY"
\`\`\`

It answers the key's \`name\`, \`scopes\` and \`expiresAt\` (\`null\`:
never). A 401 means the key is wrong, revoked or expired: ask for a
new one.

## 2. Grow a culture

The app must answer HTTP on one port, on all interfaces
(\`0.0.0.0\`), not only localhost. Any HTTP answer below 500 counts as
healthy, if it comes within the health-check time (see the settings).

- With a **Dockerfile**, petri. builds it. The port comes from
  \`EXPOSE\`, or set \`build.port\`.
- Without one, **buildpacks** (Paketo) build Node.js, Python, Go, Java,
  Ruby, PHP and .NET apps from their usual files (\`package.json\`,
  \`requirements.txt\`, \`go.mod\`, …). The app must listen on
  \`$PORT\` (8080, or \`build.port\`). Node.js starts with
  \`npm start\`; for Python, add a \`Procfile\`
  (\`web: gunicorn --bind 0.0.0.0:$PORT app:app\`). The first such build
  takes longer.
- Several services (e.g. a web app, an API and PostgreSQL) come from a
  **Compose file** (\`compose.yaml\`, \`docker-compose.yml\`, …; another
  name in \`build.compose\`): see below.
- \`build.strategy\` is \`auto\` (the Dockerfile if there is one, else
  a Compose file, else buildpacks); \`dockerfile\`, \`compose\` or
  \`buildpacks\` insists on one. The build log says which was used.

**Compose files.** petri. reads the file and creates each service's
container itself; it never runs \`docker compose\`. Services reach
each other by name (\`db:5432\`) and nothing else reaches them; one is
public: it gets the address and the health check. Name it in an
\`x-petri\` section, unless it is the one service no other depends
on:

\`\`\`yaml
x-petri:
  public: web
  port: 3000          # else build.port, else its EXPOSE
  memory: {db: 256m}  # else an equal share of the culture's memory
  storage:            # scratch space at these paths (see below)
    api: [/documents]
\`\`\`

- Used: \`build\` (\`context\`, \`dockerfile\`, \`args\`, \`target\`),
  \`image\`, \`command\`, \`entrypoint\`, \`environment\` with written-out
  values, \`depends_on\` (also \`condition: service_healthy\`) and
  \`healthcheck\`. Ports and other keys are ignored, with a note in the
  build log.
- Refused, naming the service and the key: \`privileged\`,
  \`network_mode\`, \`pid\`, \`ipc\`, \`cap_add\`, \`devices\`,
  \`security_opt\`, host paths in \`volumes\` (unless \`x-petri\`
  lists them, see below), \`env_file\`, and variables (\`\${VAR}\`):
  write the value, or put it in \`env\`.
- Each service is built (or pulled) in turn, each within the build time;
  the services share the culture's memory. \`GET ${api}/settings\`
  lists both, and how many services a culture may have.
- **Storage** is scratch space, for trying and showing, not for data
  that matters: named volumes, a service's own volumes, and the paths
  \`x-petri: storage\` lists (a host path like \`./data:/data\` is
  refused unless its target is listed; the host's files are not
  copied). The culture's volumes share its storage equally (1 GB, see
  \`GET ${api}/settings\`); writing past that fails with "no space
  left". Data stays through stops, restarts and redeploys, and is gone
  when the culture is deleted or expires. On a host without disk quotas
  the storage is in memory: it counts against the service's memory and
  is lost when the service stops; the build log says which.
- A redeploy keeps a pulled service with storage (the database)
  running as it is, with its data, and replaces the others: they stop
  for the seconds the new ones take to start. Its image can't change on
  that data (refused: delete the culture and grow it again); other
  changes to it apply at the next restart.
- \`?source=runtime&service=<name>\` shows one service's output.

Replace the \`<…>\` placeholders. From a public Git repository
(HTTPS):

\`\`\`sh
curl -X POST ${api}/deployments \\
  -H "Authorization: Bearer $PETRI_KEY" -H 'content-type: application/json' \\
  -d '{"project": "<experiment-slug>", "name": "<culture-name>",
       "source": {"type": "git", "repository": "<https-repository-url>", "ref": "<branch, tag or commit>"}}'
\`\`\`

From local files, as a ZIP archive:

\`\`\`sh
curl -X POST ${api}/deployments/upload \\
  -H "Authorization: Bearer $PETRI_KEY" \\
  -F 'settings={"project": "<experiment-slug>", "name": "<culture-name>"}' \\
  -F 'archive=@<archive.zip>'
\`\`\`

- \`project\` is the experiment's slug (lower case, digits, dashes). A
  new slug starts a new experiment; reuse it for new versions of the
  same idea. List experiments first (\`GET ${api}/projects\`), and an
  experiment's cultures with
  \`GET ${api}/deployments?project=<experiment-slug>\`.
- \`name\` tells cultures apart (defaults to the Git ref, or "upload").
- \`source.directory\` (Git) or \`directory\` (ZIP): where the app
  (or its Dockerfile) is, if not at the top.
- \`lifecycle\` defaults to temporary, ${TTL_HOURS.default} hours
  (\`{"mode": "temporary", "ttlHours": 72}\`, at most ${TTL_HOURS.max}).
  Use \`{"mode": "permanent"}\` only if your user asks.
- A temporary culture **expires** at \`expiresAt\`: its app is removed
  and its status becomes \`expired\`; the history stays. To keep it
  longer, extend it, counted from now:

  \`\`\`sh
  curl -X PATCH ${api}/deployments/<id> \\
    -H "Authorization: Bearer $PETRI_KEY" -H 'content-type: application/json' \\
    -d '{"lifecycle": {"mode": "temporary", "ttlHours": 48}}'
  \`\`\`

  A redeploy grows an expired culture again, for another
  ${TTL_HOURS.default} hours.
- The same request renames a culture (\`{"name": "<new name>"}\`) or
  moves it to another address (\`{"subdomain": "<new-subdomain>"}\`):
  a ready culture answers there within seconds, and no longer at the
  old address. Rename instead of growing a new culture for a typo.
- \`build.args\`: a Dockerfile's build arguments, stored in the image,
  so never put secrets there; for buildpacks, their settings (e.g.
  \`{"BP_NODE_VERSION": "22"}\`).
- \`env\`: the app's **settings**, environment variables of its
  container: \`[{"name": "GREETING", "value": "hello"},
  {"name": "WEATHER_KEY", "value": "<key>", "secret": true}]\`. A
  **secret** is stored encrypted, never shown again (its \`value\` reads
  \`null\`), and masked as \`***\` in the app's output. \`PORT\` and
  names starting with \`PETRI_\` are petri.'s. With a ZIP archive,
  \`env\` goes into \`settings\`. For a Compose file, an entry with
  \`"service": "<name>"\` is only for that service (and wins over the
  file); without, it is for all.
- Check \`GET ${api}/settings\` before uploading: it lists the size,
  time and memory limits.

## 3. Follow it

\`status\` goes \`queued\` → \`cloning\` → \`building\` → \`deploying\` →
\`health_check\` → \`ready\`, or ends in \`failed\`. A build takes from
seconds to a few minutes. Don't poll: ask once per change, and petri.
answers when it happens.

\`\`\`sh
curl -si "${api}/deployments/<id>?wait=60" \\
  -H "Authorization: Bearer $PETRI_KEY" -H 'If-None-Match: <etag>'
\`\`\`

Every answer about a culture (also the one that created it) has an
\`ETag\` header, which changes with \`status\`, \`latestBuild\`, and
\`name\` or \`url\` when the culture is renamed or moved, and
\`lifecycleMode\` or \`expiresAt\` when its lifetime changes, and
\`envPending\` when its settings wait for a restart. Send
the last one you got as \`If-None-Match\`: the answer comes as soon as
the culture differs from it, with the new state and a new \`ETag\`, or
after a minute as **304** (nothing changed; ask again). Keep the
quotes and the \`W/\` of the tag. Without \`If-None-Match\`, it waits
for the next change from the state when your request arrives.
(\`/events/stream\` follows the history live, if you can read
Server-Sent Events.)

- **ready**: \`url\` is the address, by default
  \`${previewScheme}//<experiment-slug>-<culture-name>.${previewHost}\`. Give
  it to your user.
- **failed**: \`latestBuild.errorMessage\` says why; the build log
  (\`GET ${api}/deployments/<id>/logs\`) and the app's output
  (\`?source=runtime\`) say more. Fix the cause and redeploy (4).

## 4. Change it: push, redeploy, follow, look

A new version of the same app goes to the **same culture**, at the same
address; don't grow a new culture for each change.

1. **Push** your commit (Git), or zip the files again (ZIP).
2. **Redeploy**. Git: \`POST ${api}/deployments/<id>/redeploy\` fetches
   the ref again, so a branch picks up your new commits; send
   \`{"ref": "<branch, tag or commit>"}\` to build another one from now
   on. ZIP: send the new archive:

   \`\`\`sh
   curl -X POST ${api}/deployments/<id>/upload \\
     -H "Authorization: Bearer $PETRI_KEY" -F 'archive=@<archive.zip>'
   \`\`\`

3. **Follow** \`latestBuild\` with \`GET ${api}/deployments/<id>?wait=60\`
   and the \`ETag\` of the redeploy's answer, as in section 3: it is
   the new build, \`queued\`, \`running\`, then \`succeeded\` or
   \`failed\` (with \`errorMessage\`; its log is
   \`/logs?build=<latestBuild.id>\`). A **ready** culture stays
   \`ready\` meanwhile: the old version keeps answering until the new
   one passes its health check, and keeps running if it fails (a
   Compose app's only until the new one is built: then it pauses for
   the switch, and comes back if the new one fails). A
   culture that was stopped, failed or expired goes through the statuses
   of section 3 instead.
4. **Look** at \`url\` again: same address, new version.

One build at a time: a redeploy while one is queued or running answers
409. \`GET ${api}/deployments/<id>/builds\` lists them all.

**Settings** change without a build. \`PUT ${api}/deployments/<id>/env\`
with \`{"env": [...]}\` replaces them all; to keep a secret you don't
know, send it as \`{"name": "WEATHER_KEY", "secret": true}\`, without a
value. The app gets them when its container is created next:
\`envPending\` is \`true\` until then.
\`POST ${api}/deployments/<id>/restart\` does that for a ready culture
(it goes through \`deploying\` and \`health_check\` again, and is
unreachable for those seconds); \`start\` does it for a stopped one,
and every build does.

## Ground rules

- Every culture's address can be **opened by anyone who knows it**.
  Don't deploy private data or anything that must not be public.
- Secrets (API keys for a demo's services) go into \`env\` with
  \`"secret": true\`: never into the source, a Dockerfile, build
  arguments or a commit. The app must not show them on its pages.
- Apps can reach the public internet, not the owner's network. They
  can't send mail directly (port 25); use a mail service on port 465 or
  587 with credentials in \`env\`.
- An app may write up to 1 GB to its container's own files (caches,
  temporary files); past that, it is stopped and the culture fails. Data
  belongs in storage (Compose apps, see above).
- Delete or stop only cultures you created in this session, unless your
  user asks otherwise.
- The gallery and an experiment's featured culture are the owner's
  choice: don't change visibility or \`featuredDeploymentId\` unless your
  user asks.
- Errors come as \`{"error": {"code", "message", "details", "help"}}\`.
  401: no or a bad key (\`help\` links to this guide); 403: the key
  lacks a scope (say which to your user); 429: wait as long as
  \`Retry-After\` says, then retry. A key may make 600 requests a minute,
  60 of them changes (anything but \`GET\`) an hour.

## Endpoints

| Endpoint | Access | What |
| --- | --- | --- |
${table}

The full reference, with every field: ${api}/docs (OpenAPI:
${api}/docs/json).
`;
}
