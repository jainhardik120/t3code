# shellcheck shell=bash
# Shared configuration and helpers for the self-hosted release scripts.
# Sourced by release.sh and rollback.sh — not executable on its own.

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT_DIR="$REPO_ROOT/infra/self-hosted"
DEPLOY_ROOT="${T3_DEPLOY_ROOT:-$HOME/.local/share/t3code}"
RELEASES_DIR="$DEPLOY_ROOT/releases"
CURRENT_LINK="$DEPLOY_ROOT/current"
SERVICE="${T3_SERVICE:-t3code}"
HEALTH_URL="${T3_HEALTH_URL:-http://127.0.0.1:3773/}"
# Five minutes: the first start after a sync may migrate a multi-gigabyte database.
HEALTH_ATTEMPTS="${T3_HEALTH_ATTEMPTS:-150}"
DATABASE="${T3_DATABASE:-$HOME/.t3/userdata/statev2.sqlite}"
DATABASE_BACKUPS="$DEPLOY_ROOT/database-backups"
# The live release and the one before it (the rollback target); each is ~1 GB.
KEEP_RELEASES="${T3_KEEP_RELEASES:-2}"

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33mWARN: %s\033[0m\n' "$*" >&2; }
die() { printf '\n\033[1;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

# --- background execution --------------------------------------------------
#
# Anything that restarts the service must not run inside the service's own
# cgroup: `systemctl restart` kills every process in it, including terminals and
# agent sessions hosted by the running t3code — which would kill the deploy
# script mid-flight, leaving the health check and rollback unrun. Everything
# therefore runs as a transient user-manager unit by default.

# detach <unit-name> <command...>
detach() {
  local unit="$1"; shift
  local setenv=(--setenv=PATH="$PATH" --setenv=HOME="$HOME")
  local var
  for var in $(compgen -v | grep '^T3_' || true); do
    setenv+=("--setenv=$var=${!var}")
  done

  systemd-run --user --unit "$unit" \
    --description "T3 Code self-hosted deploy ($unit)" \
    --working-directory "$REPO_ROOT" \
    "${setenv[@]}" \
    /usr/bin/env bash "$@" >/dev/null

  cat <<EOF

Running in the background as user unit: $unit

  follow:  journalctl --user -u $unit -f
  status:  systemctl --user status $unit
  service: systemctl --user status $SERVICE

If this shell is hosted by t3code it will be killed when the service restarts;
the unit above keeps going, health-checks, and rolls back on failure.
EOF
}

# --- release plumbing ------------------------------------------------------

# node-pty resolves its native binding from build/Release, then build/Debug,
# then prebuilds/<platform>-<arch> (lib/utils.js). It stopped compiling into
# build/Release at 1.2.0-beta and now ships prebuilds, so accept either -- this
# guard checking only the old path failed a release whose binding was fine.
node_pty_binding_present() {
  local modules="$1/node_modules/node-pty"
  [ -f "$modules/build/Release/pty.node" ] ||
    [ -f "$modules/build/Debug/pty.node" ] ||
    [ -f "$modules/prebuilds/$(uname -s | tr '[:upper:]' '[:lower:]')-$(node -p 'process.arch')/pty.node" ]
}

# Native packages that ship a prebuilt binary for every OS and CPU in one tarball: keep only this
# machine's. onnxruntime-node (dictation) carries ~260 MB of Windows, macOS and Linux arm64 builds.
prune_foreign_binaries() {
  local dir="$1" platform arch napi os cpu
  platform="$(node -p process.platform)"
  arch="$(node -p process.arch)"
  while IFS= read -r -d '' napi; do
    for os in "$napi"/*/; do
      os="${os%/}"
      if [ "$(basename "$os")" != "$platform" ]; then rm -rf "$os"; continue; fi
      for cpu in "$os"/*/; do
        cpu="${cpu%/}"
        [ "$(basename "$cpu")" = "$arch" ] || rm -rf "$cpu"
      done
    done
  done < <(find "$dir/node_modules" -type d -path '*/onnxruntime-node/bin/napi-v*' -prune -print0)
}

release_is_complete() {
  local dir="$1"
  [ -f "$dir/dist/bin.mjs" ] && [ -f "$dir/dist/client/index.html" ] &&
    node_pty_binding_present "$dir"
}

current_release() { readlink -f "$CURRENT_LINK" 2>/dev/null || true; }

# The release `current` pointed at before the last swap; the rollback target.
previous_release() {
  local cur
  cur="$(current_release)"
  [ -n "$cur" ] && [ -f "$cur/PREVIOUS" ] || return 0
  local prev
  prev="$(cat "$cur/PREVIOUS")"
  [ -d "$prev" ] && echo "$prev"
}

point_current_at() {
  local target="$1"
  ln -sfn "$target" "$CURRENT_LINK.tmp"
  mv -Tf "$CURRENT_LINK.tmp" "$CURRENT_LINK"
}

assert_unit_uses_symlink() {
  local exec_start
  exec_start="$(systemctl --user show "$SERVICE" -p ExecStart --value 2>/dev/null || true)"
  case "$exec_start" in
    *"$CURRENT_LINK"*) return 0 ;;
    "") die "systemd unit '$SERVICE' not found — run $SCRIPT_DIR/install-service.sh first" ;;
    *) die "unit '$SERVICE' does not run from $CURRENT_LINK — run $SCRIPT_DIR/install-service.sh first" ;;
  esac
}

wait_healthy() {
  local i
  for ((i = 0; i < HEALTH_ATTEMPTS; i++)); do
    if curl -fsS -o /dev/null --max-time 3 "$HEALTH_URL"; then return 0; fi
    sleep 2
  done
  return 1
}

IDLE_POLL_SECONDS="${T3_IDLE_POLL_SECONDS:-10}"
IDLE_SETTLE_SECONDS="${T3_IDLE_SETTLE_SECONDS:-30}"

# Blocks until no thread has a run, a background task, a busy session, a Bash tool
# shell, or a detached process, and that has held for IDLE_SETTLE_SECONDS. Idle
# Claude processes and their MCP servers are fine: the restart only ends warm sessions.
wait_for_idle_agents() {
  say "Waiting for agents to go idle (checking every ${IDLE_POLL_SECONDS}s)"
  local status last="" idle_since=""
  while true; do
    if status="$(node "$SCRIPT_DIR/agents-idle.mjs" 2>&1)"; then
      idle_since="${idle_since:-$SECONDS}"
      if ((SECONDS - idle_since >= IDLE_SETTLE_SECONDS)); then
        say "Agents idle for ${IDLE_SETTLE_SECONDS}s"
        return 0
      fi
    else
      idle_since=""
    fi
    [ "$status" = "$last" ] || echo "$(date +%H:%M:%S) $status"
    last="$status"
    sleep "$IDLE_POLL_SECONDS"
  done
}

# Builds before 2026-12-11 recorded PushDevices as migration 35, so their later ids sit one above
# upstream's; newer builds use upstream's ids and renumber the database when they start. An older
# build refuses the renumbered database, so undo it first. A backup is kept before the one-way step.
match_database_to() {
  local release="$1" offset
  [ -f "$DATABASE" ] || return 0
  offset="$(sqlite3 "file:$DATABASE?mode=ro" \
    "SELECT count(*) FROM effect_sql_migrations WHERE migration_id = 35 AND name = 'PushDevices'")"
  if grep -rqs --include='*.mjs' prepareSelfHostedMigrations "$release/dist"; then
    [ "$offset" = 1 ] || return 0
    local backup="$DATABASE_BACKUPS/statev2-before-$(basename "$release").sqlite"
    say "Backing up the database to $backup"
    mkdir -p "$DATABASE_BACKUPS"
    systemctl --user stop "$SERVICE"
    rm -f "$backup"
    sqlite3 "$DATABASE" ".backup '$backup'"
  else
    [ "$offset" = 0 ] || return 0
    say "Renumbering the database's migrations for the older release"
    systemctl --user stop "$SERVICE"
    sqlite3 -bail "$DATABASE" <<'SQL'
BEGIN IMMEDIATE;
UPDATE effect_sql_migrations SET migration_id = -migration_id - 1 WHERE migration_id >= 35;
UPDATE effect_sql_migrations SET migration_id = -migration_id WHERE migration_id < 0;
INSERT INTO effect_sql_migrations (migration_id, name) VALUES (35, 'PushDevices');
COMMIT;
SQL
  fi
}

# activate <release-dir> — swap, restart, health check, roll back on failure.
activate() {
  local target="$1"
  release_is_complete "$target" || die "incomplete release, refusing to activate: $target"
  assert_unit_uses_symlink

  local previous
  previous="$(current_release)"

  if [ -n "$previous" ] && [ "$previous" != "$target" ]; then
    echo "$previous" > "$target/PREVIOUS"
  fi

  say "Pointing current -> $target and restarting $SERVICE"
  match_database_to "$target"
  point_current_at "$target"
  systemctl --user restart "$SERVICE"

  say "Health check ($HEALTH_URL)"
  if wait_healthy; then
    say "Healthy on $(basename "$target")"
    cat "$target/RELEASE_INFO" 2>/dev/null || true
    return 0
  fi

  warn "health check failed after $((HEALTH_ATTEMPTS * 2))s"
  systemctl --user status "$SERVICE" --no-pager --lines 40 || true

  if [ -z "$previous" ] || [ "$previous" = "$target" ]; then
    die "no previous release to roll back to — service is down on $(basename "$target")"
  fi
  if ! release_is_complete "$previous"; then
    die "previous release $previous is incomplete — cannot auto-roll back"
  fi

  warn "rolling back to $(basename "$previous")"
  match_database_to "$previous"
  point_current_at "$previous"
  systemctl --user restart "$SERVICE"

  if wait_healthy; then
    die "release $(basename "$target") failed its health check; rolled back to $(basename "$previous")"
  fi
  die "release failed AND rollback is unhealthy — inspect 'journalctl --user -u $SERVICE -n 200'"
}

# Keep the newest N, and never delete what `current` points at or its rollback target.
prune_releases() {
  say "Pruning old releases (keeping $KEEP_RELEASES)"
  local keep_current keep_previous old
  keep_current="$(current_release)"
  keep_previous="$(previous_release)"
  # shellcheck disable=SC2012
  ls -1dt "$RELEASES_DIR"/*/ 2>/dev/null | tail -n +"$((KEEP_RELEASES + 1))" | while read -r old; do
    old="${old%/}"
    old="$(readlink -f "$old")"
    [ "$old" = "$keep_current" ] && continue
    [ -n "$keep_previous" ] && [ "$old" = "$keep_previous" ] && continue
    echo "removing $(basename "$old")"
    rm -rf "$old"
  done
}
