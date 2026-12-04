#!/usr/bin/env node
// CLI владельца: одобрение черновиков и разбор неопределённых результатов.
//
// ВАЖНО: это не граница полномочий. Команды выполняются в той же учётной записи
// ОС, что и агент, поэтому инструмент публикации в MCP-сервере отключён по
// умолчанию (SOCIAL_ENABLE_PUBLISH_TOOL). CLI нужен для подготовки и разбора,
// а не как защита.
import { approveDraft, listDrafts, readDraft, resolveUnknown, revokeDraft } from './lib/drafts.mjs'
import { append, tail } from './lib/journal.mjs'

const [command, arg, ...rest] = process.argv.slice(2)
const owner = process.env.SOCIAL_OWNER_NAME || 'owner'
const flag = (name) => {
  const index = rest.indexOf(`--${name}`)
  return index === -1 ? null : (rest[index + 1] ?? null)
}
const print = (value) => process.stdout.write(JSON.stringify(value, null, 2) + '\n')

switch (command) {
  case 'list':
    print(listDrafts().map(({ id, platform, status, target, payloadHash, imagePath, text }) => ({ id, platform, status, target, payloadHash, hasImage: Boolean(imagePath), preview: text.slice(0, 80) })))
    break
  case 'show':
    print(readDraft(arg))
    break
  case 'approve':
    print(approveDraft(arg, owner))
    break
  case 'revoke':
    print(revokeDraft(arg))
    break
  case 'resolve-published':
    print(resolveUnknown(arg, 'published', { externalId: flag('id'), postUrl: flag('url'), owner }))
    break
  case 'resolve-absent':
    print(resolveUnknown(arg, 'absent', { owner }))
    break
  case 'journal':
    print(tail(Number(arg) || 20))
    break
  default:
    append({ op: 'owner_cli_help' })
    print({
      usage: [
        'node owner.mjs list',
        'node owner.mjs show <draftId>',
        'node owner.mjs approve <draftId>',
        'node owner.mjs revoke <draftId>',
        'node owner.mjs resolve-published <draftId> --id <messageId|postId> --url <ссылка>',
        'node owner.mjs resolve-absent <draftId>',
        'node owner.mjs journal [n]',
      ],
      note: 'Общая публикация включается через SOCIAL_ENABLE_PUBLISH_TOOL=true и SOCIAL_PUBLISH_ENABLED=true. Автопубликация без поштучного одобрения действует только для Telegram при дополнительном SOCIAL_AUTOPUBLISH_TELEGRAM=true.',
    })
}