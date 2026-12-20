-- What came from exports of the browser edition (docs/EXPORT-FORMAT.md): each import that was
-- done, and what each thing it brought was in its file, so that importing again from the same
-- storage brings only what is new or has changed.
CREATE TABLE imports (
    -- The import's own, which its working folder is named by: a folder left by a stop is one of an
    -- import that ended, or of one that did not.
    id TEXT PRIMARY KEY,
    export_id TEXT NOT NULL,
    store_id TEXT NOT NULL,
    exported_at TEXT NOT NULL,
    imported_at TEXT NOT NULL,
    counts TEXT NOT NULL  -- JSON: how many of each kind came
);
-- No foreign key to what was imported, on purpose: a character deleted here has come all the same,
-- and does not come back by itself. `print` is the one docs/EXPORT-FORMAT.md describes.
CREATE TABLE imported_ids (
    store_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('character', 'persona', 'conversation', 'way')),
    source_id TEXT NOT NULL,
    local_id TEXT NOT NULL,
    print TEXT NOT NULL,
    PRIMARY KEY (store_id, kind, source_id)
);
-- The id a conversation had where it came from, NULL for one begun here: its card's random choices
-- ({{random}}, {{pick}}, {{roll}}) are drawn by it, and by the new one its character would be another.
ALTER TABLE conversations ADD COLUMN drawn_as TEXT;
