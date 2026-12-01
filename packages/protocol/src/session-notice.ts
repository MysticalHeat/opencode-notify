import { z } from "zod";

export const SESSION_NOTICE_PATH = "/v1/session-notices";

export const sessionNoticeSchema = z.object({
  eventId: z.string().trim().min(1).max(256),
  sessionId: z.string().trim().min(1).max(256),
  outcome: z.enum(["succeeded", "failed", "goal_succeeded", "goal_paused"]),
  title: z.string().trim().min(1).max(256).optional(),
  reminder: z.boolean().optional(),
});

export type SessionNotice = z.infer<typeof sessionNoticeSchema>;
