#!/usr/bin/env bash
# Install as /usr/local/sbin/opencode-notify-release, owned by root.
# The GitHub Actions SSH key is restricted to this command.
set -euo pipefail
umask 077

cd /opt/opencode-notify
docker=/usr/bin/docker
image_pattern='^deploy (ghcr\.io/mysticalheat/opencode-notify-server@sha256:[a-f0-9]{64})$'
if [[ ${SSH_ORIGINAL_COMMAND:-} == check ]]; then
  "$docker" inspect --format '{{.State.Health.Status}}' opencode-notify
  exit
fi
if [[ ! ${SSH_ORIGINAL_COMMAND:-} =~ $image_pattern ]]; then
  echo 'Expected deploy followed by an opencode-notify-server image digest.' >&2
  exit 2
fi
image=${BASH_REMATCH[1]}

exec 9>.release.lock
flock -n 9
previous=$("$docker" inspect --format '{{.Image}}' opencode-notify)
override=release-image.yml
base=("$docker" compose --project-name opencode-notify --env-file relay.env -f compose.yml)

write_override() {
  local temporary
  temporary=$(mktemp .release-image.XXXXXXXX)
  printf 'services:\n  relay:\n    image: %s\n' "$1" > "$temporary"
  mv -f -- "$temporary" "$override"
}

update_relay() {
  "${base[@]}" -f "$override" up -d --no-build --pull never --force-recreate --wait --wait-timeout 120 relay
}

"$docker" pull "$image"
"$docker" run --rm --pull never --network none --read-only \
  -v opencode-notify_relay-data:/data \
  -e DATABASE_PATH=/data/opencode-notify.db \
  "$image" node apps/server/scripts/backup-database.mjs
write_override "$image"
if update_relay && curl --fail --silent --show-error --retry 6 --retry-all-errors \
  --retry-delay 2 --max-time 5 https://relay.nomli-com.ru/health/ready; then
  exit 0
fi

echo 'Relay verification failed; restoring the previous image.' >&2
# A tag is needed by Compose even when the previous image was locally built.
rollback="opencode-notify:rollback-${previous#sha256:}"
"$docker" image tag "$previous" "$rollback"
write_override "$rollback"
update_relay
exit 1
