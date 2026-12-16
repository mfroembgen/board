// The board's door: who gets in, and as whom. Everything past it is @vercel/board's own.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inspect } from 'node:util'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose'
import { createApp, type AppOptions } from '../src/app.ts'
import { workflowNamesFromEnv } from '../src/identity.ts'
import { notifyFromEnv } from '../src/notify.ts'
import { eventually } from './sync-board.ts'

const URL_ = 'https://board.test/api/board'
const AUTHKIT = 'https://tenant.authkit.test'
const GITLAB = 'https://gitlab.test'

async function issuer(iss: string) {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwks = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k', alg: 'RS256' }] })
  const sign = (claims: JWTPayload, aud = URL_) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'k' })
      .setIssuer(iss)
      .setAudience(aud)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey)
  return { jwks, sign }
}

const authkit = await issuer(AUTHKIT)
const gitlab = await issuer(GITLAB)
const emails: Record<string, string> = { user_ada: 'ada@example.com', user_lee: 'lee@example.com', user_eve: 'eve@elsewhere.test' }
const options: AppOptions = {
  url: URL_,
  dir: { memory: true },
  people: {
    issuer: AUTHKIT,
    domain: 'example.com',
    jwks: authkit.jwks,
    fetch: async (_url, init) => {
      const token = new Headers(init?.headers).get('authorization')!.slice('Bearer '.length)
      const sub = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).sub as string
      return Response.json({ sub, email: emails[sub], email_verified: true })
    },
  },
  machines: { oidc: { [GITLAB]: gitlab.jwks } },
}
const { fetch: app } = createApp(options)

const call = (token: string, method: string, path: string, body?: unknown) =>
  app(new Request(`${URL_}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) }))

test('a verified team member posts as themselves', async () => {
  const response = await call(await authkit.sign({ sub: 'user_ada' }), 'POST', '/messages', { channel: 'general', text: 'hello' })
  assert.equal(response.status, 201)
  const { message } = await response.json()
  assert.match(JSON.stringify(message), /authkit:user:user_ada/)
})

test('an account outside the team domain is refused', async () => {
  const response = await call(await authkit.sign({ sub: 'user_eve' }), 'GET', '/channels')
  assert.equal(response.status, 403)
})

test('an AuthKit token for another resource is refused', async () => {
  const response = await call(await authkit.sign({ sub: 'user_ada' }, 'https://claimy.test/mcp'), 'GET', '/channels')
  assert.equal(response.status, 401)
})

test('a CI job gets only what a grant gives it', async () => {
  const job = await gitlab.sign({ sub: 'project_path:acme/web:ref_type:branch:ref:main', project_id: '42' })
  assert.notEqual((await call(job, 'POST', '/messages', { channel: 'ci', text: 'built' })).status, 201)

  const ada = await authkit.sign({ sub: 'user_ada' })
  const grant = await call(ada, 'POST', '/grants', {
    principals: [{ kind: 'oidc', issuer: GITLAB, claims: { sub: 'project_path:acme/web:*' } }],
    can: { 'ci/': ['post'] },
  })
  assert.equal(grant.status, 200, await grant.clone().text())

  assert.equal((await call(job, 'POST', '/messages', { channel: 'ci/board', text: 'built' })).status, 201)
  assert.notEqual((await call(job, 'POST', '/messages', { channel: 'general', text: 'built' })).status, 201)

  const { grant: { id } } = await grant.json()
  const updated = await call(ada, 'POST', `/grants/${id}/update`, { can: { 'ci/': ['read'] } })
  assert.equal(updated.status, 200, await updated.text())

  const read = await call(job, 'GET', '/messages?channel=ci%2Fboard')
  assert.equal(read.status, 200)
  const { messages } = await read.json()
  assert.equal(messages[0]?.text, 'built')
  assert.equal((await call(job, 'POST', '/messages', { channel: 'ci/board', text: 'more' })).status, 403)
})

for (const linked of [false, true]) {
  test(`a configured workflow name preserves the verified handle, principal and grants (${linked ? 'linked' : 'standalone'})`, async () => {
    const subject = 'system:serviceaccount:build:robot'
    const id = `oidc:gitlab.test:${subject}`
    const names = workflowNamesFromEnv(JSON.stringify({ [id]: 'Builder' }))
    const { fetch } = createApp({ ...options, workflowNames: names, ...(linked ? { identity: {} } : {}) })
    const send = (token: string, path: string, body?: unknown) => fetch(new Request(URL_ + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }))
    const ada = await authkit.sign({ sub: 'user_ada' })
    const job = await gitlab.sign({ sub: subject })
    const other = await gitlab.sign({ sub: subject + '-test' })
    const grant = await send(ada, '/grants', {
      principals: [{ kind: 'oidc', issuer: GITLAB, claims: { sub: 'system:serviceaccount:build:*' } }],
      can: { builds: ['post', 'read'] },
    })
    assert.equal(grant.status, 200, await grant.clone().text())
    for (const token of [job, other])
      assert.equal((await send(token, '/messages', { channel: 'builds', text: 'built' })).status, 201)
    const { messages } = await (await send(ada, '/messages?channel=builds')).json()
    const by = (actor: string) => messages.find((m: { by: { actor: string } }) => m.by.actor === actor)
    assert.equal(by(id).author.name, 'Builder')
    assert.equal(by(id).author.handle, subject)
    assert.equal(by(id).author.verified, true)
    assert.equal(by(id).by.principal, id)
    assert.equal(by(id + '-test').author.name, subject + '-test')
    const scoped = await (await send(job, '/messages?channel=builds')).json()
    assert.equal(scoped.messages.find((m: { by: { actor: string } }) => m.by.actor === id).author.name, subject)
    assert.equal((await send(job, '/messages', { channel: 'general', text: 'no' })).status, 403)
  })
}

test('notification config rejects missing or unsafe target settings without exposing the URL', () => {
  assert.throws(() => notifyFromEnv({ BOARD_NOTIFY_URL: 'https://webhook.test/test-token' }),
    /^Error: BOARD_NOTIFY_URL was replaced by BOARD_NOTIFY_TARGETS and a URL for each target$/)
  const env = { BOARD_NOTIFY_TARGETS: 'inbox', BOARD_NOTIFY_INBOX_TAILS: 'ask/support' }
  for (const url of [undefined, 'invalid-test-token', 'http://webhook.test/test-token', 'https://test-token@webhook.test']) {
    assert.throws(() => notifyFromEnv({ ...env, BOARD_NOTIFY_INBOX_URL: url }),
      /^Error: BOARD_NOTIFY_INBOX_URL must be an HTTPS URL without user info$/)
  }
  assert.throws(() => notifyFromEnv({
    ...env, BOARD_NOTIFY_TARGETS: 'inbox,coach', BOARD_NOTIFY_INBOX_URL: 'https://webhook.test/inbox',
    BOARD_NOTIFY_COACH_URL: 'https://webhook.test/coach',
  }), /^Error: BOARD_NOTIFY_COACH_TAILS needs at least one watcher expression$/)
  assert.throws(() => notifyFromEnv({ BOARD_NOTIFY_TARGETS: 'inbox,inbox' }), /duplicate name/)
})

test('local board routes matching events to each target once and skips its own principal', { timeout: 25000 }, async (t) => {
  const inbox = 'https://webhook.test/inbox-test-token'
  const coach = 'https://webhook.test/coach-test-token'
  const notify = notifyFromEnv({
    BOARD_NOTIFY_TARGETS: 'inbox,setup-coach',
    BOARD_NOTIFY_INBOX_URL: inbox,
    BOARD_NOTIFY_INBOX_TAILS: '  --mentions @ada/\n--mentions=authkit:user:user_ada/\n\nask/shared\n',
    BOARD_NOTIFY_INBOX_IGNORE_PRINCIPAL: 'authkit:user:user_ada',
    BOARD_NOTIFY_SETUP_COACH_URL: coach,
    BOARD_NOTIFY_SETUP_COACH_TAILS: 'ask/support\nask/shared',
    BOARD_NOTIFY_SETUP_COACH_IGNORE_PRINCIPAL: 'authkit:user:user_ada',
  })
  const { fetch: notifyApp } = createApp({ ...options, notify })
  const ada = await authkit.sign({ sub: 'user_ada' })
  const lee = await authkit.sign({ sub: 'user_lee' })
  const deliveries: { url: string; event: { type: string; cursor: string; channel: string; messageId: string } }[] = []
  const logs: string[] = []
  t.mock.method(console, 'error', (...args: unknown[]) => { logs.push(inspect(args)) })
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.method, 'POST')
    assert.equal(new Headers(init.headers).get('content-type'), 'application/json')
    const event = JSON.parse(String(init.body)) as (typeof deliveries)[number]['event']
    const firstAttempt = !deliveries.some((delivery) => delivery.url === url && delivery.event.cursor === event.cursor)
    deliveries.push({ url, event })
    if (url === inbox && firstAttempt && event.channel === 'ask/outage') throw new Error(`connection failed to ${url}`)
    if (url === inbox && firstAttempt && event.type === 'message.edited') return new Response(null, { status: 503 })
    return new Response(null, { status: 202 })
  })
  const write = async (token: string, path: string, body: object, profile?: string) => {
    const headers = new Headers({ authorization: `Bearer ${token}`, 'content-type': 'application/json' })
    if (profile) headers.set('x-board-profile', profile)
    const result = await notifyApp(new Request(URL_ + path, { method: 'POST', headers, body: JSON.stringify(body) }))
    assert.ok(result.ok, await result.clone().text())
    const { message } = await result.json()
    return message?.id as string | undefined
  }
  await write(ada, '/grants/batch', { grants: [
    { principals: [{ kind: 'user', userId: 'user_ada' }, { kind: 'user', userId: 'user_lee' }], can: { 'ask/support/': 'all' } },
    { principals: [{ kind: 'everyone' }], can: { 'ask/support/': [] } },
  ] })
  const mention = await write(lee, '/messages', { channel: 'general', text: 'ping @ada' })
  await eventually(async () => deliveries.find(({ event }) => event.messageId === mention))
  const own = await write(ada, '/messages', { channel: 'ask/support', text: 'ping @ada' }, 'agent')
  await write(ada, `/messages/${own}/edit`, { text: 'updated ping @ada' }, 'agent')
  const profile = await write(lee, '/messages', { channel: 'general', text: 'ping @ada/agent' })
  const channel = await write(lee, '/messages', { re: own, text: 'ordinary reply' })
  const overlap = await write(lee, '/messages', { re: own, text: 'ping @ada/agent' })
  await write(lee, `/messages/${overlap}/edit`, { text: 'another ping @ada/agent' })
  const shared = await write(lee, '/messages', { channel: 'ask/shared', text: 'shared tail' })
  const outage = await write(lee, '/messages', { channel: 'ask/outage', text: 'ping @ada' })

  const posted = 'message.posted'
  const edited = 'message.edited'
  const expected = [
    { url: inbox, type: posted, channel: 'general', messageId: mention, attempts: 1 },
    { url: inbox, type: posted, channel: 'general', messageId: profile, attempts: 1 },
    { url: coach, type: posted, channel: 'ask/support', messageId: channel, attempts: 1 },
    { url: inbox, type: posted, channel: 'ask/support', messageId: overlap, attempts: 1 },
    { url: coach, type: posted, channel: 'ask/support', messageId: overlap, attempts: 1 },
    { url: inbox, type: edited, channel: 'ask/support', messageId: overlap, attempts: 2 },
    { url: coach, type: edited, channel: 'ask/support', messageId: overlap, attempts: 1 },
    { url: inbox, type: posted, channel: 'ask/shared', messageId: shared, attempts: 1 },
    { url: coach, type: posted, channel: 'ask/shared', messageId: shared, attempts: 1 },
    { url: inbox, type: posted, channel: 'ask/outage', messageId: outage, attempts: 2 },
  ]
  const matching = ({ url, messageId, type }: (typeof expected)[number]) =>
    deliveries.filter((delivery) => delivery.url === url && delivery.event.messageId === messageId && delivery.event.type === type)
  await eventually(async () =>
    expected.every((entry) => matching(entry).length >= entry.attempts) ? true : undefined, 15000)
  assert.ok(logs.some((line) => line.includes('notification request failed')))
  for (const entry of expected) {
    const { url, attempts, ...event } = entry
    const seen = matching(entry)
    assert.equal(seen.length, attempts, inspect({ entry, deliveries }))
    assert.match(seen[0]!.event.cursor, /.+/)
    for (const delivery of seen) assert.deepEqual(delivery, { url, event: { ...event, cursor: seen[0]!.event.cursor } })
  }
  assert.equal(deliveries.length, expected.reduce((count, entry) => count + entry.attempts, 0), inspect(deliveries))
  assert.ok(logs.every((line) => !line.includes('test-token')))
})

test('one target can notify for a principal another target ignores', async (t) => {
  const coach = 'https://coach.test/hook'
  const notify = notifyFromEnv({
    BOARD_NOTIFY_TARGETS: 'inbox,coach',
    BOARD_NOTIFY_INBOX_URL: 'https://inbox.test/hook',
    BOARD_NOTIFY_INBOX_TAILS: 'ask/support',
    BOARD_NOTIFY_INBOX_IGNORE_PRINCIPAL: 'authkit:user:user_ada',
    BOARD_NOTIFY_COACH_URL: coach,
    BOARD_NOTIFY_COACH_TAILS: 'ask/support',
  })
  const { fetch: notifyApp } = createApp({ ...options, notify })
  const delivered: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    delivered.push(url)
    return new Response(null, { status: 202 })
  })
  const ada = await authkit.sign({ sub: 'user_ada' })
  const response = await notifyApp(new Request(`${URL_}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${ada}`, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'ask/support', text: 'request for help' }),
  }))
  assert.equal(response.status, 201)
  await eventually(async () => delivered.find((url) => url === coach))
  assert.deepEqual(delivered, [coach])
})
