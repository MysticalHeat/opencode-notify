import type { PluginInput } from "@opencode-ai/plugin"
import type { Event } from "@opencode-ai/sdk"
import type { SessionNotice } from "@repo/protocol"
import type { IRelayBridge } from "./relay-bridge.js"
import type { DesktopPresence } from "./desktop-presence.js"
import type { NotificationInbox } from "./notification-inbox.js"

export type NotifyEventType =
	| "tool.execute.before"
	| "question.asked"
	| "permission.asked"
	| "permission.updated"
	| "goal.paused"
	| "session.error"
	| "session.idle"
	| "session.status"

export type PluginEventType = Exclude<NotifyEventType, "tool.execute.before" | "session.status">

export interface NotifySoundConfig {
	idle?: string
	error?: string
	permission?: string
	question?: string
}

export interface QuietHoursConfig {
	enabled?: boolean
	start?: string
	end?: string
}

export interface NotificationDelayConfig {
	idleMs?: number
	requestMs?: number
	activeMaxMs?: number
}

export interface NotifyPluginConfig {
	notifyChildSessions?: boolean
	sounds?: NotifySoundConfig
	quietHours?: QuietHoursConfig
	delays?: NotificationDelayConfig
}

export interface CmuxNotificationPayload {
	title: string
	body: string
	subtitle?: string
}

export interface DesktopNotificationOptions {
	title: string
	subtitle?: string
	body: string
	sound?: string
	activate?: boolean
	bundleId?: string
	actions?: DesktopNotificationActions
}

export type DesktopNotificationAction = "seen" | "later"
export interface DesktopNotificationActions {
	request: boolean
	signal: AbortSignal
	invoke(action: DesktopNotificationAction): Promise<boolean>
}

export type ResolveExecutable = (command: string) => string | null | undefined
export type EnvironmentVariables = Record<string, string | undefined>

export interface ChildProcessLike {
	exited: Promise<number>
	kill?(): void
}

export type SpawnProcess = (command: string[], options?: Record<string, unknown>) => ChildProcessLike

export type RunCommand = (command: string[]) => Promise<string>

export interface TerminalInfo {
	terminal?: string
	bundleId?: string
	frontmostApp?: string
	focused: boolean
}

export interface TerminalDetectDeps {
	platform: string
	env: EnvironmentVariables
	runCommand: RunCommand
}

export interface NotifyDeps {
	resolveExecutable?: ResolveExecutable
	spawnProcess?: SpawnProcess
	env?: EnvironmentVariables
	terminal?: TerminalDetectDeps
	relayBridge?: IRelayBridge
	publishSessionNotice?: (notice: SessionNotice) => Promise<void | "unavailable">
	smartDelivery?: { desktopPresence(): Promise<DesktopPresence>; inbox?: NotificationInbox }
	/** Return true only for confirmed active presence; false/undefined means absent or unknown. */
	presence?: { isActive(sessionId: string): boolean | undefined; hasLocalTui?(): boolean }
}

export type EventLike = Event & { type?: string; properties?: unknown }
export type SessionMetadata = { title?: string; parentID?: string; parentTitle?: string; directory?: string }

export type OpencodeClient = PluginInput["client"]
