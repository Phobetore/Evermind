-- A fact the memory finds out of date, or a person forgets, is set aside rather than erased:
-- outdated_at is the turn from which it no longer holds (a cut before it gives it back),
-- forgotten_at the moment a person forgot it (only they give it back).
ALTER TABLE memories ADD COLUMN outdated_at INTEGER;
ALTER TABLE memories ADD COLUMN forgotten_at TEXT;
-- A fact a pass corrects again keeps each correction before the newest, oldest first, as
-- [turn, what it said before]: a cut before any of them gives back what it said then.
ALTER TABLE memories ADD COLUMN earlier_corrections TEXT NOT NULL DEFAULT '[]';
-- What a person wrote of the summary, kept apart from what the passes write after it, and what
-- each pass found of theirs, for a cut back to it.
ALTER TABLE conversations ADD COLUMN summary_own TEXT NOT NULL DEFAULT '';
ALTER TABLE memory_summaries ADD COLUMN own TEXT NOT NULL DEFAULT '';
-- Until now a pass wrote the whole summary again: only a summary no pass has written over since
-- is a person's whole.
UPDATE memory_summaries SET own = summary WHERE typed > 0;
UPDATE conversations SET summary_own = (
    SELECT s.summary FROM memory_summaries s WHERE s.conversation_id = conversations.id
    ORDER BY s.position DESC LIMIT 1)
WHERE (SELECT s.typed FROM memory_summaries s WHERE s.conversation_id = conversations.id
       ORDER BY s.position DESC LIMIT 1) > 0;
