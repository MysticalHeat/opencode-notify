CREATE TABLE IF NOT EXISTS telegram_session_notices (
  client_id TEXT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  PRIMARY KEY (client_id, event_id)
);
