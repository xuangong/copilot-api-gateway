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

export function KeysTab() {
  const { session } = useAuth()
  const store = useKeys()
  const protection = useProtection()
  // The active pause per key (a warning does not block a key, so only pauses count).
  const keyPauses = useMemo(() => new Map(protection.pauses.filter((p) => p.targetKind === "key" && p.mode === "pause").map((p) => [p.targetId, p])), [protection.pauses])
  const t = useT()
  const [newKeyName, setNewKeyName] = useState("")
  const nameInputRef = useRef<HTMLInputElement>(null)
  const [requestsKeyId, setRequestsKeyId] = useState<string | null>(null)

  const isAdmin = session?.isAdmin === true
  const isUser = session?.isUser === true
  const canCreate = isAdmin || isUser

  const confirm = useConfirm()
  // Grouping belongs to a person: legacy API-key-only sessions have no userId and keep the flat table.
  const groupingUserId = canCreate && session?.userId != null ? String(session.userId) : null
  const keyGroups = useKeyGroups(groupingUserId)
  const groupCtl = keyGroups.controller
  const groupsOn = groupCtl !== null && keyGroups.snapshot.loaded
  // Until the groups arrive, show the skeleton rather than flashing the flat table; a failed load falls back to it.
  const groupsPending = groupCtl !== null && !keyGroups.snapshot.loaded && !keyGroups.snapshot.failed
  const groupIds = useMemo(() => keyGroups.snapshot.groups.map((group) => group.id), [keyGroups.snapshot.groups])
  const [collapsed, toggleCollapsed] = useCollapsedKeyGroups(groupingUserId, groupIds)
  const layout = useMemo(
    () => groupKeys(store.keys, keyGroups.snapshot.groups, keyGroups.snapshot.memberships),
    [store.keys, keyGroups.snapshot.groups, keyGroups.snapshot.memberships],
  )
  const [nameDialog, setNameDialog] = useState<NameDialogState | null>(null)
  const showTable = !groupsPending && (store.keys.length > 0 || (groupsOn && keyGroups.snapshot.groups.length > 0))
  const showSkeleton = groupsPending || (store.loading && store.keys.length === 0)

  const submitCreate = async () => {
    const trimmed = newKeyName.trim()
    if (!trimmed) return
    const created = await store.createKey(trimmed)
    if (created) setNewKeyName("")
  }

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

  return (
    <div>
      <PageHeader
        title={t("dash.apiKeys")}
        description={t("dash.apiKeysDesc")}
        actions={
          canCreate ? (
            <>
              {groupsOn ? (
                <Button variant="secondary" onClick={() => setNameDialog({ mode: "create" })}>
                  <FolderPlus aria-hidden="true" />
                  {t("dash.keyGroupNew")}
                </Button>
              ) : null}
              <div className="w-44 sm:w-56">
                <input
                  ref={nameInputRef}
                  type="text"
                  value={newKeyName}
                  onChange={(e) => setNewKeyName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault()
                      submitCreate()
                    }
                  }}
                  placeholder={t("dash.keyNamePlaceholder")}
                  aria-label={t("dash.keyNamePlaceholder")}
                  className="text-sm min-w-0"
                />
              </div>
              <Button
                variant="primary"
                onClick={submitCreate}
                disabled={!newKeyName.trim() || store.creating}
              >
                {store.creating ? t("dash.creatingShort") : t("dash.createBtn")}
              </Button>
            </>
          ) : null
        }
      />

      <Card className="mb-4">
        {!showTable && !showSkeleton && !store.loading ? <EmptyState title={t("dash.noApiKeys")} /> : null}
        {showSkeleton ? (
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

      {requestsKeyId && store.keys.find((key) => key.id === requestsKeyId) ? (
        <RequestsPanel
          key={requestsKeyId}
          keyId={requestsKeyId}
          keyName={store.keys.find((key) => key.id === requestsKeyId)?.name ?? requestsKeyId}
          onClose={() => setRequestsKeyId(null)}
        />
      ) : null}

      {store.selectedKey ? (
        <KeyDetailPanel
          keyRow={store.selectedKey}
          allKeys={store.keys}
          isAdmin={isAdmin}
          isUser={isUser}
          busy={!!store.busy[store.selectedKey.id]}
          quotaUsage={store.quotaUsage}
          quotaLoad={store.quotaLoad}
          onSettingsSaved={store.reload}
          onQuotaRetry={store.retryQuota}
          wsUsage={store.wsUsage}
          wsUsageRange={store.wsUsageRange}
          onWsUsageRangeChange={store.setWsUsageRange}
          onPatch={(body) => store.patchKey(store.selectedKey!.id, body)}
          onCopyWebSearchFrom={(sourceId) =>
            store.copyWebSearchFrom(store.selectedKey!.id, sourceId)
          }
          onAssign={(email) => store.assignKey(store.selectedKey!.id, email)}
          onUnassign={(userId) => store.unassignKey(store.selectedKey!.id, userId)}
        />
      ) : null}

      {store.justCreated ? (
        <JustCreatedKeyModal data={store.justCreated} onClose={() => store.setJustCreated(null)} returnFocusTo={nameInputRef} />
      ) : null}

      {nameDialog && groupCtl ? (
        <KeyGroupNameDialog
          title={nameDialog.mode === "rename" ? t("dash.keyGroupRenameTitle") : t("dash.keyGroupNewTitle")}
          initial={nameDialog.mode === "rename" ? nameDialog.group.name : ""}
          submitLabel={nameDialog.mode === "rename" ? t("dash.save") : t("dash.keyGroupCreate")}
          onSubmit={(name) => submitGroupName(nameDialog, name)}
          onClose={() => setNameDialog(null)}
        />
      ) : null}
    </div>
  )
}
