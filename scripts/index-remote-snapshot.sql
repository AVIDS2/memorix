-- Run once on an offline, disposable copy of the standalone read snapshot.
-- Never install this accelerator in a writer or a live database.
BEGIN IMMEDIATE;
CREATE VIRTUAL TABLE remote_body_v1 USING fts5(
  body, uncertain, content='', tokenize='trigram case_sensitive 1'
);
-- lower() is safe for ASCII. Preserve other possible normalization hits in
-- a separate posting list, including text SQLite would truncate at NUL.
INSERT INTO remote_body_v1(rowid, body, uncertain)
  SELECT id, CASE WHEN safe THEN lower(narrative) END,
    CASE WHEN NOT safe THEN 'check' END
  FROM (
    SELECT id, narrative, typeof(narrative) = 'text'
      AND instr(narrative, char(0)) = 0
      AND narrative NOT GLOB ('*[^ -~' || char(9,10,13) || '一-鿿，。！？；：、（）【】“”‘’《》「」『』…·]*') AS safe
    FROM observations WHERE status = 'active'
      AND supersededBy IS NULL AND (visibility IS NULL OR visibility = 'project')
      AND (admissionState IS NULL OR admissionState = 'qualified')
      AND (valueCategory IS NULL OR valueCategory <> 'ephemeral')
  );
INSERT INTO remote_body_v1(remote_body_v1) VALUES('integrity-check');
CREATE TABLE remote_body_ready_v1(generation INTEGER PRIMARY KEY);
CREATE TRIGGER remote_body_v1_ai AFTER INSERT ON observations BEGIN DELETE FROM remote_body_ready_v1; END;
CREATE TRIGGER remote_body_v1_au AFTER UPDATE ON observations BEGIN DELETE FROM remote_body_ready_v1; END;
CREATE TRIGGER remote_body_v1_ad AFTER DELETE ON observations BEGIN DELETE FROM remote_body_ready_v1; END;
-- DDL (including removing and recreating a guard) invalidates this snapshot.
INSERT INTO remote_body_ready_v1 SELECT schema_version FROM pragma_schema_version;
COMMIT;
