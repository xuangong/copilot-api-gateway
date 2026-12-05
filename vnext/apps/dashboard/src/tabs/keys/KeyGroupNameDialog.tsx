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
      onOpenChange={(open) => { if (!open && !busy) onClose() }}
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
          // A paste guard only: maxLength counts UTF-16 units of the untrimmed text, so the real limit is `valid` (code points, trimmed).
          maxLength={KEY_GROUP_NAME_MAX * 2}
          autoFocus
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            // Enter that confirms an IME composition (CJK input) must not submit.
            if (event.key === "Enter" && !event.nativeEvent.isComposing) {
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
