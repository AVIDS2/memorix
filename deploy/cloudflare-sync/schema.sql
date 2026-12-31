-- One dedicated database per relay. Do not reuse the legacy sync schema.
CREATE TABLE IF NOT EXISTS sync_batches (
  device_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  payload TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (device_id, sequence)
) WITHOUT ROWID;
-- What each device has applied, for acknowledged cleanup.
CREATE TABLE IF NOT EXISTS sync_devices (
  device_id TEXT PRIMARY KEY,
  applied TEXT NOT NULL,
  retired INTEGER NOT NULL,
  reader INTEGER NOT NULL,
  seen_at TEXT NOT NULL
) WITHOUT ROWID;
-- How far acknowledged cleanup removed the events of each device.
CREATE TABLE IF NOT EXISTS sync_compacted (
  device_id TEXT PRIMARY KEY,
  sequence INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS sync_storage (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  batches INTEGER NOT NULL,
  bytes INTEGER NOT NULL
);
INSERT OR IGNORE INTO sync_storage VALUES (1, 0, 0);
CREATE TABLE IF NOT EXISTS sync_usage (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  month TEXT NOT NULL,
  day TEXT NOT NULL,
  monthly INTEGER NOT NULL,
  daily INTEGER NOT NULL
);
INSERT OR IGNORE INTO sync_usage VALUES (1, '', '', 0, 0);
CREATE TRIGGER IF NOT EXISTS sync_storage_limit BEFORE INSERT ON sync_batches
WHEN NOT EXISTS (SELECT 1 FROM sync_batches WHERE device_id = NEW.device_id AND sequence = NEW.sequence)
BEGIN
  SELECT CASE WHEN batches >= 4096 OR bytes + NEW.bytes > 134217728
    THEN RAISE(ABORT, 'sync storage limit') END FROM sync_storage WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS sync_storage_insert AFTER INSERT ON sync_batches
BEGIN
  UPDATE sync_storage SET batches = batches + 1, bytes = bytes + NEW.bytes WHERE id = 1;
END;
CREATE TRIGGER IF NOT EXISTS sync_storage_delete AFTER DELETE ON sync_batches
BEGIN
  UPDATE sync_storage SET batches = batches - 1, bytes = bytes - OLD.bytes WHERE id = 1;
END;
