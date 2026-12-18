import { createHash, timingSafeEqual } from 'node:crypto'
import { createGitLabAdapter, type GitLabAdapter } from '@chat-adapter/gitlab'
import { DroppedError, type MessageView } from '@vercel/board'
import type { ResolveIdentities } from '@vercel/board/backend-local'
import type { ExternalAuthor, Receive, ReceivedEvent, SyncFn, SyncOverrides, SyncRoot } from '@vercel/board/sync'
import { chatSdk, type ChatSdkEvent } from '@vercel/board/sync-chat-sdk'
import { segment } from './channels.ts'
import { GITLAB_USERNAME } from './directory.ts'
import type { DropReason, Drops } from './drops.ts'

export type GitLabSync = {
  token: string
  webhookSecret: string
  apiUrl: string
  botUserId?: number
  excludedPaths?: string[]
}

type Lifecycle = Extract<ReceivedEvent['event'], { kind: 'lifecycle' }>
type Kind = 'mr' | 'issue'
type Change = Omit<Lifecycle, 'kind' | 'channel' | 'thread' | 'author'> & { kind: Kind; iid: number; project: number }
type Pipeline = { id: number; status: string; sha: string; url: string }
type Kept = { pipeline?: Pipeline; projectIds?: number[] } | null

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
  }
  changes?: Record<string, unknown>
  issue?: { iid?: number }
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
type Approvals = { approved?: boolean; approvals_left?: number; approved_by?: { user: User; approved_at: string }[] }
type Noteable = {
  iid: number
  title: string
  web_url: string
  state: string
  draft?: boolean
  reviewers?: User[]
  confidential?: boolean
  sha?: string
  references?: { full?: string }
  head_pipeline?: { id?: number; status?: string; sha?: string } | null
  author: User
}

const PIPELINE_FAILED = ['failed', 'canceled']
const APPROVAL_EVENTS = ['mr.approval', 'mr.approved', 'mr.unapproved']
const GITLAB_CI: ExternalAuthor = { id: 'gitlab:user:gitlab-ci', handle: 'gitlab-ci', name: 'GitLab CI', avatar: null, isBot: true }

export function gitlabChannel(path: string): string {
  const projectPath = path.slice(path.indexOf('/') + 1)
  return `gitlab/${projectPath.split('/').map(segment).join('/')}`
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

function reviewersOf({ reviewers = [] }: Noteable): string {
  const names: string[] = []
  const count = reviewers.length + ' reviewers'
  for (const { username } of reviewers) {
    if (!username || !GITLAB_USERNAME.test(username)) return count
    names.push('@' + username)
  }
  const label = names.join(', ')
  return label.length <= 256 ? label : count
}

function headFailure(project: number | string, item: Noteable): Record<string, string> {
  const head = item.head_pipeline
  if (!head || head.sha !== item.sha || !PIPELINE_FAILED.includes(head.status ?? '')) return {}
  return { [pipelineLabel(project, item.iid)]: head.status! }
}

const authorLabel = (item: Noteable): Record<string, string> =>
  item.author?.username ? { author: item.author.username.toLowerCase() } : {}

function rootOf(project: number | string, kind: Kind, item: Noteable): Omit<SyncRoot, 'raw'> {
  const author = authorOf(item.author)
  if (kind === 'mr') {
    const reviewers = reviewersOf(item)
    const labels = {
      mr: item.references?.full ?? '', ...authorLabel(item), state: mergeRequestState(item),
      ...(item.sha ? { head: item.sha } : {}),
      ...(reviewers ? { reviewers } : {}),
      ...headFailure(project, item),
    }
    return { text: `MR !${item.iid}: ${item.title}\n${item.web_url}`, labels, author }
  }
  const labels = { issue: item.references?.full ?? '', ...authorLabel(item), state: item.state === 'closed' ? 'closed' : 'open' }
  return { text: `Issue #${item.iid}: ${item.title}\n${item.web_url}`, labels, author }
}

function mergeRequestChanges(hook: Hook, project: number): Change[] {
  const mr = hook.object_attributes!
  const who = hook.user?.username ?? 'someone'
  const base = { kind: 'mr' as const, iid: mr.iid!, project, title: `MR !${mr.iid}: ${mr.title}`, url: mr.url ?? null, labels: {}, unset: [], reply: null, createRoot: true }
  switch (mr.action) {
    case 'open':
      return [{ ...base, type: 'mr.opened' }]
    case 'reopen':
      return [{ ...base, type: 'mr.reopened', reply: `reopened by ${who}` }]
    case 'close':
      return [{ ...base, type: 'mr.closed', reply: `closed by ${who}` }]
    case 'merge':
      return [{ ...base, type: 'mr.merged', reply: `merged by ${who}` }]
    case 'approval':
      return [{ ...base, type: 'mr.approval', reply: `approved by ${who}` }]
    case 'approved':
      return [{ ...base, type: 'mr.approved', labels: { review: 'approved' }, reply: `approved by ${who}` }]
    case 'unapproval':
    case 'unapproved':
      return [{ ...base, type: 'mr.unapproved', unset: ['review'], createRoot: mr.state === 'opened' }]
    case 'update':
      return mergeRequestUpdates(hook, base)
    default:
      return []
  }
}

function mergeRequestUpdates(hook: Hook, base: Omit<Change, 'type'>): Change[] {
  const changes = hook.changes ?? {}
  const createRoot = hook.object_attributes?.state === 'opened'
  const updates: Change[] = []
  if (changes.title) updates.push({ ...base, type: 'mr.edited', retitled: true, createRoot })
  if ('draft' in changes || 'work_in_progress' in changes || 'reviewers' in changes || 'reviewer_ids' in changes) updates.push({ ...base, type: 'mr.state', createRoot })
  if (hook.object_attributes?.oldrev) updates.push({ ...base, type: 'mr.synchronized', owns: [ciPrefix(base.project, base.iid)], createRoot })
  return updates
}

function issueChanges(hook: Hook, project: number): Change[] {
  const issue = hook.object_attributes!
  const who = hook.user?.username ?? 'someone'
  const base = { kind: 'issue' as const, iid: issue.iid!, project, title: `Issue #${issue.iid}: ${issue.title}`, url: issue.url ?? null, labels: {}, unset: [], reply: null, createRoot: true }
  switch (issue.action) {
    case 'open':
      return [{ ...base, type: 'issue.opened' }]
    case 'reopen':
      return [{ ...base, type: 'issue.reopened', reply: `reopened by ${who}` }]
    case 'close':
      return [{ ...base, type: 'issue.closed', reply: `closed by ${who}` }]
    case 'update':
      return hook.changes?.title ? [{ ...base, type: 'issue.edited', retitled: true, createRoot: issue.state === 'opened' }] : []
    default:
      return []
  }
}

function pipelineChanges(hook: Hook, project: number): Change[] {
  const iid = hook.merge_request?.iid
  const status = hook.object_attributes?.status ?? ''
  if (!iid || (status !== 'success' && !PIPELINE_FAILED.includes(status))) return []
  const target = hook.merge_request?.target_project_id ?? project
  const key = pipelineLabel(target, iid)
  const failed = status !== 'success'
  return [{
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
  }]
}

function pipelineOf(hook: Hook): Pipeline {
  const pipeline = hook.object_attributes ?? {}
  return { id: pipeline.id ?? 0, status: pipeline.status ?? '', sha: pipeline.sha ?? '', url: pipeline.url ?? `${hook.project?.web_url}/-/pipelines/${pipeline.id}` }
}

const HOOKS = new Map<string, (hook: Hook, project: number) => Change[]>([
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

export function lifecycleEvents(key: string, headers: Headers, body: string): ReceivedEvent[] {
  const event = headers.get('x-gitlab-event') ?? ''
  const changesOf = HOOKS.get(event)
  const hook = changesOf ? parsed(body) : null
  const project = hook?.project?.id
  if (!changesOf || !hook?.object_attributes || typeof project !== 'number') return []
  const delivery = headers.get('idempotency-key') ?? headers.get('x-gitlab-event-uuid') ?? createHash('sha256').update(body).digest('base64url')
  const author = event === 'Pipeline Hook' ? GITLAB_CI : authorOf(hook.user)
  const kept: Kept = event === 'Pipeline Hook' ? { pipeline: pipelineOf(hook) } : null
  return changesOf(hook, project).map(({ kind, iid, project: target, ...change }, index) => ({
    event: { kind: 'lifecycle', channel: `${key}:${target}`, thread: `${key}:${target}:${kind}:${iid}`, author, ...change },
    raw: kept,
    dedupe: `lifecycle:${delivery}:${index}`,
  }))
}

function namedProjects(hook: Hook): { paths: string[]; ids: number[] } {
  const { project, object_attributes: attributes, merge_request: mergeRequest, source_pipeline: sourcePipeline } = hook
  const refs = [
    project,
    attributes?.source,
    attributes?.target,
    mergeRequest?.source,
    mergeRequest?.target,
    sourcePipeline?.project,
  ]
  const ids = [
    ...refs.map((ref) => ref?.id),
    hook.project_id,
    attributes?.source_project_id,
    attributes?.target_project_id,
    mergeRequest?.source_project_id,
    mergeRequest?.target_project_id,
  ]
  return {
    paths: refs.flatMap((ref) => (typeof ref?.path_with_namespace === 'string' ? [ref.path_with_namespace] : [])),
    ids: [...new Set(ids.filter((id): id is number => typeof id === 'number'))],
  }
}

function unreadable(error: unknown): null {
  if (!(error instanceof Error) || !('code' in error)) throw error
  if (error.code === 'NOT_FOUND' || error.code === 'PERMISSION_DENIED') return null
  throw error
}

function sameSecret(expected: string, given: string | null): boolean {
  if (!given) return false
  const digest = (value: string) => createHash('sha256').update(value).digest()
  return timingSafeEqual(digest(expected), digest(given))
}

const withoutQuickActions = (markdown: string) => markdown.replace(/^(\s*)\//gm, '$1\\/')

export const escapeMarkdown = (text: string) => text.replace(/[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/g, '\\$&')

const keptOnly = (emit: Receive, projectIds: number[] = []): Receive => (received) => {
  const kept = received.event.kind === 'lifecycle' ? (received.raw as Kept) : null
  return emit({ ...received, raw: { ...kept, projectIds } })
}

export function gitlabBase(apiUrl: string) {
  const api = new URL(apiUrl)
  return api.origin + api.pathname.replace(/\/api\/v4\/?$/, '')
}

export function gitlab(
  options: GitLabSync,
  drops: Drops,
  threadRoot: (message: string) => Promise<MessageView>,
  resolveIdentities?: ResolveIdentities,
) {
  const adapter: GitLabAdapter = createGitLabAdapter({
    token: options.token,
    webhookSecret: options.webhookSecret,
    webhookSigningToken: '',
    apiUrl: options.apiUrl,
    ...(options.botUserId ? { botUserId: options.botUserId } : {}),
  })
  const profileBase = gitlabBase(options.apiUrl)
  const excludedPaths = (options.excludedPaths ?? []).map((path) => path.toLowerCase())
  const checkExclusions = excludedPaths.length > 0
  drops.exclusions('gitlab', excludedPaths)
  const excludedBy = (path: string) => {
    const lower = path.toLowerCase()
    return excludedPaths.find((prefix) => lower === prefix || lower.startsWith(`${prefix}/`))
  }
  const pathOf = async (project: number | string) => {
    const info = await adapter.fetchChannelInfo(`gitlab:${project}`)
    if (!info.name) throw new Error(`GitLab project ${project} has no path`)
    return info.name
  }
  const inboxPathOf = (project: number | string) => pathOf(project).catch(unreadable)
  const exclusion = async (
    { paths, ids }: ReturnType<typeof namedProjects>,
    lookupPath: (id: number) => Promise<string | null>,
  ): Promise<[DropReason, string?] | null> => {
    if (!checkExclusions) return null
    for (const path of paths) {
      const prefix = excludedBy(path)
      if (prefix) return ['excluded_path', prefix]
    }
    for (const id of ids) {
      const path = await lookupPath(id)
      if (path === null) return ['unreadable_project']
      const prefix = excludedBy(path)
      if (prefix) return ['excluded_path', prefix]
    }
    return null
  }
  const noteableOf = (project: string, kind: string, iid: string) =>
    adapter.request<Noteable>('GET', `/projects/${project}/${kind === 'mr' ? 'merge_requests' : 'issues'}/${iid}`)

  const approvalsOf = async (project: string, iid: string) => {
    const path = `/projects/${project}/merge_requests/${iid}/approvals`
    const votes = await adapter.request<Approvals>('GET', path)
    const voted = votes.approved_by?.some(({ user }) => (user?.id ?? 0) > 0)
    const approved = votes.approved === true && (votes.approvals_left ?? 0) === 0 && voted !== false
    const first = (votes.approved_by ?? []).reduce((time, { user, approved_at }) =>
      (user?.id ?? 0) > 0 ? Math.min(time, Date.parse(approved_at)) : NaN, Infinity)
    const labels: Record<string, string> = {}
    if (approved || voted) labels.review = approved ? 'approved' : 'partial'
    // Removing a vote carried over from a push can leave GitLab's overall approval unchanged.
    if (approved && Number.isFinite(first)) labels['review.first_vote'] = new Date(first).toISOString()
    if (votes.approved_by?.length === 0) labels['review.first_vote'] = 'none'
    return { approved, voted, first, labels }
  }

  const readReview = async (project: string, iid: string) => {
    const item = await noteableOf(project, 'mr', iid).catch(unreadable)
    const mr = item?.references?.full
    if (!item?.sha || !mr || item.confidential || excludedBy(mr.split('!')[0])) return
    if (!['opened', 'closed', 'merged'].includes(item.state)) return
    const state = mergeRequestState(item)
    const current = { mr, head: item.sha, url: item.web_url, reviewers: reviewersOf(item) }
    if (state !== 'open') return { ...current, review: state }
    const approvals = await approvalsOf(project, iid).catch(unreadable)
    if (approvals?.voted === undefined || !Array.isArray(item.reviewers)) return { ...current, review: 'unverified' }
    const { approved, voted, first } = approvals
    if (!approved || !voted) return { ...current, review: voted ? 'partial' : 'pending' }
    if (!Number.isFinite(first)) return { ...current, review: 'unverified' }

    // GitLab can carry votes across a push. A commit's author date can't tell us when GitLab saw it.
    const path = `/projects/${project}/merge_requests/${iid}/versions?per_page=1`
    const versions = await adapter.request<{ head_commit_sha: string; created_at: string }[]>('GET', path).catch(unreadable)
    const latest = versions?.[0]
    const created = Date.parse(latest?.created_at ?? '')
    if (latest?.head_commit_sha !== item.sha || !Number.isFinite(created)) return { ...current, review: 'unverified' }
    if (first <= created) return { ...current, review: 'retained' }
    const confirmed = await noteableOf(project, 'mr', iid)
    if (confirmed.sha !== item.sha || mergeRequestState(confirmed) !== state) throw new Error('Merge request changed during approval check')
    return { ...current, review: 'approved' }
  }

  const requiredItem = async <T>(lookup: Promise<T>): Promise<T | null> => {
    const value = await lookup.catch(unreadable)
    if (value === null) drops.record('gitlab', 'unreadable_item')
    return value
  }

  const reconciled = async (event: Lifecycle, project: string, kind: Kind, item: Noteable, kept: Kept): Promise<SyncOverrides | null> => {
    const current = rootOf(project, kind, item)
    const state: Record<string, string> = { ...authorLabel(item), state: current.labels.state! }
    const unset = item.author?.username ? [] : ['author']
    if (kind === 'mr') {
      if (item.sha) state.head = item.sha
      if (current.labels.reviewers) state.reviewers = current.labels.reviewers
      else unset.push('reviewers')
      if (event.type === 'mr.synchronized') Object.assign(state, headFailure(project, item))
    }
    const overrides: SyncOverrides = { labels: { ...event.labels, ...state }, unset, root: () => ({ text: current.text, labels: current.labels }) }
    if (event.type === 'mr.synchronized') return { ...overrides, unset: [...unset, 'review', 'review.first_vote'] }
    if (APPROVAL_EVENTS.includes(event.type)) {
      const approvals = await requiredItem(approvalsOf(project, String(item.iid)))
      if (approvals === null) return null
      const { review: _, ...labels } = overrides.labels!
      for (const key of ['review', 'review.first_vote']) if (!(key in approvals.labels)) unset.push(key)
      return { ...overrides, labels: { ...labels, ...approvals.labels } }
    }
    if (!event.type.startsWith('ci.')) return overrides
    const head = item.head_pipeline
    const pipeline = kept?.pipeline
    if (!pipeline || head?.id !== pipeline.id || head.status !== pipeline.status) return null
    if (event.type === 'ci.passed') return overrides
    return { ...overrides, text: `pipeline ${pipeline.status} on ${item.references?.full ?? `!${item.iid}`} at ${pipeline.sha.slice(0, 8)}: ${pipeline.url}` }
  }

  const hiddenIssue = async (event: string, hook: Hook): Promise<[DropReason] | null> => {
    const iid = hook.issue?.iid ?? (event === 'Issue Hook' ? hook.object_attributes?.iid : undefined)
    if (typeof iid !== 'number' || typeof hook.project?.id !== 'number') return null
    const issue = await noteableOf(String(hook.project.id), 'issue', String(iid)).catch(() => null)
    if (issue === null) return ['unreadable_project']
    return issue.confidential === true ? ['confidential'] : null
  }

  const sync: SyncFn<ChatSdkEvent<'gitlab'>> = async (sync) => {
    if (sync.direction === 'out') {
      if (sync.target === null) return
      const thread = noteableThread(native(sync.key, sync.target))
      const root = await threadRoot(sync.message.id)
      if (root.from !== sync.key || root.origin?.thread !== `${sync.key}:${thread}`) return drops.record('gitlab', 'unimported_target')
      const prefix = excludedPaths.length ? excludedBy(await pathOf(thread.split(':')[0]!)) : undefined
      if (prefix) return drops.record('gitlab', 'excluded_target', prefix)
      const { by, from } = sync.message
      if (by.profile !== null || !by.principal.startsWith('authkit:user:') || (from !== null && from !== 'board'))
        return sync.deliver()
      const identities = await Promise.resolve().then(resolveIdentities).catch(() => undefined)
      const username = identities?.person(by.actor)?.accounts.find(({ id }) => id.startsWith('gitlab:user:'))?.handle
      const attribution = username && GITLAB_USERNAME.test(username)
        ? ` ([@${username.replaceAll('_', '\\_')}](${profileBase}/${encodeURIComponent(username)}), via board)` : ''
      return sync.deliver({
        render: ({ author, label, message }) => {
          const name = escapeMarkdown(author?.name.trim() || author?.handle || label)
          return `**${name}**${attribution}:\n${message.text}`
        },
      })
    }
    const event = sync.event
    const [project, kind, iid] = native(sync.key, event.thread).split(':') as [string, Kind, string]
    const kept = event.raw as Kept
    const projectIds = kept?.projectIds ?? []
    if (checkExclusions && !projectIds.length) return drops.record('gitlab', 'legacy_unverified')
    const path = await inboxPathOf(project)
    if (path === null) return drops.record('gitlab', 'unreadable_project')
    if (checkExclusions) {
      const ids = projectIds.filter((id) => String(id) !== project)
      const dropped = await exclusion({ paths: [path], ids }, inboxPathOf)
      if (dropped) return drops.record('gitlab', ...dropped)
    }

    const needsItem = kind === 'issue' || event.kind === 'lifecycle'
    const item = needsItem ? await requiredItem(noteableOf(project, kind, iid)) : undefined
    if (item === null) return
    if (item?.confidential === true) return drops.record('gitlab', 'confidential')
    if (event.kind !== 'message' && event.kind !== 'lifecycle') return void (await sync.import())
    const channel = gitlabChannel(path)
    if (event.kind === 'message') return void (await sync.import(channel))
    const overrides = await reconciled(event, project, kind, item!, kept)
    if (overrides) await sync.import(channel, overrides)
  }

  const provider = chatSdk(
    {
      adapter,
      platform: 'gitlab',
      groupThread: noteableThread,
      intercept: lifecycleEvents,
      fetchRoot: async (thread) => {
        const [project, kind, iid] = thread.split(':') as [string, Kind, string]
        const item = await requiredItem(noteableOf(project, kind, iid))
        if (item === null) throw new DroppedError([])
        if (item.confidential === true) throw new Error(`GitLab issue ${project}#${iid} is confidential now`)
        const root = rootOf(project, kind, item)
        if (kind === 'issue') return root
        const approvals = await requiredItem(approvalsOf(project, iid))
        if (approvals === null) throw new DroppedError([])
        return { ...root, labels: { ...root.labels, ...approvals.labels } }
      },
    },
    sync,
  )

  const receive = provider.receive.bind(provider)
  provider.receive = async (key, request, emit) => {
    if (!sameSecret(options.webhookSecret, request.headers.get('x-gitlab-token'))) {
      drops.record('gitlab', 'unsigned')
      return receive(key, request, keptOnly(emit))
    }
    const hook = parsed(await request.clone().text())
    if (!hook) return receive(key, request, keptOnly(emit))
    const projects = namedProjects(hook)
    const excluded = await exclusion(projects, (id) => pathOf(id).catch(() => null))
    const dropped = excluded ?? (await hiddenIssue(request.headers.get('x-gitlab-event') ?? '', hook))
    if (dropped) {
      drops.record('gitlab', ...dropped)
      return new Response('ok')
    }
    return receive(key, request, keptOnly(emit, projects.ids))
  }
  const post = provider.post.bind(provider)
  provider.post = (target, kind, body) => post(target, kind, { ...body, markdown: withoutQuickActions(body.markdown) })
  const edit = provider.edit.bind(provider)
  provider.edit = (thread, message, body) => edit(thread, message, { ...body, markdown: withoutQuickActions(body.markdown) })
  return Object.assign(provider, { readReview })
}
