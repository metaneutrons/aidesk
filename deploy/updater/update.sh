#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-3.0-or-later
# The worker of the updater: checks a release, verifies the signed image, backs up the
# database, replaces the containers of the product and puts the old image back if the new
# one does not become ready. The control API (control.mjs) starts it for one update.

set -Eeuo pipefail

readonly RELEASE_API="${RELEASE_API:-https://api.github.com/repos/metaneutrons/postaingang/releases/latest}"
readonly TARGET_VERSION="${TARGET_VERSION:-}"
readonly IMAGE_REPOSITORY="${IMAGE_REPOSITORY:-ghcr.io/metaneutrons/aidesk}"
readonly UPDATER_IMAGE_REPOSITORY="${UPDATER_IMAGE_REPOSITORY:-ghcr.io/metaneutrons/aidesk-updater}"
readonly COMPOSE_FILE="${COMPOSE_FILE:-/stack/compose.production.yaml}"
# The environment file of the installation (passed to Compose with --env-file). The updater
# writes the two image pins into it, so it is mounted writable.
readonly STACK_ENV_FILE="${STACK_ENV_FILE:-/stack/env.production}"
HOST_STACK_DIR="${HOST_STACK_DIR:-}"
readonly ENV_BACKUP_FILE="${ENV_BACKUP_FILE:-/state/env.production.backup}"
readonly COMPOSE_PROJECT="${COMPOSE_PROJECT:-aidesk}"
# Services replaced by an update. The migrations run first, once, then the two long-running ones.
readonly MIGRATE_SERVICE="${MIGRATE_SERVICE:-migrate}"
readonly APP_SERVICE="${APP_SERVICE:-app}"
readonly WORKER_SERVICE="${WORKER_SERVICE:-worker}"
# The SMTP receiver (profile smtp-inbound) runs the same image and is replaced with the others when it is running.
readonly RECEIVER_SERVICE="${RECEIVER_SERVICE:-smtp-receiver}"
readonly DATABASE_SERVICE="${DATABASE_SERVICE:-postgres}"
readonly UPDATER_SERVICE="${UPDATER_SERVICE:-updater}"
readonly DATABASE_USER="${POSTGRES_USER:-aidesk}"
readonly DATABASE_NAME="${POSTGRES_DB:-aidesk}"
readonly BACKUP_DIR="${BACKUP_DIR:-/backups}"
readonly BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
readonly POLL_INTERVAL_SECONDS="${POLL_INTERVAL_SECONDS:-3600}"
readonly READINESS_URL="${READINESS_URL:-http://app:3000/api/health/ready}"
readonly READINESS_TIMEOUT_SECONDS="${READINESS_TIMEOUT_SECONDS:-120}"
# Both images are built and signed by the same workflow, on the tag of a release.
readonly COSIGN_ISSUER="https://token.actions.githubusercontent.com"
readonly COSIGN_IDENTITY_REGEXP='^https://github\.com/metaneutrons/postaingang/\.github/workflows/release-image\.yml@refs/tags/v[0-9]+\.[0-9]+\.[0-9]+$'
# A detached helper replaces the updater, checks it and puts the old one back if it fails.
readonly AUTO_UPDATE_UPDATER="${AUTO_UPDATE_UPDATER:-true}"
readonly UPDATER_SWAP_TIMEOUT_SECONDS="${UPDATER_SWAP_TIMEOUT_SECONDS:-180}"
# The result of a swap outlives the container that did it, so the new updater can report it.
readonly SWAP_RESULT_FILE="${SWAP_RESULT_FILE:-/state/updater-swap.json}"
# The product cannot report its own restart, so each step is written down here and the
# control API hands it to the settings page.
readonly PROGRESS_FILE="${PROGRESS_FILE:-/state/updater-progress.json}"
# The files of the installation that come with a release (config/stack.manifest): the image of the product carries them
# under STACK_BUNDLE_PATH. The updater compares them with the stack directory (`report`), writes them during an update
# (`apply`) or leaves them alone (`off`). See "Stack files" in docs/updating.md.
readonly STACK_DIR="${STACK_DIR:-/stack}"
readonly STACK_SYNC="${STACK_SYNC:-report}"
readonly STACK_BUNDLE_PATH="${STACK_BUNDLE_PATH:-/app/deploy/stack}"
readonly STACK_REPORT_FILE="${STACK_REPORT_FILE:-/state/stack-report.json}"
readonly STACK_APPLY_FILE="${STACK_APPLY_FILE:-/state/stack-apply.json}"
readonly STACK_BACKUP_DIR="${STACK_BACKUP_DIR:-${BACKUP_DIR}/stack}"
# Services whose definition a release may not change through the updater: their data is at stake. A release that would
# change one is installed without its stack files, and the report says why.
readonly STACK_PROTECTED_SERVICES="${STACK_PROTECTED_SERVICES:-postgres storage}"
# The services of the product image, which the deployment replaces anyway, and the updater, which replaces itself.
readonly STACK_IMAGE_SERVICES="${MIGRATE_SERVICE} ${APP_SERVICE} ${WORKER_SERVICE} ${RECEIVER_SERVICE} ${UPDATER_SERVICE}"
# A Compose file of the installation that is read after the one of the release (relative to STACK_DIR, or absolute).
# The changes of an installation belong there, so that the file of the release stays as it came.
COMPOSE_OVERRIDE_FILE="${COMPOSE_OVERRIDE_FILE:-}"
[[ -z "$COMPOSE_OVERRIDE_FILE" || "$COMPOSE_OVERRIDE_FILE" == /* ]] || COMPOSE_OVERRIDE_FILE="${STACK_DIR}/${COMPOSE_OVERRIDE_FILE}"
readonly COMPOSE_OVERRIDE_FILE
# What one application of the stack files changed; read by the deployment and by its rollback.
STACK_APPLIED=false
STACK_BACKUP=""
STACK_TARGETS=()
STACK_RESTARTS=()
STACK_NEW_SERVICES=()
STACK_REFUSAL=""
CURRENT_PHASE=""
FAILED_PHASE=""
ROLLBACK_ATTEMPTED=false

log() {
  printf '%s aidesk-updater: %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*" >&2
}

die() {
  log "ERROR: $*"
  return 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

validate_config() {
  for command in curl jq docker cosign; do
    require_command "$command"
  done
  # `-r` accepts directories, and Docker creates a directory when the source of a bind mount
  # is missing. That would pass here and fail only after the backup.
  [[ -f "$COMPOSE_FILE" && -r "$COMPOSE_FILE" ]] ||
    die "compose file is not a readable regular file: $COMPOSE_FILE"
  [[ -f "$STACK_ENV_FILE" && -r "$STACK_ENV_FILE" ]] ||
    die "environment file is not a readable regular file: $STACK_ENV_FILE"
  [[ -w "$STACK_ENV_FILE" ]] || die "environment file is not writable: $STACK_ENV_FILE"
  if [[ -n "$COMPOSE_OVERRIDE_FILE" ]]; then
    [[ -f "$COMPOSE_OVERRIDE_FILE" && -r "$COMPOSE_OVERRIDE_FILE" ]] ||
      die "compose override file is not a readable regular file: $COMPOSE_OVERRIDE_FILE"
  fi
  [[ "$STACK_SYNC" =~ ^(report|apply|off)$ ]] || die "STACK_SYNC must be report, apply or off"
  HOST_STACK_DIR="$(resolve_host_stack_dir)" || return 1
  [[ "$POLL_INTERVAL_SECONDS" =~ ^[0-9]+$ ]] || die "POLL_INTERVAL_SECONDS must be numeric"
  (( POLL_INTERVAL_SECONDS >= 300 )) || die "POLL_INTERVAL_SECONDS must be at least 300"
  [[ "$READINESS_TIMEOUT_SECONDS" =~ ^[0-9]+$ ]] || die "READINESS_TIMEOUT_SECONDS must be numeric"
  (( READINESS_TIMEOUT_SECONDS >= 30 )) || die "READINESS_TIMEOUT_SECONDS must be at least 30"
  [[ "$BACKUP_RETENTION_DAYS" =~ ^[0-9]+$ ]] || die "BACKUP_RETENTION_DAYS must be numeric"
}

# Compose resolves relative bind sources on the host of the Docker daemon, not inside this
# container. The directory is taken from where the compose file is mounted from.
resolve_host_stack_dir() {
  local source
  if [[ -n "$HOST_STACK_DIR" ]]; then
    [[ "$HOST_STACK_DIR" == /* ]] || {
      die "HOST_STACK_DIR must be an absolute host path"
      return 1
    }
    printf '%s\n' "$HOST_STACK_DIR"
    return 0
  fi

  # The stack directory itself is mounted since the stack files came; before, only the compose file was.
  source="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "'"$STACK_DIR"'"}}{{.Source}}{{end}}{{end}}' \
    "${HOSTNAME:-}" 2>/dev/null || true)"
  if [[ -n "$source" && "$source" == /* ]]; then
    printf '%s\n' "$source"
    return 0
  fi
  source="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "'"$COMPOSE_FILE"'"}}{{.Source}}{{end}}{{end}}' \
    "${HOSTNAME:-}" 2>/dev/null || true)"
  [[ -n "$source" && "$source" == /* ]] || {
    die "could not determine the host stack directory"
    return 1
  }
  dirname "$source"
}

compose_stack() {
  local host_stack_dir="$HOST_STACK_DIR"
  [[ -n "$host_stack_dir" && "$host_stack_dir" == /* ]] || {
    die "host stack directory is unavailable"
    return 1
  }
  local -a files=(--file "$COMPOSE_FILE")
  [[ -z "$COMPOSE_OVERRIDE_FILE" ]] || files+=(--file "$COMPOSE_OVERRIDE_FILE")
  HOST_STACK_DIR="$host_stack_dir" docker compose \
    --env-file "$STACK_ENV_FILE" \
    --project-directory "$host_stack_dir" \
    --project-name "$COMPOSE_PROJECT" \
    "${files[@]}" "$@"
}

# The container of a service, found by the labels Compose sets. `compose ps` would not list
# a service of a profile that is not active in this process, and the profiles of the
# installation are not known here.
service_container_id() {
  docker ps --quiet \
    --filter "label=com.docker.compose.project=${COMPOSE_PROJECT}" \
    --filter "label=com.docker.compose.service=${1}" | head -n1
}

# Coolify deploys the product itself: it builds the containers from its own file and replaces them
# on every deployment, so an update made here would be undone by the next one. It labels every
# container of an application with coolify.managed=true and names the Compose project after the
# application, not after COMPOSE_PROJECT. So the labels of this updater's own container and of the
# containers of the project are looked at. Other containers of the host do not count: a host that
# runs Coolify for other applications can still have a Compose installation of its own.
# Prints the platform ("coolify") or nothing.
managed_platform() {
  local own project
  own="$(docker inspect --format '{{index .Config.Labels "coolify.managed"}}' "${HOSTNAME:-}" 2>/dev/null)" || own=""
  project="$(docker ps --all --filter "label=com.docker.compose.project=${COMPOSE_PROJECT}" \
    --format '{{.Label "coolify.managed"}}' 2>/dev/null)" || project=""
  if printf '%s\n%s\n' "$own" "$project" | grep -Fxq true; then
    printf 'coolify\n'
  fi
}

# Whether this installation can be updated here at all. Nothing is pulled, backed up or replaced
# before this has said yes. The reason of a refusal is left in REFUSAL.
REFUSAL=""
check_platform() {
  local containers
  REFUSAL=""
  if [[ "$(managed_platform)" == "coolify" ]]; then
    REFUSAL="this installation is run by Coolify, which replaces the containers on every deployment and would undo an update made here; update it in Coolify by deploying again, and do not run the updater there"
    return 1
  fi
  if ! containers="$(docker ps --all --quiet \
      --filter "label=com.docker.compose.project=${COMPOSE_PROJECT}" 2>/dev/null)"; then
    REFUSAL="could not list the containers; the Docker socket must be mounted into the updater"
    return 1
  fi
  if [[ -z "$containers" ]]; then
    REFUSAL="no container of the Compose project \"${COMPOSE_PROJECT}\" exists; COMPOSE_PROJECT must be the project name of this installation (docker compose ls shows it)"
    return 1
  fi
}

github_curl() {
  local -a headers=(
    -H "Accept: application/vnd.github+json"
    -H "X-GitHub-Api-Version: 2022-11-28"
    -H "User-Agent: aidesk-updater"
  )
  if [[ -n "${GITHUB_TOKEN:-}" ]]; then
    headers+=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
  fi
  curl --fail --silent --show-error --location --max-time 30 \
    --retry 3 --retry-all-errors --retry-delay 1 --retry-max-time 25 \
    "${headers[@]}" "$@"
}

# A release is published only after its images are signed and checked (release-image.yml),
# so the latest release is one whose images exist.
latest_release_tag() {
  local releases tag
  releases="$(github_curl "$RELEASE_API")" || return 1
  tag="$(jq -er '
    (if type == "array" then . else [.] end)
    | map(select(
        .draft == false
        and .prerelease == false
        and (.tag_name | type == "string" and test("^v[0-9]+\\.[0-9]+\\.[0-9]+$"))
      ))
    | sort_by(.tag_name | ltrimstr("v") | split(".") | map(tonumber))
    | last
    | .tag_name
  ' <<<"$releases")" || {
    die "GitHub Releases contains no stable release"
    return 1
  }
  printf '%s\n' "$tag"
}

# The tags of the images carry no `v` (docker/metadata-action), the tag of the release does.
image_ref() {
  printf '%s:%s\n' "$1" "${2#v}"
}

# The version of the image the product runs from, empty for an image built on this machine.
current_version() {
  local container image_id
  container="$(service_container_id "$APP_SERVICE")"
  [[ -n "$container" ]] || return 1
  image_id="$(docker inspect --format '{{.Image}}' "$container" 2>/dev/null)" || return 1
  docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' \
    "$image_id" 2>/dev/null
}

version_is_newer() {
  local current="${1#v}" candidate="${2#v}"
  [[ "$current" != "$candidate" ]] || return 1
  [[ "$(printf '%s\n%s\n' "$current" "$candidate" | sort -V | tail -n1)" == "$candidate" ]]
}

verify_image() {
  local candidate="$1" repository="${2:-$IMAGE_REPOSITORY}" digest
  if ! docker pull --quiet "$candidate" >/dev/null; then
    die "signed release image is not available: $candidate"
    return 1
  fi
  if ! digest="$(docker image inspect --format '{{ json .RepoDigests }}' "$candidate" |
      jq -er --arg prefix "${repository}@sha256:" 'map(select(startswith($prefix))) | first')"; then
    die "pulled image has no trusted digest for $repository"
    return 1
  fi
  [[ "$digest" == "${repository}@sha256:"* ]] ||
    { die "pulled image has unexpected digest identity: $digest"; return 1; }

  log "verifying Sigstore identity for $digest"
  if ! cosign verify \
    --certificate-oidc-issuer "$COSIGN_ISSUER" \
    --certificate-identity-regexp "$COSIGN_IDENTITY_REGEXP" \
    "$digest" >/dev/null; then
    die "image signature or publishing identity is invalid: $candidate"
    return 1
  fi
}

# The dump of the database that comes with the installation (profile `bundled`). With a
# database of your own there is no container to ask: back it up yourself and say so with
# BACKUP_ENABLED=false, or the update does not start.
backup_database() {
  local database destination temporary
  if [[ "${BACKUP_ENABLED:-true}" != "true" ]]; then
    log "database backup is switched off (BACKUP_ENABLED=false)"
    return 0
  fi
  database="$(service_container_id "$DATABASE_SERVICE")"
  [[ -n "$database" ]] ||
    { die "no bundled database is running; set BACKUP_ENABLED=false if you back up your own"; return 1; }

  mkdir -p "$BACKUP_DIR"
  destination="${BACKUP_DIR}/aidesk-pre-${1#v}-$(date -u +'%Y%m%dT%H%M%SZ').dump"
  temporary="${destination}.tmp"

  set_phase "backing-up"
  log "creating pre-update database backup"
  if ! (umask 077 && docker exec "$database" pg_dump \
      --username "$DATABASE_USER" --dbname "$DATABASE_NAME" --format custom >"$temporary"); then
    rm -f "$temporary"
    die "database backup failed; update aborted"
    return 1
  fi
  [[ -s "$temporary" ]] || {
    rm -f "$temporary"
    die "database backup is empty; update aborted"
    return 1
  }
  mv "$temporary" "$destination"
  find "$BACKUP_DIR" -type f -name 'aidesk-pre-*.dump' \
    -mtime "+${BACKUP_RETENTION_DAYS}" -delete
  log "database backup stored at $destination"
}

# Migrations first, in a container of their own that has to end well, then the web server, the
# worker and a running SMTP receiver from the same image. The database and the storage are not touched.
compose_deploy() {
  local image="$1" replaced=("$APP_SERVICE" "$WORKER_SERVICE")
  AIDESK_IMAGE="$image" compose_stack run --rm --no-deps -T "$MIGRATE_SERVICE" || return 1
  # Naming a service of a profile that is off would switch it on, so only a receiver that is running is named.
  # It is looked for by the labels of Compose: a service of a profile that is off is unknown to `compose ps`.
  if [[ -n "$(docker ps --quiet \
    --filter "label=com.docker.compose.project=${COMPOSE_PROJECT}" \
    --filter "label=com.docker.compose.service=${RECEIVER_SERVICE}" 2>/dev/null || true)" ]]; then
    replaced+=("$RECEIVER_SERVICE")
  fi
  AIDESK_IMAGE="$image" compose_stack \
    up --detach --no-deps --no-build --pull never --force-recreate "${replaced[@]}"
}

# Set exactly one KEY=value line in the environment file (added when it is not there),
# keeping a restorable copy first. Used for the pin of the product image and of the updater
# image: without it a later `docker compose up` would bring the old image back.
persist_env_pin() {
  local key="$1" value="$2" count temporary backup_temporary
  count="$(grep -c "^${key}=" "$STACK_ENV_FILE" || true)"
  [[ "$count" == "0" || "$count" == "1" ]] || {
    die "environment file must not contain more than one ${key} setting"
    return 1
  }

  mkdir -p "$(dirname "$ENV_BACKUP_FILE")"
  temporary="$(mktemp)"
  backup_temporary="${ENV_BACKUP_FILE}.tmp"
  if [[ "$count" == "1" ]]; then
    awk -v key="$key" -v value="$value" '
      index($0, key "=") == 1 { print key "=" value; next }
      { print }
    ' "$STACK_ENV_FILE" >"$temporary"
  else
    { cat "$STACK_ENV_FILE"; [[ -z "$(tail -c1 "$STACK_ENV_FILE")" ]] || printf '\n'; printf '%s=%s\n' "$key" "$value"; } >"$temporary"
  fi
  (umask 077 && cp -p "$STACK_ENV_FILE" "$backup_temporary")
  mv -f "$backup_temporary" "$ENV_BACKUP_FILE"

  # Written in place (not renamed over): the file is a bind mount, and a new file would not
  # be the one the host sees.
  if ! cp "$temporary" "$STACK_ENV_FILE" ||
      ! grep -Fx "${key}=${value}" "$STACK_ENV_FILE" >/dev/null; then
    cp "$ENV_BACKUP_FILE" "$STACK_ENV_FILE" || true
    rm -f "$temporary"
    die "could not persist ${key}"
    return 1
  fi
  rm -f "$temporary"
  sync -f "$STACK_ENV_FILE" 2>/dev/null || true
  log "persisted image pin: ${key}=${value}"
}

wait_for_readiness() {
  local publish_phase="${1:-true}"
  local deadline=$((SECONDS + READINESS_TIMEOUT_SECONDS))
  [[ "$publish_phase" == "true" ]] && set_phase "waiting-for-health"
  while (( SECONDS < deadline )); do
    if curl --fail --silent --show-error --max-time 5 "$READINESS_URL" |
        jq -e '.status == "ready"' >/dev/null; then
      return 0
    fi
    sleep 3
  done
  return 1
}

# The services of the stack files first (only when they were applied), then the product.
deploy_release() { # image
  if [[ "$STACK_APPLIED" == true ]] && ! converge_stack_services; then
    log "the services of the stack files did not become healthy"
    return 1
  fi
  compose_deploy "$1" && wait_for_readiness true
}

deploy_with_rollback() {
  local candidate="$1" tag="${2:-}" container old_id rollback_ref stack_restored=true
  container="$(service_container_id "$APP_SERVICE")"
  [[ -n "$container" ]] || { die "the web server is not running; nothing to roll back to"; return 1; }
  old_id="$(docker inspect --format '{{.Image}}' "$container")"
  rollback_ref="${IMAGE_REPOSITORY}:rollback"
  docker image tag "$old_id" "$rollback_ref"

  set_phase "deploying" "$candidate"
  prepare_stack_sync "$candidate" "$tag"
  log "deploying $candidate"
  if deploy_release "$candidate"; then
    if persist_env_pin AIDESK_IMAGE "$candidate"; then
      log "deployment healthy: $candidate"
      [[ "$STACK_APPLIED" == true ]] && record_stack_apply applied "$tag" "backup in $STACK_BACKUP"
      set_phase "done" "$candidate"
      return 0
    fi
    log "deployment healthy but image pin persistence failed; rolling back"
  fi

  log "deployment failed; rolling back to $old_id"
  set_phase "rolling-back" "$rollback_ref"
  # The files come back first, so that the previous image starts with the definition it came with.
  if ! rollback_stack_sync; then
    stack_restored=false
  fi
  if ! compose_deploy "$rollback_ref" || ! wait_for_readiness false || [[ "$stack_restored" != true ]]; then
    [[ "$STACK_APPLIED" == true ]] &&
      record_stack_apply failed "$tag" "the rollback did not complete; backup in $STACK_BACKUP"
    set_phase "failed" "automatic rollback failed; operator intervention required" "rolling-back"
    die "automatic rollback failed; operator intervention required"
    return 1
  fi
  [[ "$STACK_APPLIED" == true ]] && record_stack_apply rolled-back "$tag" "the release did not become ready"
  set_phase "failed" "rolled back because the new release did not become ready"
  die "deployment rolled back because the new release did not become ready"
}

# ── Stack files ───────────────────────────────────────────────────────
#
# A release brings the files of the installation that belong to it (config/stack.manifest) in its signed image, so they
# are checked with it. The report compares those of the running release with the stack directory. With STACK_SYNC=apply
# an update writes those of the new release before it replaces anything, brings up the services whose definition
# changed, restarts those whose mounted files changed, and puts everything back if a step fails.

# Whether the stack directory is mounted. Before the stack files came only the compose file was, and /stack was a
# directory of the container with that one file in it.
stack_mounted() {
  [[ -d "$STACK_DIR/config" && -w "$STACK_DIR" ]]
}

# Removes the working directory of a bundle.
drop_bundle() { # bundle
  local work
  work="$(dirname "${1:?}")"
  rm -rf "${work:?}"
}

# Copies the stack files out of an image or a running container into a new directory and prints its path.
extract_bundle() { # image or container, "image" or "container"
  local source="$1" kind="$2" work container bundle
  work="$(mktemp -d)"
  bundle="$work/$(basename "$STACK_BUNDLE_PATH")"
  if [[ "$kind" == image ]]; then
    container="$(docker create --entrypoint /bin/true "$source" 2>/dev/null)" || { rm -rf "${work:?}"; return 1; }
  else
    container="$source"
  fi
  if ! docker cp "${container}:${STACK_BUNDLE_PATH}" - 2>/dev/null | tar -x -C "$work" 2>/dev/null ||
      [[ ! -f "$bundle/stack.manifest" ]]; then
    [[ "$kind" == image ]] && docker rm "$container" >/dev/null 2>&1
    rm -rf "${work:?}"
    return 1
  fi
  [[ "$kind" == image ]] && docker rm "$container" >/dev/null 2>&1
  printf '%s\n' "$bundle"
}

# The entries of the manifest of a bundle: "<kind> <path>" per line. A path that leaves the stack directory is refused.
manifest_entries() { # bundle
  local kind path
  while read -r kind path; do
    [[ -z "$kind" || "$kind" == \#* ]] && continue
    [[ "$kind" == file || "$kind" == directory ]] || return 1
    [[ -n "$path" && "$path" != /* && "/$path/" != */../* ]] || return 1
    printf '%s %s\n' "$kind" "$path"
  done <"$1/stack.manifest"
}

# The files of a bundle, relative to it, without the manifest.
bundle_paths() { # bundle
  (cd "$1" && find . -type f ! -path ./stack.manifest | sed 's|^\./||' | LC_ALL=C sort)
}

# One line per difference between a bundle and the stack directory: "changed <path>", "missing <path>" (in the release,
# not in the installation) or "extra <path>" (in a directory that the release owns, but not in the release).
stack_differences() { # bundle
  local bundle="$1" path kind directory entries
  entries="$(manifest_entries "$bundle")" || return 1
  while IFS= read -r path; do
    if [[ ! -f "$STACK_DIR/$path" ]]; then
      printf 'missing %s\n' "$path"
    elif ! cmp -s "$bundle/$path" "$STACK_DIR/$path"; then
      printf 'changed %s\n' "$path"
    fi
  done < <(bundle_paths "$bundle")
  while read -r kind directory; do
    [[ "$kind" == directory && -d "$STACK_DIR/$directory" ]] || continue
    while IFS= read -r path; do
      [[ -f "$bundle/$path" ]] || printf 'extra %s\n' "$path"
    done < <(cd "$STACK_DIR" && find "$directory" -type f | LC_ALL=C sort)
  done <<<"$entries"
}

# The report as the control API hands it on. At most 100 files are listed.
write_stack_report() { # state, reason, release, differences
  local temporary="${STACK_REPORT_FILE}.tmp"
  mkdir -p "$(dirname "$STACK_REPORT_FILE")" 2>/dev/null || true
  if jq -n --arg state "$1" --arg reason "$2" --arg release "$3" --arg differences "$4" \
      --arg mode "$STACK_SYNC" --arg at "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" '
      {state: $state, reason: (if $reason == "" then null else $reason end),
       release: (if $release == "" then null else $release end), mode: $mode, checkedAt: $at,
       files: ($differences | split("\n") | map(select(length > 0) | split(" ") as $p
         | {change: $p[0], path: ($p[1:] | join(" "))}) | .[:100])}' >"$temporary" 2>/dev/null; then
    mv -f "$temporary" "$STACK_REPORT_FILE" 2>/dev/null || rm -f "${temporary:?}"
  else
    rm -f "${temporary:?}" 2>/dev/null || true
  fi
  cat "$STACK_REPORT_FILE" 2>/dev/null || true
}

# Compares the stack files of the release that runs with the stack directory.
stack_report() {
  local container bundle release differences
  if [[ "$STACK_SYNC" == off ]]; then
    write_stack_report unavailable off "" ""
    return 0
  fi
  if ! stack_mounted; then
    write_stack_report unavailable stack-not-mounted "" ""
    return 0
  fi
  container="$(service_container_id "$APP_SERVICE")"
  if [[ -z "$container" ]]; then
    write_stack_report unavailable app-not-running "" ""
    return 0
  fi
  release="$(current_version 2>/dev/null || true)"
  if ! bundle="$(extract_bundle "$container" container)"; then
    write_stack_report unavailable no-bundle "$release" ""
    return 0
  fi
  if ! differences="$(stack_differences "$bundle")"; then
    drop_bundle "$bundle"
    write_stack_report unavailable invalid-manifest "$release" ""
    return 0
  fi
  drop_bundle "$bundle"
  write_stack_report "$([[ -z "$differences" ]] && echo in-sync || echo drift)" "" "$release" "$differences"
}

# The outcome of the last application, for the settings page. Advisory, like the journal.
record_stack_apply() { # outcome (applied, skipped, rolled-back, failed), release, detail
  local temporary="${STACK_APPLY_FILE}.tmp"
  mkdir -p "$(dirname "$STACK_APPLY_FILE")" 2>/dev/null || true
  if jq -n --arg outcome "$1" --arg release "${2#v}" --arg detail "$3" --arg at "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" \
      '{outcome: $outcome, release: $release, detail: (if $detail == "" then null else $detail end), at: $at}' \
      >"$temporary" 2>/dev/null; then
    mv -f "$temporary" "$STACK_APPLY_FILE" 2>/dev/null || rm -f "${temporary:?}"
  else
    rm -f "${temporary:?}" 2>/dev/null || true
  fi
  log "stack files: $1${3:+ ($3)}"
}

# The model of the installation as Compose sees it, with relative paths, for the comparison of two versions of it. On
# a failure the first line of what Compose said is printed instead; its warnings never mix into the model.
compose_model() {
  local errors
  errors="$(mktemp)"
  if compose_stack config --format json --no-path-resolution 2>"$errors"; then
    rm -f "${errors:?}"
    return 0
  fi
  head -n1 "$errors"
  rm -f "${errors:?}"
  return 1
}

# Writes the files of a bundle into the stack directory. A file that exists is overwritten in place: a container that
# mounts it as a single file keeps seeing the same file.
install_stack_files() { # bundle, differences
  local bundle="$1" change path
  while read -r change path; do
    [[ -n "$change" ]] || continue
    case "$change" in
      changed) cat "$bundle/$path" >"$STACK_DIR/$path" ;;
      missing)
        mkdir -p "$STACK_DIR/$(dirname "$path")"
        chmod 0755 "$STACK_DIR/$(dirname "$path")" 2>/dev/null || true
        cp "$bundle/$path" "$STACK_DIR/$path"
        chmod 0644 "$STACK_DIR/$path"
        ;;
      extra) rm -f "${STACK_DIR:?}/${path:?}" ;;
    esac
  done <<<"$2"
}

# Keeps what an application changes: a copy of each file it overwrites or removes, and the list of files it adds.
backup_stack_files() { # release, differences
  local change path
  STACK_BACKUP="${STACK_BACKUP_DIR}/pre-${1#v}-$(date -u +'%Y%m%dT%H%M%SZ')"
  mkdir -p "$STACK_BACKUP/files" || return 1
  : >"$STACK_BACKUP/added"
  while read -r change path; do
    [[ -n "$change" ]] || continue
    if [[ "$change" == missing ]]; then
      printf '%s\n' "$path" >>"$STACK_BACKUP/added"
    else
      mkdir -p "$STACK_BACKUP/files/$(dirname "$path")" || return 1
      cp -p "$STACK_DIR/$path" "$STACK_BACKUP/files/$path" || return 1
    fi
  done <<<"$2"
  find "${STACK_BACKUP_DIR:?}" -mindepth 1 -maxdepth 1 -type d -name 'pre-*' \
    -mtime "+${BACKUP_RETENTION_DAYS}" -exec rm -rf {} + 2>/dev/null || true
}

restore_stack_files() {
  local path
  [[ -n "$STACK_BACKUP" && -d "$STACK_BACKUP" ]] || return 1
  while IFS= read -r path; do
    [[ -n "$path" ]] && rm -f "${STACK_DIR:?}/${path:?}"
  done <"$STACK_BACKUP/added"
  while IFS= read -r path; do
    mkdir -p "$STACK_DIR/$(dirname "$path")"
    cat "$STACK_BACKUP/files/$path" >"$STACK_DIR/$path"
  done < <(cd "$STACK_BACKUP/files" && find . -type f | sed 's|^\./||')
  log "stack files restored from $STACK_BACKUP"
}

# Fills STACK_TARGETS, STACK_RESTARTS and STACK_NEW_SERVICES from the models before and after, and refuses a change of a
# protected service (the reason is left in STACK_REFUSAL). Services of the product image and of the updater are left to the deployment and the swap, one-shot
# services (restart "no") to the services that need them.
plan_stack_services() { # model before, model after, differences
  local before="$1" after="$2" service changed_paths protected
  STACK_TARGETS=()
  STACK_RESTARTS=()
  STACK_NEW_SERVICES=()
  for protected in $STACK_PROTECTED_SERVICES; do
    if [[ "$(jq -cS --arg s "$protected" '.services[$s] // null' <<<"$before")" != \
          "$(jq -cS --arg s "$protected" '.services[$s] // null' <<<"$after")" ]]; then
      STACK_REFUSAL="the release changes the protected service $protected"
      return 1
    fi
  done
  changed_paths="$(awk '{ $1 = ""; sub(/^ /, ""); print }' <<<"$3")"
  while IFS= read -r service; do
    [[ -n "$service" ]] || continue
    [[ " $STACK_IMAGE_SERVICES $STACK_PROTECTED_SERVICES " == *" $service "* ]] && continue
    [[ "$(jq -r --arg s "$service" '.services[$s].restart // ""' <<<"$after")" == "no" ]] && continue
    if [[ "$(jq -r --arg s "$service" '.services | has($s)' <<<"$before")" != true ]]; then
      STACK_NEW_SERVICES+=("$service")
      STACK_TARGETS+=("$service")
    elif [[ "$(jq -cS --arg s "$service" '.services[$s]' <<<"$before")" != \
            "$(jq -cS --arg s "$service" '.services[$s]' <<<"$after")" ]]; then
      STACK_TARGETS+=("$service")
    elif jq -e --arg s "$service" --arg paths "$changed_paths" '
        ($paths | split("\n") | map(select(length > 0))) as $changed
        | [.services[$s].volumes[]? | select(.type == "bind") | .source | ltrimstr("./")] as $sources
        | any($changed[]; . as $p | any($sources[]; . as $s | $p == $s or ($p | startswith($s + "/"))))' \
        <<<"$after" >/dev/null; then
      STACK_RESTARTS+=("$service")
    fi
  done < <(jq -r '.services | keys[]' <<<"$after")
}

# Writes the stack files of the release before the deployment, when STACK_SYNC=apply. Never fails the update: what cannot
# be applied is reported, and the release is installed as before, without its stack files.
prepare_stack_sync() { # candidate image, release tag
  local candidate="$1" tag="$2" bundle differences before after reason
  STACK_APPLIED=false
  STACK_BACKUP=""
  [[ "$STACK_SYNC" == apply ]] || return 0
  if ! stack_mounted; then
    record_stack_apply skipped "$tag" "the stack directory is not mounted into the updater"
    return 0
  fi
  if ! bundle="$(extract_bundle "$candidate" image)"; then
    record_stack_apply skipped "$tag" "the release has no stack files"
    return 0
  fi
  if ! differences="$(stack_differences "$bundle")"; then
    drop_bundle "$bundle"
    record_stack_apply skipped "$tag" "the manifest of the release is invalid"
    return 0
  fi
  if [[ -z "$differences" ]]; then
    drop_bundle "$bundle"
    record_stack_apply applied "$tag" "already in step"
    return 0
  fi
  if ! before="$(compose_model)"; then
    drop_bundle "$bundle"
    record_stack_apply skipped "$tag" "the current Compose files do not load: $before"
    return 0
  fi
  if ! backup_stack_files "$tag" "$differences"; then
    drop_bundle "$bundle"
    record_stack_apply skipped "$tag" "the stack files could not be backed up"
    return 0
  fi
  install_stack_files "$bundle" "$differences"
  drop_bundle "$bundle"
  if ! after="$(compose_model)"; then
    reason="the Compose files of the release do not load with this installation: $after"
    restore_stack_files
    record_stack_apply skipped "$tag" "$reason"
    return 0
  fi
  if ! plan_stack_services "$before" "$after" "$differences"; then
    restore_stack_files
    record_stack_apply skipped "$tag" "$STACK_REFUSAL"
    return 0
  fi
  STACK_APPLIED=true
  log "stack files of $tag written (backup $STACK_BACKUP); services: ${STACK_TARGETS[*]:-none}; restarts: ${STACK_RESTARTS[*]:-none}"
}

wait_for_service_health() {
  local container="$1" deadline=$((SECONDS + READINESS_TIMEOUT_SECONDS)) state health
  while ((SECONDS < deadline)); do
    state="$(docker inspect --format '{{.State.Status}}' "$container" 2>/dev/null || true)"
    health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container" 2>/dev/null || true)"
    [[ "$state" == running && ( "$health" == healthy || "$health" == none ) ]] && return 0
    [[ "$state" == exited || "$state" == dead ]] && return 1
    sleep 2
  done
  return 1
}

# Brings up the services whose definition changed and restarts those whose mounted files changed, and waits until they
# are healthy. `--no-deps`: a protected service or the product is never touched from here.
converge_stack_services() {
  local service container
  if ((${#STACK_TARGETS[@]} > 0)); then
    compose_stack up --detach --no-deps --no-build --pull missing --wait \
      --wait-timeout "$READINESS_TIMEOUT_SECONDS" "${STACK_TARGETS[@]}" || return 1
  fi
  for service in "${STACK_RESTARTS[@]}"; do
    container="$(service_container_id "$service")"
    [[ -n "$container" ]] || continue
    docker restart "$container" >/dev/null || return 1
    wait_for_service_health "$container" || return 1
  done
}

# The rollback of an application: the files come back, services that the release added are removed, and the others are
# brought up and restarted with the files as they were.
rollback_stack_sync() {
  local service container
  local -a previous=()
  [[ "$STACK_APPLIED" == true ]] || return 0
  restore_stack_files || return 1
  for service in "${STACK_NEW_SERVICES[@]}"; do
    while IFS= read -r container; do
      [[ -n "$container" ]] && docker rm --force "$container" >/dev/null 2>&1
    done < <(docker ps --all --quiet \
      --filter "label=com.docker.compose.project=${COMPOSE_PROJECT}" \
      --filter "label=com.docker.compose.service=${service}")
  done
  for service in "${STACK_TARGETS[@]}"; do
    [[ " ${STACK_NEW_SERVICES[*]} " == *" $service "* ]] || previous+=("$service")
  done
  STACK_TARGETS=("${previous[@]}")
  converge_stack_services
}

# ── Updater self-update ───────────────────────────────────────────────
#
# The updater must not recreate its own container: `compose up` would end the process that
# issues it and leave the swap half done. The running, known-good updater verifies the
# candidate and hands the swap to a detached one-shot container, which survives its parent
# being replaced. The helper runs from the CURRENT image on purpose: a broken new image could
# not roll anything back.

# Advisory like record_swap_result: a failed journal write must not abort an update.
# `phase` is the step now running.
set_phase() {
  local phase="$1" detail="${2:-}" explicit_failed_phase="${3:-}" temporary="${PROGRESS_FILE}.tmp"
  if [[ "$phase" == "verifying" ]]; then
    FAILED_PHASE=""
    ROLLBACK_ATTEMPTED=false
  elif [[ "$phase" == "rolling-back" ]]; then
    [[ -n "$FAILED_PHASE" ]] || FAILED_PHASE="$CURRENT_PHASE"
    ROLLBACK_ATTEMPTED=true
  elif [[ "$phase" == "failed" ]]; then
    if [[ -n "$explicit_failed_phase" ]]; then
      FAILED_PHASE="$explicit_failed_phase"
    elif [[ -z "$FAILED_PHASE" ]]; then
      FAILED_PHASE="$CURRENT_PHASE"
    fi
  fi
  CURRENT_PHASE="$phase"
  log "phase: $phase${detail:+ ($detail)}"
  mkdir -p "$(dirname "$PROGRESS_FILE")" 2>/dev/null || true
  if jq -n --arg phase "$phase" --arg detail "$detail" \
           --arg at "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" \
           --arg started "${PHASE_STARTED_AT:-}" \
           --arg failedPhase "$FAILED_PHASE" \
           --argjson rollbackAttempted "$ROLLBACK_ATTEMPTED" \
           '{phase: $phase, detail: (if $detail == "" then null else $detail end),
             at: $at, startedAt: (if $started == "" then $at else $started end),
             failedPhase: (if $failedPhase == "" then null else $failedPhase end),
             rollbackAttempted: $rollbackAttempted}' \
       >"$temporary" 2>/dev/null; then
    mv -f "$temporary" "$PROGRESS_FILE" 2>/dev/null || rm -f "$temporary" 2>/dev/null || true
  else
    rm -f "$temporary" 2>/dev/null || true
  fi
}

# Recording the outcome must not abort a swap, so every step is advisory.
record_swap_result() {
  local outcome="$1" detail="$2" temporary="${SWAP_RESULT_FILE}.tmp"
  mkdir -p "$(dirname "$SWAP_RESULT_FILE")" 2>/dev/null || true
  if jq -n --arg outcome "$outcome" --arg detail "$detail" \
           --arg at "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" \
           '{outcome: $outcome, detail: $detail, at: $at}' \
       >"$temporary" 2>/dev/null; then
    mv -f "$temporary" "$SWAP_RESULT_FILE" 2>/dev/null || rm -f "$temporary" 2>/dev/null || true
  else
    rm -f "$temporary" 2>/dev/null || true
  fi
}

# The result of a swap describes one attempt only.
clear_swap_result() {
  rm -f "$SWAP_RESULT_FILE" 2>/dev/null || true
}

wait_for_container_health() {
  local container="$1" deadline=$((SECONDS + UPDATER_SWAP_TIMEOUT_SECONDS)) state health
  while (( SECONDS < deadline )); do
    state="$(docker inspect --format '{{.State.Status}}' "$container" 2>/dev/null || true)"
    health="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$container" 2>/dev/null || true)"
    if [[ "$state" == "running" && ( "$health" == "healthy" || "$health" == "none" ) ]]; then
      return 0
    fi
    [[ "$state" == "exited" || "$state" == "dead" ]] && return 1
    sleep 3
  done
  return 1
}

# The profile is named here: the updater is in the project only when `updater` is active, and
# this process does not know the profiles of the installation.
compose_up_updater() {
  local image="$1"
  UPDATER_IMAGE="$image" compose_stack --profile updater \
    up --detach --no-deps --pull never --force-recreate "$UPDATER_SERVICE"
}

# Runs INSIDE the one-shot helper. Owns the rollback: if the new updater does not come up
# healthy, nothing else is left that could undo the swap.
swap_updater() {
  local candidate="$1" previous_image previous_id new_id
  previous_id="$(service_container_id "$UPDATER_SERVICE")"
  previous_image="$(docker inspect --format '{{.Config.Image}}' "$previous_id" 2>/dev/null || true)"
  [[ -n "$previous_image" ]] || {
    record_swap_result failed "could not determine the running updater image"
    die "could not determine the running updater image"
    return 1
  }

  log "swapping updater: $previous_image -> $candidate"
  if compose_up_updater "$candidate"; then
    new_id="$(service_container_id "$UPDATER_SERVICE")"
    if [[ -n "$new_id" ]] && wait_for_container_health "$new_id"; then
      if persist_env_pin UPDATER_IMAGE "$candidate"; then
        log "updater swap healthy: $candidate"
        record_swap_result succeeded "$candidate"
        return 0
      fi
      log "updater came up healthy but the pin could not be persisted; rolling back"
    else
      log "replacement updater did not become healthy; rolling back"
    fi
  else
    log "could not start the replacement updater; rolling back"
  fi

  if compose_up_updater "$previous_image" && wait_for_container_health "$(service_container_id "$UPDATER_SERVICE")"; then
    record_swap_result "rolled-back" "restored $previous_image"
    die "updater swap rolled back to $previous_image"
    return 1
  fi
  record_swap_result failed "rollback to $previous_image failed; operator intervention required"
  die "updater rollback failed; operator intervention required"
  return 1
}

# Runs in the ORIGINAL updater, after a healthy update of the product.
schedule_updater_swap() {
  local tag="$1" candidate self_id self_image
  [[ "$AUTO_UPDATE_UPDATER" == "true" ]] || return 0

  candidate="$(image_ref "$UPDATER_IMAGE_REPOSITORY" "$tag")"
  if [[ "${UPDATER_VERSION#v}" == "${tag#v}" ]]; then
    return 0
  fi
  if [[ "${UPDATER_VERSION:-}" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]] &&
      ! version_is_newer "$UPDATER_VERSION" "$tag"; then
    return 0
  fi

  # A previous result belongs to the previous attempt; left in place it would fail a new,
  # still running update before the helper has published its own result.
  clear_swap_result

  # Verified here, in the known-good container, so a helper is never started for an image
  # that failed its signature check.
  if ! verify_image "$candidate" "$UPDATER_IMAGE_REPOSITORY"; then
    log "updater image signature verification failed; keeping ${UPDATER_VERSION:-current}"
    record_swap_result failed "signature verification failed for $candidate"
    return 1
  fi

  self_id="$(service_container_id "$UPDATER_SERVICE")"
  self_image="$(docker inspect --format '{{.Config.Image}}' "$self_id" 2>/dev/null || true)"
  if [[ -z "$self_id" || -z "$self_image" ]]; then
    log "could not resolve this updater container; skipping self-update"
    record_swap_result failed "could not resolve the running updater container"
    return 1
  fi

  log "handing the updater swap to a detached helper (${UPDATER_VERSION:-unknown} -> $tag)"
  # --volumes-from takes over the socket and the stack mounts. A -v here would be wrong: paths
  # inside this container are not paths on the host.
  if ! docker run --detach --rm \
    --volumes-from "$self_id" \
    --network none \
    --label aidesk.role=updater-swap \
    --env "COMPOSE_PROJECT=$COMPOSE_PROJECT" \
    --env "COMPOSE_FILE=$COMPOSE_FILE" \
    --env "STACK_ENV_FILE=$STACK_ENV_FILE" \
    --env "HOST_STACK_DIR=$HOST_STACK_DIR" \
    --env "STACK_DIR=$STACK_DIR" \
    --env "COMPOSE_OVERRIDE_FILE=$COMPOSE_OVERRIDE_FILE" \
    --env "UPDATER_SERVICE=$UPDATER_SERVICE" \
    --env "UPDATER_SWAP_TIMEOUT_SECONDS=$UPDATER_SWAP_TIMEOUT_SECONDS" \
    --env "SWAP_RESULT_FILE=$SWAP_RESULT_FILE" \
    --entrypoint /usr/local/bin/aidesk-update \
    "$self_image" --swap-updater "$candidate" >/dev/null; then
    record_swap_result failed "could not start the detached updater swap helper"
    return 1
  fi
}

update_once() {
  local tag candidate current
  # Before anything is asked of the network or the daemon: an installation that this updater
  # must not touch is refused with the reason, and the journal says so.
  PHASE_STARTED_AT="${PHASE_STARTED_AT:-$(date -u +'%Y-%m-%dT%H:%M:%SZ')}"
  if ! check_platform; then
    die "$REFUSAL" || true
    set_phase "failed" "$REFUSAL"
    return 1
  fi
  if [[ -n "$TARGET_VERSION" ]]; then
    if [[ ! "$TARGET_VERSION" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      die "target version is invalid"
      return 1
    fi
    tag="$TARGET_VERSION"
  else
    if ! tag="$(latest_release_tag)"; then
      die "could not determine the latest release"
      return 1
    fi
  fi
  candidate="$(image_ref "$IMAGE_REPOSITORY" "$tag")"
  current="$(current_version 2>/dev/null || true)"

  if [[ "${current#v}" == "${tag#v}" ]]; then
    log "already current: $tag"
    return 0
  fi
  if [[ "$current" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]] && ! version_is_newer "$current" "$tag"; then
    log "refusing downgrade from $current to $tag"
    return 0
  fi

  log "new release detected: ${current:-unknown} -> $tag"
  # The page polls before the deployment is done; a result of an older swap must not fail this run.
  clear_swap_result
  PHASE_STARTED_AT="$(date -u +'%Y-%m-%dT%H:%M:%SZ')"
  export PHASE_STARTED_AT
  set_phase "verifying" "$tag"
  if ! verify_image "$candidate"; then
    set_phase "failed" "release image is unavailable or did not pass signature verification"
    return 1
  fi
  if ! backup_database "$tag"; then
    set_phase "failed" "database backup failed" "backing-up"
    return 1
  fi
  if ! deploy_with_rollback "$candidate" "$tag"; then
    stack_report >/dev/null
    return 1
  fi
  stack_report >/dev/null
  # Only after the product is healthy: the stack is never left half updated with a swapped
  # updater on top.
  schedule_updater_swap "$tag" || log "updater self-update skipped"
}

main() {
  if [[ "${1:-}" == "--swap-updater" ]]; then
    require_command docker
    require_command jq
    [[ -n "$HOST_STACK_DIR" && "$HOST_STACK_DIR" == /* ]] ||
      { die "--swap-updater needs an absolute HOST_STACK_DIR"; return 1; }
    [[ -n "${2:-}" ]] || { die "--swap-updater needs an image reference"; return 1; }
    swap_updater "$2"
    return
  fi
  if [[ "${1:-}" == "--stack-report" ]]; then
    require_command docker
    require_command jq
    stack_report
    return
  fi
  validate_config
  if [[ "${UPDATE_ONCE:-false}" == "true" ]]; then
    update_once
    return
  fi
  # Watching for releases on an installation that must not be updated here would only fail every
  # cycle: stop with the reason instead.
  check_platform || { die "$REFUSAL"; return 1; }

  log "watching releases every ${POLL_INTERVAL_SECONDS}s"
  while true; do
    update_once || log "cycle failed; keeping the current deployment"
    sleep "$POLL_INTERVAL_SECONDS" &
    wait $!
  done
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
