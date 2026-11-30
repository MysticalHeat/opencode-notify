import { beforeEach, describe, expect, it, vi } from "vitest"

const fixtures = vi.hoisted(() => ({
	stat: vi.fn(), read: vi.fn(), discover: vi.fn(), headers: vi.fn(), make: vi.fn(),
}))
vi.mock("node:fs/promises", () => ({ lstat: fixtures.stat, readFile: fixtures.read }))
vi.mock("@opencode/client/service", () => ({ fallback: () => "/isolated/service.json", Service: { discover: fixtures.discover, headers: fixtures.headers } }))
vi.mock("@opencode/client", () => ({ OpenCode: { make: fixtures.make } }))
const { discoverOwnFormApi } = await import("../src/v2-service.js")

describe("v2 own-service discovery", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		fixtures.stat.mockResolvedValue({ isFile: () => true, mode: 0o600, uid: process.getuid?.() })
		fixtures.read.mockResolvedValue(JSON.stringify({ id: "instance", pid: process.pid, url: "http://127.0.0.1:4567" }))
		fixtures.discover.mockResolvedValue({ url: "http://127.0.0.1:4567" })
		fixtures.headers.mockReturnValue({ authorization: "fake" })
		fixtures.make.mockReturnValue({ session: { form: { marker: true } } })
	})
	it("uses the supported service headers for the current process", async () => {
		expect(await discoverOwnFormApi("2.3.0")).toEqual({ marker: true })
		expect(fixtures.discover).toHaveBeenCalledWith({ file: "/isolated/service.json", version: "2.3.0" })
		expect(fixtures.make).toHaveBeenCalledWith({ baseUrl: "http://127.0.0.1:4567", headers: { authorization: "fake" } })
	})
	it("never connects to another process or an insecure registration", async () => {
		fixtures.read.mockResolvedValue(JSON.stringify({ id: "other", pid: process.pid + 1, url: "http://127.0.0.1:4567" }))
		expect(await discoverOwnFormApi("2.3.0")).toBeUndefined()
		expect(fixtures.discover).not.toHaveBeenCalled()
		fixtures.stat.mockResolvedValue({ isFile: () => true, mode: 0o644, uid: process.getuid?.() })
		expect(await discoverOwnFormApi("2.3.0")).toBeUndefined()
	})
	it("rejects registration changes and non-loopback endpoints", async () => {
		fixtures.read.mockResolvedValueOnce(JSON.stringify({ id: "first", pid: process.pid, url: "http://127.0.0.1:4567" })).mockResolvedValueOnce(JSON.stringify({ id: "second", pid: process.pid, url: "http://127.0.0.1:4567" }))
		expect(await discoverOwnFormApi("2.3.0")).toBeUndefined()
		fixtures.read.mockResolvedValue(JSON.stringify({ id: "instance", pid: process.pid, url: "http://example.com:4567" }))
		expect(await discoverOwnFormApi("2.3.0")).toBeUndefined()
		expect(fixtures.make).not.toHaveBeenCalled()
	})
})
