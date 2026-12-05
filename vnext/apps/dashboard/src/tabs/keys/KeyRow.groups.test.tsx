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
