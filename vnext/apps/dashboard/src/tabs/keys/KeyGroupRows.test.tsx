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
  expect(html).toContain('colSpan="6"')
  expect(html).toContain('aria-expanded="true"')
  expect(html).toContain("Work")
  expect(html).toContain("2 key(s)")
  expect(header({ collapsed: true })).toContain('aria-expanded="false"')
})

test("delete is enabled only for an empty group, and otherwise says why", () => {
  const deleteButton = (html: string) => {
    const found = html.match(/<button[^>]*aria-label="Delete group"[^>]*>/)?.[0]
    if (!found) throw new Error("no Delete group button in the markup")
    return found
  }
  expect(deleteButton(header({ count: 0 }))).not.toContain('disabled=""')
  const full = header({ count: 2 })
  expect(deleteButton(full)).toContain('disabled=""')
  expect(full).toContain("Move this group&#x27;s keys out before deleting it")
})

test("move buttons follow the group's position", () => {
  const button = (html: string, label: string) => {
    const found = html.match(new RegExp(`<button[^>]*aria-label="${label}"[^>]*>`))?.[0]
    if (!found) throw new Error(`no ${label} button in the markup`)
    return found
  }
  const first = header({ canMoveUp: false })
  expect(button(first, "Move group up")).toContain('disabled=""')
  expect(button(first, "Move group down")).not.toContain('disabled=""')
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
