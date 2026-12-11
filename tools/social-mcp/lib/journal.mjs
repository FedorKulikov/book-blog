// Журнал операций: append-only JSONL вне репозитория.
// Токены и ключи в записи не попадают — значения полей с такими именами
// заменяются на [redacted] перед записью.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const stateDir = () => process.env.SOCIAL_STATE_DIR || join(homedir(), '.dsh', 'social')
export const journalPath = () => join(stateDir(), 'journal.jsonl')
export const draftsDir = () => join(stateDir(), 'drafts')
export const approvalsDir = () => join(stateDir(), 'approvals')

const SECRETISH = /(token|secret|key|password|authorization)/i

export function redact(value) {
  if (Array.isArray(value)) return value.map(redact)
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) out[k] = SECRETISH.test(k) ? '[redacted]' : redact(v)
    return out
  }
  return value
}

export function append(entry) {
  mkdirSync(stateDir(), { recursive: true })
  const record = redact({ ...entry, at: new Date().toISOString() })
  appendFileSync(journalPath(), JSON.stringify(record) + '\n', 'utf8')
  return record
}

export function tail(limit = 20) {
  if (!existsSync(journalPath())) return []
  const lines = readFileSync(journalPath(), 'utf8').split('\n').filter(Boolean)
  return lines.slice(-Math.max(1, limit)).map((line) => {
    try { return JSON.parse(line) } catch { return { unparsed: true } }
  })
}