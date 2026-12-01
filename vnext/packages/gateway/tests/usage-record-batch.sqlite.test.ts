import { afterEach, expect, test } from "bun:test"
import { setupTestPlatform } from "./_setup-platform.ts"
import type { ApiKeyId } from "../src/repo/branded-ids.ts"

let close: (() => void) | undefined
afterEach(() => { close?.(); close = undefined })

const record = { keyId: "key" as ApiKeyId, incomingModel: "m", model: "m", modelKey: "m", upstream: "up", client: "", hour: "2026-12-01T00", requests: 1,
  tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0 }, cost: null } as never

test("one request's usage lands atomically: a failed row rolls back its token dimensions", async () => {
  const { db, repo } = setupTestPlatform()
  close = () => db.close()
  await repo.usage.record(record)
  const count = () => db.query("SELECT (SELECT COUNT(*) FROM usage) AS dims, (SELECT COALESCE(SUM(requests), 0) FROM usage_requests) AS requests").get() as { dims: number; requests: number }
  const before = count()
  expect(before.dims).toBeGreaterThan(0)
  expect(before.requests).toBe(1)
  db.run("CREATE TRIGGER fail_requests BEFORE UPDATE ON usage_requests BEGIN SELECT RAISE(FAIL, 'fixture'); END")
  const tokens = () => (db.query("SELECT SUM(tokens) AS t FROM usage").get() as { t: number }).t
  const tokensBefore = tokens()
  await expect(repo.usage.record(record)).rejects.toThrow()
  expect(tokens()).toBe(tokensBefore)
  expect(count().requests).toBe(1)
})
