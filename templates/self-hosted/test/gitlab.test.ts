import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, mock, test, type TestContext } from 'node:test'
import { board as createBoard } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import { drops } from '../src/drops.ts'
import { gitlab } from '../src/gitlab.ts'
import { createIdentityDb, resetGitLabDirectory } from '../src/identity.ts'
import { notifyFromEnv } from '../src/notify.ts'
import { syncFromEnv, type SyncOptions } from '../src/sync.ts'
import { asAda, board, channel, eventually, inbox, read, recordLegacyLink, thread, until, URL_, type App } from './sync-board.ts'

const GITLAB_API = 'https://gitlab.test/api/v4'
const SECRET = 'gitlab-webhook-secret'
const MR_URL = 'https://gitlab.test/acme/platform/web/-/merge_requests'
const PROJECT_CHANNEL = 'gitlab/platform/web'

const projectOf = (id: number, path: string) => ({ id, name: path.split('/').pop(), path_with_namespace: path, web_url: `https://gitlab.test/${path}` })
const person = (username: string) => ({ id: username.length, name: username, username, avatar_url: null })

function mergeRequestItem(iid: number, extra: Record<string, unknown> = {}) {
  return {
    iid,
    title: 'Ship the export page',
    state: 'opened',
    draft: false,
    sha: 'a1b2c3d4e5f6a7b8',
    head_pipeline: { id: 300, status: 'running', sha: 'a1b2c3d4e5f6a7b8' },
    web_url: `${MR_URL}/${iid}`,
    references: { full: `acme/platform/web!${iid}` },
    author: { id: 6, username: 'bo', name: 'Bo' },
    ...extra,
  }
}

const issueItem = (extra: Record<string, unknown> = {}) => ({
  iid: 3,
  title: 'Export page is blank',
  state: 'opened',
  web_url: 'https://gitlab.test/acme/platform/web/-/issues/3',
  references: { full: 'acme/platform/web#3' },
  author: { id: 5, username: 'ada', name: 'Ada' },
  ...extra,
})

let api: Record<string, unknown> = {}
const NOTIFY_URL = 'https://notify.test/inbox'
const notified: string[] = []
const posted: string[] = []
const bodies: string[] = []
const logged: string[] = []
const info = console.info.bind(console)
mock.method(console, 'info', (...args: unknown[]) => {
  logged.push(args.join(' '))
  info(...args)
})
beforeEach(() => {
  api = {
    '/user': { id: 99, username: 'board', name: 'Board' },
    '/projects/42': projectOf(42, 'acme/platform/web'),
    '/projects/50': projectOf(50, 'acme/hiring/pipeline'),
    '/projects/77': projectOf(77, 'acme/forks/web'),
    '/projects/42/merge_requests/7': mergeRequestItem(7),
    '/projects/42/merge_requests/7/approvals': { approved: false },
    '/projects/42/merge_requests/8': mergeRequestItem(8),
    '/projects/42/issues/3': issueItem(),
  }
  posted.length = 0
  bodies.length = 0
})
const setItem = (path: string, extra: Record<string, unknown>) => void (api[path] = { ...(api[path] as object), ...extra })

mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url === NOTIFY_URL) {
    notified.push((JSON.parse(String(init?.body)) as { messageId: string }).messageId)
    return new Response(null, { status: 202 })
  }
  if (!url.startsWith(GITLAB_API)) return new Response('not found', { status: 404 })
  const path = new URL(url).pathname.slice(new URL(GITLAB_API).pathname.length)
  if ((init?.method ?? 'GET') !== 'GET') {
    posted.push(path)
    bodies.push(String(init?.body ?? ''))
    return Response.json({ id: 5000 + posted.length, body: '', author: { id: 99, username: 'board', name: 'Board' }, created_at: '2026-11-27T11:00:00Z', updated_at: '2026-11-27T11:00:00Z', system: false, type: null }, { status: 201 })
  }
  const found = typeof api[path] === 'function' ? await (api[path] as () => unknown)() : api[path]
  if (found instanceof Response) return found
  return found ? Response.json(found) : new Response('not found', { status: 404 })
})

const gitlabSync = (excludedPaths: string[] = []): SyncOptions['gitlab'] => ({ token: 'glpat-test', webhookSecret: SECRET, apiUrl: GITLAB_API, excludedPaths })

const gitlabHook = (app: App, event: string, body: unknown, token = SECRET) =>
  app(new Request(`${URL_}/webhooks/gitlab`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gitlab-event': event, 'x-gitlab-token': token, 'idempotency-key': randomUUID() },
    body: JSON.stringify(body),
  }))

function note(id: number, discussion: string, text: string, options: { path?: string; projectId?: number; iid?: number; email?: string } = {}) {
  const path = options.path ?? 'acme/platform/web'
  const projectId = options.projectId ?? 42
  return {
    object_kind: 'note',
    event_type: 'note',
    user: { id: 5, name: 'Ada', username: 'ada', avatar_url: null, email: options.email ?? '[REDACTED]' },
    project_id: projectId,
    project: projectOf(projectId, path),
    object_attributes: {
      id,
      note: text,
      noteable_type: 'MergeRequest',
      author_id: 5,
      created_at: '2026-11-27T10:00:00Z',
      updated_at: '2026-11-27T10:00:00Z',
      system: false,
      type: null,
      action: 'create',
      internal: false,
      discussion_id: discussion,
    },
    merge_request: { id: 900, iid: options.iid ?? 7, title: 'Ship the export page' },
  }
}

function issueNote(id: number, discussion: string, text: string) {
  const comment = note(id, discussion, text)
  return { ...comment, object_attributes: { ...comment.object_attributes, noteable_type: 'Issue' }, merge_request: undefined, issue: { id: 901, iid: 3, title: 'Export page is blank' } }
}

function emoji(noteId: number, name: string) {
  const comment = note(noteId, 'd1', '')
  return {
    object_kind: 'emoji',
    event_type: 'award',
    user: person('bo'),
    project_id: 42,
    project: comment.project,
    object_attributes: { name, awardable_type: 'Note', awardable_id: noteId, action: 'award' },
    note: { ...comment.object_attributes, noteable_type: 'MergeRequest' },
    merge_request: comment.merge_request,
  }
}

function mergeRequest(action: string, extra: { by?: string; iid?: number; oldrev?: string; changes?: object; path?: string; source?: string; state?: string } = {}) {
  const iid = extra.iid ?? 7
  const path = extra.path ?? 'acme/platform/web'
  return {
    object_kind: 'merge_request',
    user: person(extra.by ?? 'bo'),
    project: projectOf(42, path),
    object_attributes: {
      iid,
      title: 'Ship the export page',
      url: `${MR_URL}/${iid}`,
      action,
      state: extra.state ?? 'opened',
      last_commit: { id: 'a1b2c3d4e5f6a7b8' },
      source: { path_with_namespace: extra.source ?? path },
      target: { path_with_namespace: path },
      ...(extra.oldrev ? { oldrev: extra.oldrev } : {}),
    },
    changes: extra.changes ?? {},
  }
}

function issue(action: string, by = 'ada') {
  return {
    object_kind: 'issue',
    user: person(by),
    project: projectOf(42, 'acme/platform/web'),
    object_attributes: { iid: 3, title: 'Export page is blank', url: 'https://gitlab.test/acme/platform/web/-/issues/3', action },
    changes: {},
  }
}

function pipeline(id: number, status: string, options: { project?: { id: number; path: string }; target?: number; iid?: number; variables?: object[] } = {}) {
  const project = options.project ?? { id: 42, path: 'acme/platform/web' }
  const iid = options.iid ?? 7
  return {
    object_kind: 'pipeline',
    user: person('bo'),
    project: projectOf(project.id, project.path),
    object_attributes: { id, status, sha: 'a1b2c3d4e5f6a7b8', url: `https://gitlab.test/${project.path}/-/pipelines/${id}`, variables: options.variables ?? [] },
    merge_request: { iid, url: `${MR_URL}/${iid}`, state: 'opened', source_project_id: project.id, target_project_id: options.target ?? project.id },
  }
}

function triggeredPipeline(upstreamPath: string) {
  const fork = { id: 77, path: 'acme/forks/web' }
  setItem('/projects/42/merge_requests/7', {
    head_pipeline: { id: 400, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' },
  })
  return {
    ...pipeline(400, 'failed', { project: fork, target: 42 }),
    source_pipeline: { project: projectOf(41, upstreamPath), pipeline_id: 30, job_id: 3401 },
  }
}

const gitlabChannels = async (app: App) =>
  (await read<{ channels: { path: string }[] }>(app, '/channels?prefix=gitlab/')).channels

async function expectDrop(app: App, reason: string) {
  const metric = `board_sync_dropped_total{entry="gitlab",reason="${reason}"} 1\n`
  const counted = async () => (await (await app(new Request('https://board.test/metrics'))).text()).includes(metric)
  await eventually(async () => (await counted()) || (await gitlabChannels(app)).length > 0 || undefined)
  assert.ok(await counted(), `expected GitLab drop reason ${reason}`)
  assert.deepEqual(await gitlabChannels(app), [])
}

const mergeRequestRoot = (app: App, iid = 7) =>
  eventually(async () => {
    const messages = await channel(app, PROJECT_CHANNEL)
    return messages.find((message) => message.re === null && message.labels.mr === `acme/platform/web!${iid}`)
  })
const issueRoot = (app: App) =>
  eventually(async () => {
    const messages = await channel(app, PROJECT_CHANNEL)
    return messages.find((message) => message.labels.issue === 'acme/platform/web#3')
  })
const repliesOf = (found: { replies: { text: string }[] }) => found.replies.map((reply) => reply.text)

test('each sync entry is on only when its variables are given', async () => {
  const entries = async (env: Record<string, string>) => {
    const discovery = (await (await board(syncFromEnv(env))(new Request(URL_))).json()) as { sync: { key: string }[] }
    return discovery.sync.map((entry) => entry.key).sort()
  }
  const credentials = JSON.stringify({ client_email: 'board@chat.iam.gserviceaccount.com', private_key: 'unused' })

  assert.deepEqual(await entries({}), [])
  assert.deepEqual(await entries({ GITLAB_API_URL: GITLAB_API, GOOGLE_CHAT_PROJECT_NUMBER: '1' }), [])
  assert.deepEqual(await entries({ GITLAB_TOKEN: 't', GITLAB_WEBHOOK_SECRET: 's', GITLAB_API_URL: GITLAB_API }), ['gitlab'])
  assert.deepEqual(await entries({ GOOGLE_CHAT_CREDENTIALS: credentials, GOOGLE_CHAT_PROJECT_NUMBER: '1' }), ['gchat'])
  assert.throws(() => syncFromEnv({ GITLAB_TOKEN: 't' }), /GitLab sync needs GITLAB_WEBHOOK_SECRET, GITLAB_API_URL/)
})

test('a malformed Google Chat key fails the start, naming the variable and not repeating it', () => {
  for (const value of ['{"private_key": "-----BEGIN sekrit', '{"client_email": "sekrit@example.com"}']) {
    assert.throws(
      () => syncFromEnv({ GOOGLE_CHAT_CREDENTIALS: value, GOOGLE_CHAT_PROJECT_NUMBER: '1' }),
      (error: Error) => /GOOGLE_CHAT_CREDENTIALS/.test(error.message) && !error.message.includes('sekrit'),
    )
  }
})

test('a GitLab event named like an object property is answered like any other unknown event', async () => {
  const app = board({ gitlab: gitlabSync() })
  for (const event of ['constructor', 'toString', '__proto__']) assert.equal((await gitlabHook(app, event, mergeRequest('open'))).status, 200)
})

test('a GitLab comment with the webhook secret lands in its project channel, one thread per merge request', async () => {
  const app = board({ gitlab: gitlabSync() })
  assert.equal((await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))).status, 200)
  assert.equal((await gitlabHook(app, 'Note Hook', note(1002, 'd2', 'one more thing'))).status, 200)

  const root = await mergeRequestRoot(app)
  assert.equal(root.text, `MR !7: Ship the export page\n${MR_URL}/7`)
  const found = await until(app, root.id, ({ replies }) => replies.length === 2)
  assert.deepEqual(found.message.labels, { mr: 'acme/platform/web!7', author: 'bo', state: 'open', head: 'a1b2c3d4e5f6a7b8' })
  assert.deepEqual(repliesOf(found).sort(), ['looks good', 'one more thing'])
  assert.deepEqual((await read<{ channels: unknown[] }>(app, '/channels?prefix=triage')).channels, [])
})

test('GitLab places a merge request in its project path below the top-level group', async (t) => {
  for (const [path, expected] of [
    ['acme/Platform/Runtime.Tools/Web-App', 'gitlab/platform/runtime-tools/web-app'],
    ['acme/tools', 'gitlab/tools'],
  ] as const) {
    await t.test(path, async () => {
      api['/projects/42'] = projectOf(42, path)
      setItem('/projects/42/merge_requests/7', { references: { full: `${path}!7` } })
      const app = board({ gitlab: gitlabSync() })

      assert.equal((await gitlabHook(app, 'Merge Request Hook', mergeRequest('open', { path }))).status, 200)
      const created = await eventually(async () => (await gitlabChannels(app))[0])
      assert.equal(created.path, expected)
      assert.equal((await channel(app, expected))[0]?.labels.mr, `${path}!7`)
    })
  }
})

test('a GitLab webhook without the secret is refused and stores nothing', async () => {
  const app = board({ gitlab: gitlabSync() })
  assert.equal((await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'), 'wrong')).status, 401)
  assert.deepEqual(await inbox(app, 'gitlab'), [])
})

test('the inbox keeps no pipeline variables or other payload fields the sync does not use', async () => {
  const app = board({ gitlab: gitlabSync() })
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good', { email: 'ada-sekrit@example.com' }))
  await gitlabHook(app, 'Pipeline Hook', pipeline(300, 'failed', { variables: [{ key: 'DEPLOY_TOKEN', value: 'glpat-sekrit' }] }))
  const stored = await eventually(async () => {
    const events = await inbox(app, 'gitlab')
    return events.length === 2 ? events : undefined
  })
  assert.doesNotMatch(JSON.stringify(stored), /sekrit|DEPLOY_TOKEN/)
})

test('an excluded namespace is answered and never stored, wherever the payload names it', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  const hiring = { id: 50, path: 'acme/hiring/pipeline' }
  const sent = [
    await gitlabHook(app, 'Note Hook', note(2001, 'd9', 'candidate notes', { path: hiring.path, projectId: 50 })),
    await gitlabHook(app, 'Merge Request Hook', mergeRequest('open', { path: hiring.path })),
    await gitlabHook(app, 'Merge Request Hook', mergeRequest('open', { source: hiring.path })),
    await gitlabHook(app, 'Pipeline Hook', pipeline(301, 'failed', { project: hiring })),
    await gitlabHook(app, 'Pipeline Hook', pipeline(302, 'failed', { project: { id: 77, path: 'acme/forks/web' }, target: 50 })),
    await gitlabHook(app, 'Pipeline Hook', pipeline(303, 'failed', { project: { id: 77, path: 'acme/forks/web' }, target: 404 })),
  ]
  assert.deepEqual(sent.map((response) => response.status), [200, 200, 200, 200, 200, 200])
  assert.equal((await gitlabHook(app, 'Note Hook', note(2002, 'd9', 'candidate notes', { path: hiring.path, projectId: 50 }), 'wrong')).status, 401)
  assert.equal((await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))).status, 200)
  await mergeRequestRoot(app)
  assert.equal((await inbox(app, 'gitlab')).length, 1)

  const metrics = await (await app(new Request('https://board.test/metrics'))).text()
  assert.match(metrics, /^board_sync_dropped_total\{entry="gitlab",reason="excluded_path"\} 5$/m)
  assert.match(metrics, /^board_sync_dropped_total\{entry="gitlab",reason="unreadable_project"\} 1$/m)
  assert.match(metrics, /^board_sync_dropped_total\{entry="gitlab",reason="unsigned"\} 1$/m)
  assert.match(metrics, /^board_sync_excluded_paths\{entry="gitlab"\} 1$/m)
  assert.ok(logged.some((line) => line === '[board] gitlab dropped: excluded path acme/hiring'))
  assert.ok(!logged.some((line) => line.includes('candidate notes') || line.includes('pipeline')))
})

test('exclusions match namespaces whatever their case', async () => {
  const app = board({ gitlab: gitlabSync(['acme/Hiring']) })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('open', { path: 'acme/hiring/pipeline' }))
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('open', { path: 'acme/HIRING/pipeline' }))
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))
  await mergeRequestRoot(app)
  assert.equal((await inbox(app, 'gitlab')).length, 1)
})

test('only the original GitLab merge request gets replies, even with legacy manual links', async () => {
  const app = board({ gitlab: gitlabSync() })
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))
  const imported = await mergeRequestRoot(app)
  const own = ((await (await asAda(app, 'POST', '/messages', { channel: 'general', text: 'a plan' })).json()) as { message: { id: string } }).message
  assert.equal((await asAda(app, 'POST', `/messages/${own.id}/sync`, { target: 'gitlab:42:mr:8' })).status, 404)
  assert.equal((await recordLegacyLink(app, own.id, 'gitlab:42:mr:8')).status, 200)
  assert.equal((await recordLegacyLink(app, imported.id, 'gitlab:42:mr:9')).status, 200)

  await asAda(app, 'POST', '/messages', { re: own.id, text: 'posted by the bot?' })
  await asAda(app, 'POST', '/messages', { re: imported.id, text: 'thanks' })
  await eventually(async () => (posted.some((path) => path.startsWith('/projects/42/merge_requests/7/')) ? true : undefined))
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.deepEqual(posted.filter((path) => /\/merge_requests\/(8|9)\//.test(path)), [])
  assert.ok(logged.some((line) => line === '[board] gitlab dropped: unimported target'))
  assert.match(await (await app(new Request('https://board.test/metrics'))).text(), /^board_sync_dropped_total\{entry="gitlab",reason="unimported_target"\} [1-9]/m)
})

test('a project moved into an excluded group gets no more posts from the board', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))
  const root = await mergeRequestRoot(app)
  await asAda(app, 'POST', '/messages', { re: root.id, text: 'first' })
  await eventually(async () => (bodies.some((body) => body.includes('first')) ? true : undefined))

  api['/projects/42'] = { ...(api['/projects/42'] as object), path_with_namespace: 'acme/hiring/web' }
  await asAda(app, 'POST', '/messages', { re: root.id, text: 'second' })
  await eventually(async () => (logged.includes('[board] gitlab dropped: excluded target acme/hiring') ? true : undefined))
  assert.ok(!bodies.some((body) => body.includes('second')))
})

test('a reply sent to GitLab runs no quick action, whichever line it puts one on', async () => {
  const app = board({ gitlab: gitlabSync() })
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))
  const root = await mergeRequestRoot(app)
  await asAda(app, 'POST', '/messages', { re: root.id, text: '/close\nthanks\n  /label ~bug\n\n/approve' })
  const sent = await eventually(async () => bodies.find((body) => body.includes('thanks')))
  const markdown = (JSON.parse(sent) as { body: string }).body
  assert.doesNotMatch(markdown, /^\s*\//m)
  assert.equal(markdown, '**ada**:\n\\/close\nthanks\n  \\/label ~bug\n\n\\/approve')

  const reply = (await thread(app, root.id)).replies.find((message) => message.text.startsWith('/close'))!
  await asAda(app, 'POST', `/messages/${reply.id}/edit`, { text: 'thanks\n/merge' })
  const edited = await eventually(async () => bodies.find((body) => body.includes('merge')))
  assert.equal((JSON.parse(edited) as { body: string }).body, '**ada**:\nthanks\n\\/merge')
})

test('a new thread from GitLab is labelled for triage and announced', async () => {
  const app = board({ ...syncFromEnv({ BOARD_TRIAGE_CHANNEL: 'triage' }), gitlab: gitlabSync() })
  const own = ((await (await asAda(app, 'POST', '/messages', { channel: 'gitlab/notes', text: 'written on the board' })).json()) as { message: { id: string } }).message

  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))
  const root = await eventually(async () => {
    const messages = await channel(app, PROJECT_CHANNEL)
    return messages.find((message) => message.re === null && message.labels.status)
  })
  assert.equal(root.labels.status, 'triage')
  const announced = await eventually(async () => (await channel(app, 'triage'))[0])
  assert.partialDeepStrictEqual(announced, { text: `${PROJECT_CHANNEL} #${root.id}: MR !7: Ship the export page`, noSync: true })
  assert.equal((await channel(app, 'gitlab/notes')).find((message) => message.id === own.id)?.labels.status, undefined)
})

test("a merge request's life is one thread: its state, title, approvals and merge, as GitLab has them now", async () => {
  const app = board({ gitlab: gitlabSync() })
  const mr = '/projects/42/merge_requests/7'
  setItem(mr, { draft: true })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))
  const root = await mergeRequestRoot(app)
  assert.equal(root.text, `MR !7: Ship the export page\n${MR_URL}/7`)
  assert.deepEqual(root.labels, { mr: 'acme/platform/web!7', author: 'bo', state: 'draft', head: 'a1b2c3d4e5f6a7b8' })

  setItem(mr, { draft: false })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('update', { changes: { draft: { previous: true, current: false } } }))
  await until(app, root.id, ({ message }) => message.labels.state === 'open')
  setItem(mr, { title: 'Ship the export page today' })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('update', { changes: { title: { previous: 'Ship the export page', current: 'Ship the export page today' } } }))
  await until(app, root.id, ({ message }) => message.text.startsWith('MR !7: Ship the export page today'))
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('approval', { by: 'ada' }))
  setItem(`${mr}/approvals`, { approved: true })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('approved', { by: 'bo' }))
  await until(app, root.id, ({ message }) => message.labels.review === 'approved')
  setItem(mr, { state: 'merged' })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('merge', { by: 'julian' }))
  const merged = await until(app, root.id, ({ message, replies }) => message.labels.state === 'merged' && replies.length === 3)
  assert.deepEqual(repliesOf(merged), ['approved by ada', 'approved by bo', 'merged by julian'])
  assert.ok(merged.replies.every((reply) => reply.labels.status === undefined))
})

test("a merge request's root learns its author's GitLab username from the next event, and follows a rename", async () => {
  const app = board({ gitlab: gitlabSync() })
  const mr = '/projects/42/merge_requests/7'
  setItem(mr, { author: {} })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))
  const root = await mergeRequestRoot(app)
  assert.equal(root.labels.author, undefined)

  setItem(mr, { author: { id: 7, username: 'Marco', name: 'Marco' } })
  setItem(`${mr}/approvals`, { approved: true })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('approved', { by: 'ada' }))
  await until(app, root.id, ({ message }) => message.labels.author === 'marco' && message.labels.review === 'approved')

  setItem(mr, { author: { id: 7, username: 'marco.f', name: 'Marco' }, head_pipeline: { id: 300, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  await gitlabHook(app, 'Pipeline Hook', pipeline(300, 'failed'))
  await until(app, root.id, ({ message }) => message.labels.author === 'marco.f' && message.labels['ci.42-7.pipeline'] === 'failed')

  setItem(mr, { author: {} })
  setItem(`${mr}/approvals`, { approved: false })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('unapproved', { by: 'bo' }))
  await until(app, root.id, ({ message }) => message.labels.author === undefined && message.labels.review === undefined)
})

test("a notify tail on the author label wakes for approvals and failed pipelines on that person's merge requests only", async () => {
  notified.length = 0
  const notify = notifyFromEnv({
    BOARD_NOTIFY_TARGETS: 'inbox',
    BOARD_NOTIFY_INBOX_URL: NOTIFY_URL,
    BOARD_NOTIFY_INBOX_TAILS: [
      'gitlab/ --label author=marco --label review=approved --text "approved by "',
      'gitlab/ --label author=marco --by gitlab:user:gitlab-ci --text "pipeline failed on "',
    ].join('\n'),
  })
  const app = board({ gitlab: gitlabSync() }, undefined, undefined, undefined, notify)
  const mr = '/projects/42/merge_requests/7'
  const failing = (id: number) => ({ head_pipeline: { id, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  const marco = { author: { id: 7, username: 'marco', name: 'Marco' } }
  setItem(mr, { author: {} })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))
  const root = await mergeRequestRoot(app)
  const replies = (count: number) => until(app, root.id, ({ replies }) => replies.length === count)

  setItem(mr, { author: { id: 6, username: 'bo', name: 'Bo' }, ...failing(300) })
  setItem(`${mr}/approvals`, { approved: true })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('approved', { by: 'ada' }))
  await replies(1)
  await gitlabHook(app, 'Pipeline Hook', pipeline(300, 'failed'))
  await replies(2)

  setItem(mr, marco)
  setItem(`${mr}/approvals`, { approved: false })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('approval', { by: 'ada' }))
  await replies(3)
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'the pipeline failed on main, approved by ada'))
  await replies(4)

  setItem(`${mr}/approvals`, { approved: true })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('approved', { by: 'bo' }))
  await replies(5)
  setItem(mr, failing(301))
  await gitlabHook(app, 'Pipeline Hook', pipeline(301, 'failed'))
  const [approval, failure] = (await replies(6)).replies.slice(4).map((reply) => reply.id)

  setItem('/projects/42/merge_requests/8', { ...marco, ...failing(310) })
  await gitlabHook(app, 'Pipeline Hook', pipeline(310, 'failed', { iid: 8 }))
  const other = await mergeRequestRoot(app, 8)
  await until(app, other.id, ({ replies }) => replies.length === 1)
  setItem('/projects/42/merge_requests/8/approvals', { approved: true })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('approved', { iid: 8, by: 'ada' }))
  const secondThread = await until(app, other.id, ({ replies }) => replies.length === 2)
  const [firstFailure, lastApproval] = secondThread.replies.map((reply) => reply.id)

  const expected = [approval!, failure!, firstFailure!, lastApproval!].sort()
  await eventually(async () => (expected.every((id) => notified.includes(id)) ? true : undefined))
  assert.deepEqual([...notified].sort(), expected)
})

test('a close that arrives after the reopen still says so, and leaves the state GitLab has', async () => {
  const app = board({ gitlab: gitlabSync() })
  const mr = '/projects/42/merge_requests/8'
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('open', { iid: 8 }))
  const root = await mergeRequestRoot(app, 8)
  setItem(mr, { state: 'closed' })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('close', { iid: 8, by: 'ada' }))
  await until(app, root.id, ({ message }) => message.labels.state === 'closed')
  setItem(mr, { state: 'opened', draft: true })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('reopen', { iid: 8, by: 'ada' }))
  await until(app, root.id, ({ message }) => message.labels.state === 'draft')
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('close', { iid: 8, by: 'bo' }))
  const late = await until(app, root.id, ({ replies }) => replies.length === 3)
  assert.deepEqual(repliesOf(late), ['closed by ada', 'reopened by ada', 'closed by bo'])
  assert.equal(late.message.labels.state, 'draft')
})

test('a failure of the head pipeline labels and replies; a superseded run, or one GitLab has since passed, stays off', async () => {
  const app = board({ gitlab: gitlabSync() })
  const mr = '/projects/42/merge_requests/7'
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))
  const root = await mergeRequestRoot(app)
  setItem(mr, { head_pipeline: { id: 300, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  await gitlabHook(app, 'Pipeline Hook', pipeline(299, 'canceled'))
  await gitlabHook(app, 'Pipeline Hook', pipeline(300, 'canceled'))
  await gitlabHook(app, 'Pipeline Hook', pipeline(300, 'failed'))
  const failed = await until(app, root.id, ({ message }) => message.labels['ci.42-7.pipeline'] === 'failed')
  assert.deepEqual(repliesOf(failed), [`pipeline failed on acme/platform/web!7 at a1b2c3d4: https://gitlab.test/acme/platform/web/-/pipelines/300`])

  setItem(mr, { head_pipeline: { id: 300, status: 'success', sha: 'a1b2c3d4e5f6a7b8' } })
  await gitlabHook(app, 'Pipeline Hook', pipeline(300, 'success'))
  await until(app, root.id, ({ message }) => message.labels['ci.42-7.pipeline'] === undefined)
  await gitlabHook(app, 'Pipeline Hook', pipeline(300, 'failed'))
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('approval', { by: 'ada' }))
  const after = await until(app, root.id, ({ replies }) => replies.length === 2)
  assert.deepEqual(repliesOf(after).slice(1), ['approved by ada'])
  assert.equal(after.message.labels['ci.42-7.pipeline'], undefined)
})

test('losing approvals unsets review, whichever event GitLab sends for it, and a late approval does not bring it back', async () => {
  const app = board({ gitlab: gitlabSync() })
  const approvals = '/projects/42/merge_requests/7/approvals'
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))
  const root = await mergeRequestRoot(app)
  for (const event of ['unapproval', 'unapproved']) {
    setItem(approvals, { approved: true })
    await gitlabHook(app, 'Merge Request Hook', mergeRequest('approved', { by: 'ada' }))
    await until(app, root.id, ({ message }) => message.labels.review === 'approved')
    setItem(approvals, { approved: false })
    await gitlabHook(app, 'Merge Request Hook', mergeRequest(event, { by: 'ada' }))
    await until(app, root.id, ({ message }) => message.labels.review === undefined)
  }
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('approved', { by: 'bo' }))
  const late = await until(app, root.id, ({ replies }) => replies.at(-1)?.text === 'approved by bo')
  assert.equal(late.message.labels.review, undefined)
})

test("a closed merge request's draft flag changing opens no thread", async () => {
  const app = board({ gitlab: gitlabSync() })
  setItem('/projects/42/merge_requests/8', { state: 'closed' })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('update', { iid: 8, state: 'closed', changes: { draft: { previous: true, current: false } } }))
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))
  await mergeRequestRoot(app)
  await eventually(async () => ((await inbox(app, 'gitlab')).length === 2 ? true : undefined))
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal((await channel(app, PROJECT_CHANNEL)).filter((message) => message.re === null).length, 1)
})

test("a fork's pipeline lands on the target project's merge request when both projects are allowed", async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  setItem('/projects/42/merge_requests/7', { head_pipeline: { id: 400, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  await gitlabHook(app, 'Pipeline Hook', pipeline(400, 'failed', { project: { id: 77, path: 'acme/forks/web' }, target: 42 }))
  const root = await mergeRequestRoot(app)
  const failed = await until(app, root.id, ({ message }) => message.labels['ci.42-7.pipeline'] === 'failed')
  assert.match(repliesOf(failed)[0]!, /^pipeline failed on acme\/platform\/web!7 at a1b2c3d4: https:\/\/gitlab\.test\/acme\/forks\/web\/-\/pipelines\/400$/)
})

test('a new commit on a merge request moves its head and clears its review and pipeline labels', async () => {
  const app = board({ gitlab: gitlabSync() })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))
  const root = await mergeRequestRoot(app)
  setItem('/projects/42/merge_requests/7', { head_pipeline: { id: 300, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  await gitlabHook(app, 'Pipeline Hook', pipeline(300, 'failed'))
  await until(app, root.id, ({ message }) => message.labels['ci.42-7.pipeline'] === 'failed')
  setItem('/projects/42/merge_requests/7/approvals', { approved: true })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('approved', { by: 'ada' }))
  await until(app, root.id, ({ message }) => message.labels.review === 'approved')
  api['/projects/42/merge_requests/7/approvals'] = new Response(null, { status: 403 })
  setItem('/projects/42/merge_requests/7', { sha: 'b2c3d4e5f6a7b8c9', head_pipeline: { id: 301, status: 'running', sha: 'b2c3d4e5f6a7b8c9' } })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('update', { oldrev: 'a1b2c3d4e5f6a7b8' }))
  const pushed = await until(app, root.id, ({ message }) => message.labels.head === 'b2c3d4e5f6a7b8c9')
  assert.equal(pushed.message.labels['ci.42-7.pipeline'], undefined)
  assert.equal(pushed.message.labels.review, undefined)
  assert.equal(pushed.replies.length, 2)
})

test("a push GitLab sends after the new head's pipeline has failed keeps that failure", async () => {
  const app = board({ gitlab: gitlabSync() })
  setItem('/projects/42/merge_requests/7', { sha: 'b2c3d4e5f6a7b8c9', head_pipeline: { id: 301, status: 'failed', sha: 'b2c3d4e5f6a7b8c9' } })
  await gitlabHook(app, 'Pipeline Hook', pipeline(301, 'failed'))
  const root = await mergeRequestRoot(app)
  await until(app, root.id, ({ message }) => message.labels['ci.42-7.pipeline'] === 'failed')
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('update', { oldrev: 'a1b2c3d4e5f6a7b8' }))
  await eventually(async () => ((await inbox(app, 'gitlab')).length === 2 ? true : undefined))
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal((await thread(app, root.id)).message.labels['ci.42-7.pipeline'], 'failed')
})

test("an issue's opening, closing and reopening land in its thread", async () => {
  const app = board({ gitlab: gitlabSync() })
  const item = '/projects/42/issues/3'
  await gitlabHook(app, 'Issue Hook', issue('open'))
  const root = await issueRoot(app)
  assert.equal(root.text, 'Issue #3: Export page is blank\nhttps://gitlab.test/acme/platform/web/-/issues/3')
  assert.equal(root.labels.state, 'open')
  setItem(item, { state: 'closed' })
  await gitlabHook(app, 'Issue Hook', issue('close', 'bo'))
  await until(app, root.id, ({ message }) => message.labels.state === 'closed')
  setItem(item, { state: 'opened' })
  await gitlabHook(app, 'Issue Hook', issue('reopen', 'bo'))
  const reopened = await until(app, root.id, ({ message, replies }) => message.labels.state === 'open' && replies.length === 2)
  assert.deepEqual(repliesOf(reopened), ['closed by bo', 'reopened by bo'])
})

test('an issue or merge request from before the sync gets its root from GitLab when its first event comes', async () => {
  const app = board({ gitlab: gitlabSync() })
  setItem('/projects/42/issues/3', { state: 'closed' })
  await gitlabHook(app, 'Issue Hook', issue('close', 'bo'))
  const closed = await issueRoot(app)
  assert.equal(closed.text, 'Issue #3: Export page is blank\nhttps://gitlab.test/acme/platform/web/-/issues/3')
  assert.equal(closed.labels.state, 'closed')
  assert.equal(closed.labels.author, 'ada')
  assert.deepEqual(repliesOf(await until(app, closed.id, ({ replies }) => replies.length === 1)), ['closed by bo'])

  setItem('/projects/42/merge_requests/7', { head_pipeline: { id: 300, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  await gitlabHook(app, 'Pipeline Hook', pipeline(300, 'failed'))
  const root = await mergeRequestRoot(app)
  assert.equal(root.text, `MR !7: Ship the export page\n${MR_URL}/7`)
  const failed = await until(app, root.id, ({ replies }) => replies.length === 1)
  assert.equal(failed.message.labels['ci.42-7.pipeline'], 'failed')
  assert.equal((await thread(app, root.id)).message.labels.state, 'open')

  setItem('/projects/42/merge_requests/8', { head_pipeline: { id: 310, status: 'success', sha: 'a1b2c3d4e5f6a7b8' } })
  await gitlabHook(app, 'Pipeline Hook', pipeline(310, 'success', { iid: 8 }))
  assert.equal((await mergeRequestRoot(app, 8)).labels.state, 'open')
})

test('a confidential issue stays off the board, even from an event sent before it became confidential', async () => {
  const app = board({ gitlab: gitlabSync() })
  setItem('/projects/42/issues/3', { confidential: true, title: 'Layoffs in the platform team' })
  await gitlabHook(app, 'Issue Hook', issue('close', 'bo'))
  await gitlabHook(app, 'Note Hook', issueNote(1003, 'd3', 'see the plan'))
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))
  await mergeRequestRoot(app)
  await eventually(async () => (logged.filter((line) => line === '[board] gitlab dropped: confidential').length === 2 ? true : undefined))
  assert.ok(!JSON.stringify(await channel(app, PROJECT_CHANNEL)).includes('Layoffs'))
})

test('a comment that first brings an approved merge request with a failing head onto the board says both', async () => {
  const app = board({ gitlab: gitlabSync() })
  setItem('/projects/42/merge_requests/7', { head_pipeline: { id: 300, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  setItem('/projects/42/merge_requests/7/approvals', { approved: true })
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))
  const root = await mergeRequestRoot(app)
  assert.equal(root.labels.review, 'approved')
  assert.equal(root.labels['ci.42-7.pipeline'], 'failed')
})

test('an issue comment is checked against GitLab before it is stored, and a project moved since the webhook left is too', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  const onIssue = issueNote(1003, 'd3', 'see the plan')
  setItem('/projects/42/issues/3', { confidential: true })
  await gitlabHook(app, 'Note Hook', onIssue)
  setItem('/projects/42/issues/3', { confidential: false })
  api['/projects/42'] = { ...(api['/projects/42'] as object), path_with_namespace: 'acme/hiring/web' }
  await gitlabHook(app, 'Note Hook', onIssue)
  assert.deepEqual(await inbox(app, 'gitlab'), [])
  const metrics = await (await app(new Request('https://board.test/metrics'))).text()
  assert.match(metrics, /^board_sync_dropped_total\{entry="gitlab",reason="confidential"\} 1$/m)
  assert.match(metrics, /^board_sync_dropped_total\{entry="gitlab",reason="excluded_path"\} 1$/m)
})

test('a webhook whose issue turns confidential, or whose project moves into an excluded group, while it waits in the inbox stays off the board', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  const reads = { project: 0, issue: 0 }
  const loggedSince = (start: number, line: string) => async () => (logged.slice(start).includes(line) ? true : undefined)
  const start = logged.length
  api['/projects/42'] = () => projectOf(42, reads.project++ === 0 ? 'acme/platform/web' : 'acme/hiring/web')
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))
  await eventually(loggedSince(start, '[board] gitlab dropped: excluded path acme/hiring'))

  const before = logged.length
  api['/projects/42'] = projectOf(42, 'acme/platform/web')
  api['/projects/42/issues/3'] = () => issueItem({ confidential: reads.issue++ > 0 })
  await gitlabHook(app, 'Note Hook', issueNote(1003, 'd3', 'see the plan'))
  await eventually(loggedSince(before, '[board] gitlab dropped: confidential'))
  assert.deepEqual(await channel(app, PROJECT_CHANNEL), [])
})

test('a comment whose issue turns confidential just before its root is made stays off the board, comment and all', async () => {
  const app = board({ gitlab: gitlabSync() })
  const start = logged.length
  const reads = { issue: 0 }
  api['/projects/42/issues/3'] = () => issueItem(++reads.issue <= 2 ? {} : { confidential: true, title: 'Layoffs in the platform team' })
  await gitlabHook(app, 'Note Hook', issueNote(1003, 'd3', 'see the plan'))
  await eventually(async () => (logged.slice(start).includes('[board] gitlab dropped: confidential') ? true : undefined), 15000)
  assert.deepEqual(await channel(app, PROJECT_CHANNEL), [])
})

test('a queued emoji, or a fork pipeline whose fork moved, stays off the board once its project is excluded', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))
  const root = await mergeRequestRoot(app)
  const comment = (await until(app, root.id, ({ replies }) => replies.length === 1)).replies[0]!
  const start = logged.length
  const reads = { project: 0 }
  api['/projects/42'] = () => projectOf(42, reads.project++ === 0 ? 'acme/platform/web' : 'acme/hiring/web')
  await gitlabHook(app, 'Emoji Hook', emoji(1001, 'thumbsup'))
  await eventually(async () => (logged.slice(start).includes('[board] gitlab dropped: excluded path acme/hiring') ? true : undefined))
  assert.deepEqual((await read<{ message: { reactions?: object } }>(app, `/messages/${comment.id}`)).message.reactions ?? {}, {})

  api['/projects/42'] = projectOf(42, 'acme/platform/web')
  const forkReads = { project: 0 }
  api['/projects/77'] = () => projectOf(77, forkReads.project++ === 0 ? 'acme/forks/web' : 'acme/hiring/web')
  setItem('/projects/42/merge_requests/7', { head_pipeline: { id: 400, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  const before = logged.length
  await gitlabHook(app, 'Pipeline Hook', pipeline(400, 'failed', { project: { id: 77, path: 'acme/forks/web' }, target: 42 }))
  await eventually(async () => (logged.slice(before).includes('[board] gitlab dropped: excluded path acme/hiring') ? true : undefined))
  assert.equal((await thread(app, root.id)).message.labels['ci.42-7.pipeline'], undefined)
})

test('a queued merge request stays off the board if its source project moves into an excluded group', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  const fork = 'acme/forks/web'
  let sourceReads = 0
  api['/projects/77'] = () => projectOf(77, sourceReads++ === 0 ? fork : 'acme/hiring/web')
  const hook = mergeRequest('open', { source: fork })
  const attributes = { ...hook.object_attributes, source_project_id: 77, target_project_id: 42 }
  const start = logged.length

  const response = await gitlabHook(app, 'Merge Request Hook', { ...hook, object_attributes: attributes })
  assert.equal(response.status, 200)
  assert.equal((await inbox(app, 'gitlab')).length, 1)

  await eventually(async () => {
    if (logged.slice(start).includes('[board] gitlab dropped: excluded path acme/hiring')) return true
    return (await channel(app, PROJECT_CHANNEL)).length > 0 ? true : undefined
  })
  assert.deepEqual(await channel(app, PROJECT_CHANNEL), [])
})

test('a pipeline naming an excluded upstream project is dropped before it enters the inbox', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  api['/projects/41'] = projectOf(41, 'acme/upstream/web')
  const hook = triggeredPipeline('acme/hiring/web')

  assert.equal((await gitlabHook(app, 'Pipeline Hook', hook)).status, 200)
  assert.deepEqual(await inbox(app, 'gitlab'), [])
  await expectDrop(app, 'excluded_path')
})

test('a queued pipeline is dropped if its upstream project moves into an excluded group', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  const upstream = 'acme/upstream/web'
  let reads = 0
  api['/projects/41'] = () => projectOf(41, reads++ === 0 ? upstream : 'acme/hiring/web')

  assert.equal((await gitlabHook(app, 'Pipeline Hook', triggeredPipeline(upstream))).status, 200)
  assert.equal((await inbox(app, 'gitlab')).length, 1)
  await expectDrop(app, 'excluded_path')
})

for (const project of [
  { role: 'target', id: 42, path: 'acme/platform/web' },
  { role: 'source', id: 77, path: 'acme/forks/web' },
]) {
  test(`a temporary 503 on the ${project.role} project leaves a fork pipeline pending for retry`, async () => {
    const app = board({ gitlab: gitlabSync(['acme/hiring']) })
    const retry = Promise.withResolvers<ReturnType<typeof projectOf>>()
    let reads = 0
    api[`/projects/${project.id}`] = () => {
      reads++
      if (reads === 1) return projectOf(project.id, project.path)
      if (reads === 2) return new Response('unavailable', { status: 503 })
      return retry.promise
    }
    setItem('/projects/42/merge_requests/7', { head_pipeline: { id: 400, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
    const hook = pipeline(400, 'failed', { project: { id: 77, path: 'acme/forks/web' }, target: 42 })
    const metrics = async () => (await app(new Request('https://board.test/metrics'))).text()
    const unreadable = 'board_sync_dropped_total{entry="gitlab",reason="unreadable_project"}'

    try {
      assert.equal((await gitlabHook(app, 'Pipeline Hook', hook)).status, 200)
      await eventually(async () => reads > 2 || (await metrics()).includes(unreadable) || undefined, 15000)
      assert.ok(!(await metrics()).includes(unreadable), 'the inbox counted the 503 as a drop')
      assert.equal((await inbox(app, 'gitlab')).length, 1)
      assert.deepEqual(await channel(app, PROJECT_CHANNEL), [])
    } finally {
      retry.resolve(projectOf(project.id, project.path))
    }

    const root = await mergeRequestRoot(app)
    const failed = await until(app, root.id, ({ replies }) => replies.length === 1)
    assert.equal(failed.message.labels['ci.42-7.pipeline'], 'failed')
  })
}

test('a project that returns 404 after intake is counted as unreadable', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  let reads = 0
  api['/projects/42'] = () => reads++ === 0 ? projectOf(42, 'acme/platform/web') : undefined
  const metric = 'board_sync_dropped_total{entry="gitlab",reason="unreadable_project"} 1'

  assert.equal((await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))).status, 200)
  assert.equal((await inbox(app, 'gitlab')).length, 1)
  await eventually(async () => {
    const metrics = await (await app(new Request('https://board.test/metrics'))).text()
    return metrics.includes(metric) || undefined
  })
  assert.deepEqual(await channel(app, PROJECT_CHANNEL), [])
})

test('an unreadable queued target is counted and clears its inbox lane with exclusions unset', async () => {
  const app = board({ gitlab: gitlabSync() })
  delete api['/projects/42']

  assert.equal((await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))).status, 200)
  assert.equal((await inbox(app, 'gitlab')).length, 1)
  await expectDrop(app, 'unreadable_project')

  api['/projects/42'] = projectOf(42, 'acme/platform/web')
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'still here'))
  const root = await mergeRequestRoot(app)
  assert.deepEqual(repliesOf(await until(app, root.id, ({ replies }) => replies.length === 1)), ['still here'])
})

for (const status of [403, 404]) {
  test(`an issue returning ${status} after intake is counted as unreadable`, async () => {
    const app = board({ gitlab: gitlabSync(['acme/hiring']) })
    let reads = 0
    api['/projects/42/issues/3'] = () => reads++ === 0 ? issueItem() : new Response(null, { status })

    assert.equal((await gitlabHook(app, 'Issue Hook', issue('open'))).status, 200)
    assert.equal((await inbox(app, 'gitlab')).length, 1)
    await expectDrop(app, 'unreadable_item')
  })
}

test('a first comment on a missing merge request is counted as unreadable', async () => {
  const app = board({ gitlab: gitlabSync() })
  delete api['/projects/42/merge_requests/7']

  assert.equal((await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))).status, 200)
  await expectDrop(app, 'unreadable_item')
})

test('an approval event without access to the current approval is counted as unreadable', async () => {
  const app = board({ gitlab: gitlabSync() })
  api['/projects/42/merge_requests/7/approvals'] = new Response(null, { status: 403 })

  assert.equal((await gitlabHook(app, 'Merge Request Hook', mergeRequest('approved'))).status, 200)
  await expectDrop(app, 'unreadable_item')
})

test('an unreadable source fork does not block its target merge request with exclusions unset', async () => {
  const app = board({ gitlab: gitlabSync() })
  delete api['/projects/77']
  const hook = mergeRequest('open', { source: 'acme/forks/web' })
  const object_attributes = { ...hook.object_attributes, source_project_id: 77, target_project_id: 42 }

  const response = await gitlabHook(app, 'Merge Request Hook', { ...hook, object_attributes })
  assert.equal(response.status, 200)
  assert.equal((await mergeRequestRoot(app)).channel, PROJECT_CHANNEL)
})

test('a failed pipeline from a missing fork reaches the target merge request with exclusions unset', async () => {
  const app = board({ gitlab: gitlabSync() })
  delete api['/projects/77']
  setItem('/projects/42/merge_requests/7', { head_pipeline: { id: 400, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  const hook = pipeline(400, 'failed', { project: { id: 77, path: 'acme/forks/web' }, target: 42 })

  assert.equal((await gitlabHook(app, 'Pipeline Hook', hook)).status, 200)
  const root = await mergeRequestRoot(app)
  const failed = await until(app, root.id, ({ replies }) => replies.length === 1)
  assert.deepEqual(repliesOf(failed), ['pipeline failed on acme/platform/web!7 at a1b2c3d4: https://gitlab.test/acme/forks/web/-/pipelines/400'])
})

function legacyInbox(t: TestContext) {
  const backend = local({ memory: true })
  t.after(() => backend.close())
  const dropped = drops()
  const provider = gitlab(gitlabSync(['acme/hiring'])!, dropped, async (id) => (await team.thread(id)).message)
  const receive = provider.receive.bind(provider)
  provider.receive = (key, request, emit) =>
    receive(key, request, (event) => {
      const raw = event.raw as { pipeline?: object } | null
      const pipeline = raw?.pipeline ? { ...raw.pipeline, project: 42 } : undefined
      return emit({ ...event, raw: pipeline ? { pipeline } : null })
    })
  const team = createBoard({ backend, url: URL_, basePath: new URL(URL_).pathname, sync: { gitlab: provider } })
  const messages = async () => (await team.channel(PROJECT_CHANNEL).messages()).messages
  return { team, messages, metrics: dropped.metrics }
}

test('a legacy target-project pipeline and comment are dropped when exclusions are configured', async (t) => {
  const { team, messages, metrics } = legacyInbox(t)
  setItem('/projects/42/merge_requests/7', {
    source_project_id: 77,
    target_project_id: 42,
    head_pipeline: { id: 400, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' },
  })
  const hook = pipeline(400, 'failed')
  hook.merge_request.source_project_id = 77
  const metric = 'board_sync_dropped_total{entry="gitlab",reason="legacy_unverified"}'
  const dropped = (count: number) => metrics().includes(`${metric} ${count}\n`)
  const processed = (count: number) =>
    eventually(async () => dropped(count) || (await messages()).length > 0 || undefined)

  assert.equal((await gitlabHook(team.fetch, 'Pipeline Hook', hook)).status, 200)
  await processed(1)
  assert.deepEqual(await messages(), [])
  assert.ok(dropped(1))

  assert.equal((await gitlabHook(team.fetch, 'Note Hook', note(1001, 'd1', 'looks good'))).status, 200)
  await processed(2)
  assert.deepEqual(await messages(), [])
  assert.ok(dropped(2))
})

test('a merge request whose target moved into an excluded group is dropped at once, however recently its old path was seen', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  const fork = { id: 77, path: 'acme/forks/web' }
  await gitlabHook(app, 'Pipeline Hook', pipeline(400, 'failed', { project: fork, target: 42 }))
  await eventually(async () => ((await inbox(app, 'gitlab')).length === 1 ? true : undefined))
  api['/projects/42'] = { ...(api['/projects/42'] as object), path_with_namespace: 'acme/hiring/web' }
  await gitlabHook(app, 'Pipeline Hook', pipeline(401, 'failed', { project: fork, target: 42 }))
  assert.equal((await inbox(app, 'gitlab')).length, 1)
  assert.ok(logged.includes('[board] gitlab dropped: excluded path acme/hiring'))
})


test('a GitLab note names the board author and links only an active GitLab account', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-provider-parity-'))
  const directoryFile = join(dir, 'directory.json')
  await writeFile(directoryFile, JSON.stringify({
    version: 2, source: GITLAB_API, generatedAt: new Date().toISOString(),
    users: [{ id: 5, username: 'ada-gitlab', email: 'ada@example.com', googleSubject: '8' }],
  }))
  const identities = createIdentityDb({ dir, directoryFile, gitlabApiUrl: GITLAB_API, domain: 'example.com' })
  await identities.authkit('authkit:user:user_ada', 'ada@example.com', 'ada')
  assert.equal(identities.linkGoogle('authkit:user:user_ada', '8', 'ada@example.com'), true)
  identities.close()
  async function evidence(enabled: boolean, displayName?: string) {
    const sync = { gitlab: gitlabSync() }
    const app = enabled ? board(sync, { directoryFile }, dir, displayName) : board(sync, undefined, undefined, displayName)
    const incoming = 'Please ask @ada about this'
    assert.equal((await gitlabHook(app, 'Note Hook', note(1001, 'd1', incoming))).status, 200)
    const root = await mergeRequestRoot(app)
    await until(app, root.id, (view) => view.replies.some((reply) => reply.text.includes('Please ask')))
    const { events } = await read<{ events: { type: string; message?: { text: string }; mentionsViewer?: boolean }[] }>(app, '/events?after=0')
    const imported = events.find((event) => event.type === 'message.posted' && event.message?.text === incoming)
    assert.ok(imported)
    assert.equal(imported.mentionsViewer, enabled ? false : undefined)
    const at = bodies.length
    assert.equal((await asAda(app, 'POST', '/messages', { re: root.id, text: 'Confirmed: @[gitlab:user:5] and @nobody' })).status, 201)
    const sent = await eventually(async () => bodies.slice(at).find((body) => body.includes('Confirmed')))
    return { imported: imported.message?.text, outbound: (JSON.parse(sent) as { body: string }).body }
  }
  try {
    const imported = 'Please ask @ada about this'
    const text = 'Confirmed: Ada and @nobody'
    const name = 'Ada *Example* @someone'
    const escaped = 'Ada \\*Example\\* \\@someone'
    assert.deepEqual(await evidence(true, name), {
      imported,
      outbound: `**${escaped}** ([@ada-gitlab](https://gitlab.test/ada-gitlab), via board):\n${text}`,
    })
    assert.deepEqual(await evidence(false, name), { imported, outbound: `**${escaped}**:\n${text}` })
    assert.deepEqual(await evidence(false), { imported, outbound: `**ada**:\n${text}` })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('a reassigned GitLab username stops notifying the former owner before they post again', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'board-gitlab-rename-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const directoryFile = join(dir, 'directory.json')
  const former = { id: 5, username: 'former-ada', email: 'ada@example.com', googleSubject: '8' }
  const publish = async (changed: boolean) => {
    const users = changed
      ? [{ ...former, username: 'current-ada' }, { id: 6, username: former.username, email: 'bo@example.com', googleSubject: null }]
      : [former]
    const staged = directoryFile + '.next'
    const generatedAt = new Date(Date.now() + Number(changed) * 1000).toISOString()
    await writeFile(staged, JSON.stringify({ version: 2, source: GITLAB_API, generatedAt, users }))
    await rename(staged, directoryFile)
  }
  await publish(false)
  const db = createIdentityDb({ dir, directoryFile, gitlabApiUrl: GITLAB_API, domain: 'example.com' })
  try {
    await db.authkit('authkit:user:user_ada', former.email, 'ada')
    assert.equal(db.linkGoogle('authkit:user:user_ada', '8', former.email), true)
  } finally {
    db.close()
  }
  const app = board({ gitlab: gitlabSync() }, { directoryFile }, dir)
  const original = note(1001, 'd1', 'A first comment')
  original.user.username = former.username
  assert.equal((await gitlabHook(app, 'Note Hook', original)).status, 200)
  const root = await mergeRequestRoot(app)
  await until(app, root.id, (view) => view.replies.some((reply) => reply.text === 'A first comment'))
  await publish(true)
  const handles = [former.username, 'current-ada']
  for (const [index, handle] of handles.entries()) {
    const comment = note(1002 + index, 'd1', `Ask @${handle}`)
    comment.user = { ...comment.user, id: 6, username: former.username, name: 'Bo' }
    comment.object_attributes.author_id = 6
    assert.equal((await gitlabHook(app, 'Note Hook', comment)).status, 200)
  }
  const notification = await eventually(async () => {
    const { events } = await read<{ events: { type: string; message?: { text: string }; mentionsViewer?: boolean }[] }>(app, '/events?after=0')
    const pings = events.filter((event) => event.type === 'message.posted' && event.message?.text.startsWith('Ask '))
    return pings.length === 2 ? new Map(pings.map((event) => [event.message!.text, event.mentionsViewer])) : undefined
  })
  assert.deepEqual(notification, new Map([[`Ask @${former.username}`, false], ['Ask @current-ada', true]]))
})


for (const history of ['first sync tracked with directory off', 'existing unpinned log']) {
  test(`requires GitLab provenance for ${history}`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'board-gitlab-provenance-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const sync = { gitlab: gitlabSync() }
    const original = board(sync, undefined, dir)
    assert.equal((await gitlabHook(original, 'Note Hook', note(1001, 'd1', 'historical note'))).status, 200)
    const historical = await eventually(async () => {
      const messages = await channel(original, PROJECT_CHANNEL)
      return messages.find(({ text }) => text === 'historical note')
    })
    const other = 'https://another.example.com/api/v4'
    const tracked = history === 'first sync tracked with directory off'
    if (tracked) board({ gitlab: { ...gitlabSync()!, apiUrl: other } }, undefined, dir)
    else await rm(join(dir, 'identity.db'), { force: true })

    const source = tracked ? other : GITLAB_API
    const directoryFile = join(dir, 'directory.json')
    const publish = (source: string) => writeFile(directoryFile, JSON.stringify({
      version: 2, source, generatedAt: new Date().toISOString(),
      users: [{ id: 5, username: 'ada', email: 'ada@example.com', googleSubject: '8' }],
    }))
    await publish(source)
    const enabled = board({ gitlab: { ...gitlabSync()!, apiUrl: source } }, { directoryFile }, dir)
    const proof = createIdentityDb({ dir, domain: 'example.com' })
    try {
      await proof.authkit('authkit:user:user_ada', 'ada@example.com', 'ada')
      assert.equal(proof.linkGoogle('authkit:user:user_ada', '8', 'ada@example.com'), true)
    } finally {
      proof.close()
    }
    const author = async (app: App) => {
      type Authored = { id: string; author: { canonicalId?: string } }
      const { message, replies } = await read<{ message: Authored; replies: Authored[] }>(app, `/messages/${historical.id}`)
      return [message, ...replies].find(({ id }) => id === historical.id)!.author
    }
    assert.equal((await author(enabled)).canonicalId, undefined)
    if (tracked) assert.throws(() => resetGitLabDirectory(dir, other), /No disabled GitLab directory/)
    await publish(GITLAB_API)
    resetGitLabDirectory(dir, GITLAB_API)
    assert.equal((await author(board(sync, { directoryFile }, dir))).canonicalId, 'authkit:user:user_ada')
  })
}
