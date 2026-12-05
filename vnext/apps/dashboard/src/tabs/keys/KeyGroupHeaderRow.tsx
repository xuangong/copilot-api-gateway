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
