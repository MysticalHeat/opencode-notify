import { afterEach, describe, expect, it, vi } from "vitest"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"

const { execFile, notify, spawn } = vi.hoisted(() => ({ execFile: vi.fn(), notify: vi.fn(), spawn: vi.fn() }))
vi.mock("node:child_process", () => ({ execFile, spawn }))
vi.mock("node-notifier", () => ({ default: { notify } }))

import { sendDesktopNotification } from "../src/backend.js"

afterEach(() => {
	vi.unstubAllEnvs()
	vi.restoreAllMocks()
	execFile.mockReset()
	notify.mockReset()
	spawn.mockReset()
})

function actionSender() {
	vi.spyOn(process, "platform", "get").mockReturnValue("linux")
	execFile.mockImplementation((_file, _args, _options, callback) => callback(null, "()"))
	const stdin = Object.assign(new EventEmitter(), { end: vi.fn() })
	const child = Object.assign(new EventEmitter(), {
		stdin, stdout: new PassThrough(), unref: vi.fn(), kill: vi.fn(),
	})
	spawn.mockReturnValue(child)
	const controller = new AbortController()
	const invoke = vi.fn().mockResolvedValue(true)
	return { child, controller, actions: { request: false, signal: controller.signal, invoke } }
}

describe("desktop notification actions", () => {
	it("returns when the banner is posted, and dispatches exactly the clicked action", async () => {
		const { child, actions } = actionSender()
		const delivery = sendDesktopNotification({ title: "Finished", body: "<file> & result", actions })
		await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce())
		expect(spawn).toHaveBeenCalledWith("/usr/bin/python3", ["-c", expect.any(String)], expect.any(Object))
		expect(JSON.parse(child.stdin.end.mock.calls[0]![0])).toEqual({
			title: "Finished", body: "&lt;file&gt; &amp; result", actions: ["seen", "Увидел", "later", "Напомнить через час"],
		})
		child.stdout.write("2")
		child.stdout.write("7\n")
		expect(await delivery).toBe(true)
		expect(actions.invoke).not.toHaveBeenCalled()
		child.stdout.write("later\nseen\n")
		expect(actions.invoke).toHaveBeenCalledExactlyOnceWith("later")
		child.emit("close", 0)
		expect(notify).not.toHaveBeenCalled()
	})

	it("offers only postponement for a request and closes its banner on resolution", async () => {
		const { child, controller, actions } = actionSender()
		const delivery = sendDesktopNotification({ title: "Need answer", body: "Request", actions: { ...actions, request: true } })
		await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce())
		expect(JSON.parse(child.stdin.end.mock.calls[0]![0]).actions).toEqual(["later", "Напомнить через час"])
		child.stdout.write("18\n")
		expect(await delivery).toBe(true)
		controller.abort()
		child.stdout.write("later\n")
		child.emit("close", 1)
		expect(child.kill).toHaveBeenCalledOnce()
		expect(actions.invoke).not.toHaveBeenCalled()
	})

	it("falls back to a GTK banner if the action helper is not installed", async () => {
		const { child, actions } = actionSender()
		vi.stubEnv("XDG_CURRENT_DESKTOP", "ubuntu:GNOME")
		const delivery = sendDesktopNotification({ title: "Finished", body: "Details", actions })
		await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce())
		child.emit("error", new Error("ENOENT"))
		child.emit("close", -2)
		expect(await delivery).toBe(true)
		expect(execFile).toHaveBeenCalledWith("gdbus", expect.arrayContaining(["org.gtk.Notifications.AddNotification"]), expect.any(Object), expect.any(Function))
	})
})

describe("GNOME desktop notifications", () => {
	it("uses a single GTK application source without graphical session environment", async () => {
		vi.spyOn(process, "platform", "get").mockReturnValue("linux")
		vi.stubEnv("XDG_CURRENT_DESKTOP", undefined)
		execFile.mockImplementation((_file, args, _options, callback) => {
			callback(null, args.includes("org.freedesktop.Notifications.GetServerInformation")
				? "('gnome-shell', 'GNOME', '50.1', '1.2')" : "()")
		})
		notify.mockImplementation((_options, callback) => callback(null))

		expect(await sendDesktopNotification({ title: "Need answer", body: "First" })).toBe(true)
		expect(await sendDesktopNotification({ title: "Task complete", body: "Second" })).toBe(true)

		const gtkCalls = execFile.mock.calls.filter(([, args]) => args.includes("org.gtk.Notifications.AddNotification"))
		expect(gtkCalls).toHaveLength(2)
		expect(gtkCalls.map(([, args]) => args[8])).toEqual(["com.opencode.CLI", "com.opencode.CLI"])
		expect(notify).not.toHaveBeenCalled()
	})

	it.each(["('Plasma', 'KDE', '6.0', '1.2')", null])("falls back when GNOME is unavailable: %s", async (server) => {
		vi.spyOn(process, "platform", "get").mockReturnValue("linux")
		vi.stubEnv("XDG_CURRENT_DESKTOP", undefined)
		execFile.mockImplementation((_file, _args, _options, callback) => callback(server ? null : new Error("No bus"), server ?? ""))
		notify.mockImplementation((_options, callback) => callback(null))

		expect(await sendDesktopNotification({ title: "Test", body: "Body" })).toBe(true)
		expect(notify).toHaveBeenCalledOnce()
	})
})
