import type { Plugin } from "@opencode/plugin"
import type { PluginInput } from "@opencode-ai/plugin"
import type { OpenCodeClient } from "@opencode/client"
import { createOpenCodeNotifyPlugin } from "./runtime.js"
import { discoverOwnFormApi } from "./v2-service.js"
import { trackV2Goals } from "./v2-goal.js"
import { PresenceBroker } from "./presence.js"
import { presenceRpc } from "./presence-rpc.js"
import { desktopPresence } from "./desktop-presence.js"
import { NotificationInbox } from "./notification-inbox.js"
import { createHash, randomBytes } from "node:crypto"
import { isAbsolute } from "node:path"

type Context = Plugin.Context

// The relay can represent one string or multiselect field. Never submit an
// incomplete or incorrectly typed answer for a more complex form.
function fieldForRelay(form: { fields: readonly { key: string; type: string; hidden?: boolean; when?: readonly unknown[] }[] }) {
	if (form.fields.length !== 1) return undefined
	const field = form.fields[0]
	if (!field || field.hidden || field.when?.length || !["string", "multiselect"].includes(field.type)) return undefined
	return field
}

export function normalizeV2Event(event: { id?: string; type: string; data: unknown }, canReplyToForms = false): { type: string; properties: unknown } | undefined {
	const data = event.data as Record<string, unknown>
	if (!data || typeof data !== "object") return
	if (event.type === "form.created") {
		const form = data.form as { id?: unknown; sessionID?: unknown; title?: unknown; fields: Array<{ key: string; type: string; hidden?: boolean; when?: unknown[]; title?: string; description?: string; options?: unknown[] }> } | undefined
		if (!form || !Array.isArray(form.fields)) return
		const field = fieldForRelay(form)
		const detail = form.fields[0]
		const question = detail?.description ?? detail?.title ?? form.title
		// Protocol v1 requires at least one option. Do not invent an "OK"
		// choice for a free-text field: selecting it would submit false data.
		return { type: "question.asked", properties: { id: form.id, sessionID: form.sessionID, question, ...(canReplyToForms && field && detail && Array.isArray(detail.options) && detail.options.length > 0 ? { questions: [{ question, options: detail.options, multiSelect: field.type === "multiselect" }] } : {}) } }
	}
	if (event.type === "form.replied" || event.type === "form.cancelled") return { type: "question.replied", properties: data }
	if (event.type === "permission.asked") return { type: "permission.v2.asked", properties: data }
	if (event.type === "notify.goal.paused") return { type: "goal.paused", properties: { ...data, sessionNoticeId: event.id } }
	if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed" || event.type === "notify.goal.succeeded") {
		return {
			type: event.type === "session.execution.failed" ? "session.error" : "session.idle",
			properties: { ...data, sessionNoticeId: event.id, goalCompleted: event.type === "notify.goal.succeeded" },
		}
	}
	if (event.type === "session.execution.started") return { type: "session.status", properties: { ...data, status: { type: "busy" } } }
	return { type: event.type, properties: data }
}

/** Adapt the V2 domain client to the V1 notification engine and relay bridge. */
export function v2Input(ctx: Context, resolveFormApi?: () => Promise<OpenCodeClient["session"]["form"] | undefined>): PluginInput {
	const directFormApi = (ctx.session as unknown as { form?: OpenCodeClient["session"]["form"] }).form
	const getFormApi = async () => directFormApi ?? await resolveFormApi?.()
	const client = {
		session: { get: ({ path }: { path: { id: string } }) => ctx.session.get({ sessionID: path.id }) },
		tui: { showToast: async () => {} },
		v2: { session: {
			question: {
				reply: async ({ sessionID, requestID, questionV2Reply }: { sessionID: string; requestID: string; questionV2Reply: { answers: { answer: string }[] } }) => {
					const formApi = await getFormApi()
					if (!formApi) throw new Error("Session forms are unavailable in the server plugin API")
					const form = await formApi.get({ sessionID, formID: requestID })
					const field = fieldForRelay(form)
					if (!field || (field.type === "string" && questionV2Reply.answers.length !== 1)) throw new Error("Unsupported form")
					const values = questionV2Reply.answers.map(item => item.answer)
					await formApi.reply({ sessionID, formID: requestID, answer: { [field.key]: field.type === "multiselect" ? values : values[0]! } })
					return {}
				},
				reject: async ({ sessionID, requestID }: { sessionID: string; requestID: string }) => { const formApi = await getFormApi(); if (!formApi) throw new Error("Session forms are unavailable in the server plugin API"); await formApi.cancel({ sessionID, formID: requestID }); return {} },
			},
			permission: { reply: async ({ sessionID, requestID, reply, message }: { sessionID: string; requestID: string; reply: "once" | "always" | "reject"; message?: string }) => { await ctx.permission.reply({ sessionID, requestID, decision: reply, message }); return {} } },
		} },
	}
	return { client, directory: ctx.location.directory } as unknown as PluginInput
}

export const v2Plugin = {
	id: "@nomli/opencode-notify",
	async setup(ctx) {
		const resolveFormApi = () => discoverOwnFormApi(ctx.app.version)
		const locationKey = createHash("sha256").update(ctx.location.directory).digest("hex")
		const inbox = new NotificationInbox(ctx.storage, `reminders/${locationKey}/`)
		let broker: PresenceBroker | undefined
		try {
			const token = randomBytes(32).toString("base64url")
			const socketPath = typeof ctx.options?.socketPath === "string" ? ctx.options.socketPath : undefined
			if (socketPath !== undefined && !isAbsolute(socketPath)) throw new Error("Presence socket must be absolute")
			broker = await PresenceBroker.start({ socketPath, token })
			const path = broker.socketPath
			await ctx.rpc.register(presenceRpc, {
				get: async () => ({ socketPath: path, token }),
				notifications: async () => ({ notices: inbox.list() }),
				act: async input => {
					const { id, action } = input as { id: string; action: "seen" | "later" }
					return { accepted: await inbox.act(id, action) }
				},
			})
		} catch {
			await broker?.close().catch(() => {})
			broker = undefined
		}
		let hooks: Awaited<ReturnType<ReturnType<typeof createOpenCodeNotifyPlugin>>>
		try {
			const presence = broker
			hooks = await createOpenCodeNotifyPlugin({
				presence: presence ? { isActive: sessionID => presence.status(sessionID) === "focused" } : undefined,
				smartDelivery: {
					desktopPresence: () => desktopPresence(presence?.hasLocalTui() === true),
					inbox: presence ? inbox : undefined,
				},
			})(v2Input(ctx, resolveFormApi))
		} catch (error) { await broker?.close(); throw error }
		const controller = new AbortController()
		const trackGoal = trackV2Goals(ctx, controller.signal)
		void (async () => {
			try {
				for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
					const canReply = event.type === "form.created" && Boolean(await resolveFormApi())
					const filtered = await trackGoal(event)
					if (controller.signal.aborted) return
					const normalized = filtered && normalizeV2Event(filtered, canReply)
					if (normalized) await hooks.event?.({ event: normalized as never })
				}
			} catch (error) {
				if (!controller.signal.aborted) console.warn("OpenCode Notify event stream failed:", error)
			}
		})()
		return async () => { controller.abort(); try { await hooks.dispose?.() } finally { await broker?.close() } }
	},
} satisfies Plugin.Plugin
