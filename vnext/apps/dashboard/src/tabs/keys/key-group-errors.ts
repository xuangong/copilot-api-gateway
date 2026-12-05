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
