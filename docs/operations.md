# petri. --- Operations

Installing, configuring and upgrading petri. on its production host.
`example.com` and the addresses below are placeholders.

  | What                  | Example               | Where it's set |
  |-----------------------|-----------------------|-------------------------------|
  | Admin panel           | `petri.example.com`   |  DNS, NPM, `PUBLIC_URL`       |
  | Previews              | `*.app.example.com`   |  DNS, NPM, `PREVIEW_BASE_URL` |
  | petri. host (this VM) | `192.168.0.10`        |  `WEB_BIND`, `EDGE_BIND`      |
  | NPM VM                | `192.168.0.5`         |  `NPM_ADDRESS`, firewall      |
  | Admin network (SSH)   | `192.168.0.0/24`      |  firewall                     |

```text
Internet ──443──> router ──> NPM VM (TLS, two static proxy hosts)
                                │ petri.example.com  → 192.168.0.10:3000 (web)
                                │ *.app.example.com  → 192.168.0.10:8080 (edge proxy)
                                ↓
                petri. host: web, API, worker, PostgreSQL, BuildKit,
                Docker socket proxy, edge proxy (Caddy), apps
```

BuildKit can move to a VM of its own: see *Builds on a separate VM*.

Only NPM reaches the two published ports; apps and builds reach the
internet but nothing on the LAN. Both are enforced by the host firewall
(step 3).

------------------------------------------------------------------------

## 0. Choose the VM

  |Resource   |Recommendation                       |Why
  |---------- |------------------------------------ |------------------------------------------
  |CPU        |4 vCPU, type `x86-64-v3` (or `host`) | Two builds at a time; each app up to 1 core
  |RAM        |8 GB (6 GB minimum)                  | Each app up to 512 MB; the stack itself <br>needs about 1.5--2 GB, builds up to 3 GB<br>(`BUILDKIT_MEMORY`)
  |Disk       |100 GB, SSD, thin-provisioned        | BuildKit cache (up to 20 GB), one image per<br>preview, uploads, logs, database

8 GB runs about 8--10 previews at once. Apps built with buildpacks
(no Dockerfile) are large, about 600 MB an image, and the first such
build pulls Paketo's builder and run image (about 1 GB, kept in the
BuildKit cache). In Proxmox:

-   **Memory ballooning off.** petri. relies on the memory limits Docker
    enforces; memory taken away underneath the VM brings in the kernel's
    out-of-memory killer, which ends whatever it picks.
-   Disk: VirtIO SCSI single, **Discard** and **IO thread** on, so space
    freed by removed images goes back to the storage.
-   Network: VirtIO. QEMU guest agent enabled (installed in step 1), for
    consistent snapshot backups.
-   Start at boot; scheduled backups (vzdump, snapshot mode). Keep the
    `pg_dump` under *Day to day* as well: a dump is easier to restore than
    a whole VM.

Network placement:

-   A fixed LAN address (DHCP reservation or static).
-   **Ideally its own VLAN (a DMZ)**, with router rules that let only NPM
    reach ports 3000 and 8080. The host firewall already keeps apps off the
    LAN; this is a second layer, and limits what's within reach if a
    container ever escaped Docker. In the same LAN as everything else, the
    firewall's `--npm` and `--ssh-from` (step 3) are the protection.
-   IPv6 for Docker stays off (Docker's default); the host access rules
    expect IPv4 for the published ports.

Keep this VM to petri. alone: it runs code from repositories, and the
worker controls Docker. NPM, other services and their secrets belong
elsewhere. It also can't double as a development machine: both stacks
create the `pb-build` network.

## 1. Prepare the VM

Debian 13 (as tested; Ubuntu 24.04 should work too: both use cgroup v2,
which enforces the apps' memory limits, and nftables). The kernel must
be 5.14 or newer: the edge proxy sets `net.ipv4.tcp_migrate_req`, so
route changes don't reset visitors' connections. Install Docker
Engine and its Compose plugin from Docker's own repository
(<https://docs.docker.com/engine/install/>), then:

```bash
sudo apt install git nftables qemu-guest-agent unattended-upgrades
sudo usermod -aG docker "$USER"    # log in again afterwards
```

Cap the logs of petri.'s own containers (apps already have a limit;
Docker's default keeps everything):

```bash
echo '{"log-driver": "json-file", "log-opts": {"max-size": "10m", "max-file": "3"}}' \
  | sudo tee /etc/docker/daemon.json
sudo systemctl restart docker
```

Give the host itself 1--2 GB of swap (or zram) if the image has none;
apps can't use it, petri. prevents that.

### Storage for cultures (XFS)

Apps from a Compose file get scratch space: Docker volumes of 1 GB per
culture at most. Docker can only enforce that size on XFS with project
quotas, so `/var/lib/docker/volumes` gets a filesystem of its own.
Without it, petri. keeps working, but a culture's storage is in memory:
it counts against the service's memory and is lost whenever the
service stops (the build log says so).

Add a second virtual disk to the VM (in Proxmox: Hardware → Add → Hard
Disk, same options as above). About 1 GB per culture with storage, plus
petri.'s own database: 20--30 GB is plenty. Assuming it is `/dev/sdb`
(check with `lsblk`; this erases it):

```bash
sudo apt install xfsprogs
sudo mkfs.xfs -L docker-volumes /dev/sdb
# Docker stops; existing volumes (on an installed host: petri.'s
# database) are copied over.
sudo systemctl stop docker.socket docker
sudo mkdir -p /mnt/new-volumes
sudo mount -o prjquota LABEL=docker-volumes /mnt/new-volumes
sudo cp -a /var/lib/docker/volumes/. /mnt/new-volumes/
sudo umount /mnt/new-volumes
echo 'LABEL=docker-volumes /var/lib/docker/volumes xfs defaults,prjquota,x-systemd.before=docker.service 0 2' \
  | sudo tee -a /etc/fstab
sudo systemctl daemon-reload
sudo mount /var/lib/docker/volumes
sudo systemctl start docker
# Must work without "no quota support":
docker volume create --opt size=16m petri-quota-check && docker volume rm petri-quota-check
```

On a host where the stack was already running, start it again
(`docker compose up -d`) and check the admin panel. The old copies of
the volumes stay on the system disk, hidden under the new filesystem;
once all is well, free their space:

```bash
sudo mkdir -p /mnt/system && sudo mount --bind / /mnt/system
sudo rm -rf /mnt/system/var/lib/docker/volumes/*
sudo umount /mnt/system
```

## 2. Get petri. and configure it

```bash
sudo mkdir -p /opt/petri && sudo chown "$USER" /opt/petri
git clone https://github.com/olafrose/petri-paas.git /opt/petri
cd /opt/petri
cp .env.example .env
```

In `.env`, set at least:

```bash
NODE_ENV=production
LOG_LEVEL=info
PUBLIC_URL=https://petri.example.com
PREVIEW_BASE_URL=https://app.example.com
AUTH_SECRET=...            # openssl rand -base64 32
SECRETS_KEY=...            # openssl rand -base64 32 (apps' secrets)
POSTGRES_PASSWORD=...      # openssl rand -hex 24
NPM_ADDRESS=192.168.0.5
# Published on the VM's LAN address, for NPM:
WEB_BIND=192.168.0.10
EDGE_BIND=192.168.0.10
```

The development values in `.env.example` (`DATABASE_URL`, `API_HOST`,
`TRUST_PROXY`) are ignored: `docker-compose.yml` sets its own.

Keep `.env` private (`chmod 600 .env`): it holds the database password,
the session secret and the key of the apps' secrets. Keep a copy of
`SECRETS_KEY` somewhere safe, apart from the database backups: without
it, the apps' secrets can't be read, and the worker refuses to start
while any culture has one.

## 3. Install the firewall

Before anything runs, so no app is ever unfiltered:

```bash
sudo scripts/install-firewall.sh --npm 192.168.0.5 --ssh-from 192.168.0.0/24
```

- Apps and builds: public internet only (`infrastructure/firewall/petri.nft`).
- Ports 3000 and 8080: only from NPM. Use `--ports` if you changed
  `WEB_PORT`/`EDGE_PORT`.
- SSH: only from the admin network. The script refuses if your own SSH
  session comes from elsewhere. Leave out `--ssh-from` if Proxmox already
  restricts SSH.

`--dry-run` shows the access rules without applying anything. The rules
are loaded before Docker on every boot, and Docker requires them: if
they can't be loaded, Docker doesn't start.

## 4. Start the stack

CI publishes images to GHCR from `main` (`ghcr.io/olafrose/petri-api`,
`-worker`, `-web`). GitHub makes new packages private: either set each
package's visibility to public (GitHub → Packages → package → Package
settings), or log in once with a token that has `read:packages`:

```bash
docker login ghcr.io -u <github-user>
```

Then:

```bash
docker compose pull
docker compose up -d
docker compose ps            # all running, api/web/edge healthy
docker compose exec api node dist/cli/set-owner.js --email you@example.com --name "Your Name"
```

`set-owner` asks for the password (hidden). Run it again to set a new
one; that also signs out all sessions.

## 5. Check the firewall

```bash
PROBE_LAN_TARGETS="192.168.0.1 80,192.168.0.5 81,192.168.0.2 53" \
scripts/probe-egress.sh
```

`PROBE_LAN_TARGETS` lists machines that must stay unreachable from apps,
and that are listening (here: the router's web UI, NPM's admin UI and
the LAN's DNS resolver). Every check must pass. Run it again after
changing the firewall or the host's network, and after an update that
changes `infrastructure/firewall` (then first
`sudo scripts/install-firewall.sh`).

Apps still resolve names through Docker, which asks the host's
resolver: a name that only the LAN knows resolves for them too (its
address stays unreachable). Give LAN-only names nothing secret.

## 6. DNS and certificate

DNS records, both pointing to the homelab's public IP (or a CNAME to a
dynamic DNS name):

 | Name                  |Type|
 | --------------------- |-------------|
 | `petri.example.com`   |A / AAAA / CNAME|
 | `*.app.example.com`   |A / AAAA / CNAME|

In NPM, *SSL Certificates → Add → Let's Encrypt*, with **both** names,
`petri.example.com` and `*.app.example.com`, and *Use a DNS Challenge*
(wildcards need DNS-01) with your DNS provider's API credentials. A
certificate for `*.example.com` alone does not cover
`demo.app.example.com`.

## 7. NPM proxy hosts

Two, created once; petri. never changes them.

  |Setting                    |`petri.example.com`            |`*.app.example.com`           |
  |---------------------------|-------------------------------|------------------------------|
  |Scheme, forward host, port |`http`, `192.168.0.10`, `3000` |`http`, `192.168.0.10`, `8080`|
  |Websockets support         |on                             |on (apps may use them)        |
  |Block common exploits      |on                             |off (it can break apps)       |
  |SSL certificate            |the one from step 6            |the same                      |
  |Force SSL, HTTP/2          |on                             |on                            |
  |HSTS                       |optional                       |off (see below)               |

HSTS on previews would pin every future `*.app.example.com` name to
HTTPS in visitors' browsers; harmless here, but not needed.

ZIP uploads can be up to 100 MB: if NPM's *Advanced* tab or a custom
config limits `client_max_body_size`, allow at least that for
`petri.example.com`.

## 8. Try it from outside

From a device outside the homelab (e.g. a phone on mobile data), open
`https://petri.example.com/admin` and sign in.

Then deploy a small app. Until the dashboard can (phase 4), through the
API, from any Linux machine. `PETRI` must match `PUBLIC_URL` exactly,
`https://` included: sign-ins from any other origin are refused
(`INVALID_ORIGIN`).

```bash
PETRI=https://petri.example.com
read -rp "Email: " EMAIL; read -rsp "Password: " PASS; echo
J='content-type: application/json'; O="origin: $PETRI"

# Sign in, and create an API key (shown only now; kept in $KEY)
curl -s -c /tmp/petri-jar -H "$J" -H "$O" \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}" \
  $PETRI/api/v1/auth/sign-in/email >/dev/null
KEY=$(curl -s -b /tmp/petri-jar -H "$J" -H "$O" \
  -d '{"name":"first test","scopes":["deploy:read","deploy:create","deploy:update","deploy:delete"]}' \
  $PETRI/api/v1/api-keys | sed -n 's/.*"key":"\([^"]*\)".*/\1/p')
rm -f /tmp/petri-jar; unset PASS
echo "API key: ${KEY:0:12}…"

# A one-file app, uploaded as a ZIP
mkdir -p /tmp/hello/site && cd /tmp/hello
printf 'FROM busybox:1.37\nRUN mkdir /www && echo "<h1>Hello from petri.</h1>" > /www/index.html\nEXPOSE 8080\nCMD ["httpd","-f","-p","8080","-h","/www"]\n' > site/Dockerfile
python3 -c "import zipfile; z=zipfile.ZipFile('hello.zip','w'); z.write('site/Dockerfile'); z.close()"
R=$(curl -s -H "authorization: Bearer $KEY" -F archive=@hello.zip \
  -F 'settings={"project":"hello","name":"first"}' $PETRI/api/v1/deployments/upload)
# The deployment's id is the response's first field (the build inside
# it has an "id" too).
ID=$(echo "$R" | sed -n 's/^{"id":"\([^"]*\)".*/\1/p'); echo "$R" | grep -o '"url":"[^"]*"'

# Follow it until ready (or failed)
for i in $(seq 60); do
  S=$(curl -s -H "authorization: Bearer $KEY" $PETRI/api/v1/deployments/$ID | grep -o '"status":"[^"]*"' | head -1)
  echo "$S"; case $S in *ready*|*failed*) break;; esac; sleep 3
done
```

Open the printed `url` from outside: it shows "Hello from petri.". If
the status ends in `failed`, `$PETRI/api/v1/deployments/$ID/events`
says which step failed and why. Delete the test app with
`curl -X DELETE -H "authorization: Bearer $KEY" $PETRI/api/v1/deployments/$ID`.

------------------------------------------------------------------------

## Builds on a separate VM

Optional, and recommended once petri. builds code that isn't yours.
BuildKit runs rootless, with seccomp and AppArmor off (rootless mode
needs that); a build that escapes it lands on the petri. host, next to
the database, the worker and Docker. On a VM of its own, it finds
nothing there. The worker connects to it with mutual TLS; the source
goes there and the image comes back over that connection.

```text
petri. host ──TLS, port 1234──> build VM: buildkitd only
       ↑ (replies only)              │ builds: public internet only
       └─────────────────────────────┘
```

Addresses below: build VM `192.168.0.11`, petri. host `192.168.0.10`.

**The VM.** Proxmox, Debian 13, 2 vCPU (type `x86-64-v3` or `host`),
4 GB RAM (ballooning off), 40 GB disk (BuildKit's cache takes up to
20 GB), a fixed address; nothing else on it. As in step 1: Docker
Engine with Compose, `git nftables qemu-guest-agent
unattended-upgrades`, and the log cap. No XFS needed.

**Certificates.** On your admin machine (with `openssl` and a checkout),
for the address the worker will use:

```bash
scripts/buildkit-certs.sh ~/petri-buildkit-certs 192.168.0.11
scp -r ~/petri-buildkit-certs/daemon build-vm:/tmp/buildkit-certs
scp -r ~/petri-buildkit-certs/client petri-host:/tmp/buildkit-certs
```

Keep `~/petri-buildkit-certs/ca` off both VMs: its key makes
certificates the build VM accepts. They are valid for five years; to
renew, make a new set and replace both sides.

**On the build VM:**

```bash
sudo mkdir -p /opt/petri && sudo chown "$USER" /opt/petri
git clone https://github.com/olafrose/petri-paas.git /opt/petri
cd /opt/petri
mv /tmp/buildkit-certs /opt/petri/buildkit-certs
sudo chown -R 1000:1000 buildkit-certs    # rootless BuildKit's user
echo BUILDKIT_CERTS=/opt/petri/buildkit-certs > infrastructure/build-vm/.env
# Builds: public internet only. Port 1234: only from the petri. host.
sudo scripts/install-firewall.sh --only-from 192.168.0.10 --ports 1234 \
  --ssh-from 192.168.0.0/24
docker compose -f infrastructure/build-vm/compose.yml up -d
```

Updating it: `git pull`, `sudo scripts/install-firewall.sh` if
`infrastructure/firewall` changed, and the `up -d` again.

**On the petri. host:**

```bash
cd /opt/petri
mv /tmp/buildkit-certs /opt/petri/buildkit-certs
sudo chown -R 1000:1000 buildkit-certs    # the worker's user
cat >>.env <<'EOF'
COMPOSE_FILE=docker-compose.yml:infrastructure/compose/remote-build.yml
BUILDKIT_HOST=tcp://192.168.0.11:1234
EOF
# The build VM may answer the worker, nothing more. Give all the
# options again: the access rules are written anew.
sudo scripts/install-firewall.sh --npm 192.168.0.5 --ssh-from 192.168.0.0/24 \
  --build-vm 192.168.0.11
docker compose up -d
# The local BuildKit isn't needed anymore, nor its cache and network:
docker compose --profile local-build rm -sf buildkitd
docker volume rm petri_buildkit-state
docker network rm petri_build
```

Then deploy something (step 8) and check:

```bash
# Builds reach neither the LAN, nor this host, nor the build VM itself:
PROBE_BUILDKIT_ADDR=tcp://192.168.0.11:1234 PROBE_BUILDKIT_TLS_DIR=buildkit-certs \
PROBE_LAN_TARGETS="192.168.0.1 80,192.168.0.5 81,192.168.0.2 53,192.168.0.11 22" \
scripts/probe-egress.sh
# On the build VM: it can't open connections to the petri. host:
timeout 3 bash -c '</dev/tcp/192.168.0.10/22' && echo REACHED || echo blocked
```

If builds fail with "The build service refused the connection", the
certificates don't match (another set on each side, or made for another
address than `BUILDKIT_HOST`'s); `docker compose logs worker` has
BuildKit's own message. Back to a local BuildKit: remove the two lines
from `.env` and `docker compose up -d`.

------------------------------------------------------------------------

## Upgrading

CI publishes images for every merge to `main`, tagged `main` and
`sha-<commit>` (the first 7 characters), a few minutes after the merge.
An update moves both the checkout (Compose file, Caddy and firewall
config) and the images to the same commit.

### With the script

```bash
cd /opt/petri
scripts/update.sh --check       # what would change; changes nothing
scripts/update.sh               # update to the latest main
```

It shows the incoming changes and what needs attention: settings new
in `.env.example` that your `.env` lacks, database migrations, firewall
changes, and the [steps by hand](#steps-by-hand) that are new. Then, after you
confirm:

1. pulls the new images (if that fails, nothing changed: CI may not
   have published them yet),
2. backs up the database to `~/petri-backups` (`PETRI_BACKUP_DIR`),
3. moves the checkout and sets `PETRI_TAG=sha-<commit>` in `.env`,
4. starts the stack and waits until every service is healthy
   (migrations run when the API starts),
5. if the firewall changed, reinstalls it (`sudo`) and runs
   `scripts/probe-egress.sh` (set `PROBE_LAN_TARGETS` as in step 5).

It ends with the command to roll back. `-y` skips the question.

Updating forward, the script first hands over to the target's copy of
itself, so one update across many versions runs the newest updater and
its checks. A checkout from before that (2026-12) still runs its own
copy: there, `git pull --ff-only` first, then `scripts/update.sh`.
That's safe: changes are counted from the version that runs, not from
the checkout.

### By hand

```bash
cd /opt/petri
git fetch
git log --first-parent --oneline HEAD..origin/main      # what's new
git diff HEAD origin/main -- .env.example               # new settings?
git diff --stat HEAD origin/main -- infrastructure/firewall scripts/install-firewall.sh
mkdir -p ~/petri-backups && chmod 700 ~/petri-backups
docker compose exec -T postgres pg_dump -U petri petri | gzip > ~/petri-backups/petri-$(date +%F-%H%M).sql.gz
git pull
# in .env: PETRI_TAG=sha-<first 7 characters of `git rev-parse HEAD`>
docker compose pull
docker compose up -d --wait     # migrations run when the API starts
sudo scripts/install-firewall.sh   # if the firewall changed, then step 5
```

Without options, `install-firewall.sh` keeps the access rules from the
first installation and applies the rest atomically.

### Checking what runs

```bash
docker compose ps                                     # all running, healthy
for s in api worker web; do
  docker inspect -f "$s {{index .Config.Labels \"org.opencontainers.image.revision\"}}" \
    "$(docker compose ps -q $s)"
done                                                  # the commit of each image
git log -1 --oneline                                  # the checkout
```

All three images and the checkout should name the same commit.

### Rolling back

```bash
git log --first-parent --oneline -10 origin/main    # pick a commit
scripts/update.sh <commit>
```

By hand: `git checkout <commit>`, set `PETRI_TAG=sha-<commit>` in
`.env`, `docker compose pull && docker compose up -d --wait`. Versions
from before `scripts/update.sh` don't have it; to update again, `git
checkout main` first.

Migrations aren't undone. Usually the old version runs fine on the newer
database (migrations mostly add columns and tables). If it doesn't,
restore the backup taken before the update; anything changed since is
lost:

```bash
docker compose stop api worker web
docker compose exec -T postgres dropdb -U petri petri
docker compose exec -T postgres createdb -U petri petri
gunzip -c ~/petri-backups/<backup>.sql.gz |
  docker compose exec -T postgres psql -q -U petri -d petri -v ON_ERROR_STOP=1
docker compose up -d --wait
```

### Pinning

`scripts/update.sh` pins the version it installs (`PETRI_TAG=sha-<commit>`),
so a stray `docker compose pull` changes nothing. `PETRI_TAG=main`
instead follows `main` on every pull, independently of the checkout.

### Steps by hand

What an update needs done by hand is in
[`docs/update-steps.md`](update-steps.md), one entry per change, newest
first. `scripts/update.sh` shows the entries that are new since the
running version, before it asks and again when it's done; updating by
hand, read the entries newer than your version there.

## Day to day

  |Task                          |Command                         
  |----------------------------- |----------------------------------|
  |Logs of a service             |`docker compose logs -f worker`   |
  |Status                        |`docker compose ps`               |
  |Restart everything            |`docker compose restart`          |
  |Firewall status               |`systemctl status petri-firewall` |
  |Current firewall rules        |`sudo nft list table inet petri`  |

**Backups** (procedures follow in phase 6): the database holds all
state; uploads (ZIP archives and preview images) and build logs are in
the `petri_uploads` and `petri_build-logs` volumes.

```bash
docker compose exec -T postgres pg_dump -U petri petri | gzip > petri-$(date +%F).sql.gz
```

The apps' secrets are in the dump, encrypted with `SECRETS_KEY`: keep
the key apart from the dump, and both.

**Changing `SECRETS_KEY`:** put a new key in front of the old one,
comma-separated (`SECRETS_KEY=<new>,<old>`), and `docker compose up -d`.
New secrets use the new key; the old one still reads the others. Then
encrypt them again with the new key, remove the old one from `.env`, and
`docker compose up -d` once more:

```bash
docker compose exec api node dist/cli/reencrypt-secrets.js
```

## Troubleshooting

- **Docker doesn't start after a reboot:** the firewall rules couldn't
  be loaded. `systemctl status petri-firewall` and
  `sudo nft -c -f /etc/petri/petri.nft` show why.
- **A preview answers "No preview at this address.":** it isn't ready,
  or its route is missing. The worker restores routes within 30 s;
  `docker compose logs worker | grep route` shows what it did.
- **A preview answers 502:** the route exists but the app isn't
  answering, e.g. it crashed. Check the deployment's events and logs.
  Within ten minutes the worker marks a crashed app's culture `failed`,
  with the app's last output in its history.
- **A culture failed with "Interrupted":** the worker stopped during
  its build (e.g. a restart). Redeploy it. The worker's reconciliation
  runs at startup and every five minutes;
  `docker compose logs worker | grep reconciled` shows what it changed.
- **The worker exits with "SECRETS_KEY lacks the keys of stored
  secrets":** `SECRETS_KEY` is missing, or lacks the key some cultures'
  secrets were encrypted with; the log names the key's id and the
  cultures. Put the key back. If it is lost: set a new one, and enter
  those cultures' secrets again on their pages (the API runs without the
  worker); the worker starts once none needs the lost key.
- **After a reboot:** Docker starts the apps again by itself and the
  worker restores their routes; nothing to do.
- **Every sign-in counts against one rate limit:** `NPM_ADDRESS` is
  missing or wrong, so the API can't see visitors' addresses.
