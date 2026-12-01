#!/usr/bin/env bun
// Build the React dashboard into one JS + CSS bundle, published as
// content-hashed static files under dist/assets/_dashboard/. Cloudflare serves
// that directory through Workers Static Assets (wrangler.jsonc `assets`), the
// Bun server from disk; page.ts only references them through dist/manifest.json,
// so the 1 MB+ bundle no longer rides inside the Worker script.
// Adapted from reference copilot-gateway (dashboard on Workers Static Assets).
import { $ } from "bun"
import { createHash } from "node:crypto"
import { rm } from "node:fs/promises"

const root = `${import.meta.dir}/..`
const src = `${root}/apps/dashboard/src`
const out = `${root}/packages/gateway/src/shared/edge/ui-pages/dashboard-app/dist`

await Bun.build({
  entrypoints: [`${src}/index.tsx`],
  outdir: out,
  target: "browser",
  format: "esm",
  minify: true,
  naming: { entry: "dashboard.js" },
  define: { "process.env.NODE_ENV": '"production"' },
})


// Tailwind 4 reads its sources from styles.css (`@source`, relative to the
// stylesheet), so no content glob or config file is passed here.
//
// Which node_modules holds the bin depends on how bun laid the install out:
// isolated installs put it under the dashboard, hoisted ones (as in the Docker
// image) at the workspace root. Either is fine as long as it is the v4 CLI — a
// stale v3 bin left at the root would silently mis-build a v4 stylesheet, so
// the version is checked rather than trusted.
const tailwindCandidates = [`${root}/apps/dashboard/node_modules/.bin/tailwindcss`, `${root}/node_modules/.bin/tailwindcss`]
let tailwindBin: string | undefined
for (const c of tailwindCandidates) {
  if (!(await Bun.file(c).exists())) continue
  const help = await $`${c} --help`.quiet().nothrow().text()
  if (help.includes("tailwindcss v4")) { tailwindBin = c; break }
}
if (!tailwindBin) throw new Error(`no Tailwind 4 CLI found in any of: ${tailwindCandidates.join(", ")}; run bun install`)
await $`${tailwindBin} -i ${src}/styles.css -o ${out}/dashboard.css --minify`.quiet()
const css = await Bun.file(`${out}/dashboard.css`).text()
// A source scan that matches nothing still yields a valid stylesheet (preflight,
// theme, the hand-written classes) with every utility missing — a silent,
// ship-shaped failure. A byte threshold would not catch it reliably now that
// styles.css alone is large, so check for utilities only the sources produce:
// the semantic-token classes exist in the output only when a source uses them.
if (![".bg-brand", ".text-fg-subtle"].every(utility => css.includes(utility))) throw new Error("dashboard.css lacks utilities from the dashboard sources — the @source scan matched nothing")
const js = await Bun.file(`${out}/dashboard.js`).text()

// Hashed names make every build's files immutable, so browsers cache them
// for good and a deploy can never pair a new page with a stale bundle.
const assets = `${out}/assets`
await rm(assets, { recursive: true, force: true })
const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16)
const manifest = { js: `/_dashboard/dashboard.${hash(js)}.js`, css: `/_dashboard/dashboard.${hash(css)}.css` }
await Bun.write(`${assets}${manifest.js}`, js)
await Bun.write(`${assets}${manifest.css}`, css)
// https://developers.cloudflare.com/workers/static-assets/headers/
await Bun.write(`${assets}/_headers`, "/_dashboard/*\n  Cache-Control: public, max-age=31536000, immutable\n")
await Bun.write(`${out}/manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`)

console.log("[build-dashboard] wrote", manifest.js, "and", manifest.css, "under", assets)
