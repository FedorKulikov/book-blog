// Тесты PowerShell-обёртки headless-редактора (Phase 6A).
// Запускаются только на Windows; фиктивный dsh не создаёт черновиков и не
// обращается к Telegram. Проверяются self-test, флаги, редактирование логов и
// отсутствие повтора при ошибке.
import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const WINDOWS = process.platform === 'win32'
const WRAPPER = fileURLToPath(new URL('../headless/run-editor.ps1', import.meta.url))
const OVERLAY = fileURLToPath(new URL('../headless/smm-headless.patch.yml', import.meta.url))
const POWERSHELL = process.env.SystemRoot
  ? join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  : 'powershell.exe'

let dir = ''
let store = ''
let logs = ''

const runWrapper = (extra = []) => spawnSync(POWERSHELL, [
  '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WRAPPER,
  '-SkipGitCheck', '-SkipSocksCheck', '-StateDir', store, '-LogDir', logs, '-OverlayPath', OVERLAY,
  ...extra,
], { encoding: 'utf8', env: { ...process.env } })

const latestLog = () => {
  const files = readdirSync(logs).filter((name) => name.endsWith('.log')).sort()
  return readFileSync(join(logs, files[files.length - 1]), 'utf8')
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'headless-wrapper-'))
  store = join(dir, 'store')
  logs = join(dir, 'logs')
  mkdirSync(store, { recursive: true })
  mkdirSync(logs, { recursive: true })
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('33. PowerShell-обёртка headless-редактора', () => {
  it('self-test проходит с отключёнными внешними проверками', { skip: !WINDOWS }, () => {
    const result = runWrapper(['-SelfTest', '-DshCommand', process.env.ComSpec])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /selftest=ok/)
    assert.match(result.stdout, /check redaction=ok/)
  })

  it('self-test не запускает dsh', { skip: !WINDOWS }, () => {
    const counter = join(dir, 'counter.txt')
    const fake = join(dir, 'fake-selftest.cmd')
    writeFileSync(fake, `@echo off\r\necho run>>"${counter}"\r\nexit /b 0\r\n`)
    const result = runWrapper(['-SelfTest', '-DshCommand', fake])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(existsSync(counter), false)
  })

  it('publish-флаг true останавливает обёртку', { skip: !WINDOWS }, () => {
    const badOverlay = join(dir, 'bad-overlay.yml')
    const text = readFileSync(OVERLAY, 'utf8').replace('SOCIAL_ENABLE_PUBLISH_TOOL: "false"', 'SOCIAL_ENABLE_PUBLISH_TOOL: "true"')
    writeFileSync(badOverlay, text)
    const result = spawnSync(POWERSHELL, [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WRAPPER,
      '-SelfTest', '-SkipGitCheck', '-SkipSocksCheck', '-StateDir', store, '-LogDir', logs,
      '-OverlayPath', badOverlay, '-DshCommand', process.env.ComSpec,
    ], { encoding: 'utf8', env: { ...process.env } })
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /publish flag is not false/)
  })

  it('успешный фиктивный запуск редактирует секреты и не пишет полный вывод draft_show', { skip: !WINDOWS }, () => {
    const fake = join(dir, 'fake-ok.cmd')
    writeFileSync(fake, '@echo off\r\n'
      + 'echo TELEGRAM_BOT_TOKEN=123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk\r\n'
      + 'echo FULL_DRAFT_OUTPUT_SHOULD_NOT_BE_LOGGED\r\n'
      + 'echo EDITOR_RESULT {"planId":"11111111-1111-4111-8111-111111111111","draftId":"22222222-2222-4222-8222-222222222222","status":"draft"}\r\n'
      + 'exit /b 0\r\n')
    const result = runWrapper(['-DshCommand', fake])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(result.stdout, /result=success planId=11111111-1111-4111-8111-111111111111 draftId=22222222-2222-4222-8222-222222222222/)
    const log = latestLog()
    assert.ok(!log.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk'), 'токен не должен попадать в лог')
    assert.ok(!log.includes('FULL_DRAFT_OUTPUT_SHOULD_NOT_BE_LOGGED'), 'полный вывод draft_show не должен попадать в лог')
    assert.match(log, /result=success planId=11111111-1111-4111-8111-111111111111 draftId=22222222-2222-4222-8222-222222222222/)
  })

  it('ошибка без EDITOR_RESULT завершает запуск и не повторяет dsh', { skip: !WINDOWS }, () => {
    const counter = join(dir, 'fail-counter.txt')
    const fake = join(dir, 'fake-fail.cmd')
    writeFileSync(fake, '@echo off\r\n'
      + `echo run>>"${counter}"\r\n`
      + 'echo EDITOR_STOPPED: source unavailable TELEGRAM_BOT_TOKEN=123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk\r\n'
      + 'exit /b 0\r\n')
    const result = runWrapper(['-DshCommand', fake])
    assert.equal(result.status, 1, result.stdout + result.stderr)
    assert.match(result.stdout, /result=error reason=source unavailable TELEGRAM_BOT_TOKEN=\[redacted\]/)
    assert.ok(!result.stdout.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk'))
    assert.equal(readFileSync(counter, 'utf8').trim().split(/\r?\n/).length, 1, 'dsh должен быть вызван ровно один раз')
  })
})
