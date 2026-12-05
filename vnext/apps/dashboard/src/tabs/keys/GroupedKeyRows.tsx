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
