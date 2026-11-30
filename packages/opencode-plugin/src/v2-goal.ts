import type { Plugin } from "@opencode/plugin"

type GoalStatus = "active" | "paused" | "complete"

interface Goal {
	id: string
	status: GoalStatus
}

const goalChanged = "rpc.opencode.goal.changed"
const goalSchema = {
	type: "object",
	properties: {
		id: { type: "string" },
		status: { type: "string", enum: ["active", "paused", "complete"] },
	},
	required: ["id", "status"],
} as const
const goalRpc = {
	id: "opencode.goal",
	methods: {
		get: {
			input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] },
			output: { anyOf: [goalSchema, { type: "null" }] },
		},
	},
	events: {},
} as const

function goalState(value: unknown): Goal | undefined {
	if (!value || typeof value !== "object") return
	const { id, status } = value as Partial<Goal>
	if (typeof id !== "string" || !id) return
	if (status === "active" || status === "paused" || status === "complete") return { id, status }
}

export function trackV2Goals(ctx: Plugin.Context, signal: AbortSignal) {
	const goalExecutions = new Map<string, boolean>()
	async function currentGoal(sessionID: string): Promise<Goal | undefined> {
		try {
			return goalState(await ctx.rpc(goalRpc).get({ sessionID }, { signal }))
		} catch {
			// Older OpenCode versions do not register the built-in goal RPC.
			return undefined
		}
	}

	return async (event: { id?: string; type: string; data: unknown }) => {
		if (event.type !== goalChanged && !event.type.startsWith("session.execution.") && event.type !== "session.deleted") return event
		const { sessionID, goal: rawGoal } = (event.data ?? {}) as { sessionID?: unknown; goal?: unknown }
		if (typeof sessionID !== "string" || !sessionID) return event

		if (event.type === goalChanged) {
			const goal = goalState(rawGoal)
			if (goal && goalExecutions.has(sessionID)) goalExecutions.set(sessionID, true)
			if (goal?.status === "complete") return { type: "notify.goal.succeeded", id: `goal:${goal.id}`, data: { sessionID } }
			if (goal?.status === "paused" && event.id) return { type: "notify.goal.paused", id: event.id, data: { sessionID } }
			return
		}
		if (event.type === "session.execution.started") {
			goalExecutions.set(sessionID, (await currentGoal(sessionID))?.status === "active")
			return event
		}

		const wasGoal = goalExecutions.get(sessionID)
		goalExecutions.delete(sessionID)
		if (event.type === "session.execution.succeeded") {
			if (wasGoal) return
			const goal = await currentGoal(sessionID)
			if (goal?.status === "active" || (goal && wasGoal === undefined)) return
		}
		// Native execution failure is terminal. Model retries are separate events.
		return event
	}
}
