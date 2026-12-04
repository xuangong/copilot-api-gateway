# API Key Groups — Design

Date: 2026-12-04
Status: approved (approach A)

## Goal

The Keys tab is one flat table. Users with many keys cannot find a key quickly. Let each user sort the keys they can see into named, collapsible groups. Grouping is optional: a key with no group stays in the list as it is today.

## Decisions

| Question | Decision |
|---|---|
| Whose grouping is it? | Each user has their own. The same key can sit in different groups for its owner, an admin and each assignee, and nobody sees anyone else's groups. |
| What is a group? | A first-class object: create, rename, delete, reorder. A group can be empty. |
| Membership | Per user, a key belongs to at most one group. |
| Storage | Relational tables in the gateway database (approach A). |
| Collapse state | Browser `localStorage`, keyed by user id. A view preference; not synced. |
| Placement | Ungrouped keys first, with no header row, exactly as today. Groups follow in their saved order. |
| Deleting a group | Only an empty group can be deleted. A group that still holds keys cannot be deleted: move or remove its keys first. Deleting a group never deletes or regroups a key. |
| Moving a key | A "Move to group…" menu on the key row. No drag and drop in v1. |
| Who can group | Signed-in admins and users (sessions with a `userId`). Legacy API-key-only dashboard sessions get no grouping UI and the routes return 403. |

Grouping does not need the right to manage a key. Anyone who can see a key in their list can put it in one of their own groups. So membership is not part of the key `PATCH`.

## Data model

New migration `packages/gateway/migrations/0029_api_key_groups.sql`:

```sql
CREATE TABLE api_key_groups (
  id TEXT PRIMARY KEY CHECK (length(id) = 35 AND id GLOB 'kg_*'),
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_api_key_groups_user ON api_key_groups (user_id, sort_order, created_at);

CREATE TABLE api_key_group_members (
  user_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  PRIMARY KEY (user_id, key_id)
);
CREATE INDEX idx_api_key_group_members_group ON api_key_group_members (group_id);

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

- The id format follows `upstream_groups` (`ug_` + 32 hex characters gives 35). Add a branded `ApiKeyGroupId` in `branded-ids.ts`.
- Group names are trimmed, 1–64 characters, and unique per user without regard to case. The control plane checks this and returns 409 on a clash.
- Cleanup runs in triggers, so it works on both bun-sqlite and D1 and no delete path can skip it.
- When a key is unassigned from a user, the membership row is left in place. Reads drop memberships for keys the user can no longer see (see below). If the key is assigned to them again, it goes back to its old group. That is acceptable, and it avoids a trigger that would be wrong for admins, who still see the key.

## Repository

Add `ApiKeyGroupRepo` to `packages/gateway/src/repo/types.ts` and to the `Repos` bundle. Implement it once in `repo/shared/repos.ts` (`SharedApiKeyGroupRepo` over `SqlExecutor`), so both platforms get it.

```ts
interface ApiKeyGroup { id: ApiKeyGroupId; userId: UserId; name: string; sortOrder: number; createdAt: string; updatedAt: string }

interface ApiKeyGroupRepo {
  listByUser(userId: UserId): Promise<ApiKeyGroup[]>                 // ordered by sort_order, created_at
  listMembers(userId: UserId): Promise<{ keyId: ApiKeyId; groupId: ApiKeyGroupId }[]>
  create(userId: UserId, name: string): Promise<ApiKeyGroup>          // sort_order = max + 1
  rename(userId: UserId, id: ApiKeyGroupId, name: string): Promise<boolean>
  /** Deletes the group only when it holds none of `visibleKeyIds`; leftover rows for keys the user can no longer see are removed with it. */
  delete(userId: UserId, id: ApiKeyGroupId, visibleKeyIds: ReadonlySet<ApiKeyId> | 'all'): Promise<'deleted' | 'not_found' | 'not_empty'>
  reorder(userId: UserId, ids: ApiKeyGroupId[]): Promise<void>        // ids must be exactly the user's groups
  setMembership(userId: UserId, keyId: ApiKeyId, groupId: ApiKeyGroupId | null): Promise<void>  // null deletes the row
}
```

Every method is scoped by `userId` in its `WHERE` clause. A user cannot read or change another user's group even by guessing its id.

## API

New router `packages/gateway/src/control-plane/api-key-groups/routes.ts`, mounted at `/api/key-groups` behind `controlPlaneAuthMiddleware`. Every route requires `auth.userId` and returns 403 without it.

| Method & path | Body | Result |
|---|---|---|
| `GET /` | — | `{ groups: [{ id, name, sort_order }], memberships: { [keyId]: groupId } }` |
| `POST /` | `{ name }` | 201 with the group; 409 if the name is taken |
| `PATCH /:id` | `{ name }` | the group; 404 if it is not yours; 409 if the name is taken |
| `DELETE /:id` | — | 204; 404 if it is not yours; 409 `group_not_empty` while it holds any key visible to you |
| `PUT /order` | `{ ids: string[] }` | 204; 400 unless `ids` is exactly the set of your group ids |
| `PUT /members/:keyId` | `{ group_id: string \| null }` | 204; 404 if the key is not visible to you or the group is not yours |

"Visible" means the same set `GET /api/keys` returns. For an admin that is every key. For a user it is `repo.apiKeys.listAccessibleIds(userId)`. `GET /` filters `memberships` to visible keys, which drops rows left behind by unassignment.

## Dashboard

- `apps/dashboard/src/api/key-groups.ts`: typed client for the routes above.
- `apps/dashboard/src/state/key-groups.ts`: store with groups, memberships and the actions. Updates are optimistic and rolled back on error, with an error toast following the existing store pattern.
- `apps/dashboard/src/tabs/keys/key-grouping.ts`: a pure function `(keys, groups, memberships) → { ungrouped: Key[]; sections: { group; keys }[] }`. Every group appears, even when empty. Keys keep the current order inside a section.
- `KeysTab.tsx`:
  - The table body renders the ungrouped rows first. Each group then gets a header row (`<tr>` whose one cell spans every column). The header has a chevron button with `aria-expanded`, the name, a key count, rename, delete, move up and move down. Delete is enabled only when the group is empty; otherwise it is disabled with a tooltip saying to move its keys out first. Deleting an empty group still asks for confirmation. The member rows follow unless the group is collapsed.
  - Collapse state lives in `localStorage` under `vnext.keyGroups.collapsed.<userId>` as a map from group id to boolean. Unknown ids are ignored.
  - A "New group" button sits in the page header next to create-key.
  - If the user's selected key is inside a collapsed group, the detail panel still opens. Collapsing only hides rows.
- `KeyRow.tsx`: a "Move to group…" menu that lists the user's groups, "New group…" (creates the group, then moves the key into it) and "Remove from group" when the key is in one.
- Add i18n strings in zh and en next to the existing `dash.*` keys.
- Legacy sessions without `userId` render the flat table exactly as today.

## Testing

- **Repo** (`.sqlite.` in-memory, through `setupTestPlatform()`): create, rename, delete and reorder. Check that a group holding a visible key is not deleted, that an empty group is (together with leftover rows of keys no longer visible), deleting a key or user cleans up through the triggers, users cannot touch each other's groups, and the name clash is detected.
- **Routes** (`app.request`): 403 without `userId`; user isolation; an assignee can group an assigned key; a key that is not visible gives 404; `DELETE` on a non-empty group gives 409 and leaves group and members intact; `PUT /order` rejects a partial or foreign id list; `GET` drops memberships of unassigned keys.
- **Dashboard**: a table test for `key-grouping.ts`; a component test for collapse and expand (including the persisted state) and for moving a key through the menu.

## Out of scope

- Drag and drop between groups.
- A search or filter box on the Keys tab.
- Groups shared between users, and using groups in quotas or routing.
