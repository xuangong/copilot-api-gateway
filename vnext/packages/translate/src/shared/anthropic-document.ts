// Anthropic `document` blocks (PDFs and plain-text documents, e.g. what Claude
// Code's Read tool returns for a PDF) projected onto OpenAI content parts.
// Adapted from reference copilot-gateway 535690538 (#673).
// https://platform.claude.com/docs/en/build-with-claude/pdf-support

type JsonObject = Record<string, unknown>
const isObject = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value)

export const DOCUMENT_CLOSE_TAG = '</document>'

/** A document's own pieces, before any OpenAI-specific shaping. */
export type DocumentPiece =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'image'; readonly url: string }
  | { readonly kind: 'file'; readonly dataUrl?: string; readonly url?: string; readonly filename: string }

const escape = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

function imageUrl(source: unknown): string | undefined {
  if (!isObject(source)) return undefined
  if (source.type === 'base64' && typeof source.data === 'string') return `data:${typeof source.media_type === 'string' ? source.media_type : 'application/octet-stream'};base64,${source.data}`
  return source.type === 'url' && typeof source.url === 'string' ? source.url : undefined
}

/**
 * The pieces of one document block, framed by `<document>` tags when it carries
 * a title or context (which have no slot on OpenAI file parts). An unreadable
 * source yields nothing rather than a part the upstream would reject.
 */
export function documentPieces(block: JsonObject): DocumentPiece[] {
  const source = isObject(block.source) ? block.source : {}
  const title = typeof block.title === 'string' ? block.title : undefined
  const context = typeof block.context === 'string' ? block.context : undefined
  const mediaType = typeof source.media_type === 'string' ? source.media_type : 'application/pdf'
  const filename = title ?? (mediaType === 'application/pdf' ? 'document.pdf' : 'document')
  let body: DocumentPiece[] = []
  if (source.type === 'base64' && typeof source.data === 'string') body = [{ kind: 'file', dataUrl: `data:${mediaType};base64,${source.data}`, filename }]
  // Anthropic's URL document source always names a PDF.
  else if (source.type === 'url' && typeof source.url === 'string') body = [{ kind: 'file', url: source.url, filename }]
  else if (source.type === 'text' && typeof source.data === 'string') body = [{ kind: 'text', text: source.data }]
  else if (source.type === 'content' && Array.isArray(source.content)) {
    body = source.content.flatMap((part: unknown): DocumentPiece[] => {
      if (!isObject(part)) return []
      if (part.type === 'text' && typeof part.text === 'string') return [{ kind: 'text', text: part.text }]
      const url = part.type === 'image' ? imageUrl(part.source) : undefined
      return url ? [{ kind: 'image', url }] : []
    })
  }
  if (body.length === 0) return []
  if (title === undefined && context === undefined && body.length === 1 && body[0]!.kind === 'file') return body
  const opening = ['<document>', ...(title === undefined ? [] : [`<title>${escape(title)}</title>`]), ...(context === undefined ? [] : [`<context>${escape(context)}</context>`])].join('\n')
  return [{ kind: 'text', text: opening }, ...body, { kind: 'text', text: DOCUMENT_CLOSE_TAG }]
}
