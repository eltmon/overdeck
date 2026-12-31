-- PAN-8156: the operator can end one paid plan, and a paid checkout without an event is remembered.
-- No semicolons inside comments: the Miniflare test splits statements on a semicolon at line end.

-- When the operator pressed End plan. Paid access stops here, whatever Creem reports later.
ALTER TABLE subscriptions ADD COLUMN ended_at INTEGER;

-- When the hourly run saw this checkout completed at Creem while completed_at was still empty.
ALTER TABLE checkouts ADD COLUMN paid_unseen_at INTEGER;
