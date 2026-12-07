import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { eventually } from './sync-board.ts'

test('the entry point enables Google linking and keeps identity metrics on the internal listener', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'board-server-'))
  const entry = fileURLToPath(new URL('../src/server.ts', import.meta.url))
  const child = spawn(process.execPath, [entry], {
    env: {
      HOST: '127.0.0.1',
      PORT: '0',
      BOARD_PUBLIC_URL: 'https://board.test/api/board',
      BOARD_DIR: dir,
      TEAM_DOMAIN: 'example.com',
      AUTHKIT_ISSUER: 'https://tenant.authkit.test',
      GOOGLE_CHAT_LINK_CLIENT_ID: 'client.apps.googleusercontent.com',
      GOOGLE_CHAT_LINK_CLIENT_SECRET: 'test-secret',
      BOARD_IDENTITY_METRICS_PORT: '0',
      BOARD_IDENTITY_METRICS_TOKEN: 'metrics-test-token',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const closed = once(child, 'close')
  t.after(async () => {
    child.kill()
    await closed
    await rm(dir, { recursive: true, force: true })
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (data) => { stdout += String(data) })
  child.stderr.on('data', (data) => { stderr += String(data) })
  const origins = () => [...stdout.matchAll(/Listening on: (http:\/\/127\.0\.0\.1:\d+)\//g)].map((match) => match[1]!)
  const ready = async (count: number) => eventually(async () => {
    assert.equal(child.exitCode, null, stderr)
    const addresses = origins()
    return addresses.length >= count ? addresses : undefined
  })
  const [origin] = await ready(1)
  const link = await fetch(origin + '/settings/google-chat', { redirect: 'manual' })
  assert.equal(link.status, 401)
  assert.match(await link.text(), /Sign in to link your Google account/)
  const [, internal] = await ready(2)
  const publicMetrics = await fetch(origin + '/metrics')
  assert.equal(publicMetrics.status, 200)
  assert.doesNotMatch(await publicMetrics.text(), /board_identity_|board_gitlab_directory_/)
  assert.equal((await fetch(internal + '/metrics')).status, 401)
  assert.equal((await fetch(internal + '/metrics', { headers: { authorization: 'Bearer wrong-token' } })).status, 401)
  const metrics = await fetch(internal + '/metrics', { headers: { authorization: 'Bearer metrics-test-token' } })
  assert.equal(metrics.status, 200)
  assert.match(await metrics.text(), /^board_identity_bindings_total\{status="pending"\} 0$/m)
  assert.equal((await fetch(internal + '/settings/google-chat')).status, 404)
})
