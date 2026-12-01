import { spawn } from "node:child_process"
import type { DesktopNotificationOptions } from "./types.js"

// A single D-Bus connection posts the notification and receives directed
// action signals. Ubuntu's notify-send can discard actions on GNOME.
const SEND_WITH_ACTIONS = `
import json
import signal
import sys
from gi.repository import Gio, GLib

name = "org.freedesktop.Notifications"
path = "/org/freedesktop/Notifications"
connection = Gio.bus_get_sync(Gio.BusType.SESSION)
owner = connection.call_sync(
    "org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
    "GetNameOwner", GLib.Variant("(s)", (name,)), None, Gio.DBusCallFlags.NONE, 1500, None
).unpack()[0]

def call(method, args=None):
    return connection.call_sync(owner, path, name, method, args, None, Gio.DBusCallFlags.NONE, 1500, None)

if "actions" not in call("GetCapabilities").unpack()[0]:
    sys.exit(1)

notice = json.load(sys.stdin)
loop = GLib.MainLoop()

def on_signal(_connection, _sender, _path, _interface, event, params):
    notification_id, value = params.unpack()
    if notification_id != current_id:
        return
    if event == "ActionInvoked" and value in notice["actions"][::2]:
        print(value, flush=True)
        close()
    elif event == "NotificationClosed":
        loop.quit()

def close():
    try:
        call("CloseNotification", GLib.Variant("(u)", (current_id,)))
    except GLib.Error:
        pass
    loop.quit()
    return GLib.SOURCE_REMOVE

for event in ("ActionInvoked", "NotificationClosed"):
    connection.signal_subscribe(owner, name, event, path, None, Gio.DBusSignalFlags.NONE, on_signal)
GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, close)
hints = {"desktop-entry": GLib.Variant("s", "com.opencode.CLI")}
args = ("OpenCode Notify", 0, "", notice["title"], notice["body"], notice["actions"], hints, -1)
current_id = call("Notify", GLib.Variant("(susssasa{sv}i)", args)).unpack()[0]
print(current_id, flush=True)
loop.run()
`

function escapeMarkup(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

export async function sendLinuxNotificationWithActions(options: DesktopNotificationOptions): Promise<boolean> {
	const { actions } = options
	if (!actions || process.platform !== "linux") return false
	if (actions.signal.aborted) return true
	const buttons = actions.request ? [] : ["seen", "Увидел"]
	buttons.push("later", "Напомнить через час")
	const body = [options.subtitle, options.body].filter(Boolean).join("\n")
	const child = spawn("/usr/bin/python3", ["-c", SEND_WITH_ACTIONS], { stdio: ["pipe", "pipe", "ignore"] })
	child.stdin.on("error", () => {})
	child.stdin.end(JSON.stringify({ title: options.title, body: escapeMarkup(body), actions: buttons }))
	child.unref()
	return new Promise(resolve => {
		let buffer = ""
		let id: string | undefined
		let selected = false

		const close = () => { if (id) child.kill() }
		const posted = setTimeout(() => {
			// The daemon may have displayed the banner without returning its ID.
			// Fall back only on a confirmed failure to avoid duplicate delivery.
			resolve(true)
			child.kill()
		}, 5000)
		posted.unref?.()
		const done = () => {
			clearTimeout(posted)
			actions.signal.removeEventListener("abort", close)
			resolve(Boolean(id) || actions.signal.aborted)
		}
		child.once("error", done)
		child.once("close", done)
		actions.signal.addEventListener("abort", close, { once: true })
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			buffer += chunk
			let end: number
			while ((end = buffer.indexOf("\n")) !== -1) {
				const line = buffer.slice(0, end).trim()
				buffer = buffer.slice(end + 1)
				if (!id && /^\d{1,10}$/.test(line)) {
					id = line
					clearTimeout(posted)
					resolve(true)
					if (actions.signal.aborted) close()
					continue
				}
				if (!id || selected || actions.signal.aborted) continue
				if (line === "later" || (line === "seen" && !actions.request)) {
					selected = true
					void actions.invoke(line).catch(() => {
						console.warn("OpenCode Notify could not apply the desktop notification action")
					})
				}
			}
		})
	})
}
