#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# Tests of update.sh with a replaced `docker`: no daemon, no network.
set -Eeuo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
update_sh="${here}/update.sh"
test_directory="$(mktemp -d)"
trap 'rm -rf "${test_directory:?}"' EXIT

export UPDATE_ONCE=true
export AUTO_UPDATE_UPDATER=false
export COMPOSE_FILE="${BASH_SOURCE[0]}"
export STACK_ENV_FILE="${test_directory}/env.production"
export ENV_BACKUP_FILE="${test_directory}/state/env.production.backup"
export PROGRESS_FILE="${test_directory}/state/progress.json"
export BACKUP_DIR="${test_directory}/backups"
export HOST_STACK_DIR="$test_directory"
export STACK_DIR="${test_directory}/stack"
export STACK_REPORT_FILE="${test_directory}/state/stack-report.json"
export STACK_APPLY_FILE="${test_directory}/state/stack-apply.json"
export STACK_BACKUP_DIR="${test_directory}/backups/stack"
printf '%s\n' \
  'APP_URL=https://desk.example.org' \
  'AIDESK_IMAGE=ghcr.io/metaneutrons/aidesk:1.8.1' \
  'SOME_SETTING=preserved' >"$STACK_ENV_FILE"
# shellcheck source-path=SCRIPTDIR source=update.sh
source "$update_sh"

assert() { "$@" >/dev/null || { printf 'FAILED: %q ' "$@" >&2; printf '\n' >&2; exit 1; }; }
refute() { if "$@" >/dev/null 2>&1; then printf 'FAILED (should not hold): %q ' "$@" >&2; printf '\n' >&2; exit 1; fi; }

# ── Compose ───────────────────────────────────────────────────────────
# Compose runs in the updater and controls the daemon of the host: the project directory must
# be the host's, or relative bind sources become /stack/* on the host.
export PROBE="${test_directory}/probe.log"
# Invoked indirectly by compose_stack.
# shellcheck disable=SC2317,SC2329
docker() { printf 'args=%s\n' "$*" >"$PROBE"; }
compose_stack ps updater
assert grep -Fq -- "--project-directory $test_directory" "$PROBE"
assert grep -Fq -- "--env-file $STACK_ENV_FILE" "$PROBE"
assert grep -Fq -- "--project-name aidesk" "$PROBE"
unset -f docker

assert test "$RELEASE_API" = "https://api.github.com/repos/metaneutrons/postaingang/releases/latest"

# Docker makes a directory of a bind source that is missing. That must fail in the preflight,
# before a backup or a deployment. The variables expand in the inner shell.
# shellcheck disable=SC2016
refute env COMPOSE_FILE="$test_directory" STACK_ENV_FILE="$STACK_ENV_FILE" \
  HOST_STACK_DIR="$test_directory" UPDATE_SH="$update_sh" \
  bash -c 'source "$UPDATE_SH"; require_command() { :; }; validate_config' >/dev/null 2>&1

# ── Versions and tags ─────────────────────────────────────────────────
assert version_is_newer v1.8.1 v1.8.2
assert version_is_newer 1.8.9 v1.9.0
assert version_is_newer v1.9.9 v2.0.0
assert version_is_newer 1.9.9 1.10.0
refute version_is_newer v1.8.2 v1.8.2
refute version_is_newer 1.8.2 v1.8.2
refute version_is_newer v2.0.0 v1.9.9

# The tags of the images have no v, the tag of the release has one.
assert test "$(image_ref ghcr.io/metaneutrons/aidesk v1.8.2)" = "ghcr.io/metaneutrons/aidesk:1.8.2"
assert test "$(image_ref ghcr.io/metaneutrons/aidesk-updater 1.8.2)" = "ghcr.io/metaneutrons/aidesk-updater:1.8.2"

# Invoked indirectly by latest_release_tag.
# shellcheck disable=SC2317,SC2329
github_curl() { printf '%s' '[{"tag_name":"v1.8.1","draft":false,"prerelease":false},{"tag_name":"v1.10.0","draft":false,"prerelease":false},{"tag_name":"v1.9.0","draft":false,"prerelease":false},{"tag_name":"v2.0.0","draft":true,"prerelease":false},{"tag_name":"v3.0.0","draft":false,"prerelease":true}]'; }
assert test "$(latest_release_tag)" = "v1.10.0"
# shellcheck disable=SC2317,SC2329
github_curl() { printf '%s' '[{"tag_name":"v2.0.0","draft":true,"prerelease":false}]'; }
refute latest_release_tag
# shellcheck disable=SC2317,SC2329
github_curl() { printf '%s' '{"tag_name":"v1.8.2","draft":false,"prerelease":false}'; }
assert test "$(latest_release_tag)" = "v1.8.2"

# The control API resolves the release once and the worker is given exactly that one.
assert grep -Fq 'TARGET_VERSION: targetVersion' "${here}/control.mjs"

# ── Image pins ────────────────────────────────────────────────────────
# The rewrite is surgical: one key, the others untouched, the old file kept.
persist_env_pin AIDESK_IMAGE 'ghcr.io/metaneutrons/aidesk:1.8.2'
assert grep -Fx 'AIDESK_IMAGE=ghcr.io/metaneutrons/aidesk:1.8.2' "$STACK_ENV_FILE"
assert grep -Fx 'SOME_SETTING=preserved' "$STACK_ENV_FILE"
assert grep -Fx 'APP_URL=https://desk.example.org' "$STACK_ENV_FILE"
assert grep -Fx 'AIDESK_IMAGE=ghcr.io/metaneutrons/aidesk:1.8.1' "$ENV_BACKUP_FILE"
assert test "$(grep -c '^AIDESK_IMAGE=' "$STACK_ENV_FILE")" = 1
# A key that is not there yet is added, after a last line that has no newline.
printf 'LAST=line' >"$STACK_ENV_FILE"
persist_env_pin UPDATER_IMAGE 'ghcr.io/metaneutrons/aidesk-updater:1.8.2'
assert grep -Fx 'LAST=line' "$STACK_ENV_FILE"
assert grep -Fx 'UPDATER_IMAGE=ghcr.io/metaneutrons/aidesk-updater:1.8.2' "$STACK_ENV_FILE"
# A key that is there twice is ambiguous: nothing is written.
printf 'AIDESK_IMAGE=a\nAIDESK_IMAGE=b\n' >"$STACK_ENV_FILE"
refute persist_env_pin AIDESK_IMAGE 'ghcr.io/metaneutrons/aidesk:1.8.2'
assert test "$(cat "$STACK_ENV_FILE")" = "$(printf 'AIDESK_IMAGE=a\nAIDESK_IMAGE=b')"
printf '%s\n' 'AIDESK_IMAGE=ghcr.io/metaneutrons/aidesk:1.8.1' 'SOME_SETTING=preserved' >"$STACK_ENV_FILE"

# ── Services found by label ───────────────────────────────────────────
# shellcheck disable=SC2317,SC2329
docker() { printf '%s\n' "$*" >"$PROBE"; printf 'abc123\n'; }
assert test "$(service_container_id app)" = "abc123"
assert grep -Fq 'label=com.docker.compose.project=aidesk' "$PROBE"
assert grep -Fq 'label=com.docker.compose.service=app' "$PROBE"
unset -f docker

# ── Backup ────────────────────────────────────────────────────────────
# A bundled database is dumped. Without a container to ask and without BACKUP_ENABLED=false the
# update does not start.
# shellcheck disable=SC2317,SC2329
docker() { return 0; }
refute backup_database 1.8.2
assert test ! -e "$BACKUP_DIR" || test -z "$(ls -A "$BACKUP_DIR")"
BACKUP_ENABLED=false assert backup_database 1.8.2
unset -f docker

# shellcheck disable=SC2317,SC2329
docker() {
  case "$1" in
    ps) printf 'dbcontainer\n' ;;
    exec) printf 'PGDMP-content' ;;
  esac
}
backup_database v1.8.2
dump="$(ls "$BACKUP_DIR"/aidesk-pre-1.8.2-*.dump)"
assert test -s "$dump"
assert test "$(stat -c '%a' "$dump" 2>/dev/null || stat -f '%Lp' "$dump")" = 600
assert jq -e '.phase == "backing-up"' "$PROGRESS_FILE" >/dev/null
# A dump that comes out empty stops the update and leaves no file behind.
rm -f "${BACKUP_DIR:?}"/*
# shellcheck disable=SC2317,SC2329
docker() {
  case "$1" in
    ps) printf 'dbcontainer\n' ;;
    exec) : ;;
  esac
}
refute backup_database v1.8.3
assert test -z "$(ls -A "$BACKUP_DIR")"
# A failing pg_dump too.
# shellcheck disable=SC2317,SC2329
docker() {
  case "$1" in
    ps) printf 'dbcontainer\n' ;;
    exec) return 1 ;;
  esac
}
refute backup_database v1.8.3
assert test -z "$(ls -A "$BACKUP_DIR")"
unset -f docker

# ── Platform that deploys the product itself (Coolify) ────────────────
# Coolify labels every container of an application with coolify.managed=true and names the Compose
# project after the application. The labels of the own container and of the containers of the
# project are read; the answer of the daemon is replaced here. Each case runs in its own shell,
# because the settings of update.sh are readonly once it is sourced.
export CALLS="${test_directory}/calls.log"
platform_probe() {
  # The body is single-quoted on purpose, those variables expand in the inner shell.
  # shellcheck disable=SC2016
  env COMPOSE_FILE="$COMPOSE_FILE" STACK_ENV_FILE="$STACK_ENV_FILE" HOST_STACK_DIR="$test_directory" \
    PROGRESS_FILE="$PROGRESS_FILE" UPDATE_SH="$update_sh" UPDATE_ONCE="${ONCE:-true}" AUTO_UPDATE_UPDATER=false \
    OWN="${OWN:-}" LABELS="${LABELS:-}" CONTAINERS="${CONTAINERS-abc123}" DOCKER_FAILS="${DOCKER_FAILS:-0}" \
    CALLS="$CALLS" bash -c '
    source "$UPDATE_SH"
    docker() {
      printf "%s\n" "$*" >>"$CALLS"
      [[ "$DOCKER_FAILS" == "1" ]] && return 1
      case "$1" in
        inspect) case "$*" in *coolify.managed*) printf "%s\n" "$OWN" ;; esac ;;
        ps) case "$*" in *--format*coolify.managed*) printf "%s\n" "$LABELS" ;; *--format*) ;; *) printf "%s" "$CONTAINERS" ;; esac ;;
      esac
    }
    # What an update does after the platform is cleared: each step writes itself down.
    latest_release_tag() { printf "step latest_release_tag\n" >>"$CALLS"; printf "v1.9.0\n"; }
    current_version() { printf "1.8.1\n"; }
    verify_image() { printf "step verify_image\n" >>"$CALLS"; }
    backup_database() { printf "step backup_database\n" >>"$CALLS"; }
    deploy_with_rollback() { printf "step deploy_with_rollback\n" >>"$CALLS"; }
    schedule_updater_swap() { :; }
    validate_config() { :; }
    refusal() { check_platform || true; printf "%s" "$REFUSAL"; }
    "$@"
  ' _ "$@"
}
: >"$CALLS"
assert test "$(OWN=true platform_probe managed_platform)" = coolify
assert test "$(LABELS=$'\ntrue' platform_probe managed_platform)" = coolify
assert test -z "$(OWN="" LABELS="" platform_probe managed_platform)"
assert test -z "$(OWN=false LABELS=$'false\n' platform_probe managed_platform)"
assert test -z "$(LABELS=truely platform_probe managed_platform)"
# Only the project of the installation is asked about, never the whole host.
assert grep -Fq 'ps --all --filter label=com.docker.compose.project=aidesk' "$CALLS"
assert test -z "$(grep -E '^ps ' "$CALLS" | grep -v 'label=com.docker.compose.project=aidesk' || true)"
# The refusal names Coolify; an installation without the labels and with its containers is let through.
refuse_reason() { platform_probe refusal; }
assert test -z "$(OWN="" LABELS="" refuse_reason)"
assert test "$(OWN=true refuse_reason | grep -c Coolify)" = 1
assert test "$(LABELS=true refuse_reason | grep -c Coolify)" = 1
# No container of the project at all: said as that, and not as a missing database.
assert test "$(CONTAINERS="" refuse_reason | grep -c 'no container of the Compose project')" = 1
refute test -n "$(CONTAINERS="" refuse_reason | grep -i database)"
# A daemon that cannot be asked is said as that.
assert test "$(DOCKER_FAILS=1 refuse_reason | grep -c 'could not list the containers')" = 1

# An update under Coolify stops before the network, the signature, the backup and the containers,
# and the journal says why.
: >"$CALLS"
rm -f "$PROGRESS_FILE"
# shellcheck disable=SC2030,SC2031
( export OWN=true; refute platform_probe update_once )
assert jq -e '.phase == "failed" and (.detail | contains("Coolify"))' "$PROGRESS_FILE" >/dev/null
refute grep -Fq 'step ' "$CALLS"
refute grep -E '^(compose|exec|pull|image|run) ' "$CALLS"
: >"$CALLS"
rm -f "$PROGRESS_FILE"
( export LABELS=true; refute platform_probe update_once )
assert jq -e '.phase == "failed" and (.detail | contains("Coolify"))' "$PROGRESS_FILE" >/dev/null
refute grep -Fq 'step ' "$CALLS"
# No container of the project: the same, with its own message.
: >"$CALLS"
rm -f "$PROGRESS_FILE"
( export CONTAINERS=; refute platform_probe update_once )
assert jq -e '.phase == "failed" and (.detail | contains("no container of the Compose project"))' "$PROGRESS_FILE" >/dev/null
refute grep -Fq 'step ' "$CALLS"
# Without the labels the update runs its steps.
: >"$CALLS"
rm -f "$PROGRESS_FILE"
assert platform_probe update_once
assert grep -Fxq 'step verify_image' "$CALLS"
assert grep -Fxq 'step backup_database' "$CALLS"
assert grep -Fxq 'step deploy_with_rollback' "$CALLS"
# Watching for releases is not started under Coolify either.
# shellcheck disable=SC2030,SC2031
( export OWN=true ONCE=false; refute platform_probe main )

printf 'platform assertions passed\n'

printf 'updater shell tests passed\n'

# ── Readiness ─────────────────────────────────────────────────────────
# What the web server answers at /api/health/ready: ready with 200, unavailable with 503. The
# loop is real here, only curl is replaced; the time is cut to one second in a subshell
# because the limit is readonly once update.sh is sourced.
readiness() {
  # shellcheck disable=SC2016
  env READINESS_TIMEOUT_SECONDS=1 UPDATE_SH="$update_sh" ANSWER="$1" CURL_FAILS="${2:-0}" \
    COMPOSE_FILE="$COMPOSE_FILE" STACK_ENV_FILE="$STACK_ENV_FILE" HOST_STACK_DIR="$test_directory" \
    PROGRESS_FILE="$PROGRESS_FILE" \
    bash -c '
    source "$UPDATE_SH"
    curl() { [[ "$CURL_FAILS" == "1" ]] && return 22; printf "%s" "$ANSWER"; }
    wait_for_readiness false
  ' >/dev/null 2>&1
}
assert readiness '{"status":"ready"}'
refute readiness '{"status":"unavailable"}'
refute readiness '{"status":"ok"}'
refute readiness 'not json'
refute readiness '{"status":"ready"}' 1

# ── Deployment and rollback ───────────────────────────────────────────
# The migrations run first and must end well before the containers are replaced.
export CALLS="${test_directory}/calls.log"
: >"$CALLS"
# shellcheck disable=SC2317,SC2329
docker() {
  case "$1" in
    ps) printf 'appcontainer\n' ;;
    inspect) printf 'sha256:old\n' ;;
    image) return 0 ;;
    compose) printf 'AIDESK_IMAGE=%s %s\n' "${AIDESK_IMAGE:-}" "$*" >>"$CALLS"
             [[ "${FAIL_MIGRATE:-}" == "1" && "$*" == *" run "* && "${AIDESK_IMAGE:-}" == *":bad" ]] && return 1
             return 0 ;;
  esac
}
FAIL_MIGRATE=1 refute compose_deploy ghcr.io/metaneutrons/aidesk:bad
assert grep -Fq ' run --rm --no-deps -T migrate' "$CALLS"
refute grep -Fq ' up ' "$CALLS"
: >"$CALLS"
assert compose_deploy ghcr.io/metaneutrons/aidesk:1.8.2
assert test "$(grep -n ' run ' "$CALLS" | head -1 | cut -d: -f1)" -lt "$(grep -n ' up ' "$CALLS" | head -1 | cut -d: -f1)"
assert grep -Fq 'up --detach --no-deps --no-build --pull never --force-recreate app worker' "$CALLS"
assert grep -Fq 'AIDESK_IMAGE=ghcr.io/metaneutrons/aidesk:1.8.2 ' "$CALLS"
# The database and the storage are never named.
refute grep -E 'postgres|storage' "$CALLS"

# Healthy: the pin is written and the journal ends in `done`.
# shellcheck disable=SC2317,SC2329
wait_for_readiness() { return 0; }
export PHASE_STARTED_AT="2026-08-13T00:00:00Z"
assert deploy_with_rollback ghcr.io/metaneutrons/aidesk:1.8.2
assert grep -Fx 'AIDESK_IMAGE=ghcr.io/metaneutrons/aidesk:1.8.2' "$STACK_ENV_FILE"
assert jq -e '.phase == "done"' "$PROGRESS_FILE" >/dev/null

# Not ready: the old image goes back, the pin stays, the journal says what failed.
printf '%s\n' 'AIDESK_IMAGE=ghcr.io/metaneutrons/aidesk:1.8.2' >"$STACK_ENV_FILE"
: >"$CALLS"
# shellcheck disable=SC2317,SC2329
wait_for_readiness() { [[ "${1:-true}" == "true" ]] && set_phase "waiting-for-health"; [[ "${1:-true}" == "false" ]]; }
refute deploy_with_rollback ghcr.io/metaneutrons/aidesk:1.8.3
assert grep -Fq 'AIDESK_IMAGE=ghcr.io/metaneutrons/aidesk:1.8.3 ' "$CALLS"
assert grep -Fq 'AIDESK_IMAGE=ghcr.io/metaneutrons/aidesk:rollback ' "$CALLS"
assert grep -Fx 'AIDESK_IMAGE=ghcr.io/metaneutrons/aidesk:1.8.2' "$STACK_ENV_FILE"
assert jq -e '.phase == "failed" and .rollbackAttempted == true and .failedPhase == "waiting-for-health"' "$PROGRESS_FILE" >/dev/null

# The rollback fails as well: the journal asks for the operator.
# shellcheck disable=SC2317,SC2329
wait_for_readiness() { return 1; }
refute deploy_with_rollback ghcr.io/metaneutrons/aidesk:1.8.4
assert jq -e '.phase == "failed" and (.detail | contains("operator intervention"))' "$PROGRESS_FILE" >/dev/null
unset -f docker wait_for_readiness

printf 'deployment and rollback assertions passed\n'

# ── Updater self-update ───────────────────────────────────────────────
# The pin of the updater image is a surgical rewrite as well.
printf '%s\n' 'AIDESK_IMAGE=ghcr.io/metaneutrons/aidesk:1.8.2' 'SOME_SETTING=preserved' >"$STACK_ENV_FILE"
assert persist_env_pin UPDATER_IMAGE 'ghcr.io/metaneutrons/aidesk-updater:1.8.2'
assert grep -Fqx 'UPDATER_IMAGE=ghcr.io/metaneutrons/aidesk-updater:1.8.2' "$STACK_ENV_FILE"
assert grep -Fqx 'AIDESK_IMAGE=ghcr.io/metaneutrons/aidesk:1.8.2' "$STACK_ENV_FILE"
assert grep -Fqx 'SOME_SETTING=preserved' "$STACK_ENV_FILE"

# Switched off by policy: an update of the product does not swap the updater.
assert test "$AUTO_UPDATE_UPDATER" = "false"
assert schedule_updater_swap v1.9.0

swap_probe() {
  # `env` rather than a prefix: the flag is readonly in this shell once update.sh is sourced.
  # The body is single-quoted on purpose, those variables expand in the inner shell.
  # shellcheck disable=SC2016
  env AUTO_UPDATE_UPDATER=true UPDATER_VERSION="$1" UPDATE_ONCE=true \
    COMPOSE_FILE="$COMPOSE_FILE" STACK_ENV_FILE="$STACK_ENV_FILE" \
    HOST_STACK_DIR="$test_directory" \
    ENV_BACKUP_FILE="$ENV_BACKUP_FILE" SWAP_RESULT_FILE="${test_directory}/state/swap.json" \
    PROBE_LOG="$PROBE_LOG" UPDATE_SH="$update_sh" \
    bash -c '
    source "$UPDATE_SH"
    verify_image() { printf "%s %s\n" "$1" "$2" >>"$PROBE_LOG.verify"; return 0; }
    service_container_id() { printf "self-id"; }
    docker() {
      case "$1" in
        inspect) printf "ghcr.io/metaneutrons/aidesk-updater:%s\n" "${UPDATER_VERSION#v}" ;;
        run) printf "%s\n" "$*" >>"$PROBE_LOG" ;;
      esac
    }
    schedule_updater_swap "$1" || true
  ' _ "$2"
}

export PROBE_LOG="${test_directory}/swap-probe.log"
: >"$PROBE_LOG"
swap_result="${test_directory}/state/swap.json"
mkdir -p "$(dirname "$swap_result")"
printf '%s\n' '{"outcome":"rolled-back","detail":"stale","at":null}' >"$swap_result"

# Behind the release: a detached helper for the right candidate, after the signature was checked.
swap_probe 1.8.1 v1.8.2
assert test ! -e "$swap_result"
assert grep -q -- '--swap-updater ghcr.io/metaneutrons/aidesk-updater:1.8.2' "$PROBE_LOG"
assert grep -Fxq 'ghcr.io/metaneutrons/aidesk-updater:1.8.2 ghcr.io/metaneutrons/aidesk-updater' "$PROBE_LOG.verify"
# It takes over the mounts instead of passing container paths as host paths.
assert grep -q -- '--volumes-from self-id' "$PROBE_LOG"
# It has no network while it swaps.
assert grep -q -- '--network none' "$PROBE_LOG"
assert grep -q -- "--env HOST_STACK_DIR=$test_directory" "$PROBE_LOG"
assert grep -q -- "--env STACK_ENV_FILE=$STACK_ENV_FILE" "$PROBE_LOG"
assert grep -q -- '--entrypoint /usr/local/bin/aidesk-update' "$PROBE_LOG"

# Already current, and newer than the release: no helper.
: >"$PROBE_LOG"
swap_probe 1.8.2 v1.8.2
swap_probe 1.9.9 v1.8.2
refute test -s "$PROBE_LOG"

# A helper that cannot be started is a result the page can show instead of an overlay that
# spins on.
# shellcheck disable=SC2016
env AUTO_UPDATE_UPDATER=true UPDATER_VERSION=1.8.1 UPDATE_ONCE=true \
  COMPOSE_FILE="$COMPOSE_FILE" STACK_ENV_FILE="$STACK_ENV_FILE" \
  HOST_STACK_DIR="$test_directory" ENV_BACKUP_FILE="$ENV_BACKUP_FILE" \
  SWAP_RESULT_FILE="$swap_result" UPDATE_SH="$update_sh" \
  bash -c '
    source "$UPDATE_SH"
    verify_image() { return 0; }
    service_container_id() { printf "self-id"; }
    docker() {
      [[ "$1" == "inspect" ]] && printf "ghcr.io/metaneutrons/aidesk-updater:1.8.1\n"
      [[ "$1" != "run" ]]
    }
    if schedule_updater_swap v1.8.2; then exit 1; fi
  '
assert jq -e '.outcome == "failed" and (.detail | contains("detached updater swap helper"))' \
  "$swap_result" >/dev/null

# An image whose signature does not hold is never handed to a helper.
: >"$PROBE_LOG"
# shellcheck disable=SC2016
env AUTO_UPDATE_UPDATER=true UPDATER_VERSION=1.8.1 UPDATE_ONCE=true \
  COMPOSE_FILE="$COMPOSE_FILE" STACK_ENV_FILE="$STACK_ENV_FILE" \
  HOST_STACK_DIR="$test_directory" ENV_BACKUP_FILE="$ENV_BACKUP_FILE" \
  SWAP_RESULT_FILE="$swap_result" UPDATE_SH="$update_sh" PROBE_LOG="$PROBE_LOG" \
  bash -c '
    source "$UPDATE_SH"
    verify_image() { return 1; }
    service_container_id() { printf "self-id"; }
    docker() { [[ "$1" == "run" ]] && printf "%s\n" "$*" >>"$PROBE_LOG"; return 0; }
    if schedule_updater_swap v1.8.2; then exit 1; fi
  '
refute test -s "$PROBE_LOG"
assert jq -e '.outcome == "failed" and (.detail | contains("signature verification"))' \
  "$swap_result" >/dev/null

printf 'updater self-update assertions passed\n'

# ── Phase journal ─────────────────────────────────────────────────────
# The product cannot narrate its own restart, so the journal is the only progress the page can
# show. Its shape is fixed here.
export PHASE_STARTED_AT="2026-08-13T00:00:00Z"
set_phase "deploying" "ghcr.io/metaneutrons/aidesk:1.8.2"
assert jq -e '.phase == "deploying"' "$PROGRESS_FILE" >/dev/null
assert jq -e '.detail == "ghcr.io/metaneutrons/aidesk:1.8.2"' "$PROGRESS_FILE" >/dev/null
# startedAt survives the phases, so the page can show the elapsed time.
assert jq -e '.startedAt == "2026-08-13T00:00:00Z"' "$PROGRESS_FILE" >/dev/null
set_phase "done"
assert jq -e '.phase == "done" and .detail == null' "$PROGRESS_FILE" >/dev/null

# The step that failed stays known while the rollback goes on.
set_phase "verifying"
set_phase "backing-up"
set_phase "deploying"
set_phase "rolling-back" "rollback image"
assert jq -e '.phase == "rolling-back" and .failedPhase == "deploying" and .rollbackAttempted == true' "$PROGRESS_FILE" >/dev/null
set_phase "failed" "new release was rolled back"
assert jq -e '.phase == "failed" and .failedPhase == "deploying" and .rollbackAttempted == true' "$PROGRESS_FILE" >/dev/null

# Writing the journal must never abort an update, even where it cannot be written. In a
# subshell: PROGRESS_FILE is readonly once update.sh is sourced.
# shellcheck disable=SC2016
assert env PROGRESS_FILE=/proc/nonexistent/progress.json UPDATE_SH="$update_sh" \
  bash -c 'source "$UPDATE_SH"; set_phase "verifying"' >/dev/null 2>&1

printf 'phase journal assertions passed\n'

# ── Stack files ───────────────────────────────────────────────────────
# A bundle as the image carries it, and a stack directory that differs from it in each possible way.
bundle="${test_directory}/bundle/stack"
mkdir -p "$bundle/config/rspamd/local.d" "$bundle/config/caddy" "$STACK_DIR/config/rspamd/local.d" "$STACK_DIR/config/caddy"
printf '%s\n' '# comment' 'file compose.production.yaml' 'directory config/rspamd/local.d' \
  'file config/caddy/Caddyfile.production' >"$bundle/stack.manifest"
printf 'services: {}\n' >"$bundle/compose.production.yaml"
printf 'new options\n' >"$bundle/config/rspamd/local.d/options.inc"
printf 'same\n' >"$bundle/config/rspamd/local.d/redis.conf"
printf 'added\n' >"$bundle/config/rspamd/local.d/added.conf"
printf 'caddy\n' >"$bundle/config/caddy/Caddyfile.production"
printf 'services: {}\n' >"$STACK_DIR/compose.production.yaml"
printf 'old options\n' >"$STACK_DIR/config/rspamd/local.d/options.inc"
printf 'same\n' >"$STACK_DIR/config/rspamd/local.d/redis.conf"
printf 'stale\n' >"$STACK_DIR/config/rspamd/local.d/stale.conf"
printf 'caddy\n' >"$STACK_DIR/config/caddy/Caddyfile.production"
# A file beside one that the release owns only as a single file is the installation's.
printf 'local\n' >"$STACK_DIR/config/caddy/Caddyfile"
differences="$(stack_differences "$bundle")"
assert test "$differences" = "$(printf '%s\n' 'missing config/rspamd/local.d/added.conf' \
  'changed config/rspamd/local.d/options.inc' 'extra config/rspamd/local.d/stale.conf')"
assert stack_mounted

# A manifest that points out of the stack directory is refused, and so is an unknown kind.
mkdir -p "${test_directory}/bad/stack"
printf 'file ../etc/passwd\n' >"${test_directory}/bad/stack/stack.manifest"
refute manifest_entries "${test_directory}/bad/stack"
printf 'file /etc/passwd\n' >"${test_directory}/bad/stack/stack.manifest"
refute manifest_entries "${test_directory}/bad/stack"
printf 'link config\n' >"${test_directory}/bad/stack/stack.manifest"
refute manifest_entries "${test_directory}/bad/stack"
refute stack_differences "${test_directory}/bad/stack"

# The report lists the differences with the release that runs.
write_stack_report drift "" 0.28.0 "$differences" >/dev/null
assert jq -e '.state == "drift" and .release == "0.28.0" and .mode == "report" and (.files | length) == 3' "$STACK_REPORT_FILE"
assert jq -e '.files[1] == {change: "changed", path: "config/rspamd/local.d/options.inc"}' "$STACK_REPORT_FILE"

# Applying writes the release's files, keeps what it changes, and the restore brings back exactly the state before.
before_tree="$(cd "$STACK_DIR" && find . -type f -exec sha256sum {} + | LC_ALL=C sort)"
assert backup_stack_files v0.28.0 "$differences"
install_stack_files "$bundle" "$differences"
assert test -z "$(stack_differences "$bundle")"
assert test "$(cat "$STACK_DIR/config/caddy/Caddyfile")" = local
assert test "$(stat -c %a "$STACK_DIR/config/rspamd/local.d/added.conf" 2>/dev/null || stat -f %Lp "$STACK_DIR/config/rspamd/local.d/added.conf")" = 644
assert restore_stack_files
assert test "$(cd "$STACK_DIR" && find . -type f -exec sha256sum {} + | LC_ALL=C sort)" = "$before_tree"
assert test "$differences" = "$(stack_differences "$bundle")"

# The services: one whose definition changed, one that is new, one whose mounted file changed, and the ones that are
# left alone (the product, the updater, one-shot services and those that did not change).
model() { jq -n --argjson rspamd "$1" --argjson extra "$2" '{services: ({
  postgres: {image: "postgres:18"}, app: {image: "aidesk:1"}, updater: {image: "u:1"},
  init: {image: "busybox", restart: "no"},
  rspamd: {image: "rspamd:4", volumes: [{type: "bind", source: "./config/rspamd/local.d", target: "/etc/rspamd/local.d"}]},
  clamd: {image: "clamav:1"},
  proxy: {image: "caddy:2", volumes: [{type: "bind", source: "./config/caddy/Caddyfile.production", target: "/etc/caddy/Caddyfile"}]}
} + $extra | .rspamd.image = $rspamd)}'; }
old_model="$(model '"rspamd:4"' '{}')"
new_model="$(model '"rspamd:4"' '{"resolver": {"image": "unbound:1"}, "clamd": {"image": "clamav:2"}, "app": {"image": "aidesk:2"}}')"
assert plan_stack_services "$old_model" "$new_model" "$differences"
assert test "${STACK_TARGETS[*]}" = "clamd resolver"
assert test "${STACK_NEW_SERVICES[*]}" = "resolver"
assert test "${STACK_RESTARTS[*]}" = "rspamd"
# A file of the proxy changed: it is restarted, rspamd is not.
assert plan_stack_services "$old_model" "$old_model" "changed config/caddy/Caddyfile.production"
assert test "${STACK_RESTARTS[*]}" = "proxy"
assert test "${#STACK_TARGETS[@]}" = 0
# A change of a protected service refuses the whole application.
protected_model="$(jq '.services.postgres.image = "postgres:19"' <<<"$new_model")"
refute plan_stack_services "$old_model" "$protected_model" "$differences"
assert test "$STACK_REFUSAL" = "the release changes the protected service postgres"

# The override of the installation is read after the file of the release.
# shellcheck disable=SC2016
assert env COMPOSE_OVERRIDE_FILE=compose.override.yaml STACK_DIR="$STACK_DIR" HOST_STACK_DIR="$test_directory" \
  STACK_ENV_FILE="$STACK_ENV_FILE" PROBE="$PROBE" UPDATE_SH="$update_sh" bash -c '
    source "$UPDATE_SH"
    docker() { printf "args=%s\n" "$*" >"$PROBE"; }
    compose_stack config
    grep -Fq -- "--file $COMPOSE_FILE --file $STACK_DIR/compose.override.yaml config" "$PROBE"'
# A STACK_SYNC that is not known is refused before anything else.
# shellcheck disable=SC2016
refute env STACK_SYNC=sometimes COMPOSE_FILE="$COMPOSE_FILE" STACK_ENV_FILE="$STACK_ENV_FILE" HOST_STACK_DIR="$test_directory" \
  UPDATE_SH="$update_sh" bash -c 'source "$UPDATE_SH"; require_command() { :; }; validate_config' >/dev/null 2>&1
# In the mode `report` an update writes nothing.
STACK_APPLIED=true
prepare_stack_sync ghcr.io/metaneutrons/aidesk:1.8.2 v1.8.2
assert test "$STACK_APPLIED" = false
assert test "$(cat "$STACK_DIR/config/rspamd/local.d/options.inc")" = "old options"
unset -f model

printf 'stack file assertions passed\n'
