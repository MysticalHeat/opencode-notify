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
	},
	events: {},
} as const
