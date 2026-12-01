import { afterAll, describe, expect, it } from "vitest"
import { spawn, execFileSync, type ChildProcess } from "node:child_process"
import { mkdtemp, mkdir, writeFile, cp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:https"
import { createServer as createTcpServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { WebSocketServer, type WebSocket } from "ws"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { EventEmitter } from "node:events"
import { pathToFileURL } from "node:url"
import { presenceRpc } from "../src/presence-rpc.js"
import type { InboxNotice } from "../src/notification-inbox.js"

const binary = process.env.OPENCODE_V2_TEST_BINARY
const built = process.env.OPENCODE_V2_TEST_DIST
const standalone = process.env.OPENCODE_V2_TEST_STANDALONE === "1"
const automaticPresence = process.env.OPENCODE_V2_TEST_AUTO_PRESENCE === "1"
let root = ""
let child: ChildProcess | undefined
let wss: WebSocketServer | undefined
let relay: ReturnType<typeof createServer> | undefined

afterAll(async () => {
	child?.kill("SIGTERM")
	if (child && child.exitCode === null && child.signalCode === null) await Promise.race([new Promise<void>(r => child!.once("exit", () => r())), new Promise<void>(r => setTimeout(r, 3000))])
	if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
	for (const socket of wss?.clients ?? []) socket.terminate()
	await new Promise<void>(r => wss ? wss.close(() => r()) : r())
	await new Promise<void>(r => relay ? relay.close(() => r()) : r())
	if (root) await rm(root, { recursive: true, force: true })
})

describe.skipIf(!binary || !built)("isolated OpenCode v2 host", () => {
	it("loads the built package and exercises presence and relay against the server", async () => {
		root = await mkdtemp(join(tmpdir(), "notify-v2-host-"))
		const home = join(root, "home"), project = join(root, "project"), packageSource = join(root, "package-source"), consumer = join(root, "consumer")
		await Promise.all([mkdir(join(home, ".config", "opencode"), { recursive: true }), mkdir(project), mkdir(packageSource), mkdir(consumer)])
		await cp(built!, join(packageSource, "dist"), { recursive: true })
		await cp(resolve("package.json"), join(packageSource, "package.json"))
		const npmEnv = { PATH: process.env.PATH, HOME: home, npm_config_cache: join(root, "npm-cache") }
		const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", root], { cwd: packageSource, env: npmEnv, encoding: "utf8" })) as Array<{ filename: string }>
		await writeFile(join(consumer, "package.json"), JSON.stringify({ name: "isolated-consumer", private: true }))
		execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--legacy-peer-deps", join(root, packed[0]!.filename)], { cwd: consumer, env: npmEnv, stdio: "pipe", timeout: 120_000 })
		const pkg = join(consumer, "node_modules", "@nomli", "opencode-notify")
		const key = join(root, "key.pem"), cert = join(root, "cert.pem")
		execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" })
		relay = createServer({ key: await readFile(key), cert: await readFile(cert) })
		wss = new WebSocketServer({ server: relay })
		const messages: Array<Record<string, unknown>> = []
		let socket: WebSocket | undefined
		wss.on("connection", ws => {
			socket = ws
			ws.on("message", data => {
				const msg = JSON.parse(data.toString()) as Record<string, unknown>
				messages.push(msg)
				if (msg.type === "auth") ws.send(JSON.stringify({ protocolVersion: 1, messageId: "pair-1", type: "pairing", sentAt: new Date().toISOString(), payload: { clientId: "test-client", sessionId: "test-connection", paired: true } }))
			})
		})
		await new Promise<void>(r => relay!.listen(0, "127.0.0.1", r))
		const address = relay.address()
		if (!address || typeof address === "string") throw new Error("No relay address")
		await writeFile(join(home, ".config", "opencode", "opencode-notify.json"), JSON.stringify({ version: 1, relay: { enabled: true, url: `wss://127.0.0.1:${address.port}`, clientId: "test-client", clientToken: "test-token" }, desktop: { delays: { requestMs: 0, idleMs: 0, activeMaxMs: 5000 } } }), { mode: 0o600 })
		const presenceDir = join(root, "presence")
		await mkdir(presenceDir, { mode: 0o700 })
		const presenceSocket = join(presenceDir, "notify.sock")
		let standaloneUrl: string | undefined
		if (standalone) {
			const reservation = createTcpServer()
			await new Promise<void>(r => reservation.listen(0, "127.0.0.1", r))
			const reserved = reservation.address()
			if (!reserved || typeof reserved === "string") throw new Error("No standalone port")
			standaloneUrl = `http://127.0.0.1:${reserved.port}`
			await new Promise<void>(r => reservation.close(() => r()))
		}
		await writeFile(join(project, "opencode.json"), JSON.stringify({ plugins: [{ package: pkg, options: automaticPresence ? {} : { socketPath: presenceSocket } }] }))
		const state = join(root, "state")
		const password = "isolated-test-password"
		const args = standalone ? ["serve", "--hostname", "127.0.0.1", "--port", new URL(standaloneUrl!).port] : ["serve", "--service", "--port", "0"]
		child = spawn(binary!, args, { cwd: project, env: { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_STATE_HOME: state, XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"), PATH: process.env.PATH, TMPDIR: tmpdir(), NODE_EXTRA_CA_CERTS: cert, NO_PROXY: "*", ...(standalone ? { OPENCODE_PASSWORD: password } : {}) }, stdio: ["ignore", "pipe", "pipe"] })
		let logs = ""
		child.stderr?.on("data", data => { logs += String(data) })
		child.stdout?.on("data", data => { logs += String(data) })
		const file = join(state, "opencode", "service.json")
		let endpoint: Awaited<ReturnType<typeof Service.discover>>
		await viWait(async () => {
			if (standaloneUrl) {
				endpoint = { url: standaloneUrl, auth: { type: "basic", username: "opencode", password } }
				try { await OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) }).server.info(); return true } catch { return false }
			}
			endpoint = await Service.discover({ file }); return Boolean(endpoint)
		}, () => logs)
		const client = OpenCode.make({ baseUrl: endpoint!.url, headers: Service.headers(endpoint!) })
		const session = await client.session.create({ location: { directory: project }, title: "Isolated test", permissions: [{ action: "bash", resource: "*", effect: "ask" }] })
		let plugins: unknown
		await viWait(async () => { plugins = await client.plugin.list({ location: { directory: project } }); return messages.some(m => m.type === "hello") }, () => logs + ` plugins: ${JSON.stringify(plugins)} messages: ${JSON.stringify(messages.map(m => m.type))}`)
		const rpcInfo = await client.rpc(presenceRpc).get({}, { location: { directory: project } }) as { socketPath: string; token: string }
		if (!automaticPresence) expect(rpcInfo.socketPath).toBe(presenceSocket)
		else expect(rpcInfo.socketPath).toMatch(/^\//)
		expect(rpcInfo.token.length).toBeGreaterThan(20)
		const tui = (await import(pathToFileURL(join(pkg, "dist", "tui.js")).href)).default
		const renderer = new EventEmitter()
		let notificationsCommand: (() => Promise<void>) | undefined
		const toastMessages: string[] = []
		const stopTui = await tui.setup({
			client, renderer, location: { directory: project }, options: automaticPresence ? {} : { socketPath: presenceSocket },
			keymap: { layer(factory: () => { commands: Array<{ id: string; run: () => Promise<void> }> }) {
				notificationsCommand = factory().commands.find(command => command.id === "nomli.notify.notifications")?.run
			} },
			ui: {
				router: { current: () => ({ type: "session", sessionID: session.id }) },
				dialog: { select: async ({ options }: { options: Array<{ value: string; description?: string }> }) => {
					return options.find(option => option.value === "later" || option.description?.includes("Active"))?.value
				} },
				toast: { show: ({ message }: { message: string }) => toastMessages.push(message) },
			},
		})
		await viWait(() => renderer.listenerCount("focus") > 0, () => logs)
		renderer.emit("focus")
		await new Promise(r => setTimeout(r, 350))
		const activeForm = await client.session.form.create({ sessionID: session.id, title: "Active", fields: [{ key: "answer", type: "string", options: [{ value: "yes", label: "Yes" }] }] })
		const rpc = client.rpc(presenceRpc)
		const rpcOptions = { location: { directory: project } }
		const list = async () => (await rpc.notifications({}, rpcOptions) as { notices: InboxNotice[] }).notices
		await viWait(async () => (await list()).some(notice => notice.request && notice.description.includes("Active")), () => logs)
		const activeNotice = (await list()).find(notice => notice.description.includes("Active"))!
		expect(await rpc.act({ id: activeNotice.id, action: "seen" }, rpcOptions)).toEqual({ accepted: false })
		expect(notificationsCommand).toBeDefined()
		await notificationsCommand?.()
		expect(toastMessages).toContain("Напомню через час")
		expect((await list()).find(notice => notice.id === activeNotice.id)?.dueAt).toBeGreaterThan(Date.now())
		const stagedPermission = standalone ? client.permission.create({ sessionID: session.id, action: "bash", resources: ["test-command"] }) : undefined
		await new Promise(r => setTimeout(r, 350))
		expect(messages.some(m => m.type === "request_upsert" && (m.payload as Record<string, unknown>).requestId === activeForm.id)).toBe(false)
		if (standalone) expect(messages.some(m => m.type === "request_upsert" && (m.payload as Record<string, unknown>).permission)).toBe(false)
		renderer.emit("blur")
		await new Promise(r => setTimeout(r, 5300))
		expect(messages.some(m => m.type === "request_upsert" && (m.payload as Record<string, unknown>).requestId === activeForm.id)).toBe(false)
		await client.session.form.cancel({ sessionID: session.id, formID: activeForm.id })
		await viWait(async () => !(await list()).some(notice => notice.id === activeNotice.id), () => logs)
		stopTui?.()
		if (!standalone) {
		const multiField = await client.session.form.create({ sessionID: session.id, title: "Two questions", fields: [{ key: "first", type: "string" }, { key: "second", type: "string" }] })
		await new Promise(r => setTimeout(r, 750))
		expect(messages.some(m => m.type === "request_upsert" && (m.payload as Record<string, unknown>).requestId === multiField.id)).toBe(false)
		await client.session.form.cancel({ sessionID: session.id, formID: multiField.id })
		const form = await client.session.form.create({ sessionID: session.id, title: "Pick", fields: [{ key: "answer", type: "string", title: "Header", description: "Pick an answer", options: [{ label: "Yes", value: "yes" }] }] })
		await viWait(() => messages.some(m => m.type === "request_upsert" && (m.payload as Record<string, unknown>).requestId === form.id), () => logs)
		const upsert = messages.find(m => m.type === "request_upsert" && (m.payload as Record<string, unknown>).requestId === form.id)!
		expect((upsert.payload as { question: { text: string } }).question.text).toBe("Pick an answer")
		socket!.send(JSON.stringify({ protocolVersion: 1, messageId: "decision-1", type: "decision", sentAt: new Date().toISOString(), payload: { requestId: form.id, clientId: "test-client", sessionId: session.id, answers: [{ label: "Yes", value: "yes" }] } }))
		await viWait(() => messages.some(m => m.type === "apply_result" && (m.payload as Record<string, unknown>).requestId === form.id && (m.payload as Record<string, unknown>).success === true), () => logs)
		const result = await client.session.form.get({ sessionID: session.id, formID: form.id })
		expect(result.state).toMatchObject({ status: "answered", answer: { answer: "yes" } })
		await viWait(() => messages.some(m => m.type === "request_cancel" && (m.payload as Record<string, unknown>).requestId === form.id), () => logs)
		const rejected = await client.session.form.create({ sessionID: session.id, title: "Cancel me", fields: [{ key: "answer", type: "string", options: [{ value: "yes", label: "Yes" }] }] })
		await viWait(() => messages.some(m => m.type === "request_upsert" && (m.payload as Record<string, unknown>).requestId === rejected.id), () => logs)
		socket!.send(JSON.stringify({ protocolVersion: 1, messageId: "decision-reject", type: "decision", sentAt: new Date().toISOString(), payload: { requestId: rejected.id, clientId: "test-client", sessionId: session.id, answers: [] } }))
		await viWait(() => messages.some(m => m.type === "apply_result" && (m.payload as Record<string, unknown>).requestId === rejected.id && (m.payload as Record<string, unknown>).success === true), () => logs)
		expect((await client.session.form.get({ sessionID: session.id, formID: rejected.id })).state.status).toBe("cancelled")
		}

		const permission = stagedPermission ?? client.permission.create({ sessionID: session.id, action: "bash", resources: ["test-command"] })
		let requestId = ""
		await viWait(() => {
			const msg = messages.find(m => m.type === "request_upsert" && (m.payload as Record<string, unknown>).permission)
			requestId = String((msg?.payload as Record<string, unknown> | undefined)?.requestId ?? "")
			return Boolean(requestId)
		}, () => logs)
		socket!.send(JSON.stringify({ protocolVersion: 1, messageId: "decision-2", type: "decision", sentAt: new Date().toISOString(), payload: { requestId, clientId: "test-client", sessionId: session.id, approved: true } }))
		await viWait(() => messages.some(m => m.type === "apply_result" && (m.payload as Record<string, unknown>).requestId === requestId && (m.payload as Record<string, unknown>).success === true), () => logs)
		expect((await permission).effect).toBe("ask")
		await viWait(() => messages.some(m => m.type === "request_cancel" && (m.payload as Record<string, unknown>).requestId === requestId), () => logs)
		expect((await client.permission.list({ sessionID: session.id })).some(item => item.id === requestId)).toBe(false)
	}, 150_000)
})

async function viWait(check: () => boolean | Promise<boolean>, logs: () => string) {
	const deadline = Date.now() + 15_000
	while (Date.now() < deadline) { if (await check()) return; await new Promise(r => setTimeout(r, 100)) }
	throw new Error(`Timed out waiting for isolated host. ${logs().slice(-4000)}`)
}
