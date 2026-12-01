/**
 * Structural Gemini protocol types used by the gemini-via-* translator pairs.
 *
 * Lives alongside the helpers in `shared/gemini-via/` (not in @vibe-llm/protocols)
 * because the protocols package exports a loose zod-inferred GeminiPayload that
 * leaves nested shapes as `unknown`. Translator code needs concrete shapes for
 * tool/part/usage handling, so we keep them here. Mirrors copilot-gateway's
 * `protocols/src/gemini/index.ts`.
 */

export interface GeminiPayload {
  contents?: GeminiContent[]
  systemInstruction?: GeminiContent
  tools?: GeminiToolGroup[]
  toolConfig?: { functionCallingConfig?: GeminiFunctionCallingConfig }
  generationConfig?: GeminiGenerationConfig
  safetySettings?: GeminiSafetySetting[]
  cachedContent?: string
}

export interface GeminiContent {
  role?: 'user' | 'model'
  parts: GeminiPart[]
}

export interface GeminiPart {
  text?: string
  thought?: boolean
  thoughtSignature?: string
  inlineData?: { mimeType: string; data: string }
  functionCall?: { id?: string; name: string; args: Record<string, unknown> }
  functionResponse?: { id?: string; name: string; response: unknown }
  fileData?: { mimeType: string; fileUri: string }
  executableCode?: unknown
  codeExecutionResult?: unknown
}

export interface GeminiGenerationConfig {
  temperature?: number
  topP?: number
  topK?: number
  maxOutputTokens?: number
  stopSequences?: string[]
  candidateCount?: number
  presencePenalty?: number
  frequencyPenalty?: number
  seed?: number
  responseMimeType?: string
  responseSchema?: unknown
  responseJsonSchema?: unknown
  thinkingConfig?: GeminiThinkingConfig
}

export interface GeminiThinkingConfig {
  thinkingBudget?: number
  thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high' | string
  includeThoughts?: boolean
}

export interface GeminiFunctionCallingConfig {
  mode?: 'AUTO' | 'ANY' | 'NONE' | 'VALIDATED'
  allowedFunctionNames?: string[]
}

export interface GeminiToolGroup {
  functionDeclarations?: GeminiFunctionDeclaration[]
  googleSearch?: unknown
  googleSearchRetrieval?: unknown
  codeExecution?: unknown
  computerUse?: unknown
  urlContext?: unknown
  fileSearch?: unknown
  mcpServers?: unknown
  googleMaps?: unknown
}

export interface GeminiFunctionDeclaration {
  name: string
  description?: string
  parameters?: Record<string, unknown>
  parametersJsonSchema?: unknown
}

export interface GeminiSafetySetting {
  category: string
  threshold: string
}

export interface GeminiResult {
  candidates?: GeminiCandidate[]
  usageMetadata?: GeminiUsageMetadata
  modelVersion?: string
  responseId?: string
}

export interface GeminiCandidate {
  content: GeminiContent
  finishReason?: GeminiFinishReason
  index: number
  groundingMetadata?: GeminiGroundingMetadata
}

/**
 * Web-grounding evidence attached to a candidate.
 *
 * Synthesised from whatever citation channel the hub protocol offers (Chat
 * Completions `annotations[].url_citation`, Messages `web_search_tool_result`).
 * `groundingSupports` is deliberately never emitted: it correlates grounding
 * chunks with character spans of the answer, and no hub protocol gives us those
 * offsets. Clients that only read `groundingChunks` — the common case, and what
 * the dashboard does — see complete data.
 */
export interface GeminiGroundingMetadata {
  webSearchQueries?: string[]
  groundingChunks?: Array<{ web: { uri: string; title?: string } }>
}

export type GeminiFinishReason =
  | 'STOP'
  | 'MAX_TOKENS'
  | 'SAFETY'
  | 'RECITATION'
  | 'OTHER'
  | 'MALFORMED_FUNCTION_CALL'
  | 'FINISH_REASON_UNSPECIFIED'

export interface GeminiUsageMetadata {
  promptTokenCount?: number
  candidatesTokenCount?: number
  totalTokenCount?: number
  thoughtsTokenCount?: number
  cachedContentTokenCount?: number
}

export interface GeminiErrorResponse {
  error: {
    code: number
    message: string
    status: string
  }
}

export type GeminiStreamEvent = GeminiResult | GeminiErrorResponse
