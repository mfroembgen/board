import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, timingSafeEqual } from 'node:crypto'
import { GitLabAdapter } from '@chat-adapter/gitlab'
import type { MessageView } from '@vercel/board'
import type { LocalBackend } from '@vercel/board/backend-local'
import type { ExternalAuthor, ReceivedEvent, SyncFn, SyncIn, SyncOverrides, SyncProvider, SyncRoot } from '@vercel/board/sync'
import { chatSdk, type ChatSdkEvent } from '@vercel/board/sync-chat-sdk'
import { ConsoleLogger } from 'chat'
import { segment } from './channels.ts'
import type { DropReason, Drops } from './drops.ts'
import { gitlabInbox, type GitLabDelivery } from './gitlab-inbox.ts'

export type GitLabSync = {
  token: string
  webhookSecret: string
  apiUrl: string
  botUserId?: number
  excludedPaths?: string[]
}

type PlatformEvent = ReceivedEvent['event']
type Lifecycle = Extract<PlatformEvent, { kind: 'lifecycle' }>
type Kind = 'mr' | 'issue'
type Change = Omit<Lifecycle, 'kind' | 'channel' | 'thread' | 'author'> & {
  kind: Kind
  iid: number
  project: number
}
type Pipeline = { id: number; status: string; sha: string; url: string }
type ImportPatch = Pick<SyncOverrides, 'labels' | 'unset' | 'text'>
type ImportPlan = { event: PlatformEvent; channel: string; patch?: ImportPatch; root?: SyncRoot }

type GitLabBoard = {
  url: string
  dir: string | { memory: true }
  receive: Parameters<LocalBackend['bind']>[0]['receive']
  hasThread(thread: string): Promise<boolean>
  threadRoot(message: string): Promise<MessageView>
}

type User = {
  id?: number
  username?: string
  name?: string
  avatar_url?: string | null
  bot?: boolean
}
type ProjectRef = { id?: number; path_with_namespace?: string }
type Hook = {
  user?: User
  project_id?: number
  project?: ProjectRef & { web_url?: string }
  object_attributes?: {
    id?: number
    iid?: number
    title?: string
    url?: string
    action?: string
    state?: string
    oldrev?: string
    status?: string
    sha?: string
    source?: ProjectRef
    target?: ProjectRef
    source_project_id?: number
    target_project_id?: number
  } & Visibility
  changes?: Record<string, unknown>
  issue?: { iid?: number; confidential?: boolean | number }
  note?: Visibility
  event_type?: string
  merge_request?: {
    iid?: number
    url?: string
    state?: string
    source_project_id?: number
    target_project_id?: number
    source?: ProjectRef
    target?: ProjectRef
  }
  source_pipeline?: { project?: ProjectRef }
}
type Visibility = { confidential?: boolean | number; internal?: boolean }
type Noteable = {
  iid: number
  title: string
  web_url: string
  state: string
  draft?: boolean
  confidential?: boolean
  sha?: string
  references?: { full?: string }
  head_pipeline?: { id?: number; status?: string; sha?: string } | null
  author: User
}

const INBOX_LOOKUP_TIMEOUT_MS = 10_000
const MAX_WEBHOOK_BYTES = 1024 * 1024
const SYNC_KEY = 'gitlab'

function lookupDeadline() {
  const expiresAt = performance.now() + INBOX_LOOKUP_TIMEOUT_MS
  const signal = AbortSignal.timeout(INBOX_LOOKUP_TIMEOUT_MS)
  return {
    signal,
    check() {
      if (signal.aborted || performance.now() >= expiresAt) throw new Error('GitLab lookup deadline expired')
    },
  }
}

const PIPELINE_FAILED = ['failed', 'canceled']
const APPROVAL_EVENTS = ['mr.approval', 'mr.approved', 'mr.unapproved']
const GITLAB_CI: ExternalAuthor = { id: 'gitlab:user:gitlab-ci', handle: 'gitlab-ci', name: 'GitLab CI', avatar: null, isBot: true }

export function gitlabChannel(path: string): string {
  const parts = path.split('/')
  return `gitlab/${segment(parts.length > 2 ? parts[1]! : parts[0]!)}`
}

export const pipelineLabel = (project: number | string, iid: number | string) => `ci.${project}-${iid}.pipeline`

const ciPrefix = (project: number, iid: number) => `ci.${project}-${iid}.`
const native = (key: string, id: string) => id.slice(key.length + 1)
const noteableThread = (thread: string) => thread.split(':').slice(0, 3).join(':')

const BOT_USERNAME = /^(project|group)_\d+_bot(_|$)/

function authorOf(user: User | undefined): ExternalAuthor {
  const handle = user?.username ?? 'someone'
  const isBot = user?.bot === true || BOT_USERNAME.test(handle)
  return { id: `gitlab:user:${user?.id ?? handle}`, handle, name: user?.name || handle, avatar: user?.avatar_url ?? null, isBot }
}

function mergeRequestState(item: Noteable): string {
  if (item.state === 'merged' || item.state === 'closed') return item.state
  return item.draft ? 'draft' : 'open'
}

function headFailure(project: number | string, item: Noteable): Record<string, string> {
  const head = item.head_pipeline
  if (!head || head.sha !== item.sha || !PIPELINE_FAILED.includes(head.status ?? '')) return {}
  return { [pipelineLabel(project, item.iid)]: head.status! }
}

function rootOf(project: number | string, kind: Kind, item: Noteable): Omit<SyncRoot, 'raw'> {
  const author = authorOf(item.author)
  if (kind === 'mr') {
    const labels = { mr: item.references?.full ?? '', state: mergeRequestState(item), ...(item.sha ? { head: item.sha } : {}), ...headFailure(project, item) }
    return { text: `MR !${item.iid}: ${item.title}\n${item.web_url}`, labels, author }
  }
  const labels = { issue: item.references?.full ?? '', state: item.state === 'closed' ? 'closed' : 'open' }
  return { text: `Issue #${item.iid}: ${item.title}\n${item.web_url}`, labels, author }
}

function mergeRequestChanges(hook: Hook, project: number): Change | null {
  const mr = hook.object_attributes!
  const who = hook.user?.username ?? 'someone'
  const base = { kind: 'mr' as const, iid: mr.iid!, project, title: `MR !${mr.iid}: ${mr.title}`, url: mr.url ?? null, labels: {}, unset: [], reply: null, createRoot: true }
  switch (mr.action) {
    case 'open':
      return { ...base, type: 'mr.opened' }
    case 'reopen':
      return { ...base, type: 'mr.reopened', reply: `reopened by ${who}` }
    case 'close':
      return { ...base, type: 'mr.closed', reply: `closed by ${who}` }
    case 'merge':
      return { ...base, type: 'mr.merged', reply: `merged by ${who}` }
    case 'approval':
      return { ...base, type: 'mr.approval', reply: `approved by ${who}` }
    case 'approved':
      return { ...base, type: 'mr.approved', labels: { review: 'approved' }, reply: `approved by ${who}` }
    case 'unapproval':
    case 'unapproved':
      return { ...base, type: 'mr.unapproved', unset: ['review'], createRoot: mr.state === 'opened' }
    case 'update':
      return mergeRequestUpdates(hook, base)
    default:
      return null
  }
}

function mergeRequestUpdates(hook: Hook, base: Omit<Change, 'type'>): Change | null {
  const changes = hook.changes ?? {}
  const retitled = Boolean(changes.title)
  const draft = 'draft' in changes || 'work_in_progress' in changes
  const synchronized = Boolean(hook.object_attributes?.oldrev)
  if (!retitled && !draft && !synchronized) return null
  const type = synchronized ? 'mr.synchronized' : retitled ? 'mr.edited' : 'mr.state'
  return {
    ...base, type, retitled,
    createRoot: hook.object_attributes?.state === 'opened',
    ...(synchronized ? { owns: [ciPrefix(base.project, base.iid)] } : {}),
  }
}

function issueChanges(hook: Hook, project: number): Change | null {
  const issue = hook.object_attributes!
  const who = hook.user?.username ?? 'someone'
  const base = { kind: 'issue' as const, iid: issue.iid!, project, title: `Issue #${issue.iid}: ${issue.title}`, url: issue.url ?? null, labels: {}, unset: [], reply: null, createRoot: true }
  switch (issue.action) {
    case 'open':
      return { ...base, type: 'issue.opened' }
    case 'reopen':
      return { ...base, type: 'issue.reopened', reply: `reopened by ${who}` }
    case 'close':
      return { ...base, type: 'issue.closed', reply: `closed by ${who}` }
    case 'update':
      return hook.changes?.title ? { ...base, type: 'issue.edited', retitled: true, createRoot: issue.state === 'opened' } : null
    default:
      return null
  }
}

function pipelineChanges(hook: Hook, project: number): Change | null {
  const iid = hook.merge_request?.iid
  const status = hook.object_attributes?.status ?? ''
  if (!iid || (status !== 'success' && !PIPELINE_FAILED.includes(status))) return null
  const target = hook.merge_request?.target_project_id ?? project
  const key = pipelineLabel(target, iid)
  const failed = status !== 'success'
  return {
    kind: 'mr',
    iid,
    project: target,
    type: failed ? 'ci.failed' : 'ci.passed',
    title: `MR !${iid}`,
    url: hook.merge_request?.url ?? null,
    labels: failed ? { [key]: status } : {},
    unset: failed ? [] : [key],
    reply: failed ? `pipeline ${status}` : null,
    createRoot: hook.merge_request?.state === 'opened',
  }
}

function pipelineOf(hook: Hook): Pipeline {
  const pipeline = hook.object_attributes ?? {}
  return { id: pipeline.id ?? 0, status: pipeline.status ?? '', sha: pipeline.sha ?? '', url: pipeline.url ?? `${hook.project?.web_url}/-/pipelines/${pipeline.id}` }
}

const HOOKS = new Map<string, (hook: Hook, project: number) => Change | null>([
  ['Merge Request Hook', mergeRequestChanges],
  ['Issue Hook', issueChanges],
  ['Pipeline Hook', pipelineChanges],
])

function parsed(body: string): Hook | null {
  try {
    const hook = JSON.parse(body) as unknown
    return hook && typeof hook === 'object' ? (hook as Hook) : null
  } catch {
    return null
  }
}

function lifecycleEvent(key: string, delivery: GitLabDelivery, hook: Hook): ReceivedEvent | null {
  const changeOf = HOOKS.get(delivery.event)
  const project = hook.project?.id
  if (!changeOf || !hook.object_attributes || typeof project !== 'number') return null
  const change = changeOf(hook, project)
  if (!change) return null
  const { kind, iid, project: target, ...fields } = change
  const pipeline = delivery.event === 'Pipeline Hook'
  const author = pipeline ? GITLAB_CI : authorOf(hook.user)
  return {
    event: { kind: 'lifecycle', channel: `${key}:${target}`, thread: `${key}:${target}:${kind}:${iid}`, author, ...fields },
    raw: null,
    dedupe: `lifecycle:${delivery.id}`,
  }
}

function namedProjects(hook: Hook) {
  const { project, object_attributes: attributes, merge_request: mergeRequest, source_pipeline: sourcePipeline } = hook
  const refs: [ProjectRef | undefined, number | undefined][] = [
    [project, hook.project_id],
    [attributes?.source, attributes?.source_project_id],
    [attributes?.target, attributes?.target_project_id],
    [mergeRequest?.source, mergeRequest?.source_project_id],
    [mergeRequest?.target, mergeRequest?.target_project_id],
    [sourcePipeline?.project, undefined],
  ]
  const projects = new Set<string>()
  const paths = new Map<string, boolean>()
  let unresolvable = false
  for (const [ref, relatedId] of refs) {
    if (typeof ref?.id === 'number') projects.add(String(ref.id))
    if (typeof relatedId === 'number') projects.add(String(relatedId))
    const path = ref?.path_with_namespace
    const hasId = typeof ref?.id === 'number' || typeof relatedId === 'number'
    if (typeof path === 'string' && path) paths.set(path, paths.get(path) === true || hasId)
    else if (ref != null && !hasId) unresolvable = true
  }
  for (const [path, hasId] of paths) {
    if (!hasId) projects.add(path)
  }
  return { projects, paths, unresolvable }
}

function isUnreadable(error: unknown): boolean {
  if (!(error instanceof Error) || !('code' in error)) return false
  return error.code === 'NOT_FOUND' || error.code === 'PERMISSION_DENIED'
}

function unreadable(error: unknown): null {
  if (isUnreadable(error)) return null
  throw error
}

function sameSecret(expected: string, given: string | null): boolean {
  if (!given) return false
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(expected), digest(given))
}

const withoutQuickActions = (markdown: string) => markdown.replace(/^(\s*)\//gm, '$1\\/')

const isPrivate = (value: Visibility | undefined) => value?.internal === true || value?.confidential === true || value?.confidential === 1

async function webhookBody(request: Request): Promise<Buffer | null> {
  if (Number(request.headers.get('content-length')) > MAX_WEBHOOK_BYTES) return null
  if (!request.body) return Buffer.alloc(0)
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return Buffer.concat(chunks, length)
      length += chunk.value.byteLength
      if (length > MAX_WEBHOOK_BYTES) {
        void reader.cancel().catch(() => {})
        return null
      }
      chunks.push(chunk.value)
    }
  } finally {
    reader.releaseLock()
  }
}

function deliveryId(headers: Headers, event: string, body: Buffer): string {
  const id = headers.get('webhook-id') || headers.get('idempotency-key')
  if (id) return id
  const bodyDigest = createHash('sha256').update(body).digest('base64url')
  const uuid = headers.get('x-gitlab-event-uuid')
  return createHash('sha256').update(JSON.stringify([uuid, event, bodyDigest])).digest('base64url')
}

function boardEventId(dedupe: string): string {
  const input = JSON.stringify(['board-inbox', SYNC_KEY, dedupe])
  const digest = createHash('sha256').update(input).digest()
  digest[6] = (digest[6]! & 15) | 128
  digest[8] = (digest[8]! & 63) | 128
  const hex = digest.toString('hex', 0, 16)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

class GitLabClient extends GitLabAdapter {
  readonly deadline = new AsyncLocalStorage<ReturnType<typeof lookupDeadline>>()
  private readonly drops: Drops

  constructor(config: ConstructorParameters<typeof GitLabAdapter>[0], drops: Drops) {
    super(config)
    this.drops = drops
  }

  override async initialize(chat: Parameters<GitLabAdapter['initialize']>[0]): Promise<void> {
    this.chat = chat
  }

  override handleWebhook(request: Request, options?: Parameters<GitLabAdapter['handleWebhook']>[1]) {
    return super.handleWebhook(request, { ...options, deduplicate: false })
  }

  noteMarkdown(body: string): string {
    const { formatted, text } = this.formatConverter.parseIncoming(body)
    try {
      return this.renderFormatted(formatted) || text
    } catch {
      return text
    }
  }

  protected override async ensureBotIdentity(): Promise<boolean> {
    if (this._botUserId !== null) return true
    const user = await this.request<User>('GET', '/user').catch(unreadable)
    if (user === null) {
      this.drops.record('gitlab', 'bot_identity_unavailable')
      return false
    }
    if (typeof user.id !== 'number') throw new Error('GitLab returned no bot user ID')
    this._botUserId = user.id
    if (!this.hasExplicitUserName && user.username) this._userName = user.username
    return true
  }

  override async request<T>(method: string, path: string, options?: Parameters<GitLabAdapter['request']>[2]): Promise<T> {
    const deadline = this.deadline.getStore()
    if (!deadline) return super.request<T>(method, path, options)
    deadline.check()
    const signal = options?.signal ? AbortSignal.any([deadline.signal, options.signal]) : deadline.signal
    try {
      return await super.request<T>(method, path, { ...options, signal })
    } catch (error) {
      if (isUnreadable(error)) throw error
      throw new Error(`GitLab lookup failed: ${method} ${path}`)
    } finally {
      deadline.check()
    }
  }
}

export function gitlab(options: GitLabSync, drops: Drops, board: GitLabBoard): SyncProvider {
  const adapter = new GitLabClient({
    token: options.token,
    webhookSecret: options.webhookSecret,
    webhookSigningToken: '',
    apiUrl: options.apiUrl,
    logger: new ConsoleLogger('silent'),
    ...(options.botUserId ? { botUserId: options.botUserId } : {}),
  }, drops)
  const importing = new AsyncLocalStorage<ImportPlan & { missingTarget: boolean }>()
  const excludedPaths = (options.excludedPaths ?? []).map((path) => path.toLowerCase())
  const checkExclusions = excludedPaths.length > 0
  drops.exclusions('gitlab', excludedPaths)
  const excludedBy = (path: string) => {
    const lower = path.toLowerCase()
    return excludedPaths.find((prefix) => lower === prefix || lower.startsWith(`${prefix}/`))
  }
  const pathOf = async (project: string) => {
    const { path_with_namespace: path } = await adapter.request<ProjectRef>('GET', `/projects/${encodeURIComponent(project)}`)
    return typeof path === 'string' && path ? path : null
  }
  const inboxPathOf = (project: string) => pathOf(project).catch(unreadable)
  const exclusion = async (project: string, path: string, named: ReturnType<typeof namedProjects>): Promise<[DropReason, string?] | null> => {
    if (!checkExclusions) return null
    if (named.unresolvable) return ['unreadable_project']
    const targetPrefix = excludedBy(path)
    if (targetPrefix) return ['excluded_path', targetPrefix]
    for (const ref of named.projects) {
      if (ref === project || ref === path) continue
      const currentPath = await inboxPathOf(ref)
      if (currentPath === null) return ['unreadable_project']
      const prefix = excludedBy(currentPath)
      if (prefix) return ['excluded_path', prefix]
    }
    for (const webhookPath of named.paths.keys()) {
      const prefix = excludedBy(webhookPath)
      if (prefix) return ['excluded_path', prefix]
    }
    return null
  }
  const itemPath = (project: string, kind: Kind, iid: string) =>
    `/projects/${project}/${kind === 'mr' ? 'merge_requests' : 'issues'}/${iid}`
  const noteableOf = (project: string, kind: Kind, iid: string) => adapter.request<Noteable>('GET', itemPath(project, kind, iid))

  const approvedOf = async (project: string, iid: string) =>
    (await adapter.request<{ approved?: boolean }>('GET', `/projects/${project}/merge_requests/${iid}/approvals`)).approved === true

  const requiredItem = async <T>(lookup: Promise<T>): Promise<T | null> => {
    const value = await lookup.catch(unreadable)
    if (value === null) drops.record('gitlab', 'unreadable_item')
    return value
  }

  const reconciled = async (event: Lifecycle, project: string, kind: Kind, item: Noteable, pipeline: Pipeline | null): Promise<ImportPatch | null> => {
    const current = rootOf(project, kind, item)
    const labels = { ...event.labels, state: current.labels.state!, ...(kind === 'mr' && item.sha ? { head: item.sha } : {}) }
    const title = event.retitled ? { text: current.text } : {}
    if (event.type === 'mr.synchronized') return { ...title, labels: { ...labels, ...headFailure(project, item) } }
    if (APPROVAL_EVENTS.includes(event.type)) {
      const approved = await requiredItem(approvedOf(project, String(item.iid)))
      if (approved === null) return null
      const { review: _, ...rest } = labels as Record<string, string>
      if (approved) return { labels: { ...rest, review: 'approved' } }
      return { labels: rest, unset: ['review'] }
    }
    if (!event.type.startsWith('ci.')) return { ...title, labels }
    const head = item.head_pipeline
    if (!pipeline || head?.id !== pipeline.id || head.status !== pipeline.status) return null
    if (event.type === 'ci.passed') return { labels }
    return { labels, text: `pipeline ${pipeline.status} on ${item.references?.full ?? `!${item.iid}`} at ${pipeline.sha.slice(0, 8)}: ${pipeline.url}` }
  }

  const rootWithApproval = async (project: string, kind: Kind, item: Noteable): Promise<SyncRoot | null> => {
    const root = { ...rootOf(project, kind, item), raw: null }
    if (kind === 'issue') return root
    const approved = await requiredItem(approvedOf(project, String(item.iid)))
    if (approved === null) return null
    return approved ? { ...root, labels: { ...root.labels, review: 'approved' } } : root
  }

  const plan = async (event: PlatformEvent, named: ReturnType<typeof namedProjects>, pipeline: Pipeline | null): Promise<ImportPlan | null> => {
    const [project, kind, iid] = native(SYNC_KEY, event.thread).split(':') as [string, Kind, string]
    if (!/^\d+$/.test(project) || !/^\d+$/.test(iid) || (kind !== 'mr' && kind !== 'issue')) return null
    const path = await inboxPathOf(project)
    if (path === null) {
      drops.record('gitlab', 'unreadable_project')
      return null
    }
    const dropped = await exclusion(project, path, named)
    if (dropped) {
      drops.record('gitlab', ...dropped)
      return null
    }

    const item = await requiredItem(noteableOf(project, kind, iid))
    if (item === null) return null
    if (isPrivate(item)) {
      drops.record('gitlab', 'confidential')
      return null
    }
    const channel = gitlabChannel(path)
    if (event.kind === 'lifecycle') {
      const patch = await reconciled(event, project, kind, item, pipeline)
      return patch ? { event, channel, patch, root: { ...rootOf(project, kind, item), raw: null } } : null
    }
    if (!/^\d+$/.test(event.message)) return null
    const notePath = `${itemPath(project, kind, iid)}/notes/${event.message}`
    const note = await requiredItem(adapter.request<Visibility & { body?: string }>('GET', notePath))
    if (note === null) return null
    if (isPrivate(note)) {
      drops.record('gitlab', 'confidential')
      return null
    }
    if (event.kind !== 'message') return { event, channel }
    if (typeof note.body !== 'string') throw new Error('GitLab note has no body')
    const text = adapter.noteMarkdown(note.body)
    const root = await board.hasThread(event.thread) ? { ...rootOf(project, kind, item), raw: null } : await rootWithApproval(project, kind, item)
    return root ? { event: { ...event, text }, channel, root } : null
  }

  const inbound = async (sync: SyncIn<ChatSdkEvent<'gitlab'>>) => {
    const active = importing.getStore()
    if (!active) return drops.record('gitlab', 'legacy_unverified')
    const { channel, patch, root } = active
    if (root) await sync.import(channel, { ...patch, root: () => ({ text: root.text, labels: root.labels }) })
    else if ((await sync.import()).message === null) {
      active.missingTarget = true
      drops.record('gitlab', 'missing_target')
    }
  }

  const sync: SyncFn<ChatSdkEvent<'gitlab'>> = async (sync) => {
    if (sync.direction === 'in') return inbound(sync)
    if (sync.target === null) return
    const thread = noteableThread(native(sync.key, sync.target))
    const root = await board.threadRoot(sync.message.id)
    if (root.from !== sync.key || root.origin?.thread !== `${sync.key}:${thread}`) return drops.record('gitlab', 'unimported_target')
    if (checkExclusions) {
      const path = await pathOf(thread.split(':')[0]!)
      if (path === null) throw new Error('GitLab project has no path')
      const prefix = excludedBy(path)
      if (prefix) return drops.record('gitlab', 'excluded_target', prefix)
    }
    return sync.deliver()
  }

  const provider = chatSdk({ adapter, platform: 'gitlab', groupThread: noteableThread }, sync)
  provider.fetchRoot = async () => importing.getStore()?.root ?? null
  const receive = provider.receive.bind(provider)
  const apply = async (plan: ImportPlan, dedupe: string) => {
    const meta = { id: boardEventId(dedupe), attempt: 1, signal: new AbortController().signal }
    const active = { ...plan, missingTarget: false }
    await importing.run(active, () => board.receive(SYNC_KEY, { event: plan.event, raw: null }, meta))
    return !active.missingTarget
  }

  const applyEvent = async (active: ImportPlan, dedupe: string) => {
    const { event } = active
    const text = active.patch?.text
    if (event.kind !== 'lifecycle' || !event.retitled || text === undefined) return apply(active, dedupe)
    const title = { ...event, labels: {}, unset: [], owns: [], reply: null, createRoot: false }
    await apply({ ...active, event: title, patch: { text } }, `title:${dedupe}`)
    return apply({ ...active, event: { ...event, retitled: false } }, dedupe)
  }

  const inbox = gitlabInbox(board.dir, async (delivery, once) => {
    const hook = parsed(delivery.body)
    if (!hook) return
    const visibility = [hook.issue, hook.object_attributes, hook.note]
    if (hook.event_type === 'confidential_note' || visibility.some(isPrivate)) {
      return drops.record('gitlab', 'confidential')
    }
    const named = namedProjects(hook)
    const deadline = lookupDeadline()
    const pipeline = delivery.event === 'Pipeline Hook' ? pipelineOf(hook) : null
    const importEvent = ({ event, dedupe }: ReceivedEvent) => once(dedupe, async () => {
      const active = await plan(event, named, pipeline)
      deadline.check()
      if (!active) return false
      return adapter.deadline.exit(() => applyEvent(active, dedupe))
    })
    await adapter.deadline.run(deadline, async () => {
      const lifecycle = lifecycleEvent(SYNC_KEY, delivery, hook)
      if (lifecycle) return importEvent(lifecycle)
      if (delivery.event !== 'Note Hook' && delivery.event !== 'Emoji Hook') return
      const headers = { 'x-gitlab-event': delivery.event, 'x-gitlab-token': options.webhookSecret }
      const request = new Request(board.url, { method: 'POST', headers, body: delivery.body })
      const events: ReceivedEvent[] = []
      const response = await receive(SYNC_KEY, request, async (event) => { events.push(event) })
      if (!response.ok) throw new Error('Board could not expand a GitLab delivery')
      for (const event of events) await importEvent(event)
    })
  }, () => drops.record('gitlab', 'retry_exhausted'))
  drops.gitlabInboxAge(inbox.oldestAgeSeconds)

  provider.receive = async (_key, request) => {
    if (!sameSecret(options.webhookSecret, request.headers.get('x-gitlab-token'))) {
      drops.record('gitlab', 'unsigned')
      return new Response('Invalid signature', { status: 401 })
    }
    const body = await webhookBody(request)
    if (body === null) return new Response('GitLab webhook exceeds the body limit', { status: 413 })
    const event = request.headers.get('x-gitlab-event') ?? ''
    const id = deliveryId(request.headers, event, body)
    if (!inbox.enqueue({ id, event, body: body.toString('utf8') })) return new Response('GitLab inbox is full', { status: 503 })
    return new Response('ok')
  }
  const post = provider.post.bind(provider)
  provider.post = (target, kind, body) => post(target, kind, { ...body, markdown: withoutQuickActions(body.markdown) })
  const edit = provider.edit.bind(provider)
  provider.edit = (thread, message, body) => edit(thread, message, { ...body, markdown: withoutQuickActions(body.markdown) })
  return provider
}
