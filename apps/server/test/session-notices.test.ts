import Database from "better-sqlite3";
import { Api, GrammyError } from "grammy";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_NOTICE_PATH } from "@repo/protocol";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { createRepository } from "../src/db/repository.js";
import { createPairingService } from "../src/pairing/service.js";
import { createBotAdapter } from "../src/telegram/bot.js";

const channelId = -1001234567890;
const notice = { eventId: "event-1", sessionId: "s1", outcome: "succeeded", title: "Example <title>" };
let db: Database.Database;
let app: Awaited<ReturnType<typeof createApp>>;

beforeEach(async () => {
  db = new Database(":memory:");
  runMigrations(db);
  const repo = createRepository(db);
  repo.createClient("paired-token");
  const pairingService = createPairingService(repo, 123);
  app = await createApp({
    db,
    repo,
    config: { tokenAuth: true, heartbeatIntervalMs: 1000, heartbeatTimeoutMs: 3000, maxMessageBytes: 65536, loggingLevel: "silent" },
    botAdapter: createBotAdapter("fake-bot-token", 123, repo, pairingService, channelId),
  });
});

afterEach(async () => {
  await app.close();
  db.close();
  vi.restoreAllMocks();
});

function post(payload: object = notice, token = "paired-token") {
  return app.inject({ method: "POST", url: SESSION_NOTICE_PATH, headers: { authorization: `Bearer ${token}` }, payload });
}

describe("session notices", () => {
  it("authenticates clients and deduplicates channel posts, including concurrent delivery", async () => {
    const send = vi.spyOn(Api.prototype, "sendMessage").mockImplementation(async () => ({} as never));
    expect((await post(notice, "wrong-token")).statusCode).toBe(401);
    expect((await post({ ...notice, outcome: "interrupted" })).statusCode).toBe(400);
    const replies = await Promise.all([post(), post()]);
    expect(replies.map(reply => reply.statusCode)).toEqual([204, 204]);
    expect((await post()).statusCode).toBe(204);
    expect(send).toHaveBeenCalledExactlyOnceWith(channelId, "✅ Finished\nSession: Example <title>", {
      link_preview_options: { is_disabled: true },
    });
    expect((await post({ ...notice, eventId: "event-2", outcome: "failed" })).statusCode).toBe(204);
    expect(send).toHaveBeenLastCalledWith(channelId, "❌ Failed\nSession: Example <title>", expect.any(Object));
    const goal = { ...notice, eventId: "goal:goal-1", outcome: "goal_succeeded" };
    expect((await post(goal)).statusCode).toBe(204);
    expect((await post(goal)).statusCode).toBe(204);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenLastCalledWith(channelId, "🎯 Цель достигнута\nSession: Example <title>", expect.any(Object));
    const pause = { ...notice, eventId: "pause-1", outcome: "goal_paused" };
    expect((await post(pause)).statusCode).toBe(204);
    expect((await post(pause)).statusCode).toBe(204);
    expect((await post({ ...pause, eventId: "pause-2" })).statusCode).toBe(204);
    expect(send).toHaveBeenCalledTimes(5);
    expect(send).toHaveBeenLastCalledWith(channelId, "⏸ Цель на паузе\nSession: Example <title>", expect.any(Object));
  });

  it("allows retry after a definitive Telegram rejection, but not after ambiguous delivery", async () => {
    const send = vi.spyOn(Api.prototype, "sendMessage")
      .mockRejectedValueOnce(new GrammyError("Not sent", { ok: false, error_code: 429, description: "Rate limited" }, "sendMessage", {}))
      .mockResolvedValueOnce({} as never)
      .mockRejectedValueOnce(new Error("Connection lost"));
    expect((await post()).statusCode).toBe(502);
    expect((await post()).statusCode).toBe(204);
    const another = { ...notice, eventId: "event-2" };
    expect((await post(another)).statusCode).toBe(502);
    expect((await post(another)).statusCode).toBe(204);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("labels a reminder and deduplicates it independently of the original", async () => {
    const send = vi.spyOn(Api.prototype, "sendMessage").mockResolvedValue({} as never);
    expect((await post()).statusCode).toBe(204);
    const reminder = { ...notice, eventId: "reminder-1", reminder: true };
    expect((await post(reminder)).statusCode).toBe(204);
    expect((await post(reminder)).statusCode).toBe(204);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenLastCalledWith(channelId, "Reminder: ✅ Finished\nSession: Example <title>", expect.any(Object));
  });
});
