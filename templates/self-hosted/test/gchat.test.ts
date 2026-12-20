import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createPublicKey } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, mock, test } from 'node:test'
import type { MessageView } from '@vercel/board'
import { exportJWK, importPKCS8, SignJWT } from 'jose'
import { createIdentityDb } from '../src/identity.ts'
import { syncFromEnv, type SyncOptions } from '../src/sync.ts'
import { asAda, board, channel, eventually, inbox, read, recordLegacyLink, thread, until, URL_, type App } from './sync-board.ts'

const PROJECT_NUMBER = '123456789'
const ADD_ON = `service-${PROJECT_NUMBER}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`
const ENDPOINT = `${URL_}/webhooks/gchat`
const ADA = 'authkit:user:user_ada'
const BO = 'authkit:user:user_bo'
process.env.GOOGLE_CHAT_PROJECT_NUMBER = PROJECT_NUMBER
process.env.GOOGLE_CHAT_PUBSUB_AUDIENCE = ENDPOINT
process.env.GOOGLE_CHAT_PUBSUB_SERVICE_ACCOUNT_EMAIL = ADD_ON

const keys = mkdtempSync(join(tmpdir(), 'board-gchat-'))
after(() => rmSync(keys, { recursive: true, force: true }))
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=google-test', '-keyout', join(keys, 'key.pem'), '-out', join(keys, 'cert.pem')], { stdio: 'ignore' })
const privateKey = readFileSync(join(keys, 'key.pem'), 'utf8')
const cert = readFileSync(join(keys, 'cert.pem'), 'utf8')
const signingKey = await importPKCS8(privateKey, 'RS256')
const publicJwk = { ...(await exportJWK(createPublicKey(privateKey))), kid: 'google', alg: 'RS256', use: 'sig' }

const answers: Record<string, unknown> = {
  'https://www.googleapis.com/oauth2/v3/certs': { keys: [publicJwk] },
  'https://www.googleapis.com/service_accounts/v1/metadata/x509/chat@system.gserviceaccount.com': { chat: cert },
  'https://www.googleapis.com/oauth2/v1/certs': { google: cert },
}
type ChatPost = {
  text: string
  thread?: { name?: string; threadKey?: string }
  fallbackText?: string
  cardsV2?: { card: { sections: { widgets: {
    decoratedText?: { text: string; wrapText: boolean }
    buttonList?: { buttons: { text: string; icon: { iconUrl?: string; materialIcon?: { name: string } }; onClick: { openLink: { url: string } } }[] }
  }[] }[] } }[]
  accessoryWidgets?: unknown[]
}
const posted: { url: URL; body: ChatPost }[] = []
const createResponses: Response[] = []
const answer = async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.href === 'https://oauth2.googleapis.com/token')
    return Response.json({ access_token: 'fixture-access-token', expires_in: 3600, token_type: 'Bearer' })
  const space = url.pathname.match(/^\/v1\/(spaces\/[\w-]+)\/messages$/)?.[1]
  if (url.origin === 'https://chat.googleapis.com' && space && init?.method === 'POST') {
    const body = JSON.parse(String(init.body))
    posted.push({ url, body })
    const id = body.thread?.name ? url.searchParams.get('requestId') ?? 'reply' : 'm1'
    return createResponses.shift() ?? Response.json({
      name: `${space}/messages/m1.${id}`,
      thread: body.thread?.name ? body.thread : { name: `${space}/threads/t1` },
    })
  }
  if (url.origin === 'https://chat.googleapis.com' && init?.method === 'PATCH') {
    posted.push({ url, body: JSON.parse(String(init.body)) })
    return Response.json({ name: url.pathname.slice(4) })
  }
  const found = answers[url.href]
  return found ? Response.json(found) : new Response('not found', { status: 404 })
}
mock.method(globalThis, 'fetch', answer)
Object.assign(globalThis, { window: { fetch: answer } })

const logged: string[] = []
for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
  const original = console[method].bind(console)
  mock.method(console, method, (...args: unknown[]) => {
    logged.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg, Object.getOwnPropertyNames(arg ?? {})))).join(' '))
    original(...args)
  })
}

const gchatSync: SyncOptions['gchat'] = {
  credentials: { client_email: 'board@chat.iam.gserviceaccount.com', private_key: privateKey },
  projectNumber: PROJECT_NUMBER,
  botUserId: 'users/1',
  channelsBySpace: { 'spaces/AAAA': 'support' },
}

const token = (claims: Record<string, unknown> = {}, options: { kid?: string; issuer?: string; audience?: string } = {}) =>
  new SignJWT({ email: ADD_ON, email_verified: true, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: options.kid ?? 'google' })
    .setIssuer(options.issuer ?? 'https://accounts.google.com')
    .setAudience(options.audience ?? ENDPOINT)
    .setSubject('1')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(signingKey)

function chatEvent(options: { space?: Record<string, string>; extra?: object } = {}) {
  return {
    commonEventObject: { hostApp: 'CHAT' },
    chat: {
      eventTime: '2026-11-27T10:00:00Z',
      messagePayload: {
        space: options.space ?? { name: 'spaces/AAAA', type: 'ROOM', displayName: 'Support' },
        message: {
          name: 'spaces/AAAA/messages/m1.m1',
          sender: { name: 'users/7', displayName: 'Ada', type: 'HUMAN' },
          text: 'the export page is blank',
          thread: { name: 'spaces/AAAA/threads/t1' },
          space: { name: options.space?.name ?? 'spaces/AAAA' },
          createTime: '2026-11-27T10:00:00Z',
        },
      },
    },
    ...options.extra,
  }
}

const hook = (app: App, body: unknown, authorization?: string) =>
  app(new Request(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
    body: JSON.stringify(body),
  }))

const threadEnv = {
  GOOGLE_CHAT_CREDENTIALS: JSON.stringify(gchatSync!.credentials),
  GOOGLE_CHAT_PROJECT_NUMBER: PROJECT_NUMBER,
  GOOGLE_CHAT_BOT_USER_ID: 'users/1',
  GOOGLE_CHAT_SPACES: 'spaces/AAAA=support,spaces/BBBB=support',
  GOOGLE_CHAT_THREAD_SPACES: 'spaces/AAAA',
}

test('a board task starts one Chat thread for Board replies and signed add-on messages', async () => {
  const app = board(syncFromEnv(threadEnv))
  const at = posted.length
  const task = { id: 'check-export', channel: 'support', text: 'Check the export' }
  const created = await asAda(app, 'POST', '/tasks', task)
  assert.ok(created.ok)
  const { task: root } = (await created.json()) as { task: MessageView }
  assert.ok((await asAda(app, 'POST', '/tasks', task)).ok)
  const first = await eventually(async () => posted[at])
  assert.equal(first.url.pathname, '/v1/spaces/AAAA/messages')
  assert.ok(first.url.searchParams.get('requestId'))
  assert.match(first.body.text, /Check the export/)
  assert.equal(first.body.text.split('\n').at(-1), `https://board.test/c/support?thread=${root.id}`)
  assert.ok(first.body.thread?.threadKey)
  assert.equal(first.body.thread.name, undefined)
  assert.equal(first.url.searchParams.get('messageReplyOption'), 'REPLY_MESSAGE_OR_FAIL')

  assert.ok((await asAda(app, 'POST', '/messages', { re: root.id, text: 'I can check' })).ok)
  const reply = await eventually(async () => posted[at + 1])
  assert.equal(reply.body.thread?.name, 'spaces/AAAA/threads/t1')
  assert.match(reply.body.text, /I can check/)
  assert.equal(reply.url.searchParams.get('messageReplyOption'), 'REPLY_MESSAGE_OR_FAIL')
  assert.ok(reply.url.searchParams.get('requestId'))
  assert.notEqual(reply.url.searchParams.get('requestId'), first.url.searchParams.get('requestId'))

  const event = chatEvent()
  event.chat.messagePayload.message.name = 'spaces/AAAA/messages/m1.reply2'
  Object.assign(event.chat.messagePayload.message.thread, { threadKey: first.body.thread.threadKey })
  event.chat.messagePayload.message.text = 'Please try again'
  const auth = `Bearer ${await token()}`
  for (let n = 0; n < 2; n++) assert.equal((await hook(app, event, auth)).status, 200)
  const thread = await until(app, root.id, (found) => found.replies.some((reply) => reply.text === 'Please try again'))
  assert.deepEqual(thread.replies.map((reply) => reply.text), ['I can check', 'Please try again'])
  const roots = (await channel(app, 'support')).filter((message) => message.re === null)
  assert.deepEqual(roots.map((message) => message.id), [root.id])
  assert.ok(!JSON.stringify(await inbox(app, 'gchat')).includes(first.body.thread.threadKey))
  assert.equal(posted.length, at + 2)
})

test('a review card opens the MR and its Board channel thread and clears on a mismatched edit', async () => {
  const app = board({ ...syncFromEnv(threadEnv), gitlab: { token: 'test', webhookSecret: 'fixture', apiUrl: 'https://gitlab.test/team/api/v4' } })
  const at = posted.length
  const head = 'a'.repeat(40)
  const url = 'https://gitlab.test/team/acme/web/-/merge_requests/42'
  const text = `Review Retry <exports> & imports\n${url}\n${head}`
  const response = await asAda(app, 'POST', '/tasks', { channel: 'support', id: 'check-review', text, labels: { mr: 'acme/web!42', head } })
  assert.ok(response.ok)
  const { task } = (await response.json()) as { task: MessageView }
  const first = await eventually(async () => posted[at])
  const widgets = first.body.cardsV2?.[0].card.sections[0].widgets
  const heading = widgets?.find((w) => w.decoratedText)?.decoratedText
  assert.ok(heading)
  assert.match(heading.text, /Retry &lt;exports&gt; &amp; imports/)
  assert.match(heading.text, /<br>acme\/web · !42 · Requested by <b>ada<\/b><br>🔎 <b>Open for review<\/b>/i)
  assert.equal(heading.wrapText, true)
  const buttons = widgets?.find((w) => w.buttonList)?.buttonList?.buttons
  assert.deepEqual(buttons?.map((b) => b.onClick.openLink.url), [url, `https://board.test/c/support?thread=${task.id}`])
  assert.deepEqual(buttons?.map((b) => b.text), ['GitLab', 'Board'])
  assert.equal(buttons?.[0].icon.iconUrl, 'https://about.gitlab.com/images/press/gitlab-logo-500-rgb.png')
  assert.equal(buttons?.[1].icon.materialIcon?.name, 'assignment')
  assert.ok(!first.body.text)
  assert.match(first.body.fallbackText ?? '', /Retry/)
  assert.ok(!JSON.stringify(first.body).includes(head))
  assert.equal((await thread(app, task.id)).message.text, text)

  assert.ok((await asAda(app, 'POST', '/messages', { re: task.id, text: 'Checking' })).ok)
  const reply = await eventually(async () => posted[at + 1])
  assert.equal(reply.body.cardsV2, undefined)
  assert.match(reply.body.text, /Checking/)

  const labels = `/messages/${task.id}/labels`
  assert.ok((await asAda(app, 'POST', labels, { set: { head: 'b'.repeat(40) } })).ok)
  assert.deepEqual((await eventually(async () => posted[at + 2])).body.cardsV2, [])
  assert.ok((await asAda(app, 'POST', labels, { set: { head } })).ok)
  assert.deepEqual((await eventually(async () => posted[at + 3])).body.cardsV2, first.body.cardsV2)
  assert.ok((await asAda(app, 'POST', `/messages/${task.id}/edit`, { text: text.replace('gitlab.test', 'other.test') })).ok)
  const edit = await eventually(async () => posted[at + 4])
  assert.equal(edit.url.pathname, '/v1/spaces/AAAA/messages/m1.m1')
  assert.ok(edit.url.searchParams.get('updateMask')?.includes('accessoryWidgets'))
  assert.ok(edit.url.searchParams.get('updateMask')?.includes('cardsV2'))
  assert.deepEqual(edit.body.accessoryWidgets, [])
  assert.deepEqual(edit.body.cardsV2, [])
  assert.match(edit.body.text, /other\.test/)
})

async function reviewTask(options: { id?: string; manual?: boolean; assigned?: boolean } = {}) {
  const project = { id: 42, name: 'web', path_with_namespace: 'acme/web', web_url: 'https://gitlab.test/acme/web' }
  const apiUrl = 'https://gitlab.test/api/v4'
  const api = `${apiUrl}/projects/42/merge_requests/7`
  const mr = 'acme/web!7'
  const head = 'a'.repeat(40)
  const url = project.web_url + '/-/merge_requests/7'
  const user = { id: 8, name: 'Bo', username: 'bo' }
  const item = { iid: 7, state: 'opened', sha: head, reviewers: [] as typeof user[], title: 'Retry exports', web_url: url, references: { full: mr }, author: user }
  answers[apiUrl + '/user'] = { id: 99, username: 'board', name: 'Board' }
  answers[apiUrl + '/projects/42'] = project
  answers[api] = item
  answers[api + '/versions?per_page=1'] = [{ head_commit_sha: head, created_at: '2026-03-02T00:00:00Z' }]
  const vote: { user: typeof user; approved_at?: string } = { user, approved_at: '2026-03-02T12:00:00Z' }
  const app = board({ ...syncFromEnv(threadEnv), gitlab: { token: 'test', webhookSecret: 'fixture', apiUrl, botUserId: 99 } })
  const at = posted.length
  const response = await asAda(app, 'POST', '/tasks', {
    channel: 'support', id: options.id ?? `lfr:${mr}:${head}`, ...(options.assigned && { for: ADA + '+helper' }), text: `Review ${item.title}\n${url}\n${head}`, labels: { mr, head },
  })
  assert.ok(response.ok)
  const { task: { id } } = await response.json() as { task: MessageView }
  const path = '/tasks/' + id
  const card = async (pattern: RegExp) => {
    const post = await eventually(async () => {
      const current = posted.at(-1)
      if (posted.length > at && pattern.test(JSON.stringify(current?.body.cardsV2))) return current
    })
    assert.deepEqual(posted.slice(at).map((p) => p.url.pathname), [
      '/v1/spaces/AAAA/messages', ...posted.slice(at + 1).map(() => '/v1/spaces/AAAA/messages/m1.m1'),
    ])
    assert.ok(!JSON.stringify(post.body).includes(head))
  }
  await card(/Retry exports/)
  if (options.manual) assert.ok((await asAda(app, 'POST', path + '/block', { reason: 'Ask the owner' })).ok)
  let delivery = 0
  const change = async (action: string, approved: boolean, approved_by = approved ? [vote] : []) => {
    answers[api + '/approvals'] = { approved, approvals_left: approved ? 0 : 1, approved_by }
    const response = await app(new Request(URL_ + '/webhooks/gitlab', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-gitlab-event': 'Merge Request Hook', 'x-gitlab-token': 'fixture', 'idempotency-key': String(++delivery) },
      body: JSON.stringify({ object_kind: 'merge_request', project, user, changes: action === 'update' ? { reviewers: { current: item.reviewers } } : {},
        object_attributes: { iid: 7, action, state: item.state, title: item.title, url, last_commit: { id: item.sha }, source: project, target: project } }),
    }))
    assert.equal(response.status, 200)
  }
  const state = (state: string, review?: string) => until(app, id, ({ message: { labels } }) =>
    labels['board.task'] === state && (!review || labels.review === review))
  const claim = async () => {
    const response = await asAda(app, 'POST', path + '/claim', { lease: 60 })
    const { claim: { epoch, token } } = await response.json() as { claim: { epoch: number; token: string } }
    return async (action: 'complete' | 'release') => assert.ok((await asAda(app, 'POST', path + '/' + action, { epoch, token })).ok)
  }
  const refresh = async () => {
    const response = await asAda(app, 'POST', '/messages/' + id + '/labels', { set: { 'review.sync': '1' } })
    assert.ok(response.ok)
    await until(app, id, ({ message }) => !message.labels['review.sync'])
  }
  return { card, change, claim, item, state, user, vote, refresh }
}

test('the original review card follows a reviewer, release and result-less completion without an approval', async () => {
  const { card, claim, state } = await reviewTask()
  const first = await claim()
  await card(/👀 <b>in review.*ada/i)
  await first('release')
  await card(/open for review/i)
  const second = await claim()
  await second('complete')
  await card(/reviewed.*ada/i)
  const { message, replies } = await state('completed')
  assert.notEqual(message.labels.review, 'approved')
  assert.deepEqual(replies, [])
})

test('only full GitLab approval completes the matching request, and losing it updates the same card', async () => {
  const { card, change, state, user, vote, refresh } = await reviewTask()
  const earlier = { user: { ...user, id: 9 }, approved_at: '2026-03-01T12:00:00Z' }
  await change('open', true, [earlier])
  await state('ready', 'retained')
  await change('unapproval', true, [])
  await state('ready', 'pending')
  await card(/approval needed/i)
  await change('approval', false, [vote])
  await state('ready', 'partial')
  await card(/partial/i)
  await change('approved', true, [{ user }])
  await state('ready', 'unverified')
  await card(/check approval on GitLab/i)
  await change('approval', true, [vote, earlier])
  await state('ready', 'retained')
  await card(/open for review.*earlier vote/i)
  await change('unapproval', true)
  assert.equal((await state('completed', 'approved')).message.labels.reviewer, undefined)
  await card(/✅ <b>GitLab approved.*review complete/i)
  await change('unapproved', false)
  await state('completed', 'pending')
  await refresh()
  const { replies } = await state('completed', 'pending')
  await card(/📝 <b>reviewed.*GitLab approval needed/i)
  assert.deepEqual(replies, [])
})

test('only the exact CLI request key opts in, and approval respects manual holds and assignments', async () => {
  // Created by the CLI as Ada with --idempotency-key lfr:acme/web!7:<head>.
  const id = `key:${ADA}:52fae69ed3c23e89b5ea224c09d1923b`
  for (const options of [{ id }, { id: `key:${ADA}:${'a'.repeat(32)}` }, { manual: true }, { assigned: true }]) {
    const { change, state } = await reviewTask(options)
    await change('approved', true)
    await state(options.manual ? 'blocked' : options.id === id ? 'completed' : 'ready', 'approved')
  }
})

test('closing a merge request holds the review until reopen, and approval leaves an active claim alone', async () => {
  const { card, change, claim, item, state } = await reviewTask()
  item.state = 'closed'
  await change('close', false)
  await state('blocked', 'closed')
  await card(/closed/i)
  item.state = 'opened'
  await change('reopen', false)
  await state('ready', 'pending')
  const finish = await claim()
  await change('approved', true)
  await state('claimed', 'approved')
  await card(/👀 <b>in review.*GitLab approved/i)
  await finish('release')
  await state('completed', 'approved')
  await card(/✅ <b>GitLab approved.*review complete/i)
})

test('reviewer assignment, removal, a new head and merge change the queue without a second Chat post', async () => {
  const { card, change, item, state, user } = await reviewTask()
  item.reviewers = [user]
  await change('update', false)
  await state('blocked', 'pending')
  await card(/⏸️ <b>assigned to @bo.*on hold/i)
  item.reviewers = []
  await change('update', false)
  await state('ready', 'pending')
  await card(/open for review/i)
  item.sha = 'b'.repeat(40)
  await change('approved', true)
  await state('blocked', 'superseded')
  await card(/🔄 <b>new commit pushed.*on hold/i)
  item.sha = 'a'.repeat(40)
  item.state = 'merged'
  await change('merge', false)
  await state('blocked', 'merged')
  await card(/merged/i)
})

test('only local posts to the configured channel start threads', async () => {
  assert.throws(() => board(syncFromEnv({ ...threadEnv, GOOGLE_CHAT_THREAD_SPACES: 'spaces/CCCC' })), /GOOGLE_CHAT_THREAD_SPACES/)
  const app = board(syncFromEnv(threadEnv))
  const at = posted.length
  const event = chatEvent({ space: { name: 'spaces/BBBB', type: 'ROOM' } })
  event.chat.messagePayload.message.name = 'spaces/BBBB/messages/m2.m2'
  event.chat.messagePayload.message.thread.name = 'spaces/BBBB/threads/t2'
  assert.equal((await hook(app, event, `Bearer ${await token()}`)).status, 200)
  await eventually(async () => (await channel(app, 'support'))[0])
  assert.ok((await asAda(app, 'POST', '/messages', { channel: 'other', text: 'Another channel' })).ok)
  assert.ok((await asAda(app, 'POST', '/messages', { channel: 'support', text: 'Board only', noSync: true })).ok)
  assert.ok((await asAda(app, 'POST', '/messages', { channel: 'support', text: 'Export restored' })).ok)
  const first = await eventually(async () => posted[at])
  assert.match(first.body.text, /Export restored/)
  assert.equal(first.url.pathname, '/v1/spaces/AAAA/messages')
})

test('an early Chat reply waits for a lost start receipt and backfilled replies have separate request IDs', async () => {
  const app = board(syncFromEnv(threadEnv))
  const at = posted.length
  createResponses.push(new Response('unavailable', { status: 503 }))
  const response = await asAda(app, 'POST', '/messages', { channel: 'support', text: 'Check the backup' })
  const { message } = (await response.json()) as { message: MessageView }
  const first = await eventually(async () => posted[at])
  const event = chatEvent()
  event.chat.messagePayload.message.name = 'spaces/AAAA/messages/m1.early'
  assert.ok(first.body.thread?.threadKey)
  Object.assign(event.chat.messagePayload.message.thread, { threadKey: first.body.thread.threadKey })
  event.chat.messagePayload.message.text = 'Already on it'
  assert.equal((await hook(app, event, `Bearer ${await token()}`)).status, 200)
  const other = chatEvent()
  other.chat.messagePayload.message.name = 'spaces/AAAA/messages/t2.other'
  other.chat.messagePayload.message.thread.name = 'spaces/AAAA/threads/t2'
  assert.equal((await hook(app, other, `Bearer ${await token()}`)).status, 200)
  await eventually(async () => (await channel(app, 'support')).find((m) => m.text === other.chat.messagePayload.message.text))
  for (const text of ['The file is missing', 'Try yesterday']) {
    assert.ok((await asAda(app, 'POST', '/messages', { re: message.id, text })).ok)
  }

  await eventually(async () => posted[at + 3], 15000)
  const [retry, one, two] = posted.slice(at + 1)
  assert.ok(retry && one && two)
  assert.equal(retry.body.thread?.threadKey, first.body.thread.threadKey)
  assert.equal(retry.url.searchParams.get('requestId'), first.url.searchParams.get('requestId'))
  const ids = [retry, one, two].map((post) => post.url.searchParams.get('requestId'))
  assert.ok(ids.every(Boolean))
  assert.equal(new Set(ids).size, 3)
  for (const reply of [one, two]) assert.equal(reply.body.thread?.name, 'spaces/AAAA/threads/t1')
  await eventually(async () => (await thread(app, message.id)).replies.find((reply) => reply.text === 'Already on it'), 15000)
  assert.equal(posted.length, at + 4)
})

test('a space mapping alone cannot start a thread, even with a pending channel delivery', async () => {
  const app = board({ gchat: gchatSync })
  const at = posted.length
  const response = await asAda(app, 'POST', '/messages', { channel: 'support', text: 'Board only' })
  const { message } = (await response.json()) as { message: MessageView }
  const link = { kind: 'thread', message: message.id, target: 'gchat:spaces/AAAA', targetKind: 'channel', cause: 'request' }
  assert.equal((await asAda(app, 'POST', '/sync/receipts', link)).status, 200)
  await eventually(async () => {
    const metrics = await (await app(new Request('https://board.test/metrics'))).text()
    return metrics.includes('board_sync_dropped_total{entry="gchat",reason="excluded_target"} 1') ? true : undefined
  })
  assert.equal(posted.length, at)
})

test('a Google Chat message signed for the board by its own add-on lands in its space channel, without its credentials', async () => {
  const app = board({ gchat: gchatSync })
  const credentials = { authorizationEventObject: { userOAuthToken: 'ya29.sekrit-user', systemIdToken: 'eyJsekrit-system' } }
  assert.equal((await hook(app, chatEvent({ extra: credentials }), `Bearer ${await token()}`)).status, 200)
  const message = await eventually(async () => (await channel(app, 'support'))[0])
  assert.equal(message.text, 'the export page is blank')
  assert.doesNotMatch(JSON.stringify(await inbox(app, 'gchat')), /sekrit/)
})

test("tokens from another add-on, Chat's shared identity, or for the project number are refused and store nothing", async () => {
  const app = board({ gchat: gchatSync })
  const refused = [
    await hook(app, chatEvent()),
    await hook(app, chatEvent(), `Bearer ${await token({ email: 'service-1@gcp-sa-gsuiteaddons.iam.gserviceaccount.com' })}`),
    await hook(app, chatEvent(), `Bearer ${await token({ email: 'chat@system.gserviceaccount.com' })}`),
    await hook(app, chatEvent(), `Bearer ${await token({ email: 'chat@system.gserviceaccount.com' }, { kid: 'chat', issuer: 'chat@system.gserviceaccount.com', audience: PROJECT_NUMBER })}`),
  ]
  assert.deepEqual(refused.map((response) => response.status), [401, 401, 401, 401])
  assert.deepEqual(await inbox(app, 'gchat'), [])
})

test('a refused token never reaches the logs', async () => {
  const app = board({ gchat: gchatSync })
  const presented = ['opaque-credential-0f3a9c', `${(await token()).slice(0, -8)}AAAAAAAA`]
  for (const credential of presented) assert.equal((await hook(app, chatEvent(), `Bearer ${credential}`)).status, 401)
  assert.ok(logged.some((line) => line.includes('gchat dropped: refused token')))
  for (const credential of presented) assert.ok(!logged.some((line) => line.includes(credential)), `logs hold ${credential.slice(0, 12)}…`)
})

test('a space the board maps to no channel stays off it and out of the inbox', async () => {
  const app = board({ gchat: gchatSync })
  const elsewhere = chatEvent({ space: { name: 'spaces/BBBB', type: 'ROOM', displayName: 'Elsewhere' } })
  assert.equal((await hook(app, elsewhere, `Bearer ${await token()}`)).status, 200)
  assert.deepEqual(await inbox(app, 'gchat'), [])
  assert.deepEqual(await channel(app, 'gchat/bbbb'), [])
  assert.match(await (await app(new Request('https://board.test/metrics'))).text(), /^board_sync_dropped_total\{entry="gchat",reason="unmapped_space"\} 1$/m)
})

test('a board thread linked to a space the map no longer names sends nothing there', async () => {
  const app = board({ gchat: gchatSync })
  const own = ((await (await asAda(app, 'POST', '/messages', { channel: 'support', text: 'a plan' })).json()) as { message: { id: string } }).message
  const target = `gchat:spaces/BBBB:${Buffer.from('spaces/BBBB/threads/t9').toString('base64url')}`
  assert.equal((await recordLegacyLink(app, own.id, target)).status, 200)
  await asAda(app, 'POST', '/messages', { re: own.id, text: 'still there?' })
  await eventually(async () => (logged.includes('[board] gchat dropped: unmapped space') ? true : undefined))
})

test('a direct message to the app is answered and never stored, even from a space the board maps', async () => {
  const app = board({ gchat: { ...gchatSync!, channelsBySpace: { 'spaces/DDDD': 'support' } } })
  const dm = chatEvent({ space: { name: 'spaces/DDDD', type: 'DM', spaceType: 'DIRECT_MESSAGE' } })
  assert.equal((await hook(app, dm, `Bearer ${await token()}`)).status, 200)
  assert.deepEqual(await inbox(app, 'gchat'), [])
  assert.match(await (await app(new Request('https://board.test/metrics'))).text(), /^board_sync_dropped_total\{entry="gchat",reason="direct_message"\} 1$/m)
})

test('a Pub/Sub push is refused, whatever the environment says, since the board subscribes to no space', async () => {
  const app = board({ gchat: gchatSync })
  const push = { message: { data: Buffer.from(JSON.stringify({ message: { text: 'hi' } })).toString('base64'), attributes: {} }, subscription: 'projects/p/subscriptions/s' }
  assert.equal((await hook(app, push, `Bearer ${await token()}`)).status, 401)
  assert.deepEqual(await inbox(app, 'gchat'), [])
})

async function seedLinks(dir: string) {
  const db = createIdentityDb({ dir, domain: 'example.com' })
  try {
    await db.authkit(ADA, 'ada@example.com', 'ada')
    assert.equal(db.linkGoogle(ADA, '8', 'ada@example.com'), true)
    await db.authkit(BO, 'bo@example.com', 'board-bo')
    assert.equal(db.linkGoogle(BO, '7', 'bo@example.com'), true)
  } finally {
    db.close()
  }
}

test('verified Google Chat links leave imported text and outbound payloads identical to the disabled board', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'board-chat-parity-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await seedLinks(dir)
  const event = chatEvent()
  Object.assign(event.chat.messagePayload.message, {
    text: 'Hi <users/8>',
    annotations: [{ type: 'USER_MENTION', startIndex: 3, length: 9, userMention: { type: 'MENTION', user: { name: 'users/8', type: 'HUMAN', displayName: 'Ada' } } }],
  })
  const credential = `Bearer ${await token()}`

  async function evidence(enabled: boolean) {
    const app = enabled ? board({ gchat: gchatSync }, {}, dir) : board({ gchat: gchatSync })
    assert.equal((await hook(app, event, credential)).status, 200)
    const message = await eventually(async () => (await read<{ messages: MessageView[] }>(app, '/messages?channel=support')).messages[0])
    assert.equal(message.author?.canonicalId, enabled ? BO : undefined)
    const at = posted.length
    const reply = await asAda(app, 'POST', '/messages', { re: message.id, text: `Thanks @[gchat:user:users/7] and @[${ADA}]` })
    assert.equal(reply.status, 201)
    return { imported: message.text, outbound: await eventually(async () => posted[at]?.body) }
  }

  const disabled = await evidence(false)
  assert.equal(disabled.imported, 'Hi \\<users/8>')
  assert.deepEqual(disabled.outbound, { text: '*ada*: Thanks Ada and ada', thread: { name: 'spaces/AAAA/threads/t1' } })
  assert.deepEqual(await evidence(true), disabled)
})

test('an observation write failure suppresses only that link and retries on the next authentication', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'board-observation-'))
  const identityPath = join(dir, 'identity.db')
  await seedLinks(dir)
  const db = new DatabaseSync(identityPath)
  t.after(async () => {
    db.close()
    await rm(dir, { recursive: true, force: true })
  })
  db.exec(`
    CREATE TRIGGER reject_ada_update BEFORE UPDATE ON google_person
    WHEN NEW.id = 'authkit:user:user_ada'
    BEGIN SELECT RAISE(FAIL, 'test write failure'); END
  `)
  const app = board({ gchat: gchatSync }, {}, dir)
  const credential = `Bearer ${await token()}`
  const second = chatEvent()
  Object.assign(second.chat.messagePayload.message, {
    name: 'spaces/AAAA/messages/m2.m2',
    sender: { name: 'users/8', displayName: 'source-ada', type: 'HUMAN' },
  })
  assert.equal((await hook(app, chatEvent(), credential)).status, 200)
  assert.equal((await hook(app, second, credential)).status, 200)
  const actors = async () => {
    const { messages } = await read<{ messages: MessageView[] }>(app, '/messages?channel=support')
    return new Map(messages.map(({ by, author }) => [by.actor, author?.canonicalId]))
  }
  const during = await eventually(async () => {
    const found = await actors()
    return found.size === 2 ? found : undefined
  })
  assert.equal(during.get('gchat:user:users/8'), undefined)
  assert.equal(during.get('gchat:user:users/7'), BO)
  db.exec('DROP TRIGGER reject_ada_update')
  const recovered = await actors()
  assert.equal(recovered.get('gchat:user:users/8'), ADA)
  assert.equal(recovered.get('gchat:user:users/7'), BO)
})
