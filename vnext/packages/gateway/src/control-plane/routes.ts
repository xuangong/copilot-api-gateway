/**
 * Control-plane router scaffold — Week 5a.
 *
 * Mounts the management/ops API surface (dashboard-facing). Subroutes are
 * intentionally empty placeholders at this scaffold stage; each will be
 * populated 1:1 from the old project's src/routes/{...}.ts in Week 5.
 *
 * Why scaffold first: the old project's control-plane.ts (~440 LOC) +
 * api-keys.ts (~560 LOC) + upstream-accounts.ts (~100 LOC) +
 * observability-shares.ts (~70 LOC) lump unrelated concerns into one or
 * two files. Splitting into subdirs now lets each port land independently
 * without rebasing app.ts each time.
 *
 * Strict boundary (enforced by ESLint no-restricted-paths in plan): no
 * import from data-plane/. Control-plane only touches repo/ + control-plane/lib.
 */
import { Hono } from 'hono'
import type { Env } from '../app.ts'
import { upstreamsRouter, upstreamMiscRouter } from './upstreams/routes.ts'
import { apiKeysRouter } from './api-keys/routes.ts'
import { observabilitySharesRouter } from './observability-shares/routes.ts'
import { authRouter } from './auth/routes.ts'
import { githubAccountsRouter } from './github-accounts/routes.ts'
import { copilotQuotaRouter } from './copilot-quota/routes.ts'
import { tokenUsageRouter } from './token-usage/routes.ts'
import { performanceRouter } from './performance/routes.ts'
import { presenceRouter } from './presence/routes.ts'
import { dataTransferRouter } from './data-transfer/routes.ts'
import { dumpRoutes } from './dump/routes.ts'
import { proxiesRouter, proxyOptionsRouter } from './proxies/routes.ts'
import { capabilitiesRouter } from './capabilities/routes.ts'
import { setupRouter } from './setup/routes.ts'
import { controlPlaneAuthMiddleware } from './auth/control-plane-auth.ts'
import { lokiManagementRouter } from './loki/routes.ts'
import { syncManagementRouter } from './sync/routes.ts'
import { telemetryManagementRouter } from './telemetry/routes.ts'
import { protectionRouter, upstreamProtectionRouter } from './protection/routes.ts'
import { upstreamGroupsRouter, upstreamQuotaRouter } from './quota-balance/routes.ts'
import { apiKeyGroupsRouter } from './api-key-groups/routes.ts'

export const controlPlane = new Hono<{ Bindings: Env }>()

controlPlane.use('*', controlPlaneAuthMiddleware)
controlPlane.route('/api/loki', lokiManagementRouter)
controlPlane.route('/api/sync', syncManagementRouter)
controlPlane.route('/api/telemetry', telemetryManagementRouter)

controlPlane.route('/api', capabilitiesRouter)
controlPlane.route('/api/upstreams', upstreamsRouter)
controlPlane.route('/api/protection', protectionRouter)
controlPlane.route('/api/upstreams', upstreamProtectionRouter)
controlPlane.route('/api/upstream-groups', upstreamGroupsRouter)
controlPlane.route('/api/key-groups', apiKeyGroupsRouter)
controlPlane.route('/api/upstreams', upstreamQuotaRouter)
controlPlane.route('/api', upstreamMiscRouter)
controlPlane.route('/api/keys', apiKeysRouter)
controlPlane.route('/api/keys', setupRouter)
// /api/keys/:keyId/records, /:keyId/records/:recordId, /:keyId/stream
controlPlane.route('/api/keys', dumpRoutes)
controlPlane.route('/api/observability-shares', observabilitySharesRouter)
// Old dashboard hits /auth/login etc. (no /api prefix). Keep both mounts:
// /api/auth for vNext-internal alignment, /auth for byte-identical dashboard contract.
controlPlane.route('/api/auth', authRouter)
controlPlane.route('/auth', authRouter)
// NOTE: Mounted at /api/upstream-accounts to match old dashboard contract
// (src/routes/upstream-accounts.ts). Subdir name stays `github-accounts/`
// since the table backing it is `github_accounts`.
controlPlane.route('/api/upstream-accounts', githubAccountsRouter)
// /api/copilot-quota + /api/admin/copilot-quota/:id
controlPlane.route('/api', copilotQuotaRouter)
// /api/token-usage
controlPlane.route('/api', tokenUsageRouter)
// /api/latency + /api/performance
controlPlane.route('/api', performanceRouter)
// /api/heartbeat + /api/relays
controlPlane.route('/api', presenceRouter)
// /api/export + /api/import
controlPlane.route('/api', dataTransferRouter)
// /api/proxies/options — label-only, any authenticated user. MUST be mounted
// before proxiesRouter: that router's `use('*')` admin gate also matches this
// path, and Hono runs handlers in registration order.
controlPlane.route('/api/proxies/options', proxyOptionsRouter)
// /api/proxies — admin-only proxy node pool + backoff inspection
controlPlane.route('/api/proxies', proxiesRouter)
