import type { Plugin } from "@opencode/plugin"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { NotificationInbox } from "../src/notification-inbox.js"

const HOUR_MS = 3_600_000
type Storage = Plugin.Context["storage"]

function memoryStorage(): Storage {
	const values = new Map<string, Parameters<Storage["set"]>[1]>()
	return {
		get: async key => values.get(key),
		set: async (key, value) => { values.set(key, value) },
		remove: async key => { values.delete(key) },
		scan: async ({ prefix }) => ({
			entries: [...values].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
		}),
	}
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

it("restores the original completion reminder after a service restart, once and only in that location", async () => {
	const storage = memoryStorage()
	const original = new NotificationInbox(storage, "one/")
	const info = { title: "Finished", message: "Ready for review", sessionID: "s", context: undefined }
	const id = original.add(info.title, info.message, false, () => {}, vi.fn(), info)
	expect(await original.act(id, "later")).toBe(true)
	original.close()
	await vi.advanceTimersByTimeAsync(HOUR_MS)

	const remind = vi.fn()
	const other = new NotificationInbox(storage, "two/")
	await other.restore(remind)
	expect(other.list()).toEqual([])
	const restored = new NotificationInbox(storage, "one/")
	await restored.restore(remind)
	expect(restored.list()[0]?.id).toBe(id)
	await vi.advanceTimersByTimeAsync(1)
	expect(remind).toHaveBeenCalledExactlyOnceWith(
		{ title: info.title, message: info.message, sessionID: info.sessionID }, id,
	)
	expect(await storage.get(`one/${id}`)).toBeUndefined()
})

it("does not resurrect a persisted reminder acknowledged from a second window", async () => {
	const storage = memoryStorage()
	const inbox = new NotificationInbox(storage)
	const remind = vi.fn()
	const info = { title: "Finished", message: "Review", sessionID: "s" }
	const id = inbox.add(info.title, info.message, false, () => {}, remind, info)
	expect(await inbox.act(id, "later")).toBe(true)
	expect(await inbox.act(id, "seen")).toBe(true)
	inbox.close()

	const restored = new NotificationInbox(storage)
	await restored.restore(remind)
	await vi.advanceTimersByTimeAsync(HOUR_MS)
	expect(restored.list()).toEqual([])
	expect(remind).not.toHaveBeenCalled()
})
