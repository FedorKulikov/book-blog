// Изоляция изображений.
// Разрешены только файлы из явно заданного каталога редакционных материалов
// (SOCIAL_MEDIA_INBOX). Файл копируется в хранилище черновика, публикуется
// исключительно копия, а SHA-256 содержимого входит в payloadHash.
// Символические ссылки запрещены: realpath не должен выходить за каталог.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { extname, join, sep } from 'node:path'
import { SocialError } from './api.mjs'
import { stateDir } from './journal.mjs'

const ALLOWED_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp'])
const MAX_BYTES = 10 * 1024 * 1024

export const mediaInboxDir = () => process.env.SOCIAL_MEDIA_INBOX || join(stateDir(), 'media-inbox')
export const draftMediaDir = () => join(stateDir(), 'media')

export function copyImageIntoDraftStorage(draftId, sourcePath) {
  const raw = String(sourcePath ?? '').trim()
  if (!raw) return null

  const inbox = mediaInboxDir()
  if (!existsSync(inbox)) throw new SocialError('media_inbox_missing', inbox)
  const inboxReal = realpathSync(inbox)

  if (!existsSync(raw)) throw new SocialError('image_not_found', raw)
  const stat = lstatSync(raw)
  if (stat.isSymbolicLink()) throw new SocialError('image_symlink_forbidden', raw)

  const real = realpathSync(raw)
  if (!real.startsWith(inboxReal + sep)) throw new SocialError('image_outside_media_dir', real)

  const ext = extname(real).toLowerCase()
  if (!ALLOWED_EXT.has(ext)) throw new SocialError('image_type_not_allowed', ext || '(нет расширения)')

  const bytes = readFileSync(real)
  if (bytes.length === 0) throw new SocialError('image_empty')
  if (bytes.length > MAX_BYTES) throw new SocialError('image_too_large', String(bytes.length))

  const storedPath = join(draftMediaDir(), draftId + ext)
  mkdirSync(draftMediaDir(), { recursive: true })
  writeFileSync(storedPath, bytes)

  return {
    storedPath,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    ext,
  }
}