# Steps by hand when updating

What an update needs from you that `scripts/update.sh` can't do itself.
The updater shows the entries that are new since the running version,
before it asks to continue and again when it's done. It does the rest
on its own: images, the database backup, migrations, reinstalling the
firewall and probing it; it also names settings that are new in
`.env.example`.

For whoever adds an entry: newest first, one `## ` heading per entry,
starting with the task number. The updater tells entries apart by their
heading, so never change one once it's merged.

## 6.4 Network rules and limits

The firewall changed (mail on port 25 is blocked): the updater
reinstalls it and runs the probe. Give the probe your LAN's machines,
so it checks them too, by starting the update with them:

```bash
PROBE_LAN_TARGETS="192.168.0.1 80,192.168.0.2 53,192.168.0.10 81" scripts/update.sh
```

Each entry is `host port` of something listening: here the router's web
UI, the DNS resolver and NPM's admin UI. Use your own addresses.

On a VM with less than 8 GB of memory, set `BUILDKIT_MEMORY` in `.env`
lower than its default of 3 GB (e.g. `2g`).

## 6.3 Scratch storage

Apps from a Compose file can have storage. For storage on disk with its
size enforced, give Docker's volumes an XFS filesystem (operations
guide, step 1, *Storage for cultures*); until then, storage is in
memory.

## 6.1 Settings and secrets

Apps can have settings and secrets. Add `SECRETS_KEY` to `.env`
(`openssl rand -base64 32`) before updating; without it, apps can't
have secrets, and everything else works as before.
