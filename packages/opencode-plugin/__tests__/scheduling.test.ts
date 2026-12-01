import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createNotifyPlugin } from "../src/notify.js"
import { RelayBridge } from "../src/relay-bridge.js"
import { loadConfig, type FsAbstraction } from "../src/config.js"
import { normalizeV2Event } from "../src/v2.js"
import { NotificationInbox } from "../src/notification-inbox.js"
import type { DesktopPresence } from "../src/desktop-presence.js"
import type { PluginInput } from "@opencode-ai/plugin"
import type { SessionNotice } from "@repo/protocol"

vi.mock("../src/backend.js", () => ({
	canUseCmuxNotification: () => false,
	sendCmuxNotification: vi.fn(),
	sendDesktopNotification: vi.fn(),
	sendNotificationWithFallback: async (opts: { sendNodeNotify: () => Promise<void> }) => opts.sendNodeNotify(),
}))
import { sendDesktopNotification } from "../src/backend.js"

describe("unified scheduling", () => {
	beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks() })
	afterEach(() => { vi.useRealTimers() })
	async function setup(isActive: (id: string) => boolean | undefined = () => undefined) {
		const relay = { start: vi.fn(), stop: vi.fn(), handleEvent: vi.fn() }
		const plugin = await createNotifyPlugin(undefined, { relayBridge: relay, presence: { isActive } })({ client: { session: { get: async () => ({ data: {} }) } } } as unknown as PluginInput)
		const emit = async (type: string, properties: object) => plugin.event!({ event: { type, properties } } as never)
		return { plugin, relay, emit }
	}
	const question = { sessionID: "s", requestID: "q", questions: [{ question: "Question?" }] }
	it("delays both channels, preserves pending duplicates and cancels matching resolutions", async () => {
		const { emit, relay, plugin } = await setup()
		await emit("question.asked", question)
		await vi.advanceTimersByTimeAsync(8000)
		await emit("question.asked", question)
		await vi.advanceTimersByTimeAsync(1999)
		expect(relay.handleEvent).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(1)
		expect(relay.handleEvent).toHaveBeenCalledTimes(1)
		expect(sendDesktopNotification).toHaveBeenCalledTimes(1)
		await emit("question.replied", { sessionID: "s", requestID: "q" })
		expect(relay.handleEvent).toHaveBeenCalledTimes(2)
		await plugin.dispose?.()
	})
	it("waits while active, sends on departure or at 30 seconds, and unknown sends at 10", async () => {
		let active: boolean | undefined = true
		const { emit, relay, plugin } = await setup(() => active)
		await emit("question.asked", question)
		await vi.advanceTimersByTimeAsync(15000)
		expect(relay.handleEvent).not.toHaveBeenCalled()
		active = false
		await vi.advanceTimersByTimeAsync(1000)
		expect(relay.handleEvent).toHaveBeenCalledTimes(1)
		active = true
		await emit("permission.asked", { sessionID: "s", requestID: "p" })
		await vi.advanceTimersByTimeAsync(30000)
		expect(relay.handleEvent).toHaveBeenCalledTimes(2)
		active = undefined
		await emit("question.asked", { ...question, requestID: "q2" })
		await vi.advanceTimersByTimeAsync(10000)
		expect(relay.handleEvent).toHaveBeenCalledTimes(3)
		await plugin.dispose?.()
	})
	it("cancels idle on busy or user prompt and requests only on matching resolution", async () => {
		const { emit, relay, plugin } = await setup()
		await emit("session.idle", { sessionID: "s" })
		await emit("session.status", { sessionID: "s", status: { type: "busy" } })
		await emit("session.idle", { sessionID: "s" })
		await emit("message.updated", { info: { sessionID: "s", role: "user" } })
		await emit("question.asked", question)
		await emit("question.replied", { sessionID: "s", requestID: "other" })
		await emit("question.replied", { sessionID: "s", requestID: "q" })
		await vi.advanceTimersByTimeAsync(30000)
		expect(sendDesktopNotification).not.toHaveBeenCalled()
		expect(relay.handleEvent).toHaveBeenCalledTimes(2)
		await plugin.dispose?.()
	})
	it("forwards relay cancellations for resolved requests", () => {
		const client = { connect: vi.fn(), shutdown: vi.fn(), sendUpsert: vi.fn(), sendCancel: vi.fn(), sendApplyResult: vi.fn() }
		const bridge = new RelayBridge({ config: { relay: { enabled: true, url: "wss://example.test", clientToken: "x" } }, clientId: "c", sessionId: "s", opencodeClient: {} as never, relayClientFactory: () => client })
		bridge.start()
		bridge.handleEvent({ type: "permission.replied", properties: { sessionID: "s", requestID: "p" } })
		expect(client.sendCancel).toHaveBeenCalledWith({ clientId: "c", sessionId: "s", requestId: "p" })
	})
	it("sends idle at seven seconds and errors immediately", async () => {
		const { emit, plugin } = await setup()
		await emit("session.idle", { sessionID: "s" })
		await vi.advanceTimersByTimeAsync(6999)
		expect(sendDesktopNotification).not.toHaveBeenCalled()
		await emit("session.error", { sessionID: "e", message: "failure" })
		await vi.advanceTimersByTimeAsync(0)
		expect(sendDesktopNotification).toHaveBeenCalledTimes(1)
		await vi.advanceTimersByTimeAsync(1)
		expect(sendDesktopNotification).toHaveBeenCalledTimes(2)
		await plugin.dispose?.()
	})
	it("publishes V2 lifecycle notices only for eligible executions in this location", async () => {
		const publishSessionNotice = vi.fn().mockResolvedValue(undefined)
		const plugin = await createNotifyPlugin(undefined, {
			publishSessionNotice,
			presence: { isActive: id => id === "focused" },
		})({
			directory: "/project",
			client: { session: { get: async ({ path }: { path: { id: string } }) => ({
				title: "Example",
				location: { directory: path.id === "other" ? "/another-project" : "/project" },
				parentID: path.id === "child" ? "parent" : undefined,
			}) } },
		} as unknown as PluginInput)
		const emit = async (type: string, sessionID: string, id = sessionID) => plugin.event!({
			event: normalizeV2Event({ type: `session.execution.${type}`, id, data: { sessionID } }),
		} as never)
		for (const id of ["success", "focused", "busy", "other", "child"]) await emit("succeeded", id)
		await emit("started", "busy")
		await vi.advanceTimersByTimeAsync(6999)
		expect(publishSessionNotice).not.toHaveBeenCalled()

		await emit("failed", "failure", "failure-event")
		await emit("failed", "failure", "failure-event")
		await vi.advanceTimersByTimeAsync(0)
		expect(publishSessionNotice).toHaveBeenCalledExactlyOnceWith({
			eventId: "failure-event", sessionId: "failure", outcome: "failed", title: "Example",
		})
		await vi.advanceTimersByTimeAsync(1)
		expect(publishSessionNotice).toHaveBeenCalledTimes(2)
		expect(publishSessionNotice).toHaveBeenLastCalledWith({
			eventId: "success", sessionId: "success", outcome: "succeeded", title: "Example",
		})
		await plugin.event!({ event: normalizeV2Event({
			type: "notify.goal.succeeded", id: "goal:done", data: { sessionID: "s" },
		}) } as never)
		await plugin.event!({ event: normalizeV2Event({
			type: "notify.goal.succeeded", id: "goal:focused", data: { sessionID: "focused" },
		}) } as never)
		await vi.advanceTimersByTimeAsync(7000)
		expect(publishSessionNotice).toHaveBeenCalledTimes(3)
		expect(publishSessionNotice).toHaveBeenLastCalledWith({
			eventId: "goal:done", sessionId: "s", outcome: "goal_succeeded", title: "Example",
		})
		const pause = normalizeV2Event({ type: "notify.goal.paused", id: "pause-1", data: { sessionID: "focused" } })
		await plugin.event!({ event: pause } as never)
		await plugin.event!({ event: pause } as never)
		await vi.advanceTimersByTimeAsync(0)
		expect(publishSessionNotice).toHaveBeenCalledTimes(4)
		expect(publishSessionNotice).toHaveBeenLastCalledWith({
			eventId: "pause-1", sessionId: "focused", outcome: "goal_paused", title: "Example",
		})
		expect(sendDesktopNotification).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Goal paused" }))
		await plugin.dispose?.()
	})
	it("keeps rich request data across sparse repeats and cancels hook aliases", async () => {
		const { emit, relay, plugin } = await setup()
		await plugin["tool.execute.before"]!({ tool: "question", sessionID: "s", callID: "call" } as never, {} as never)
		await emit("question.asked", { ...question, tool: { callID: "call" } })
		await emit("question.asked", { sessionID: "s", requestID: "q" })
		await vi.advanceTimersByTimeAsync(10000)
		expect(relay.handleEvent).toHaveBeenCalledOnce()
		expect(relay.handleEvent).toHaveBeenCalledWith(expect.objectContaining({ properties: expect.objectContaining({ questions: question.questions }) }))
		await emit("question.replied", { sessionID: "s", requestID: "q" })
		await plugin.dispose?.()
	})
	it("cancels only the matching session and request, and cleans up on disposal", async () => {
		const { emit, relay, plugin } = await setup(() => { throw new Error("unavailable") })
		await emit("permission.asked", { sessionID: "s", requestID: "p" })
		await emit("permission.asked", { sessionID: "other", requestID: "p" })
		await emit("permission.replied", { sessionID: "s", requestID: "p" })
		await vi.advanceTimersByTimeAsync(10000)
		expect(relay.handleEvent).toHaveBeenCalledTimes(2)
		expect(sendDesktopNotification).toHaveBeenCalledTimes(1)
		await emit("question.asked", question)
		await plugin.dispose?.()
		await vi.advanceTimersByTimeAsync(30000)
		expect(relay.handleEvent).toHaveBeenCalledTimes(2)
	})
	it("suppresses idle when the session is confirmed active at its deadline", async () => {
		let active = true
		const { emit, relay, plugin } = await setup(() => active)
		await emit("session.idle", { sessionID: "s" })
		await vi.advanceTimersByTimeAsync(7000)
		active = false
		await vi.advanceTimersByTimeAsync(30000)
		expect(sendDesktopNotification).not.toHaveBeenCalled()
		expect(relay.handleEvent).not.toHaveBeenCalled()
		await plugin.dispose?.()
	})
	it("cancels a legacy permission reply and forwards its permissionID", async () => {
		const client = { connect: vi.fn(), shutdown: vi.fn(), sendUpsert: vi.fn(), sendCancel: vi.fn(), sendApplyResult: vi.fn() }
		const bridge = new RelayBridge({ config: { relay: { enabled: true, url: "wss://example.test", clientToken: "x" } }, clientId: "c", sessionId: "s", opencodeClient: {} as never, relayClientFactory: () => client })
		const plugin = await createNotifyPlugin(undefined, { relayBridge: bridge })({ client: {} } as unknown as PluginInput)
		const emit = async (type: string, properties: object) => plugin.event!({ event: { type, properties } } as never)
		await emit("permission.asked", { sessionID: "s", id: "p", permission: "bash" })
		await emit("permission.replied", { sessionID: "s", permissionID: "p" })
		await vi.advanceTimersByTimeAsync(10000)
		expect(client.sendUpsert).not.toHaveBeenCalled()
		expect(client.sendCancel).toHaveBeenCalledWith({ clientId: "c", sessionId: "s", requestId: "p" })
		expect(sendDesktopNotification).not.toHaveBeenCalled()
		await plugin.dispose?.()
	})
	it("cancels an idle desktop delivery if busy arrives while metadata is loading", async () => {
		let finish!: (value: object) => void
		const metadata = new Promise<object>(resolve => { finish = resolve })
		const plugin = await createNotifyPlugin()({ client: { session: { get: () => metadata } } } as unknown as PluginInput)
		const emit = async (type: string, properties: object) => plugin.event!({ event: { type, properties } } as never)
		await emit("session.idle", { sessionID: "s" })
		await vi.advanceTimersByTimeAsync(7000)
		await emit("session.status", { sessionID: "s", status: { type: "busy" } })
		finish({ data: {} })
		await vi.advanceTimersByTimeAsync(0)
		expect(sendDesktopNotification).not.toHaveBeenCalled()
		await plugin.dispose?.()
	})
	it("does not deliver a request to desktop if it resolves during relay delivery", async () => {
		let resolveRequest = () => {}
		const relay = { start: vi.fn(), stop: vi.fn(), handleEvent: vi.fn((event: { type?: string }) => { if (event.type === "question.asked") resolveRequest() }) }
		const plugin = await createNotifyPlugin(undefined, { relayBridge: relay })({ client: {} } as PluginInput)
		resolveRequest = () => { void plugin.event!({ event: { type: "question.replied", properties: { sessionID: "s", requestID: "q" } } } as never) }
		await plugin.event!({ event: { type: "question.asked", properties: question } } as never)
		await vi.advanceTimersByTimeAsync(10000)
		expect(relay.handleEvent).toHaveBeenCalledTimes(2)
		expect(sendDesktopNotification).not.toHaveBeenCalled()
		await plugin.dispose?.()
	})
	it("uses configured delays for both channels and the active deadline", async () => {
		const relay = { start: vi.fn(), stop: vi.fn(), handleEvent: vi.fn() }
		const fs = { readFile: async () => JSON.stringify({ desktop: { delays: { idleMs: 50, requestMs: 100, activeMaxMs: 250 } } }) } as FsAbstraction
		const config = await loadConfig({ fs, os: { homedir: () => "/home/test" } })
		const plugin = await createNotifyPlugin(config.desktop, { relayBridge: relay, presence: { isActive: id => id === "active" } })({ client: { session: { get: async () => ({ data: {} }) } } } as unknown as PluginInput)
		const emit = async (type: string, properties: object) => plugin.event!({ event: { type, properties } } as never)
		await emit("session.idle", { sessionID: "s" })
		await emit("permission.asked", { sessionID: "active", requestID: "p" })
		await vi.advanceTimersByTimeAsync(49)
		expect(relay.handleEvent).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(1)
		expect(sendDesktopNotification).toHaveBeenCalledTimes(1)
		await vi.advanceTimersByTimeAsync(199)
		expect(relay.handleEvent).toHaveBeenCalledTimes(1)
		await vi.advanceTimersByTimeAsync(1)
		expect(relay.handleEvent).toHaveBeenCalledTimes(2)
		await plugin.dispose?.()
	})
})

describe("smart delivery", () => {
	beforeEach(() => {
		vi.useFakeTimers()
		vi.mocked(sendDesktopNotification).mockReset().mockResolvedValue(true)
	})
	afterEach(() => { vi.useRealTimers() })

	async function setup(initial: DesktopPresence, focused = false) {
		let presence = initial
		const inbox = new NotificationInbox()
		const relay = { start: vi.fn(), stop: vi.fn(), handleEvent: vi.fn(), offerRequest: vi.fn().mockReturnValue(true) }
		const publishSessionNotice = vi.fn<(notice: SessionNotice) => Promise<void | "unavailable">>().mockResolvedValue(undefined)
		const plugin = await createNotifyPlugin(undefined, {
			relayBridge: relay,
			publishSessionNotice,
			presence: { isActive: () => focused },
			smartDelivery: { inbox, desktopPresence: async () => presence },
		})({
			directory: "/project",
			client: { session: { get: async () => ({ title: "Example", location: { directory: "/project" } }) } },
		} as unknown as PluginInput)
		const emit = (type: string, properties: object) => plugin.event!({ event: { type, properties } } as never)
		const complete = (eventId = "done") => emit("session.idle", { sessionID: "s", sessionNoticeId: eventId })
		const ask = (requestID = "q") => emit("question.asked", { sessionID: "s", requestID, question: "What next?" })
		const answer = (requestID = "q") => emit("question.replied", { sessionID: "s", requestID })
		return { plugin, inbox, relay, publishSessionNotice, complete, ask, answer, move: (next: DesktopPresence) => { presence = next } }
	}

	it("sends a completion straight to Telegram when the screen is locked, even if the session is focused", async () => {
		const { complete, publishSessionNotice, plugin } = await setup("away", true)
		await complete()
		await vi.advanceTimersByTimeAsync(7000)
		expect(publishSessionNotice).toHaveBeenCalledExactlyOnceWith({ eventId: "done", sessionId: "s", outcome: "succeeded", title: "Example" })
		expect(sendDesktopNotification).not.toHaveBeenCalled()
		await plugin.dispose?.()
	})

	it("shows a completion locally when presence is unknown and never escalates just because it was ignored", async () => {
		const { complete, publishSessionNotice, inbox, plugin } = await setup("unknown")
		await complete()
		await vi.advanceTimersByTimeAsync(60_000)
		expect(sendDesktopNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: expect.stringContaining("/notifications") }))
		expect(publishSessionNotice).not.toHaveBeenCalled()
		expect(await inbox.act(inbox.list()[0]!.id, "seen")).toBe(true)
		expect(inbox.list()).toEqual([])
		await plugin.dispose?.()
	})

	it("keeps focused completions available to snooze and uses current presence at the deadline", async () => {
		const { complete, publishSessionNotice, inbox, move, plugin } = await setup("present", true)
		await complete()
		await vi.advanceTimersByTimeAsync(7000)
		expect(sendDesktopNotification).not.toHaveBeenCalled()
		expect(await inbox.act(inbox.list()[0]!.id, "later")).toBe(true)
		expect(await inbox.act(inbox.list()[0]!.id, "later")).toBe(false)
		move("away")
		await vi.advanceTimersByTimeAsync(3_599_999)
		expect(publishSessionNotice).not.toHaveBeenCalled()
		await vi.advanceTimersByTimeAsync(1)
		expect(publishSessionNotice).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
			eventId: expect.stringMatching(/^reminder:/), sessionId: "s", reminder: true,
		}))
		expect(sendDesktopNotification).not.toHaveBeenCalled()
		expect(inbox.list()).toEqual([])
		await plugin.dispose?.()
	})

	it("cancels a snoozed completion when it is marked seen", async () => {
		const { complete, publishSessionNotice, inbox, move, plugin } = await setup("present")
		await complete()
		await vi.advanceTimersByTimeAsync(7000)
		const id = inbox.list()[0]!.id
		expect(await inbox.act(id, "later")).toBe(true)
		expect(await inbox.act(id, "seen")).toBe(true)
		move("headless")
		await vi.advanceTimersByTimeAsync(3_600_000)
		expect(publishSessionNotice).not.toHaveBeenCalled()
		expect(sendDesktopNotification).toHaveBeenCalledOnce()
		await plugin.dispose?.()
	})

	it("falls back to desktop when the relay has no completion channel", async () => {
		const { complete, publishSessionNotice, plugin } = await setup("away")
		publishSessionNotice.mockResolvedValue("unavailable")
		await complete()
		await vi.advanceTimersByTimeAsync(7000)
		expect(sendDesktopNotification).toHaveBeenCalledOnce()
		await plugin.dispose?.()
	})

	it("gives a blocking question time to be answered locally and only escalates an unresolved one", async () => {
		const { ask, answer, relay, plugin } = await setup("present")
		await ask("answered")
		await ask("unanswered")
		await vi.advanceTimersByTimeAsync(10_000)
		expect(sendDesktopNotification).toHaveBeenCalledTimes(2)
		expect(relay.offerRequest).not.toHaveBeenCalled()
		await answer("answered")
		await vi.advanceTimersByTimeAsync(20_000)
		expect(relay.offerRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
			properties: expect.objectContaining({ requestID: "unanswered" }),
		}))
		await plugin.dispose?.()
	})

	it("routes an away request to Telegram without waiting for a local response", async () => {
		const { ask, relay, plugin } = await setup("away", true)
		await ask()
		await vi.advanceTimersByTimeAsync(0)
		expect(relay.offerRequest).toHaveBeenCalledOnce()
		await vi.advanceTimersByTimeAsync(30_000)
		expect(relay.offerRequest).toHaveBeenCalledOnce()
		expect(sendDesktopNotification).not.toHaveBeenCalled()
		await plugin.dispose?.()
	})

	it("postpones request escalation and cancels the reminder upon a local reply", async () => {
		const { ask, answer, inbox, relay, move, plugin } = await setup("present", true)
		await ask()
		await vi.advanceTimersByTimeAsync(10_000)
		const id = inbox.list()[0]!.id
		expect(await inbox.act(id, "seen")).toBe(false)
		expect(await inbox.act(id, "later")).toBe(true)
		move("away")
		await vi.advanceTimersByTimeAsync(30_000)
		expect(relay.offerRequest).not.toHaveBeenCalled()
		await answer()
		await vi.advanceTimersByTimeAsync(3_600_000)
		expect(relay.offerRequest).not.toHaveBeenCalled()
		expect(sendDesktopNotification).not.toHaveBeenCalled()
		expect(inbox.list()).toEqual([])
		await plugin.dispose?.()
	})

	it("uses the same inbox actions from a desktop banner as from the TUI", async () => {
		const { ask, answer, complete, inbox, move, publishSessionNotice, relay, plugin } = await setup("present")
		await complete()
		await ask()
		await vi.advanceTimersByTimeAsync(10_000)
		const [completion, request] = vi.mocked(sendDesktopNotification).mock.calls.map(([notice]) => notice.actions!)
		expect(completion?.request).toBe(false)
		expect(await completion?.invoke("seen")).toBe(true)
		expect(completion?.signal.aborted).toBe(true)
		expect(request?.request).toBe(true)
		expect(await request?.invoke("later")).toBe(true)
		expect(request?.signal.aborted).toBe(true)
		expect(inbox.list()[0]?.dueAt).toBeGreaterThan(Date.now())
		move("away")
		await vi.advanceTimersByTimeAsync(30_000)
		expect(relay.offerRequest).not.toHaveBeenCalled()
		await answer()
		await vi.advanceTimersByTimeAsync(3_600_000)
		expect(inbox.list()).toEqual([])
		expect(relay.offerRequest).not.toHaveBeenCalled()
		expect(publishSessionNotice).not.toHaveBeenCalled()
		await plugin.dispose?.()
	})

	it("reminds locally without automatically escalating a snoozed request a second time", async () => {
		const { ask, inbox, relay, plugin } = await setup("unknown", true)
		await ask()
		await vi.advanceTimersByTimeAsync(10_000)
		expect(await inbox.act(inbox.list()[0]!.id, "later")).toBe(true)
		await vi.advanceTimersByTimeAsync(3_630_000)
		expect(sendDesktopNotification).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: "Reminder: Need answer" }))
		expect(relay.offerRequest).not.toHaveBeenCalled()
		await plugin.dispose?.()
	})
})
