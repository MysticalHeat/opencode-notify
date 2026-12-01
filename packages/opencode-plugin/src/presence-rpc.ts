// Portable JSON Schema keeps this contract loadable by both V1 and V2 packages.
export const presenceRpc = {
	id: "nomli.notify.presence",
	methods: {
		get: {
			input: { type: "object", properties: {}, additionalProperties: false },
			output: {
				type: "object",
				properties: { socketPath: { type: "string" }, token: { type: "string" } },
				required: ["socketPath", "token"],
				additionalProperties: false,
			},
		},
		notifications: {
			input: { type: "object", properties: {}, additionalProperties: false },
			output: {
				type: "object",
				properties: { notices: { type: "array", items: {
					type: "object",
					properties: { id: { type: "string" }, title: { type: "string" }, description: { type: "string" }, request: { type: "boolean" }, dueAt: { type: "number" } },
					required: ["id", "title", "description", "request"],
				} } },
				required: ["notices"],
			},
		},
		act: {
			input: {
				type: "object",
				properties: { id: { type: "string" }, action: { enum: ["seen", "later"] } },
				required: ["id", "action"],
				additionalProperties: false,
			},
			output: {
				type: "object",
				properties: { accepted: { type: "boolean" } },
				required: ["accepted"],
			},
		},
	},
	events: {},
} as const
