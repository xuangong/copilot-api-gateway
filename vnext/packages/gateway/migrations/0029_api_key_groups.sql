-- 0029_api_key_groups.sql
-- Per-user API key groups for the Keys tab. Purely a view preference: nothing in routing, quotas or auth reads these tables.

-- One row per group. Names are unique per user without regard to case; the repo enforces it in the insert/update statement.
CREATE TABLE api_key_groups (
  id TEXT PRIMARY KEY CHECK (length(id) = 35 AND id GLOB 'kg_*'),
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_api_key_groups_user ON api_key_groups (user_id, sort_order, created_at);

-- Per user, a key is in at most one group. Rows of keys the user can no longer see are left in place and filtered on read.
CREATE TABLE api_key_group_members (
  user_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  PRIMARY KEY (user_id, key_id)
);
CREATE INDEX idx_api_key_group_members_group ON api_key_group_members (group_id);

-- Cleanup lives in triggers so it works on bun-sqlite and D1 alike and no delete path can skip it.
CREATE TRIGGER api_key_group_deleted AFTER DELETE ON api_key_groups
BEGIN DELETE FROM api_key_group_members WHERE group_id = OLD.id; END;

CREATE TRIGGER api_key_group_key_deleted AFTER DELETE ON api_keys
BEGIN DELETE FROM api_key_group_members WHERE key_id = OLD.id; END;

CREATE TRIGGER api_key_group_user_deleted AFTER DELETE ON users
BEGIN
  DELETE FROM api_key_group_members WHERE user_id = OLD.id;
  DELETE FROM api_key_groups WHERE user_id = OLD.id;
END;
