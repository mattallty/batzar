#!/bin/bash
# The load test of issue #174, on the server (load/README.md). As root, from a directory that holds
# this script and the build of the load test (`load.mjs`, from `pnpm --filter @batzar/api run
# build:server`):
#
#   sudo ./run-on-server.sh start    # starts the run as the unit batzar-load, which outlives SSH
#   sudo ./run-on-server.sh status   # the phase under way, and the units of the run
#   sudo ./run-on-server.sh stop     # stops the run early, with no report; it cleans up as below
#
# The run never touches the API's own database or service. It makes a database of its own,
# `batzar_load`, migrated as a deploy migrates (a copy of the schema), writes generated data to it,
# and serves it with a second instance of the release in service, on the loopback only, with keys
# made for the run. When the run ends, however it ends, the instance stops, the database is dropped
# and the run's directory removed; the results stay in /home/ops/batzar-load-<time>/.
set -euo pipefail

work=/var/lib/batzar-load
database=batzar_load
port=8788
release=${BATZAR_RELEASE:-/opt/batzar/api/current}
api_env=${BATZAR_API_ENV:-/etc/batzar/api.env}
results_root=${BATZAR_LOAD_RESULTS:-/home/ops}
# The phases, in seconds: the 30 minutes of the issue at the peak, after a warm-up, then the reloads.
warmup=${WARMUP:-300}
steady=${STEADY:-1800}
reload=${RELOAD:-600}
# How many Agents; the profile's 30,000 unless set, for a rehearsal.
agents=${AGENTS:-30000}
socket=/var/run/postgresql
units=(batzar-load-generator batzar-load-sampler batzar-load-api)

say() { printf 'batzar-load: %s\n' "$*" >&2; }
fail() { say "FAILED: $*"; exit 1; }
as_postgres() { runuser -u postgres -- "$@"; }
# A connection to PostgreSQL as its superuser through the socket, to `$1`, acting as the role `$2`.
url() { printf 'postgresql:///%s?host=%s&user=postgres%s' "$1" "$socket" "${2:+&options=-c%20role%3D$2}"; }
setting() { sed -n "s/^$1='\([^']*\)'\$/\1/p" "$api_env" 2>/dev/null | tail -1; }

[ "$(id -u)" = 0 ] || fail "run it as root"

case "${1:-}" in
  start)
    here=$(cd "$(dirname "$0")" && pwd)
    [ -f "$here/load.mjs" ] || fail "no load.mjs beside this script"
    systemctl is-active --quiet batzar-load && fail "a run is under way: $0 status"
    if as_postgres psql -XAtqc "SELECT 1 FROM pg_database WHERE datname = '$database'" | grep -q 1; then
      fail "the database $database exists: a run did not clean up; see docs in load/README.md"
    fi
    rm -rf "$work"
    install -d -o postgres -g postgres -m 0700 "$work" "$work/run"
    install -o postgres -g postgres -m 0600 "$here/load.mjs" "$work/load.mjs"
    install -o root -g root -m 0700 "$0" "$work/run-on-server.sh"
    # The clean-up stops the API of the run, which may take its 40 s: the stop waits for it.
    systemd-run --unit batzar-load --collect --quiet -p TimeoutStopSec=180s \
      -p Environment="WARMUP=$warmup" -p Environment="STEADY=$steady" \
      -p Environment="RELOAD=$reload" -p Environment="AGENTS=$agents" \
      -p Environment="BATZAR_RELEASE=$release" -p Environment="BATZAR_API_ENV=$api_env" \
      "$work/run-on-server.sh" run
    say "started: journalctl -fu batzar-load; $0 status"
    ;;

  status)
    printf 'phase: %s\n' "$(cat "$work/run/phase" 2>/dev/null || echo none)"
    systemctl list-units --all --no-legend 'batzar-load*' || true
    ;;

  stop)
    systemctl stop batzar-load || true
    ;;

  run)
    started=$(date +%s)
    stamp=$(date -u +%Y%m%dT%H%M%SZ)
    results="$results_root/batzar-load-$stamp"

    cleanup() {
      local status=$?
      # Every step of the clean-up is tried, whatever the one before it met.
      set +e
      say "cleaning up"
      for unit in "${units[@]}"; do
        systemctl stop "$unit" 2>/dev/null || true
      done
      if [ -d "$work/run" ]; then
        install -d -o ops -g ops -m 0750 "$results"
        for file in report.md machine.json phases.jsonl intervals.jsonl samples.jsonl events.jsonl reloads.jsonl api-errors.txt; do
          [ ! -f "$work/run/$file" ] || install -o ops -g ops -m 0640 "$work/run/$file" "$results/$file"
        done
        say "results in $results"
      fi
      as_postgres psql -XAtqc "DROP DATABASE IF EXISTS $database WITH (FORCE)" || say "the database $database could not be dropped"
      rm -rf "$work"
      exit "$status"
    }
    trap cleanup EXIT
    # A stop (SIGTERM) ends the run through the clean-up too.
    trap 'exit 143' TERM INT

    say "copying the release in service"
    install -d -o postgres -g postgres -m 0700 "$work/release"
    cp -r "$(readlink -f "$release")/." "$work/release/"
    chown -R postgres:postgres "$work/release"

    say "making the database $database, a copy of the schema"
    as_postgres psql -XAtqc "CREATE DATABASE $database OWNER batzar_owner"
    as_postgres env -i PATH=/usr/bin:/bin DATABASE_URL="$(url "$database" batzar_owner)" \
      /usr/bin/node "$work/release/dist/server/migrate.mjs"

    processes=$(setting PROCESSES); processes=${processes:-4}
    pool=$(setting DATABASE_POOL_SIZE); pool=${pool:-10}
    as_postgres /usr/bin/node "$work/load.mjs" settings --out "$work/api.env" \
      --database-url "$(url "$database")" --port "$port" --processes "$processes" --pool-size "$pool"

    say "writing the generated data"
    as_postgres /usr/bin/node "$work/load.mjs" seed --database-url "$(url "$database" batzar_owner)" \
      --agents "$agents" --manifest "$work/manifest.json"

    # The generator and the sampler keep to the last cores; the API and PostgreSQL may use them all.
    cpus=$(nproc)
    shards=$((cpus >= 16 ? 4 : 2))
    generator_cpus="$((cpus - shards))-$((cpus - 1))"
    serving_cpus="0-$((cpus - shards - 1))"

    say "starting the API of the run on port $port"
    systemd-run --unit batzar-load-api --collect --quiet \
      -p User=postgres -p Group=postgres -p WorkingDirectory="$work/release" \
      -p Environment=NODE_ENV=production -p Environment="ENVIRONMENT_FILE=$work/api.env" \
      -p KillSignal=SIGTERM -p TimeoutStopSec=40s \
      /usr/bin/node "$work/release/dist/server/server.mjs"
    for _ in $(seq 60); do
      curl -fsS -m 5 "http://127.0.0.1:$port/v1/health" 2>/dev/null | jq -e '.status == "ok"' > /dev/null && break
      sleep 1
    done
    curl -fsS -m 5 "http://127.0.0.1:$port/v1/health" 2>/dev/null | jq -e '.status == "ok"' > /dev/null \
      || fail "the API of the run does not answer"

    jq -n --arg cores "$cpus" --arg memory "$(awk '/^MemTotal/ { printf "%.1f GiB", $2 / 1048576 }' /proc/meminfo)" \
      --arg postgres "$(as_postgres psql -XAtqc 'SHOW server_version')" \
      --arg max "$(as_postgres psql -XAtqc 'SHOW max_connections')" \
      --arg node "$(/usr/bin/node --version)" --arg processes "$processes" --arg pool "$pool" \
      --arg generator "$shards cores ($generator_cpus), $shards shards" --arg agents "$agents" \
      --arg release "$(cat "$work/release/REVISION" 2>/dev/null || echo unknown)" \
      '{"cores": $cores, "memory": $memory, "PostgreSQL": $postgres, "max_connections": $max,
        "Node.js": $node, "API processes": $processes, "connections per process": $pool,
        "generator": $generator, "Agents": $agents, "release": $release}' > "$work/run/machine.json"

    postgres_unit=$(systemctl list-units --plain --no-legend 'postgresql@*' | awk '{ print $1; exit }')
    cgroup() { systemctl show -p ControlGroup --value "$1"; }
    systemd-run --unit batzar-load-sampler --collect --quiet \
      -p User=postgres -p Group=postgres -p AllowedCPUs="$generator_cpus" \
      /usr/bin/node "$work/load.mjs" sample --database-url "$(url postgres)" --database "$database" \
      --api-pid "$(systemctl show -p MainPID --value batzar-load-api)" --port "$port" \
      --cgroup "api=$(cgroup batzar-load-api)" --cgroup "postgresql=$(cgroup "$postgres_unit")" \
      --cgroup "journald=$(cgroup systemd-journald)" --cgroup "api-in-service=$(cgroup batzar-api)" \
      --cgroup "generator=/system.slice/batzar-load-generator.service" \
      --serving-cpus "$serving_cpus" --out "$work/run/samples.jsonl" --until-file "$work/run/phase"

    say "starting the generator: $agents Agents"
    # 30,000 waits and the calls' connections leave from 8 addresses of the loopback, so that the
    # ports of one address do not run out.
    systemd-run --unit batzar-load-generator --collect --quiet \
      -p User=postgres -p Group=postgres -p AllowedCPUs="$generator_cpus" -p LimitNOFILE=1048576 \
      /usr/bin/node --max-old-space-size=4096 "$work/load.mjs" run \
      --manifest "$work/manifest.json" --env "$work/api.env" --out "$work/run" --shards "$shards" \
      --local-addresses 127.0.0.2,127.0.0.3,127.0.0.4,127.0.0.5,127.0.0.6,127.0.0.7,127.0.0.8,127.0.0.9 \
      --sockets 32 --waits-per-second 500 --warmup "$warmup" --steady "$steady" --reload "$reload"

    phase() { cat "$work/run/phase" 2>/dev/null || echo none; }
    until [ "$(phase)" = reload ]; do
      systemctl is-active --quiet batzar-load-generator || fail "the generator stopped in phase $(phase)"
      sleep 5
    done
    # Two reloads, as a deploy does them, a minute in and half-way through the phase. A unit of
    # systemd-run has no ExecReload: SIGHUP goes to its primary, as batzar-api.service's ExecReload
    # sends it.
    for delay in 60 $((reload / 2 - 60)); do
      sleep "$delay"
      [ "$(phase)" = reload ] || break
      say "reloading the API of the run"
      systemctl kill --kill-whom=main --signal=SIGHUP batzar-load-api
      # Written here, since the journal may drop the API's own line about it (load/README.md).
      printf '{"event":"reload_sent","at":%s}\n' "$(date +%s%3N)" >> "$work/run/reloads.jsonl"
    done
    while systemctl is-active --quiet batzar-load-generator; do sleep 5; done
    # The sampler stops once the generator wrote that it is done; a generator that died never does.
    for _ in $(seq 30); do
      systemctl is-active --quiet batzar-load-sampler || break
      sleep 1
    done
    systemctl stop batzar-load-sampler 2>/dev/null || true

    since="@$started"
    journalctl -u batzar-load-api --since "$since" -o json -q \
      | jq -c '(.MESSAGE | fromjson? // empty) as $m
               | select(($m | type) == "object" and $m.event != "request")
               | $m + {at: ((.__REALTIME_TIMESTAMP | tonumber) / 1000 | floor)}' \
      > "$work/run/events.jsonl" || true
    journalctl -u batzar-load-api --since "$since" -o cat -q \
      | grep -E '"event":"request".*"status":5[0-9][0-9]' | jq -r '.route + " " + (.status | tostring)' \
      | sort | uniq -c > "$work/run/api-errors.txt" || true
    as_postgres /usr/bin/node "$work/load.mjs" report --dir "$work/run" --manifest "$work/manifest.json" \
      > "$work/run/report.md"
    say "done in $(($(date +%s) - started)) s"
    ;;

  *)
    fail "usage: $0 start|status|stop"
    ;;
esac
