import { expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"

const event = vi.fn()
const dispose = vi.fn()
vi.mock("../src/runtime.js", () => ({ createOpenCodeNotifyPlugin: () => async () => ({ event, dispose }) }))

const { v2Plugin } = await import("../src/v2.js")

it("forwards the V2 stream and aborts it and the notification runtime on cleanup", async () => {
	let signal: AbortSignal | undefined
	const ctx = {
		location: { directory: "/test" },
		session: {},
		permission: {},
		event: { subscribe: ({ signal: input }: { signal: AbortSignal }) => {
			signal = input
			return (async function* () {
				yield { type: "permission.asked", data: { id: "p1", sessionID: "s1", action: "read", resources: [] } }
				await new Promise<void>(resolve => input.addEventListener("abort", () => resolve(), { once: true }))
			})()
		} },
	} as unknown as Plugin.Context
	const cleanup = await v2Plugin.setup(ctx)
	await vi.waitFor(() => expect(event).toHaveBeenCalledWith({ event: expect.objectContaining({ type: "permission.v2.asked", properties: expect.objectContaining({ id: "p1" }) }) }))
	await cleanup?.()
	expect(signal?.aborted).toBe(true)
	expect(dispose).toHaveBeenCalledOnce()
})
