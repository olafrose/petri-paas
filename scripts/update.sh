#!/bin/sh
# Updates petri. on its production host, or rolls it back (run in its
# checkout, e.g. /opt/petri, as a user who may use Docker):
#
#   scripts/update.sh             to the latest main
#   scripts/update.sh <commit>    to that commit of main (roll back or pin)
#   scripts/update.sh --check     show what would change; change nothing
#   -y                            don't ask before changing anything
#
# Shows the incoming changes and what needs attention (new settings in
# .env.example, migrations, firewall, and the steps by hand from
# docs/update-steps.md that are new), backs up the database, then moves
# the checkout and the images to the same commit: it sets
# PETRI_TAG=sha-<commit> in .env, so a later `docker compose pull` keeps
# that version. Starts the stack and waits until it's healthy. If the
# firewall changed, reinstalls it (sudo) and runs scripts/probe-egress.sh.
#
#   PETRI_BACKUP_DIR    where database backups go (default: ~/petri-backups)
#   PROBE_LAN_TARGETS   passed on to the probe (see scripts/probe-egress.sh)
#
# Updating forward, it hands over to the target's copy of this script,
# so a long jump runs the newest updater, not the checkout's.
#
# A change that needs something done by hand gets an entry in
# docs/update-steps.md; this script shows the new ones.
#
# Images exist only for commits CI published from main
# (`git log --first-parent origin/main`), a few minutes after the merge.
set -eu

# All in a function: `git checkout` may replace this file while it runs.
main() {
	if [ -n "${PETRI_UPDATE_DIR:-}" ]; then
		# Handed over from an older copy (below): $0 is a temporary file.
		rm -f "$0"
		cd "$PETRI_UPDATE_DIR"
	else
		cd "$(dirname "$0")/.."
	fi
	check=""
	yes=""
	target_ref=""
	for arg in "$@"; do
		case "$arg" in
		--check) check=1 ;;
		-y) yes=1 ;;
		-*) fail "Unknown option: $arg" ;;
		*) target_ref=$arg ;;
		esac
	done

	[ -f .env ] || fail "No .env here: run this in petri.'s checkout (/opt/petri)."
	[ -z "$(git status --porcelain --untracked-files=no)" ] ||
		fail "The checkout has local changes (git status); commit or undo them first."

	git fetch -q origin
	current=$(git rev-parse HEAD)
	branch=$(git symbolic-ref -q --short HEAD || echo "$current")
	target=$(git rev-parse --verify -q "${target_ref:-origin/main}^{commit}") ||
		fail "Unknown commit: $target_ref"
	git rev-list --first-parent origin/main | grep -qx "$target" ||
		fail "$target_ref isn't one of main's own commits, so it has no images;
pick one from \`git log --first-parent origin/main\`."
	tag="sha-$(git rev-parse --short=7 "$target")"
	running=$(running_revision)
	# Changes are counted from what runs, if CI built it, else the checkout.
	from=$current
	if [ -n "$running" ] && git cat-file -e "$running^{commit}" 2>/dev/null; then
		from=$running
	fi
	handover "$@"

	echo "Checkout:  $(describe "$current")"
	echo "Running:   $( [ -n "$running" ] && describe "$running" || echo "(stack not running)")"
	echo "Target:    $(describe "$target")"
	if [ "$target" = "$current" ] && [ "$target" = "$running" ] &&
		[ "$(env_value PETRI_TAG)" = "$tag" ]; then
		echo "Already at the target."
		return 0
	fi
	echo

	if git merge-base --is-ancestor "$from" "$target"; then
		direction=update
		echo "Incoming changes:"
		git log --first-parent --format='  %h %ad %s' --date=short "$from..$target"
	else
		direction=rollback
		echo "ROLLING BACK. These changes are undone:"
		git log --first-parent --format='  %h %ad %s' --date=short "$target..$from"
	fi
	echo
	if [ "$direction" = update ]; then
		steps=$(steps_since "$from" "$target")
	else
		steps=""
	fi
	attention "$from" "$target"

	if [ -n "$check" ]; then
		echo "Nothing changed (--check)."
		return 0
	fi
	if [ -z "$yes" ]; then
		printf 'Continue? [y/N] '
		read -r answer
		[ "$answer" = y ] || [ "$answer" = Y ] || fail "Stopped; nothing changed."
	fi

	# 1. Fetch the target's images; the old version keeps running.
	echo "Pulling the images for $tag..."
	git checkout -q --detach "$target"
	if ! PETRI_TAG=$tag docker compose pull -q; then
		git checkout -q "$branch"
		fail "Couldn't pull the images for $tag; nothing changed. CI may not have
published them yet (a few minutes after the merge), or skipped this
commit: wait, or pick another from \`git log --first-parent origin/main\`."
	fi

	# 2. Back up the database, as the old version left it.
	backup_dir=${PETRI_BACKUP_DIR:-$HOME/petri-backups}
	mkdir -p "$backup_dir"
	chmod 700 "$backup_dir"
	backup="$backup_dir/petri-$(date +%Y-%m-%d-%H%M%S)-$(git rev-parse --short=7 "$from").sql.gz"
	if docker compose ps --status running -q postgres | grep -q .; then
		echo "Backing up the database to $backup..."
		if ! (umask 077 && docker compose exec -T postgres pg_dump -U petri petri >"${backup%.gz}"); then
			rm -f "${backup%.gz}"
			git checkout -q "$branch"
			fail "The backup failed; nothing changed."
		fi
		gzip -f "${backup%.gz}"
	else
		echo "PostgreSQL isn't running: no backup."
	fi

	# 3. Switch.
	if [ "$target" = "$(git rev-parse origin/main)" ]; then
		git checkout -q main 2>/dev/null || git checkout -q -b main origin/main
		git merge -q --ff-only "$target"
	fi
	set_env PETRI_TAG "$tag"

	# 4. Start it (migrations run when the API starts).
	echo "Starting $tag..."
	if ! docker compose up -d --remove-orphans --wait --wait-timeout 300; then
		docker compose ps
		echo
		echo "The stack didn't become healthy. Logs: docker compose logs --tail 100 api worker"
		echo "Roll back: scripts/update.sh $(git rev-parse --short=7 "$from")"
		[ -f "$backup" ] && echo "Backup taken before this update: $backup"
		exit 1
	fi

	# 5. The firewall, if it changed.
	if changed "$from" "$target" infrastructure/firewall scripts/install-firewall.sh; then
		echo "The firewall changed: reinstalling it (sudo)..."
		if ! sudo scripts/install-firewall.sh ||
			! PROBE_BUILD_NETWORK=petri_build scripts/probe-egress.sh; then
			echo
			echo "$tag runs, but the firewall isn't right (see above). Fix it, or"
			echo "roll back: scripts/update.sh $(git rev-parse --short=7 "$from")"
			exit 1
		fi
	fi

	echo
	docker compose ps --format 'table {{.Service}}\t{{.Status}}'
	echo
	echo "Done: $(describe "$target") ($direction)."
	[ -f "$backup" ] && echo "Backup: $backup"
	echo "Roll back: scripts/update.sh $(git rev-parse --short=7 "$from")"
	if [ -n "$steps" ]; then
		echo
		echo "Still to do by hand ($STEPS):"
		echo
		echo "$steps" | sed 's/^./  &/'
	fi
	if [ ! -f scripts/update.sh ]; then
		echo "This version has no scripts/update.sh; to update again:"
		echo "  git checkout main && scripts/update.sh"
	fi
}

fail() {
	echo "$*" >&2
	exit 1
}

# Updating forward, runs the target's copy of this script instead, if it
# differs and knows how to take over (PETRI_UPDATE_DIR): what it checks
# and does is then the target's, not the older checkout's. A rollback
# keeps this copy, which knows the newer version being undone.
handover() { # args
	[ -z "${PETRI_UPDATE_DIR:-}" ] || return 0
	git merge-base --is-ancestor "$from" "$target" || return 0
	newer=$(mktemp)
	if ! git show "$target:scripts/update.sh" >"$newer" 2>/dev/null ||
		! grep -q PETRI_UPDATE_DIR "$newer" ||
		cmp -s "$newer" scripts/update.sh; then
		rm -f "$newer"
		return 0
	fi
	echo "Running the updater of $(git rev-parse --short=7 "$target"), newer than this one."
	echo
	PETRI_UPDATE_DIR=$(pwd) exec sh "$newer" "$@"
}

describe() { # commit
	git log -1 --format='%h %ad %s' --date=short "$1"
}

changed() { # from to paths...
	from=$1 to=$2
	shift 2
	! git diff --quiet "$from" "$to" -- "$@"
}

# The commit the running API image was built from (CI labels it).
running_revision() {
	id=$(docker compose ps -q api 2>/dev/null) || return 0
	[ -n "$id" ] || return 0
	docker inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$id"
}

env_value() { # name
	sed -n "s/^$1=//p" .env | tail -1
}

set_env() { # name value; keeps .env's owner and mode
	if grep -q "^$1=" .env; then
		sed -i "s|^$1=.*|$1=$2|" .env
	else
		printf '%s=%s\n' "$1" "$2" >>.env
	fi
}

env_names() { # commit; the settings .env.example names there
	git show "$1:.env.example" | sed -n 's/^#\{0,1\} \{0,1\}\([A-Z][A-Z0-9_]*\)=.*/\1/p' | sort -u
}

attention() { # from to
	notes=""
	before=$(env_names "$1")
	missing=""
	for name in $(env_names "$2"); do
		echo "$before" | grep -qx "$name" && continue
		grep -q "^$name=" .env || missing="$missing $name"
	done
	if [ -n "$missing" ]; then
		echo "New settings in .env.example, not in your .env:$missing"
		echo "  Read their comments there and docs/operations.md (Upgrading)."
		notes=1
	fi
	if changed "$1" "$2" packages/database/migrations; then
		if [ "$direction" = rollback ]; then
			echo "Database migrations are undone by this rollback, but the database"
			echo "keeps them: if the old version fails, restore the backup taken"
			echo "before the update (docs/operations.md, Rolling back)."
		else
			echo "Database migrations: they run when the API starts; there's a backup first."
		fi
		notes=1
	fi
	if changed "$1" "$2" infrastructure/firewall scripts/install-firewall.sh; then
		echo "The firewall changed: it's reinstalled (sudo) and checked afterwards."
		notes=1
	fi
	if [ -n "$steps" ]; then
		echo "Steps by hand for this update ($STEPS; shown again at the end):"
		echo
		echo "$steps" | sed 's/^./  &/'
		notes=1
	elif [ "$direction" = rollback ] &&
		undone=$(steps_since "$2" "$1" | sed -n 's/^## //p') && [ -n "$undone" ]; then
		echo "Steps by hand of the versions undone ($STEPS); undo them if needed:"
		echo "$undone" | sed 's/^/  /'
		notes=1
	fi
	[ -n "$notes" ] || echo "Nothing needs attention."
	echo
}

STEPS=docs/update-steps.md

# The entries of $STEPS at `to` that `from` doesn't have, whole. Before
# that file existed, its notes were in the operations guide, as
# "**<task>** ...": entries of those tasks count as known.
steps_since() { # from to
	old=$(mktemp)
	if ! git show "$1:$STEPS" >"$old" 2>/dev/null; then
		git show "$1:docs/operations.md" 2>/dev/null |
			sed -n '/^### Version notes/,/^## /p' |
			sed -n 's/^\*\*\([0-9][0-9.]*\)\*\*.*/TASK \1/p' >"$old"
	fi
	git show "$2:$STEPS" 2>/dev/null | awk -v old="$old" '
		BEGIN {
			while ((getline line < old) > 0) {
				if (line ~ /^## /) known[line] = 1
				if (line ~ /^TASK /) task[substr(line, 6)] = 1
			}
		}
		/^## / { show = !($0 in known) && !($2 in task); blank = 0 }
		!show { next }
		# Blank lines only between text, never at the end.
		/^$/ { blank++; next }
		{ while (blank > 0) { print ""; blank-- } print }
	'
	rm -f "$old"
}

main "$@"
