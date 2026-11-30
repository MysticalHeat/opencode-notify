import { describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"
import { applyPermission, applyQuestion, rejectQuestion } from "../src/opencode-client.js"
import { eventToCancel, eventToUpsert } from "../src/events.js"
import { normalizeV2Event, v2Input } from "../src/v2.js"
import { trackV2Goals } from "../src/v2-goal.js"

function context(form?: object) {
	return {
		location: { directory: "/test" },
		session: { get: vi.fn().mockResolvedValue({ title: "Example" }), ...(form ? { form } : {}) },
		permission: { reply: vi.fn().mockResolvedValue(undefined) },
	} as unknown as Plugin.Context
}

describe("OpenCode 2 compatibility", () => {
	it("uses the native event ID for each pause, so a resumed goal can pause again", async () => {
		const track = trackV2Goals(context(), new AbortController().signal)
		const changed = (id: string, status: string) => track({
			id,
			type: "rpc.opencode.goal.changed",
			data: { sessionID: "s1", goal: { id: "g1", status } },
		})
		for (const id of ["pause-1", "pause-2"]) {
			expect(await changed(`resume-${id}`, "active")).toBeUndefined()
			const paused = await changed(id, "paused")
			expect(normalizeV2Event(paused!)).toEqual({
				type: "goal.paused", properties: { sessionID: "s1", sessionNoticeId: id },
			})
		}
	})

	it("suppresses goal executions and emits completion only on the explicit goal transition", async () => {
		const get = vi.fn().mockResolvedValue(null)
		const track = trackV2Goals({ rpc: () => ({ get }) } as unknown as Plugin.Context, new AbortController().signal)
		const execution = (outcome: string) => ({ type: `session.execution.${outcome}`, data: { sessionID: "s1" } })
		const setGoal = (status: string) => {
			const goal = { id: "g1", status }
			get.mockResolvedValue(goal)
			return track({ type: "rpc.opencode.goal.changed", data: { sessionID: "s1", goal } })
		}
		await track(execution("started"))
		await setGoal("active")
		expect(await track(execution("succeeded"))).toBeUndefined()

		await track(execution("started"))
		const done = await setGoal("complete")
		expect(normalizeV2Event(done!)).toEqual({
			type: "session.idle", properties: { sessionID: "s1", sessionNoticeId: "goal:g1", goalCompleted: true },
		})
		expect(await track(execution("succeeded"))).toBeUndefined()

		await track(execution("started"))
		expect(await track(execution("succeeded"))).toEqual(execution("succeeded"))
	})

	it("translates permission events and decisions without changing the relay payload", async () => {
		const asked = normalizeV2Event({ type: "permission.asked", data: { id: "p1", sessionID: "s1", action: "bash", resources: ["git status"] } })!
		expect(eventToUpsert(asked, "c1")).toMatchObject({ requestId: "p1", sessionId: "s1", permission: { action: "bash", patterns: ["git status"] } })
		const ctx = context()
		const client = v2Input(ctx).client as never
		expect(await applyPermission({ sessionID: "s1", requestID: "p1", reply: "always", client })).toBe("applied")
		expect(ctx.permission.reply).toHaveBeenCalledWith({ sessionID: "s1", requestID: "p1", decision: "always", message: undefined })
		const replied = normalizeV2Event({ type: "permission.replied", data: { sessionID: "s1", requestID: "p1", reply: "always" } })!
		expect(eventToCancel(replied, "c1")).toMatchObject({ requestId: "p1", sessionId: "s1" })
	})

	it("reports forms locally without advertising unanswerable forms to the relay", () => {
		const created = normalizeV2Event({ type: "form.created", data: { form: { id: "f1", sessionID: "s1", title: "Choose", fields: [{ key: "choice", type: "string", title: "Pick one" }] } } })!
		expect(created).toMatchObject({ type: "question.asked", properties: { id: "f1", sessionID: "s1", question: "Pick one" } })
		expect(eventToUpsert(created, "c1")).toBeNull()
		expect(eventToCancel(normalizeV2Event({ type: "form.cancelled", data: { id: "f1", sessionID: "s1" } })!, "c1")).toMatchObject({ requestId: "f1" })
		const freeText = normalizeV2Event({ type: "form.created", data: { form: { id: "f2", sessionID: "s1", title: "Type an answer", fields: [{ key: "answer", type: "string" }] } } }, true)!
		expect(eventToUpsert(freeText, "c1")).toBeNull()
	})

	it("uses typed form answers if a future server context exposes the form domain", async () => {
		const form = { get: vi.fn().mockResolvedValue({ fields: [{ key: "choices", type: "multiselect" }] }), reply: vi.fn().mockResolvedValue(undefined), cancel: vi.fn().mockResolvedValue(undefined) }
		const client = v2Input(context(form)).client as never
		expect(await applyQuestion({ client, sessionID: "s", requestID: "f", answers: [{ label: "A", value: "a" }, { label: "B", value: "b" }] })).toBe("applied")
		expect(form.reply).toHaveBeenCalledWith({ sessionID: "s", formID: "f", answer: { choices: ["a", "b"] } })
		expect(await rejectQuestion({ client, sessionID: "s", requestID: "f" })).toBe("applied")
		expect(form.cancel).toHaveBeenCalledWith({ sessionID: "s", formID: "f" })
		form.get.mockResolvedValue({ fields: [{ key: "a", type: "string" }, { key: "b", type: "string" }] })
		expect(await applyQuestion({ client, sessionID: "s", requestID: "f", answers: [{ label: "A", value: "a" }] })).toBe("failed")
	})
})
