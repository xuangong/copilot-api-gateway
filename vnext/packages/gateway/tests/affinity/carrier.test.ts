import { expect, test } from "bun:test"
import { AffinityCodec, InvalidAffinityStateError, AFFINITY_MARKER, LEGACY_AFFINITY_MARKER, MAX_AFFINITY_WIRE_CHARS, splitConcatenatedAffinityFrames } from "../../src/shared/affinity/carrier.ts"
import type { AffinityExecutionTarget } from "@vibe-llm/provider-llm"

const target: AffinityExecutionTarget = { provider: "custom", upstreamId: "up", upstreamIncarnation: "inc", credentialSubject: "subject", credentialRevision: "revision", model: "executed-model" }
const secret = { version: 1 as const, keyId: "kid", secret: new Uint8Array(32).fill(7) }
const codec = () => new AffinityCodec({ ownerId: "owner", apiKeyId: "key", ...secret })
const field = { domain: "messages/thinking/signature", block: "original thinking" }

test("carrier restores every UTF-16 code unit and canonical byte encodings", async () => {
  let all = ""
  for (let n = 0; n < 65536; n++) all += String.fromCharCode(n)
  for (const value of [all, "", "AAH+/w==", "AAH-_w", "opaque\ud800\uffff"]) {
    const wire = await codec().encode(value, target, field)
    expect(wire.startsWith(AFFINITY_MARKER)).toBe(true)
    expect(await codec().decode(wire, field)).toEqual({ kind: "owned", value, target, synthetic: false })
  }
})

test("foreign values remain exact; recognizable broken markers never become foreign", async () => {
  for (const value of ["foreign", "AAH+/w==", "\ud800"]) expect(await codec().decode(value, field)).toEqual({ kind: "foreign", value })
  for (const value of [AFFINITY_MARKER, `${AFFINITY_MARKER}9AAAAA`, `${AFFINITY_MARKER}1Anot-base64`, `${AFFINITY_MARKER}1A${"A".repeat(MAX_AFFINITY_WIRE_CHARS)}`]) {
    await expect(codec().decode(value, field)).rejects.toBeInstanceOf(InvalidAffinityStateError)
  }
})

test("key, owner, domain, block and ciphertext are authenticated", async () => {
  const wire = await codec().encode("private", target, field)
  for (const other of [new AffinityCodec({ ownerId: "other", apiKeyId: "key", ...secret }), new AffinityCodec({ ownerId: "owner", apiKeyId: "other", ...secret }), new AffinityCodec({ ownerId: "owner", apiKeyId: "key", ...secret, secret: new Uint8Array(32).fill(8) })]) {
    await expect(other.decode(wire, field)).rejects.toBeInstanceOf(InvalidAffinityStateError)
  }
  await expect(codec().decode(wire, { ...field, domain: "responses/compaction/encrypted_content" })).rejects.toBeInstanceOf(InvalidAffinityStateError)
  await expect(codec().decode(wire, { ...field, block: "swapped" })).rejects.toBeInstanceOf(InvalidAffinityStateError)
  const offset = `${AFFINITY_MARKER}1A`.length
  expect(wire.startsWith(`${AFFINITY_MARKER}1A`)).toBe(true)
  const changed = wire.slice(0, offset) + (wire[offset] === "A" ? "B" : "A") + wire.slice(offset + 1)
  await expect(codec().decode(changed, field)).rejects.toBeInstanceOf(InvalidAffinityStateError)
})

// Go clients (e.g. Antigravity) type Gemini `thoughtSignature` as `[]byte`: they reject
// non-base64 input and re-encode with standard padded base64 on the next turn.
const goBytesRoundTrip = (value: string): string => Buffer.from(Buffer.from(value, "base64")).toString("base64")
const legacyWire = (wire: string): string => wire.replace(/^vnextAffinityV(\d)A/, `${LEGACY_AFFINITY_MARKER}$1:`)

test("Gemini thoughtSignature carriers are canonical base64 that byte-typed clients round-trip", async () => {
  const gemini = { domain: "gemini/part/thoughtSignature", block: "{}" }
  const signature = Buffer.from(Array.from({ length: 777 }, (_, n) => (n * 31) % 256)).toString("base64")
  const native = await codec().encode(signature, target, gemini)
  const origin = await codec().encodeOrigin(target, { domain: "gemini/part/thoughtSignature" }, { syntheticItem: false })
  for (const wire of [native, origin]) {
    expect(wire).toMatch(/^[A-Za-z0-9+/]*={0,2}$/)
    expect(wire.length % 4).toBe(0)
    expect(goBytesRoundTrip(wire)).toBe(wire)
  }
  expect(await codec().decode(goBytesRoundTrip(native), gemini)).toEqual({ kind: "owned", value: signature, target, synthetic: false })
  expect(await codec().decode(goBytesRoundTrip(origin), { domain: "gemini/part/thoughtSignature" })).toEqual({ kind: "origin", target, syntheticItem: false })
})

test("carriers issued with the legacy text marker still decode", async () => {
  const native = await codec().encode("AAH+/w==", target, field)
  expect(legacyWire(native).startsWith(`${LEGACY_AFFINITY_MARKER}1:`)).toBe(true)
  expect(await codec().decode(legacyWire(native), field)).toEqual({ kind: "owned", value: "AAH+/w==", target, synthetic: false })
  const originField = { domain: "responses/reasoning/encrypted_content" }
  const origin = await codec().encodeOrigin(target, originField, { syntheticItem: true })
  expect(await codec().decode(legacyWire(origin), originField)).toEqual({ kind: "origin", target, syntheticItem: true })
  for (const value of [LEGACY_AFFINITY_MARKER, `${LEGACY_AFFINITY_MARKER}9:AAAA`, `${LEGACY_AFFINITY_MARKER}1A${native.slice(16)}`]) {
    await expect(codec().decode(value, field)).rejects.toBeInstanceOf(InvalidAffinityStateError)
  }
})

test("byte-concatenated Gemini frames split and resolve to the natural value; tampering still fails", async () => {
  const gemini = { domain: "gemini/part/thoughtSignature" }
  const signature = Buffer.from(Array.from({ length: 500 }, (_, n) => (n * 7) % 256)).toString("base64")
  const origin = await codec().encodeOrigin(target, gemini, { syntheticItem: false })
  const native = await codec().encode(signature, target, gemini)
  const merged = Buffer.concat([Buffer.from(origin, "base64"), Buffer.from(native, "base64")]).toString("base64")
  expect(splitConcatenatedAffinityFrames(merged)).toEqual([origin, native])
  expect(await codec().decode(merged, gemini)).toEqual({ kind: "owned", value: signature, target, synthetic: false })
  expect(await codec().decode(Buffer.concat([Buffer.from(origin, "base64"), Buffer.from(origin, "base64")]).toString("base64"), gemini)).toEqual({ kind: "origin", target, syntheticItem: false })
  const twoNatives = Buffer.concat([Buffer.from(native, "base64"), Buffer.from(native, "base64")]).toString("base64")
  await expect(codec().decode(twoNatives, gemini)).rejects.toBeInstanceOf(InvalidAffinityStateError)
  const tampered = Buffer.from(merged, "base64")
  tampered[tampered.length - 40] ^= 1
  await expect(codec().decode(tampered.toString("base64"), gemini)).rejects.toBeInstanceOf(InvalidAffinityStateError)
  expect(splitConcatenatedAffinityFrames(native)).toBeUndefined()
})
