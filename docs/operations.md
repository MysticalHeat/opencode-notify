# Operations Guide — @nomli/opencode-notify

## Install the plugin from source

Build in a checkout at the desired release tag. `npm ci` installs the
dependencies from the lockfile; the plugin itself is a local package.

```bash
npm ci
npm run build
```

In OpenCode V2, add the absolute package directory to the existing `plugins`
array in `~/.config/opencode/opencode.json` (or `.jsonc`). The package exports
both the server and TUI entrypoints, so one entry is enough:

```jsonc
{
  "plugins": [
    "/home/user/workspace/opencode-notify/packages/opencode-plugin"
  ]
}
```

### Update or roll back

Build the target version in a separate checkout and update the path in
`plugins` to point to it. Keep the previous checkout and path for rollback.
Use `/reload` if OpenCode has not picked up the configuration change.

---

## Pairing

The plugin uses a relay-based pairing flow to associate an OpenCode instance
with a notification target (e.g., Telegram).

1. Enable the relay in the plugin config (`~/.config/opencode/opencode-notify.json`). Do not add a token on first pairing:
   ```jsonc
   {
     "relay": {
       "enabled": true,
        "url": "wss://relay.example.com"
     }
   }
   ```
2. Restart OpenCode. The plugin requests a single-use pairing code from the relay, writes it to the OpenCode process log, and displays a TUI notification with the command to send to Telegram. The notification repeats every 15 seconds while the code remains valid.
3. Send the pairing code to the Telegram bot (`/pair <code>`). If the bot says OpenCode is still connecting, wait a moment and send the same command again.
4. Codes expire after five minutes. The plugin automatically requests a replacement code and displays it without requiring an OpenCode restart.
5. The relay verifies the Telegram user and only then sends a client token through the TLS WebSocket. The plugin persists it in its `0600` configuration file and notifications begin flowing.

### Pairing troubleshooting

| Symptom | Likely cause | Resolution |
|---------|-------------|------------|
| "No pairing code shown" | Relay not enabled or unreachable | Verify `relay.enabled: true` and `relay.url` in config |
| Pairing times out | Network or relay failure | Wait for the replacement pairing code displayed by OpenCode; check relay server logs if it does not appear |
| "Already paired" error | Client ID already associated | Use revocation (see below) |

---

## Client revocation

To revoke a paired client (disable notifications for an OpenCode instance):

```
/revoke <clientId>
```

Send this command to the Telegram bot. The client's token is invalidated and
future connections from that client will be rejected. The OpenCode plugin will
log a `CLIENT_REVOKED` error on next heartbeat.

To pair again after revocation, restart OpenCode and go through the pairing
flow again. A new `clientId` will be generated.

---

## Cache troubleshooting

### Plugin load cache

OpenCode may cache plugin resolution results. If a newly installed or updated
plugin does not appear to load:

1. Check that the `plugins` entry in `opencode.json(c)` points to the built
   package directory and that `dist/index.js` and `dist/tui.js` exist.
2. Use `/reload` to reload the configuration.

### WebSocket connection cache

The relay client maintains a persistent WebSocket connection. If the connection
state appears stale:

1. Restart OpenCode (this tears down and re-establishes the WebSocket).
2. Check that the relay URL is reachable: `curl -I https://relay.example.com`.
3. Verify the client token has not expired or been revoked.

---

## Deploying the relay server

### Release pipeline

A GitHub Release named `vX.Y.Z` is the production trigger. The workflow
verifies the package version, builds and publishes an immutable relay image
to GHCR, backs up SQLite, deploys the relay, and verifies public readiness.
Install the OpenCode plugin separately from a local build.

Before enabling the workflow, create the `production` GitHub Environment and
configure these secrets and variables:

| Name | Type | Purpose |
|---|---|---|
| `DEPLOY_SSH_KEY` | secret | Private key restricted to the relay release command |
| `DEPLOY_KNOWN_HOSTS` | secret | Pinned SSH host key for the VPS |
| `DEPLOY_HOST` | variable | VPS hostname or IP address |
| `DEPLOY_USER` | variable | SSH account with the restricted deploy key |

The Telegram token does not enter GitHub Actions. Keep it in the existing
`/opt/opencode-notify/relay.env` on the VPS with mode `0600`:

```dotenv
TELEGRAM_BOT_TOKEN=replace-with-a-rotated-token
TELEGRAM_USER_ID=340311718
# Optional; use the channel's negative Bot API chat ID.
TELEGRAM_SESSION_CHANNEL_ID=-1001234567890
```

`TELEGRAM_SESSION_CHANNEL_ID` enables OpenCode V2 execution completion and
failure notices. Grant the bot posting rights in that channel before enabling
it. The built-in `/goal` emits a notice when the goal reports `complete` or
`paused`; intermediate successes are suppressed. Pause notices are immediate,
including while the session is focused, and respect quiet hours. Questions and
permission requests still go to `TELEGRAM_USER_ID`. Deploy the relay before installing the updated plugin;
a relay without the channel configuration handles interactive requests as before.
Before notifying Telegram about a question or permission request, the relay
waits three seconds. If OpenCode resolves the request in that window, the bot
sends nothing. This does not delay session or goal notices.

Install `deploy/relay-release.sh` as `/usr/local/sbin/opencode-notify-release`
on the VPS. Add the dedicated key with
`restrict,command="/usr/local/sbin/opencode-notify-release"` in `authorized_keys`.
The command accepts only pinned digests from the relay's GHCR package. It keeps
the host's existing `compose.yml`, writes the image to `release-image.yml`,
and uses the current image for recovery if readiness fails. Require an
approval rule for the production environment.

### Published GHCR image

The release workflow publishes the relay server image to
`ghcr.io/mysticalheat/opencode-notify-server`. It does not publish a mutable
`latest` tag. Each GitHub release creates these immutable tags:

- `release-<release-tag>`, for example `release-v0.0.1`.
- `sha-<full-commit-sha>`, for pinning to the exact source commit.

Use a GitHub token with the `read:packages` scope when the image is private:

```bash
echo "$GHCR_TOKEN" | docker login ghcr.io --username "$GITHUB_USER" --password-stdin
```

#### Deploy an exact image

Run these commands from a checkout containing `deploy/compose.example.yml`:

```bash
export RELAY_IMAGE_REF=ghcr.io/mysticalheat/opencode-notify-server:release-v0.0.1
docker pull "$RELAY_IMAGE_REF"
docker compose -f deploy/compose.example.yml up -d --no-build --force-recreate relay
curl -fsS http://localhost:3000/health/ready
```

Keep the selected image digest in the deployment record.

#### Roll back

Select the previous release tag or a known-good full SHA tag, then repeat the
same pull and restart procedure:

```bash
export RELAY_IMAGE_REF=ghcr.io/mysticalheat/opencode-notify-server:sha-<known-good-full-commit-sha>
docker pull "$RELAY_IMAGE_REF"
docker compose -f deploy/compose.example.yml up -d --no-build --force-recreate relay
curl -fsS http://localhost:3000/health/ready
```

Review `docker compose -f deploy/compose.example.yml logs --tail=100 relay`
after the restart. The Compose volume is preserved, so the SQLite database and
pairings remain available during an image rollback. Do not roll back across a
SQLite schema migration without restoring the pre-deploy backup: older images
reject newer schemas.

### Automated rollback

Run the `Roll Back Relay` GitHub Actions workflow with a known-good full
GHCR image digest. It redeploys the existing production volume
and waits for the health check. Restore the pre-deploy backup rather than doing
a plain image rollback when the failed release migrated SQLite.

### Container image

Build the image from `apps/server/Dockerfile`:

```bash
docker build -t opencode-notify:latest -f apps/server/Dockerfile .
```

The image runs as a non-root user (`appuser`), uses `tini` as the init
process, and exposes port 3000.  All persistent data (SQLite) lives under
`/data` — mount a volume at this path.

See `deploy/compose.example.yml` for a ready-to-customize Docker Compose
configuration with commented Traefik labels and webhook guidance.

### Backup and restore

Back up the SQLite database with SQLite's backup API rather than copying only
the `.db` file while the server is running: WAL mode may have uncheckpointed
data in adjacent `-wal` and `-shm` files. For the Compose volume, run a backup
from an image that includes `sqlite3`, mounting `relay-data` at `/data`, and
use `.backup '/data/backups/opencode-notify.db'` against
`/data/opencode-notify.db`.

Stop the relay before restoring a backup, replace the database in `/data`, and
then start the relay normally; migrations run safely on startup. Test restores
regularly. A stale backup can restore revoked client tokens and pending outbox
decisions, so revoke affected clients and review pending requests after restore.

### Fake Telegram mode

Set `TELEGRAM_BOT_TOKEN=FAKE` to start the server without a real Telegram
bot.  The HTTP API and WebSocket relay will be active, but no Telegram
messages will be sent or received.  Useful for readiness probes, integration
testing, and smoke tests.

---

## Future: switching from long-polling to webhook

The released server supports **long-polling** only. Webhook configuration and
the handler are scaffolding for a future release; do not follow the procedure
below in production yet.

### When to switch

Webhooks reduce latency and are preferred in production when the relay is
behind a reverse proxy (e.g. Traefik, nginx, Caddy) with a public HTTPS
endpoint.

### Migration procedure

1. **Deploy the server with polling enabled** (default).  Verify it is
   receiving updates normally.

2. **Configure the webhook environment variables** (see
   `apps/server/.env.example`):
   - `WEBHOOK_HOST` — interface to bind the webhook listener on
   - `WEBHOOK_PORT` — port for the webhook listener
   - `TELEGRAM_WEBHOOK_SECRET` — a random secret shared with Telegram

3. **Set up the webhook endpoint on the reverse proxy.**  Expose
   `WEBHOOK_PORT` (default `8443`) on the public hostname.  The webhook
   handler expects the `X-Telegram-Bot-Api-Secret-Token` header.

4. **IMPORTANT: Stop polling before calling `setWebhook`.**  The grammY
   long-polling client and webhook handler must not be active
   simultaneously — concurrent delivery causes duplicate updates and
   undefined behavior.

   At present, the server always starts long-polling.  Webhook mode is not
   yet activated in the application code.  When it is enabled in a future
   release, stopping polling will require a configuration toggle or a
   separate deployment.

5. **Call `setWebhook` on the Telegram Bot API** to register the webhook URL:

   ```bash
   curl -s "https://api.telegram.org/bot<TOKEN>/setWebhook" \
     -d "url=https://relay.example.com/telegram/webhook" \
     -d "secret_token=<TELEGRAM_WEBHOOK_SECRET>"
   ```

6. **Verify** the webhook is active:

   ```bash
   curl -s "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"
   ```

   The response should list the pending update count and the configured URL.

7. **Monitor** for errors.  If delivery fails, Telegram will retry with
   exponential backoff.  Check the server logs and adjust firewall/proxy
   rules if needed.

### Rollback to polling

1. Delete the webhook: `curl "https://api.telegram.org/bot<TOKEN>/deleteWebhook?drop_pending_updates=true"`
2. Remove `WEBHOOK_HOST`, `WEBHOOK_PORT`, and `TELEGRAM_WEBHOOK_SECRET`
   from the environment.
3. Restart the server — it will resume long-polling.

Note: `drop_pending_updates=true` discards updates queued during the
transition to avoid replay storms.

---

## Environment variable overrides

See [configuration.md](./configuration.md) for the full configuration
reference. Key env vars for operations:

| Variable | Purpose |
|----------|---------|
| `OPENCODE_NOTIFY_CONFIG_PATH` | Alternate config file location |
| `OPENCODE_NOTIFY_RELAY_URL` | Override relay server URL |
| `OPENCODE_NOTIFY_CLIENT_TOKEN` | Override client bearer token |
| `OPENCODE_NOTIFY_RELAY_ENABLED` | Force relay on/off (`true`/`false`) |
