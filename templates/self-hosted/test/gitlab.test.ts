import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, mock, test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { board as createBoard, type Board } from '@vercel/board'
import { local } from '@vercel/board/backend-local'
import type { ReceivedEvent } from '@vercel/board/sync'
import { drops } from '../src/drops.ts'
import { gitlab } from '../src/gitlab.ts'
import { syncFromEnv, type SyncOptions } from '../src/sync.ts'
import { asAda, board, channel, eventually, inbox, read, thread, until, URL_, type App, type Thread } from './sync-board.ts'

const GITLAB_API = 'https://gitlab.test/api/v4'
const SECRET = 'gitlab-webhook-secret'
const MR_URL = 'https://gitlab.test/acme/platform/web/-/merge_requests'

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
    '/projects/acme%2Fhiring%2Fpipeline': projectOf(50, 'acme/hiring/pipeline'),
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
  if (!url.startsWith(GITLAB_API)) return new Response('not found', { status: 404 })
  const path = new URL(url).pathname.slice(new URL(GITLAB_API).pathname.length)
  if ((init?.method ?? 'GET') !== 'GET') {
    posted.push(path)
    bodies.push(String(init?.body ?? ''))
    return Response.json({ id: 5000 + posted.length, body: '', author: { id: 99, username: 'board', name: 'Board' }, created_at: '2026-11-27T11:00:00Z', updated_at: '2026-11-27T11:00:00Z', system: false, type: null }, { status: 201 })
  }
  const fixture = api[path]
  const found = typeof fixture === 'function' ? await fixture(init?.signal ?? undefined) : fixture
  if (found instanceof Response) return found
  return found ? Response.json(found) : new Response('not found', { status: 404 })
})

const gitlabSync = (excludedPaths: string[] = []): SyncOptions['gitlab'] => ({ token: 'glpat-test', webhookSecret: SECRET, apiUrl: GITLAB_API, excludedPaths })

const deliver = (app: App, event: string, body: string | ReadableStream<Uint8Array>, identity: Record<string, string>, token = SECRET) => {
  const init = {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-gitlab-event': event, 'x-gitlab-token': token, ...identity },
    body,
    duplex: 'half' as const,
  }
  return app(new Request(`${URL_}/webhooks/gitlab`, init))
}

const gitlabHook = (app: App, event: string, body: unknown, token = SECRET) => {
  seedNote(event, body)
  return deliver(app, event, JSON.stringify(body), { 'idempotency-key': randomUUID() }, token)
}

function note(id: number, discussion: string, text: string, options: { path?: string; projectId?: number; iid?: number; email?: string; commit?: string } = {}) {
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
      type: options.commit ? 'DiffNote' : null,
      ...(options.commit ? { commit_id: options.commit } : {}),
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

function seedNote(event: string, body: unknown) {
  if (event !== 'Note Hook') return
  const hook = body as ReturnType<typeof issueNote> | ReturnType<typeof note>
  const item = 'issue' in hook ? `issues/${hook.issue.iid}` : `merge_requests/${hook.merge_request.iid}`
  const attrs = hook.object_attributes
  api[`/projects/${hook.project_id}/${item}/notes/${attrs.id}`] ??= { body: attrs.note }
}

function emoji(noteId: number, name: string, commit?: string) {
  const comment = note(noteId, 'd1', '', { commit })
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

async function expectDrop(app: App, reason: string) {
  const metric = `board_sync_dropped_total{entry="gitlab",reason="${reason}"} 1\n`
  const counted = async () => (await (await app(new Request('https://board.test/metrics'))).text()).includes(metric)
  await eventually(async () => (await counted()) || (await channel(app, 'gitlab/platform')).length > 0 || undefined)
  assert.ok(await counted(), `expected GitLab drop reason ${reason}`)
  assert.deepEqual(await channel(app, 'gitlab/platform'), [])
}

const mergeRequestRoot = (app: App, iid = 7) =>
  eventually(async () => (await channel(app, 'gitlab/platform')).find((message) => message.re === null && message.labels.mr === `acme/platform/web!${iid}`))
const mirrored = ({ status: _triage, ...labels }: Record<string, string>) => labels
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

test('a GitLab comment with the webhook secret lands in its subgroup channel, one thread per merge request', async () => {
  const app = board({ gitlab: gitlabSync() })
  assert.equal((await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))).status, 200)
  assert.equal((await gitlabHook(app, 'Note Hook', note(1002, 'd2', 'one more thing'))).status, 200)

  const root = await mergeRequestRoot(app)
  assert.equal(root.text, `MR !7: Ship the export page\n${MR_URL}/7`)
  assert.deepEqual(mirrored(root.labels), { mr: 'acme/platform/web!7', state: 'open', head: 'a1b2c3d4e5f6a7b8' })
  const found = await until(app, root.id, ({ replies }) => replies.length === 2)
  assert.deepEqual(repliesOf(found).sort(), ['looks good', 'one more thing'])
})

test('a GitLab webhook without the secret is refused and stores nothing', async (t) => {
  const { app, path } = await diskBoard(t)
  assert.equal((await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'), 'wrong')).status, 401)
  assert.deepEqual(pending(path), [])
})

test('GitLab posts comments and pipelines without storing them in the Board inbox', async () => {
  const app = board({ gitlab: gitlabSync() })
  setItem('/projects/42/merge_requests/7', { head_pipeline: { id: 300, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good', { email: 'ada-sekrit@example.com' }))
  await gitlabHook(app, 'Pipeline Hook', pipeline(300, 'failed', { variables: [{ key: 'DEPLOY_TOKEN', value: 'glpat-sekrit' }] }))
  const root = await mergeRequestRoot(app)
  await until(app, root.id, ({ replies }) => replies.length === 2)
  assert.deepEqual(await inbox(app, 'gitlab'), [])
})

test('an excluded namespace never reaches the board, wherever the payload names it', async () => {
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
})

test('a board thread attached to a GitLab merge request by hand gets nothing, and one imported from GitLab still does', async () => {
  const app = board({ gitlab: gitlabSync() })
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))
  const imported = await mergeRequestRoot(app)
  const own = ((await (await asAda(app, 'POST', '/messages', { channel: 'general', text: 'a plan' })).json()) as { message: { id: string } }).message
  assert.equal((await asAda(app, 'POST', `/messages/${own.id}/sync`, { target: 'gitlab:42:mr:8' })).status, 200)
  assert.equal((await asAda(app, 'POST', `/messages/${imported.id}/sync`, { target: 'gitlab:42:mr:9' })).status, 200)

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
  assert.equal(markdown, '**ada**: /close\nthanks\n  \\/label ~bug\n\n\\/approve')

  const reply = (await thread(app, root.id)).replies.find((message) => message.text.startsWith('/close'))!
  await asAda(app, 'POST', `/messages/${reply.id}/edit`, { text: 'thanks\n/merge' })
  const edited = await eventually(async () => bodies.find((body) => body.includes('merge')))
  assert.equal((JSON.parse(edited) as { body: string }).body, '**ada**: thanks\n\\/merge')
})

test('a new thread from GitLab is labelled for triage and announced', async () => {
  const app = board({ gitlab: gitlabSync(), triageChannel: 'triage' })
  const own = ((await (await asAda(app, 'POST', '/messages', { channel: 'gitlab/notes', text: 'written on the board' })).json()) as { message: { id: string } }).message

  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))
  const root = await eventually(async () => (await channel(app, 'gitlab/platform')).find((message) => message.re === null && message.labels.status))
  assert.equal(root.labels.status, 'triage')
  const announced = await eventually(async () => (await channel(app, 'triage'))[0])
  assert.equal(announced.text, `gitlab/platform #${root.id}: MR !7: Ship the export page`)
  assert.equal((await channel(app, 'gitlab/notes')).find((message) => message.id === own.id)?.labels.status, undefined)
})

test("a merge request's life is one thread: its state, title, approvals and merge, as GitLab has them now", async () => {
  const app = board({ gitlab: gitlabSync() })
  const mr = '/projects/42/merge_requests/7'
  setItem(mr, { draft: true })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))
  const root = await mergeRequestRoot(app)
  assert.equal(root.text, `MR !7: Ship the export page\n${MR_URL}/7`)
  assert.deepEqual(mirrored(root.labels), { mr: 'acme/platform/web!7', state: 'draft', head: 'a1b2c3d4e5f6a7b8' })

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
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal((await channel(app, 'gitlab/platform')).filter((message) => message.re === null).length, 1)
})

test("a fork's pipeline lands on the target project's merge request when both projects are allowed", async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  setItem('/projects/42/merge_requests/7', { head_pipeline: { id: 400, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  await gitlabHook(app, 'Pipeline Hook', pipeline(400, 'failed', { project: { id: 77, path: 'acme/forks/web' }, target: 42 }))
  const root = await mergeRequestRoot(app)
  const failed = await until(app, root.id, ({ message }) => message.labels['ci.42-7.pipeline'] === 'failed')
  assert.match(repliesOf(failed)[0]!, /^pipeline failed on acme\/platform\/web!7 at a1b2c3d4: https:\/\/gitlab\.test\/acme\/forks\/web\/-\/pipelines\/400$/)
})

test('a new commit on a merge request moves its head and clears its pipeline labels', async () => {
  const app = board({ gitlab: gitlabSync() })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))
  const root = await mergeRequestRoot(app)
  setItem('/projects/42/merge_requests/7', { head_pipeline: { id: 300, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  await gitlabHook(app, 'Pipeline Hook', pipeline(300, 'failed'))
  await until(app, root.id, ({ message }) => message.labels['ci.42-7.pipeline'] === 'failed')
  setItem('/projects/42/merge_requests/7', { sha: 'b2c3d4e5f6a7b8c9', head_pipeline: { id: 301, status: 'running', sha: 'b2c3d4e5f6a7b8c9' } })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('update', { oldrev: 'a1b2c3d4e5f6a7b8' }))
  const pushed = await until(app, root.id, ({ message }) => message.labels.head === 'b2c3d4e5f6a7b8c9')
  assert.equal(pushed.message.labels['ci.42-7.pipeline'], undefined)
  assert.equal(pushed.replies.length, 1)
})

test("a push GitLab sends after the new head's pipeline has failed keeps that failure", async () => {
  const app = board({ gitlab: gitlabSync() })
  setItem('/projects/42/merge_requests/7', { sha: 'b2c3d4e5f6a7b8c9', head_pipeline: { id: 301, status: 'failed', sha: 'b2c3d4e5f6a7b8c9' } })
  await gitlabHook(app, 'Pipeline Hook', pipeline(301, 'failed'))
  const root = await mergeRequestRoot(app)
  await until(app, root.id, ({ message }) => message.labels['ci.42-7.pipeline'] === 'failed')
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('update', { oldrev: 'a1b2c3d4e5f6a7b8' }))
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal((await thread(app, root.id)).message.labels['ci.42-7.pipeline'], 'failed')
})

test("an issue's opening, closing and reopening land in its thread", async () => {
  const app = board({ gitlab: gitlabSync() })
  const item = '/projects/42/issues/3'
  await gitlabHook(app, 'Issue Hook', issue('open'))
  const root = await eventually(async () => (await channel(app, 'gitlab/platform')).find((message) => message.labels.issue === 'acme/platform/web#3'))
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
  const closed = await eventually(async () => (await channel(app, 'gitlab/platform')).find((message) => message.labels.issue === 'acme/platform/web#3'))
  assert.equal(closed.text, 'Issue #3: Export page is blank\nhttps://gitlab.test/acme/platform/web/-/issues/3')
  assert.equal(closed.labels.state, 'closed')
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
  assert.ok(!JSON.stringify(await channel(app, 'gitlab/platform')).includes('Layoffs'))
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

test('the worker uses current project paths and issue confidentiality', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  const asked = Promise.withResolvers<void>()
  const moved = Promise.withResolvers<ReturnType<typeof projectOf>>()
  api['/projects/42'] = () => {
    asked.resolve()
    return moved.promise
  }
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))
  await asked.promise
  moved.resolve(projectOf(42, 'acme/hiring/web'))
  await expectDrop(app, 'excluded_path')

  api['/projects/42'] = projectOf(42, 'acme/platform/web')
  setItem('/projects/42/issues/3', { confidential: true })
  await gitlabHook(app, 'Note Hook', issueNote(1003, 'd3', 'see the plan'))
  await expectDrop(app, 'confidential')
})

test('a queued emoji, or a fork pipeline whose fork moved, stays off the board once its project is excluded', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))
  const root = await mergeRequestRoot(app)
  const comment = (await until(app, root.id, ({ replies }) => replies.length === 1)).replies[0]!
  const start = logged.length
  api['/projects/42'] = projectOf(42, 'acme/hiring/web')
  await gitlabHook(app, 'Emoji Hook', emoji(1001, 'thumbsup'))
  await eventually(async () => (logged.slice(start).includes('[board] gitlab dropped: excluded path acme/hiring') ? true : undefined))
  assert.deepEqual((await read<{ message: { reactions?: object } }>(app, `/messages/${comment.id}`)).message.reactions ?? {}, {})

  api['/projects/42'] = projectOf(42, 'acme/platform/web')
  api['/projects/77'] = projectOf(77, 'acme/hiring/web')
  setItem('/projects/42/merge_requests/7', { head_pipeline: { id: 400, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  const before = logged.length
  await gitlabHook(app, 'Pipeline Hook', pipeline(400, 'failed', { project: { id: 77, path: 'acme/forks/web' }, target: 42 }))
  await eventually(async () => (logged.slice(before).includes('[board] gitlab dropped: excluded path acme/hiring') ? true : undefined))
  assert.equal((await thread(app, root.id)).message.labels['ci.42-7.pipeline'], undefined)
})

test('a merge request is dropped if its source project has moved into an excluded group', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  api['/projects/77'] = projectOf(77, 'acme/hiring/web')
  const hook = mergeRequest('open', { source: 'acme/forks/web' })
  const object_attributes = { ...hook.object_attributes, source_project_id: 77, target_project_id: 42 }

  assert.equal((await gitlabHook(app, 'Merge Request Hook', { ...hook, object_attributes })).status, 200)
  await expectDrop(app, 'excluded_path')
})

test('an unresolvable source project is counted as unreadable when exclusions are set', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  const hook = mergeRequest('open')
  const object_attributes = { ...hook.object_attributes, source: { name: 'web', web_url: 'https://gitlab.test/acme/hiring/web' } }

  assert.equal((await gitlabHook(app, 'Merge Request Hook', { ...hook, object_attributes })).status, 200)
  await expectDrop(app, 'unreadable_project')
})

for (const [name, webhookPath, currentPath] of [
  ['names', 'acme/hiring/web', 'acme/upstream/web'],
  ['resolves to', 'acme/upstream/web', 'acme/hiring/web'],
]) {
  test(`the worker drops a pipeline whose upstream project ${name} an excluded path`, async () => {
    const app = board({ gitlab: gitlabSync(['acme/hiring']) })
    api['/projects/41'] = projectOf(41, currentPath!)

    assert.equal((await gitlabHook(app, 'Pipeline Hook', triggeredPipeline(webhookPath!))).status, 200)
    await expectDrop(app, 'excluded_path')
  })
}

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
      if (reads === 1) return new Response('unavailable', { status: 503 })
      return retry.promise
    }
    setItem('/projects/42/merge_requests/7', { head_pipeline: { id: 400, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
    const hook = pipeline(400, 'failed', { project: { id: 77, path: 'acme/forks/web' }, target: 42 })
    const metrics = async () => (await app(new Request('https://board.test/metrics'))).text()
    const unreadable = 'board_sync_dropped_total{entry="gitlab",reason="unreadable_project"}'

    try {
      assert.equal((await gitlabHook(app, 'Pipeline Hook', hook)).status, 200)
      await eventually(async () => reads > 1 || (await metrics()).includes(unreadable) || undefined, 15000)
      assert.ok(!(await metrics()).includes(unreadable), 'the inbox counted the 503 as a drop')
      assert.deepEqual(await channel(app, 'gitlab/platform'), [])
    } finally {
      retry.resolve(projectOf(project.id, project.path))
    }

    const root = await mergeRequestRoot(app)
    const failed = await until(app, root.id, ({ replies }) => replies.length === 1)
    assert.equal(failed.message.labels['ci.42-7.pipeline'], 'failed')
  })
}

test('a project that returns 404 is counted as unreadable', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  delete api['/projects/42']
  const metric = 'board_sync_dropped_total{entry="gitlab",reason="unreadable_project"} 1'

  assert.equal((await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))).status, 200)
  await eventually(async () => {
    const metrics = await (await app(new Request('https://board.test/metrics'))).text()
    return metrics.includes(metric) || undefined
  })
  assert.deepEqual(await channel(app, 'gitlab/platform'), [])
})

test('an unreadable queued target is counted and clears its inbox lane with exclusions unset', async () => {
  const app = board({ gitlab: gitlabSync() })
  delete api['/projects/42']

  assert.equal((await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))).status, 200)
  await expectDrop(app, 'unreadable_project')

  api['/projects/42'] = projectOf(42, 'acme/platform/web')
  await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'still here'))
  const root = await mergeRequestRoot(app)
  assert.deepEqual(repliesOf(await until(app, root.id, ({ replies }) => replies.length === 1)), ['still here'])
})

for (const status of [403, 404]) {
  test(`an issue returning ${status} is counted as unreadable`, async () => {
    const app = board({ gitlab: gitlabSync(['acme/hiring']) })
    api['/projects/42/issues/3'] = new Response(null, { status })

    assert.equal((await gitlabHook(app, 'Issue Hook', issue('open'))).status, 200)
    await expectDrop(app, 'unreadable_item')
  })
}

async function dataDir(t: TestContext) {
  const tmp = await mkdtemp(join(tmpdir(), 'board-inbox-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  return join(tmp, 'data')
}

async function diskBoard(t: TestContext) {
  const dir = await dataDir(t)
  const app = board({ gitlab: gitlabSync(['acme/hiring']) }, dir)
  return { app, dir, path: join(dir, 'gitlab-inbox', 'gitlab-inbox.db') }
}

function pending(path: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return db.prepare('SELECT event, body FROM deliveries ORDER BY rowid').all()
  } finally {
    db.close()
  }
}

test('GitLab acknowledges a delivery and stores it once with the API unreachable', async (t) => {
  const { app, path } = await diskBoard(t)
  const apiBack = Promise.withResolvers<ReturnType<typeof projectOf>>()
  let reads = 0
  api['/projects/42'] = () => {
    reads++
    return apiBack.promise
  }
  const hook = mergeRequest('update', { oldrev: 'first-head', changes: { title: {}, draft: {} } })
  const send = () => app(new Request(`${URL_}/webhooks/gitlab`, {
    method: 'POST',
    headers: { 'x-gitlab-event': 'Merge Request Hook', 'x-gitlab-token': SECRET, 'idempotency-key': 'same-delivery' },
    body: JSON.stringify(hook),
  }))
  const first = send()
  try {
    const response = await Promise.race([first, delay(500)])
    assert.equal(response?.status, 200, 'HTTP 200 must arrive while GitLab is unreachable')
    assert.equal(reads, 0)
    assert.equal((await send()).status, 200)
    assert.deepEqual(pending(path).map(({ event, body }) => ({ event, body })), [
      { event: 'Merge Request Hook', body: JSON.stringify(hook) },
    ])
  } finally {
    apiBack.resolve(projectOf(42, 'acme/platform/web'))
    await first
  }
  await mergeRequestRoot(app)
  await eventually(async () => (pending(path).length === 0) || undefined)
})

test('a fresh GitLab inbox directory and database are private', async (t) => {
  const { dir, path } = await diskBoard(t)
  assert.equal((await stat(join(dir, 'gitlab-inbox'))).mode & 0o777, 0o700)
  assert.equal((await stat(path)).mode & 0o777, 0o600)
})

test('startup with GitLab disabled preserves the data directory permissions', async (t) => {
  const dir = await dataDir(t)
  await mkdir(dir)
  await chmod(dir, 0o770)

  const app = board({}, dir)
  assert.equal((await app(new Request('https://board.test/healthz'))).status, 200)
  assert.equal((await stat(dir)).mode & 0o777, 0o770)
  assert.ok(!(await readdir(dir)).includes('gitlab-inbox'))
})

test('a reaction that arrives before its comment applies when resent', async (t) => {
  const { app, path } = await diskBoard(t)
  const comment = note(1001, 'd1', 'looks good')
  const react = () => deliver(app, 'Emoji Hook', JSON.stringify(emoji(1001, 'thumbsup')), { 'webhook-id': 'early-emoji' })
  seedNote('Note Hook', comment)

  assert.equal((await react()).status, 200)
  await eventually(async () => pending(path).length === 0 || undefined)
  assert.equal((await gitlabHook(app, 'Note Hook', comment)).status, 200)
  const root = await mergeRequestRoot(app)
  await until(app, root.id, ({ replies }) => replies.length === 1)
  assert.equal((await react()).status, 200)
  await eventually(async () => pending(path).length === 0 || undefined)

  const imported = (await thread(app, root.id)).replies[0]!
  assert.equal(Object.values(imported.reactions ?? {}).flat().length, 1)
  assert.match(await gitlabMetrics(app), /reason="missing_target"} 1$/m)
})

test('startup tightens permissions only on the existing GitLab inbox', async (t) => {
  const dir = await dataDir(t)
  const inboxDir = join(dir, 'gitlab-inbox')
  const path = join(inboxDir, 'gitlab-inbox.db')
  await mkdir(inboxDir, { recursive: true })
  await chmod(dir, 0o770)
  await chmod(inboxDir, 0o750)
  new DatabaseSync(path).close()
  await chmod(path, 0o644)

  board({ gitlab: gitlabSync() }, dir)
  const modes = await Promise.all([dir, inboxDir, path].map(async (file) => (await stat(file)).mode & 0o777))
  assert.deepEqual(modes, [0o770, 0o700, 0o600])
})

test('an oversized webhook stream is refused before EOF or storage', async (t) => {
  const { app, path } = await diskBoard(t)
  const chunk = Buffer.from('é'.repeat(256 * 1024))
  let end!: ReadableStreamDefaultController<Uint8Array>
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      end = controller
      for (let i = 0; i < 3; i++) controller.enqueue(chunk)
    },
    cancel() {
      cancelled = true
    },
  })
  try {
    const response = await Promise.race([deliver(app, 'Issue Hook', body, {}), delay(500)])
    assert.equal(response?.status, 413, 'HTTP 413 must arrive while the stream is open')
    assert.deepEqual(pending(path), [])
  } finally {
    if (!cancelled) end.close()
  }
})

test('GitLab sees a full inbox as a failed delivery while the oldest is stalled', async (t) => {
  const { app, path } = await diskBoard(t)
  const waiting = Promise.withResolvers<ReturnType<typeof projectOf>>()
  api['/projects/42'] = () => waiting.promise
  const hook = mergeRequest('open')
  const padded = JSON.stringify({ ...hook, padding: 'a'.repeat(1024 * 1024 - 1024) })
  const first = { 'webhook-id': 'stalled', 'idempotency-key': 'first-send' }
  const gauge = 'board_sync_gitlab_inbox_oldest_age_seconds'
  try {
    assert.equal((await deliver(app, 'Merge Request Hook', padded, first)).status, 200)
    for (let index = 0; index < 14; index++) {
      assert.equal((await deliver(app, 'unknown', padded, { 'webhook-id': String(index) })).status, 200)
    }
    assert.equal((await deliver(app, 'unknown', padded, { 'webhook-id': 'overflow' })).status, 503)
    assert.equal((await deliver(app, 'Merge Request Hook', padded, { ...first, 'idempotency-key': 'resend' })).status, 200)
    assert.equal(pending(path).length, 15)
    const age = (await gitlabMetrics(app)).match(new RegExp(`^${gauge} (.+)$`, 'm'))
    assert.ok(age && Number(age[1]) > 0)
  } finally {
    waiting.resolve(projectOf(42, 'acme/platform/web'))
  }
  await eventually(async () => pending(path).length === 0 || undefined)
  assert.ok((await gitlabMetrics(app)).includes(`${gauge} 0\n`))
})

test('an event UUID shared by recursive deliveries does not merge different events', async (t) => {
  const { app, path } = await diskBoard(t)
  const identity = { 'x-gitlab-event-uuid': 'shared' }
  api['/projects/42/issues/7'] = issueItem({ iid: 7, references: { full: 'acme/platform/web#7' } })
  const first = JSON.stringify(mergeRequest('open'))
  const related = JSON.stringify(mergeRequest('open', { iid: 8 }))
  const send = (event: string, body: string) => deliver(app, event, body, identity)

  for (const [event, body] of [['Merge Request Hook', first], ['Merge Request Hook', related], ['Issue Hook', first], ['Merge Request Hook', first]] as const) {
    assert.equal((await send(event, body)).status, 200)
  }
  await eventually(async () => pending(path).length === 0 || undefined)
  const roots = await channel(app, 'gitlab/platform')
  assert.deepEqual(roots.map(({ labels }) => labels.mr ?? labels.issue).sort(), [
    'acme/platform/web!7', 'acme/platform/web!8', 'acme/platform/web#7',
  ])
})

const run = promisify(execFile)

async function crashAfterAck(dir: string, event: string, body: unknown, waitForWrite = false, id?: string) {
  seedNote(event, body)
  const responses = Object.fromEntries(Object.entries(api).filter(([, value]) => typeof value !== 'function'))
  const phase = { dir, token: SECRET, apiUrl: GITLAB_API, responses, event, body, waitForWrite, id }
  const fixture = fileURLToPath(new URL('./gitlab-restart.ts', import.meta.url))
  await assert.rejects(run(process.execPath, [fixture, JSON.stringify(phase)], { timeout: 8_000 }), { signal: 'SIGKILL' })
}

function failBoardWrite(dir: string, event: string, condition = '1') {
  const db = new DatabaseSync(join(dir, 'local.db'))
  db.exec(`
    CREATE TRIGGER deny_import BEFORE INSERT ON a2_events
    WHEN NEW.event_type = '${event}' AND (${condition})
    BEGIN SELECT RAISE(ABORT, 'forced import failure'); END;
  `)
  return () => {
    db.exec('DROP TRIGGER deny_import')
    db.close()
  }
}

test('restart after acknowledgment publishes the current title without another webhook', async (t) => {
  const dir = await dataDir(t)
  await crashAfterAck(dir, 'Issue Hook', issue('open'))
  setItem('/projects/42/issues/3', { title: 'Current issue title' })
  const app = board({ gitlab: gitlabSync() }, dir)

  const published = await eventually(async () => (await channel(app, 'gitlab/platform'))[0])
  assert.match(published.text, /Current issue title/)
})

test('a note redacted after acknowledgment publishes its current Markdown', async (t) => {
  const dir = await dataDir(t)
  await crashAfterAck(dir, 'Note Hook', note(1001, 'd1', 'Original private text'))
  api['/projects/42/merge_requests/7/notes/1001'] = { body: '  _Redacted_  ' }
  const app = board({ gitlab: gitlabSync() }, dir)

  const root = await mergeRequestRoot(app)
  const published = await until(app, root.id, ({ replies }) => replies.length === 1)
  assert.deepEqual(repliesOf(published), ['*Redacted*'])
})

test('restart after a failed Board write drops an issue that became confidential', async (t) => {
  const { app, dir, path } = await diskBoard(t)
  await channel(app, 'gitlab/platform')
  const allowWrite = failBoardWrite(dir, 'message.posted')
  try {
    await crashAfterAck(dir, 'Issue Hook', issue('open'), true)
  } finally {
    allowWrite()
  }

  setItem('/projects/42/issues/3', { confidential: true })
  const restarted = board({ gitlab: gitlabSync() }, dir)
  await expectDrop(restarted, 'confidential')
  assert.deepEqual(pending(path), [])
  assert.deepEqual(await channel(restarted, 'gitlab/platform'), [])
})

const mr = '/projects/42/merge_requests/7'

async function partiallyApplyUpdate(t: TestContext) {
  const disk = await diskBoard(t)
  const { app, dir, path } = disk
  setItem(mr, { head_pipeline: { id: 300, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))
  const root = await mergeRequestRoot(app)
  await eventually(async () => pending(path).length === 0 || undefined)

  setItem(mr, { title: 'Current title', draft: true, sha: 'new-head' })
  const update = mergeRequest('update', { oldrev: root.labels.head!, changes: { title: {}, draft: {} } })
  const id = 'title-and-labels-update'
  const allowLabels = failBoardWrite(dir, 'labels.changed')
  try {
    await crashAfterAck(dir, 'Merge Request Hook', update, true, id)
    const partial = (await thread(app, root.id)).message
    assert.match(partial.text, /Current title/)
    assert.deepEqual(partial.labels, root.labels)
    assert.equal(pending(path).length, 1)
  } finally {
    allowLabels()
  }
  return { ...disk, root, update, id }
}

test('restart after a failed label write finishes the update without another webhook', async (t) => {
  const { dir, path, root } = await partiallyApplyUpdate(t)
  const restarted = board({ gitlab: gitlabSync() }, dir)
  const applied = await until(restarted, root.id, ({ message }) => message.labels.state === 'draft')
  assert.match(applied.message.text, /Current title/)
  assert.equal(applied.message.labels.head, 'new-head')
  assert.equal(applied.message.labels['ci.42-7.pipeline'], undefined)
  assert.deepEqual(applied.replies, [])
  await eventually(async () => pending(path).length === 0 || undefined)
})

test('resending a partly applied update after a 403 repairs its labels', async (t) => {
  const { dir, path, root, update, id } = await partiallyApplyUpdate(t)
  const current = api[mr]
  api[mr] = new Response(null, { status: 403 })
  const restarted = board({ gitlab: gitlabSync() }, dir)

  await eventually(async () => pending(path).length === 0 || undefined)
  assert.match(await gitlabMetrics(restarted), /reason="unreadable_item"} 1/)
  assert.deepEqual((await thread(restarted, root.id)).message.labels, root.labels)

  api[mr] = current
  const resent = await deliver(restarted, 'Merge Request Hook', JSON.stringify(update), { 'idempotency-key': id })
  assert.equal(resent.status, 200)
  await eventually(async () => pending(path).length === 0 || undefined)
  const repaired = await thread(restarted, root.id)
  assert.equal(repaired.message.labels.state, 'draft')
  assert.equal(repaired.message.labels.head, 'new-head')
  assert.equal(repaired.message.labels['ci.42-7.pipeline'], undefined)
  assert.deepEqual(repaired.replies, [])
})

for (const [outcome, reason] of [
  ['moves into an excluded namespace', 'excluded_path'],
  ['becomes unreadable', 'unreadable_project'],
] as const) {
  test(`a queued merge request is dropped when its path-only source ${outcome}`, async (t) => {
    const dir = await dataDir(t)
    const source = 'acme/forks/web'
    await crashAfterAck(dir, 'Merge Request Hook', mergeRequest('open', { source }))
    const encodedPath = `/projects/${encodeURIComponent(source)}`
    api[encodedPath] = reason === 'excluded_path' ? projectOf(77, 'acme/hiring/web') : new Response(null, { status: 404 })
    const restarted = board({ gitlab: gitlabSync(['acme/hiring']) }, dir)

    await expectDrop(restarted, reason)
  })
}

test('restart after a root write finishes its comment without another webhook', async (t) => {
  const { app, dir, path } = await diskBoard(t)
  await channel(app, 'gitlab/platform')
  const allowReply = failBoardWrite(dir, 'message.posted', "json_extract(NEW.payload, '$.re') IS NOT NULL")
  const comment = note(1001, 'd1', 'Recover this comment')
  try {
    await crashAfterAck(dir, 'Note Hook', comment, true)
    const root = await mergeRequestRoot(app)
    assert.deepEqual((await thread(app, root.id)).replies, [])
  } finally {
    allowReply()
  }

  const restarted = board({ gitlab: gitlabSync() }, dir)
  const root = await mergeRequestRoot(restarted)
  const applied = await until(restarted, root.id, ({ replies }) => replies.length === 1)
  assert.deepEqual(repliesOf(applied), ['Recover this comment'])
  assert.equal((await channel(restarted, 'gitlab/platform')).filter((message) => message.re === null).length, 1)
  await eventually(async () => pending(path).length === 0 || undefined)
})

test('after completion a replay with the same ID skips the Board write across restart', async (t) => {
  const { app, dir, path } = await diskBoard(t)
  const payload = JSON.stringify(mergeRequest('close'))
  const send = (app: App) => deliver(app, 'Merge Request Hook', payload, { 'idempotency-key': 'one-close' })
  await send(app)
  const root = await mergeRequestRoot(app)
  await until(app, root.id, ({ replies }) => replies.length === 1)
  await eventually(async () => pending(path).length === 0 || undefined)

  api['/projects/42'] = new Response(null, { status: 403 })
  const restarted = board({ gitlab: gitlabSync() }, dir)
  await send(restarted)
  await eventually(async () => pending(path).length === 0 || undefined)
  assert.deepEqual(repliesOf(await thread(restarted, root.id)), ['closed by bo'])
  assert.doesNotMatch(await gitlabMetrics(restarted), /reason="unreadable_project"/)
})

test('retry exhaustion erases the raw payload from an inbox opened in WAL mode', async (t) => {
  const dir = await dataDir(t)
  const inboxDir = join(dir, 'gitlab-inbox')
  const path = join(inboxDir, 'gitlab-inbox.db')
  await mkdir(inboxDir, { recursive: true })
  const fixture = new DatabaseSync(path)
  fixture.exec('PRAGMA journal_mode = WAL; CREATE TABLE fixture (id INTEGER)')
  fixture.close()
  const app = board({ gitlab: gitlabSync() }, dir)
  api['/projects/42'] = () => new Response(null, { status: 503 })
  const secret = 'synthetic-private-detail'
  const hook = { ...issue('open'), extra: secret }
  assert.equal((await gitlabHook(app, 'Issue Hook', hook)).status, 200)
  const db = new DatabaseSync(path)
  db.exec('UPDATE deliveries SET attempt = 9')
  db.close()

  await expectDrop(app, 'retry_exhausted')
  assert.deepEqual(pending(path), [])
  const files = (await readdir(inboxDir)).filter((file) => file.startsWith('gitlab-inbox.db'))
  for (const file of files) {
    assert.equal((await readFile(join(inboxDir, file))).includes(secret), false, file)
  }
})

test('a multi-change delivery stays off the board until all lookups pass', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))
  const root = await mergeRequestRoot(app)
  const next = mergeRequestItem(7, { title: 'Ship the new export page', draft: true, sha: 'next-head' })
  const retry = Promise.withResolvers<typeof next>()
  let attempts = 0
  api['/projects/42/merge_requests/7'] = () => ++attempts === 1 ? new Response(null, { status: 503 }) : retry.promise
  const changes = { title: {}, draft: {} }

  try {
    const response = await gitlabHook(app, 'Merge Request Hook', mergeRequest('update', { oldrev: root.labels.head!, changes }))
    assert.equal(response.status, 200)
    await eventually(async () => attempts > 1 || undefined, 15_000)
    const current = (await thread(app, root.id)).message
    assert.equal(current.text, root.text)
    assert.equal(current.labels.head, root.labels.head)
    assert.equal(current.labels.state, 'open')
  } finally {
    retry.resolve(next)
  }
  const imported = await until(app, root.id, ({ message }) => message.text.includes(next.title) && message.labels.state === 'draft')
  assert.equal(imported.message.labels.head, next.sha)
  assert.deepEqual(imported.replies, [])
})

test('exclusion, confidentiality and access drops delete their raw deliveries', async (t) => {
  const { app, path } = await diskBoard(t)
  api['/projects/41'] = projectOf(41, 'acme/hiring/web')
  const cases = [
    { event: 'Pipeline Hook', hook: triggeredPipeline('acme/hiring/web'), reason: 'excluded_path' },
    { event: 'Issue Hook', hook: issue('open'), reason: 'confidential' },
    { event: 'Merge Request Hook', hook: mergeRequest('open'), reason: 'unreadable_item' },
  ]
  setItem('/projects/42/issues/3', { confidential: true })
  delete api['/projects/42/merge_requests/7']

  for (const { event, hook, reason } of cases) {
    assert.equal((await gitlabHook(app, event, hook)).status, 200)
    assert.equal(pending(path).length, 1)
    await expectDrop(app, reason)
    assert.deepEqual(pending(path), [])
  }
})

test('a GitLab webhook reports a failed SQLite write and can be resent', async (t) => {
  const { app, path } = await diskBoard(t)
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  const hook = mergeRequest('open')
  db.exec('BEGIN IMMEDIATE')
  try {
    assert.equal((await gitlabHook(app, 'Merge Request Hook', hook)).status, 500)
  } finally {
    db.exec('ROLLBACK')
  }
  assert.deepEqual(pending(path), [])
  assert.equal((await gitlabHook(app, 'Merge Request Hook', hook)).status, 200)
  await mergeRequestRoot(app)
})

test('a stalled GitLab approval lookup during root import is cancelled and retried', async () => {
  const app = board({ gitlab: gitlabSync() })
  const cleanup = new AbortController()
  let reads = 0
  let cancelled = false
  api['/projects/42/merge_requests/7/approvals'] = async (signal?: AbortSignal) => {
    const approved = { approved: true }
    if (++reads > 1) return approved
    const stop = signal ? AbortSignal.any([signal, cleanup.signal]) : cleanup.signal
    try {
      return await delay(30_000, approved, { signal: stop })
    } finally {
      cancelled = signal?.aborted === true
    }
  }

  try {
    assert.equal((await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))).status, 200)
    await eventually(async () => reads > 1 || undefined, 22_000).catch(() => {
      assert.fail('the inbox never retried the stalled GitLab approval lookup')
    })
    const root = await mergeRequestRoot(app)
    const imported = await until(app, root.id, ({ replies }) => replies.length === 1)
    assert.deepEqual(repliesOf(imported), ['looks good'])
    assert.equal(imported.message.labels.review, 'approved')
    assert.equal(cancelled, true)
    assert.doesNotMatch(await gitlabMetrics(app), /^board_sync_dropped_total\{/m)
  } finally {
    cleanup.abort()
  }
})

const gitlabMetrics = async (app: App) => (await app(new Request('https://board.test/metrics'))).text()

test('a network failure in bot discovery retries the same comment', async () => {
  let reads = 0
  api['/user'] = () => {
    if (++reads === 1) throw new TypeError('GitLab is unreachable')
    return { id: 99, username: 'board' }
  }
  const app = board({ gitlab: gitlabSync() })

  assert.equal((await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))).status, 200)
  const root = await mergeRequestRoot(app)
  assert.deepEqual(repliesOf(await until(app, root.id, ({ replies }) => replies.length === 1)), ['looks good'])
  assert.equal(reads, 2)
  assert.doesNotMatch(await gitlabMetrics(app), /^board_sync_dropped_total\{/m)
})

test('GitLab counts an unreadable bot identity as a drop without logging the note', async (t) => {
  const stderr: string[] = []
  t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    stderr.push(String(chunk))
    return true
  })
  api['/user'] = new Response(null, { status: 403 })
  const app = board({ gitlab: gitlabSync() })

  assert.equal((await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))).status, 200)
  await expectDrop(app, 'bot_identity_unavailable')
  assert.doesNotMatch(stderr.join(''), /noteId|1001|looks good/)
})

test('a configured GitLab bot ID skips lookup and filters self-authored comments', async () => {
  let lookups = 0
  api['/user'] = () => {
    lookups++
    return new Response(null, { status: 503 })
  }
  const app = board({ gitlab: { ...gitlabSync()!, botUserId: 99 } })
  const self = note(1001, 'd1', 'bot comment')

  assert.equal((await gitlabHook(app, 'Note Hook', { ...self, user: { ...self.user, id: 99 } })).status, 200)
  assert.equal((await gitlabHook(app, 'Note Hook', note(1002, 'd1', 'human comment'))).status, 200)
  const root = await mergeRequestRoot(app)
  assert.deepEqual(repliesOf(await until(app, root.id, ({ replies }) => replies.length === 1)), ['human comment'])
  assert.equal(lookups, 0)
})

test('a GitLab lookup whose body finishes past the attempt deadline is retried', async (t) => {
  const app = board({ gitlab: gitlabSync() })
  const now = performance.now.bind(performance)
  let offset = 0
  t.mock.method(performance, 'now', () => now() + offset)
  let reads = 0
  api['/projects/42/merge_requests/7'] = () => {
    if (++reads > 1) return mergeRequestItem(7, { title: 'Current title' })
    const late = new Response()
    late.json = async () => {
      offset += 10_001
      return mergeRequestItem(7, { title: 'Late title' })
    }
    return late
  }

  assert.equal((await gitlabHook(app, 'Merge Request Hook', mergeRequest('open'))).status, 200)
  const root = await mergeRequestRoot(app)
  assert.match(root.text, /Current title/)
  assert.equal(reads, 2)
  assert.doesNotMatch(await gitlabMetrics(app), /^board_sync_dropped_total\{/m)
})

const mergeRequestFollowups = [
  {
    name: 'comment', event: 'Note Hook', payload: note(1002, 'd1', 'another comment', { commit: 'a1b2c3d4e5f6a7b8' }),
    imported: ({ replies }: Thread) => replies.some(({ text }) => text === 'another comment'),
  },
  {
    name: 'reaction', event: 'Emoji Hook', payload: emoji(1001, 'thumbsup', 'a1b2c3d4e5f6a7b8'),
    imported: ({ replies }: Thread) => Object.keys(replies[0]?.reactions ?? {}).length > 0,
  },
]

async function boardWithComment(excludedPaths: string[]) {
  const app = board({ gitlab: gitlabSync(excludedPaths) })
  assert.equal((await gitlabHook(app, 'Note Hook', note(1001, 'd1', 'looks good'))).status, 200)
  const root = await mergeRequestRoot(app)
  await until(app, root.id, ({ replies }) => replies.length === 1)
  return { app, root }
}

for (const { name, event, payload, imported } of mergeRequestFollowups) {
  for (const { excludedPaths, mode, status } of [
    { excludedPaths: [], mode: 'without exclusions', status: 403 },
    { excludedPaths: ['acme/hiring'], mode: 'with exclusions', status: 404 },
  ]) {
    test(`GitLab drops a ${name} on an existing MR that now returns ${status} ${mode}`, async () => {
      const { app, root } = await boardWithComment(excludedPaths)
      api['/projects/42/merge_requests/7'] = new Response(null, { status })
      const metric = 'board_sync_dropped_total{entry="gitlab",reason="unreadable_item"} 1\n'
      const counted = async () => (await gitlabMetrics(app)).includes(metric)

      assert.equal((await gitlabHook(app, event, payload)).status, 200)
      await eventually(async () => (await counted()) || imported(await thread(app, root.id)) || undefined)
      assert.ok(await counted(), `the ${name} imported without a readable merge request`)
      assert.equal(imported(await thread(app, root.id)), false)
    })

    test(`GitLab retries a ${name} when its existing MR returns 503 ${mode}`, async (t) => {
      const { app, root } = await boardWithComment(excludedPaths)
      const stderr: string[] = []
      t.mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
        stderr.push(String(chunk))
        return true
      })
      let reads = 0
      api['/projects/42/merge_requests/7'] = () =>
        ++reads === 1 ? new Response(null, { status: 503 }) : mergeRequestItem(7)

      seedNote(event, payload)
      const response = await deliver(app, event, JSON.stringify(payload), { 'idempotency-key': 'retry-503' })
      assert.equal(response.status, 200)
      await until(app, root.id, imported, 15_000)
      assert.ok(reads >= 2, `the ${name} imported without retrying the merge request lookup`)
      assert.doesNotMatch(await gitlabMetrics(app), /^board_sync_dropped_total\{/m)
      const output = stderr.join('')
      assert.doesNotMatch(output, /thumbsup|1001|1002|another comment|gitlab:42:mr:7:d1|messageId|threadId|noteId/)
      assert.ok(output.includes(JSON.stringify({ id: 'retry-503', event, reason: 'attempt_failed' })))
    })
  }
}

for (const [name, event, hook, noteId, answer, reason] of [
  ['comment', 'Note Hook', note(1002, 'd1', 'another comment'), 1002, new Response(null, { status: 404 }), 'unreadable_item'],
  ['DiffNote', 'Note Hook', note(1002, 'd1', 'another comment', { commit: 'a1b2c3d4' }), 1002, { internal: true }, 'confidential'],
  ['reaction', 'Emoji Hook', emoji(1001, 'thumbsup', 'a1b2c3d4'), 1001, new Response(null, { status: 403 }), 'unreadable_item'],
] as const) {
  test(`the worker checks the current note for a ${name} on a readable merge request`, async () => {
    const { app, root } = await boardWithComment([])
    api[`/projects/42/merge_requests/7/notes/${noteId}`] = answer
    const counted = async () => (await gitlabMetrics(app)).includes(`reason="${reason}"} 1`)
    const imported = mergeRequestFollowups.find((followup) => followup.event === event)!.imported

    assert.equal((await gitlabHook(app, event, hook)).status, 200)
    await eventually(async () => await counted() || imported(await thread(app, root.id)) || undefined)
    assert.equal(await counted(), true)
    assert.equal(imported(await thread(app, root.id)), false)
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
  assert.equal((await mergeRequestRoot(app)).channel, 'gitlab/platform')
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
  const provider = gitlab(gitlabSync(['acme/hiring'])!, dropped, {
    dir: { memory: true }, url: URL_,
    receive: async () => assert.fail('legacy events should not use the private inbox'),
    hasThread: async () => false,
    threadRoot: async (id) => (await team.thread(id)).message,
  })
  provider.receive = async (_key, request, emit) => {
    const received = await request.json() as ReceivedEvent
    await emit(received)
    return new Response('ok')
  }
  const team: Board = createBoard({ backend, url: URL_, basePath: new URL(URL_).pathname, sync: { gitlab: provider } })
  const messages = async () => (await team.channel('gitlab/platform').messages()).messages
  return { team, messages, metrics: dropped.metrics }
}

test('a legacy target-project pipeline and comment are dropped when exclusions are configured', async (t) => {
  const { team, messages, metrics } = legacyInbox(t)
  setItem('/projects/42/merge_requests/7', {
    source_project_id: 77,
    target_project_id: 42,
    head_pipeline: { id: 400, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' },
  })
  const metric = 'board_sync_dropped_total{entry="gitlab",reason="legacy_unverified"}'
  const author = { id: 'gitlab:user:5', handle: 'ada', name: 'Ada', avatar: null, isBot: false }
  const location = { channel: 'gitlab:42', thread: 'gitlab:42:mr:7', author }
  const events: ReceivedEvent[] = [
    {
      event: { ...location, kind: 'lifecycle', type: 'ci.failed', title: 'MR !7', url: null, labels: {}, unset: [], reply: 'failed', createRoot: true },
      raw: { pipeline: { id: 400, status: 'failed', sha: 'a1b2c3d4', url: 'https://gitlab.test/pipelines/400' } },
      dedupe: 'legacy-pipeline',
    },
    {
      event: { ...location, kind: 'message', subthread: null, message: '1001', text: 'looks good', isRoot: false, context: null },
      raw: null,
      dedupe: 'legacy-comment',
    },
  ]
  for (const [index, received] of events.entries()) {
    const counted = () => metrics().includes(`${metric} ${index + 1}\n`)
    assert.equal((await gitlabHook(team.fetch, 'legacy', received)).status, 200)
    await eventually(async () => counted() || (await messages()).length > 0 || undefined)
    assert.ok(counted())
  }
  assert.deepEqual(await messages(), [])
})

test('a merge request whose target moved into an excluded group uses the fresh path', async () => {
  const app = board({ gitlab: gitlabSync(['acme/hiring']) })
  const fork = { id: 77, path: 'acme/forks/web' }
  setItem('/projects/42/merge_requests/7', { head_pipeline: { id: 400, status: 'failed', sha: 'a1b2c3d4e5f6a7b8' } })
  await gitlabHook(app, 'Pipeline Hook', pipeline(400, 'failed', { project: fork, target: 42 }))
  const root = await mergeRequestRoot(app)
  api['/projects/42'] = { ...(api['/projects/42'] as object), path_with_namespace: 'acme/hiring/web' }
  await gitlabHook(app, 'Pipeline Hook', pipeline(401, 'failed', { project: fork, target: 42 }))
  await eventually(async () => (await gitlabMetrics(app)).includes('reason="excluded_path"} 1') || undefined)
  assert.equal((await thread(app, root.id)).replies.length, 1)
})
