// Строгая проверка идентификаторов: до любой файловой операции.
// Идентификатор черновика — только UUID v1–v8 в каноническом виде.
import { SocialError } from './api.mjs'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function assertDraftId(id) {
  const value = String(id ?? '')
  if (value.length !== 36) throw new SocialError('invalid_draft_id')
  if (value.includes('/') || value.includes('\\') || value.includes('..') || value.includes('\0')) {
    throw new SocialError('invalid_draft_id')
  }
  if (!UUID_RE.test(value)) throw new SocialError('invalid_draft_id')
  return value
}