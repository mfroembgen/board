import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { board, eventually, URL_ } from './sync-board.ts'

type Phase = {
  dir: string
  token: string
  apiUrl: string
  responses: Record<string, unknown>
  event: string
  body: unknown
  id?: string
  waitForWrite?: boolean
}

const phase = JSON.parse(process.argv[2]!) as Phase
globalThis.fetch = async (input) => {
  const path = new URL(String(input)).pathname.replace(new URL(phase.apiUrl).pathname, '')
  return Response.json(phase.responses[path] ?? {})
}
const app = board({
  gitlab: { token: 'test', webhookSecret: phase.token, apiUrl: phase.apiUrl },
}, phase.dir)
const response = await app(new Request(`${URL_}/webhooks/gitlab`, {
  method: 'POST',
  headers: {
    'x-gitlab-token': phase.token,
    'x-gitlab-event': phase.event,
    ...(phase.id ? { 'idempotency-key': phase.id } : {}),
  },
  body: JSON.stringify(phase.body),
}))
assert.equal(response.status, 200)
if (phase.waitForWrite) {
  const inbox = new DatabaseSync(join(phase.dir, 'gitlab-inbox', 'gitlab-inbox.db'), { readOnly: true })
  const pending = inbox.prepare('SELECT attempt FROM deliveries ORDER BY rowid LIMIT 1')
  await eventually(async () => {
    const row = pending.get()
    return !row || Number(row.attempt) > 0 || undefined
  })
  inbox.close()
}
process.kill(process.pid, 'SIGKILL')
