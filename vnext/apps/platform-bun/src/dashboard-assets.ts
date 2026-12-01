import { fileURLToPath } from "node:url"

// scripts/build-dashboard.ts writes content-hashed files here; Cloudflare
// serves the same directory through Workers Static Assets.
const ASSETS_DIR = fileURLToPath(new URL("../../../packages/gateway/src/shared/edge/ui-pages/dashboard-app/dist/assets/_dashboard/", import.meta.url))
const FILE = /^\/_dashboard\/(dashboard\.[0-9a-f]+\.(?:js|css))$/

/** The dashboard bundle file the request names, or undefined for any other path. */
export function serveDashboardAsset(request: Request): Response | undefined {
  const name = FILE.exec(new URL(request.url).pathname)?.[1]
  if (!name || (request.method !== "GET" && request.method !== "HEAD")) return undefined
  const file = Bun.file(ASSETS_DIR + name)
  // A name from another build: let the gateway answer 404.
  if (file.size === 0) return undefined
  return new Response(request.method === "HEAD" ? null : file, { headers: {
    "content-type": name.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8",
    "cache-control": "public, max-age=31536000, immutable",
  } })
}
