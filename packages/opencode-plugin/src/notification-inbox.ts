import { randomUUID } from "node:crypto"
import type { SessionNotice } from "@repo/protocol"
import type { Plugin } from "@opencode/plugin"
import type { DesktopNotificationAction, DesktopNotificationActions } from "./types.js"

export interface CompletionReminder {
	title: string
	message: string
	sessionID: string
	context?: string
	sound?: string
	notice?: SessionNotice
}

export interface InboxNotice {
	id: string
	title: string
	description: string
	request: boolean
	dueAt?: number
}

const HOUR_MS = 60 * 60_000
const RETENTION_MS = 24 * HOUR_MS
type PersistedReminder = { notice: InboxNotice & { dueAt: number }; completion: CompletionReminder }
type Entry = {
	notice: InboxNotice
	timer: ReturnType<typeof setTimeout>
	pause(): void
	remind(): void
	completion?: CompletionReminder
	changing?: boolean
	desktop?: AbortController
}

export class NotificationInbox {
	private readonly entries = new Map<string, Entry>()

	constructor(private readonly storage?: Plugin.Context["storage"], private readonly prefix = "reminders/") {}

	add(title: string, description: string, request: boolean, pause: () => void, remind: (id: string) => void, completion?: CompletionReminder): string {
		const id = randomUUID()
		const timer = setTimeout(() => this.remove(id), RETENTION_MS)
		timer.unref?.()
		this.entries.set(id, { notice: { id, title, description: description.slice(0, 512), request }, timer, pause, remind: () => remind(id), completion })
		return id
	}

	async restore(remind: (completion: CompletionReminder, id: string) => void): Promise<void> {
		if (!this.storage) return
		let after: string | undefined
		do {
			const page = await this.storage.scan({ prefix: this.prefix, after })
			for (const { key, value } of page.entries) {
				const saved = value as PersistedReminder | null
				if (!saved?.notice?.id || !saved.completion || !Number.isFinite(saved.notice.dueAt)) continue
				const { notice, completion } = saved
				if (key !== this.prefix + notice.id || this.entries.has(notice.id)) continue
				this.entries.set(notice.id, {
					notice, completion, pause: () => {}, remind: () => remind(completion, notice.id),
					timer: this.wakeAt(notice.id, notice.dueAt),
				})
			}
			after = page.next
		} while (after)
	}

	list(): InboxNotice[] {
		return [...this.entries.values()].reverse().slice(0, 50).map(entry => entry.notice)
	}

	isSnoozed(id: string | undefined): boolean {
		return id !== undefined && this.entries.get(id)?.notice.dueAt !== undefined
	}

	isReady(id: string): boolean {
		const entry = this.entries.get(id)
		return Boolean(entry && !entry.changing && !entry.notice.dueAt)
	}

	desktopActions(id: string): DesktopNotificationActions | undefined {
		const entry = this.entries.get(id)
		if (!entry || !this.isReady(id)) return
		entry.desktop ??= new AbortController()
		return { request: entry.notice.request, signal: entry.desktop.signal, invoke: action => this.act(id, action) }
	}

	async act(id: string, action: DesktopNotificationAction): Promise<boolean> {
		const entry = this.entries.get(id)
		if (!entry || entry.changing) return false
		if (action === "seen" && entry.notice.request) return false
		if (action === "later" && entry.notice.dueAt) return false
		entry.changing = true
		try {
			const key = this.prefix + id
			if (action === "seen") {
				if (entry.completion && entry.notice.dueAt) await this.storage?.remove(key)
				this.remove(id)
			} else {
				const dueAt = Date.now() + HOUR_MS
				if (entry.completion && this.storage) {
					const saved = { notice: { ...entry.notice, dueAt }, completion: entry.completion }
					await this.storage.set(key, JSON.parse(JSON.stringify(saved)))
				}
				if (this.entries.get(id) !== entry) return true
				entry.pause()
				clearTimeout(entry.timer)
				entry.notice.dueAt = dueAt
				entry.timer = this.wakeAt(id, dueAt)
				entry.desktop?.abort()
			}
			return true
		} finally {
			entry.changing = false
		}
	}

	private wakeAt(id: string, dueAt: number, retryMs = 0): ReturnType<typeof setTimeout> {
		const wait = Math.max(retryMs, Math.min(30_000, dueAt - Date.now()))
		const timer = setTimeout(() => void this.wake(id, dueAt), wait)
		timer.unref?.()
		return timer
	}

	private async wake(id: string, dueAt: number): Promise<void> {
		const entry = this.entries.get(id)
		if (!entry) return
		// Recheck wall time so suspend doesn't add to the requested delay.
		if (entry.changing || Date.now() < dueAt) {
			entry.timer = this.wakeAt(id, dueAt, entry.changing ? 1000 : 0)
			return
		}
		entry.changing = true
		try {
			if (entry.completion) await this.storage?.remove(this.prefix + id)
		} catch {
			entry.changing = false
			if (this.entries.get(id) === entry) entry.timer = this.wakeAt(id, dueAt, 30_000)
			return
		}
		if (this.entries.get(id) !== entry) return
		this.remove(id)
		entry.remind()
	}

	remove(id: string | undefined): void {
		if (!id) return
		const entry = this.entries.get(id)
		if (!entry) return
		clearTimeout(entry.timer)
		this.entries.delete(id)
		entry.desktop?.abort()
	}

	close(): void {
		for (const id of this.entries.keys()) this.remove(id)
	}
}
