import { expect, test } from "bun:test"
import manifest from "../../../../packages/gateway/src/shared/edge/ui-pages/dashboard-app/dist/manifest.json"
import { serveDashboardAsset } from "../dashboard-assets.ts"
import { DashboardPage } from "../../../../packages/gateway/src/shared/edge/ui-pages/dashboard-app/page.ts"

test("the dashboard page references hashed bundles the Bun server serves from disk", async () => {
  const page = DashboardPage()
  expect(page).toContain(`src="${manifest.js}"`)
  expect(page).toContain(`href="${manifest.css}"`)
  for (const path of [manifest.js, manifest.css]) {
    const response = serveDashboardAsset(new Request(`http://local${path}`))
    expect(response?.status).toBe(200)
    expect(response?.headers.get("cache-control")).toContain("immutable")
    expect((await response!.text()).length).toBeGreaterThan(1000)
  }
  expect(serveDashboardAsset(new Request("http://local/_dashboard/dashboard.0000.js"))).toBeUndefined()
  expect(serveDashboardAsset(new Request("http://local/_dashboard/../../secret.js"))).toBeUndefined()
  expect(serveDashboardAsset(new Request("http://local/dashboard"))).toBeUndefined()
})
