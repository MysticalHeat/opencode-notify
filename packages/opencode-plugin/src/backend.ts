declare const Bun: { which: (cmd: string) => string | null; spawn: (cmd: string[], opts?: Record<string, unknown>) => { exited: Promise<number>; kill?: () => void } } | undefined

import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { TimeoutError, withTimeout } from "./timeout.js"
import { sendLinuxNotificationWithActions } from "./linux-notification-actions.js"
import type {
	CmuxNotificationPayload,
	DesktopNotificationOptions,
	ResolveExecutable,
	EnvironmentVariables,
	SpawnProcess,
	ChildProcessLike,
} from "./types.js"

let nodeNotifier: { notify(options: Record<string, unknown>, callback?: (error: unknown) => void): void } | null = null

async function loadNodeNotifier(): Promise<typeof nodeNotifier> {
	if (nodeNotifier) return nodeNotifier
	try {
		const mod = await import("node-notifier")
		nodeNotifier = mod.default as NonNullable<typeof nodeNotifier>
		return nodeNotifier
	} catch {
		return null
	}
}

// ─── CMUX ────────────────────────────────────────────────

function defaultWhich(command: string): string | null | undefined {
	return typeof Bun !== "undefined" ? Bun.which(command) : undefined
}

function defaultSpawn(command: string[]): ChildProcessLike {
	if (typeof Bun === "undefined") throw new Error("Bun.spawn not available; provide spawnProcess via deps")
	return Bun.spawn(command, { stdout: "ignore", stderr: "ignore" }) as ChildProcessLike
}

export const CMUX_NOTIFY_TIMEOUT_MS = 1500

export function canUseCmuxNotification(
	env: EnvironmentVariables = process.env as EnvironmentVariables,
	resolveExecutable: ResolveExecutable = defaultWhich,
): boolean {
	const workspaceID = env.CMUX_WORKSPACE_ID?.trim()
	if (!workspaceID) return false
	return Boolean(resolveExecutable("cmux"))
}

export function buildCmuxNotifyArgs(payload: CmuxNotificationPayload): string[] {
	const args = ["notify", "--title", payload.title]
	const subtitle = payload.subtitle?.trim()
	if (subtitle) args.push("--subtitle", subtitle)
	args.push("--body", payload.body)
	return args
}

export async function sendCmuxNotification(
	payload: CmuxNotificationPayload,
	options?: {
		timeoutMs?: number
		spawnProcess?: SpawnProcess
	},
): Promise<boolean> {
	const timeoutMs = options?.timeoutMs ?? CMUX_NOTIFY_TIMEOUT_MS
	const spawnProcess = options?.spawnProcess ?? defaultSpawn

	try {
		const proc = spawnProcess(["cmux", ...buildCmuxNotifyArgs(payload)])

		try {
			const exitCode = await withTimeout(proc.exited, timeoutMs, "cmux notify timed out")
			return exitCode === 0
		} catch (error) {
			if (error instanceof TimeoutError) {
				try { proc.kill?.() } catch { /* best effort */ }
			}
			return false
		}
	} catch {
		return false
	}
}

// ─── DESKTOP ─────────────────────────────────────────────

async function isGnomeDesktop(): Promise<boolean> {
	if (process.platform !== "linux") return false
	if (/gnome/i.test(process.env.XDG_CURRENT_DESKTOP ?? "")) return true
	// Services started before login do not inherit the graphical session environment.
	return new Promise((resolve) => {
		execFile("gdbus", [
			"call", "--session", "--dest", "org.freedesktop.Notifications",
			"--object-path", "/org/freedesktop/Notifications",
			"--method", "org.freedesktop.Notifications.GetServerInformation",
		], { timeout: 1500 }, (error, stdout) => resolve(!error && /gnome-shell/i.test(stdout)))
	})
}

export async function sendDesktopNotification(options: DesktopNotificationOptions): Promise<boolean> {
	if (await sendLinuxNotificationWithActions(options)) return true
	if (options.actions?.signal.aborted) return true
	if (await isGnomeDesktop()) {
		// GTK notifications survive the sending process exiting, unlike FDO app sources.
		const sent = await new Promise<boolean>((resolve) => {
			execFile("gdbus", [
				"call", "--session", "--dest", "org.gtk.Notifications",
				"--object-path", "/org/gtk/Notifications",
				"--method", "org.gtk.Notifications.AddNotification",
				"com.opencode.CLI", randomUUID(),
				`{"title": <${JSON.stringify(options.title)}>, "body": <${JSON.stringify(options.body)}>}`,
			], { timeout: 5000 }, (error) => resolve(!error || error.killed === true))
		})
		if (sent) return true
	}
	try {
		return await withTimeout(loadNodeNotifier().then(notifier => {
			if (!notifier) return false
			return new Promise<boolean>(resolve => notifier.notify(
				{
					title: options.title,
					subtitle: options.subtitle,
					message: options.body,
					wait: false,
					sound: options.sound,
					activate: options.activate,
					appID: options.bundleId,
				},
				(error: unknown) => resolve(!error),
			))
		}), 5000, "desktop notification timed out")
	} catch (error) {
		// A timeout doesn't confirm failure: the OS may already have shown the banner.
		return error instanceof TimeoutError
	}
}

// ─── FALLBACK ────────────────────────────────────────────

export interface NotifyBackendOptions {
	preferCmux: boolean
	tryCmuxNotify: () => Promise<boolean>
	sendNodeNotify: () => Promise<boolean> | boolean
}

export async function sendNotificationWithFallback(options: NotifyBackendOptions): Promise<boolean> {
	if (options.preferCmux) {
		try {
			if (await options.tryCmuxNotify()) return true
		} catch {
			// Fall through to the desktop backend.
		}
	}
	return options.sendNodeNotify()
}
