import { createConnection, type Socket } from "node:net"
import { lstatSync } from "node:fs"
import { basename, dirname, isAbsolute, join } from "node:path"
import { tmpdir } from "node:os"
import type { TuiPlugin } from "@opencode-ai/plugin/tui"
import type { Plugin as V2TuiPlugin } from "@opencode/plugin/tui"
import { discoverPresence, tuiPresenceKey, type PresenceFocus, type PresenceSnapshot } from "./presence.js"
import { presenceRpc } from "./presence-rpc.js"
import type { InboxNotice } from "./notification-inbox.js"

export interface PresenceTuiApi {
	route: { readonly current: { name: string; params?: Record<string, unknown> } }
	renderer: { on(event: string, listener: () => void): unknown; off(event: string, listener: () => void): unknown }
	lifecycle: { onDispose(callback: () => void): unknown; readonly signal: AbortSignal }
	readonly client?: unknown
	state?: { readonly path: { readonly directory: string } }
}
export interface PresenceTuiOptions { socketPath?: string; token?: string; heartbeatMs?: number; pollMs?: number; reconnectMs?: number }

function safeV2Socket(path: string, explicit: boolean): boolean {
	try {
		if (!isAbsolute(path) || !process.getuid) return false
		const dir = dirname(path)
		if (!explicit && (!dir.startsWith(join(tmpdir(), "oc-presence-")) || basename(path) !== "socket")) return false
		const folder = lstatSync(dir), socket = lstatSync(path)
		return folder.isDirectory() && (folder.mode & 0o077) === 0 && folder.uid === process.getuid() && socket.isSocket() && socket.uid === process.getuid()
	} catch { return false }
}

/** Start a TUI reporter. The socket path must identify the specific server, not just its working directory. */
export function startPresenceTui(api: PresenceTuiApi, options: PresenceTuiOptions = {}): () => void {
	const heartbeatMs = options.heartbeatMs ?? 2_000
	const pollMs = options.pollMs ?? 250
	const reconnectMs = options.reconnectMs ?? 1_000
	if (![heartbeatMs, pollMs, reconnectMs].every(n => Number.isFinite(n) && n > 0)) throw new Error("Invalid presence TUI options")
	let focus: PresenceFocus = "unknown"
	let socket: Socket | undefined
	let reconnect: ReturnType<typeof setTimeout> | undefined
	let stopped = false
	let last = ""
	let lastSent = 0
	let connectedPath: string | undefined
	let lastDiscovery = 0
	const resolvePath = (): string | undefined => {
		if (options.socketPath) return options.socketPath
		try {
			// The SDK's generated client currently keeps getConfig() on a protected field.
			// This is not a public TUI contract; if it changes, discovery safely stops.
			const client = api.client as { client?: { getConfig?: () => { baseUrl?: unknown } } } | undefined
			const key = tuiPresenceKey(client?.client?.getConfig?.().baseUrl, api.state?.path.directory)
			return key ? discoverPresence(key) : undefined
		} catch { return }
	}

	const send = (force = false) => {
		if (!socket || socket.destroyed || socket.connecting || !socket.writable) return
		const route = api.route.current
		const id = route.name === "session" ? route.params?.sessionID : undefined
		const snapshot: PresenceSnapshot = { focus, sessionId: typeof id === "string" && id.length > 0 && id.length <= 512 ? id : null }
		const message = JSON.stringify(options.token ? { ...snapshot, token: options.token } : snapshot)
		if (force || message !== last || Date.now() - lastSent >= heartbeatMs) {
			// A stuck peer must not allow an unbounded write queue.
			if (socket.writableLength > 4096) { socket.destroy(); return }
			socket.write(`${message}\n`)
			last = message
			lastSent = Date.now()
		}
	}
	const connect = () => {
		if (stopped) return
		const path = resolvePath()
		if (!path) { reconnect = setTimeout(connect, reconnectMs); reconnect.unref?.(); return }
		connectedPath = path
		let current: Socket
		try { current = createConnection(path) }
		catch { connectedPath = undefined; focus = "unknown"; reconnect = setTimeout(connect, reconnectMs); reconnect.unref?.(); return }
		socket = current
		current.on("error", () => {})
		current.on("connect", () => { last = ""; try { send(true) } catch { current.destroy() } })
		current.on("close", () => {
			if (socket !== current) return
			socket = undefined
			connectedPath = undefined
			focus = "unknown"
			if (!stopped) { reconnect = setTimeout(connect, reconnectMs); reconnect.unref?.() }
		})
	}
	const onFocus = () => { focus = "focused"; send() }
	const onBlur = () => { focus = "blurred"; send() }
	api.renderer.on("focus", onFocus)
	api.renderer.on("blur", onBlur)
	const timer = setInterval(() => {
		if (!options.socketPath && socket && Date.now() - lastDiscovery >= reconnectMs) {
			lastDiscovery = Date.now()
			if (resolvePath() !== connectedPath) { socket.destroy(); return }
		}
		try { send() } catch { socket?.destroy() }
	}, Math.min(pollMs, heartbeatMs))
	timer.unref?.()
	const stop = () => {
		if (stopped) return
		stopped = true
		clearInterval(timer)
		if (reconnect) clearTimeout(reconnect)
		api.renderer.off("focus", onFocus)
		api.renderer.off("blur", onBlur)
		api.lifecycle.signal.removeEventListener("abort", stop)
		socket?.destroy()
	}
	api.lifecycle.onDispose(stop)
	api.lifecycle.signal.addEventListener("abort", stop, { once: true })
	if (api.lifecycle.signal.aborted) stop()
	else connect()
	return stop
}

/** Discovers the local broker when the SDK transport and server can be identified unambiguously. */
export const OpenCodeNotifyTui: TuiPlugin = async (api, options) => {
	startPresenceTui(api as unknown as PresenceTuiApi, { socketPath: typeof options?.socketPath === "string" ? options.socketPath : undefined })
}

const v2Tui = {
	id: "@nomli/opencode-notify-tui",
	setup(context) {
		const controller = new AbortController()
		const api: PresenceTuiApi = {
			route: { get current() { const route = context.ui.router.current(); return route.type === "session" ? { name: "session", params: { sessionID: route.sessionID } } : { name: route.type } } },
			renderer: context.renderer,
			lifecycle: { signal: controller.signal, onDispose: () => {} },
		}
		let stop: (() => void) | undefined
		let current = ""
		let checking = false
		const location = () => context.location ?? context.data.location.default()
		const request = () => ({ location: location(), signal: AbortSignal.timeout(3000) })
		context.keymap?.layer(() => ({
			mode: "global",
			commands: [{
				id: "nomli.notify.notifications",
				title: "OpenCode Notify: Notifications",
				palette: true,
				slash: { name: "notifications" },
				run: async () => {
					try {
						const rpc = context.client.rpc(presenceRpc)
						const { notices } = await rpc.notifications({}, request()) as { notices: InboxNotice[] }
						if (notices.length === 0) {
							context.ui.toast.show({ message: "No notifications" })
							return
						}
						const id = await context.ui.dialog.select({
							title: "Notifications",
							options: notices.map(notice => ({
								title: notice.title,
								value: notice.id,
								description: notice.dueAt ? `${notice.description} · Reminder: ${new Date(notice.dueAt).toLocaleTimeString()}` : notice.description,
							})),
						})
						const notice = notices.find(item => item.id === id)
						if (!notice || controller.signal.aborted) return
						const options: Array<{ title: string; value: "seen" | "later" }> = []
						if (!notice.request) options.push({ title: "Увидел", value: "seen" })
						if (!notice.dueAt) options.push({ title: "Напомнить через час", value: "later" })
						if (options.length === 0) return
						const action = await context.ui.dialog.select({ title: notice.title, options })
						if (!action || controller.signal.aborted) return
						const { accepted } = await rpc.act({ id, action }, request()) as { accepted: boolean }
						context.ui.toast.show({ message: accepted
							? (action === "later" ? "Напомню через час" : "Уведомление закрыто")
							: "Уведомление уже обработано" })
					} catch {
						context.ui.toast.show({ message: "OpenCode Notify: notifications are unavailable", variant: "warning" })
					}
				},
			}],
		}))
		const refresh = async () => {
			if (checking || controller.signal.aborted) return
			checking = true
			try {
				const response = await context.client.rpc(presenceRpc).get({}, request()) as { socketPath?: unknown; token?: unknown }
				if (controller.signal.aborted) return
				if (typeof response.socketPath !== "string" || !response.socketPath.startsWith("/") || typeof response.token !== "string" || !response.token) throw new Error("Invalid presence endpoint")
				if (typeof context.options.socketPath === "string" && context.options.socketPath !== response.socketPath) throw new Error("Presence socket mismatch")
				if (!safeV2Socket(response.socketPath, typeof context.options.socketPath === "string")) throw new Error("Unsafe presence socket")
				const identity = JSON.stringify([response.socketPath, response.token])
				if (identity !== current) {
					stop?.()
					stop = startPresenceTui(api, { socketPath: response.socketPath, token: response.token })
					current = identity
				}
			} catch {
				stop?.(); stop = undefined; current = ""
			} finally { checking = false }
		}
		void refresh()
		const timer = setInterval(() => void refresh(), 3000)
		timer.unref?.()
		return () => { clearInterval(timer); controller.abort(); stop?.() }
	},
} satisfies V2TuiPlugin.Definition

export default { ...v2Tui, tui: OpenCodeNotifyTui }
