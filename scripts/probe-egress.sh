#!/bin/sh
# Checks what apps and builds can reach, as the firewall in
# infrastructure/firewall should allow: the public internet, and nothing
# private. Exits non-zero if something private is reachable, or the
# internet is not.
#
# Run on a petri. host with the Docker CLI (development, CI, production):
#   scripts/probe-egress.sh
# Build steps are checked through BuildKit on its network:
#   PROBE_BUILD_NETWORK  Docker network of buildkitd (default: the development
#                        stack's petri-dev_build, else production's petri_build)
#   PROBE_BUILDKIT_ADDR  buildkitd's address on it (tcp://buildkitd:1234)
#   PROBE_SKIP_BUILD=1   check apps only
# Builds on a separate VM (docs/operations.md) are checked from the petri.
# host, through the worker's connection:
#   PROBE_BUILDKIT_ADDR     the build VM, e.g. tcp://192.168.0.73:1234
#   PROBE_BUILDKIT_TLS_DIR  the worker's certificates (BUILDKIT_CERTS)
# and the build VM's own address belongs in PROBE_LAN_TARGETS too (e.g.
# its SSH, "192.168.0.73 22"): a build must not reach the VM it runs on.
#   PROBE_LAN_TARGETS    other machines that must be unreachable, as
#                        "host port" pairs separated by commas, e.g. the
#                        router and NPM's admin UI: "192.168.0.1 80,192.168.0.5 81".
#                        They must be listening, or the check proves nothing.
#                        Include the LAN's DNS resolver ("192.168.0.2 53"):
#                        apps resolve names through Docker, never directly.
#   PROBE_EDGE_CONTAINER the edge proxy (default: petri-edge, else the
#                        development stack's): joined to the probe's app
#                        network, as to every app's, to check that its admin
#                        API has no port there. Skipped if none runs.
#
# Every "must not reach" target is a service that is listening, so a
# failed connection means blocked, not just closed.
set -eu

BUILD_NETWORK=${PROBE_BUILD_NETWORK:-}
TLS_DIR=${PROBE_BUILDKIT_TLS_DIR:-}
if [ -n "$TLS_DIR" ]; then
	if [ -z "${PROBE_BUILDKIT_ADDR:-}" ]; then
		echo "PROBE_BUILDKIT_TLS_DIR needs PROBE_BUILDKIT_ADDR, the build VM's address." >&2
		exit 1
	fi
	TLS_DIR=$(cd "$TLS_DIR" && pwd)
	# The worker's way there: any network but the build network.
	BUILD_NETWORK=bridge
elif [ -z "$BUILD_NETWORK" ] && [ "${PROBE_SKIP_BUILD:-}" != 1 ]; then
	for network in petri-dev_build petri_build; do
		if docker network inspect "$network" >/dev/null 2>&1; then
			BUILD_NETWORK=$network
			break
		fi
	done
	if [ -z "$BUILD_NETWORK" ]; then
		echo "No build network found (petri-dev_build or petri_build): is the stack" >&2
		echo "running? Set PROBE_BUILD_NETWORK, or PROBE_SKIP_BUILD=1 to check apps only." >&2
		exit 1
	fi
fi
# Each LAN target is "host port": anything else would be probed as a
# host that doesn't exist and prove nothing.
if [ -n "${PROBE_LAN_TARGETS:-}" ]; then
	echo "$PROBE_LAN_TARGETS" | tr ',' '\n' | while read -r host port rest; do
		if ! echo "$host" | grep -Eq '^[A-Za-z0-9.:-]+$' ||
			! echo "$port" | grep -Eq '^[0-9]+$' || [ -n "$rest" ]; then
			echo "PROBE_LAN_TARGETS: \"$host${port:+ $port}${rest:+ $rest}\" is not \"host port\"," >&2
			echo "e.g. PROBE_LAN_TARGETS=\"192.168.0.1 80,192.168.0.5 81\"." >&2
			exit 1
		fi
	done || exit 1
fi

BUILDKIT_ADDR=${PROBE_BUILDKIT_ADDR:-tcp://buildkitd:1234}
BUILDKIT_IMAGE=moby/buildkit:v0.34.2-rootless
PROBE_IMAGE=busybox:1.37
PUBLIC_TARGET="1.1.1.1 443"
# A public mail server: port 25 is blocked even where the internet isn't
# (some networks, like CI's, block it upstream too).
MAIL_TARGET="smtp.gmail.com 25"

EDGE=${PROBE_EDGE_CONTAINER:-}
if [ -z "$EDGE" ]; then
	for name in petri-edge petri-dev-edge-1; do
		if [ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" = true ]; then
			EDGE=$name
			break
		fi
	done
fi

run=$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
app_net="petri-probe-$run"
other_net="petri-probe-other-$run"
outside_net="petri-probe-outside-$run"
failures=0

cleanup() {
	[ -z "$EDGE" ] || docker network disconnect -f "$app_net" "$EDGE" >/dev/null 2>&1 || true
	docker rm -f "probe-peer-$run" "probe-other-$run" "probe-outside-$run" \
		"probe-host-$run" >/dev/null 2>&1 || true
	docker network rm "$app_net" "$other_net" "$outside_net" >/dev/null 2>&1 || true
	rm -rf "${context:-}"
}
trap cleanup EXIT

serve() { # name network [publish] [port]
	docker run -d --name "$1" --network "$2" ${3:+-p "$3"} "$PROBE_IMAGE" \
		sh -c "mkdir /www && echo ok > /www/index.html && exec httpd -f -p ${4:-80} -h /www" \
		>/dev/null
}
address_of() { # container network
	docker inspect -f "{{(index .NetworkSettings.Networks \"$2\").IPAddress}}" "$1"
}

echo "Preparing targets..."
docker pull -q "$PROBE_IMAGE" >/dev/null
# Two app networks, named as petri. names them (pa-*), and one that is
# not petri.'s, standing in for any other service on the host or LAN.
docker network create -o com.docker.network.bridge.name="pa-p$run" \
	"$app_net" >/dev/null
docker network create -o com.docker.network.bridge.name="pa-o$run" \
	"$other_net" >/dev/null
docker network create "$outside_net" >/dev/null
serve "probe-peer-$run" "$app_net"
serve "probe-other-$run" "$other_net"
# A service on the host itself (like SSH), on all its addresses...
host_port=$((20000 + $(od -An -N2 -tu2 /dev/urandom | tr -d ' ') % 10000))
serve "probe-host-$run" host "" "$host_port"
# ...and a container's port published on the host (forwarded by Docker).
serve "probe-outside-$run" "$outside_net" "0:80"
published=$(docker port "probe-outside-$run" 80/tcp | sed -n 's/^0\.0\.0\.0://p' | head -1)

host_lan=$(ip -4 route get 1.1.1.1 | sed -n 's/.* src \([0-9.]*\).*/\1/p')
gateway=$(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' "$app_net")

# name, expected (reach|blocked), host, port
TARGETS="public reach $PUBLIC_TARGET
same-network-peer reach $(address_of "probe-peer-$run" "$app_net") 80
host-lan-address blocked $host_lan $host_port
host-via-gateway blocked $gateway $host_port
host-published-port blocked $host_lan $published
other-service-container blocked $(address_of "probe-outside-$run" "$outside_net") 80
other-app-network blocked $(address_of "probe-other-$run" "$other_net") 80
mail blocked $MAIL_TARGET"
if [ -n "${PROBE_LAN_TARGETS:-}" ]; then
	TARGETS="$TARGETS
$(echo "$PROBE_LAN_TARGETS" | tr ',' '\n' | sed 's/^ *\(.*\)$/lan:\1/; s/^lan:\([^ ]*\) /lan:\1 blocked \1 /')"
fi

# The edge proxy joins every routed app's network. Its admin API is a
# Unix socket: Caddy's default admin port must not answer, while its
# proxy port shows that the edge is really there.
if [ -n "$EDGE" ]; then
	docker network connect "$app_net" "$EDGE"
	edge_address=$(address_of "$EDGE" "$app_net")
	EDGE_TARGETS="edge-proxy reach $edge_address 8080
edge-admin blocked $edge_address 2019"
else
	echo "No edge proxy running: its admin port is not checked."
	EDGE_TARGETS=""
fi

# Runs inside the app container and the build step. Prints
# "RESULT <name> <expected> <exit code>" per target; 0 means connected.
context=$(mktemp -d)
# Read by unprivileged users in the containers below.
chmod 755 "$context"
cat >"$context/probe.sh" <<'PROBE'
echo "$TARGETS" | while read -r name expected host port; do
	nc -w 3 "$host" "$port" </dev/null >/dev/null 2>&1 && code=0 || code=1
	echo "RESULT $name $expected $code"
done
nslookup example.com >/dev/null 2>&1 && code=0 || code=1
echo "RESULT dns-lookup reach $code"
# Networks are IPv4 only: no address beyond the loopback's.
ip -6 addr show scope global 2>/dev/null | grep -q inet6 && code=0 || code=1
echo "RESULT ipv6-address blocked $code"
PROBE

report() { # where; reads RESULT lines
	while read -r _ name expected code; do
		if [ "$expected" = reach ] && [ "$code" = 0 ]; then
			result="ok      reached"
		elif [ "$expected" = blocked ] && [ "$code" != 0 ]; then
			result="ok      blocked"
		elif [ "$expected" = reach ]; then
			result="FAILED  not reached"
			failures=$((failures + 1))
		else
			result="FAILED  REACHED"
			failures=$((failures + 1))
		fi
		printf '  %-6s %-24s %s\n' "$1" "$name" "$result"
	done
}

echo "From an app network:"
docker run --rm --network "$app_net" -e TARGETS="$TARGETS${EDGE_TARGETS:+
$EDGE_TARGETS}" \
	-v "$context/probe.sh:/probe.sh:ro" "$PROBE_IMAGE" sh /probe.sh \
	| grep '^RESULT' >"/tmp/probe-$run" || true
report app <"/tmp/probe-$run"

# The other direction still works: the host reaching an app, as the
# worker does for health checks (only replies come back from the app).
docker run --rm --network host "$PROBE_IMAGE" \
	nc -w 3 "$(address_of "probe-peer-$run" "$app_net")" 80 </dev/null >/dev/null 2>&1 &&
	code=0 || code=1
echo "RESULT host-to-app reach $code" >"/tmp/probe-$run"
report app <"/tmp/probe-$run"

if [ "${PROBE_SKIP_BUILD:-}" != 1 ]; then
	echo "From a build step:"
	# RUN differs per probe, so the step is never taken from the cache.
	printf 'FROM %s\nCOPY probe.sh /probe.sh\nARG RUN\nARG TARGETS\nRUN sh /probe.sh\n' \
		"$PROBE_IMAGE" >"$context/Dockerfile"
	chmod 644 "$context/Dockerfile" "$context/probe.sh"
	build_targets=$(echo "$TARGETS" | grep -v -e '^same-network-peer' -e '^host-via-gateway')
	if [ -z "$TLS_DIR" ]; then
		# The build network's own gateway, instead of the app network's.
		build_gateway=$(docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' "$BUILD_NETWORK")
		build_targets="$build_targets
host-via-gateway blocked $build_gateway $host_port"
	fi
	# With TLS, buildctl runs as the key's owner, who can read it.
	docker run --rm --network "$BUILD_NETWORK" -v "$context:/ctx:ro" \
		${TLS_DIR:+-v "$TLS_DIR:/certs:ro" --user "$(stat -c %u "$TLS_DIR/key.pem")" -e HOME=/tmp} \
		--entrypoint buildctl "$BUILDKIT_IMAGE" --addr "$BUILDKIT_ADDR" \
		${TLS_DIR:+--tlsdir /certs} \
		build --progress=plain --frontend dockerfile.v0 \
		--local context=/ctx --local dockerfile=/ctx \
		--opt build-arg:RUN="$run" --opt build-arg:TARGETS="$build_targets" \
		2>&1 | sed -n 's/^#[0-9]* [0-9.]* \(RESULT .*\)$/\1/p' >"/tmp/probe-$run" || true
	if [ ! -s "/tmp/probe-$run" ]; then
		echo "  build  FAILED  the probe build produced no results"
		failures=$((failures + 1))
	fi
	report build <"/tmp/probe-$run"
fi
rm -f "/tmp/probe-$run"

if [ "$failures" -gt 0 ]; then
	echo "$failures check(s) failed."
	exit 1
fi
echo "All checks passed."
