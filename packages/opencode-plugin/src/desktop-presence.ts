import { execFile } from "node:child_process"

export type DesktopPresence = "present" | "away" | "headless" | "unknown"

const IDLE_MS = 2 * 60_000

function query(executable: string, args: string[]): Promise<string> {
	return new Promise(resolve => {
		execFile(executable, args, { timeout: 1200, maxBuffer: 512 * 1024 }, (error, stdout) => resolve(error ? "" : stdout.trim()))
	})
}

function busCall(service: string, path: string, method: string) {
	return query("gdbus", ["call", "--session", "--dest", service, "--object-path", path, "--method", method])
}

export async function desktopPresence(hasLocalTui: boolean): Promise<DesktopPresence> {
	if (process.platform === "linux") {
		const [gnomeIdle, gnomeLocked, kdeLocked] = await Promise.all([
			busCall("org.gnome.Mutter.IdleMonitor", "/org/gnome/Mutter/IdleMonitor/Core", "org.gnome.Mutter.IdleMonitor.GetIdletime"),
			busCall("org.gnome.ScreenSaver", "/org/gnome/ScreenSaver", "org.gnome.ScreenSaver.GetActive"),
			busCall("org.freedesktop.ScreenSaver", "/ScreenSaver", "org.freedesktop.ScreenSaver.GetActive"),
		])
		if ([gnomeLocked, kdeLocked].includes("(true,)")) return "away"
		const idle = /^\(uint64 (\d+),\)$/.exec(gnomeIdle)
		if (idle) return Number(idle[1]) >= IDLE_MS ? "away" : "present"
		if (!hasLocalTui && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
			// A user service may have a desktop bus without inheriting DISPLAY.
			const desktop = await busCall("org.freedesktop.Notifications", "/org/freedesktop/Notifications", "org.freedesktop.Notifications.GetServerInformation")
			if (!desktop && !gnomeLocked && !kdeLocked) return "headless"
		}
	}
	if (process.platform === "darwin") {
		const [session, hid] = await Promise.all([
			query("ioreg", ["-n", "Root", "-d", "1"]),
			query("ioreg", ["-c", "IOHIDSystem", "-d", "1"]),
		])
		if (/"CGSSessionScreenIsLocked"\s*=\s*(?:Yes|true)\b/.test(session)) return "away"
		const idle = /"HIDIdleTime"\s*=\s*(\d+)/.exec(hid)
		if (idle) return Number(idle[1]) / 1_000_000 >= IDLE_MS ? "away" : "present"
	}
	return "unknown"
}
