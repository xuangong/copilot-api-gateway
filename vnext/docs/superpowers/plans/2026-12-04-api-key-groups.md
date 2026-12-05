# API Key Groups Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let each signed-in user sort the API keys they can see into their own named, collapsible, reorderable groups on the Keys tab.

**Architecture:** Two new tables (`api_key_groups`, `api_key_group_members`), with triggers that clean up when a group, key or user is deleted. A `SharedApiKeyGroupRepo` over `SqlExecutor` serves both bun-sqlite and D1, and every statement is scoped by `user_id`. A new `/api/key-groups` Hono router works out "visible keys" exactly as `GET /api/keys` does. The dashboard keeps groups in a small controller that applies changes at once and rolls them back if the server refuses (`state/key-groups.ts`). Pure layout and collapse helpers sit in `tabs/keys/`, and `KeysTab` renders group header rows inside the existing table.

**Tech Stack:** Bun, TypeScript (strict, `noUncheckedIndexedAccess`), Hono + zod, bun:sqlite / Cloudflare D1, React 19, Radix dropdown/dialog, lucide-react, `bun:test` (+ `react-dom/server` for components).

**Spec:** `vnext/docs/superpowers/specs/2026-12-04-api-key-groups-design.md` (approved, approach A, only empty groups can be deleted).

---

## Ground rules for the implementer

- Read `vnext/AGENTS.md` sections 3–5 first. No `any`, no `!` non-null assertions (the codebase has a few; do not add new ones), use `import type` for types, and mint branded ids only at the repo `fromRow` and zod `.transform()` boundaries.
- Repo tests use the real in-memory SQLite from `setupTestPlatform()` (`vnext/packages/gateway/tests/_setup-platform.ts`). **Never** write `… as unknown as Repo` (`tests/architecture/repo-fakes-ratchet.test.ts` will fail).
- Style: 2 spaces, double quotes, no semicolons. In `control-plane/routes.ts` match that file's single quotes.
- Gateway tests run from `vnext/packages/gateway`: `bun test tests/<file>`.
- Dashboard tests run from `vnext`: `bun test apps/dashboard/src/<path>`. Tests live next to the component. There is no DOM, so components are tested with `renderToStaticMarkup`, and logic is pulled out of JSX into pure modules or a controller.
- Commit after every task with a Conventional Commit message that ends with the line `Co-Authored-By: Claude <noreply@anthropic.com>`.

## File structure

| File | Status | Responsibility |
|---|---|---|
| `vnext/packages/gateway/migrations/0029_api_key_groups.sql` | create | Tables, indexes, cleanup triggers (exact SQL from the spec) |
| `vnext/packages/gateway/tests/schema-baseline.txt` | regenerate | Checked-in schema snapshot (guarded by `tests/migrations.test.ts`) |
| `vnext/packages/gateway/src/repo/branded-ids.ts` | modify | `ApiKeyGroupId` |
| `vnext/packages/gateway/src/repo/types.ts` | modify | `ApiKeyGroup`, `ApiKeyGroupMembership`, `ApiKeyGroupRepo`, `Repo.apiKeyGroups` |
| `vnext/packages/gateway/src/repo/shared/api-key-groups.ts` | create | `SharedApiKeyGroupRepo` (same separate-file pattern as `shared/quota-balance.ts`) |
| `vnext/packages/gateway/src/repo/shared/repos.ts` | modify | Wire into `buildSharedRepo` |
| `vnext/apps/platform-bun/src/bun-sqlite-repo.ts` | modify | Copy the new member (the class lists every member explicitly) |
| `vnext/apps/platform-cloudflare/src/d1-repo.ts` | modify | Same for D1 |
| `vnext/packages/gateway/tests/api-key-groups-repo.sqlite.test.ts` | create | Repo tests |
| `vnext/packages/gateway/src/control-plane/api-key-groups/routes.ts` | create | `/api/key-groups` router |
| `vnext/packages/gateway/src/control-plane/routes.ts` | modify | Mount the router |
| `vnext/packages/gateway/tests/api-key-groups-routes.test.ts` | create | Route tests (`app.request`) |
| `vnext/packages/gateway/src/shared/edge/ui-pages/i18n.ts` | modify | `dash.keyGroup*` strings, en + zh |
| `vnext/apps/dashboard/src/api/key-groups.ts` | create | Typed client |
| `vnext/apps/dashboard/src/tabs/keys/key-group-errors.ts` (+ `.test.ts`) | create | Server error code → user text |
| `vnext/apps/dashboard/src/tabs/keys/key-grouping.ts` (+ `.test.ts`) | create | Pure layout, reorder, membership and move-menu helpers |
| `vnext/apps/dashboard/src/tabs/keys/key-group-collapse.ts` (+ `.test.ts`) | create | localStorage collapse state + hook |
| `vnext/apps/dashboard/src/state/key-groups.ts` (+ `.test.ts`) | create | `KeyGroupsController` (optimistic + rollback) and `useKeyGroups` hook |
| `vnext/apps/dashboard/src/tabs/keys/KeyGroupHeaderRow.tsx` | create | Group header `<tr>` |
| `vnext/apps/dashboard/src/tabs/keys/GroupedKeyRows.tsx` | create | Ungrouped rows, then header + rows per group, honouring collapse |
| `vnext/apps/dashboard/src/tabs/keys/KeyGroupRows.test.tsx` | create | Component tests for the two above |
| `vnext/apps/dashboard/src/tabs/keys/KeyGroupNameDialog.tsx` | create | Name dialog for new / rename / new-and-move |
| `vnext/apps/dashboard/src/tabs/keys/KeyRow.tsx` | modify | "Move to group…" menu |
| `vnext/apps/dashboard/src/tabs/keys/KeyRow.groups.test.tsx` | create | Menu trigger rendering |
| `vnext/apps/dashboard/src/tabs/keys/KeysTab.tsx` | modify | Wire everything |

Deliberate refinements of the spec's repo sketch (behaviour unchanged, needed for atomic 409/404 answers):
- `create` returns `ApiKeyGroup | "name_taken"`. `rename` returns `ApiKeyGroup | "not_found" | "name_taken"`, and the route returns the renamed group. The name check and the write are one SQL statement, so two concurrent creates cannot both win.
- `setMembership` returns `boolean`: `false` when the target group is not the caller's. The ownership check and the write are one statement.
- The repo lives in its own file `repo/shared/api-key-groups.ts` rather than inside the 1,500-line `repos.ts`, following `shared/quota-balance.ts`.

---

### Task 1: Migration and schema baseline

**Files:**
- Create: `vnext/packages/gateway/migrations/0029_api_key_groups.sql`
- Modify (regenerate): `vnext/packages/gateway/tests/schema-baseline.txt`

Migrations are discovered by scanning the directory (`src/migrations-dir.ts`, `wrangler.jsonc` `migrations_dir`), so nothing needs registering. The only guard is the schema baseline.

- [ ] **Step 1: Write the migration**

`vnext/packages/gateway/migrations/0029_api_key_groups.sql`:

```sql
-- 0029_api_key_groups.sql
-- Per-user API key groups for the Keys tab. Purely a view preference: nothing in routing, quotas or auth reads these tables.

-- One row per group. Names are unique per user without regard to case; the control plane enforces it.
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
```

- [ ] **Step 2: Run the schema guard and watch it fail**

Run (from `vnext/packages/gateway`): `bun test tests/migrations.test.ts`
Expected: FAIL in `replaying the corpus reproduces the checked-in schema`. The diff shows the new `api_key_group*` rows missing from the baseline.

- [ ] **Step 3: Regenerate the baseline and inspect the diff**

Run (from `vnext/packages/gateway`):
```bash
UPDATE_SCHEMA_BASELINE=1 bun test tests/migrations.test.ts
git diff --stat tests/schema-baseline.txt
git diff tests/schema-baseline.txt | grep '^[+-][a-z]'
```
Expected: exactly 7 added lines and none removed: 2 `index` (`idx_api_key_groups_user`, `idx_api_key_group_members_group`), 2 `table`, 3 `trigger`. If any existing line changed, stop and investigate.

- [ ] **Step 4: Run the migration tests again**

Run: `bun test tests/migrations.test.ts tests/migrate.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add vnext/packages/gateway/migrations/0029_api_key_groups.sql vnext/packages/gateway/tests/schema-baseline.txt
git commit -m "feat(vnext/gateway): add api_key_groups tables and cleanup triggers

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 2: Repo types, wiring, create / list / rename

**Files:**
- Modify: `vnext/packages/gateway/src/repo/branded-ids.ts`
- Modify: `vnext/packages/gateway/src/repo/types.ts` (import line 7; add the interface after `ApiKeyRepo`, which ends around line 209; add the `Repo` member around line 615)
- Create: `vnext/packages/gateway/src/repo/shared/api-key-groups.ts`
- Modify: `vnext/packages/gateway/src/repo/shared/repos.ts` (imports at the top; `buildSharedRepo` around line 1436)
- Modify: `vnext/apps/platform-bun/src/bun-sqlite-repo.ts` (member list around lines 40–68, constructor around lines 72–101)
- Modify: `vnext/apps/platform-cloudflare/src/d1-repo.ts` (member list around lines 193–222, constructor around lines 225–254)
- Test: `vnext/packages/gateway/tests/api-key-groups-repo.sqlite.test.ts`

- [ ] **Step 1: Write the failing repo test**

`vnext/packages/gateway/tests/api-key-groups-repo.sqlite.test.ts`:

```ts
import { beforeEach, expect, test } from "bun:test"
import { setupTestPlatform } from "./_setup-platform.ts"
import type { ApiKeyGroupId, UserId } from "../src/repo/branded-ids.ts"
import type { ApiKeyGroup } from "../src/repo/types.ts"

let repo: ReturnType<typeof setupTestPlatform>["repo"]
let db: ReturnType<typeof setupTestPlatform>["db"]
beforeEach(() => { ({ repo, db } = setupTestPlatform()) })

const ALICE = "u_alice" as UserId
const BOB = "u_bob" as UserId

async function group(userId: UserId, name: string): Promise<ApiKeyGroup> {
  const created = await repo.apiKeyGroups.create(userId, name)
  if (created === "name_taken") throw new Error(`fixture name taken: ${name}`)
  return created
}

test("create appends after the user's last group and lists in saved order", async () => {
  const a = await group(ALICE, "Work")
  const b = await group(ALICE, "Personal")
  await group(BOB, "Bob's")
  expect(a.id).toMatch(/^kg_[0-9a-f]{32}$/)
  expect([a.sortOrder, b.sortOrder]).toEqual([0, 1])
  expect((await repo.apiKeyGroups.listByUser(ALICE)).map(g => g.name)).toEqual(["Work", "Personal"])
  expect((await repo.apiKeyGroups.listByUser(BOB)).map(g => g.sortOrder)).toEqual([0])
})

test("names clash per user without regard to case", async () => {
  await group(ALICE, "Work")
  expect(await repo.apiKeyGroups.create(ALICE, "WORK")).toBe("name_taken")
  expect(await repo.apiKeyGroups.create(BOB, "work")).not.toBe("name_taken")
})

test("rename checks owner and name clash, and may change the case of its own name", async () => {
  const work = await group(ALICE, "Work")
  const home = await group(ALICE, "Home")
  expect(await repo.apiKeyGroups.rename(ALICE, home.id, "work")).toBe("name_taken")
  expect(await repo.apiKeyGroups.rename(BOB, work.id, "Stolen")).toBe("not_found")
  expect(await repo.apiKeyGroups.rename(ALICE, "kg_00000000000000000000000000000000" as ApiKeyGroupId, "X")).toBe("not_found")
  const renamed = await repo.apiKeyGroups.rename(ALICE, work.id, "WORK")
  expect(renamed).toMatchObject({ id: work.id, name: "WORK", sortOrder: 0 })
  expect(db.query("SELECT name FROM api_key_groups WHERE id = ?").get(work.id)).toEqual({ name: "WORK" })
})
```

- [ ] **Step 2: Run it and watch it fail**

Run (from `vnext/packages/gateway`): `bun test tests/api-key-groups-repo.sqlite.test.ts`
Expected: FAIL. The `ApiKeyGroupId` import is missing, so `repo.apiKeyGroups` is undefined (`TypeError: undefined is not an object (evaluating 'repo.apiKeyGroups.create')`).

- [ ] **Step 3: Add the branded id**

In `vnext/packages/gateway/src/repo/branded-ids.ts`, after the `ApiKeyId` line:

```ts
export type ApiKeyGroupId = string & { readonly [__brand]: 'ApiKeyGroupId' }
```

- [ ] **Step 4: Add the types and the `Repo` member**

In `vnext/packages/gateway/src/repo/types.ts`, change line 7 to also import `ApiKeyGroupId`:

```ts
import type { ApiKeyGroupId, ApiKeyId, DeviceCodeToken, GitHubAccountId, InviteCodeId, ResponsesItemId, SessionToken, SetupLeaseId, UpstreamId, UserId } from "./branded-ids.ts"
```

Directly after the closing `}` of `export interface ApiKeyRepo`, add:

```ts
/** A user's own named bucket for the keys they can see. Purely a dashboard view; nothing else reads it. */
export interface ApiKeyGroup {
  id: ApiKeyGroupId
  userId: UserId
  name: string
  sortOrder: number
  createdAt: string
  updatedAt: string
}

export interface ApiKeyGroupMembership {
  keyId: ApiKeyId
  groupId: ApiKeyGroupId
}

/** Every method is scoped by `userId` in its WHERE clause: nobody can read or change another user's group, even by guessing its id. */
export interface ApiKeyGroupRepo {
  /** Ordered by sort_order, then created_at. */
  listByUser(userId: UserId): Promise<ApiKeyGroup[]>
  /** Appends after the user's last group. The name check and the insert are one statement. */
  create(userId: UserId, name: string): Promise<ApiKeyGroup | "name_taken">
  rename(userId: UserId, id: ApiKeyGroupId, name: string): Promise<ApiKeyGroup | "not_found" | "name_taken">
}
```

In `export interface Repo`, after `apiKeys: ApiKeyRepo`, add:

```ts
  apiKeyGroups: ApiKeyGroupRepo
```

- [ ] **Step 5: Implement the shared repo**

Create `vnext/packages/gateway/src/repo/shared/api-key-groups.ts`:

```ts
import type { ApiKeyGroupId, UserId } from "../branded-ids.ts"
import type { ApiKeyGroup, ApiKeyGroupRepo } from "../types.ts"
import type { SqlExecutor } from "./executor.ts"

interface GroupRow { id: string; user_id: string; name: string; sort_order: number; created_at: string; updated_at: string }
const COLS = "id, user_id, name, sort_order, created_at, updated_at"
const toGroup = (row: GroupRow): ApiKeyGroup => ({
  id: row.id as ApiKeyGroupId, userId: row.user_id as UserId, name: row.name, sortOrder: Number(row.sort_order), createdAt: row.created_at, updatedAt: row.updated_at,
})
const newId = () => `kg_${crypto.randomUUID().replace(/-/g, "")}`

// SQLite's lower() folds ASCII only, so "Work" and "WORK" clash but "Ä" and "ä" do not. Group names are a view label; that is acceptable.
const NAME_TAKEN = "SELECT 1 FROM api_key_groups o WHERE o.user_id = ? AND o.id <> ? AND lower(o.name) = lower(?)"

export class SharedApiKeyGroupRepo implements ApiKeyGroupRepo {
  constructor(private x: SqlExecutor) {}

  private async find(userId: UserId, id: ApiKeyGroupId): Promise<ApiKeyGroup | null> {
    const row = await this.x.first<GroupRow>(`SELECT ${COLS} FROM api_key_groups WHERE id = ? AND user_id = ?`, [id, userId])
    return row ? toGroup(row) : null
  }

  async listByUser(userId: UserId): Promise<ApiKeyGroup[]> {
    const rows = await this.x.all<GroupRow>(`SELECT ${COLS} FROM api_key_groups WHERE user_id = ? ORDER BY sort_order ASC, created_at ASC, id ASC`, [userId])
    return rows.map(toGroup)
  }

  async create(userId: UserId, name: string): Promise<ApiKeyGroup | "name_taken"> {
    const id = newId()
    const now = new Date().toISOString()
    const row = await this.x.first<GroupRow>(
      `INSERT INTO api_key_groups (${COLS})
       SELECT ?, ?, ?, COALESCE((SELECT MAX(sort_order) FROM api_key_groups WHERE user_id = ?), -1) + 1, ?, ?
       WHERE NOT EXISTS (${NAME_TAKEN})
       RETURNING ${COLS}`,
      [id, userId, name, userId, now, now, userId, id, name])
    return row ? toGroup(row) : "name_taken"
  }

  async rename(userId: UserId, id: ApiKeyGroupId, name: string): Promise<ApiKeyGroup | "not_found" | "name_taken"> {
    const row = await this.x.first<GroupRow>(
      `UPDATE api_key_groups SET name = ?, updated_at = ? WHERE id = ? AND user_id = ? AND NOT EXISTS (${NAME_TAKEN}) RETURNING ${COLS}`,
      [name, new Date().toISOString(), id, userId, userId, id, name])
    if (row) return toGroup(row)
    return (await this.find(userId, id)) ? "name_taken" : "not_found"
  }
}
```

- [ ] **Step 6: Wire it into both platforms**

In `vnext/packages/gateway/src/repo/shared/repos.ts`, next to `import { SharedQuotaBalanceRepo } from "./quota-balance.ts"`:

```ts
import { SharedApiKeyGroupRepo } from "./api-key-groups.ts"
```

In `buildSharedRepo`'s returned object, after `apiKeys: new SharedApiKeyRepo(x),`:

```ts
    apiKeyGroups: new SharedApiKeyGroupRepo(x),
```

In `vnext/apps/platform-bun/src/bun-sqlite-repo.ts`, after `apiKeys: Repo["apiKeys"]` in the member list:

```ts
  apiKeyGroups: Repo["apiKeyGroups"]
```

and in the constructor, after `this.apiKeys = shared.apiKeys`:

```ts
    this.apiKeyGroups = shared.apiKeyGroups
```

Make the same two edits in `vnext/apps/platform-cloudflare/src/d1-repo.ts` (member after `apiKeys: Repo["apiKeys"]`, assignment after `this.apiKeys = shared.apiKeys`).

- [ ] **Step 7: Run the test and the typecheck**

Run (from `vnext/packages/gateway`): `bun test tests/api-key-groups-repo.sqlite.test.ts`
Expected: PASS (3 tests).

Run (from `vnext`): `bun run --filter '@vibe-llm/gateway' typecheck && bun run --filter '@vibe-llm/platform-bun' typecheck && bun run --filter '@vibe-llm/platform-cloudflare' typecheck`
Expected: no errors. If a package name differs, list them with `grep '"name"' packages/*/package.json apps/*/package.json`.

- [ ] **Step 8: Commit**

```bash
git add vnext/packages/gateway/src/repo vnext/apps/platform-bun/src/bun-sqlite-repo.ts vnext/apps/platform-cloudflare/src/d1-repo.ts vnext/packages/gateway/tests/api-key-groups-repo.sqlite.test.ts
git commit -m "feat(vnext/gateway): ApiKeyGroupRepo with create, list and rename

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 3: Repo membership, empty-only delete, cleanup triggers

**Files:**
- Modify: `vnext/packages/gateway/src/repo/types.ts` (`ApiKeyGroupRepo`)
- Modify: `vnext/packages/gateway/src/repo/shared/api-key-groups.ts`
- Test: `vnext/packages/gateway/tests/api-key-groups-repo.sqlite.test.ts`

- [ ] **Step 1: Add the failing tests**

At the top of `tests/api-key-groups-repo.sqlite.test.ts`, change the branded-ids import to `import type { ApiKeyGroupId, ApiKeyId, UserId } from "../src/repo/branded-ids.ts"` and add:

```ts
import { createApiKey } from "../src/control-plane/lib/api-keys.ts"
```

Then add at the end of the file:

```ts
const count = (sql: string, ...binds: string[]) => (db.query(sql).get(...binds) as { n: number }).n
const members = (userId: UserId) => repo.apiKeyGroups.listMembers(userId)

test("setMembership moves a key between the user's own groups and null removes it", async () => {
  const key = await createApiKey("k", ALICE)
  const work = await group(ALICE, "Work")
  const home = await group(ALICE, "Home")
  expect(await repo.apiKeyGroups.setMembership(ALICE, key.id, work.id)).toBe(true)
  expect(await repo.apiKeyGroups.setMembership(ALICE, key.id, home.id)).toBe(true)
  expect(await members(ALICE)).toEqual([{ keyId: key.id, groupId: home.id }])
  expect(await repo.apiKeyGroups.setMembership(ALICE, key.id, null)).toBe(true)
  expect(await members(ALICE)).toEqual([])
})

test("setMembership refuses another user's group", async () => {
  const key = await createApiKey("k", ALICE)
  const bobs = await group(BOB, "Bob's")
  expect(await repo.apiKeyGroups.setMembership(ALICE, key.id, bobs.id)).toBe(false)
  expect(await members(ALICE)).toEqual([])
  expect(await members(BOB)).toEqual([])
})

test("the same key sits in different groups for different users", async () => {
  const key = await createApiKey("k", ALICE)
  const mine = await group(ALICE, "Mine")
  const theirs = await group(BOB, "Theirs")
  await repo.apiKeyGroups.setMembership(ALICE, key.id, mine.id)
  await repo.apiKeyGroups.setMembership(BOB, key.id, theirs.id)
  expect(await members(ALICE)).toEqual([{ keyId: key.id, groupId: mine.id }])
  expect(await members(BOB)).toEqual([{ keyId: key.id, groupId: theirs.id }])
})

test("delete refuses a group that holds a visible key and leaves it intact", async () => {
  const key = await createApiKey("k", ALICE)
  const work = await group(ALICE, "Work")
  await repo.apiKeyGroups.setMembership(ALICE, key.id, work.id)
  expect(await repo.apiKeyGroups.delete(ALICE, work.id, new Set([key.id]))).toBe("not_empty")
  expect(await repo.apiKeyGroups.delete(ALICE, work.id, "all")).toBe("not_empty")
  expect((await repo.apiKeyGroups.listByUser(ALICE)).map(g => g.id)).toEqual([work.id])
  expect(await members(ALICE)).toEqual([{ keyId: key.id, groupId: work.id }])
})

test("delete removes an empty group, and with it rows of keys the user can no longer see", async () => {
  const shared = await createApiKey("shared", BOB)
  const empty = await group(ALICE, "Empty")
  const leftover = await group(ALICE, "Leftover")
  await repo.apiKeyGroups.setMembership(ALICE, shared.id, leftover.id)
  expect(await repo.apiKeyGroups.delete(ALICE, empty.id, new Set())).toBe("deleted")
  // Alice was unassigned from `shared`: it is no longer in her visible set.
  expect(await repo.apiKeyGroups.delete(ALICE, leftover.id, new Set<ApiKeyId>())).toBe("deleted")
  expect(await repo.apiKeyGroups.listByUser(ALICE)).toEqual([])
  expect(count("SELECT COUNT(*) AS n FROM api_key_group_members")).toBe(0)
})

test("delete answers not_found for a missing or foreign group", async () => {
  const bobs = await group(BOB, "Bob's")
  expect(await repo.apiKeyGroups.delete(ALICE, bobs.id, "all")).toBe("not_found")
  expect(await repo.apiKeyGroups.delete(ALICE, "kg_00000000000000000000000000000000" as ApiKeyGroupId, "all")).toBe("not_found")
  expect((await repo.apiKeyGroups.listByUser(BOB)).map(g => g.id)).toEqual([bobs.id])
})

test("triggers: deleting a key drops its memberships for every user", async () => {
  const key = await createApiKey("k", ALICE)
  await repo.apiKeyGroups.setMembership(ALICE, key.id, (await group(ALICE, "A")).id)
  await repo.apiKeyGroups.setMembership(BOB, key.id, (await group(BOB, "B")).id)
  await repo.apiKeys.delete(key.id)
  expect(count("SELECT COUNT(*) AS n FROM api_key_group_members WHERE key_id = ?", key.id)).toBe(0)
  expect(await repo.apiKeyGroups.listByUser(ALICE)).toHaveLength(1)
})

test("triggers: deleting a user drops their groups and memberships only", async () => {
  await repo.users.create({ id: ALICE, name: "Alice", createdAt: "2026-12-04T00:00:00.000Z", disabled: false })
  const key = await createApiKey("k", BOB)
  await repo.apiKeyGroups.setMembership(ALICE, key.id, (await group(ALICE, "A")).id)
  await repo.apiKeyGroups.setMembership(BOB, key.id, (await group(BOB, "B")).id)
  await repo.users.delete(ALICE)
  expect(await repo.apiKeyGroups.listByUser(ALICE)).toEqual([])
  expect(await members(ALICE)).toEqual([])
  expect(await members(BOB)).toHaveLength(1)
})

test("triggers: a group deleted directly takes its membership rows with it", async () => {
  const key = await createApiKey("k", ALICE)
  const work = await group(ALICE, "Work")
  await repo.apiKeyGroups.setMembership(ALICE, key.id, work.id)
  db.query("DELETE FROM api_key_groups WHERE id = ?").run(work.id)
  expect(await members(ALICE)).toEqual([])
})
```

- [ ] **Step 2: Run them and watch them fail**

Run: `bun test tests/api-key-groups-repo.sqlite.test.ts`
Expected: the 3 Task 2 tests PASS. The new ones FAIL with `TypeError: repo.apiKeyGroups.setMembership is not a function` (or `listMembers` / `delete`).

- [ ] **Step 3: Extend the interface**

In `ApiKeyGroupRepo` (`src/repo/types.ts`), add after `rename`:

```ts
  listMembers(userId: UserId): Promise<ApiKeyGroupMembership[]>
  /** Puts the key in one of the user's own groups (false if the group is not theirs); null removes it from its group. */
  setMembership(userId: UserId, keyId: ApiKeyId, groupId: ApiKeyGroupId | null): Promise<boolean>
  /**
   * Deletes the group only when it holds none of `visibleKeyIds` (`"all"`: any existing key). Leftover rows of keys the
   * user can no longer see go with it (trigger). The check and the delete are one statement.
   */
  delete(userId: UserId, id: ApiKeyGroupId, visibleKeyIds: ReadonlySet<ApiKeyId> | "all"): Promise<"deleted" | "not_found" | "not_empty">
```

- [ ] **Step 4: Implement**

In `src/repo/shared/api-key-groups.ts`, change the imports to:

```ts
import type { ApiKeyGroupId, ApiKeyId, UserId } from "../branded-ids.ts"
import type { ApiKeyGroup, ApiKeyGroupMembership, ApiKeyGroupRepo } from "../types.ts"
```

and add these methods inside the class, after `rename`:

```ts
  async listMembers(userId: UserId): Promise<ApiKeyGroupMembership[]> {
    const rows = await this.x.all<{ key_id: string; group_id: string }>(
      "SELECT key_id, group_id FROM api_key_group_members WHERE user_id = ? ORDER BY key_id", [userId])
    return rows.map(row => ({ keyId: row.key_id as ApiKeyId, groupId: row.group_id as ApiKeyGroupId }))
  }

  async setMembership(userId: UserId, keyId: ApiKeyId, groupId: ApiKeyGroupId | null): Promise<boolean> {
    if (groupId === null) {
      await this.x.run("DELETE FROM api_key_group_members WHERE user_id = ? AND key_id = ?", [userId, keyId])
      return true
    }
    // Selecting from the user's own groups makes the ownership check and the write one statement.
    const { changes } = await this.x.run(
      `INSERT INTO api_key_group_members (user_id, key_id, group_id)
       SELECT ?, ?, id FROM api_key_groups WHERE id = ? AND user_id = ?
       ON CONFLICT (user_id, key_id) DO UPDATE SET group_id = excluded.group_id`,
      [userId, keyId, groupId, userId])
    return changes > 0
  }

  async delete(userId: UserId, id: ApiKeyGroupId, visibleKeyIds: ReadonlySet<ApiKeyId> | "all"): Promise<"deleted" | "not_found" | "not_empty"> {
    const visible = visibleKeyIds === "all" ? "m.key_id IN (SELECT id FROM api_keys)" : "m.key_id IN (SELECT value FROM json_each(?))"
    const visibleBinds = visibleKeyIds === "all" ? [] : [JSON.stringify([...visibleKeyIds])]
    const { changes } = await this.x.run(
      `DELETE FROM api_key_groups WHERE id = ? AND user_id = ? AND NOT EXISTS (
         SELECT 1 FROM api_key_group_members m WHERE m.group_id = ? AND m.user_id = ? AND ${visible})`,
      [id, userId, id, userId, ...visibleBinds])
    if (changes > 0) return "deleted"
    return (await this.find(userId, id)) ? "not_empty" : "not_found"
  }
```

- [ ] **Step 5: Run the tests**

Run: `bun test tests/api-key-groups-repo.sqlite.test.ts`
Expected: PASS (12 tests).

- [ ] **Step 6: Commit**

```bash
git add vnext/packages/gateway/src/repo vnext/packages/gateway/tests/api-key-groups-repo.sqlite.test.ts
git commit -m "feat(vnext/gateway): key group membership and empty-only delete

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 4: Repo reorder

**Files:**
- Modify: `vnext/packages/gateway/src/repo/types.ts`
- Modify: `vnext/packages/gateway/src/repo/shared/api-key-groups.ts`
- Test: `vnext/packages/gateway/tests/api-key-groups-repo.sqlite.test.ts`

- [ ] **Step 1: Add the failing test**

Add at the end of the test file:

```ts
test("reorder renumbers the user's groups in the given order and never touches another user's", async () => {
  const a = await group(ALICE, "A")
  const b = await group(ALICE, "B")
  const c = await group(ALICE, "C")
  const bobs = await group(BOB, "Bob's")
  await repo.apiKeyGroups.reorder(ALICE, [c.id, a.id, b.id])
  expect((await repo.apiKeyGroups.listByUser(ALICE)).map(g => [g.name, g.sortOrder])).toEqual([["C", 0], ["A", 1], ["B", 2]])
  await repo.apiKeyGroups.reorder(ALICE, [bobs.id])
  expect((await repo.apiKeyGroups.listByUser(BOB)).map(g => g.sortOrder)).toEqual([0])
  expect((await group(ALICE, "D")).sortOrder).toBe(3)
})
```

- [ ] **Step 2: Run and watch it fail**

Run: `bun test tests/api-key-groups-repo.sqlite.test.ts -t reorder`
Expected: FAIL with `TypeError: repo.apiKeyGroups.reorder is not a function`.

- [ ] **Step 3: Interface and implementation**

In `ApiKeyGroupRepo` add:

```ts
  /** Sets sort_order to each id's index. The control plane passes exactly the user's group ids; ids of other users are ignored. */
  reorder(userId: UserId, ids: readonly ApiKeyGroupId[]): Promise<void>
```

In `SharedApiKeyGroupRepo` add:

```ts
  async reorder(userId: UserId, ids: readonly ApiKeyGroupId[]): Promise<void> {
    const list = JSON.stringify(ids)
    // One statement: a concurrent reader never sees a half-renumbered order.
    await this.x.run(
      `UPDATE api_key_groups
       SET sort_order = (SELECT CAST(j.key AS INTEGER) FROM json_each(?) j WHERE j.value = api_key_groups.id), updated_at = ?
       WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`,
      [list, new Date().toISOString(), userId, list])
  }
```

- [ ] **Step 4: Run the whole repo file**

Run: `bun test tests/api-key-groups-repo.sqlite.test.ts`
Expected: PASS (13 tests).

- [ ] **Step 5: Commit**

```bash
git add vnext/packages/gateway/src/repo vnext/packages/gateway/tests/api-key-groups-repo.sqlite.test.ts
git commit -m "feat(vnext/gateway): reorder key groups in one statement

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 5: Router: auth guard, GET, POST, PATCH, mount

**Files:**
- Create: `vnext/packages/gateway/src/control-plane/api-key-groups/routes.ts`
- Modify: `vnext/packages/gateway/src/control-plane/routes.ts` (imports around line 38; mount after `controlPlane.route('/api/upstream-groups', upstreamGroupsRouter)` on line 51)
- Test: `vnext/packages/gateway/tests/api-key-groups-routes.test.ts`

Who may group: `auth.userId` must be set, together with `isAdmin` or `isUser`. After `controlPlaneAuthMiddleware`, an API-key credential has no `userId`, and an admin credential with no user behind it is refused too (403 `user_required`). Errors use the `{ error: { code } }` shape of `quota-balance/routes.ts`.

- [ ] **Step 1: Write the failing route tests**

`vnext/packages/gateway/tests/api-key-groups-routes.test.ts`:

```ts
import { beforeEach, expect, test } from "bun:test"
import { Hono } from "hono"
import { setupTestPlatform } from "./_setup-platform.ts"
import type { ApiKeyGroupId, ApiKeyId, UserId } from "../src/repo/branded-ids.ts"
import type { FullAuthCtx } from "../src/shared/credential-auth.ts"
import { apiKeyGroupsRouter } from "../src/control-plane/api-key-groups/routes.ts"
import { controlPlane } from "../src/control-plane/routes.ts"
import { createApiKey } from "../src/control-plane/lib/api-keys.ts"

let repo: ReturnType<typeof setupTestPlatform>["repo"]
beforeEach(() => { ({ repo } = setupTestPlatform()) })

const ALICE = "u_alice" as UserId
const BOB = "u_bob" as UserId
const asUser = (userId: UserId): FullAuthCtx => ({ authKind: "session", isUser: true, userId })
const asAdmin = (userId: UserId): FullAuthCtx => ({ authKind: "session", isAdmin: true, userId })
const MISSING_GROUP = "kg_00000000000000000000000000000000"

function call(auth: FullAuthCtx, method: string, path: string, body?: unknown): Promise<Response> {
  const app = new Hono()
  app.use("*", (c, next) => { c.set("auth", auth); return next() })
  app.route("/api/key-groups", apiKeyGroupsRouter)
  const init: RequestInit = body === undefined ? { method } : { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
  return app.request(`/api/key-groups${path}`, init)
}

async function newGroup(auth: FullAuthCtx, name: string): Promise<string> {
  const res = await call(auth, "POST", "/", { name })
  expect(res.status).toBe(201)
  return ((await res.json()) as { group: { id: string } }).group.id
}

const errorCode = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code

test("every route answers 403 without a signed-in user", async () => {
  const anonymous: FullAuthCtx[] = [{}, { authKind: "apiKey", apiKeyId: "k1" as ApiKeyId }, { authKind: "session", isAdmin: true }]
  const routes: Array<[string, string, unknown?]> = [
    ["GET", "/"], ["POST", "/", { name: "x" }], ["PATCH", `/${MISSING_GROUP}`, { name: "x" }], ["DELETE", `/${MISSING_GROUP}`],
    ["PUT", "/order", { ids: [] }], ["PUT", "/members/k1", { group_id: null }],
  ]
  for (const auth of anonymous) {
    for (const [method, path, body] of routes) {
      const res = await call(auth, method, path, body)
      expect(`${method} ${path} ${res.status}`).toBe(`${method} ${path} 403`)
      expect(await errorCode(res)).toBe("user_required")
    }
  }
})

test("the control plane mounts the router at /api/key-groups", async () => {
  const res = await controlPlane.request("/api/key-groups")
  expect(res.status).toBe(403)
})

test("create, list and rename a group", async () => {
  const id = await newGroup(asUser(ALICE), "  Work  ")
  await newGroup(asUser(ALICE), "Home")
  const list = await call(asUser(ALICE), "GET", "/")
  expect(list.status).toBe(200)
  expect(list.headers.get("cache-control")).toBe("no-store")
  expect(await list.json()).toEqual({ groups: [{ id, name: "Work", sort_order: 0 }, { id: expect.any(String), name: "Home", sort_order: 1 }], memberships: {} })
  const renamed = await call(asUser(ALICE), "PATCH", `/${id}`, { name: "Office" })
  expect(renamed.status).toBe(200)
  expect(await renamed.json()).toEqual({ group: { id, name: "Office", sort_order: 0 } })
})

test("names: blank, too long and malformed bodies are 400; a clash is 409", async () => {
  const id = await newGroup(asUser(ALICE), "Work")
  await newGroup(asUser(ALICE), "Home")
  const cases: Array<[string, string, unknown, number, string]> = [
    ["POST", "/", { name: "   " }, 400, "invalid_name"],
    ["POST", "/", { name: "x".repeat(65) }, 400, "invalid_name"],
    ["POST", "/", { title: "x" }, 400, "invalid_body"],
    ["POST", "/", { name: "work" }, 409, "name_taken"],
    ["PATCH", `/${id}`, { name: "HOME" }, 409, "name_taken"],
    ["PATCH", `/${id}`, { name: "" }, 400, "invalid_name"],
  ]
  for (const [method, path, body, status, code] of cases) {
    const res = await call(asUser(ALICE), method, path, body)
    expect(`${method} ${JSON.stringify(body)} ${res.status} ${await errorCode(res)}`).toBe(`${method} ${JSON.stringify(body)} ${status} ${code}`)
  }
  expect((await call(asUser(ALICE), "POST", "/", { name: "x".repeat(64) })).status).toBe(201)
})

test("users never see or rename each other's groups", async () => {
  const alices = await newGroup(asUser(ALICE), "Work")
  expect(await (await call(asUser(BOB), "GET", "/")).json()).toEqual({ groups: [], memberships: {} })
  const res = await call(asUser(BOB), "PATCH", `/${alices}`, { name: "Mine now" })
  expect(res.status).toBe(404)
  expect((await call(asUser(BOB), "PATCH", "/not-an-id", { name: "x" })).status).toBe(404)
  expect((await repo.apiKeyGroups.listByUser(ALICE)).map(g => g.name)).toEqual(["Work"])
})

test("an admin groups with their own groups, separate from users'", async () => {
  await newGroup(asUser(ALICE), "Work")
  expect(await (await call(asAdmin("u_admin" as UserId), "GET", "/")).json()).toEqual({ groups: [], memberships: {} })
})
```

- [ ] **Step 2: Run and watch them fail**

Run (from `vnext/packages/gateway`): `bun test tests/api-key-groups-routes.test.ts`
Expected: FAIL with `Cannot find module '../src/control-plane/api-key-groups/routes.ts'`.

- [ ] **Step 3: Write the router (GET, POST, PATCH and the shared helpers)**

Create `vnext/packages/gateway/src/control-plane/api-key-groups/routes.ts`:

```ts
import { Hono, type MiddlewareHandler } from "hono"
import { z } from "zod"
import type { Env } from "../../app.ts"
import { getRepo } from "../../repo/index.ts"
import type { ApiKeyGroupId, ApiKeyId, UserId } from "../../repo/branded-ids.ts"
import type { ApiKeyGroup } from "../../repo/types.ts"
import type { FullAuthCtx } from "../../shared/credential-auth.ts"

interface Viewer { userId: UserId; isAdmin: boolean }
type Vars = { auth: FullAuthCtx | undefined; viewer: Viewer }
type RouterEnv = { Bindings: Env; Variables: Vars }

export const API_KEY_GROUP_NAME_MAX = 64
const NO_STORE = { "cache-control": "no-store" }
const fail = (status: 400 | 403 | 404 | 409, code: string) =>
  new Response(JSON.stringify({ error: { code } }), { status, headers: { "content-type": "application/json", ...NO_STORE } })
const notFound = () => fail(404, "not_found")

const groupId = z.string().regex(/^kg_[0-9a-f]{32}$/).transform(value => value as ApiKeyGroupId)
const keyId = z.string().min(1).max(200).transform(value => value as ApiKeyId)
const nameBody = z.object({ name: z.string() })
const orderBody = z.object({ ids: z.array(z.string()).max(1000) })
const memberBody = z.object({ group_id: z.string().nullable() })

/** Trimmed and 1–64 characters long (counted in code points), or null. */
export function cleanGroupName(raw: string): string | null {
  const name = raw.trim()
  const length = [...name].length
  return length >= 1 && length <= API_KEY_GROUP_NAME_MAX ? name : null
}

const toDto = (group: ApiKeyGroup) => ({ id: group.id, name: group.name, sort_order: group.sortOrder })
const readJson = (c: { req: { json: () => Promise<unknown> } }) => c.req.json().catch(() => null)

/** The keys `GET /api/keys` lists for this viewer: every key for an admin, owned and assigned ones for a user. */
async function visibleKeys(viewer: Viewer): Promise<ReadonlySet<ApiKeyId> | "all"> {
  return viewer.isAdmin ? "all" : new Set(await getRepo().apiKeys.listAccessibleIds(viewer.userId))
}

async function canSeeKey(viewer: Viewer, id: ApiKeyId): Promise<boolean> {
  if (viewer.isAdmin) return (await getRepo().apiKeys.getById(id)) !== null
  return (await getRepo().apiKeys.listAccessibleIds(viewer.userId)).includes(id)
}

/** Grouping belongs to a person: a signed-in admin or user. API-key-only sessions have no userId and get 403. */
const requireUser: MiddlewareHandler<RouterEnv> = async (c, next) => {
  const auth = c.get("auth")
  if (!auth?.userId || !(auth.isAdmin === true || auth.isUser === true)) return fail(403, "user_required")
  c.set("viewer", { userId: auth.userId, isAdmin: auth.isAdmin === true })
  await next()
}

/** `/api/key-groups`: each signed-in user's own grouping of the keys they can see. */
export const apiKeyGroupsRouter = new Hono<RouterEnv>()
apiKeyGroupsRouter.use("*", requireUser)

apiKeyGroupsRouter.get("/", async (c) => {
  const viewer = c.get("viewer")
  const repo = getRepo()
  const [groups, members, visible] = await Promise.all([
    repo.apiKeyGroups.listByUser(viewer.userId), repo.apiKeyGroups.listMembers(viewer.userId), visibleKeys(viewer),
  ])
  // Rows of keys the user was unassigned from stay in the table; they only drop out of the answer.
  const memberships: Record<string, string> = {}
  for (const member of members) if (visible === "all" || visible.has(member.keyId)) memberships[member.keyId] = member.groupId
  return c.json({ groups: groups.map(toDto), memberships }, 200, NO_STORE)
})

apiKeyGroupsRouter.post("/", async (c) => {
  const parsed = nameBody.safeParse(await readJson(c))
  if (!parsed.success) return fail(400, "invalid_body")
  const name = cleanGroupName(parsed.data.name)
  if (name === null) return fail(400, "invalid_name")
  const created = await getRepo().apiKeyGroups.create(c.get("viewer").userId, name)
  if (created === "name_taken") return fail(409, "name_taken")
  return c.json({ group: toDto(created) }, 201, NO_STORE)
})

apiKeyGroupsRouter.patch("/:id", async (c) => {
  const id = groupId.safeParse(c.req.param("id"))
  if (!id.success) return notFound()
  const parsed = nameBody.safeParse(await readJson(c))
  if (!parsed.success) return fail(400, "invalid_body")
  const name = cleanGroupName(parsed.data.name)
  if (name === null) return fail(400, "invalid_name")
  const result = await getRepo().apiKeyGroups.rename(c.get("viewer").userId, id.data, name)
  if (result === "not_found") return notFound()
  if (result === "name_taken") return fail(409, "name_taken")
  return c.json({ group: toDto(result) }, 200, NO_STORE)
})
```

`orderBody`, `memberBody`, `keyId` and `canSeeKey` are used in Tasks 6 and 7. If lint warns about them in between, that is expected and gone after Task 7. Do not delete them.

- [ ] **Step 4: Mount the router**

In `vnext/packages/gateway/src/control-plane/routes.ts`, after `import { upstreamGroupsRouter, upstreamQuotaRouter } from './quota-balance/routes.ts'`:

```ts
import { apiKeyGroupsRouter } from './api-key-groups/routes.ts'
```

and after `controlPlane.route('/api/upstream-groups', upstreamGroupsRouter)`:

```ts
controlPlane.route('/api/key-groups', apiKeyGroupsRouter)
```

- [ ] **Step 5: Run the tests**

Run: `bun test tests/api-key-groups-routes.test.ts`
Expected: PASS (6 tests). The `use("*")` guard answers before route matching, so the 403 table passes even for the routes added in Tasks 6–7.

- [ ] **Step 6: Commit**

```bash
git add vnext/packages/gateway/src/control-plane vnext/packages/gateway/tests/api-key-groups-routes.test.ts
git commit -m "feat(vnext/gateway): /api/key-groups list, create and rename

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 6: Router: DELETE (empty only) and PUT /order

**Files:**
- Modify: `vnext/packages/gateway/src/control-plane/api-key-groups/routes.ts`
- Test: `vnext/packages/gateway/tests/api-key-groups-routes.test.ts`

- [ ] **Step 1: Add the failing tests**

Append to `tests/api-key-groups-routes.test.ts`:

```ts
test("DELETE on a group that still holds a key is 409 group_not_empty and changes nothing", async () => {
  const key = await createApiKey("k", ALICE)
  const id = await newGroup(asUser(ALICE), "Work")
  await repo.apiKeyGroups.setMembership(ALICE, key.id, id as ApiKeyGroupId)
  const res = await call(asUser(ALICE), "DELETE", `/${id}`)
  expect(res.status).toBe(409)
  expect(await errorCode(res)).toBe("group_not_empty")
  expect(await (await call(asUser(ALICE), "GET", "/")).json()).toEqual({ groups: [{ id, name: "Work", sort_order: 0 }], memberships: { [key.id]: id } })
})

test("DELETE removes an empty group; a foreign or unknown one is 404", async () => {
  const id = await newGroup(asUser(ALICE), "Work")
  expect((await call(asUser(BOB), "DELETE", `/${id}`)).status).toBe(404)
  expect((await call(asUser(ALICE), "DELETE", `/${MISSING_GROUP}`)).status).toBe(404)
  const res = await call(asUser(ALICE), "DELETE", `/${id}`)
  expect(res.status).toBe(204)
  expect(await repo.apiKeyGroups.listByUser(ALICE)).toEqual([])
})

test("an admin cannot delete a group holding any existing key", async () => {
  const admin = "u_admin" as UserId
  const key = await createApiKey("k", ALICE)
  const id = await newGroup(asAdmin(admin), "Ops")
  await repo.apiKeyGroups.setMembership(admin, key.id, id as ApiKeyGroupId)
  expect((await call(asAdmin(admin), "DELETE", `/${id}`)).status).toBe(409)
})

test("PUT /order takes exactly the user's group ids", async () => {
  const a = await newGroup(asUser(ALICE), "A")
  const b = await newGroup(asUser(ALICE), "B")
  const bobs = await newGroup(asUser(BOB), "Bob's")
  for (const ids of [[a], [a, a], [a, bobs], [a, b, bobs], [a, "nope"]]) {
    const res = await call(asUser(ALICE), "PUT", "/order", { ids })
    expect(`${JSON.stringify(ids)} ${res.status}`).toBe(`${JSON.stringify(ids)} 400`)
    expect(await errorCode(res)).toBe("invalid_order")
  }
  expect((await call(asUser(ALICE), "PUT", "/order", { ids: "a" })).status).toBe(400)
  const res = await call(asUser(ALICE), "PUT", "/order", { ids: [b, a] })
  expect(res.status).toBe(204)
  expect(((await (await call(asUser(ALICE), "GET", "/")).json()) as { groups: { name: string }[] }).groups.map(g => g.name)).toEqual(["B", "A"])
})
```

- [ ] **Step 2: Run and watch them fail**

Run: `bun test tests/api-key-groups-routes.test.ts`
Expected: the four new tests FAIL with status 404 (no such route).

- [ ] **Step 3: Implement**

Append to `src/control-plane/api-key-groups/routes.ts`:

```ts
apiKeyGroupsRouter.delete("/:id", async (c) => {
  const id = groupId.safeParse(c.req.param("id"))
  if (!id.success) return notFound()
  const viewer = c.get("viewer")
  const result = await getRepo().apiKeyGroups.delete(viewer.userId, id.data, await visibleKeys(viewer))
  if (result === "not_found") return notFound()
  if (result === "not_empty") return fail(409, "group_not_empty")
  return c.body(null, 204, NO_STORE)
})

apiKeyGroupsRouter.put("/order", async (c) => {
  const parsed = orderBody.safeParse(await readJson(c))
  if (!parsed.success) return fail(400, "invalid_body")
  const userId = c.get("viewer").userId
  const own = (await getRepo().apiKeyGroups.listByUser(userId)).map(group => group.id)
  const ordered = parsed.data.ids.flatMap(raw => own.filter(id => id === raw))
  if (parsed.data.ids.length !== own.length || ordered.length !== own.length || new Set(ordered).size !== own.length) return fail(400, "invalid_order")
  await getRepo().apiKeyGroups.reorder(userId, ordered)
  return c.body(null, 204, NO_STORE)
})
```

- [ ] **Step 4: Run the tests**

Run: `bun test tests/api-key-groups-routes.test.ts`
Expected: PASS (10 tests).

- [ ] **Step 5: Commit**

```bash
git add vnext/packages/gateway/src/control-plane/api-key-groups/routes.ts vnext/packages/gateway/tests/api-key-groups-routes.test.ts
git commit -m "feat(vnext/gateway): delete empty key groups and reorder them

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 7: Router: PUT /members/:keyId and visibility rules

**Files:**
- Modify: `vnext/packages/gateway/src/control-plane/api-key-groups/routes.ts`
- Test: `vnext/packages/gateway/tests/api-key-groups-routes.test.ts`

- [ ] **Step 1: Add the failing tests**

Append to the route test file:

```ts
const put = (auth: FullAuthCtx, keyIdValue: string, group_id: string | null) => call(auth, "PUT", `/members/${keyIdValue}`, { group_id })
const membershipsOf = async (auth: FullAuthCtx) => ((await (await call(auth, "GET", "/")).json()) as { memberships: Record<string, string> }).memberships

test("an owner moves a key into a group, between groups and out again", async () => {
  const key = await createApiKey("k", ALICE)
  const work = await newGroup(asUser(ALICE), "Work")
  const home = await newGroup(asUser(ALICE), "Home")
  expect((await put(asUser(ALICE), key.id, work)).status).toBe(204)
  expect(await membershipsOf(asUser(ALICE))).toEqual({ [key.id]: work })
  expect((await put(asUser(ALICE), key.id, home)).status).toBe(204)
  expect(await membershipsOf(asUser(ALICE))).toEqual({ [key.id]: home })
  expect((await put(asUser(ALICE), key.id, null)).status).toBe(204)
  expect(await membershipsOf(asUser(ALICE))).toEqual({})
})

test("an assignee groups an assigned key without the right to manage it", async () => {
  const key = await createApiKey("shared", BOB)
  await repo.keyAssignments.assign(key.id, ALICE, BOB)
  const mine = await newGroup(asUser(ALICE), "From Bob")
  expect((await put(asUser(ALICE), key.id, mine)).status).toBe(204)
  expect(await membershipsOf(asUser(ALICE))).toEqual({ [key.id]: mine })
  expect(await membershipsOf(asUser(BOB))).toEqual({})
})

test("a key the user cannot see, an unknown key, or another user's group is 404", async () => {
  const bobsKey = await createApiKey("private", BOB)
  const aliceKey = await createApiKey("mine", ALICE)
  const mine = await newGroup(asUser(ALICE), "Mine")
  const bobsGroup = await newGroup(asUser(BOB), "Bob's")
  expect((await put(asUser(ALICE), bobsKey.id, mine)).status).toBe(404)
  expect((await put(asUser(ALICE), "no-such-key", mine)).status).toBe(404)
  expect((await put(asUser(ALICE), aliceKey.id, bobsGroup)).status).toBe(404)
  expect((await put(asUser(ALICE), aliceKey.id, "not-a-group")).status).toBe(404)
  expect((await call(asUser(ALICE), "PUT", `/members/${aliceKey.id}`, { group: mine })).status).toBe(400)
  expect(await membershipsOf(asUser(ALICE))).toEqual({})
})

test("an admin groups any key", async () => {
  const admin = "u_admin" as UserId
  const key = await createApiKey("k", ALICE)
  const ops = await newGroup(asAdmin(admin), "Ops")
  expect((await put(asAdmin(admin), key.id, ops)).status).toBe(204)
  expect(await membershipsOf(asAdmin(admin))).toEqual({ [key.id]: ops })
})

test("GET drops a key the user was unassigned from; reassigning brings its old group back", async () => {
  const key = await createApiKey("shared", BOB)
  await repo.keyAssignments.assign(key.id, ALICE, BOB)
  const mine = await newGroup(asUser(ALICE), "From Bob")
  await put(asUser(ALICE), key.id, mine)
  await repo.keyAssignments.unassign(key.id, ALICE)
  expect(await membershipsOf(asUser(ALICE))).toEqual({})
  await repo.keyAssignments.assign(key.id, ALICE, BOB)
  expect(await membershipsOf(asUser(ALICE))).toEqual({ [key.id]: mine })
})

test("a group holding only an unassigned key's leftover row can be deleted", async () => {
  const key = await createApiKey("shared", BOB)
  await repo.keyAssignments.assign(key.id, ALICE, BOB)
  const mine = await newGroup(asUser(ALICE), "From Bob")
  await put(asUser(ALICE), key.id, mine)
  await repo.keyAssignments.unassign(key.id, ALICE)
  expect((await call(asUser(ALICE), "DELETE", `/${mine}`)).status).toBe(204)
})
```

- [ ] **Step 2: Run and watch them fail**

Run: `bun test tests/api-key-groups-routes.test.ts`
Expected: the new tests that use `put` FAIL with 404 where 204 is expected.

- [ ] **Step 3: Implement**

Append to `src/control-plane/api-key-groups/routes.ts`:

```ts
apiKeyGroupsRouter.put("/members/:keyId", async (c) => {
  const key = keyId.safeParse(c.req.param("keyId"))
  if (!key.success) return notFound()
  const parsed = memberBody.safeParse(await readJson(c))
  if (!parsed.success) return fail(400, "invalid_body")
  const viewer = c.get("viewer")
  // Grouping needs only sight of the key, not the right to manage it.
  if (!(await canSeeKey(viewer, key.data))) return notFound()
  let target: ApiKeyGroupId | null = null
  if (parsed.data.group_id !== null) {
    const id = groupId.safeParse(parsed.data.group_id)
    if (!id.success) return notFound()
    target = id.data
  }
  if (!(await getRepo().apiKeyGroups.setMembership(viewer.userId, key.data, target))) return notFound()
  return c.body(null, 204, NO_STORE)
})
```

- [ ] **Step 4: Run all gateway tests for the feature, plus the guards**

Run (from `vnext/packages/gateway`):
```bash
bun test tests/api-key-groups-routes.test.ts tests/api-key-groups-repo.sqlite.test.ts tests/architecture tests/migrations.test.ts tests/control-plane-api-keys.test.ts
```
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add vnext/packages/gateway/src/control-plane/api-key-groups/routes.ts vnext/packages/gateway/tests/api-key-groups-routes.test.ts
git commit -m "feat(vnext/gateway): move keys between a user's key groups

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 8: i18n strings

**Files:**
- Modify: `vnext/packages/gateway/src/shared/edge/ui-pages/i18n.ts` (en block: after `"dash.deleteKey": "Delete key",` around line 1132; zh block: after `"dash.deleteKey": "删除密钥",` around line 2949)

The dictionary sits inside a template literal in `renderI18nScript()`, so a literal `"` inside an English string must be written `\\\"` (as `dash.confirmDeleteKey` does); a plain `\"` breaks the page script. (Plan fixed during execution.)

These go in before the components because the component tests read real English text through `installDictionary("en")`. Existing keys are reused where they fit: `dash.delete`, `dash.cancel`, `dash.save`.

- [ ] **Step 1: Add the English keys**

After `"dash.deleteKey": "Delete key",` in the **en** block:

```ts
      "dash.keyGroupNew": "New group",
      "dash.keyGroupNewTitle": "New key group",
      "dash.keyGroupRenameTitle": "Rename key group",
      "dash.keyGroupName": "Group name",
      "dash.keyGroupCreate": "Create",
      "dash.keyGroupCount": "{n} key(s)",
      "dash.keyGroupRename": "Rename group",
      "dash.keyGroupDelete": "Delete group",
      "dash.keyGroupDeleteBlocked": "Move this group's keys out before deleting it",
      "dash.keyGroupConfirmDelete": "Delete group \\\"{name}\\\"?",
      "dash.keyGroupConfirmDeleteDesc": "The group is empty. No key is changed.",
      "dash.keyGroupMoveUp": "Move group up",
      "dash.keyGroupMoveDown": "Move group down",
      "dash.keyGroupMoveTo": "Move to group…",
      "dash.keyGroupNewEllipsis": "New group…",
      "dash.keyGroupRemoveFrom": "Remove from group",
      "dash.keyGroupErrNameTaken": "You already have a group with this name",
      "dash.keyGroupErrName": "A group name has 1 to 64 characters",
      "dash.keyGroupErrNotEmpty": "The group still holds keys. Move them out first.",
      "dash.keyGroupErrNotFound": "The group or key no longer exists. Refresh the page.",
      "dash.keyGroupErrOrder": "Your groups changed elsewhere. Refresh the page.",
```

- [ ] **Step 2: Add the Chinese keys**

After `"dash.deleteKey": "删除密钥",` in the **zh** block:

```ts
      "dash.keyGroupNew": "新建分组",
      "dash.keyGroupNewTitle": "新建密钥分组",
      "dash.keyGroupRenameTitle": "重命名密钥分组",
      "dash.keyGroupName": "分组名称",
      "dash.keyGroupCreate": "创建",
      "dash.keyGroupCount": "{n} 个密钥",
      "dash.keyGroupRename": "重命名分组",
      "dash.keyGroupDelete": "删除分组",
      "dash.keyGroupDeleteBlocked": "请先把组内的密钥移出，再删除分组",
      "dash.keyGroupConfirmDelete": "删除分组“{name}”？",
      "dash.keyGroupConfirmDeleteDesc": "该分组为空，不会改动任何密钥。",
      "dash.keyGroupMoveUp": "上移分组",
      "dash.keyGroupMoveDown": "下移分组",
      "dash.keyGroupMoveTo": "移动到分组…",
      "dash.keyGroupNewEllipsis": "新建分组…",
      "dash.keyGroupRemoveFrom": "移出分组",
      "dash.keyGroupErrNameTaken": "已有同名分组",
      "dash.keyGroupErrName": "分组名称须为 1 到 64 个字符",
      "dash.keyGroupErrNotEmpty": "分组内仍有密钥，请先移出",
      "dash.keyGroupErrNotFound": "分组或密钥已不存在，请刷新页面",
      "dash.keyGroupErrOrder": "分组已在别处变更，请刷新页面",
```

- [ ] **Step 3: Run the i18n guards**

Run (from `vnext/packages/gateway`): `bun test tests/i18n-keys.test.ts tests/i18n-interpolation.test.ts`
Expected: PASS (both locales define the same keys; `{n}` and `{name}` appear in both).

- [ ] **Step 4: Commit**

```bash
git add vnext/packages/gateway/src/shared/edge/ui-pages/i18n.ts
git commit -m "feat(vnext/dashboard): strings for API key groups

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 9: Dashboard API client and error text

**Files:**
- Create: `vnext/apps/dashboard/src/api/key-groups.ts`
- Create: `vnext/apps/dashboard/src/tabs/keys/key-group-errors.ts`
- Test: `vnext/apps/dashboard/src/tabs/keys/key-group-errors.test.ts`

- [ ] **Step 1: Write the failing test**

`vnext/apps/dashboard/src/tabs/keys/key-group-errors.test.ts`:

```ts
import { afterEach, beforeEach, expect, test } from "bun:test"
import { ApiError } from "../../api/client"
import { installDictionary } from "../../state/i18n-fixture"
import { t } from "../../state/i18n"
import { keyGroupErrorText } from "./key-group-errors"

let restore: () => void = () => {}
beforeEach(() => { restore = installDictionary("en") })
afterEach(() => restore())

const refusal = (status: number, code: string) => new ApiError(status, { error: { code } }, `HTTP ${status}`)

test("server codes get their own wording", () => {
  const cases: Array<[ApiError, string]> = [
    [refusal(409, "name_taken"), "You already have a group with this name"],
    [refusal(400, "invalid_name"), "A group name has 1 to 64 characters"],
    [refusal(409, "group_not_empty"), "The group still holds keys. Move them out first."],
    [refusal(404, "not_found"), "The group or key no longer exists. Refresh the page."],
    [refusal(400, "invalid_order"), "Your groups changed elsewhere. Refresh the page."],
  ]
  for (const [error, text] of cases) expect(keyGroupErrorText(error, t)).toBe(text)
})

test("anything else falls back to the error message", () => {
  expect(keyGroupErrorText(refusal(500, "boom"), t)).toBe("HTTP 500")
  expect(keyGroupErrorText(new Error("offline"), t)).toBe("offline")
  expect(keyGroupErrorText("odd", t)).toBe("odd")
})
```

- [ ] **Step 2: Run and watch it fail**

Run (from `vnext`): `bun test apps/dashboard/src/tabs/keys/key-group-errors.test.ts`
Expected: FAIL with `Cannot find module './key-group-errors'`.

- [ ] **Step 3: Write the client**

`vnext/apps/dashboard/src/api/key-groups.ts`:

```ts
import { api } from "./client"

/** Matches the server's limit (`cleanGroupName` in the gateway's api-key-groups routes). */
export const KEY_GROUP_NAME_MAX = 64

export interface KeyGroup {
  id: string
  name: string
  sort_order: number
}

export interface KeyGroupsResponse {
  groups: KeyGroup[]
  /** key id → group id, only for keys the viewer can see. */
  memberships: Record<string, string>
}

const BASE = "/api/key-groups"
const one = (id: string) => `${BASE}/${encodeURIComponent(id)}`

export function listKeyGroups(): Promise<KeyGroupsResponse> {
  return api<KeyGroupsResponse>(BASE)
}

export async function createKeyGroup(name: string): Promise<KeyGroup> {
  return (await api<{ group: KeyGroup }>(BASE, { method: "POST", body: { name } })).group
}

export async function renameKeyGroup(id: string, name: string): Promise<KeyGroup> {
  return (await api<{ group: KeyGroup }>(one(id), { method: "PATCH", body: { name } })).group
}

export async function deleteKeyGroup(id: string): Promise<void> {
  await api(one(id), { method: "DELETE" })
}

export async function reorderKeyGroups(ids: string[]): Promise<void> {
  await api(`${BASE}/order`, { method: "PUT", body: { ids } })
}

export async function setKeyGroupMembership(keyId: string, groupId: string | null): Promise<void> {
  await api(`${BASE}/members/${encodeURIComponent(keyId)}`, { method: "PUT", body: { group_id: groupId } })
}
```

- [ ] **Step 4: Write the error mapper**

`vnext/apps/dashboard/src/tabs/keys/key-group-errors.ts`:

```ts
import { ApiError } from "../../api/client"
import type { Translate } from "../../state/quota-format"

function codeOf(error: unknown): string | null {
  if (!(error instanceof ApiError) || !error.body || typeof error.body !== "object") return null
  const detail = (error.body as { error?: unknown }).error
  if (!detail || typeof detail !== "object") return null
  const code = (detail as { code?: unknown }).code
  return typeof code === "string" ? code : null
}

/** User-facing text for a refused key-group call (`{ error: { code } }` bodies from /api/key-groups). */
export function keyGroupErrorText(error: unknown, t: Translate): string {
  switch (codeOf(error)) {
    case "name_taken": return t("dash.keyGroupErrNameTaken")
    case "invalid_name": return t("dash.keyGroupErrName")
    case "group_not_empty": return t("dash.keyGroupErrNotEmpty")
    case "not_found": return t("dash.keyGroupErrNotFound")
    case "invalid_order": return t("dash.keyGroupErrOrder")
    default: return error instanceof Error ? error.message : String(error)
  }
}
```

- [ ] **Step 5: Run the test**

Run (from `vnext`): `bun test apps/dashboard/src/tabs/keys/key-group-errors.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 6: Commit**

```bash
git add vnext/apps/dashboard/src/api/key-groups.ts vnext/apps/dashboard/src/tabs/keys/key-group-errors.ts vnext/apps/dashboard/src/tabs/keys/key-group-errors.test.ts
git commit -m "feat(vnext/dashboard): key groups API client and error text

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 10: Pure grouping helpers

**Files:**
- Create: `vnext/apps/dashboard/src/tabs/keys/key-grouping.ts`
- Test: `vnext/apps/dashboard/src/tabs/keys/key-grouping.test.ts`

- [ ] **Step 1: Write the failing tests**

`vnext/apps/dashboard/src/tabs/keys/key-grouping.test.ts`:

```ts
import { expect, test } from "bun:test"
import type { KeyGroup } from "../../api/key-groups"
import { applyOrder, groupKeys, moveGroupIds, moveMenuEntries, withMembership } from "./key-grouping"

const g = (id: string, sort_order: number, name = id.toUpperCase()): KeyGroup => ({ id, name, sort_order })
const keys = ["k1", "k2", "k3", "k4"].map(id => ({ id }))

test("groupKeys: ungrouped first, then every group in saved order, keys in list order", () => {
  const cases: Array<{ name: string; groups: KeyGroup[]; memberships: Record<string, string>; ungrouped: string[]; sections: Array<[string, string[]]> }> = [
    { name: "no groups", groups: [], memberships: {}, ungrouped: ["k1", "k2", "k3", "k4"], sections: [] },
    { name: "empty group still shown", groups: [g("a", 0)], memberships: {}, ungrouped: ["k1", "k2", "k3", "k4"], sections: [["a", []]] },
    { name: "saved order, not array order", groups: [g("b", 1), g("a", 0)], memberships: { k3: "b", k1: "b", k2: "a" }, ungrouped: ["k4"], sections: [["a", ["k2"]], ["b", ["k1", "k3"]]] },
    { name: "membership to an unknown group counts as ungrouped", groups: [g("a", 0)], memberships: { k1: "gone" }, ungrouped: ["k1", "k2", "k3", "k4"], sections: [["a", []]] },
  ]
  for (const c of cases) {
    const layout = groupKeys(keys, c.groups, c.memberships)
    expect({ name: c.name, ungrouped: layout.ungrouped.map(k => k.id), sections: layout.sections.map(s => [s.group.id, s.keys.map(k => k.id)]) })
      .toEqual({ name: c.name, ungrouped: c.ungrouped, sections: c.sections })
  }
})

test("moveGroupIds swaps with the neighbour and stops at either end", () => {
  const groups = [g("a", 0), g("b", 1), g("c", 2)]
  expect(moveGroupIds(groups, "b", -1)).toEqual(["b", "a", "c"])
  expect(moveGroupIds(groups, "b", 1)).toEqual(["a", "c", "b"])
  expect(moveGroupIds(groups, "a", -1)).toBeNull()
  expect(moveGroupIds(groups, "c", 1)).toBeNull()
  expect(moveGroupIds(groups, "zz", 1)).toBeNull()
})

test("applyOrder renumbers to the given order", () => {
  expect(applyOrder([g("a", 0), g("b", 1)], ["b", "a"])).toEqual([g("b", 0, "B"), g("a", 1, "A")])
})

test("withMembership sets, moves and clears without touching other keys", () => {
  expect(withMembership({ k1: "a" }, "k2", "b")).toEqual({ k1: "a", k2: "b" })
  expect(withMembership({ k1: "a" }, "k1", "b")).toEqual({ k1: "b" })
  expect(withMembership({ k1: "a", k2: "b" }, "k1", null)).toEqual({ k2: "b" })
})

test("moveMenuEntries lists groups in order, marks the current one, then New group and Remove", () => {
  const groups = [g("b", 1, "Beta"), g("a", 0, "Alpha")]
  expect(moveMenuEntries(groups, undefined)).toEqual([
    { kind: "group", id: "a", name: "Alpha", current: false },
    { kind: "group", id: "b", name: "Beta", current: false },
    { kind: "new" },
  ])
  expect(moveMenuEntries(groups, "b")).toEqual([
    { kind: "group", id: "a", name: "Alpha", current: false },
    { kind: "group", id: "b", name: "Beta", current: true },
    { kind: "new" },
    { kind: "remove" },
  ])
  expect(moveMenuEntries([], "gone")).toEqual([{ kind: "new" }])
})
```

- [ ] **Step 2: Run and watch it fail**

Run (from `vnext`): `bun test apps/dashboard/src/tabs/keys/key-grouping.test.ts`
Expected: FAIL with `Cannot find module './key-grouping'`.

- [ ] **Step 3: Implement**

`vnext/apps/dashboard/src/tabs/keys/key-grouping.ts`:

```ts
import type { KeyGroup } from "../../api/key-groups"

export interface KeySection<K> { group: KeyGroup; keys: K[] }
export interface KeyLayout<K> { ungrouped: K[]; sections: KeySection<K>[] }

export type MoveMenuEntry =
  | { kind: "group"; id: string; name: string; current: boolean }
  | { kind: "new" }
  | { kind: "remove" }

/** Stable, so groups with equal sort_order keep the server's (created_at) order. */
const inOrder = (groups: readonly KeyGroup[]): KeyGroup[] => [...groups].sort((a, b) => a.sort_order - b.sort_order)

/**
 * Ungrouped keys first (no header), then every group in its saved order, empty ones too. Keys keep their list order
 * inside a section. A membership that points at a group the viewer does not have counts as ungrouped.
 */
export function groupKeys<K extends { id: string }>(keys: readonly K[], groups: readonly KeyGroup[], memberships: Readonly<Record<string, string>>): KeyLayout<K> {
  const ordered = inOrder(groups)
  const buckets = new Map<string, K[]>(ordered.map(group => [group.id, []]))
  const ungrouped: K[] = []
  for (const key of keys) {
    const groupId = memberships[key.id]
    const bucket = groupId === undefined ? undefined : buckets.get(groupId)
    if (bucket) bucket.push(key)
    else ungrouped.push(key)
  }
  return { ungrouped, sections: ordered.map(group => ({ group, keys: buckets.get(group.id) ?? [] })) }
}

/** The group ids after moving `id` one place up (-1) or down (+1); null at either end or for an unknown id. */
export function moveGroupIds(groups: readonly KeyGroup[], id: string, delta: -1 | 1): string[] | null {
  const ids = inOrder(groups).map(group => group.id)
  const from = ids.indexOf(id)
  const to = from + delta
  const neighbour = ids[to]
  if (from < 0 || neighbour === undefined) return null
  ids[to] = id
  ids[from] = neighbour
  return ids
}

/** The groups renumbered 0, 1, 2 … in the order of `ids`, sorted. */
export function applyOrder(groups: readonly KeyGroup[], ids: readonly string[]): KeyGroup[] {
  const rank = new Map(ids.map((id, index) => [id, index]))
  return inOrder(groups.map(group => ({ ...group, sort_order: rank.get(group.id) ?? group.sort_order })))
}

export function withMembership(memberships: Readonly<Record<string, string>>, keyId: string, groupId: string | null): Record<string, string> {
  const { [keyId]: _previous, ...rest } = memberships
  return groupId === null ? rest : { ...rest, [keyId]: groupId }
}

/** The "Move to group…" menu of one key: the viewer's groups, then "New group…", then "Remove from group" when the key is in one. */
export function moveMenuEntries(groups: readonly KeyGroup[], currentGroupId: string | undefined): MoveMenuEntry[] {
  const ordered = inOrder(groups)
  const inGroup = currentGroupId !== undefined && ordered.some(group => group.id === currentGroupId)
  return [
    ...ordered.map((group): MoveMenuEntry => ({ kind: "group", id: group.id, name: group.name, current: group.id === currentGroupId })),
    { kind: "new" },
    ...(inGroup ? [{ kind: "remove" } as const] : []),
  ]
}
```

- [ ] **Step 4: Run the test**

Run: `bun test apps/dashboard/src/tabs/keys/key-grouping.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add vnext/apps/dashboard/src/tabs/keys/key-grouping.ts vnext/apps/dashboard/src/tabs/keys/key-grouping.test.ts
git commit -m "feat(vnext/dashboard): pure layout and menu helpers for key groups

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 11: Collapse state in localStorage

**Files:**
- Create: `vnext/apps/dashboard/src/tabs/keys/key-group-collapse.ts`
- Test: `vnext/apps/dashboard/src/tabs/keys/key-group-collapse.test.ts`

- [ ] **Step 1: Write the failing tests**

`vnext/apps/dashboard/src/tabs/keys/key-group-collapse.test.ts`:

```ts
import { expect, test } from "bun:test"
import { collapseStorageKey, readCollapsed, toggleCollapsed, writeCollapsed, type KeyValueStorage } from "./key-group-collapse"

function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial))
  return { data, getItem: key => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value) } }
}

test("the key is per user", () => {
  expect(collapseStorageKey("42")).toBe("vnext.keyGroups.collapsed.42")
})

test("a toggle written for one user is read back for that user only", () => {
  const storage = memoryStorage()
  const next = toggleCollapsed({}, "kg_a")
  writeCollapsed(storage, "u1", next, ["kg_a", "kg_b"])
  expect(readCollapsed(storage, "u1")).toEqual({ kg_a: true })
  expect(readCollapsed(storage, "u2")).toEqual({})
  expect(toggleCollapsed(next, "kg_a")).toEqual({})
})

test("writing drops ids of groups that no longer exist", () => {
  const storage = memoryStorage()
  writeCollapsed(storage, "u1", { kg_a: true, kg_gone: true }, ["kg_a"])
  expect(JSON.parse(storage.data.get("vnext.keyGroups.collapsed.u1") ?? "")).toEqual({ kg_a: true })
})

test("unreadable or odd stored values read as nothing collapsed", () => {
  for (const raw of ["not json", "[1,2]", "null", "\"x\"", "{\"kg_a\":\"yes\",\"kg_b\":true}"]) {
    const read = readCollapsed(memoryStorage({ "vnext.keyGroups.collapsed.u1": raw }), "u1")
    expect({ raw, read }).toEqual({ raw, read: raw.includes("kg_b") ? { kg_b: true } : {} })
  }
  expect(readCollapsed(null, "u1")).toEqual({})
})

test("a storage that throws (private mode, quota) never breaks the page", () => {
  const throwing: KeyValueStorage = { getItem: () => { throw new Error("denied") }, setItem: () => { throw new Error("quota") } }
  expect(readCollapsed(throwing, "u1")).toEqual({})
  expect(() => writeCollapsed(throwing, "u1", { kg_a: true }, ["kg_a"])).not.toThrow()
})
```

- [ ] **Step 2: Run and watch it fail**

Run (from `vnext`): `bun test apps/dashboard/src/tabs/keys/key-group-collapse.test.ts`
Expected: FAIL with `Cannot find module './key-group-collapse'`.

- [ ] **Step 3: Implement**

`vnext/apps/dashboard/src/tabs/keys/key-group-collapse.ts`:

```ts
import { useCallback, useEffect, useState } from "react"

/** Group id → collapsed. Only `true` entries are kept; a missing id is expanded. */
export type CollapsedGroups = Readonly<Record<string, boolean>>

export interface KeyValueStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export const collapseStorageKey = (userId: string) => `vnext.keyGroups.collapsed.${userId}`

/** The stored map for this user. Anything unreadable reads as nothing collapsed. Ids of unknown groups are harmless: nothing looks them up. */
export function readCollapsed(storage: KeyValueStorage | null, userId: string): CollapsedGroups {
  if (!storage) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(storage.getItem(collapseStorageKey(userId)) ?? "{}")
  } catch {
    return {}
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
  const out: Record<string, boolean> = {}
  for (const [id, value] of Object.entries(parsed)) if (value === true) out[id] = true
  return out
}

/** Saves the map, pruned to the groups that still exist so the entry does not grow forever. Storage errors are ignored: this is a view preference. */
export function writeCollapsed(storage: KeyValueStorage | null, userId: string, collapsed: CollapsedGroups, knownGroupIds: readonly string[]): void {
  const known = new Set(knownGroupIds)
  const kept = Object.fromEntries(Object.entries(collapsed).filter(([id, value]) => value && known.has(id)))
  try {
    storage?.setItem(collapseStorageKey(userId), JSON.stringify(kept))
  } catch {
    // Private mode or a full quota: the toggle still works for this page view.
  }
}

export function toggleCollapsed(current: CollapsedGroups, id: string): CollapsedGroups {
  if (current[id] === true) {
    const { [id]: _was, ...rest } = current
    return rest
  }
  return { ...current, [id]: true }
}

function browserStorage(): KeyValueStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

/** Collapse state of the signed-in user's key groups, kept in localStorage under `vnext.keyGroups.collapsed.<userId>`. */
export function useCollapsedKeyGroups(userId: string | null, groupIds: readonly string[]): [CollapsedGroups, (id: string) => void] {
  const [collapsed, setCollapsed] = useState<CollapsedGroups>({})
  useEffect(() => {
    setCollapsed(userId === null ? {} : readCollapsed(browserStorage(), userId))
  }, [userId])
  const toggle = useCallback((id: string) => {
    if (userId === null) return
    const next = toggleCollapsed(collapsed, id)
    setCollapsed(next)
    writeCollapsed(browserStorage(), userId, next, groupIds)
  }, [collapsed, groupIds, userId])
  return [collapsed, toggle]
}
```

- [ ] **Step 4: Run the test**

Run: `bun test apps/dashboard/src/tabs/keys/key-group-collapse.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add vnext/apps/dashboard/src/tabs/keys/key-group-collapse.ts vnext/apps/dashboard/src/tabs/keys/key-group-collapse.test.ts
git commit -m "feat(vnext/dashboard): remember collapsed key groups per user

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 12: Key groups store (optimistic, with rollback)

**Files:**
- Create: `vnext/apps/dashboard/src/state/key-groups.ts`
- Test: `vnext/apps/dashboard/src/state/key-groups.test.ts`

The controller is plain TypeScript, so it can be tested without a DOM. The test passes in its own `KeyGroupsApi` object. This is a stand-in for the HTTP client, not a repo, so the repo-fakes rule does not apply.

- [ ] **Step 1: Write the failing tests**

`vnext/apps/dashboard/src/state/key-groups.test.ts`:

```ts
import { expect, test } from "bun:test"
import type { KeyGroup } from "../api/key-groups"
import { KeyGroupsController, type KeyGroupsApi, type KeyGroupsSnapshot } from "./key-groups"

const g = (id: string, sort_order: number): KeyGroup => ({ id, name: id.toUpperCase(), sort_order })

/** A stand-in server: records calls, and refuses the next call when `refuseNext` is set. */
function server(groups: KeyGroup[], memberships: Record<string, string> = {}) {
  const calls: string[] = []
  const state = { refuseNext: false }
  const step = async (call: string) => {
    calls.push(call)
    if (state.refuseNext) { state.refuseNext = false; throw new Error("refused") }
  }
  const api: KeyGroupsApi = {
    list: async () => { await step("list"); return { groups, memberships } },
    create: async (name) => { await step(`create ${name}`); return { id: `new_${name}`, name, sort_order: groups.length } },
    rename: async (id, name) => { await step(`rename ${id} ${name}`); return { id, name, sort_order: 0 } },
    remove: async (id) => { await step(`remove ${id}`) },
    reorder: async (ids) => { await step(`reorder ${ids.join(",")}`) },
    setMembership: async (keyId, groupId) => { await step(`member ${keyId} ${groupId}`) },
  }
  return { api, calls, state }
}

function controller(api: KeyGroupsApi) {
  const seen: KeyGroupsSnapshot[] = []
  const errors: unknown[] = []
  const c = new KeyGroupsController(api, s => seen.push(s), e => errors.push(e))
  return { c, seen, errors }
}

test("load sorts groups and marks the snapshot loaded", async () => {
  const s = server([g("b", 1), g("a", 0)], { k1: "a" })
  const { c } = controller(s.api)
  expect(c.snapshot.loaded).toBe(false)
  await c.load()
  expect(c.snapshot).toEqual({ loaded: true, groups: [g("a", 0), g("b", 1)], memberships: { k1: "a" } })
})

test("a membership change shows before the server answers", async () => {
  const s = server([g("a", 0)])
  const { c, seen } = controller(s.api)
  await c.load()
  const done = c.setMembership("k1", "a")
  expect(seen.at(-1)?.memberships).toEqual({ k1: "a" })
  expect(await done).toBe(true)
  expect(s.calls).toEqual(["list", "member k1 a"])
})

test("a refused change is rolled back and reported", async () => {
  const s = server([g("a", 0), g("b", 1)], { k1: "a" })
  const { c, errors } = controller(s.api)
  await c.load()
  s.state.refuseNext = true
  expect(await c.remove("b")).toBe(false)
  expect(c.snapshot.groups.map(group => group.id)).toEqual(["a", "b"])
  s.state.refuseNext = true
  expect(await c.rename("a", "Renamed")).toBe(false)
  expect(c.snapshot.groups[0]?.name).toBe("A")
  s.state.refuseNext = true
  expect(await c.move("b", -1)).toBe(false)
  expect(c.snapshot.groups.map(group => group.id)).toEqual(["a", "b"])
  expect(errors).toHaveLength(3)
})

test("move reorders locally and sends the full id list; at an end it does nothing", async () => {
  const s = server([g("a", 0), g("b", 1)])
  const { c } = controller(s.api)
  await c.load()
  expect(await c.move("b", -1)).toBe(true)
  expect(c.snapshot.groups.map(group => [group.id, group.sort_order])).toEqual([["b", 0], ["a", 1]])
  expect(await c.move("b", -1)).toBe(false)
  expect(s.calls).toEqual(["list", "reorder b,a"])
})

test("create appends the server's group; createAndMove then moves the key into it", async () => {
  const s = server([g("a", 0)])
  const { c } = controller(s.api)
  await c.load()
  expect(await c.createAndMove("k1", "Fresh")).toBe(true)
  expect(c.snapshot.groups.map(group => group.id)).toEqual(["a", "new_Fresh"])
  expect(c.snapshot.memberships).toEqual({ k1: "new_Fresh" })
  s.state.refuseNext = true
  expect(await c.createAndMove("k2", "Clash")).toBe(false)
  expect(s.calls.filter(call => call.startsWith("member"))).toEqual(["member k1 new_Fresh"])
})

test("a failed load reports and stays unloaded", async () => {
  const s = server([])
  const { c, errors } = controller(s.api)
  s.state.refuseNext = true
  await c.load()
  expect(c.snapshot.loaded).toBe(false)
  expect(errors).toHaveLength(1)
})
```

- [ ] **Step 2: Run and watch it fail**

Run (from `vnext`): `bun test apps/dashboard/src/state/key-groups.test.ts`
Expected: FAIL with `Cannot find module './key-groups'`.

- [ ] **Step 3: Implement**

`vnext/apps/dashboard/src/state/key-groups.ts`:

```ts
import { useEffect, useMemo, useState } from "react"
import * as liveApi from "../api/key-groups"
import type { KeyGroup, KeyGroupsResponse } from "../api/key-groups"
import { applyOrder, moveGroupIds, withMembership } from "../tabs/keys/key-grouping"
import { keyGroupErrorText } from "../tabs/keys/key-group-errors"
import { useT } from "./i18n"
import { useToast } from "./toast"

export interface KeyGroupsApi {
  list(): Promise<KeyGroupsResponse>
  create(name: string): Promise<KeyGroup>
  rename(id: string, name: string): Promise<KeyGroup>
  remove(id: string): Promise<void>
  reorder(ids: string[]): Promise<void>
  setMembership(keyId: string, groupId: string | null): Promise<void>
}

export const LIVE_KEY_GROUPS_API: KeyGroupsApi = {
  list: liveApi.listKeyGroups,
  create: liveApi.createKeyGroup,
  rename: liveApi.renameKeyGroup,
  remove: liveApi.deleteKeyGroup,
  reorder: liveApi.reorderKeyGroups,
  setMembership: liveApi.setKeyGroupMembership,
}

export interface KeyGroupsSnapshot {
  loaded: boolean
  groups: KeyGroup[]
  memberships: Record<string, string>
}

export const EMPTY_KEY_GROUPS: KeyGroupsSnapshot = { loaded: false, groups: [], memberships: {} }

const sorted = (groups: readonly KeyGroup[]) => [...groups].sort((a, b) => a.sort_order - b.sort_order)

/**
 * The signed-in user's key groups. Every change shows at once. If the server refuses it, the snapshot from before
 * the change is restored and `onError` gets the refusal. A refusal can therefore also undo another change made
 * while it was in flight, which is acceptable for a view preference; reloading the page gives the server's truth.
 */
export class KeyGroupsController {
  private state: KeyGroupsSnapshot = EMPTY_KEY_GROUPS

  constructor(
    private readonly api: KeyGroupsApi,
    private readonly onChange: (snapshot: KeyGroupsSnapshot) => void,
    private readonly onError: (error: unknown) => void,
  ) {}

  get snapshot(): KeyGroupsSnapshot {
    return this.state
  }

  private set(next: KeyGroupsSnapshot): void {
    this.state = next
    this.onChange(next)
  }

  private async optimistic(next: KeyGroupsSnapshot, send: () => Promise<unknown>): Promise<boolean> {
    const before = this.state
    this.set(next)
    try {
      await send()
      return true
    } catch (error) {
      this.set(before)
      this.onError(error)
      return false
    }
  }

  async load(): Promise<void> {
    try {
      const response = await this.api.list()
      this.set({ loaded: true, groups: sorted(response.groups), memberships: response.memberships })
    } catch (error) {
      this.onError(error)
    }
  }

  /** Not optimistic: the id comes from the server. */
  async create(name: string): Promise<KeyGroup | null> {
    try {
      const group = await this.api.create(name)
      this.set({ ...this.state, groups: sorted([...this.state.groups, group]) })
      return group
    } catch (error) {
      this.onError(error)
      return null
    }
  }

  rename(id: string, name: string): Promise<boolean> {
    return this.optimistic({ ...this.state, groups: this.state.groups.map(group => (group.id === id ? { ...group, name } : group)) }, () => this.api.rename(id, name))
  }

  /** The UI offers this only for an empty group; the server still answers 409 if a key arrived meanwhile, and the group comes back. */
  remove(id: string): Promise<boolean> {
    return this.optimistic({ ...this.state, groups: this.state.groups.filter(group => group.id !== id) }, () => this.api.remove(id))
  }

  async move(id: string, delta: -1 | 1): Promise<boolean> {
    const ids = moveGroupIds(this.state.groups, id, delta)
    if (ids === null) return false
    return this.optimistic({ ...this.state, groups: applyOrder(this.state.groups, ids) }, () => this.api.reorder(ids))
  }

  setMembership(keyId: string, groupId: string | null): Promise<boolean> {
    return this.optimistic({ ...this.state, memberships: withMembership(this.state.memberships, keyId, groupId) }, () => this.api.setMembership(keyId, groupId))
  }

  async createAndMove(keyId: string, name: string): Promise<boolean> {
    const group = await this.create(name)
    return group === null ? false : this.setMembership(keyId, group.id)
  }
}

/** Key groups of `userId` (null: legacy session without a user, no grouping). Errors become toasts. */
export function useKeyGroups(userId: string | null): { snapshot: KeyGroupsSnapshot; controller: KeyGroupsController | null } {
  const { push: toast } = useToast()
  const t = useT()
  const [snapshot, setSnapshot] = useState<KeyGroupsSnapshot>(EMPTY_KEY_GROUPS)
  const controller = useMemo(
    () => (userId === null ? null : new KeyGroupsController(LIVE_KEY_GROUPS_API, setSnapshot, (error) => toast(keyGroupErrorText(error, t), "error"))),
    [userId, toast, t],
  )
  useEffect(() => {
    setSnapshot(EMPTY_KEY_GROUPS)
    void controller?.load()
  }, [controller])
  return { snapshot, controller }
}
```

- [ ] **Step 4: Run the test**

Run: `bun test apps/dashboard/src/state/key-groups.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add vnext/apps/dashboard/src/state/key-groups.ts vnext/apps/dashboard/src/state/key-groups.test.ts
git commit -m "feat(vnext/dashboard): key groups store with optimistic updates

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 13: Group header row and grouped table body

**Files:**
- Create: `vnext/apps/dashboard/src/tabs/keys/KeyGroupHeaderRow.tsx`
- Create: `vnext/apps/dashboard/src/tabs/keys/GroupedKeyRows.tsx`
- Test: `vnext/apps/dashboard/src/tabs/keys/KeyGroupRows.test.tsx`

- [ ] **Step 1: Write the failing component tests**

`vnext/apps/dashboard/src/tabs/keys/KeyGroupRows.test.tsx`:

```tsx
import { afterEach, beforeEach, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { installDictionary } from "../../state/i18n-fixture"
import { GroupedKeyRows } from "./GroupedKeyRows"
import { KeyGroupHeaderRow } from "./KeyGroupHeaderRow"
import { groupKeys } from "./key-grouping"

let restore: () => void = () => {}
beforeEach(() => { restore = installDictionary("en") })
afterEach(() => restore())

const noop = () => {}
const header = (props: Partial<Parameters<typeof KeyGroupHeaderRow>[0]> = {}) => renderToStaticMarkup(
  <table><tbody><KeyGroupHeaderRow group={{ id: "kg_a", name: "Work", sort_order: 0 }} count={2} collapsed={false} colSpan={6}
    canMoveUp canMoveDown onToggle={noop} onRename={noop} onDelete={noop} onMove={noop} {...props} /></tbody></table>)

test("the header spans every column and exposes its expanded state", () => {
  const html = header()
  expect(html).toContain('colspan="6"')
  expect(html).toContain('aria-expanded="true"')
  expect(html).toContain("Work")
  expect(html).toContain("2 key(s)")
  expect(header({ collapsed: true })).toContain('aria-expanded="false"')
})

test("delete is enabled only for an empty group, and otherwise says why", () => {
  const deleteButton = (html: string) => html.match(/<button[^>]*aria-label="Delete group"[^>]*>/)?.[0] ?? ""
  expect(deleteButton(header({ count: 0 }))).not.toContain("disabled")
  const full = header({ count: 2 })
  expect(deleteButton(full)).toContain('disabled=""')
  expect(full).toContain("Move this group&#x27;s keys out before deleting it")
})

test("move buttons follow the group's position", () => {
  const button = (html: string, label: string) => html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0] ?? ""
  const first = header({ canMoveUp: false })
  expect(button(first, "Move group up")).toContain('disabled=""')
  expect(button(first, "Move group down")).not.toContain("disabled")
})

const rows = (collapsed: Record<string, boolean>) => {
  const layout = groupKeys([{ id: "k1" }, { id: "k2" }, { id: "k3" }], [{ id: "kg_a", name: "A", sort_order: 0 }, { id: "kg_b", name: "B", sort_order: 1 }], { k2: "kg_a" })
  return renderToStaticMarkup(
    <table><tbody>
      <GroupedKeyRows layout={layout} collapsed={collapsed}
        renderRow={(key) => <tr><td>row-{key.id}</td></tr>}
        renderHeader={(section, position) => <tr><td>head-{section.group.id}-{position.first ? "first" : ""}-{position.last ? "last" : ""}-{position.collapsed ? "closed" : "open"}</td></tr>} />
    </tbody></table>)
}

test("ungrouped rows come first, then each group's header and rows", () => {
  const html = rows({})
  const order = [...html.matchAll(/(row-k\d|head-kg_\w)/g)].map(m => m[1])
  expect(order).toEqual(["row-k1", "row-k3", "head-kg_a", "row-k2", "head-kg_b"])
  expect(html).toContain("head-kg_a-first--open")
  expect(html).toContain("head-kg_b--last-open")
})

test("a collapsed group keeps its header and hides its rows", () => {
  const html = rows({ kg_a: true })
  expect(html).toContain("head-kg_a-first--closed")
  expect(html).not.toContain("row-k2")
  expect(html).toContain("row-k1")
})
```

- [ ] **Step 2: Run and watch it fail**

Run (from `vnext`): `bun test apps/dashboard/src/tabs/keys/KeyGroupRows.test.tsx`
Expected: FAIL with `Cannot find module './GroupedKeyRows'`.

- [ ] **Step 3: Implement the header row**

`vnext/apps/dashboard/src/tabs/keys/KeyGroupHeaderRow.tsx`:

```tsx
import { useId } from "react"
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, Pencil, Trash2 } from "lucide-react"
import type { KeyGroup } from "../../api/key-groups"
import { useT } from "../../state/i18n"
import { Button } from "../../ui/button"

interface Props {
  group: KeyGroup
  /** Keys of this group the viewer can see. */
  count: number
  collapsed: boolean
  colSpan: number
  canMoveUp: boolean
  canMoveDown: boolean
  onToggle: () => void
  onRename: () => void
  onDelete: () => void
  onMove: (delta: -1 | 1) => void
}

export function KeyGroupHeaderRow({ group, count, collapsed, colSpan, canMoveUp, canMoveDown, onToggle, onRename, onDelete, onMove }: Props) {
  const t = useT()
  const blockedNoteId = useId()
  const Chevron = collapsed ? ChevronRight : ChevronDown
  return (
    <tr className="bg-panel">
      <td colSpan={colSpan} className="px-3 py-1.5">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            aria-expanded={!collapsed}
            onClick={onToggle}
            className="flex min-w-0 items-center gap-2 rounded-md px-1 py-0.5 text-left text-sm font-medium text-fg cursor-pointer hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-text"
          >
            <Chevron className="size-4 shrink-0 text-fg-subtle" aria-hidden="true" />
            <span className="truncate">{group.name}</span>
            <span className="shrink-0 text-xs font-normal text-fg-subtle tabular-nums">{t("dash.keyGroupCount", { n: count })}</span>
          </button>
          <div className="flex shrink-0 items-center gap-1">
            <Button variant="ghost" size="icon-sm" disabled={!canMoveUp} onClick={() => onMove(-1)} title={t("dash.keyGroupMoveUp")} aria-label={t("dash.keyGroupMoveUp")}>
              <ArrowUp aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="icon-sm" disabled={!canMoveDown} onClick={() => onMove(1)} title={t("dash.keyGroupMoveDown")} aria-label={t("dash.keyGroupMoveDown")}>
              <ArrowDown aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="icon-sm" onClick={onRename} title={t("dash.keyGroupRename")} aria-label={t("dash.keyGroupRename")}>
              <Pencil aria-hidden="true" />
            </Button>
            {count === 0 ? (
              <Button variant="ghost" size="icon-sm" onClick={onDelete} title={t("dash.keyGroupDelete")} aria-label={t("dash.keyGroupDelete")} className="hover:text-danger">
                <Trash2 aria-hidden="true" />
              </Button>
            ) : (
              // A disabled button gets no hover or focus, so the reason sits on a focusable wrapper (same pattern as the pause badge in KeyRow).
              <span className="cursor-default" tabIndex={0} title={t("dash.keyGroupDeleteBlocked")} aria-describedby={blockedNoteId}>
                <Button variant="ghost" size="icon-sm" disabled aria-label={t("dash.keyGroupDelete")}>
                  <Trash2 aria-hidden="true" />
                </Button>
                <span id={blockedNoteId} className="sr-only">{t("dash.keyGroupDeleteBlocked")}</span>
              </span>
            )}
          </div>
        </div>
      </td>
    </tr>
  )
}
```

- [ ] **Step 4: Implement the grouped body**

`vnext/apps/dashboard/src/tabs/keys/GroupedKeyRows.tsx`:

```tsx
import { Fragment, type ReactNode } from "react"
import type { CollapsedGroups } from "./key-group-collapse"
import type { KeyLayout, KeySection } from "./key-grouping"

export interface SectionPosition { first: boolean; last: boolean; collapsed: boolean }

interface Props<K extends { id: string }> {
  layout: KeyLayout<K>
  collapsed: CollapsedGroups
  renderRow: (key: K) => ReactNode
  renderHeader: (section: KeySection<K>, position: SectionPosition) => ReactNode
}

/** Ungrouped rows (no header), then per group its header row and, unless collapsed, its rows. Collapsing only hides rows. */
export function GroupedKeyRows<K extends { id: string }>({ layout, collapsed, renderRow, renderHeader }: Props<K>) {
  const last = layout.sections.length - 1
  return (
    <>
      {layout.ungrouped.map((key) => <Fragment key={key.id}>{renderRow(key)}</Fragment>)}
      {layout.sections.map((section, index) => {
        const isCollapsed = collapsed[section.group.id] === true
        return (
          <Fragment key={section.group.id}>
            {renderHeader(section, { first: index === 0, last: index === last, collapsed: isCollapsed })}
            {isCollapsed ? null : section.keys.map((key) => <Fragment key={key.id}>{renderRow(key)}</Fragment>)}
          </Fragment>
        )
      })}
    </>
  )
}
```

- [ ] **Step 5: Run the test**

Run: `bun test apps/dashboard/src/tabs/keys/KeyGroupRows.test.tsx`
Expected: PASS (5 tests). If the apostrophe assertion fails because React escapes `'` differently, look at the actual HTML and match what it contains (React 19 writes `&#x27;`).

- [ ] **Step 6: Commit**

```bash
git add vnext/apps/dashboard/src/tabs/keys/KeyGroupHeaderRow.tsx vnext/apps/dashboard/src/tabs/keys/GroupedKeyRows.tsx vnext/apps/dashboard/src/tabs/keys/KeyGroupRows.test.tsx
git commit -m "feat(vnext/dashboard): collapsible key group header rows

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 14: "Move to group…" menu on KeyRow

**Files:**
- Modify: `vnext/apps/dashboard/src/tabs/keys/KeyRow.tsx`
- Test: `vnext/apps/dashboard/src/tabs/keys/KeyRow.groups.test.tsx`

Radix renders the menu content in a portal only while it is open, so a static render shows only the trigger. What the menu lists is already tested through `moveMenuEntries` (Task 10). This test checks that the trigger shows up exactly when grouping is on.

- [ ] **Step 1: Write the failing test**

`vnext/apps/dashboard/src/tabs/keys/KeyRow.groups.test.tsx`:

```tsx
import { afterEach, beforeEach, expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import type { ApiKeyDetail } from "../../api/keys"
import { installDictionary } from "../../state/i18n-fixture"
import { KeyRow } from "./KeyRow"

let restore: () => void = () => {}
beforeEach(() => { restore = installDictionary("en") })
afterEach(() => restore())

const key = { id: "key_1", name: "CI key", key: "gw_test_placeholder_1", created_at: "2026-11-01T00:00:00Z", last_used_at: null, owner_id: "u1", owner_name: "Owner", is_owner: false, assignees: [] } as unknown as ApiKeyDetail
const render = (props: Record<string, unknown> = {}) => renderToStaticMarkup(
  <table><tbody><KeyRow row={key} selected={false} canManage={false} busy={false} onSelect={() => {}} onDelete={() => {}} {...props} /></tbody></table>)

test("the move menu appears with grouping on, even for a key the viewer cannot manage", () => {
  const html = render({ groupMenu: { entries: [{ kind: "new" }], onPick: () => {} } })
  expect(html).toMatch(/<button[^>]*aria-label="Move to group…"[^>]*aria-haspopup="menu"|<button[^>]*aria-haspopup="menu"[^>]*aria-label="Move to group…"/)
})

test("without grouping (legacy session) there is no move menu", () => {
  expect(render()).not.toContain("Move to group…")
})
```

- [ ] **Step 2: Run and watch it fail**

Run (from `vnext`): `bun test apps/dashboard/src/tabs/keys/KeyRow.groups.test.tsx`
Expected: the first test FAILS (no such button), and the second PASSES.

- [ ] **Step 3: Implement**

In `vnext/apps/dashboard/src/tabs/keys/KeyRow.tsx`:

Replace the imports at the top with:

```tsx
import { Fragment, useId, useState } from "react"
import { Check, Copy, FolderInput, FolderPlus, Trash2 } from "lucide-react"
import type { ApiKeyDetail } from "../../api/keys"
import type { ProtectionPause } from "../../api/protection"
import { summarizeReason } from "../../components/protection-banner-model"
import { useT } from "../../state/i18n"
import { Badge } from "../../ui/badge"
import { Button } from "../../ui/button"
import { cn } from "../../ui/cn"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../../ui/dropdown-menu"
import { Td } from "../../ui/table"
import { timeAgo } from "../../state/time-ago"
import { formatUntil } from "../telemetry/telemetry-format"
import { copyToClipboard, fullDateTime, truncateKey } from "./helpers"
import type { MoveMenuEntry } from "./key-grouping"
```

Add to `interface Props` (after `resuming?: boolean`):

```tsx
  /** The viewer's "Move to group…" menu; absent when grouping is off (legacy sessions). */
  groupMenu?: { entries: MoveMenuEntry[]; onPick: (entry: MoveMenuEntry) => void }
```

Add `groupMenu` to the destructured parameters:

```tsx
export function KeyRow({ row, selected, canManage, busy, onSelect, onDelete, onRequests, pause, onResume, resuming = false, groupMenu }: Props) {
```

In the last `<Td className="text-right">`, insert this as the first child of `<div className="flex items-center justify-end gap-1">`, before the `onRequests` button:

```tsx
          {groupMenu ? (
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-sm" onClick={(event) => event.stopPropagation()} title={t("dash.keyGroupMoveTo")} aria-label={t("dash.keyGroupMoveTo")}>
                  <FolderInput aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              {/* The content is portalled, but React events still bubble to the row: stop them so a pick does not also select the key. */}
              <DropdownMenuContent align="end" onClick={(event) => event.stopPropagation()}>
                {groupMenu.entries.map((entry) => {
                  if (entry.kind === "group") {
                    return (
                      <DropdownMenuItem key={entry.id} disabled={entry.current} onSelect={() => groupMenu.onPick(entry)}>
                        {entry.current ? <Check aria-hidden="true" /> : <span aria-hidden="true" className="size-4" />}
                        <span className="truncate">{entry.name}</span>
                      </DropdownMenuItem>
                    )
                  }
                  if (entry.kind === "new") {
                    return (
                      <Fragment key="new">
                        {groupMenu.entries.length > 1 ? <DropdownMenuSeparator /> : null}
                        <DropdownMenuItem onSelect={() => groupMenu.onPick(entry)}>
                          <FolderPlus aria-hidden="true" />
                          {t("dash.keyGroupNewEllipsis")}
                        </DropdownMenuItem>
                      </Fragment>
                    )
                  }
                  return (
                    <DropdownMenuItem key="remove" onSelect={() => groupMenu.onPick(entry)}>
                      <span aria-hidden="true" className="size-4" />
                      {t("dash.keyGroupRemoveFrom")}
                    </DropdownMenuItem>
                  )
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
```

- [ ] **Step 4: Run the KeyRow tests**

Run: `bun test apps/dashboard/src/tabs/keys/KeyRow.groups.test.tsx apps/dashboard/src/tabs/keys/KeyRow.protection.test.tsx`
Expected: PASS (all). If the regex in the first test fails because of the attribute order, print the html with `console.log(html)` once, adjust the assertion to `toContain('aria-label="Move to group…"')` plus `toContain('aria-haspopup="menu"')`, and then remove the log.

- [ ] **Step 5: Commit**

```bash
git add vnext/apps/dashboard/src/tabs/keys/KeyRow.tsx vnext/apps/dashboard/src/tabs/keys/KeyRow.groups.test.tsx
git commit -m "feat(vnext/dashboard): Move to group menu on key rows

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 15: Name dialog and KeysTab wiring

**Files:**
- Create: `vnext/apps/dashboard/src/tabs/keys/KeyGroupNameDialog.tsx`
- Modify: `vnext/apps/dashboard/src/tabs/keys/KeysTab.tsx`

`KeysTab` is wiring only. The logic it calls is tested in Tasks 10–14. The verification here is typecheck, lint, the full dashboard suite and a manual check in the browser.

- [ ] **Step 1: Write the dialog**

`vnext/apps/dashboard/src/tabs/keys/KeyGroupNameDialog.tsx`:

```tsx
import { useState } from "react"
import { KEY_GROUP_NAME_MAX } from "../../api/key-groups"
import { useT } from "../../state/i18n"
import { Button } from "../../ui/button"
import { Dialog } from "../../ui/dialog"

interface Props {
  title: string
  initial: string
  submitLabel: string
  /** Resolves true when the change was accepted; the dialog then closes. A refusal is already a toast. */
  onSubmit: (name: string) => Promise<boolean>
  onClose: () => void
}

export function KeyGroupNameDialog({ title, initial, submitLabel, onSubmit, onClose }: Props) {
  const t = useT()
  const [name, setName] = useState(initial)
  const [busy, setBusy] = useState(false)
  const trimmed = name.trim()
  const valid = trimmed !== "" && [...trimmed].length <= KEY_GROUP_NAME_MAX

  const submit = async () => {
    if (!valid || busy) return
    setBusy(true)
    try {
      if (await onSubmit(trimmed)) onClose()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose() }}
      title={title}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>{t("dash.cancel")}</Button>
          <Button variant="primary" onClick={() => void submit()} disabled={!valid || busy}>{submitLabel}</Button>
        </>
      }
    >
      <label className="block text-sm">
        <span className="mb-1 block text-fg-muted">{t("dash.keyGroupName")}</span>
        <input
          type="text"
          value={name}
          maxLength={KEY_GROUP_NAME_MAX}
          autoFocus
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault()
              void submit()
            }
          }}
          className="w-full text-sm"
        />
      </label>
    </Dialog>
  )
}
```

- [ ] **Step 2: Wire `KeysTab.tsx`**

Replace the imports of `vnext/apps/dashboard/src/tabs/keys/KeysTab.tsx` with:

```tsx
import { useMemo, useRef, useState } from "react"
import { FolderPlus } from "lucide-react"
import type { KeyGroup } from "../../api/key-groups"
import type { ApiKeyDetail } from "../../api/keys"
import { useAuth } from "../../state/auth"
import { useConfirm } from "../../state/confirm"
import { useT } from "../../state/i18n"
import { useKeyGroups } from "../../state/key-groups"
import { useKeys } from "../../state/keys"
import { useProtection } from "../../state/protection"
import { GroupedKeyRows } from "./GroupedKeyRows"
import { JustCreatedKeyModal } from "./JustCreatedKeyModal"
import { KeyDetailPanel } from "./KeyDetailPanel"
import { KeyGroupHeaderRow } from "./KeyGroupHeaderRow"
import { KeyGroupNameDialog } from "./KeyGroupNameDialog"
import { KeyRow } from "./KeyRow"
import { useCollapsedKeyGroups } from "./key-group-collapse"
import { groupKeys, moveMenuEntries, type MoveMenuEntry } from "./key-grouping"
import { RequestsPanel } from "../requests/RequestsPanel"
import { Button } from "../../ui/button"
import { Card } from "../../ui/card"
import { EmptyState } from "../../ui/empty-state"
import { PageHeader } from "../../ui/page-header"
import { Table, TBody, Th } from "../../ui/table"

/** Columns of the keys table; a group header row spans all of them. */
const KEY_COLUMNS = 6

type NameDialogState = { mode: "create" } | { mode: "rename"; group: KeyGroup } | { mode: "create-and-move"; keyId: string }
```

Inside `KeysTab()`, after `const canCreate = isAdmin || isUser`, add:

```tsx
  const confirm = useConfirm()
  // Grouping belongs to a person: legacy API-key-only sessions have no userId and keep the flat table.
  const groupingUserId = canCreate && session?.userId != null ? String(session.userId) : null
  const keyGroups = useKeyGroups(groupingUserId)
  const groupCtl = keyGroups.controller
  const groupsOn = groupCtl !== null && keyGroups.snapshot.loaded
  const groupIds = useMemo(() => keyGroups.snapshot.groups.map((group) => group.id), [keyGroups.snapshot.groups])
  const [collapsed, toggleCollapsed] = useCollapsedKeyGroups(groupingUserId, groupIds)
  const layout = useMemo(
    () => groupKeys(store.keys, keyGroups.snapshot.groups, keyGroups.snapshot.memberships),
    [store.keys, keyGroups.snapshot.groups, keyGroups.snapshot.memberships],
  )
  const [nameDialog, setNameDialog] = useState<NameDialogState | null>(null)
  const showTable = store.keys.length > 0 || (groupsOn && keyGroups.snapshot.groups.length > 0)

  const pickGroup = (keyId: string, entry: MoveMenuEntry) => {
    if (!groupCtl) return
    if (entry.kind === "group") void groupCtl.setMembership(keyId, entry.id)
    else if (entry.kind === "remove") void groupCtl.setMembership(keyId, null)
    else setNameDialog({ mode: "create-and-move", keyId })
  }

  const deleteGroup = async (group: KeyGroup) => {
    const sure = await confirm({
      title: t("dash.keyGroupConfirmDelete", { name: group.name }),
      description: t("dash.keyGroupConfirmDeleteDesc"),
      confirmLabel: t("dash.delete"),
      danger: true,
    })
    if (sure) await groupCtl?.remove(group.id)
  }

  const submitGroupName = async (state: NameDialogState, name: string): Promise<boolean> => {
    if (!groupCtl) return false
    if (state.mode === "rename") return groupCtl.rename(state.group.id, name)
    if (state.mode === "create") return (await groupCtl.create(name)) !== null
    return groupCtl.createAndMove(state.keyId, name)
  }

  const renderKeyRow = (k: ApiKeyDetail) => {
    const paused = keyPauses.get(k.id)
    return (
      <KeyRow
        key={k.id}
        row={k}
        selected={store.selectedKeyId === k.id}
        canManage={canCreate}
        busy={!!store.busy[k.id]}
        onSelect={() =>
          store.setSelectedKeyId(store.selectedKeyId === k.id ? null : k.id)
        }
        onDelete={() => store.deleteKey(k.id, k.name)}
        onRequests={isAdmin || (isUser && k.is_owner && k.owner_id != null && String(session?.userId) === k.owner_id)
          ? () => setRequestsKeyId(k.id) : undefined}
        pause={paused}
        onResume={paused ? () => { void protection.resume(paused.id) } : undefined}
        resuming={paused ? protection.resuming.has(paused.id) : false}
        groupMenu={groupsOn
          ? { entries: moveMenuEntries(keyGroups.snapshot.groups, keyGroups.snapshot.memberships[k.id]), onPick: (entry) => pickGroup(k.id, entry) }
          : undefined}
      />
    )
  }
```

In the `PageHeader` `actions` fragment, insert this as the first child, before `<div className="w-44 sm:w-56">`:

```tsx
              {groupsOn ? (
                <Button variant="secondary" onClick={() => setNameDialog({ mode: "create" })}>
                  <FolderPlus aria-hidden="true" />
                  {t("dash.keyGroupNew")}
                </Button>
              ) : null}
```

Replace the `<Card className="mb-4">…</Card>` block with:

```tsx
      <Card className="mb-4">
        {!showTable && !store.loading ? <EmptyState title={t("dash.noApiKeys")} /> : null}
        {store.loading && store.keys.length === 0 ? (
          <div className="space-y-3 py-2">
            <div className="h-10 bg-muted rounded-sm animate-pulse" />
            <div className="h-10 bg-muted rounded-sm animate-pulse" />
          </div>
        ) : null}
        {showTable ? (
          <Table label={t("dash.apiKeys")} className="whitespace-nowrap">
            <thead>
              <tr>
                <Th className="pl-6.5">{t("dash.name")}</Th>
                <Th>{t("dash.owner")}</Th>
                <Th>{t("dash.key")}</Th>
                <Th className="hidden sm:table-cell">{t("dash.created")}</Th>
                <Th className="hidden sm:table-cell">{t("dash.lastUsedShort")}</Th>
                <Th numeric>{t("dash.actions")}</Th>
              </tr>
            </thead>
            <TBody>
              {groupsOn ? (
                <GroupedKeyRows
                  layout={layout}
                  collapsed={collapsed}
                  renderRow={renderKeyRow}
                  renderHeader={(section, position) => (
                    <KeyGroupHeaderRow
                      group={section.group}
                      count={section.keys.length}
                      collapsed={position.collapsed}
                      colSpan={KEY_COLUMNS}
                      canMoveUp={!position.first}
                      canMoveDown={!position.last}
                      onToggle={() => toggleCollapsed(section.group.id)}
                      onRename={() => setNameDialog({ mode: "rename", group: section.group })}
                      onDelete={() => { void deleteGroup(section.group) }}
                      onMove={(delta) => { void groupCtl?.move(section.group.id, delta) }}
                    />
                  )}
                />
              ) : (
                store.keys.map(renderKeyRow)
              )}
            </TBody>
          </Table>
        ) : null}
      </Card>
```

Before the closing `</div>` of the component, after the `JustCreatedKeyModal` block, add:

```tsx
      {nameDialog && groupCtl ? (
        <KeyGroupNameDialog
          title={nameDialog.mode === "rename" ? t("dash.keyGroupRenameTitle") : t("dash.keyGroupNewTitle")}
          initial={nameDialog.mode === "rename" ? nameDialog.group.name : ""}
          submitLabel={nameDialog.mode === "rename" ? t("dash.save") : t("dash.keyGroupCreate")}
          onSubmit={(name) => submitGroupName(nameDialog, name)}
          onClose={() => setNameDialog(null)}
        />
      ) : null}
```

The `KeyDetailPanel` and `RequestsPanel` blocks stay as they are. Selection is independent of collapse, so a selected key inside a collapsed group still opens its detail panel (spec: "Collapsing only hides rows").

- [ ] **Step 3: Typecheck, lint and the dashboard + i18n suites**

Run (from `vnext`):
```bash
bun run --filter '@vibe-llm/dashboard' typecheck
bunx eslint apps/dashboard/src/tabs/keys apps/dashboard/src/state/key-groups.ts apps/dashboard/src/api/key-groups.ts packages/gateway/src/control-plane/api-key-groups packages/gateway/src/repo/shared/api-key-groups.ts
bun test apps/dashboard/src
cd packages/gateway && bun test tests/i18n-keys.test.ts
```
Expected: no type errors, no lint errors (warnings about unused vars are not allowed in new code; fix them), all dashboard tests PASS, and the i18n test PASSES (every `t("dash.keyGroup…")` used exists in both locales).

- [ ] **Step 4: Manual check in the browser**

Run (from `vnext`): `bun run build:ui`, then from `vnext/apps/platform-bun`: `bun --hot src/server.ts`, and open `http://localhost:8788` signed in as a user (Google OAuth, see AGENTS.md §2). Check:
1. "New group" in the header creates a group. It appears under the ungrouped keys with a 0 count, and its delete button is enabled.
2. Use a key row's folder button → pick the group: the row moves under the header and the count is 1. The group's delete button is now disabled and its tooltip says to move the keys out first.
3. "New group…" from a row creates a group and moves the key into it.
4. Collapse a group, reload: it is still collapsed. Sign in as another user: their groups are separate and none are collapsed.
5. Move up / down reorders groups, and the order survives a reload.
6. Remove the key from the group, then delete the empty group: a confirmation dialog appears, and after confirming the group is gone.
7. Switch the language: every new string has a Chinese translation.
8. Sign in with an API-key-only dashboard session (legacy): the flat table appears with no group UI. In DevTools, `GET /api/key-groups` returns 403.

- [ ] **Step 5: Commit**

```bash
git add vnext/apps/dashboard/src/tabs/keys/KeyGroupNameDialog.tsx vnext/apps/dashboard/src/tabs/keys/KeysTab.tsx
git commit -m "feat(vnext/dashboard): group API keys on the Keys tab

Co-Authored-By: Claude <noreply@anthropic.com>"
```

---

### Task 16: Full verification

- [ ] **Step 1: Run the local CI bundle**

Run (from `vnext`): `bun run ci:local`
Expected: purity, typecheck, all test tiers, isolation, lint, `build:ui` and the wrangler dry-run all pass. If the machine kills the single-process run (exit 137, see AGENTS.md §4.1), run the steps separately: `bun run typecheck && bun run test:fast && bun run test:slow && bun run test:isolation && bun run lint && bun run build:ui && bun run --filter '@vibe-llm/platform-cloudflare' deploy:dry`.

- [ ] **Step 2: Confirm the isolation tier specifically**

Run (from `vnext`): `bun run test:isolation`
Expected: PASS. Each new test file calls `setupTestPlatform()` itself in `beforeEach` and does not depend on other files.

- [ ] **Step 3: Fix anything red, then commit the fixes**

```bash
git add -A vnext/packages/gateway vnext/apps
git commit -m "fix(vnext): address CI findings for API key groups

Co-Authored-By: Claude <noreply@anthropic.com>"
```

(Skip this commit if nothing needed fixing. Before running `git add -A`, check `git status` and do not stage unrelated untracked files.)

Deployment note for the PR description: new migration `0029_api_key_groups.sql` (D1 needs `deploy:full`, which runs migrations before code); no new env vars; vNext CFW deploys only with explicit human approval.

---

## Self-review against the spec

**Spec coverage**

| Spec requirement | Task |
|---|---|
| Per-user groups; nobody sees another's | Repo scoping (2–4), route isolation tests (5, 7) |
| Create, rename, delete, reorder; groups can be empty | 2, 3, 4 (repo); 5, 6 (routes); 12, 13, 15 (UI) |
| A key is in at most one group per user | PK `(user_id, key_id)` (1); upsert (3) |
| Exact migration SQL, `kg_` + 32 hex, branded `ApiKeyGroupId` | 1, 2 |
| Names trimmed, 1–64, unique per user ignoring case, 409 on clash | `cleanGroupName` (5); single-statement check (2); tests (2, 5) |
| Cleanup through triggers (group, key, user) | 1; trigger tests (3) |
| Unassignment leaves the row; reads filter it; reassign restores it | Route GET filter + test (7) |
| `ApiKeyGroupRepo` in `types.ts` and the `Repo` bundle, shared impl for both platforms | 2 (incl. `BunSqliteRepo` and `D1Repo`, which copy members explicitly) |
| `/api/key-groups` behind `controlPlaneAuthMiddleware`, 403 without `userId` | 5 (mounted on `controlPlane`, which applies the middleware; 403 table and mount test) |
| GET shape `{ groups: [{id,name,sort_order}], memberships }` | 5, 7 |
| POST 201 / 409; PATCH 404 / 409 | 5 |
| DELETE 204 / 404 / 409 `group_not_empty`, and never touches keys | 3, 6 |
| PUT /order 400 unless exactly the user's ids | 6 |
| PUT /members 404 for an invisible key or a foreign group; assignees may group | 7 |
| "Visible" = same set as `GET /api/keys` (admin: all; user: `listAccessibleIds`) | `visibleKeys` / `canSeeKey` (5, 7) |
| Dashboard client, store with optimistic updates + rollback + toast | 9, 12 |
| Pure `key-grouping.ts` (ungrouped first, all groups, list order kept) | 10 |
| Header row: chevron with `aria-expanded`, name, count, rename, delete, move up/down; delete only when empty, with tooltip; confirm on delete | 13, 15 |
| Collapse in localStorage `vnext.keyGroups.collapsed.<userId>`, unknown ids ignored | 11 |
| "New group" button next to create-key | 15 |
| Detail panel opens even when its key's group is collapsed | 15 (selection unchanged; noted) |
| KeyRow "Move to group…" with groups, "New group…", "Remove from group" | 10, 14, 15 |
| i18n zh + en | 8 |
| Legacy sessions: flat table, routes 403 | 5 (403), 14 (no menu), 15 (`groupingUserId` null → flat) |
| Tests: repo, routes, dashboard table test, collapse + persisted state, moving a key via the menu | 2–4, 5–7, 10, 11, 13, 14, 12 |

**Refinements of the spec, all behaviour-preserving** (listed under "File structure" above): `create` and `rename` return discriminated results instead of `ApiKeyGroup` and `boolean`, `setMembership` returns `boolean`, and the repo sits in its own file next to `repos.ts`.

**Open points for the reviewer (not blockers)**
- Case-insensitive name matching uses SQLite `lower()`, which folds ASCII only. "Work" and "WORK" clash, but "Ä" and "ä" do not. The plan accepts this for a view label. Full Unicode folding would need a stored normalised-name column, which the approved schema does not have.
- No per-user cap on the number of groups. The spec sets none, and `upstream_groups` caps at 16. Add a `group_limit` 409 later if abuse becomes a concern.
- There is no `.d1.test.ts`. D1 runs the same SQLite statements, and `json_each`, `RETURNING` and triggers are already used on D1 by other repos. Add a D1 contract run if reviewers want the platform check.
- Admin rows in the Keys tab go through the same menu. An admin's grouping is their own and does not change what owners or assignees see.
- Backup / data-transfer does not carry key groups. That matches the spec, which never mentions it, and groups are a view preference.

**Type consistency check:** `ApiKeyGroupRepo` methods (`listByUser`, `create`, `rename`, `listMembers`, `setMembership`, `delete`, `reorder`) match between `types.ts` (Tasks 2–4), the implementation and the route calls. Dashboard: `KeyGroup.sort_order`, `KeyGroupsApi` (`list`, `create`, `rename`, `remove`, `reorder`, `setMembership`), `MoveMenuEntry` and `CollapsedGroups` are used with the same names in Tasks 9–15.
