#!/usr/bin/env node
// CLI владельца: единственный путь создать одобрение на публикацию.
// Агент этим не пользуется — команды выполняет человек в своём терминале.
import { approveDraft, listDrafts, readDraft, revokeDraft } from './lib/drafts.mjs'
import { append, tail } from './lib/journal.mjs'

const [command, arg] = process.argv.slice(2)
const owner = process.env.SOCIAL_OWNER_NAME || 'owner'

function print(value) { process.stdout.write(JSON.stringify(value, null, 2) + '\n') }

switch (command) {
  case 'list':
    print(listDrafts().map(({ id, platform, status, target, text, payloadHash }) => ({ id, platform, status, target, payloadHash, preview: text.slice(0, 80) })))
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
        'node owner.mjs journal [n]',
      ],
      note: 'Публикация включается отдельно: SOCIAL_PUBLISH_ENABLED=true в окружении MCP-сервера.',
    })
}