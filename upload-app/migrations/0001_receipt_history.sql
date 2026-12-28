-- Append-only change history for receipts (see worker/history.ts).
CREATE TABLE receipt_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_key TEXT NOT NULL,
  at TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  client TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX receipt_history_key_at ON receipt_history (receipt_key, at);
CREATE INDEX receipt_history_at ON receipt_history (at);
