export { PROTOCOL_VERSION } from "./messages.js";
export { SESSION_NOTICE_PATH, sessionNoticeSchema } from "./session-notice.js";
export type { SessionNotice } from "./session-notice.js";

export {
  // schemas
  answerSchema,
  optionSchema,
  questionPayloadSchema,
  permissionPayloadSchema,
  // parsers
  parseClientMessage,
  parseServerMessage,
} from "./messages.js";

export type {
  HelloMessage,
  HeartbeatMessage,
  AuthMessage,
  RequestUpsertMessage,
  RequestCancelMessage,
  ClientMessage,
  ServerPairingMessage,
  ServerHeartbeatMessage,
  DecisionMessage,
  ApplyResultMessage,
  ErrorMessage,
  ServerMessage,
  Envelope,
} from "./messages.js";
