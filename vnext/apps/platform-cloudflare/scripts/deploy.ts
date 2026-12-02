#!/usr/bin/env bun
// Production deploy with a recorded way back. Before anything changes it
// captures the live Worker version and a D1 Time Travel bookmark, prints the
// commands that undo this deploy, and appends both to .deploy-history.jsonl.
// The new version carries the commit it was built from as its message.
//
// Worker rollback does not touch bound data: migrations stay applied and D1
// restore rewinds every write made since the bookmark, so restore only when
// the schema change itself has to go.
// https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/
// https://developers.cloudflare.com/d1/reference/time-travel/
import { $ } from "bun"

const DATABASE = "copilot-db"
const HISTORY = `${import.meta.dir}/../.deploy-history.jsonl`
$.cwd(`${import.meta.dir}/..`)
// Newer wrangler prints a banner on stdout before --json output.
const wranglerJson = (out: string): unknown => JSON.parse(out.slice(out.search(/^[[{]/m)))

const sha = (await $`git rev-parse HEAD`.text()).trim()
const subject = (await $`git log -1 --format=%s`.text()).trim()
const dirty = (await $`git status --porcelain --untracked-files=no`.text()).trim() !== ""
if (dirty) console.warn("[deploy] working tree has uncommitted changes; the version message marks it +dirty")

const status = wranglerJson(await $`bunx wrangler deployments status --json`.quiet().text()) as { versions?: Array<{ version_id: string; percentage: number }> }
const previous = status.versions ?? []
const { bookmark } = wranglerJson(await $`bunx wrangler d1 time-travel info ${DATABASE} --json`.quiet().text()) as { bookmark: string }

const rollback = previous.length === 1
  ? `bunx wrangler rollback ${previous[0]!.version_id} --message "rollback from ${sha.slice(0, 12)}"`
  : `bunx wrangler versions deploy ${previous.map(v => `${v.version_id}@${v.percentage}%`).join(" ")}`
const restore = `bunx wrangler d1 time-travel restore ${DATABASE} --bookmark=${bookmark}`
const record = { at: new Date().toISOString(), sha, dirty, previous, bookmark, rollback, restore }
await Bun.write(HISTORY, `${await Bun.file(HISTORY).text().catch(() => "")}${JSON.stringify(record)}\n`)
console.log(`[deploy] ${sha.slice(0, 12)} ${subject}`)
console.log(`[deploy] undo the Worker:  ${rollback}`)
console.log(`[deploy] rewind D1:        ${restore}`)

const message = `${sha.slice(0, 12)}${dirty ? "+dirty" : ""} ${subject}`.slice(0, 100)
try {
  await $`bun run build:ui`
  await $`bun run db:migrate`
  await $`bunx wrangler deploy --message ${message}`
} catch (error) {
  console.error(`[deploy] failed; the commands above restore the previous state (also in .deploy-history.jsonl)`)
  throw error
}
const deployed = wranglerJson(await $`bunx wrangler deployments status --json`.quiet().text()) as { versions?: unknown }
await Bun.write(HISTORY, `${await Bun.file(HISTORY).text()}${JSON.stringify({ at: new Date().toISOString(), sha, deployed: deployed.versions })}\n`)
