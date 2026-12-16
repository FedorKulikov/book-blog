// Общая атомарная блокировка для редакционных операций и операций с черновиками.
//
// Владелец блокировки пишет owner.json: pid, hostname, acquiredAt, token.
// Снятие — только владельцем по совпадению token. Автоматического снятия по TTL
// нет: аварийно оставшуюся блокировку разбирает человек по инструкции README.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { SocialError } from './errors.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const validOwner = (owner) => owner
  && typeof owner === 'object'
  && Number.isInteger(owner.pid) && owner.pid > 0
  && typeof owner.hostname === 'string' && owner.hostname.length > 0
  && typeof owner.acquiredAt === 'string' && Number.isFinite(Date.parse(owner.acquiredAt))
  && typeof owner.token === 'string' && owner.token.length > 0

// Чтение метаданных владельца без попыток снятия блокировки. Повреждённые
// метаданные означают неопределённость: блокировка остаётся, наружу отдаётся
// только безопасная информация (без путей и секретов).
export function readLockInfo(lockDir) {
  if (!existsSync(lockDir)) return { locked: false, owner: null, metadata: 'none' }
  const ownerPath = join(lockDir, 'owner.json')
  if (!existsSync(ownerPath)) return { locked: true, owner: null, metadata: 'missing' }
  try {
    const owner = JSON.parse(readFileSync(ownerPath, 'utf8'))
    if (!validOwner(owner)) return { locked: true, owner: null, metadata: 'invalid' }
    return {
      locked: true,
      owner: {
        pid: owner.pid,
        hostname: owner.hostname,
        acquiredAt: owner.acquiredAt,
        token: owner.token,
      },
      metadata: 'ok',
    }
  } catch {
    return { locked: true, owner: null, metadata: 'unreadable' }
  }
}

const busyError = (lockDir, code, lockName) => {
  const info = readLockInfo(lockDir)
  return new SocialError(code, { lock: lockName, owner: info.owner, metadata: info.metadata })
}

function releaseOwnLock(lockDir, token) {
  const ownerPath = join(lockDir, 'owner.json')
  if (!existsSync(ownerPath)) return false
  try {
    const owner = JSON.parse(readFileSync(ownerPath, 'utf8'))
    if (!validOwner(owner) || owner.token !== token) return false
  } catch {
    return false
  }
  try {
    rmSync(lockDir, { recursive: true, force: true })
    return true
  } catch {
    return false
  }
}

const writeOwner = (lockDir) => {
  const token = randomUUID()
  const owner = {
    pid: process.pid,
    hostname: hostname(),
    acquiredAt: new Date().toISOString(),
    token,
  }
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify(owner, null, 2), 'utf8')
  return token
}

async function acquire(lockDir, { timeoutMs, retryMs, code, lockName }) {
  mkdirSync(dirname(lockDir), { recursive: true })
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      mkdirSync(lockDir)
      break
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      if (Date.now() >= deadline) throw busyError(lockDir, code, lockName)
      await sleep(retryMs)
    }
  }
}

export async function withLock(lockDir, fn, options = {}) {
  const { timeoutMs = 60000, retryMs = 20, code = 'lock_busy', lockName = 'lock' } = options
  await acquire(lockDir, { timeoutMs, retryMs, code, lockName })
  let token
  try {
    token = writeOwner(lockDir)
  } catch {
    try { rmSync(lockDir, { recursive: true, force: true }) } catch { /* fail-closed */ }
    throw new SocialError(`${lockName}_lock_metadata_failed`)
  }
  try {
    const result = await fn()
    if (!releaseOwnLock(lockDir, token)) throw busyError(lockDir, code, lockName)
    return result
  } catch (error) {
    releaseOwnLock(lockDir, token)
    throw error
  }
}

export function withLockSync(lockDir, fn, options = {}) {
  const { code = 'lock_busy', lockName = 'lock' } = options
  mkdirSync(dirname(lockDir), { recursive: true })
  try {
    mkdirSync(lockDir)
  } catch (error) {
    if (error?.code === 'EEXIST') throw busyError(lockDir, code, lockName)
    throw error
  }
  let token
  try {
    token = writeOwner(lockDir)
  } catch {
    try { rmSync(lockDir, { recursive: true, force: true }) } catch { /* fail-closed */ }
    throw new SocialError(`${lockName}_lock_metadata_failed`)
  }
  try {
    const result = fn()
    if (!releaseOwnLock(lockDir, token)) throw busyError(lockDir, code, lockName)
    return result
  } catch (error) {
    releaseOwnLock(lockDir, token)
    throw error
  }
}
