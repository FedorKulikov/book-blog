// Изоляция изображений.
// Разрешены только файлы из явно заданного каталога редакционных материалов
// (SOCIAL_MEDIA_INBOX). Файл копируется в хранилище черновика, публикуется
// исключительно копия, а SHA-256 содержимого входит в payloadHash.
// Символические ссылки запрещены: realpath не должен выходить за каталог.
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { extname, isAbsolute, join, relative, sep } from 'node:path'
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

// Re-read and verify the immutable bytes approved in the draft payload.
// The returned Buffer is passed to the upload function, avoiding a second
// filesystem read (and a time-of-check/time-of-use substitution window).
export function readVerifiedDraftImage(storedPath, expectedSha256, expectedBytes) {
  if (!storedPath) {
    if (expectedSha256 == null && expectedBytes == null) return null
    throw new SocialError('draft_image_metadata_mismatch')
  }

  try {
    const root = realpathSync(draftMediaDir())
    const rawPath = String(storedPath)
    if (!isAbsolute(rawPath)) throw new SocialError('draft_image_path_forbidden')

    const stat = lstatSync(rawPath)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new SocialError('draft_image_file_forbidden')
    }

    const resolved = realpathSync(rawPath)
    const fromRoot = relative(root, resolved)
    if (!fromRoot || fromRoot === '..' || fromRoot.startsWith('..' + sep) || isAbsolute(fromRoot)) {
      throw new SocialError('draft_image_path_forbidden')
    }

    if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0 || stat.size !== expectedBytes) {
      throw new SocialError('draft_image_size_mismatch')
    }
    if (!/^[a-f0-9]{64}$/i.test(String(expectedSha256 ?? ''))) {
      throw new SocialError('draft_image_metadata_mismatch')
    }

    const bytes = readFileSync(resolved)
    if (bytes.length !== expectedBytes) throw new SocialError('draft_image_size_mismatch')

    const actualSha256 = createHash('sha256').update(bytes).digest('hex')
    if (actualSha256 !== expectedSha256) throw new SocialError('draft_image_hash_mismatch')
    return bytes
  } catch (error) {
    if (error instanceof SocialError) throw error
    throw new SocialError('draft_image_integrity_failed')
  }
}
