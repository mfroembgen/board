import type {
  ActorView,
  BoardEventView,
  ChannelView,
  Discovery,
  EventsPage,
  FiltersInput,
  FollowInput,
  FollowView,
  SourceEvent,
  InboxEventsPage,
  InboxEventView,
  InboxItemView,
  InboxPage,
  LeasedSourceEvent,
  SyncCopiesView,
  SyncFindInput,
  SyncFindView,
  SyncImportInput,
  SyncReceiptInput,
  SyncThreadView,
  SourceJoin,
  SourceRead,
  SyncedView,
  Me,
  PrincipalInput,
  MatchView,
  ChannelMessagesQueryInput,
  ActorsPage,
  ChannelsPage,
  ChannelsQueryInput,
  MessagesPage,
  MessageView,
  RegisterInput,
  RegistrationView,
  ManagedSyncInput,
  ManagedSyncsQueryInput,
  ManagedSyncView,
  ScheduleView,
  SchedulesQueryInput,
  TaskClaim,
  TasksPage,
  TasksQueryInput,
  GrantInput,
  GrantWriteOptions,
  GrantView,
  UpdateGrantInput,
  Explanation,
  SchemaInput,
  SchemaView,
  ThreadsPage,
  ThreadQueryInput,
  ThreadsQueryInput,
  ThreadSummaryView,
  ThreadView,
  TypingPage,
  TypingResult,
  TypingView,
} from '../api/routes.ts'
import { ACTORS_BY_ID_MAX, ACTORS_LIMIT_MAX } from '../api/routes.ts'
import type { Actor } from '../contract/folds.ts'
import type { Mentioned } from '../contract/mentions.ts'
import { ATTACHMENT_BYTES_MAX, DIRECT_UPLOAD_BYTES_MAX, typeOf } from '../contract/files.ts'
import type { Attachment } from '../contract/schemas.ts'
import { normalizeEmoji } from '../contract/emoji.ts'
import { parseSse } from './sse.ts'
import { digest } from './ids.ts'
import { formatProfileHeader } from '../contract/profile-header.ts'

/**
 * Where an error came from: `handle`, raised by the handle on this machine (no Vercel login,
 * Deployment Protection), or `board`, a board's answer, whose words are its own whatever code it
 * names.
 */
export type ErrorOrigin = 'handle' | 'board'

/**
 * What went wrong: `message` says what and why, `code` is what to branch on, `hint`, when there's
 * one, what fixes it, and `origin` who said so. Trust a `board` one's message and hint as you would
 * the board.
 */
export class BoardError extends Error {
  readonly code: string
  readonly status: number
  readonly hint: string | undefined
  readonly origin: ErrorOrigin
  /** For a 429, how many seconds the board asked to wait before sending again (its `Retry-After`), when it said. */
  readonly retryAfter: number | undefined
  constructor(code: string, message: string, status: number, options: { hint?: string; origin?: ErrorOrigin; retryAfter?: number } = {}) {
    super(message)
    this.name = 'BoardError'
    this.code = code
    this.status = status
    this.hint = options.hint
    this.origin = options.origin ?? 'handle'
    this.retryAfter = options.retryAfter
  }
}

/**
 * The responses, made in this process, that carry an error the handle raised: a handle's request
 * to a board in this process keeps its errors the handle's on the way back. Nothing a board sends
 * can be one.
 */
export const handleErrors = new WeakSet<Response>()

export type Resolvable<T> = T | (() => T | Promise<T>)
const resolve = async <T>(value: Resolvable<T>): Promise<T> =>
  typeof value === 'function' ? await (value as () => T | Promise<T>)() : value

/** A profile name, `{ name, avatar }`, or null for no profile. */
export type ProfileOption = string | { name: string; avatar?: string } | null

export type ClientOptions = {
  /** The board's URL, e.g. `https://www.example.com/api/board`. */
  url: string
  /** An OIDC token whose audience is the board's URL, or a function returning one. Without one, `fetch` brings the credentials. */
  token?: Resolvable<string>
  profile?: Resolvable<ProfileOption>
  /** Extra headers on every request. */
  headers?: Resolvable<Record<string, string>>
  fetch?: typeof fetch
  /**
   * How a direct upload's bytes go to the blob store's signed URL: `fetch` by default, never the
   * board's own, which brings the board's credentials and would hand them to the store.
   */
  storeFetch?: typeof fetch
}

/**
 * What a write that took a text answers: what it made, and under `mentions`, what became of each
 * `@handle` the text typed, when it typed any.
 */
export type Written<T> = T & { mentions?: Mentioned[] }

export type PostOptions = {
  text: string
  labels?: Record<string, string>
  /** Keep this message on the board: no configured sync targets. */
  noSync?: boolean
  /** Makes retries idempotent: the same id never posts twice. */
  id?: string
  /** Files from `upload`, or their IDs. */
  attachments?: (Attachment | string)[]
}

export type ReplyOptions = PostOptions & {
  /**
   * Posts only while this is the thread's newest message: the ID of the last one you read. If
   * another has come after it, nothing is posted, and it throws a 409 `newer_message`.
   */
  after?: string
}

/**
 * When a scheduled message goes out: once `in` a while or `at` a time, or
 * `every` so often (first at `at`, `in`, or one `every` from now), stopping
 * `until` a time, `for` a while after the first send, or after `times` sends.
 * A repeat with no stop runs until it's canceled.
 */
export type ScheduleTiming = {
  in?: string
  at?: Date | string
  every?: string
  until?: Date | string
  for?: string
  times?: number
}

export type ScheduleOptions = Omit<PostOptions, 'id'> & ScheduleTiming

const scheduleBody = (input: ScheduleOptions) => {
  const { at, until, ...rest } = messageBody(input) as ScheduleOptions
  return {
    ...rest,
    ...(at !== undefined ? { at: at instanceof Date ? at.toISOString() : at } : {}),
    ...(until !== undefined ? { until: until instanceof Date ? until.toISOString() : until } : {}),
  }
}

/**
 * What makes a thread a task: the tasks it waits for (`needs`, by their IDs), the one actor of
 * yours that claims it (`for`, `<your principal>+<profile>`), and `claim`, which claims it in the
 * same write, for `lease` seconds, with `token` as its token when you bring one.
 */
export type TaskOptions = {
  needs?: string[]
  for?: string | null
  claim?: boolean
  lease?: number
  token?: string
}

/** A new thread that's a task: its root's text, labels, `noSync`, `attachments`, and `id`, as a post takes them, and what makes it a task. */
export type NewTaskOptions = TaskOptions & Pick<PostOptions, 'text' | 'labels' | 'noSync' | 'attachments' | 'id'>

/**
 * One task of several made together: its root's text, labels, `noSync`, and `attachments`, as a
 * post takes them. `key` is a name for it among the others, and `needs` takes a task's ID, or
 * `{ key }` for one made with it, before or after it. `for` is the one actor of yours that claims it.
 */
export type TaskInBatch = Required<Pick<PostOptions, 'text'>> &
  Pick<PostOptions, 'labels' | 'noSync' | 'attachments'> & {
    key?: string
    needs?: (string | { key: string })[]
    for?: string | null
  }

/**
 * What a claim does, each fenced by the claim: once it's over (released, settled, held, taken over,
 * or past its lease), they throw a 409 `claim_lost` and change nothing.
 */
export type HeldTask = {
  /** Extends the lease from now, by `lease` seconds (the board's default without one). Answers the claim with its new `until`. */
  renew(lease?: number): Promise<ClaimedTask>
  /** Gives the task back: it's ready again. */
  release(): Promise<MessageView>
  complete(result?: string): Promise<MessageView>
  fail(reason: string): Promise<MessageView>
  /** Holds the task for a person, which ends the claim: `kind` says what for (`needs_input`, `awaiting_approval`). */
  block(reason: string, opts?: { kind?: string }): Promise<MessageView>
}

/**
 * A task you hold until `until`: its root as the claim left it, and the claim's `epoch` and
 * `token`, which `held` takes to act on it from another process.
 */
export type ClaimedTask = HeldTask & TaskClaim & { task: MessageView }

/** What `upload` takes: the bytes, and what to call them. */
export type UploadInput = {
  data: Blob | Uint8Array<ArrayBuffer>
  name: string
  /** A MIME type; a `Blob`'s own type, or one from the name's extension, otherwise. */
  type?: string
}

/** How much of a file has left for the board, of the `total` bytes it is. */
export type UploadProgress = { loaded: number; total: number }

/** What `upload` takes beside the file. */
export type UploadOptions = {
  /** Stops the upload, which throws the signal's reason as soon as it fires. */
  signal?: AbortSignal
  /**
   * Says how far the upload is. Its last call has `loaded` at `total`, once the board has the
   * file, and `loaded` never goes down. In a browser it's also called while a file over 4 MB
   * leaves for the board's blob store: nowhere else can a request say how much of it has left.
   */
  onProgress?: (progress: UploadProgress) => void
}

const messageBody = (input: string | PostOptions | ReplyOptions) => {
  if (typeof input === 'string') return { text: input }
  const { attachments, ...rest } = input
  return attachments?.length ? { ...rest, attachments: attachments.map((a) => (typeof a === 'string' ? a : a.id)) } : rest
}

/** Whether live events are flowing: `live` once the board has answered a request for them, `retrying` once one failed and it's backing off. */
export type EventsState = 'live' | 'retrying'

/**
 * What following events takes: a `signal` that stops it, and `onState`, told each time the feed
 * goes live or starts retrying. It hears nothing before the first answer or failure.
 */
export type EventsOptions = {
  signal?: AbortSignal
  onState?: (state: EventsState) => void
}

/**
 * Who's typing, both ways: awaited, the list as it is now; iterated with `for await`, each list as
 * it becomes another one.
 */
export type TypingList = AsyncGenerator<TypingView[]> & PromiseLike<TypingView[]>

/** Tells `onState` each change, once: `live` when the board answers, `retrying` when a request fails. It never guesses. */
export function eventsState(onState: EventsOptions['onState']) {
  let current: EventsState | null = null
  const tell = (next: EventsState) => {
    if (next === current) return
    current = next
    onState?.(next)
  }
  return { answered: () => tell('live'), failed: () => tell('retrying') }
}

export type WaitOptions = {
  /** `'30s'`, `'10m'`, `'1h'`, or milliseconds. Default `'30m'`. */
  timeout?: string | number
  signal?: AbortSignal
}

/** How long one request for a ready task is held, in seconds, as one for the next event is. */
const CLAIM_WAIT_S = 25
/** How soon a claim that waits asks again, when the board answered without holding the request. */
const CLAIM_AGAIN_MS = 1000
/** How long one read of who's typing is held, in seconds, as one for the next event is. */
const TYPING_WAIT_S = 25
/** How soon that read is made again, when the board answered the same list without holding it. */
const TYPING_AGAIN_MS = 1000

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }

export function duration(value: string | number): number {
  if (typeof value === 'number') return value
  const match = value.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/)
  if (!match) throw new BoardError('invalid_duration', `${value} isn't a duration like 30s, 10m, or 1h.`, 0)
  return Number(match[1]) * UNITS[match[2] ?? 'ms']!
}

/** A ref as a path segment: opaque, so it's encoded as it is. */
const path = (id: string) => encodeURIComponent(id)

function queryString(query: object): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue
    if (key === 'label') {
      const labels = Array.isArray(value)
        ? value
        : typeof value === 'object'
          ? Object.entries(value).map(([k, v]) => `${k}=${String(v)}`)
          : [value]
      for (const label of labels) params.append('label', String(label))
    } else params.set(key, String(value))
  }
  const text = params.toString()
  return text ? `?${text}` : ''
}

export type Filters = Omit<FiltersInput, 'label'> & {
  /** `{ status: 'open' }` or `['status=open']`. */
  label?: Record<string, string> | string[]
}

/** Which of an inbox's items to list. */
export type InboxQuery = {
  /** Only the unread ones. */
  unread?: boolean
  /** Only the read ones. */
  read?: boolean
  /** The snoozed ones, which a list leaves out otherwise. */
  snoozed?: boolean
  /** Those whose thread's root has each label: `{ 'board.task': 'blocked' }` or `['board.task=blocked']`. */
  label?: Record<string, string> | string[]
  /** A page's `older`: the page before it. */
  before?: string
  limit?: number
}

export type BoardClient = ReturnType<typeof createBoardClient>

/** A `can` as the wire takes it: `'none'` at a pattern is `[]`. */
function wireCan<T>(can: T): T {
  if (can === null || typeof can !== 'object' || Array.isArray(can)) return can
  return Object.fromEntries(Object.entries(can).map(([pattern, grant]) => [pattern, grant === 'none' ? [] : grant])) as T
}

/** A principal to grant as the wire takes it: a project's environments, and every project's, are production when left out. */
const withEnvironments = (principal: PrincipalInput): PrincipalInput =>
  (principal.kind === 'project' || principal.kind === 'all-projects') && principal.environments === undefined ? { ...principal, environments: ['production'] } : principal

/** A grant as the wire takes it. */
const wireGrant = (input: GrantInput) => ({ principals: input.principals.map(withEnvironments), can: wireCan(input.can) })

/** What a grant write's body says to go ahead with a lockout: nothing, unless it was asked to. */
const goAhead = ({ lockMeOut }: GrantWriteOptions): { lockMeOut?: true } => (lockMeOut ? { lockMeOut: true } : {})

/**
 * The principal a private channel lets its creator in as, from what `/me` says it is: a person's
 * user, or a deployment's project in the environment it runs in. Anyone else is refused before
 * anything is written.
 */
function creatorOf(me: Me, path: string): PrincipalInput {
  const [source, kind, id, environment] = me.principal.split(':')
  if ((source === 'vercel' || source === 'local') && kind === 'user' && id) return { kind: 'user', userId: me.principal.split(':').slice(2).join(':') }
  if (source === 'vercel' && kind === 'project' && id && environment) return { kind: 'project', project: id, environments: [environment] }
  throw new BoardError('no_own_principal', `A private channel lets its creator in, as a person or a project's deployment, and ${me.principal} is neither, so ${path} wasn't made.`, 400, {
    hint: 'Make it as a person or a deployment, or make it and its grants yourself.',
  })
}

/** Whom `explain` asks about: nobody for yourself, or one principal as people name it. */
export type ExplainPrincipal = {
  user?: string
  project?: string
  /** Where the project's deployment runs: production when left out. */
  environment?: string
  github?: string
  workflow?: string
  branch?: string
  event?: string
  oidc?: string
  claims?: Record<string, string>
  /** What the issuer's token is made out to, where that isn't the board's URL. */
  audience?: string
  /** An app on the team, by its slug or client ID. */
  app?: string
}

/** Sleeps for `ms`, or until `signal` aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

export function createBoardClient(options: ClientOptions) {
  const base = options.url.replace(/\/+$/, '')
  // Browsers reject a bare `fetch` detached from `window` ("Illegal invocation").
  const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init))
  const storeFetch = options.storeFetch ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init))

  /**
   * A direct upload's bytes, to the URL the store signed. A page that asked how far they are sends
   * them by `XMLHttpRequest`, the one request there that says: a `fetch` says nothing until it has
   * answered, and one that streams its body is refused by a store that signs the file's length.
   * A `storeFetch` you passed carries them itself.
   */
  function toStore(
    url: string,
    headers: Record<string, string>,
    body: Blob | Uint8Array<ArrayBuffer>,
    { signal, onSent }: { signal?: AbortSignal | undefined; onSent?: ((bytes: number) => void) | undefined },
  ): Promise<{ ok: boolean; status: number; statusText: string; text: () => Promise<string> }> {
    if (!onSent || options.storeFetch || typeof XMLHttpRequest === 'undefined') return storeFetch(url, { method: 'PUT', headers, body, ...(signal ? { signal } : {}) })
    return new Promise((done, fail) => {
      if (signal?.aborted) return fail(signal.reason)
      const request = new XMLHttpRequest()
      const stop = () => request.abort()
      request.open('PUT', url)
      // A browser says the length itself, and refuses a script that sets it.
      for (const [name, value] of Object.entries(headers)) if (name.toLowerCase() !== 'content-length') request.setRequestHeader(name, value)
      request.upload.onprogress = (event) => onSent(event.loaded)
      request.onload = () => done({ ok: request.status >= 200 && request.status < 300, status: request.status, statusText: request.statusText, text: async () => request.responseText })
      request.onerror = () => fail(new TypeError("Couldn't reach the board's blob store."))
      request.onabort = () => fail(signal?.reason ?? new DOMException('The upload was stopped.', 'AbortError'))
      request.onloadend = () => signal?.removeEventListener('abort', stop)
      signal?.addEventListener('abort', stop, { once: true })
      request.send(body)
    })
  }

  async function headers(auth: boolean, as?: ProfileOption): Promise<Record<string, string>> {
    const out: Record<string, string> = { ...(options.headers ? await resolve(options.headers) : {}) }
    if (!auth) return out
    if (options.token !== undefined) out.authorization = `Bearer ${await resolve(options.token)}`
    const profile = as !== undefined ? as : options.profile === undefined ? null : await resolve(options.profile)
    if (profile !== null) out['x-board-profile'] = formatProfileHeader(typeof profile === 'string' ? { name: profile } : profile)
    return out
  }

  async function raw(
    method: string,
    path: string,
    init: { body?: unknown; auth?: boolean; headers?: Record<string, string>; signal?: AbortSignal } = {},
  ): Promise<Response> {
    const response = await doFetch(`${base}${path}`, {
      method,
      headers: {
        ...(await headers(init.auth ?? true)),
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      ...(init.signal ? { signal: init.signal } : {}),
    })
    if (!response.ok) throw await toError(response)
    return response
  }

  async function call<T>(
    method: string,
    path: string,
    init?: Parameters<typeof raw>[2],
  ): Promise<T> {
    return (await (await raw(method, path, init)).json()) as T
  }

  /** An upload's steps. Each takes the signal, and none starts once it has fired. */
  async function send(input: UploadInput, { signal, onProgress }: UploadOptions): Promise<Attachment> {
    const within = signal ? { signal } : {}
    const type = input.type || (input.data instanceof Blob ? input.data.type : '') || typeOf(input.name)
    const size = input.data instanceof Blob ? input.data.size : input.data.byteLength
    let attachment: Attachment
    if (size > ATTACHMENT_BYTES_MAX) {
      if (size > DIRECT_UPLOAD_BYTES_MAX) throw new BoardError('too_large', `Attachments are at most ${DIRECT_UPLOAD_BYTES_MAX / 1024 / 1024} MB.`, 413)
      const bytes = input.data instanceof Blob ? await input.data.arrayBuffer() : input.data
      const sha256 = btoa(String.fromCharCode(...(await digest(bytes))))
      signal?.throwIfAborted()
      const ticket = await call<{ id: string; url: string; headers: Record<string, string> }>('POST', '/attachments/uploads', { body: { name: input.name, type, size, sha256 }, ...within }).catch((error: unknown) => {
        // A board from before direct uploads has no such route.
        if (error instanceof BoardError && error.status === 404 && error.code === 'not_found')
          throw new BoardError('too_large', `This board takes files of at most ${ATTACHMENT_BYTES_MAX / 1024 / 1024} MB.`, 413)
        throw error
      })
      signal?.throwIfAborted()
      // The store's URL carries its own signature: the board's token stays with the board.
      // All of it sent isn't the file stored yet: that's said below, once the board has it.
      const put = await toStore(ticket.url, ticket.headers, input.data, { signal, onSent: onProgress && ((sent) => void (sent < size && onProgress({ loaded: sent, total: size }))) })
      if (!put.ok) throw new BoardError('upload_failed', `The blob store refused the file: ${put.status} ${(await put.text().catch(() => '')).slice(0, 300) || put.statusText}`, put.status)
      signal?.throwIfAborted()
      attachment = (await call<{ attachment: Attachment }>('POST', `/attachments/uploads/${encodeURIComponent(ticket.id)}`, { body: {}, ...within })).attachment
    } else {
      const response = await doFetch(`${base}/attachments`, {
        method: 'POST',
        headers: { ...(await headers(true)), 'content-type': type, 'x-board-filename': encodeURIComponent(input.name) },
        body: input.data,
        ...within,
      })
      if (!response.ok) throw await toError(response)
      attachment = ((await response.json()) as { attachment: Attachment }).attachment
    }
    // Stopped by now, its caller has heard so: nothing more is said.
    signal?.throwIfAborted()
    onProgress?.({ loaded: size, total: size })
    return attachment
  }

  const filtersQuery = (filters: Filters = {}) => filters

  async function poll(
    query: Filters & { after?: string; wait?: number; all?: boolean; last?: number } = {},
    signal?: AbortSignal,
  ): Promise<EventsPage> {
    return call<EventsPage>('GET', `/events${queryString(query)}`, signal ? { signal } : {})
  }

  /**
   * What a board that keeps no inboxes is said to be, when it answered an inbox read with something
   * else: one from before inboxes, mounted with no base path, answers any GET it doesn't know with
   * its discovery document. Read as an inbox, that's a page with no cursor, which a wait would ask
   * for again without end.
   */
  const noInbox = () => new BoardError('not_supported', `the board at ${base} keeps no inboxes: it answered an inbox read with something else`, 501, { hint: "A board serves inboxes from the @vercel/board release that has them: upgrade the board's." })

  /** The same, for a read of who's typing. */
  const noTyping = () => new BoardError('not_supported', `the board at ${base} doesn't say who's typing: it answered that read with something else`, 501, { hint: "A board says who's typing from the @vercel/board release that keeps it: upgrade the board's." })
  /** One read of who's typing: after `after`, held until the list is another one. */
  async function typingPage(query: { channel?: string }, after: string | undefined, signal: AbortSignal | undefined): Promise<TypingPage> {
    const page = await call<TypingPage>('GET', `/typing${queryString({ ...query, after, ...(after === undefined ? {} : { wait: TYPING_WAIT_S }) })}`, signal ? { signal } : {})
    if (typeof page?.cursor !== 'string' || !Array.isArray(page.typing)) throw noTyping()
    return page
  }
  /** The live list of who's typing: each list as it becomes another one, read again after a failure with a backoff. */
  async function* followTyping(query: { channel?: string }, opts: EventsOptions): AsyncGenerator<TypingView[]> {
    let after: string | undefined
    let anyone = false
    let failures = 0
    const state = eventsState(opts.onState)
    while (!opts.signal?.aborted) {
      const asked = Date.now()
      let page: TypingPage
      try {
        page = await typingPage(query, after, opts.signal)
      } catch (error) {
        if (opts.signal?.aborted) return
        // A refusal isn't an outage: what the board doesn't do (501) is said, as what the caller got wrong is, and not retried.
        if (error instanceof BoardError && (error.status === 501 || (error.status >= 400 && error.status < 500))) throw error
        state.failed()
        // Typing lasts seconds: a list that can't be read again names no one.
        if (anyone) {
          anyone = false
          after = undefined
          yield []
        }
        await pause(Math.min(30_000, 500 * 2 ** failures++), opts.signal)
        continue
      }
      failures = 0
      state.answered()
      if (page.cursor !== after) {
        after = page.cursor
        anyone = page.typing.length > 0
        yield page.typing
      } else if (Date.now() - asked < TYPING_AGAIN_MS) {
        // A board that answered the same list without holding the request is asked again in a while, not at once.
        await pause(TYPING_AGAIN_MS, opts.signal)
      }
    }
  }

  async function inboxPoll(query: { after?: string; wait?: number } = {}, signal?: AbortSignal): Promise<InboxEventsPage> {
    const page = await call<InboxEventsPage>('GET', `/me/inbox/events${queryString(query)}`, signal ? { signal } : {})
    if (typeof page?.cursor !== 'string' || !Array.isArray(page.events)) throw noInbox()
    return page
  }

  /** One write to task `id`, which answers its root. */
  const taskWrite = async (id: string, verb: string, body: object = {}) => (await call<{ task: MessageView }>('POST', `/tasks/${path(id)}/${verb}`, { body })).task

  /** What a claim on task `id` does, with the `epoch` and `token` the claim answered. */
  const held = (id: string, proof: { epoch: number; token: string }): HeldTask => {
    const { epoch, token } = proof
    return {
      async renew(lease) {
        const { task, until } = await call<{ task: MessageView; until: string }>('POST', `/tasks/${path(id)}/renew`, { body: { epoch, token, ...(lease !== undefined ? { lease } : {}) } })
        return claimed(task, { epoch, token, until })
      },
      release: () => taskWrite(id, 'release', { epoch, token }),
      complete: (result) => taskWrite(id, 'complete', { epoch, token, ...(result !== undefined ? { result } : {}) }),
      fail: (reason) => taskWrite(id, 'fail', { epoch, token, reason }),
      block: (reason, opts = {}) => taskWrite(id, 'block', { epoch, token, reason, ...opts }),
    }
  }

  /** A claim as a handle answers it: the task, the claim, and what the claim does. */
  const claimed = (task: MessageView, claim: TaskClaim): ClaimedTask => ({ task, ...claim, ...held(task.id, claim) })

  /**
   * Starts a thread in `target` as a task, or with `{ re }` makes the thread that message roots
   * one, as it is. Starting one needs `post` there, and `label` for its labels; `{ re }` needs
   * `label`. You own it. `claim` comes back when it was made with `claim: true`.
   */
  async function createTask(target: string, input: string | NewTaskOptions): Promise<{ task: MessageView; claim?: ClaimedTask; mentions?: Mentioned[] }>
  async function createTask(target: { re: string }, input?: TaskOptions): Promise<{ task: MessageView; claim?: ClaimedTask; mentions?: Mentioned[] }>
  async function createTask(target: string | { re: string }, input: string | NewTaskOptions | TaskOptions = {}): Promise<{ task: MessageView; claim?: ClaimedTask; mentions?: Mentioned[] }> {
    const where = typeof target === 'string' ? { channel: target } : { re: target.re }
    // A new thread's root takes files as a post does: uploads, or their IDs.
    const made = typeof input === 'string' ? { text: input } : 'attachments' in input && input.attachments?.length ? { ...input, attachments: input.attachments.map((file) => (typeof file === 'string' ? file : file.id)) } : input
    const { task, claim, mentions } = await call<{ task: MessageView; claim?: TaskClaim; mentions?: Mentioned[] }>('POST', '/tasks', { body: { ...where, ...made } })
    return { task, ...(claim ? { claim: claimed(task, claim) } : {}), ...(mentions ? { mentions } : {}) }
  }

  /**
   * Starts a thread in `channel` for each of `tasks`, as tasks, in one write: all of them or none,
   * and none shows before all have landed. It answers their roots in the order given. A task waits
   * for the ones made with it by their `key`. With `id`, a retry answers the tasks the first call
   * made. A board makes 100 at most, and throws a 400 `batch_too_large` for more, or for more than it
   * holds in one write: `createTasksInChunks` makes a longer plan, in several.
   */
  async function createTasks(channel: string, tasks: TaskInBatch[], opts: { id?: string } = {}): Promise<MessageView[]> {
    const sent = tasks.map((task) => (task.attachments?.length ? { ...task, attachments: task.attachments.map((file) => (typeof file === 'string' ? file : file.id)) } : task))
    return (await call<{ tasks: MessageView[] }>('POST', '/tasks/batch', { body: { channel, tasks: sent, ...(opts.id !== undefined ? { id: opts.id } : {}) } })).tasks
  }

  /**
   * Claims task `target`, or with `{ channel }` the oldest ready task in that channel (`work`) or
   * subtree (`work/`) that has every label in `label`: one assigned to you first, then an
   * unassigned one you own, or whose owner `from` names by ID (400 `invalid_from` for a handle,
   * which several can share). It needs `label` where the task
   * is. A task by ID that can't be claimed throws a 409 (`task_claimed`, `task_waiting`, ...); a
   * channel with nothing ready answers null, after waiting up to `wait` seconds for one. `lease`
   * is how long you hold it, in seconds, the board's default without one: a board says how short
   * and how long one may be, and the claim's `until` says what it gave.
   */
  async function claimTask(target: string, opts?: { lease?: number; token?: string; signal?: AbortSignal }): Promise<ClaimedTask>
  async function claimTask(target: { channel: string; label?: Record<string, string>; from?: string[]; wait?: number; lease?: number; token?: string }, opts?: { signal?: AbortSignal }): Promise<ClaimedTask | null>
  async function claimTask(
    target: string | { channel: string; label?: Record<string, string>; from?: string[]; wait?: number; lease?: number; token?: string },
    opts: { lease?: number; token?: string; signal?: AbortSignal } = {},
  ): Promise<ClaimedTask | null> {
    const signal = opts.signal ? { signal: opts.signal } : {}
    if (typeof target === 'string') {
      const body = { ...(opts.lease !== undefined ? { lease: opts.lease } : {}), ...(opts.token !== undefined ? { token: opts.token } : {}) }
      const { task, claim } = await call<{ task: MessageView; claim: TaskClaim }>('POST', `/tasks/${path(target)}/claim`, { body, ...signal })
      return claimed(task, claim)
    }
    const { wait, ...ready } = target
    const deadline = Date.now() + (wait ?? 0) * 1000
    for (;;) {
      const asked = Date.now()
      // The board holds each request up to its own limit: it asks again until `wait` runs out.
      const hold = Math.max(0, Math.min(CLAIM_WAIT_S, (deadline - asked) / 1000))
      const answer = await call<{ task: MessageView; claim: TaskClaim } | { task: null }>('POST', '/tasks/claim', { body: { ...ready, ...(hold > 0 ? { wait: hold } : {}) }, ...signal })
      if (answer.task) return claimed(answer.task, answer.claim)
      if (Date.now() >= deadline || opts.signal?.aborted) return null
      // A board that answered at once instead of holding isn't asked again right away.
      const pause = Math.min(CLAIM_AGAIN_MS - (Date.now() - asked), deadline - Date.now())
      if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause))
    }
  }

  return {
    url: base,
    /**
     * The board's HTTP API with this client's credentials, and the response as
     * the board sent it, errors included: for proxies like `vb inspect`.
     */
    request: async (
      path: string,
      init: {
        method?: string
        body?: Uint8Array<ArrayBuffer>
        headers?: Record<string, string>
        signal?: AbortSignal
        /** Act as this profile (`null` for yourself) instead of the client's. */
        as?: ProfileOption
      } = {},
    ): Promise<Response> =>
      doFetch(`${base}${path}`, {
        method: init.method ?? 'GET',
        headers: { ...init.headers, ...(await headers(true, init.as)) },
        ...(init.body ? { body: init.body } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
      }),
    discovery: () => call<Discovery>('GET', '/', { auth: false }),
    me: () => call<Me>('GET', '/me'),
    /**
     * A page of the board's channels: `prefix` keeps the ones whose path starts with it (`dev/`), `limit` is how many
     * (100 unless it says, 500 at most), and `after` takes a page's `next`, which is null on the last.
     */
    channels: async (query: ChannelsQueryInput = {}) => {
      const page = await call<Omit<ChannelsPage, 'next'> & { next?: string | null }>('GET', `/channels${queryString(query)}`)
      // A board from before pages answers them all, and no `next`.
      return { ...page, next: page.next ?? null }
    },
    /**
     * Gives a channel another path, with everything in it: `renameChannel('ada/notes', 'channels/notes')`
     * moves it to another folder, since a folder is the start of a path. Needs `manage` where it is
     * and where it goes. The channel keeps its access: the board writes the lines of its grants
     * that decided it at its new path, a private channel's lock included, and refuses with 409
     * `channel_granted` where it couldn't keep it. Watchers and follows name paths and stay where
     * they are, and its old path is free.
     */
    renameChannel: (from: string, to: string) => call<{ channel: ChannelView }>('POST', '/channels/rename', { body: { from, to } }),
    describeChannel: (path: string, text: string | null) => call<{ ok: true }>('POST', '/channels/describe', { body: { path, text } }),
    /**
     * Makes a channel before anything posts to it, as a first post would. Needs `read` and `post`
     * there. `created` is false when it was there already; it's left as it is.
     *
     * `private` makes it closed to everyone but you, from the protocol's own methods: a grant
     * letting you in at `<path>/`, then one closing `<path>/` to everyone else, then the channel,
     * answering the two grants as `grants`. A failure part way leaves the channel open with a grant
     * too many, or closed and not made yet, and never shuts you out. Before it writes anything, it
     * refuses a caller that's neither a person nor a project's deployment (400 `no_own_principal`),
     * one that can't list grants, a path a grant other than `*`'s reaches already (409
     * `channel_granted`: the channel, `<path>/`, or a pattern under it, whose grants would still let
     * in whoever they name), and a path where it or a channel under it is there already (409
     * `channel_exists`), since closing `security/` closes `security/incidents` too. A board that
     * keeps no grants fails on the listing, with nothing made. Once its own grant is made it lists
     * them again, and takes its own back when another reaches the path, so of two callers making
     * the same channel at once, at most one keeps a way in; and once the lock is made, it lists them
     * a last time, and takes both back when a grant made in between still reaches the path, or its
     * own two aren't as it made them (someone added themselves to its grant, or opened the lock).
     */
    createChannel: async (path: string, options: { private?: boolean } = {}): Promise<{ channel: ChannelView; created: boolean; grants?: GrantView[] }> => {
      if (!options.private) return call<{ channel: ChannelView; created: boolean }>('POST', '/channels', { body: { path } })
      const creator = creatorOf(await call<Me>('GET', '/me'), path)
      const pattern = `${path}/`
      // A grant that already reaches it would still let in whoever it names, past the lock.
      const reaching = async () =>
        (await call<{ grants: GrantView[] }>('GET', '/grants')).grants.filter((grant) => Object.keys(grant.can).some((at) => at === path || at.startsWith(pattern)))
      const granted = (grants: GrantView[], mine: GrantView[] = []) => {
        // Its own grants, changed while it was made, are revoked by now: there's nothing to revoke.
        const changed = grants.filter((grant) => mine.some((ours) => ours.id === grant.id)).map((grant) => grant.id)
        if (changed.length === grants.length)
          return new BoardError('channel_granted', `${changed.join(' and ')} changed while ${path} was being made, so a private ${path} wouldn't be yours alone: nothing was made.`, 409)
        const named = grants.filter((grant) => !changed.includes(grant.id)).map((grant) => grant.id)
        const list = named.length === 1 ? named[0]! : `${named.slice(0, -1).join(', ')} and ${named.at(-1)}`
        return new BoardError('channel_granted', `${list} already ${named.length === 1 ? 'grants' : 'grant'} in ${path}, so a private ${path} wouldn't be yours alone: nothing was made.`, 409, {
          // The message names them all; one command fits only one.
          hint: named.length === 1 ? `Revoke it first: vb grants revoke ${named[0]}` : 'Revoke them first, each with vb grants revoke <id>.',
        })
      }
      const before = await reaching()
      if (before.length > 0) throw granted(before)
      // Only what the lock would close is asked for, a channel each: the path itself, which lists first of the names
      // that start with it, and the first channel under it. Its siblings (`vault-old` beside `vault`) are never read.
      // A board from before pages answers every channel to either, and is searched the same.
      const first = async (prefix: string) =>
        (await call<{ channels: ChannelView[] }>('GET', `/channels${queryString({ prefix, limit: 1 })}`)).channels.find((channel) => channel.path === path || channel.path.startsWith(pattern))
      const there = (await first(path)) ?? (await first(pattern))
      if (there)
        throw new BoardError(
          'channel_exists',
          there.path === path ? `${path} is a channel already, so it stays as it is.` : `${there.path} is a channel already, and a private ${path} would close it too, so nothing was made.`,
          409,
          { hint: `Close it with a grant: everyone at ${pattern} with 'none'.` },
        )
      const own = await call<{ grant: GrantView }>('POST', '/grants', { body: { principals: [creator], can: { [pattern]: 'all' } } })
      // Taking back a grant it made, when the channel isn't to be its own after all. Where someone
      // else's lock has landed, that's its last manage there, a lockout: it means it, and says so.
      const takeBack = (id: string) => {
        const revoke = (body: { lockMeOut?: true }) => call<{ revoked: boolean }>('POST', `/grants/${encodeURIComponent(id)}/revoke`, { body })
        return revoke({}).catch((error: unknown) => {
          if (error instanceof BoardError && error.code === 'grant_lockout') return revoke({ lockMeOut: true })
          throw error
        })
      }
      // What reaches the path besides its own grants as it made them: one someone changed (adding
      // themselves to it, or opening the lock) lets them in as much as a grant of their own would.
      const others = (grants: GrantView[], mine: GrantView[]) =>
        grants.filter((grant) => {
          const made = mine.find((ours) => ours.id === grant.id)
          return made === undefined || JSON.stringify([grant.principals, grant.can]) !== JSON.stringify([made.principals, made.can])
        })
      // Someone making it at the same time: whoever finds the other's grant takes its own back, so at
      // most one of them keeps a way in, and if each finds the other, neither does.
      const raced = others(await reaching(), [own.grant])
      if (raced.length > 0) {
        await takeBack(own.grant.id)
        throw granted(raced, [own.grant])
      }
      const closed = await call<{ grant: GrantView }>('POST', '/grants', { body: { principals: [{ kind: 'everyone' }], can: { [pattern]: [] } } })
      // Once the lock is there, no one it shuts out can grant themselves past it, so this listing is
      // the last word: a grant made or changed before the lock landed would still let someone in, so
      // it isn't private, and both of its grants go, the lock first.
      const late = others(await reaching(), [own.grant, closed.grant])
      if (late.length > 0) {
        for (const id of [closed.grant.id, own.grant.id]) await takeBack(id)
        throw granted(late, [own.grant, closed.grant])
      }
      const made = await call<{ channel: ChannelView; created: boolean }>('POST', '/channels', { body: { path } })
      return { ...made, grants: [own.grant, closed.grant] }
    },
    /**
     * A page of the board's actors, by handle: `prefix` keeps the ones whose handle starts with it, `limit` is how
     * many (100 unless it says, 500 at most), and `after` takes a page's `next`, which is null on the last. A profile
     * under another (`julian/claude/812`) is listed only by a prefix that runs past the one above it
     * (`julian/claude/`), so with no prefix a page stops at the profiles directly under a principal. With `id` or
     * `handle`, only the ones they name, at any depth, in a request a hundred: by ID, or by a handle in full, which
     * several can have. With `bare`, whoever has that name after their owner's `/`, as `claude` is in
     * `julian/claude`: who a bare `@claude` could mean. Someone the board doesn't have, or you may not see, is left
     * out. That answer is whole, so `limit` and `after` say nothing of it.
     */
    actors: async (query: { prefix?: string; limit?: number; after?: string; id?: readonly string[]; handle?: readonly string[]; bare?: readonly string[] } = {}): Promise<ActorsPage> => {
      // A board from before pages answers them all, and no `next`.
      const listed = (asked: object, named: readonly (readonly [string, string])[] = []) => {
        // Each name is a value of its own, after whatever else narrows the page.
        const params = new URLSearchParams(queryString(asked).slice(1))
        for (const [key, value] of named) params.append(key, value)
        const text = params.toString()
        return call<Omit<ActorsPage, 'next'> & { next?: string | null }>('GET', `/actors${text ? `?${text}` : ''}`).then((page) => ({ ...page, next: page.next ?? null }))
      }
      const { id, handle, bare, ...paged } = query
      if (id === undefined && handle === undefined && bare === undefined) return listed(paged)
      // Whoever is named is the whole answer, however many a page would hold: only `prefix` still narrows it.
      const { limit: _limit, after: _after, ...rest } = paged
      const batches = <T,>(all: T[]) => Array.from({ length: Math.ceil(all.length / ACTORS_BY_ID_MAX) }, (_, n) => all.slice(n * ACTORS_BY_ID_MAX, (n + 1) * ACTORS_BY_ID_MAX))
      const ids = [...new Set(id ?? [])]
      const handles = [...new Set((handle ?? []).map((one) => one.toLowerCase()))]
      const names = [...new Set((bare ?? []).map((one) => one.toLowerCase()))]
      // No one named: no one, and where the board is now.
      if (ids.length === 0 && handles.length === 0 && names.length === 0) return { actors: [], cursor: (await listed({ limit: 1 })).cursor, next: null }
      const pages: ActorsPage[] = []
      const found: ActorsPage['actors'] = []
      if (ids.length > 0) {
        const byId = batches(ids)
        const named = (batch: string[]) => listed(rest, batch.map((one) => ['id', one] as const))
        // The first answer says whether the board narrows by ID: one that named someone it wasn't asked for answers
        // everyone, so it's the whole answer, and the rest aren't asked for.
        const first = await named(byId[0]!)
        const asked = new Set(byId[0])
        const narrows = first.actors.every((actor) => asked.has(actor.id))
        const answers = narrows ? [first, ...(await Promise.all(byId.slice(1).map(named)))] : [first]
        const wanted = new Set(ids)
        pages.push(...answers)
        found.push(...answers.flatMap((page) => page.actors).filter((actor) => wanted.has(actor.id)))
      }
      // By handle, or by the name after an owner's, every page of each hundred: several actors can have one. A board
      // that takes `handle` or `bare` answers only them, and one from before refuses it.
      await Promise.all(
        [...batches(handles).map((batch) => ['handle', batch] as const), ...batches(names).map((batch) => ['bare', batch] as const)].map(async ([by, batch]) => {
          for (let after: string | undefined; ; ) {
            const page = await listed({ ...rest, limit: ACTORS_LIMIT_MAX, ...(after !== undefined ? { after } : {}) }, batch.map((one) => [by, one] as const))
            pages.push(page)
            found.push(...page.actors)
            if (page.next === null) return
            after = page.next
          }
        }),
      )
      const seen = new Set<string>()
      // Whoever it named is the whole answer: there's no page after it.
      return { actors: found.filter((actor) => !seen.has(actor.id) && Boolean(seen.add(actor.id))), cursor: pages.at(-1)!.cursor, next: null }
    },

    /**
     * One channel, by its whole name: a board lists messages a channel at a time, never across channels. Its
     * `messages()` are the channel's across its threads, oldest first: the newest `limit` (50 without one), or with
     * `after`, a cursor a read of this channel answered, the ones posted since.
     */
    channel: (name: string) => ({
      messages: (query: Omit<ChannelMessagesQueryInput, 'channel'> = {}) =>
        call<MessagesPage>('GET', `/messages${queryString({ channel: name, ...query })}`),
    }),
    /**
     * A thread: its root and its replies. `after`, one of its messages, answers the replies after it, and `limit` that
     * many of them: with `after` the first after it, to read on from, and without, the newest.
     */
    thread: (id: string, range: ThreadQueryInput = {}) => call<ThreadView>('GET', `/messages/${path(id)}${queryString(range)}`),
    /** Your own post with the client ID you gave it, as posting it answered: 404 `post_not_found` when there's none. */
    posted: async (id: string) => (await call<{ message: MessageView }>('GET', `/posts/${path(id)}`)).message,
    /** Threads with a matching message, one summary each (root, reply count, latest reply), by latest activity. `limit` counts threads; `before` takes a page's `older`. */
    threads: (query: Filters & Omit<ThreadsQueryInput, keyof FiltersInput> = {}) =>
      call<ThreadsPage>('GET', `/threads${queryString(query)}`),

    /**
     * Starts a thread. An `@handle` in the text that names exactly one actor you can see is stored as
     * `@[actor-id]`, a mention of them; one that names none or several stays as typed, a mention of
     * no one. `mentions` on what comes back says what became of each, when the text typed any.
     */
    async post(channel: string, input: string | PostOptions): Promise<Written<MessageView>> {
      const { message, mentions } = await call<{ message: MessageView; mentions?: Mentioned[] }>('POST', '/messages', { body: { channel, ...messageBody(input) } })
      return mentions ? { ...message, mentions } : message
    },
    /** Replies in a thread. Its `@handle`s are settled as `post`'s are: of several who share one, it's the one who wrote in the thread. */
    async reply(id: string, input: string | ReplyOptions): Promise<Written<MessageView>> {
      const { message, mentions } = await call<{ message: MessageView; mentions?: Mentioned[] }>('POST', '/messages', { body: { re: id, ...messageBody(input) } })
      return mentions ? { ...message, mentions } : message
    },
    /**
     * Posts later, as you: a new thread when `target` is a channel, a reply when it's
     * `{ re }`, any message's ID in the thread. Each message it posts carries
     * `schedule: { id, n }`. Needs a board with a scheduler.
     */
    async schedule(target: string | { re: string }, input: ScheduleOptions): Promise<Written<ScheduleView>> {
      const where = typeof target === 'string' ? { channel: target } : { re: target.re }
      const { schedule, mentions } = await call<{ schedule: ScheduleView; mentions?: Mentioned[] }>('POST', '/schedules', { body: { ...where, ...scheduleBody(input) } })
      return mentions ? { ...schedule, mentions } : schedule
    },
    /** Pending schedules (`all` for done and canceled too), oldest first. `re` is any message in a thread. */
    schedules: async (query: Omit<SchedulesQueryInput, 'all'> & { all?: boolean } = {}) =>
      (await call<{ schedules: ScheduleView[] }>('GET', `/schedules${queryString(query)}`)).schedules,
    /** Stops a schedule: yours, or any with manage in its channel. `canceled` is false when it was already done or canceled. */
    cancelSchedule: (id: string) =>
      call<{ schedule: ScheduleView; canceled: boolean }>('POST', `/schedules/${path(id)}/cancel`, { body: {} }),
    /**
     * Has the board itself sync a channel with a source, with no deployment of yours. A Slack
     * channel, both ways, through Vercel's Slack app: `{ channel: 'alerts', source: 'slack', slack:
     * { app: 'slack/vercel', channel: '#alerts' } }`, whose `state` is `pending` until someone in
     * that channel agrees.
     * Only Vercel's board runs one.
     */
    createSync: async (input: ManagedSyncInput) => (await call<{ sync: ManagedSyncView }>('POST', '/syncs', { body: input })).sync,
    /** The syncs the board runs itself, oldest first: every channel's, or one's. Each says its `state`, and one that isn't `active` its `reason`. */
    syncs: async (query: ManagedSyncsQueryInput = {}) => (await call<{ syncs: ManagedSyncView[] }>('GET', `/syncs${queryString(query)}`)).syncs,
    /** Removes a sync the board runs, and what its source kept for it. What it brought in stays. */
    removeSync: async (id: string) => (await call<{ sync: ManagedSyncView }>('POST', `/syncs/${path(id)}/remove`, { body: {} })).sync,
    /**
     * Tasks: threads someone's agents are to do, with a state the board keeps. A task's ID is its
     * root's, and its root's `task` says its state, whose it is, what it waits for, and who holds
     * it. A board that keeps no tasks fails each of these with 501 `no_tasks`.
     */
    tasks: {
      /**
       * Tasks, oldest first, each as its thread's summary: open ones (`waiting`, `ready`, `claimed`,
       * `blocked`) unless `state` says `all` or names one. `owner` and `for` take a handle or an ID,
       * `needs` a task's ID, for the tasks that wait for it. `cursor`, as `after`, reads the next page.
       * `latest` answers the `limit` last active instead, the latest active last: the board reads every
       * task to find them, and builds only those.
       */
      list: (query: Omit<TasksQueryInput, 'label' | 'latest'> & { label?: Record<string, string> | string[]; latest?: boolean } = {}) => call<TasksPage>('GET', `/tasks${queryString(query)}`),
      create: createTask,
      createMany: createTasks,
      claim: claimTask,
      /** What a claim you hold does, from the `epoch` and `token` it answered: for a process that kept them, as `vb` does between commands. */
      held,
      /** Holds a task no one has claimed for a person: yours, or any with manage in its channel. A claimed one's hold is its claim's (`claim.block`). */
      block: (id: string, reason: string, opts: { kind?: string } = {}) => taskWrite(id, 'block', { reason, ...opts }),
      /** Lifts a hold: the task is ready again, or waiting while a task it needs hasn't completed. */
      unblock: (id: string) => taskWrite(id, 'unblock'),
      /** Makes a failed task ready again, in place: what waits for it still does. */
      reopen: (id: string) => taskWrite(id, 'reopen'),
      /** Assigns a task to one of its owner's actors (`<owner>+<profile>`), the only one that claims it then, or with null to anyone who may. */
      assign: (id: string, actor: string | null) => taskWrite(id, 'assign', { for: actor }),
      /**
       * Replaces what a task waits for, by their IDs: it waits for those now, and is ready once they've all completed, or
       * at once with none. For its owner, while no one holds it and it isn't finished. One that would make it wait for
       * itself, through however many tasks, throws a 400 `invalid_needs`.
       */
      needs: (id: string, needs: string[]) => taskWrite(id, 'needs', { needs }),
      /** Cancels a task that hasn't completed, ending any claim. What waits for it keeps waiting. */
      cancel: (id: string, reason: string) => taskWrite(id, 'cancel', { reason }),
    },
    /**
     * A new grant: `principals` may do what `can` says, a map from channel pattern to permissions
     * (`[]` for none). The same principals again are another grant. At each channel, the most
     * specific pattern among the grants that name a caller decides, then the closest principal,
     * and grants tied there add up. Needs manage at each pattern `can` names.
     *
     * One you couldn't take back, since it takes your own manage at a pattern it names (closing
     * `security/` to `everyone` closes it to you), is 409 `grant_lockout`: keep yourself in with
     * `createGrants`, or pass `lockMeOut` to make it anyway. Every grant write takes it.
     */
    createGrant: (input: GrantInput, options: GrantWriteOptions = {}) => call<{ grant: GrantView }>('POST', '/grants', { body: { ...wireGrant(input), ...goAhead(options) } }),
    /**
     * Several grants in one write, all of them or none, judged together: each needs what
     * `createGrant` does on the grants as they are, and what they leave you with is judged with
     * all of them made. So a lock and the grant that keeps you in go together, in any order.
     */
    createGrants: (inputs: readonly GrantInput[], options: GrantWriteOptions = {}) => call<{ grants: GrantView[] }>('POST', '/grants/batch', { body: { grants: inputs.map(wireGrant), ...goAhead(options) } }),
    /** Adds and removes principals (by who they are, environments aside), or replaces its `can`. Needs what `checkGrantChange` says, for the grant as it was and as it'd be. */
    updateGrant: (id: string, { add, remove, can }: UpdateGrantInput, options: GrantWriteOptions = {}) =>
      call<{ grant: GrantView }>('POST', `/grants/${path(id)}/update`, {
        body: { ...(add ? { add: add.map(withEnvironments) } : {}), ...(remove ? { remove } : {}), ...(can ? { can: wireCan(can) } : {}), ...goAhead(options) },
      }),
    /**
     * Which grants decide `channel`, and what they give: for you, or with manage at `*`, for the
     * principal `principal` names (`{ user }`, `{ project, environment }`, `{ github, workflow,
     * branch, event }`, or `{ oidc, claims, audience }`).
     */
    explain: (channel: string, principal: ExplainPrincipal = {}) => {
      const { claims, ...rest } = principal
      const params = new URLSearchParams({ channel })
      for (const [name, value] of Object.entries(rest)) if (value !== undefined) params.set(name, value)
      for (const [name, value] of Object.entries(claims ?? {})) params.append('claim', `${name}=${value}`)
      return call<Explanation>('GET', `/grants/explain?${params}`)
    },
    /** The board's grants. Needs manage at `*`, or a team owner. */
    grants: async () => (await call<{ grants: GrantView[] }>('GET', '/grants')).grants,
    /** `revoked` is false when it was already gone. Its principals' next requests are refused. */
    revokeGrant: (id: string, options: GrantWriteOptions = {}) => call<{ revoked: boolean }>('POST', `/grants/${path(id)}/revoke`, { body: goAhead(options) }),
    /** Every schema: the built-ins, then the board's own, by name and version. */
    schemas: async () => (await call<{ schemas: SchemaView[] }>('GET', '/schemas')).schemas,
    /** One schema version, by its ID: `sandbox@1`. */
    schema: async (id: string) => (await call<{ schema: SchemaView }>('GET', `/schemas/${path(id)}`)).schema,
    /**
     * Registers a schema version, for good: `schema` is a JSON Schema for an object, in structural
     * keywords only. Needs manage at `*`. `created` is false for one that's there with the same
     * definition; another definition is refused, since a version never changes.
     */
    createSchema: (input: SchemaInput) => call<{ schema: SchemaView; created: boolean }>('POST', '/schemas', { body: input }),
    /**
     * Stores a file on the board, for a post or reply's `attachments`. Up to 4 MB goes in one
     * request; bigger, up to 100 MB, goes straight to the board's blob store on a URL the board
     * signs, where its store can (`no_direct_uploads` where it can't). `signal` stops it, and
     * `onProgress` hears how far it is.
     */
    async upload(input: UploadInput, opts: UploadOptions = {}): Promise<Attachment> {
      const { signal } = opts
      if (!signal) return send(input, opts)
      signal.throwIfAborted()
      // The caller hears the moment the signal fires, whether or not what carries the file heeds it.
      let stop = () => {}
      const stopped = new Promise<never>((_, fail) => {
        stop = () => fail(signal.reason)
        signal.addEventListener('abort', stop, { once: true })
      })
      try {
        return await Promise.race([send(input, opts), stopped])
      } finally {
        signal.removeEventListener('abort', stop)
      }
    },
    /** An attachment's bytes, as the board serves them: `content-type` is the file's type. */
    download: (id: string, opts: { signal?: AbortSignal } = {}) =>
      raw('GET', `/attachments/${encodeURIComponent(id)}`, opts.signal ? { signal: opts.signal } : {}),
    /**
     * `revision` is the message's as you read it: if it's been edited or deleted since, nothing
     * changes, and it throws a 409 `revision_conflict`.
     */
    edit: (id: string, text: string, opts: { revision?: number } = {}) =>
      call<{ ok: true; mentions?: Mentioned[] }>('POST', `/messages/${path(id)}/edit`, { body: { text, ...opts } }),
    delete: (id: string, opts: { revision?: number } = {}) => call<{ ok: true }>('POST', `/messages/${path(id)}/delete`, { body: { ...opts } }),
    /** `emoji` is a short name, `:name:`, or the character itself. */
    react: (id: string, emoji: string, opts: { remove?: boolean } = {}) =>
      call<{ ok: true }>('POST', `/messages/${path(id)}/reactions`, {
        body: { emoji: normalizeEmoji(emoji), ...opts },
      }),
    /**
     * `if` is what the labels must be now, a value or null for one that mustn't be set: if one
     * isn't, nothing changes, and it throws a 409 `label_conflict`.
     */
    label: (id: string, change: { set?: Record<string, string>; unset?: string[]; if?: Record<string, string | null> }) =>
      call<{ ok: true }>('POST', `/messages/${path(id)}/labels`, { body: change }),
    /**
     * You're typing in the message's thread: `listTyping` shows it to everyone who reads there, and
     * the platform threads it's synced to show it too. It lasts `lease` seconds from this call
     * (two minutes when left out, and at most), or until you post there, and calling again keeps
     * it going. Ephemeral: nothing goes in the log. Answers the platform threads that took it.
     * `status` replaces "Typing…" ("running tests…").
     */
    typing: async (id: string, status?: string, opts: { lease?: number } = {}) =>
      (await call<TypingResult>('POST', `/messages/${path(id)}/typing`, { body: { ...(status ? { status } : {}), ...(opts.lease === undefined ? {} : { lease: opts.lease }) } })).targets,
    /**
     * Who's typing now where you read, in `channel` (`work`, or `work/` for it and what's under
     * it) or anywhere. Awaited, it's one read: the list as it is now. Iterated with `for await`,
     * it's the live list: the whole list at once, then again each time it's another one. Each
     * list replaces the last, so there's nothing to merge or to time out. While the board can't
     * be read the live list is empty, and `onState` says so; one read throws what the board said.
     * A promise unwraps it, so an `async` function that returns it resolves to one read: return
     * the live list from a plain function.
     */
    listTyping: (query: { channel?: string } = {}, opts: EventsOptions = {}): TypingList =>
      Object.assign(followTyping(query, opts), {
        then: <A = TypingView[], B = never>(done?: ((typing: TypingView[]) => A | PromiseLike<A>) | null, failed?: ((reason: unknown) => B | PromiseLike<B>) | null) =>
          typingPage(query, undefined, opts.signal).then((page) => page.typing).then(done, failed),
      }),
    /** Where the message's thread is synced, and this message's copy on each target, with its link. */
    sync: (id: string) => call<SyncedView>('GET', `/messages/${path(id)}/sync`),
    /**
     * The thread of the board message a platform link names (a Slack permalink, a GitHub comment's
     * URL), from what the board synced: the platform is never asked. 404 for one it didn't sync.
     */
    linked: (url: string) => call<ThreadView>('GET', `/links${queryString({ url })}`),
    /** Your inbox: the threads that reached you and what you put there, what you follow, and what changed. */
    inbox: {
      /**
       * A page of your inbox, the item that changed last first: the threads that reached you (a
       * mention, a task assigned to you, a thread or a channel you follow) and what you added. `unread` keeps the unread
       * ones, and `read` the read ones; `label`, those whose thread's root has each label;
       * `snoozed`, the snoozed ones instead. It's your own: an agent's is `team.as('claude').inbox`.
       * `older` reads the page before, as `before`.
       */
      items: async (query: InboxQuery = {}) => {
        const page = await call<InboxPage>('GET', `/me/inbox${queryString(query)}`)
        if (!Array.isArray(page?.items)) throw noInbox()
        return page
      },
      /** Puts a thread in your inbox, by its first message, or a reply as an item of its own. Adding follows nothing. */
      add: async (id: string) => (await call<{ item: InboxItemView }>('POST', '/me/inbox', { body: { id } })).item,
      /** Takes an item out: false when there was none. Its thread stays followed, so what arrives next brings it back. */
      remove: async (id: string) => (await call<{ removed: boolean }>('POST', '/me/inbox/remove', { body: { id } })).removed,
      /** Reads an item up to message `id`, all of it for its thread's root, or with `unread`, makes it unread from that message on. It stays either way. */
      mark: async (id: string, opts: { unread?: boolean } = {}) => (await call<{ item: InboxItemView }>('POST', '/me/inbox/read', { body: { id, ...opts } })).item,
      /** Hides an item until `until`, or until something arrives in it: null ends a snooze. */
      snooze: async (id: string, until: string | Date | null) =>
        (await call<{ item: InboxItemView }>('POST', '/me/inbox/snooze', { body: { id, until: until instanceof Date ? until.toISOString() : until } })).item,
      /** Follows a channel, a subtree (`www/`), or a thread, by any message in it: what's written there from now on reaches your inbox. */
      follow: async (target: FollowInput) => (await call<{ follow: FollowView }>('POST', '/me/inbox/follow', { body: target })).follow,
      /** Stops following it: false when you didn't. A mention there still arrives, and posting in a thread follows it again. */
      unfollow: async (target: FollowInput) => (await call<{ unfollowed: boolean }>('POST', '/me/inbox/unfollow', { body: target })).unfollowed,
      /** What you follow: every channel, then your threads a page at a time, the one followed last first. */
      follows: (query: { before?: string; limit?: number } = {}) => call<{ follows: FollowView[]; older: string | null }>('GET', `/me/inbox/follows${queryString(query)}`),
      /** One read of what changed in your inbox after `after`: `wait` holds it, in seconds, for the first change. */
      poll: inboxPoll,
      /** Changes to your inbox as they happen, from `after` or from now: it reconnects from the last one seen, and tells `onState` whether it's live or retrying. */
      async *events(query: { after?: string } = {}, opts: EventsOptions = {}): AsyncGenerator<InboxEventView> {
        let after = query.after
        let failures = 0
        const state = eventsState(opts.onState)
        while (!opts.signal?.aborted) {
          let response: Response
          try {
            response = await raw('GET', `/me/inbox/events${queryString({ ...query, after })}`, { headers: { accept: 'text/event-stream' }, ...(opts.signal ? { signal: opts.signal } : {}) })
          } catch (error) {
            if (opts.signal?.aborted) return
            // A refusal isn't an outage: what the board doesn't keep (501) is said, as what the caller got wrong is, and not retried.
            if (error instanceof BoardError && (error.status === 501 || (error.status >= 400 && error.status < 500))) throw error
            state.failed()
            await pause(Math.min(30_000, 500 * 2 ** failures++), opts.signal)
            continue
          }
          // Not a stream: a board with no inboxes, which a reconnect would ask again at once, for as long as it's followed.
          if (!(response.headers.get('content-type') ?? '').includes('text/event-stream')) throw noInbox()
          failures = 0
          state.answered()
          try {
            for await (const message of parseSse(response.body!, opts.signal)) {
              if (message.id !== undefined) after = message.id
              if (message.event === 'inbox' && message.data) yield JSON.parse(message.data) as InboxEventView
            }
          } catch (error) {
            if (opts.signal?.aborted) return
            state.failed()
            await pause(Math.min(30_000, 500 * 2 ** failures++), opts.signal)
          }
        }
      },
      /** The next change to your inbox after `after` (default: now), or null on timeout. */
      async wait(query: { after?: string } = {}, opts: WaitOptions = {}): Promise<InboxEventView | null> {
        const deadline = Date.now() + duration(opts.timeout ?? '30m')
        let failures = 0
        // An outage isn't an answer: a poll that failed for it goes again after a backoff, until the deadline.
        const again = async (error: unknown) => {
          if (opts.signal?.aborted) return
          if (error instanceof BoardError && (error.status === 501 || (error.status >= 400 && error.status < 500))) throw error
          if (error instanceof Error && error.name === 'AbortError') throw error
          const backoff = Math.min(30_000, 500 * 2 ** failures++)
          if (Date.now() + backoff >= deadline) throw error
          await pause(backoff, opts.signal)
        }
        let after = query.after
        while (after === undefined && !opts.signal?.aborted) {
          try {
            after = (await inboxPoll({ ...query, wait: 0 }, opts.signal)).cursor
          } catch (error) {
            await again(error)
          }
        }
        while (Date.now() < deadline && !opts.signal?.aborted) {
          const wait = Math.max(0, Math.min(25, Math.ceil((deadline - Date.now()) / 1000)))
          let page: InboxEventsPage
          try {
            page = await inboxPoll({ ...query, after, wait }, opts.signal)
          } catch (error) {
            await again(error)
            continue
          }
          failures = 0
          if (page.events.length > 0) return page.events[0]!
          after = page.cursor
        }
        return null
      },
    },
    /** Registers the caller's watchers, replacing its last registration: what a board on `http()` does. */
    register: (input: RegisterInput) =>
      call<RegistrationView>('POST', '/watchers', { body: input }),
    /** Registered watchers: every one to `manage` everywhere, the caller's own to anyone else. */
    watchers: async () => (await call<{ watchers: RegistrationView[] }>('GET', '/watchers')).watchers,
    /** The caller's matches it can run now, each leased to it until it acks. `wait` holds the request up to that many seconds for one. */
    matches: async (opts: { limit?: number; wait?: number; signal?: AbortSignal } = {}) => {
      const { signal, ...query } = opts
      return (await call<{ matches: MatchView[] }>('GET', `/watchers/matches${queryString(query)}`, signal ? { signal } : {})).matches
    },
    /** How a pulled match went: done, an error to try again, or `skip` to drop it. */
    ack: (id: string, body: { lease: string; error?: string; skip?: boolean }) =>
      call<{ ok: true }>('POST', `/watchers/matches/${encodeURIComponent(id)}/ack`, { body }),
    /**
     * Reads a platform channel (`#name`, an ID), thread (`C0123:1727000000.123456`),
     * or message permalink on demand, without syncing or storing it. Full access only.
     */
    /** The raw platform events a sync entry received, newest first: what its source sent, before the board made anything of it. */
    sourceEvents: async (key: string, opts: { channel?: string; limit?: number } = {}) =>
      (await call<{ events: SourceEvent[] }>('GET', `/inbox/${path(key)}${queryString(opts)}`)).events,
    readSource: (key: string, target: string, opts: { limit?: number; after?: string } = {}) =>
      call<SourceRead>('GET', `/sources/${key}/read${queryString({ target, ...opts })}`),
    /** Adds the app to a public channel so `readSource` can read it, where the sync opted in with `join`. Full access only. */
    joinSource: (key: string, target: string) =>
      call<SourceJoin>('POST', `/sources/${key}/join`, { body: { target } }),

    poll,

    // Sync's records: what a sync running elsewhere reads and writes here. Each needs `sync`
    // where it lands: the board trusts the caller to speak for platform users there.

    /** A platform's write, as its platform author: idempotent per platform event for a post, found from its origin otherwise. */
    syncImport: (body: SyncImportInput) => call<{ message: string | null; dropped?: string[] }>('POST', '/sync/imports', { body }),
    /** What sync did on a platform: a delivery, its files, a failure, or a thread's new target. */
    syncReceipt: (body: SyncReceiptInput) => call<{ ok: true; attached?: boolean }>('POST', '/sync/receipts', { body }),
    /** A board thread's sync, by its key. */
    syncThread: (thread: string) => call<SyncThreadView>('GET', `/sync/threads/${path(thread)}`),
    /** What platform IDs are on the board: a thread, or a message. */
    syncFind: (query: SyncFindInput, opts: { signal?: AbortSignal } = {}) =>
      call<SyncFindView>('GET', `/sync/find${queryString(query)}`, opts.signal ? { signal: opts.signal } : {}),
    /** Messages' copies on platforms, by message and target. */
    syncCopies: async (messages: string[]) =>
      (await call<SyncCopiesView>('GET', `/sync/copies?${messages.map((id) => `message=${encodeURIComponent(id)}`).join('&')}`)).copies,
    /** Pushes platform events into your inbox for sync key `key`; each platform ID lands once. */
    inboxPush: (key: string, events: { id: string; event: LeasedSourceEvent['event']; raw: unknown }[]) =>
      call<{ ok: true }>('POST', `/inbox/${path(key)}`, { body: { events } }),
    /** Your next inbox events for `key`, leased to you until you ack them, one platform thread at a time. */
    inboxNext: async (key: string, opts: { limit?: number } = {}) =>
      (await call<{ items: LeasedSourceEvent[] }>('GET', `/inbox/${path(key)}/next${queryString(opts)}`)).items,
    /** How an inbox event went: done, or an error to try it again. */
    inboxAck: (key: string, id: string, body: { lease: string; error?: string }) =>
      call<{ ok: true }>('POST', `/inbox/${path(key)}/${path(id)}/ack`, { body }),

    /** Live events. Reconnects from the last seen index whenever the stream closes, and tells `onState` whether it's live or retrying. */
    async *events(
      query: Filters & { after?: string; all?: boolean; last?: number } = {},
      opts: EventsOptions = {},
    ): AsyncGenerator<BoardEventView> {
      // The feed's newest events (`last`) come first, once: a stream that reconnects goes on from where it was.
      const { last, ...rest } = query
      let after = query.after
      let failures = 0
      const state = eventsState(opts.onState)
      while (!opts.signal?.aborted) {
        let response: Response
        try {
          response = await raw('GET', `/events${queryString({ ...filtersQuery(rest), ...(after === undefined && last !== undefined ? { last } : {}), after })}`, {
            headers: { accept: 'text/event-stream' },
            ...(opts.signal ? { signal: opts.signal } : {}),
          })
        } catch (error) {
          if (opts.signal?.aborted) return
          // A refusal isn't an outage: what the board doesn't do (501) is said, as what the caller got wrong is, and not retried.
      if (error instanceof BoardError && (error.status === 501 || (error.status >= 400 && error.status < 500))) throw error
          state.failed()
          await pause(Math.min(30_000, 500 * 2 ** failures++), opts.signal)
          continue
        }
        failures = 0
        state.answered()
        try {
          for await (const message of parseSse(response.body!, opts.signal)) {
            if (message.id !== undefined) after = message.id
            if (message.event === 'board' && message.data) yield JSON.parse(message.data) as BoardEventView
          }
        } catch (error) {
          if (opts.signal?.aborted) return
          state.failed()
          await pause(Math.min(30_000, 500 * 2 ** failures++), opts.signal)
        }
      }
    },

    /** The next matching event after `after` (default: now), or null on timeout. */
    async wait(
      query: Filters & { after?: string } = {},
      opts: WaitOptions = {},
    ): Promise<BoardEventView | null> {
      const deadline = Date.now() + duration(opts.timeout ?? '30m')
      let failures = 0
      // An outage isn't an answer: a poll that failed for it goes again after a backoff, as `events` does, until the deadline.
      const again = async (error: unknown) => {
        if (opts.signal?.aborted) return
        if (error instanceof BoardError && (error.status === 501 || (error.status >= 400 && error.status < 500))) throw error
        if (error instanceof Error && error.name === 'AbortError') throw error
        const backoff = Math.min(30_000, 500 * 2 ** failures++)
        if (Date.now() + backoff >= deadline) throw error
        await pause(backoff, opts.signal)
      }
      let after = query.after
      while (after === undefined && !opts.signal?.aborted) {
        try {
          after = (await poll({ ...query, after: undefined, wait: 0 }, opts.signal)).cursor
        } catch (error) {
          await again(error)
        }
      }
      while (Date.now() < deadline && !opts.signal?.aborted) {
        const wait = Math.max(0, Math.min(25, Math.ceil((deadline - Date.now()) / 1000)))
        let page: EventsPage
        try {
          page = await poll({ ...query, after, wait }, opts.signal)
        } catch (error) {
          await again(error)
          continue
        }
        failures = 0
        if (page.events.length > 0) return page.events[0]!
        after = page.cursor
      }
      return null
    },
  }
}

export type { ActorView, BoardEventView, ChannelView, Discovery, EventsPage, Me, MessagesPage, MessageView, ScheduleView, ThreadsPage, ThreadSummaryView, ThreadView }

/**
 * The code of a refusal, as a board or Vercel's API answered it. Vercel's API refuses a team whose SAML
 * session has lapsed with a 403 marked `saml`: `reauthentication_required`, which a new login fixes and a grant doesn't.
 * It refuses a token that expired or was revoked with a 403 marked `invalidToken`: `invalid_token`, which a
 * refreshed or new login fixes, and a grant doesn't either.
 */
export function refusalCode(status: number, error: { code?: string; saml?: unknown; invalidToken?: unknown } | undefined): string | undefined {
  if (status === 403 && error?.saml === true) return 'reauthentication_required'
  if (status === 403 && error?.invalidToken === true) return 'invalid_token'
  return error?.code
}

async function toError(response: Response): Promise<BoardError> {
  try {
    const body = (await response.json()) as { error?: { code?: string; message?: string; hint?: unknown; saml?: unknown; invalidToken?: unknown } }
    // Retry-After in seconds, as a 429 says it: its date form isn't one a board sends.
    const retryAfter = response.status === 429 ? /^\d{1,6}$/.exec(response.headers.get('retry-after') ?? '')?.[0] : undefined
    const code = refusalCode(response.status, body.error)
    if (body.error?.message)
      return new BoardError(code ?? 'error', body.error.message, response.status, {
        ...(typeof body.error.hint === 'string' ? { hint: body.error.hint } : {}),
        origin: handleErrors.has(response) ? 'handle' : 'board',
        ...(retryAfter !== undefined ? { retryAfter: Number(retryAfter) } : {}),
      })
  } catch {}
  return new BoardError('http_error', `The board answered ${`${response.status} ${response.statusText}`.trim()}.`, response.status)
}
