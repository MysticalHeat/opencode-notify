import { lstat, readFile } from "node:fs/promises"
import type { OpenCodeClient } from "@opencode/client"

type FormApi = OpenCodeClient["session"]["form"]

/** Resolve only the registered service running this plugin, never another server. */
export async function discoverOwnFormApi(version: string): Promise<FormApi | undefined> {
	try {
		const [{ Service, fallback }, { OpenCode }] = await Promise.all([import("@opencode/client/service"), import("@opencode/client")])
		const file = fallback()
		const readRegistration = async () => {
			const stat = await lstat(file)
			if (!stat.isFile() || (stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())) return
			const info: unknown = JSON.parse(await readFile(file, "utf8"))
			if (!info || typeof info !== "object") return
			const record = info as { pid?: unknown; url?: unknown; id?: unknown }
			if (record.pid !== process.pid || typeof record.url !== "string" || typeof record.id !== "string") return
			const url = new URL(record.url)
			if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return
			return { id: record.id, url: record.url }
		}
		const before = await readRegistration()
		if (!before) return
		const endpoint = await Service.discover({ file, version })
		const after = await readRegistration()
		if (!endpoint || !after || before.id !== after.id || before.url !== after.url || endpoint.url !== before.url) return
		return OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) }).session.form
	} catch {
		return undefined
	}
}
