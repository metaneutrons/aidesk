# Updating a Compose installation

This is for an installation that runs from `compose.production.yaml`. An installation on a platform that deploys the product
itself (Coolify, for example) is updated where it is deployed; the updater described here is not for it.

## Releases and images

A release is made by merging the release pull request that release-please keeps up to date. The tag `vX.Y.Z` then starts
`release-image.yml`, which

1. builds two images for `linux/amd64` and `linux/arm64`, each on a runner of its own architecture, with a software bill of
   materials and a provenance statement: the product, `ghcr.io/metaneutrons/aidesk`, and the updater,
   `ghcr.io/metaneutrons/aidesk-updater` (the sources are `Dockerfile`, target `production`, and `deploy/updater`);
2. tags both `X.Y.Z`, `X.Y` and `latest`, and gives both the label `org.opencontainers.image.version` with the version without
   the `v`;
3. signs both without a key, with Sigstore (the identity is this workflow, run for a release tag of this repository);
4. checks from outside that the signature holds for exactly that identity, that a signature of another identity is refused, and
   that every architecture carries the version label;
5. publishes the GitHub release last. A release that is not published has no images to rely on, and the updater only looks at
   published releases.

To check an image by hand:

```bash
cosign verify \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-identity-regexp '^https://github\.com/metaneutrons/postaingang/\.github/workflows/release-image\.yml@refs/tags/v[0-9]+\.[0-9]+\.[0-9]+$' \
  ghcr.io/metaneutrons/aidesk:X.Y.Z
```

## Starting from a release

Without the updater, pull the image first and name it in the environment file; the Compose file never pulls the image of the
product itself (`pull_policy: never`):

```bash
docker pull ghcr.io/metaneutrons/aidesk:X.Y.Z
echo 'AIDESK_IMAGE=ghcr.io/metaneutrons/aidesk:X.Y.Z' >> .env.production
docker compose --env-file .env.production -f compose.production.yaml up -d --no-build
```

Without `AIDESK_IMAGE` the Compose file builds the image from the sources next to it, as before.

## The updater

The updater is the service of the profile `updater`. It needs the Docker socket, which is as good as root on the machine, so
turn it on only where that is acceptable. It has the directory of the installation mounted (to read the Compose files and to
compare or write the stack files, see below) and writes the two image pins into the environment file.

```bash
# .env.production
COMPOSE_PROFILES=bundled,proxy,updater
UPDATER_TOKEN=<openssl rand -hex 32>
```

| Variable                         | Default               | Meaning                                                                                  |
| -------------------------------- | --------------------- | ---------------------------------------------------------------------------------------- |
| `UPDATER_TOKEN`                  | none                  | 32 characters or more. The updater does not start without it, nor with the example text. |
| `UPDATER_URL`                    | `http://updater:8080` | Where the product asks the updater.                                                      |
| `UPDATER_POLL_INTERVAL_SECONDS`  | `3600`                | How often it looks for a release (300 or more).                                          |
| `UPDATER_AUTO_APPLY`             | `false`               | Install a waiting release at the maintenance time without being asked.                   |
| `UPDATER_MAINTENANCE_TIME`, `TZ` | `02:00`, `UTC`        | The maintenance window; the owner changes it on the settings page.                       |
| `UPDATER_BACKUP_ENABLED`         | `true`                | `false` when the database is not the bundled one and you back it up yourself.            |
| `UPDATER_BACKUP_RETENTION_DAYS`  | `14`                  | How long the dumps of earlier updates are kept.                                          |
| `UPDATER_SELF_UPDATE`            | `true`                | `false` keeps the updater as it is when the product is updated.                          |
| `GITHUB_TOKEN`                   | none                  | Only to raise the limit of the GitHub API for the check of the release.                  |
| `AIDESK_ENV_FILE`                | `.env.production`     | The environment file that the updater writes the pins into.                              |
| `UPDATER_STACK_SYNC`             | `report`              | The stack files: `report` compares them, `apply` writes them during an update, `off`.    |
| `UPDATER_COMPOSE_OVERRIDE`       | none                  | A Compose file of the installation, read after `compose.production.yaml` (see below).    |

The owner uses it on the settings page, "Updates": the version that runs, the latest release, the steps of an update, and the
maintenance window (manual or automatic). Nothing is installed without the owner unless the automatic mode is on.

## What an update does

1. It reads the latest published release and refuses a downgrade or a release that is already running.
2. It pulls the image and checks the signature against the identity above. An image that does not pass is not used.
3. It dumps the bundled database (`pg_dump --format custom`) into the volume `updater-backups` and keeps the dumps of the last
   14 days. Without a bundled database and without `UPDATER_BACKUP_ENABLED=false` it stops here.
4. With `UPDATER_STACK_SYNC=apply` it writes the stack files of the new release and brings up the services whose definition
   changed (see "Stack files").
5. It runs the migrations in a container of their own, and only when they end well replaces the web server and the worker with
   the new image, and the SMTP receiver (`smtp-receiver`, profile `smtp-inbound`) when it is running; a receiver that is off is
   not started. The database and the storage are not touched.
6. It waits until `/api/health/ready` answers. Only then it writes `AIDESK_IMAGE` into the environment file, so that a later
   `docker compose up` keeps the version that was installed.
7. It replaces itself with the image of the same release (see below).

The product does not answer for a short time during step 5. The settings page keeps asking, says so, and loads itself again when
the update is done.

## When an update fails

The updater puts the previous image back when the new one does not become ready, and when the migrations fail. It tells the
settings page which step failed and that the rollback ran. The images come back; the database is not restored by the updater.
What that means, as shown by `deploy/updater/test-rollback.sh` with real containers:

| Case                                 | What happens                                                                                                                                                                                      |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The web server of the new image dies | The previous image is put back and is ready again; the new one is not pinned.                                                                                                                     |
| A migration fails                    | Nothing of the run of the migrations stays in the database (a table made before the failing statement is not there, the list of applied migrations is unchanged). The previous image is put back. |
| The backup fails or is empty         | The update stops before anything is replaced.                                                                                                                                                     |
| The signature does not hold          | The image is not used and nothing is replaced.                                                                                                                                                    |

A migration that succeeded and a release that then does not start leaves the database in the new state. The previous image then
runs on a schema that is newer than it, which works only as long as the migration did not remove what the old version needs. If
it does not run, restore the dump of that update:

```bash
compose="docker compose --env-file .env.production -f compose.production.yaml"
$compose --profile updater cp updater:/backups/<the dump of the update> ./restore.dump
$compose stop app worker
$compose exec -T postgres pg_restore -U aidesk -d aidesk --clean --if-exists --no-owner < restore.dump
ISOLATED=true $compose up -d app worker
# Nothing leaves the installation. Look at the queued replies, notifications and webhooks of the restored state, then:
ISOLATED=false $compose up -d app worker
```

The `pg_restore` and the start of the two services were tried against a dump that an update made. The copy out of the volume of
the updater (`cp`) was not.

## Stack files

A release consists of more than its images: `compose.production.yaml` and the configuration it mounts
(`config/rspamd/local.d`, `config/caddy/Caddyfile.production`) belong to it as well. `config/stack.manifest` lists them, and the
image of the product carries them under `/app/deploy/stack`, so they are covered by its signature.

The updater compares them with the directory of the installation, against the release that runs, at every check. The settings
page shows the result under "Files of the installation": in step, or each file that differs (changed, missing, or a file in a
directory that the release owns as a whole, `config/rspamd/local.d`, that the release does not have).

With `UPDATER_STACK_SYNC=apply` an update also writes the stack files of the new release, after the backup of the database:

1. It copies each file that it overwrites or removes to `updater-backups` (`stack/pre-<version>-<time>`, kept like the dumps).
2. It writes the files. A file that exists is overwritten in place, so a container that mounts it as a single file keeps it.
3. It loads the Compose files before and after. If the new ones do not load (a new required variable, for example), or if they
   would change a protected service (`postgres` and `storage`, whose data is at stake), it puts the old files back and installs
   the release without them; the page says why.
4. It brings up the services whose definition changed or that are new (`--no-deps`, so the database, the storage and the
   product are never touched from here), restarts those whose mounted files changed, and waits until they are healthy. Then it
   replaces the product as before.
5. If a service does not become healthy, or the product does not, it puts the files back, removes the services that the release
   added, brings the others up as they were, and puts the previous image back.

The services of the product image and the updater are left to the deployment and to the swap of the updater, which use the new
files. `test-rollback.sh` shows the three cases with real containers (a new service and a changed configuration; a change of the
database service; a new service that never becomes healthy).

### Changes of an installation

An installation that changes `compose.production.yaml` itself (other volumes, a router in front, `restart: always`) always
differs from the release, and `apply` would write over the change. Put such changes into a file of the installation instead,
for example `compose.override.yaml`, and name it with `UPDATER_COMPOSE_OVERRIDE=compose.override.yaml`. The updater then
reads both files, as `docker compose -f compose.production.yaml -f compose.override.yaml` would. Compose merges a service of
the second file into the first; `!reset` takes out what the first sets, for example `ports: !reset []`.

A platform that wants one file (a NAS that keeps one `docker-compose.yaml` per project) gets the same model from a file that
includes both:

```yaml
include:
    - path: [compose.production.yaml, compose.override.yaml]
```

This needs a Docker Compose that knows `!reset` and an `include` of several files; 5.1 and 5.8 were tried.

### Installations from before the stack files

Until 0.27 the updater had only `compose.production.yaml` mounted, read-only. An updater that runs from such a file shows
"does not see the directory of the installation" and changes nothing. Take `compose.production.yaml` of the release once by
hand and bring the updater up again (`docker compose ... --profile updater up -d updater`); from then on the stack files are
compared, and with `apply` written. Do this only once the updater itself runs 0.28 or later: an older updater looks for the mount of the
file and does not find the directory in the new one.

## The updater updates itself

After a healthy update of the product the updater verifies the image of the same release (`aidesk-updater`, the same signing
identity) and hands the replacement to a detached container that runs from the current image, because a broken new image could
not roll anything back. It starts the new updater, waits until it is healthy, writes `UPDATER_IMAGE` into the environment file,
and puts the old one back if that fails. The result is shown on the settings page. Set `UPDATER_SELF_UPDATE=false` to keep it as it
is.

## Limits

- A release that needs a new required variable is installed without its stack files (the new Compose file does not load), and a
  release that changes the database or the storage service as well. Such a release says so in its notes; you change the
  environment or the files yourself.
- Without `UPDATER_STACK_SYNC=apply` the stack files stay as they are; the settings page shows what differs.
- An image that was built on the machine has no version label and counts as older than any release; the first update replaces it.
- The updater has not yet updated an installation from a signed release. Release 0.2.0 (4 November 2026) showed that the images
  are signed with the identity above, that `cosign verify` accepts them from outside, that both architectures of both images
  carry the label `org.opencontainers.image.version` without the `v`, and that the packages can be pulled without credentials.
  What the first update from one release to the next still has to show is the signature check as the updater calls it, the
  pull by the updater and the swap of the updater itself. `test-rollback.sh` replaces the signature check and the pull and uses
  local images made from one base image.
- The restore of a dump is a manual step.
- Only an installation from `compose.production.yaml` is meant for the updater.

## Tests

- `deploy/updater/control.test.mjs` and `deploy/updater/test-update.sh`: the control API and the worker with a replaced `docker`.
- `deploy/updater/test-rollback.sh [base-image]`: a real stack (bundled database and storage, web server, worker) updated by
  the real worker to a good release, to an image whose web server dies, and to an image with a migration that fails, with the
  counter-probe of the same migration without the fault and the restore of the dump of an update; then, with
  `UPDATER_STACK_SYNC=apply`, the three cases of the stack files.
- `tests/stack-manifest.test.ts`: every relative bind source of `compose.production.yaml` is in `config/stack.manifest`. It needs Docker and a built
  base image (`docker build --target production --tag aidesk-production .`) and runs in CI after the production image.
- `tests/updates.test.ts` and `tests/e2e/updates.spec.ts`: the way from the settings page to the updater, against a server of
  the test and the stand-in of the development stack.
