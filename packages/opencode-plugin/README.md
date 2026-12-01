# @nomli/opencode-notify

OpenCode plugin for cross-platform desktop notifications.

## Install

Build the plugin from the repository and register its local package directory
in OpenCode. See the [installation guide](../../docs/operations.md#install-the-plugin-from-source).

Repository: [MysticalHeat/opencode-notify](https://github.com/MysticalHeat/opencode-notify)

## Usage

```js
import { createNotifyPlugin } from "@nomli/opencode-notify"

const plugin = createNotifyPlugin({
  sounds: { idle: "default", error: "basso" },
})

export default plugin
```

## Notification timing and presence

The installed plugin selects a channel using session focus, screen lock and time
since input where those signals are available:

- Session results wait 7 seconds by default (terminal errors are immediate).
  They stay in OpenCode when you are in the relevant session, go to the desktop
  when you're working elsewhere, and go to the configured Telegram channel
  when the desktop is locked, headless or idle for at least two minutes.
  Results are never repeated automatically just because you ignored a banner.
- Questions and permissions that can be answered through the relay go straight
  to Telegram when you're away. Otherwise the plugin waits 10 seconds before
  showing a local banner if needed, and escalates to Telegram after 30 seconds
  from the original event if the request is still unresolved. Answering or
  rejecting a request cancels the escalation and any explicit reminder.
- If the OS does not provide an away signal, local delivery is preferred.
  Input idle time is available on GNOME and on macOS; screen-lock detection and
  terminal focus depend on the desktop/terminal. Telegram session results
  require OpenCode V2 and a configured relay channel.

On Ubuntu GNOME, desktop banners include **Увидел** and **Напомнить через
час** for results. Blocking questions and permissions offer only
**Напомнить через час**; reply to the request in OpenCode. This requires
the system `python3` with `python3-gi` and desktop notification action
support. If actions are unavailable, the desktop banner still appears.

With the OpenCode V2 TUI plugin enabled, you can also use `/notifications` or
**OpenCode Notify: Notifications** in the command palette. Select a result and
choose **Увидел** to dismiss it, or **Напомнить через час** to ask for one
reminder. You can also postpone a question or permission before it escalates to
Telegram. At the deadline the plugin checks presence again and selects a
channel. Explicit reminders can fire during quiet hours. Snoozed results are
saved by OpenCode and restored when the project plugin loads again. The inbox
and pending questions or permissions are tied to the running session.

The shared desktop and relay scheduling delays can be set in the existing configuration file, under `desktop.delays`:

```json
{
  "desktop": {
    "delays": { "idleMs": 7000, "requestMs": 10000, "activeMaxMs": 30000 }
  }
}
```

Each value is an integer in milliseconds between 0 and 2147483647. `activeMaxMs` is measured from the original request event and must be at least `requestMs`. Fields may be omitted to use their defaults; existing configurations need no changes. The same `delays` object can be passed directly to `createNotifyPlugin`.

Integrators using `createNotifyPlugin(config, { presence: { isActive(sessionId) { ... } } })`
without the runtime can supply their own session-focus signal. Return `true`
only when the specific session is confirmed active, `false` when known
inactive, or `undefined` when unknown. For example, a `PresenceBroker` can be
adapted with `isActive: id => broker.status(id) === "focused"`.

On OpenCode V2, the local package entry in `opencode.json(c)` also loads its TUI
component. Local session focus requires a supported local transport and
terminal focus reporting. Request matching depends on session and request IDs
(or a shared tool call ID).
