-- 3.9.0 kept what OpenRouter paid upstream apart from what it charged on every call that said
-- both, and every sum added the two. Only on a call made with a key of one's own is the upstream
-- amount billed apart (by the provider, on that key); on any other it is already inside
-- OpenRouter's charge. Data only: the rows that say they were not on a key of one's own, or do
-- not say it, lose their upstream amount.
--
-- A row whose cost came from OpenRouter's record of the generation (reconciled_at), or that kept
-- no usage, does not say it: there an upstream part at or under OpenRouter's own charge cannot
-- be a key of one's own, whose fee is a small part of what the provider billed, and goes.
UPDATE calls SET cost_upstream = NULL
WHERE cost_source = 'reported' AND cost_upstream IS NOT NULL
  AND CASE WHEN reconciled_at IS NULL AND usage_raw IS NOT NULL
           -- usage_raw is written as JSON; one that is not reads as saying nothing.
           THEN (CASE WHEN json_valid(usage_raw) THEN json_type(usage_raw, '$.is_byok') END)
                IS NOT 'true'
           ELSE cost_upstream <= cost END;
