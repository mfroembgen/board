import { idempotentId, reducer } from 'experimental-a2'
import { createServer, type A2Store } from 'experimental-a2/server'
import type { Protocol } from '../api/protocol.ts'
import { INBOX_LIMIT_DEFAULT, INBOX_LOOK_MAX, type FollowView, type InboxChange, type InboxEventView, type InboxItemView, type InboxReason, type InboxTaskNews } from '../api/routes.ts'
import { followingSession, readersContract, readerSession, type ReaderEvent } from '../contract/contract.ts'
import type { BoardEvent } from '../contract/events.ts'
import { channelOfPost, pathNow, type Message } from '../contract/folds.ts'
import { mentionedActors, mentionTerm } from '../contract/mentions.ts'
import { own, setOwn } from '../contract/own.ts'
import { actorsReducer, assignedReducer } from '../contract/reducers.ts'
import { authorize, type Access } from './access.ts'
import type { Known } from './auth.ts'
import type { BoardSession } from './a2.ts'
import type { Identity } from './backend.ts'
import { badRequest, notFound } from './errors.ts'
import { indexOf, ref, view, wasRenamed } from './feed.ts'
import type { IdentityEvidence } from './identities.ts'
import type { BoardReads } from './reads.ts'

type InboxViewer = Identity & { evidenceFor: (access: Access) => Promise<IdentityEvidence> }

/** How many messages an item keeps as unread: one with more says this many. */
const UNREAD_MAX = 1000
/** How many events one read looks at: of a reader's session for what changed, and of the board's log for what's theirs. */
const PAGE = 200

/**
 * What reached a reader: a message, where it was written and why it's theirs, or with `task`, what
 * its thread's task did. `arrived` is its board index: the message's own, or the task event's.
 */
type Arrival = { thread: number; arrived: number; channel: string; reasons: InboxReason[]; at: number; task?: InboxTaskNews }

/** Something its reader follows: since `when`, and `order` is where it stands among everything they followed, the index of its event in their `following` session. */
type Followed = { when: number; order: number }

/**
 * What decides what's one reader's: what they follow now, and how far the board's log has been
 * gone through for them. A follow or its end is written only once the log has been gone through
 * to where it's asked, so what's looked at after goes by what's here.
 */
type FollowingState = {
  /** The board index the log has been gone through to: the next request starts after it. */
  taken: number
  /** By channel, or `www/` for it and its subtree. */
  channels: Record<string, Followed>
  /** By the thread's root, with how it's followed: they posted in it (`posted` is their newest post there), asked to, or were mentioned in it, whichever came last. */
  threads: Record<string, Followed & { by: FollowView['by']; posted?: number }>
  /** The threads they left, by the root: quiet whatever channel they follow covers it, until they post in it, are mentioned in it, or ask to follow it. */
  left: Record<string, true>
}

const followingReducer = reducer({
  contract: readersContract,
  name: 'board.following.v2',
  initialState: { taken: 0, channels: {}, threads: {}, left: {} } as FollowingState,
}).fold((state, event) => {
  const said = new Date(event.createdAt).getTime()
  switch (event.type) {
    case 'channel.followed':
      setOwn(state.channels, event.payload.channel, { when: said, order: event.index })
      break
    case 'channel.unfollowed':
      delete state.channels[event.payload.channel]
      break
    case 'thread.followed':
      setOwn(state.threads, String(event.payload.thread), { by: event.payload.by ?? 'asked', when: event.payload.when ?? said, order: event.index })
      delete state.left[String(event.payload.thread)]
      break
    case 'thread.unfollowed':
      delete state.threads[String(event.payload.thread)]
      setOwn(state.left, String(event.payload.thread), true)
      break
    case 'thread.posted':
      setOwn(state.threads, String(event.payload.thread), { by: 'posted', posted: event.payload.at, when: event.payload.when, order: event.index })
      delete state.left[String(event.payload.thread)]
      break
    case 'log.taken':
      state.taken = Math.max(state.taken, event.payload.through)
      break
  }
  return state
})

/** An item as the fold keeps it. */
type Item = {
  reader: string
  thread: number
  message: number | null
  channel: string
  reasons: InboxReason[]
  /** Read through this message: what arrived up to it isn't unread. */
  read: number
  /** The messages that arrived after `read`, oldest first. */
  unread: number[]
  /** What its task last did that reached its reader, and the board index of the event that says so: null once they read past it. */
  task: { news: InboxTaskNews; at: number } | null
  /** Until when it's snoozed, in epoch milliseconds. */
  snoozed: number | null
  /** When something last arrived in it, it was added, or its snooze's time ran out, in epoch milliseconds. */
  at: number
  /** The index, in its reader's session, of what put it where it is in the list: the higher, the newer. */
  order: number
  /** The index of what last changed it, in its reader's session. */
  version: number
  /** What that was. */
  change: InboxChange
  /**
   * What last came to it that its reader didn't do, a message or its task's news arriving or its snooze running out,
   * and the index of it in its reader's session. A read from before it is told that, whatever its
   * reader did to the item since: a mark that came after an arrival doesn't hide it.
   */
  came: { version: number; change: 'arrived' | 'woke' } | null
}

/** One actor's inbox: its items, each by `keyOf`. */
type ReaderState = { items: Record<string, Item> }

/** An item's key in its reader's inbox: a thread's, or a message's own. */
const keyOf = (item: { thread: number; message: number | null }) => (item.message === null ? `t${item.thread}` : `m${item.message}`)

const REASONS: readonly InboxReason[] = ['mention', 'task', 'thread', 'channel', 'added']

/** Whether an item has something its reader hasn't read: a message that arrived, or what its task did. */
const isUnread = (item: Item) => item.unread.length > 0 || item.task !== null

/** `reasons` with `more`, each once, in one order. */
const withReasons = (reasons: readonly InboxReason[], more: readonly InboxReason[]) => REASONS.filter((reason) => reasons.includes(reason) || more.includes(reason))

const readerReducer = reducer({
  contract: readersContract,
  // v7 folds `channel.renamed`: a snapshot an older deployment made may have passed one by.
  name: 'board.reader.v7',
  initialState: { items: {} } as ReaderState,
}).fold((state, event) => {
  if (event.type === 'channel.renamed') {
    for (const item of Object.values(state.items)) if (item.channel === event.payload.from) item.channel = event.payload.to
    return state
  }
  if (!event.type.startsWith('item.')) return state
  const { payload } = event as Extract<ReaderEvent, { type: `item.${string}` }>
  const { items } = state
  const key = keyOf(payload)
  const found = own(items, key)
  const at = new Date(event.createdAt).getTime()
  /** What this event did to its item, when it did anything. */
  let change: InboxChange | null = null
  switch (event.type) {
    case 'item.arrived': {
      const { arrived } = event.payload
      // When it was written: a request takes it in later, and says so.
      const at = event.payload.at ?? new Date(event.createdAt).getTime()
      const item = found ?? setOwn(items, key, { reader: payload.reader, thread: payload.thread, message: null, channel: event.payload.channel, reasons: [], read: arrived - 1, unread: [], task: null, snoozed: null, at, order: event.index, version: event.index, change: 'arrived', came: null })
      // Its task's news is no message: it counts as none, and the item says the last of it.
      if (event.payload.task !== undefined) {
        if (arrived > item.read) item.task = { news: event.payload.task, at: arrived }
      } else if (arrived > item.read && !item.unread.includes(arrived)) item.unread = [...item.unread, arrived].slice(-UNREAD_MAX)
      item.reasons = withReasons(item.reasons, event.payload.reasons)
      item.snoozed = null
      item.at = at
      item.order = event.index
      item.came = { version: event.index, change: 'arrived' }
      change = 'arrived'
      break
    }
    case 'item.added': {
      // One that's there stays as it is: adding it says only that its reader put it there too.
      if (found) found.reasons = withReasons(found.reasons, ['added'])
      else {
        const { last } = event.payload
        setOwn(items, key, { reader: payload.reader, thread: payload.thread, message: payload.message, channel: event.payload.channel, reasons: ['added'], read: last - 1, unread: [last], task: null, snoozed: null, at, order: event.index, version: event.index, change: 'added', came: null })
      }
      change = 'added'
      break
    }
    case 'item.removed':
      delete items[key]
      break
    case 'item.read':
      if (found && event.payload.through > found.read) {
        found.read = event.payload.through
        found.unread = found.unread.filter((id) => id > found.read)
        if (found.task && found.task.at <= found.read) found.task = null
        change = 'read'
      }
      break
    case 'item.unread':
      if (found) {
        found.read = event.payload.from - 1
        found.unread = event.payload.unread
        change = 'unread'
      }
      break
    case 'item.snoozed':
      if (found) {
        found.snoozed = event.payload.until
        // Ended by its reader, it's awake as one whose time ran out is.
        change = event.payload.until === null ? 'woke' : 'snoozed'
      }
      break
    case 'item.woke':
      // Only the snooze it was for: one set since, or ended by what arrived, is another's.
      if (found && found.snoozed === event.payload.until) {
        found.snoozed = null
        found.at = at
        found.order = event.index
        found.came = { version: event.index, change: 'woke' }
        change = 'woke'
      }
      break
  }
  const changed = change === null ? undefined : own(items, key)
  if (changed) {
    changed.version = event.index
    changed.change = change!
  }
  return state
})

/** Whether a followed channel, or `www/` for it and its subtree, covers `channel`. */
const covers = (followed: string, channel: string) => (followed.endsWith('/') ? channel === followed.slice(0, -1) || channel.startsWith(followed) : channel === followed)

/**
 * The channel a follow names: `www` for `www/`, it and its subtree. A follow of a channel is a
 * request's to see, make, and end where it may read that channel: an actor's tokens share its
 * follows, and one that reads less changes nothing of what another gets.
 */
const named = (followed: string) => (followed.endsWith('/') ? followed.slice(0, -1) : followed)

/** An append that holds an event ID already in the log: a retry's, which lands nothing more. */
const duplicate = (error: unknown) => ['PARTIAL_DUPLICATE_BATCH', 'DUPLICATE_EVENT_ID'].includes((error as { code?: string } | null)?.code ?? '')

/** Resolves after `ms`, or when `signal` aborts. */
const paused = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })

/** The longest a timer waits here: Node fires one set further out at once. */
const TIMER_MAX_MS = 2 ** 31 - 1

/** Where a `/me/inbox/follows` page's `older` says the next one goes on: the `order` of its last thread's follow. */
function olderAt(value: string): number {
  if (!/^\d{1,15}$/.test(value)) throw badRequest(`${value} isn't a page of follows on this board`, 'invalid_cursor')
  return Number(value)
}

/**
 * Inboxes on a local board, in sessions of their own beside the board's log: what each actor
 * follows, and what reached them. A post writes nothing here. Each request for an inbox first goes
 * through the board's log from where its reader's last one stopped, and takes in what's theirs
 * (what mentions them, what's written in a thread or a channel they follow); what a reader does to
 * their own (add, remove, read, snooze, follow) they append themselves.
 */
export function createInbox(options: { store?: A2Store | undefined }) {
  let bound: { session: BoardSession; reads: BoardReads; accessNow: (principal: Known) => Promise<Access | null>; actorAccess: (principal: Known) => Promise<Access | null> } | null = null
  const board = () => {
    if (!bound) throw new Error('inboxes used before the board bound them')
    return bound
  }

  const server = createServer({ contract: readersContract, ...(options.store ? { store: options.store } : {}) })
  /** The session that holds `reader`'s inbox: its own, apart from its principal's and from any other profile's. */
  const sessionOf = (reader: string) => server.session(readerSession(reader))

  /** The session that holds what `reader` follows and how far the board's log has been gone through for them: its own too. */
  const followingOf = (reader: string) => server.session(followingSession(reader))

  type ReaderSession = ReturnType<typeof sessionOf>
  type Append = Parameters<ReaderSession['append']>[0]

  /** Appends events whose IDs say what they're for, in order: one a retry or another request already landed lands nothing more. */
  async function once(session: ReaderSession, events: Append[]) {
    if (events.length === 0) return
    try {
      await session.append(...events)
    } catch (error) {
      if (!duplicate(error)) throw error
      // Some are there already: each by itself, so the rest land.
      if (events.length > 1)
        for (const event of events)
          await session.append(event).catch((each: unknown) => {
            if (!duplicate(each)) throw each
          })
    }
  }

  /** Where the board's log is now, with its channels and every rename of one up to there. */
  const head = async () => {
    const { index, state } = await board().reads.channels()
    return { end: index, channels: state }
  }

  /**
   * What an inbox is filled by: what any token of its actor may read as the board has it now,
   * whatever narrows this request, whichever of the actor's tokens it came with, and whenever it
   * began. A repository's runs are one actor with one inbox, though a grant may give a run on one
   * branch more than a run on another: a run that reads less takes in what the other may read, so
   * it can't lose it for them, and is shown none of it. Null once none of them may do anything, as
   * for a wait held past its actor's last grant.
   */
  async function accessOf(identity: Identity): Promise<Access | null> {
    const { id, kind, handle, facts } = identity.principal
    return board().actorAccess({ id, kind, handle, ...(facts ? { facts } : {}) })
  }

  /**
   * The caller with its access as the board has it now, narrowed as this request is: a wait is
   * shown by what it may read when it looks, not when it began. Null once it may do nothing.
   */
  async function current(identity: InboxViewer): Promise<InboxViewer | null> {
    const { id, kind, handle, facts, scope } = identity.principal
    const access = await board().accessNow({ id, kind, handle, ...(facts ? { facts } : {}), ...(scope !== undefined ? { scope } : {}) })
    return access === null ? null : { ...identity, principal: { ...identity.principal, access } }
  }

  /**
   * Where the log is gone through from for a reader nothing was ever written for: just before the
   * first message they wrote or that names them, or the first task assigned to them, since nothing
   * before it can be theirs, and where the tables are when there's none. The tables say which
   * message as far as they've applied the log, and the log is gone through from there.
   */
  async function begins(me: string): Promise<number> {
    const { reads, session } = board()
    const [wrote, named, assigned] = await Promise.all([
      reads.messages({ by: { actors: [me], principals: [] } }, { after: 0, limit: 1 }),
      reads.messages({ mentions: { terms: [mentionTerm(me)], prefixes: [] } }, { after: 0, limit: 1 }),
      session.state(assignedReducer),
    ])
    return Math.min(own(assigned.state, me) ?? Infinity, ...[wrote, named].map(({ messages, position }) => Math.min(messages[0]?.id ?? Infinity, position + 1))) - 1
  }

  /**
   * Takes in what was posted for the caller since their last request: the board's log from where
   * it was gone through for them to its head, so many events at a time, each post looked at once.
   * One of their own follows its thread, and reads their item for it up to itself. Any other is
   * theirs when it mentions them, when they follow its thread, or when a channel they follow
   * covers it and they haven't left its thread, and it arrives in their inbox where its principal may read now. Where it may not,
   * it isn't theirs, and stays so once they're let in: the request passes it over, and nothing is
   * kept of it. A reader's first request starts at the first message that could be theirs
   * (`begins`), not at the board's first.
   *
   * What arrives is written under an ID its reader and its message make, so two requests at once
   * add it once. Then the request says how far it got, with what its reader follows by it: of two
   * that say so, the further stands. A stretch with nothing of theirs and nothing passed over, and
   * not a long one, is said by no write: the next request goes through it again. With `settle`
   * it's said whatever was found, which is what a follow or its end needs: they're written once
   * the log has been gone through, and hold for what's looked at after.
   */
  async function takeIn(identity: Identity, signal?: AbortSignal, settle = false): Promise<void> {
    const { session, reads } = board()
    const me = identity.actor.id
    const mine = followingOf(me)
    const inbox = sessionOf(me)
    let access: Access | null | undefined
    for (;;) {
      signal?.throwIfAborted()
      const { end, channels } = await head()
      const { state, index: said } = await mine.state(followingReducer)
      const from = said === 0 ? await begins(me) : state.taken
      // A follow holds from where the log was gone through to, so a first request that settles says where it starts.
      const unsaid = settle && said === 0
      if (from >= end && !unsaid) return
      const through = Math.min(end, from + PAGE)
      const events = from < through ? ((await session.history({ gte: from + 1, lte: through })) as BoardEvent[]) : []

      /** What this stretch writes to the reader's inbox, and of what they follow, each in the board's order. */
      const arriving: Append[] = []
      const following: Append[] = []
      /** Whether something here was theirs but for where it was written, which they can't read. */
      let passed = false
      // Which threads the reader follows, and which have an item, as this goes.
      const followed = new Map<number, boolean>()
      const follows = (root: number) => followed.get(root) ?? own(state.threads, String(root)) !== undefined
      /** Whether a channel they follow brings them what's in this thread: one that covers `channel`, unless they left the thread and nothing followed it for them since. */
      const channelBrings = (root: number, channel: string) =>
        (follows(root) || own(state.left, String(root)) === undefined) && Object.keys(state.channels).some((each) => covers(each, channel))
      const brought = new Set<number>()
      /** The channels this stretch brought something in, each by the path it had then. */
      const broughtIn = new Set<string>()
      const arrive = async (post: Arrival) => {
        arriving.push({
          type: 'item.arrived',
          id: await idempotentId('board-arrival', me, String(post.arrived)),
          payload: { reader: me, thread: post.thread, message: null, channel: post.channel, arrived: post.arrived, reasons: post.reasons, at: post.at, ...(post.task === undefined ? {} : { task: post.task }) },
        })
        brought.add(post.thread)
        broughtIn.add(post.channel)
        holds?.add(post.channel)
      }
      /** Their own post read their item for its thread up to itself, where there is one. */
      let items: ReaderState['items'] | undefined
      /** The paths the reader has an item in, as this goes: read once a rename is come to. */
      let holds: Set<string> | undefined
      /**
       * A rename moves the reader's items with their channel, in the order the log has it. Only one
       * of a channel they have an item in is written to their inbox: its index is their cursor, and
       * says nothing of a channel that was never theirs.
       */
      const renamed = async (at: number, from: string, to: string) => {
        items ??= (await inbox.state(readerReducer)).state.items
        holds ??= new Set([...Object.values(items).map((item) => item.channel), ...broughtIn])
        if (!holds.delete(from)) return
        holds.add(to)
        arriving.push({ type: 'channel.renamed', id: await idempotentId('board-renamed', me, String(at)), payload: { reader: me, from, to } })
      }
      const readThrough = async (root: number, at: number) => {
        items ??= (await inbox.state(readerReducer)).state.items
        const item = own(items, keyOf({ thread: root, message: null }))
        if (!brought.has(root) && !(item && item.read < at)) return
        arriving.push({ type: 'item.read', id: await idempotentId('board-own-read', me, String(root), String(at)), payload: { reader: me, thread: root, message: null, through: at } })
      }
      /**
       * A mention follows its thread for its reader from here on, unless they follow it. `when` is when it was written, where that isn't now.
       * The follow is written under an ID its reader and the mention make, as their own post's is below: a request that went through the same
       * stretch a moment behind another writes it no second time, so it can't bring back a follow its reader ended in between.
       */
      const mentioned = async (root: number, by: number, when?: number) => {
        if (follows(root)) return
        followed.set(root, true)
        following.push({ type: 'thread.followed', id: await idempotentId('board-mention-follow', me, String(by)), payload: { reader: me, thread: root, by: 'mentioned', ...(when === undefined ? {} : { when }) } })
      }

      /**
       * Whether any token of the reader's actor may read `channel` now. Where none may, what was
       * written there isn't theirs, and the request says it passed something over. Null once none of
       * them may do anything on the board. Their access is read once a request, when something first could be theirs.
       */
      const readsNow = async (channel: string): Promise<boolean | null> => {
        if (access === undefined) access = await accessOf(identity)
        if (access === null) return null
        if (access.readable(channel)) return true
        passed = true
        return false
      }
      /** A task's root as the tables have it once they've applied the event at `at`: where it is now. */
      const taskAt = async (id: number, at: number): Promise<Message | null> => {
        await reads.ensure(at, signal)
        const root = await reads.tables.message(id)
        return root?.task ? root : null
      }
      /**
       * Where a task's news is: its channel by the path it had at `at`, the event that's the news,
       * and by the one it has now. The tables have the path it has as far as they've applied the
       * log. On a board where a channel was ever renamed that may be past `at`, so it's read from
       * the log as a post's is: the path its root was written under, and each rename of it since.
       */
      const placeOf = async (task: Message, at: number): Promise<{ channel: string; now: string }> => {
        if (!wasRenamed(channels)) return { channel: task.channel, now: task.channel }
        const [root] = (await session.history({ gte: task.id, lte: task.id })) as BoardEvent[]
        const channel = root?.type === 'message.posted' ? pathNow(channels, root.payload.channel, task.id, at) : task.channel
        return { channel, now: pathNow(channels, channel, at) }
      }
      /**
       * Whether the task turned ready by its reader's own change to it, in the same write: they made
       * it when all it needs had completed, set its needs to ones that have, or unblocked it. That's
       * theirs, as a post of theirs is, and adds nothing. The change is the event right before.
       */
      const readiedItThemselves = async (id: number, at: number, before: BoardEvent | undefined): Promise<boolean> => {
        const change = before ?? ((await session.history({ gte: at - 1, lte: at - 1 })) as BoardEvent[])[0]
        if (change?.type !== 'task.created' && change?.type !== 'task.needs_changed' && change?.type !== 'task.unblocked') return false
        return change.payload.id === id && change.payload.by.actor === me
      }

      for (const [place, event] of events.entries()) {
        const when = new Date(event.createdAt).getTime()
        if (event.type === 'channel.renamed') {
          await renamed(event.index, event.payload.from, event.payload.to)
          continue
        }
        if (event.type === 'task.created' || event.type === 'task.assigned') {
          // Made for them, or given to them, by someone else: what a reader does themselves adds nothing.
          const { payload, index: at } = event
          if (payload.for !== me || payload.by.actor === me) continue
          const task = await taskAt(payload.id, at)
          if (!task) continue
          const { channel, now } = await placeOf(task, at)
          const may = await readsNow(now)
          if (may === null) return
          if (may) await arrive({ thread: task.id, arrived: at, channel, reasons: ['task'], at: when, task: 'assigned' })
          continue
        }
        if (event.type === 'task.ready') {
          // A task that waited is ready: for who it's assigned to as it turns ready, and as a reply nobody wrote for whoever follows its thread or its channel.
          const { payload, index: at } = event
          const task = await taskAt(payload.id, at)
          if (!task) continue
          const { channel, now } = await placeOf(task, at)
          const reasons = withReasons(
            [],
            [
              ...(payload.for === me ? (['task'] as const) : []),
              ...(follows(task.id) ? (['thread'] as const) : []),
              // A follow names a path: it covers a task in the channel that had it then.
              ...(channelBrings(task.id, channel) ? (['channel'] as const) : []),
            ],
          )
          if (reasons.length === 0 || (await readiedItThemselves(payload.id, at, events[place - 1]))) continue
          const may = await readsNow(now)
          if (may === null) return
          if (may) await arrive({ thread: task.id, arrived: at, channel, reasons, at: when, task: 'ready' })
          continue
        }
        if (event.type !== 'message.posted') continue
        const { payload, index: at } = event as BoardEvent<'message.posted'>
        const root = payload.re ?? at
        // Where it was written, by the path that channel had then, and by the one it has now: a rename since is in the log after it.
        const channel = channelOfPost(channels, payload.channel, payload.re, at)
        const now = pathNow(channels, channel, at)
        if (payload.by.actor === me) {
          followed.set(root, true)
          following.push({ type: 'thread.posted', id: await idempotentId('board-posted-follow', me, String(at)), payload: { reader: me, thread: root, at, when } })
          await readThrough(root, at)
          continue
        }
        const reasons = withReasons(
          [],
          [
            ...(mentionedActors(payload.text).includes(me) ? (['mention'] as const) : []),
            ...(follows(root) ? (['thread'] as const) : []),
            // A follow names a path: it covers what was written in the channel that had it then.
            ...(channelBrings(root, channel) ? (['channel'] as const) : []),
          ],
        )
        if (reasons.length === 0) continue
        // Where they can't read, it isn't theirs.
        const may = await readsNow(now)
        // No token of its actor may do anything here any more: nothing is taken in for this request, and nothing passed over.
        if (may === null) return
        if (!may) continue
        await arrive({ thread: root, arrived: at, channel, reasons, at: when })
        if (reasons.includes('mention')) await mentioned(root, at, when)
      }

      await once(inbox, arriving)
      // Nothing of theirs, and not far: no write says so, and the next request goes through it again. It has reached the board's head.
      // What was passed over is said: a request that may read there later mustn't find it, or what's theirs would go by when they ask.
      if (!settle && arriving.length === 0 && following.length === 0 && !passed && through - from < PAGE) return
      // In one write. How far this got has no ID, so it's always said: where a follow is there already, each goes by itself.
      await once(mine, [...following, { type: 'log.taken', payload: { reader: me, through } }])
    }
  }

  /** The caller's own inbox as it is, and the index that reflects. */
  const stateOf = (identity: Identity) => sessionOf(identity.actor.id).state(readerReducer)

  /** The caller's items that it may read, the newest first. */
  const itemsOf = (state: ReaderState, access: Access): Item[] =>
    Object.values(state.items)
      .filter((item) => access.readable(item.channel))
      .sort((a, b) => b.order - a.order)

  /** Ends every snooze of the caller's that has run out: nothing times one, so whoever looks next says it's over. */
  async function wake(identity: Identity) {
    const { state } = await stateOf(identity)
    const reader = identity.actor.id
    const now = Date.now()
    for (const item of Object.values(state.items)) {
      if (item.snoozed === null || item.snoozed > now) continue
      const { thread, message, snoozed: until } = item
      await once(sessionOf(reader), [{ type: 'item.woke', id: await idempotentId('board-woke', reader, keyOf(item), String(until)), payload: { reader, thread, message, until } }])
    }
  }

  /** Who the board knows of now: who wrote a message is shown by it. */
  const actorsNow = async () => (await board().session.state(actorsReducer)).state
  type Preview = { actors?: Awaited<ReturnType<typeof actorsNow>>; evidence?: IdentityEvidence }

  /**
   * An item as answered, with its thread's first message and its newest. `known` is who the board
   * knew of when the read began: a page reads it once for all of its items, and again only for an
   * item whose message someone it hadn't met wrote since.
   */
  async function shown(identity: InboxViewer, item: Item, known: Preview = {}): Promise<{ view: InboxItemView; root: Message } | null> {
    const { reads } = board()
    // What arrived is on the board, and the tables may be a moment behind it.
    await reads.ensure(Math.max(item.unread.at(-1) ?? item.message ?? item.thread, item.task?.at ?? 0))
    const [{ threads }, alone] = await Promise.all([reads.tables.threads({ re: item.thread }, { limit: 1 }), item.message === null ? null : reads.message(item.message)])
    const summary = threads[0]
    // By where its thread is now: a channel renamed since its reader last asked is read by its new path.
    if (!summary || !identity.principal.access.readable(summary.root.channel)) return null
    const last = item.message === null ? (summary.last ?? summary.root) : alone
    if (!last) return null
    if (!known.actors || [summary.root, last].some((message) => !own(known.actors!.byId, message.by.actor))) known.actors = await actorsNow()
    const actors = known.actors
    const { access } = identity.principal
    known.evidence ??= await identity.evidenceFor(access)
    const reader = { ...await reads.reader(access, [summary.root, last]), ...known.evidence }
    return {
      root: summary.root,
      view: {
        thread: ref(item.thread),
        message: item.message === null ? null : ref(item.message),
        reader: item.reader,
        first: view(summary.root, actors, reader),
        last: view(last, actors, reader),
        unread: item.unread.length,
        unreadFrom: item.unread[0] === undefined ? null : ref(item.unread[0]),
        unreadTask: item.task?.news ?? null,
        reasons: [...item.reasons],
        snoozed: item.snoozed === null ? null : new Date(item.snoozed).toISOString(),
        at: new Date(item.at).toISOString(),
        version: item.version,
      },
    }
  }

  /** A message the caller may read, by a ref in a request: a 404 otherwise, as if it weren't there. */
  async function readable(identity: Identity, id: string, signal?: AbortSignal): Promise<Message> {
    const at = indexOf(id)
    const message = at === null || at === 0 ? null : await board().reads.message(at, signal)
    if (!message || !identity.principal.access.readable(message.channel)) throw notFound(`message not found: #${id}`, 'message_not_found')
    return message
  }

  /** The caller's item a message names: the message's own, when it was added by itself, and its thread's otherwise. */
  async function itemOf(identity: Identity, message: Message): Promise<Item | undefined> {
    const { items } = (await stateOf(identity)).state
    const thread = message.re ?? message.id
    return own(items, keyOf({ thread, message: message.id })) ?? own(items, keyOf({ thread, message: null }))
  }

  const notInInbox = (id: string) => notFound(`#${id} isn't in your inbox`, 'not_in_inbox')

  /** The caller's item `message` names, as it is after what was just appended. */
  async function after(identity: InboxViewer, message: Message, id: string): Promise<InboxItemView> {
    const item = await itemOf(identity, message)
    const found = item ? await shown(identity, item) : null
    if (!found) throw notInInbox(id)
    return found.view
  }

  /**
   * What one read of a reader session's events after `from` answers: each item that changed, once,
   * as it is now, with the last thing that happened to it. One a message arrived in since `from`, or
   * whose snooze ran out, is told as that, and where that stands among the events, whatever its
   * reader did to it afterwards: whoever waits for what's new hears of it though its reader marked
   * the item since, and from the cursor of any event before it too.
   */
  async function changes(identity: InboxViewer, from: number): Promise<{ events: InboxEventView[]; cursor: number; full: boolean }> {
    const session = sessionOf(identity.actor.id)
    const backlog = (await session.history({ gte: from + 1, lte: from + PAGE })) as ReaderEvent[]
    const cursor = backlog.at(-1)?.index ?? from
    // The last change to each item is the one that says how it is.
    const changed = new Map<string, Extract<ReaderEvent, { type: `item.${string}` }>>()
    for (const event of backlog) {
      if (!event.type.startsWith('item.')) continue
      const item = event as Extract<ReaderEvent, { type: `item.${string}` }>
      const key = keyOf(item.payload)
      changed.delete(key)
      changed.set(key, item)
    }
    const { state } = await stateOf(identity)
    const { access } = identity.principal
    const told: { at: number; event: InboxEventView }[] = []
    const known = {}
    for (const event of changed.values()) {
      const { reader, thread, message } = event.payload
      const item = own(state.items, keyOf(event.payload))
      if (!item) {
        // Gone, and only its reader takes one out: said only to a caller that may read where it was. One that was never there says nothing.
        if (event.type === 'item.removed' && access.readable(event.payload.channel))
          told.push({ at: event.index, event: { type: 'inbox.removed', cursor: ref(event.index), version: event.index, thread: ref(thread), message: message === null ? null : ref(message), reader } })
        continue
      }
      if (!access.readable(item.channel)) continue
      const found = await shown(identity, item, known)
      if (!found) continue
      // What came to it among the events this read looked at: said there, so a reader that goes on from an event before it is still told.
      const came = item.came && item.came.version > from && item.came.version <= cursor ? item.came : null
      const at = came?.version ?? event.index
      told.push({ at, event: { type: 'inbox.item', cursor: ref(at), change: came?.change ?? item.change, item: found.view } })
    }
    return { events: told.sort((a, b) => a.at - b.at).map(({ event }) => event), cursor, full: backlog.length === PAGE }
  }

  return {
    server,
    bind(binding: { session: BoardSession; reads: BoardReads; accessNow: (principal: Known) => Promise<Access | null>; actorAccess: (principal: Known) => Promise<Access | null> }) {
      bound = binding
    },

    async items(identity: InboxViewer, query: Protocol['inboxItems']['input'], signal: AbortSignal): Promise<Protocol['inboxItems']['output']> {
      await takeIn(identity, signal)
      await wake(identity)
      const { state, index } = await stateOf(identity)
      const before = query.before === undefined ? undefined : indexOf(query.before)
      if (before === null) throw badRequest(`${query.before} isn't a page of this inbox`, 'invalid_cursor')
      const limit = query.limit ?? INBOX_LIMIT_DEFAULT
      const labels = query.label ?? []
      const listed = itemsOf(state, identity.principal.access).filter(
        (item) =>
          (query.snoozed === true) === (item.snoozed !== null) &&
          (query.unread !== true || isUnread(item)) &&
          (query.read !== true || !isUnread(item)) &&
          (before === undefined || item.order < before),
      )
      const items: InboxItemView[] = []
      /** The last item this page looked at: where the page before it goes on from. */
      let reached: Item | undefined
      let older: string | null = null
      let looked = 0
      const known = {}
      for (const item of listed) {
        // A page looks at so many items and no more, whatever it's narrowed to. One that found fewer than it may hold, or none, still says where to go on.
        if (items.length === limit || looked === INBOX_LOOK_MAX) {
          older = ref(reached!.order)
          break
        }
        looked++
        reached = item
        const found = await shown(identity, item, known)
        // A label is its thread's root's, where a task's state and a pull request's are.
        if (!found || !labels.every(([key, values]) => Object.hasOwn(found.root.labels, key) && (values === null || values.includes(found.root.labels[key]!)))) continue
        items.push(found.view)
      }
      // Whatever the page holds or was narrowed to: what its reader has left to read, the snoozed ones aside.
      const unread = itemsOf(state, identity.principal.access).filter((item) => item.snoozed === null && isUnread(item)).length
      return { items, cursor: ref(index), older, unread }
    },

    async events(identity: InboxViewer, query: Protocol['inboxEvents']['input'], signal: AbortSignal): Promise<Protocol['inboxEvents']['output']> {
      await takeIn(identity, signal)
      await wake(identity)
      const session = sessionOf(identity.actor.id)
      const { index: end } = await stateOf(identity)
      const asked = query.after === undefined ? undefined : indexOf(query.after)
      if (asked === null) throw badRequest(`${query.after} isn't a cursor of this inbox`, 'invalid_cursor')
      let cursor = asked === undefined || asked > end ? end : asked
      const deadline = Date.now() + (query.wait ?? 0) * 1000
      /** Who this is shown as: the caller as it came, and once it has waited, as the board has it then. */
      let caller = identity
      const page = async () => {
        const read = await changes(caller, cursor)
        cursor = read.cursor
        return read
      }
      const first = await page()
      if (first.events.length > 0 || first.full || Date.now() >= deadline) return { events: first.events, cursor: ref(cursor) }
      // Held for the first change: an event in the session, a post on the board that may be the caller's, or a snooze of theirs running out.
      const changed = session.stream({ startAfter: cursor })[Symbol.asyncIterator]()
      const posted = board().session.stream({ startAfter: (await head()).end })[Symbol.asyncIterator]()
      let next: Promise<unknown> | null = null
      let posting: Promise<unknown> | null = null
      try {
        // What was posted between the first look and now is taken in before the wait, which only hears what comes after.
        await takeIn(identity, signal)
        const since = await page()
        if (since.events.length > 0 || since.full) return { events: since.events, cursor: ref(cursor) }
        for (;;) {
          const { state } = await stateOf(caller)
          const due = Math.min(...itemsOf(state, caller.principal.access).flatMap((item) => (item.snoozed === null ? [] : [item.snoozed])))
          const wait = Math.min(deadline, due) - Date.now()
          next ??= changed.next()
          posting ??= posted.next()
          const timer = new AbortController()
          const woken = await Promise.race([
            next.then(() => 'changed' as const),
            posting.then(() => 'posted' as const),
            paused(Math.max(0, Math.min(wait, TIMER_MAX_MS)), AbortSignal.any([signal, timer.signal])).then(() => 'timer' as const),
          ])
          timer.abort()
          if (woken === 'changed') next = null
          else if (woken === 'posted') {
            posting = null
            if (!signal.aborted) await takeIn(identity, signal)
          } else await wake(identity)
          // It has waited: what it's shown goes by what it may read now. A grant of its own that ended meanwhile shows it nothing more.
          const now = await current(identity)
          if (now === null) return { events: [], cursor: ref(cursor) }
          caller = now
          const read = await page()
          if (read.events.length > 0 || read.full || signal.aborted || Date.now() >= deadline) return { events: read.events, cursor: ref(cursor) }
        }
      } finally {
        void changed.return?.()
        void posted.return?.()
      }
    },

    async add(identity: InboxViewer, { id }: Protocol['addInboxItem']['input'], signal: AbortSignal): Promise<Protocol['addInboxItem']['output']> {
      const { reads } = board()
      await takeIn(identity, signal)
      const found = await readable(identity, id, signal)
      const reader = identity.actor.id
      const root = found.re ?? found.id
      // A thread by its root, or a reply as an item of its own. A root is never one by itself: an ID then names one item.
      const message = found.re !== null ? found.id : null
      if (message !== null && found.deleted) throw notFound(`message not found: #${id}`, 'message_not_found')
      const last = message ?? (await reads.tables.threads({ re: root }, { limit: 1 })).threads[0]?.last?.id ?? root
      await sessionOf(reader).append({ type: 'item.added', payload: { reader, thread: root, message, channel: found.channel, last } })
      const item = own((await stateOf(identity)).state.items, keyOf({ thread: root, message }))
      const made = item ? await shown(identity, item) : null
      if (!made) throw new Error('an item was added but its inbox has no record of it')
      return { item: made.view }
    },

    async remove(identity: Identity, { id }: Protocol['removeInboxItem']['input'], signal: AbortSignal): Promise<Protocol['removeInboxItem']['output']> {
      await takeIn(identity, signal)
      const found = await readable(identity, id, signal)
      const item = await itemOf(identity, found)
      if (!item) return { removed: false }
      const { reader, thread, message, channel } = item
      await sessionOf(reader).append({ type: 'item.removed', payload: { reader, thread, message, channel } })
      return { removed: true }
    },

    async mark(identity: InboxViewer, { id, unread }: Protocol['markInboxItem']['input'], signal: AbortSignal): Promise<Protocol['markInboxItem']['output']> {
      const { reads } = board()
      // Where the board is before this takes it in: what's read is what was there by then, and nothing written since.
      const { end } = await head()
      await takeIn(identity, signal)
      const found = await readable(identity, id, signal)
      const item = await itemOf(identity, found)
      if (!item) throw notInInbox(id)
      const { reader, thread, message } = item
      if (unread !== true) {
        // A thread's root reads all of it, as far as the board has got; any other message, up to itself.
        const through = message === null && found.id === thread ? Math.max(end, found.id) : found.id
        // Reading what's read already is no change: nothing is written, so nothing is told, and its version stays.
        if (through > item.read) await sessionOf(reader).append({ type: 'item.read', payload: { reader, thread, message, through } })
      } else {
        // Unread from it on: what others wrote from there, as far as an item keeps, and the message itself when that's nothing.
        const since = message !== null ? [] : (await reads.tables.thread(thread)).filter((each) => each.id >= found.id && !each.deleted && each.by.actor !== reader).map((each) => each.id)
        await sessionOf(reader).append({ type: 'item.unread', payload: { reader, thread, message, from: found.id, unread: since.length > 0 ? since.slice(-UNREAD_MAX) : [found.id] } })
      }
      return { item: await after(identity, found, id) }
    },

    async snooze(identity: InboxViewer, { id, until }: Protocol['snoozeInboxItem']['input'], signal: AbortSignal): Promise<Protocol['snoozeInboxItem']['output']> {
      await takeIn(identity, signal)
      const found = await readable(identity, id, signal)
      const item = await itemOf(identity, found)
      if (!item) throw notInInbox(id)
      const at = until === null ? null : Date.parse(until)
      if (at !== null && at <= Date.now()) throw badRequest('until: a snooze ends later than now')
      const { reader, thread, message } = item
      await sessionOf(reader).append({ type: 'item.snoozed', payload: { reader, thread, message, until: at } })
      return { item: await after(identity, found, id) }
    },

    async follow(identity: Identity, body: Protocol['follow']['input'], signal: AbortSignal): Promise<Protocol['follow']['output']> {
      const reader = identity.actor.id
      const mine = followingOf(reader)
      const iso = (when: number) => new Date(when).toISOString()
      const found = 'thread' in body ? await readable(identity, body.thread, signal) : null
      // A channel the request names is its to know: one it can't read is a 403, whether it's there or followed.
      if (found === null) authorize(identity.principal.access, 'read', named((body as { channel: string }).channel))
      // What was posted before this is looked at first, and its place said: a follow holds for what's looked at after it's written.
      await takeIn(identity, signal, true)
      const { state } = await mine.state(followingReducer)
      if (found === null) {
        const { channel } = body as { channel: string }
        const on = own(state.channels, channel)
        if (on) return { follow: { channel, by: 'asked', at: iso(on.when) } }
        await mine.append({ type: 'channel.followed', payload: { reader, channel } })
        return { follow: { channel, by: 'asked', at: iso(Date.now()) } }
      }
      const root = found.re ?? found.id
      const on = own(state.threads, String(root))
      if (on) return { follow: { thread: ref(root), by: on.by, at: iso(on.when) } }
      await mine.append({ type: 'thread.followed', payload: { reader, thread: root } })
      return { follow: { thread: ref(root), by: 'asked', at: iso(Date.now()) } }
    },

    async unfollow(identity: Identity, body: Protocol['unfollow']['input'], signal: AbortSignal): Promise<Protocol['unfollow']['output']> {
      const reader = identity.actor.id
      const mine = followingOf(reader)
      const found = 'thread' in body ? await readable(identity, body.thread, signal) : null
      if (found === null) authorize(identity.principal.access, 'read', named((body as { channel: string }).channel))
      // As a follow: what was posted while it held is looked at first.
      await takeIn(identity, signal, true)
      const { state } = await mine.state(followingReducer)
      if (found === null) {
        const { channel } = body as { channel: string }
        if (!own(state.channels, channel)) return { unfollowed: false }
        await mine.append({ type: 'channel.unfollowed', payload: { reader, channel } })
        return { unfollowed: true }
      }
      const root = found.re ?? found.id
      // Leaving is said for a thread they never followed too: a channel they follow, now or later, would bring it.
      if (own(state.left, String(root))) return { unfollowed: false }
      await mine.append({ type: 'thread.unfollowed', payload: { reader, thread: root } })
      return { unfollowed: true }
    },

    async follows(identity: Identity, query: Protocol['follows']['input'], signal: AbortSignal): Promise<Protocol['follows']['output']> {
      await takeIn(identity, signal)
      const { reads } = board()
      const { access } = identity.principal
      const { state } = await followingOf(identity.actor.id).state(followingReducer)
      const iso = (when: number) => new Date(when).toISOString()
      const listed: FollowView[] = []
      const before = query.before === undefined ? undefined : olderAt(query.before)
      // Every channel the caller may read, by name, on the first page.
      if (before === undefined)
        for (const channel of Object.keys(state.channels).sort()) if (access.readable(named(channel))) listed.push({ channel, by: 'asked', at: iso(state.channels[channel]!.when) })
      // The threads, the one followed last first: by their newest post in it, or by when they asked or a mention began it.
      const followed = Object.entries(state.threads)
        .map(([key, { by, when, order }]) => ({ root: Number(key), order, follow: { thread: ref(Number(key)), by, at: iso(when) } satisfies FollowView }))
        .filter(({ order }) => before === undefined || order < before)
        .sort((a, b) => b.order - a.order)
      const limit = query.limit ?? INBOX_LIMIT_DEFAULT
      let older: string | null = null
      let reached: number | undefined
      let looked = 0
      let threads = 0
      for (const { root, order, follow } of followed) {
        // A page looks at so many threads and no more: one in a channel the caller can't read now is passed over.
        if (threads === limit || looked === INBOX_LOOK_MAX) {
          older = String(reached!)
          break
        }
        looked++
        reached = order
        const first = await reads.message(root, signal)
        if (!first || !access.readable(first.channel)) continue
        listed.push(follow)
        threads++
      }
      return { follows: listed, older }
    },
  }
}

export type Inbox = ReturnType<typeof createInbox>
