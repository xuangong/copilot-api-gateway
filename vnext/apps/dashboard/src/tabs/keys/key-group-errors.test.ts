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
