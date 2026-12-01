import { GrammyError } from "grammy";
import type { InlineKeyboardMarkup } from "grammy/types";
import type { Repository, RequestRow } from "../db/repository.js";
import { renderPermissionKeyboard, renderQuestionKeyboard } from "./render.js";

interface NoticeApi {
  sendMessage(chatId: number, text: string, options: { parse_mode: "HTML"; reply_markup: InlineKeyboardMarkup }): Promise<{ message_id: number }>;
  editMessageText(chatId: number, messageId: number, text: string, options: { reply_markup: InlineKeyboardMarkup }): Promise<unknown>;
}

export const REQUEST_NOTICE_GRACE_MS = 3000;

export function createNoticeService(repo: Repository, api: NoticeApi, chatId: number, graceMs = REQUEST_NOTICE_GRACE_MS) {
  const waiting = new Map<string, (ready: boolean) => void>();
  let stopped = false;

  async function cancelRequest(id: string): Promise<void> {
    if (repo.findRequestById(id)?.status !== "cancelled") return;
    waiting.get(id)?.(false);
    const messageId = repo.findTelegramNotice(id);
    if (messageId === undefined) return;
    try {
      await api.editMessageText(chatId, messageId, "This request was handled or cancelled in OpenCode.", {
        reply_markup: { inline_keyboard: [] },
      });
    } catch {
      // The request is already non-actionable; a repeated cancellation can retry the edit.
    }
  }

  async function postRequest(row: RequestRow): Promise<{ messageId: number } | undefined> {
    if (stopped || row.status !== "pending" || !row.payloadJson || !row.payloadType || waiting.has(row.id)) return undefined;
    if (graceMs > 0) {
      const ready = await new Promise<boolean>((resolve) => {
        const finish = (ready: boolean) => {
          clearTimeout(timer);
          waiting.delete(row.id);
          resolve(ready);
        };
        const timer = setTimeout(() => finish(true), graceMs);
        timer.unref();
        waiting.set(row.id, finish);
      });
      if (!ready || stopped) return undefined;
    }
    return sendRequest(row.id);
  }

  async function sendRequest(id: string): Promise<{ messageId: number } | undefined> {
    if (!repo.claimTelegramNotice(id)) return undefined;
    let rendered: { text: string; markup: InlineKeyboardMarkup };
    try {
      const current = repo.findRequestById(id);
      if (!current || current.status !== "pending" || !current.payloadJson || !current.payloadType || new Date(current.expiresAt).getTime() <= Date.now()) {
        repo.releaseTelegramNotice(id);
        return undefined;
      }
      const expiresAt = new Date(current.expiresAt);
      if (current.payloadType === "permission") {
        rendered = renderPermissionKeyboard(repo, id, JSON.parse(current.payloadJson), expiresAt);
      } else {
        rendered = renderQuestionKeyboard(repo, id, JSON.parse(current.payloadJson), expiresAt);
      }
      // Cancellation or a decision in another process may have raced rendering.
      const latest = repo.findRequestById(id);
      if (!latest || latest.status !== "pending" || new Date(latest.expiresAt).getTime() <= Date.now()) {
        repo.releaseTelegramNotice(id);
        return undefined;
      }
    } catch {
      repo.releaseTelegramNotice(id);
      return undefined;
    }

    let sent: { message_id: number };
    try {
      sent = await api.sendMessage(chatId, rendered.text, { parse_mode: "HTML", reply_markup: rendered.markup });
    } catch (error) {
      // A client-side API rejection confirms failure. Server and network errors
      // may have occurred after acceptance, so retrying could create a duplicate.
      if (error instanceof GrammyError && error.error_code >= 400 && error.error_code < 500) {
        repo.releaseTelegramNotice(id);
      }
      return undefined;
    }
    repo.saveTelegramNotice(id, sent.message_id);
    await cancelRequest(id);
    return { messageId: sent.message_id };
  }

  function stop(): void {
    stopped = true;
    for (const finish of waiting.values()) finish(false);
  }

  return { postRequest, cancelRequest, stop };
}
