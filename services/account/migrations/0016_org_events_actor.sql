-- PAN-8155: the daily limit on team changes counts the newest events of one actor.
CREATE INDEX org_events_actor ON org_events (actor_id, at);
