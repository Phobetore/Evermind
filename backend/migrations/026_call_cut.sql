-- Whether a call ran into its ceiling: the server stopped it for length. A column of its own
-- rather than an outcome, whose CHECK could only grow by rebuilding the table. The rows before
-- this update never said it, and stay 0.
ALTER TABLE calls ADD COLUMN cut INTEGER NOT NULL DEFAULT 0 CHECK (cut IN (0, 1));
