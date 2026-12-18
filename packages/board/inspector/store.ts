import type { ActorView, BlockView, BoardEventView, ChannelView, Discovery, FollowView, GrantView, InboxEventView, InboxItemView, InboxPage, ManagedSyncView, Me, MessageView, RegistrationView, ScheduleTiming, ScheduleView, SchemaView, TaskView, ThreadsPage, TypingView } from '@vercel/board'
import { findBlocks } from '@vercel/board/schemas'
import { canonicalEmoji } from './emoji.ts'
import { mentionsMe, typable } from './mentions.ts'
import { shownName } from './words.ts'

// The board, as this page knows it. Pure functions over plain state: the page
// loads snapshots, folds the live stream in, and overlays your own writes until
// the board confirms them. No DOM here, so it's tested like the rest.

/** A change you made that the board hasn't confirmed yet. */
export type Op =
  | { kind: 'react'; emoji: string; remove: boolean }
  | { kind: 'edit'; text: string }
  | { kind: 'delete' }
  | { kind: 'label'; set: Record<string, string>; unset: string[] }

/** A post on its way: shown at once, replaced by the real message when the board answers. */
export type Pending = {
  key: string
  channel: string
  re: string | null
  text: string
  noSync: boolean
  labels: Record<string, string>
  /** Files going with it, shown while it's on its way: `sent` is how many of a file's bytes its upload last said have left. */
  files?: { name: string; size: number; sent?: number }[]
  /** Set for one to send later: when, and how often. It's kept until the board has its schedule. */
  later?: ScheduleTiming
  /** Set for a thread that starts as a task: what it waits for, and the actor it's for. */
  task?: { needs: string[]; for: string | null }
  createdAt: string
  error: string | null
}

/** A listed thread: how many replies it has and its latest, by ID, as the board listed it or the stream has moved it since. */
export type Row = { replies: number; last: string | null }

/**
 * A channel's threads as the board lists them, by latest activity: a row per thread, by its root's ID, and the
 * `older` of the last page read, where the next older page starts (null when the oldest is here). Until its first
 * page is in (`loaded: false`), it keeps the posts the stream brings, for the page to merge into.
 */
export type Listing = { rows: Record<string, Row>; older: string | null; loaded: boolean }

/** A channel's listing, by its own key only: a channel can be named like an object's built-ins (`constructor`). */
export const listingOf = (state: State, channel: string): Listing | null | undefined =>
  Object.hasOwn(state.listings, channel) ? state.listings[channel] : undefined

const rowOf = (listing: Listing, root: string): Row | undefined => (Object.hasOwn(listing.rows, root) ? listing.rows[root] : undefined)

/** The lists of an inbox: everything in it, what's unread, what's read, and what's snoozed. */
export type InboxList = 'all' | 'unread' | 'read' | 'snoozed'

/** An inbox as the page knows it: one reader's items as its feed and its reads left them (`Kept`), what they follow, and how far each list is read. */
export type Inbox = Kept & {
  /** The tab is in the background or still catching up on what arrived there. */
  paused?: boolean
  /** Whose it is: the actor the page reads as. */
  reader: string | null
  /** How many unread items the inbox has past the ones the page holds, by the board's last count: null until it has counted. */
  unseen: number | null
  /** Which of the page's reads that count came with: an earlier read's, answered late, doesn't replace it. */
  counted: number
  /** Where each list ends: the `older` of its last page, null at its end, unset until its first page is in. */
  older: Partial<Record<InboxList, string | null>>
  /** What the board answered instead of the inbox, when it refused. */
  refused: string | null
  /** What its reader follows, by `followKey`: null until it's read. */
  follows: Record<string, FollowView> | null
}

export const emptyInbox: Inbox = { reader: null, items: {}, gone: {}, cursor: null, unseen: null, counted: 0, older: {}, refused: null, follows: null }

export type State = {
  me: Me | null
  discovery: Discovery | null
  channels: Record<string, ChannelView>
  /** Messages as the board last showed them, by ID. Of two views of one, the higher `version` wins. */
  messages: Record<string, ObservedMessage>
  ops: Record<string, { id: string; op: Op }[]>
  pending: Pending[]
  actors: Record<string, ActorView>
  /** The stream's position: the last event's cursor, to resume from. */
  cursor: string | null
  /** What the board answered instead of its feed's newest events across channels, when it refused: the activity view says it. */
  activityRefused: string | null
  live: 'connecting' | 'live' | 'reconnecting'
  /** The claims this tab made, by task: which ones the board still shows as live. */
  claims: Record<string, Claim>
  /** Whether every open task is loaded, so the page can count them. */
  tasksCounted: boolean
  /** Each opened channel's listing, or null on a board whose thread pages have no `older`: it loads by messages. */
  listings: Record<string, Listing | null>
  /** The board's schema registry, once it's read: what a block's fields mean. */
  schemas: SchemaView[] | null
  /** What the board answered instead of its registry, when it refused. */
  schemasRefused: string | null
  /** The board's grants, as it answered when asked for them. */
  grants: Listed<GrantView>
  /** Scheduled messages: pending ones, or with `everySchedule` done and canceled ones too. Nothing in the feed says when one changes, so the page asks again. */
  schedules: Listed<ScheduleView>
  everySchedule: boolean
  /** The watchers boards elsewhere registered here. */
  watchers: Listed<RegistrationView>
  /** The inbox of whoever the page reads as. */
  inbox: Inbox
  /** Everyone typing where the page reads, as the board last listed them: whoever started first first. */
  typing: TypingView[]
  /** The syncs the board runs itself, a channel mirrored in Slack among them. Null until they're read, and on a board that runs none. */
  syncs: ManagedSyncView[] | null
}

export const initialState: State = {
  me: null,
  discovery: null,
  channels: {},
  messages: {},
  ops: {},
  pending: [],
  actors: {},
  cursor: null,
  activityRefused: null,
  live: 'connecting',
  claims: {},
  tasksCounted: false,
  listings: {},
  schemas: null,
  schemasRefused: null,
  grants: { is: 'unasked' },
  schedules: { is: 'unasked' },
  everySchedule: false,
  watchers: { is: 'unasked' },
  inbox: emptyInbox,
  typing: [],
  syncs: null,
}

/**
 * Who's typing in a thread besides you, as one line says it: those who only type by name
 * (`ada and grace are typing…`), then each who says what they're doing, with it (`claude: running
 * tests…`). Empty when nobody is.
 */
export function typingLine(state: Pick<State, 'typing' | 'me'>, thread: string): string {
  const others = state.typing.filter((one) => one.thread === thread && one.actor.id !== state.me?.actor)
  const plain = others.filter((one) => one.status === undefined).map((one) => shownName(one.actor))
  const names = plain.length > 2 ? `${plain.slice(0, -1).join(', ')}, and ${plain.at(-1)}` : plain.join(' and ')
  return [
    ...(plain.length > 0 ? [`${names} ${plain.length === 1 ? 'is' : 'are'} typing…`] : []),
    ...others.filter((one) => one.status !== undefined).map((one) => `${shownName(one.actor)}: ${one.status}`),
  ].join(' · ')
}

/**
 * The schedules a read answered with: only while the view still asks for the same ones (`all` or pending), so a
 * read that answers late, after a switch, never shows its rows under the other.
 */
export function schedulesAnswered(state: State, all: boolean, answer: Listed<ScheduleView>): State {
  return state.everySchedule === all ? { ...state, schedules: answer } : state
}

/** Whether a message as the board shows it already reflects a change you made. */
export function confirms(message: MessageView, op: Op, me: string): boolean {
  switch (op.kind) {
    case 'react': {
      const reacted = (message.reactions[canonicalEmoji(op.emoji)] ?? []).includes(me)
      return op.remove ? !reacted : reacted || message.deleted
    }
    case 'edit':
      return message.text === op.text || message.deleted
    case 'delete':
      return message.deleted
    case 'label':
      return (
        message.deleted ||
        (Object.entries(op.set).every(([key, value]) => message.labels[key] === value) &&
          op.unset.every((key) => !(key in message.labels)))
      )
  }
}

/** A message with your unconfirmed changes applied. */
export function apply(message: MessageView, op: Op, me: string, now: string): MessageView {
  switch (op.kind) {
    case 'react': {
      const emoji = canonicalEmoji(op.emoji)
      const actors = (message.reactions[emoji] ?? []).filter((actor) => actor !== me)
      const reactions = { ...message.reactions, [emoji]: op.remove ? actors : [...actors, me] }
      if (reactions[emoji]!.length === 0) delete reactions[emoji]
      return { ...message, reactions }
    }
    case 'edit':
      return { ...message, text: op.text, editedAt: now }
    case 'delete':
      return { ...message, deleted: true, text: '', reactions: {} }
    case 'label': {
      const labels = { ...message.labels, ...op.set }
      for (const key of op.unset) delete labels[key]
      return { ...message, labels }
    }
  }
}

// #region guide inspector/merge.ts
type ObservedMessage = MessageView & { identityOrder?: number; identityModeSince?: number }

export function newest(known: Record<string, ObservedMessage>, views: MessageView[], observedAt = 0): Record<string, ObservedMessage> {
  let next = known
  for (const view of views) {
    const current = next[view.id]
    let message: ObservedMessage = view
    if (current) {
      message = current.version > view.version ? current : view
      const previous = current.identityOrder ?? 0
      const changedMode = (view.identityAsOf === undefined) !== (current.identityAsOf === undefined)
      const modeSince = current.identityModeSince ?? 0
      const identityDelta = changedMode ? observedAt - previous : (view.identityAsOf ?? 0) - (current.identityAsOf ?? 0)
      const attribution = observedAt < modeSince || identityDelta < 0 ? current : identityDelta > 0 || changedMode ? view : message
      if (message !== attribution) message = { ...message, author: attribution.author, identityAsOf: attribution.identityAsOf }
      const identityOrder = Math.max(previous, observedAt)
      const identityModeSince = changedMode && attribution === view ? observedAt : modeSince
      if (identityOrder !== (message.identityOrder ?? 0) || identityModeSince !== (message.identityModeSince ?? 0))
        message = { ...message, identityOrder, identityModeSince }
      if (message === current) continue
    } else if (observedAt) message = { ...view, identityOrder: observedAt }
    if (next === known) next = { ...known }
    next[view.id] = message
  }
  return next
}
// #endregion

/** Takes in message views, the newer of each, with what a newer view settles: your changes it confirms, and a claim it ends. */
export function merge(state: State, views: MessageView[], observedAt = 0): State {
  const messages = newest(state.messages, views, observedAt)
  if (messages === state.messages) return state
  let ops = state.ops
  let claims = state.claims
  for (const { id } of views) {
    const view = messages[id]
    if (!view || view === state.messages[id]) continue
    // A claim is over once the board shows the task released, settled, held, or claimed again.
    const claim = claims[view.id]
    if (claim && !(view.task?.state === 'claimed' && view.task.epoch === claim.epoch)) {
      claims = { ...claims }
      delete claims[view.id]
    }
    const waiting = ops[view.id]
    if (waiting && state.me) {
      const left = waiting.filter(({ op }) => !confirms(view, op, state.me!.actor))
      if (left.length !== waiting.length) {
        ops = { ...ops }
        if (left.length > 0) ops[view.id] = left
        else delete ops[view.id]
      }
    }
  }
  return { ...state, messages, ops, claims }
}

// #region guide inspector/pending.ts
/** A text with each mention as a bare `@`: the board writes a typed `@ada` that names one actor as `@[their-id]`. */
const unmentioned = (text: string) => text.replace(/@(\[[^\]\s]*\]|[\w./-]*)/g, '@')

/**
 * The post on its way that a message stands for: yours, in the same place, saying the same, its
 * mentions aside. The feed can bring the message before the board answers the post, so whichever
 * comes first replaces the pending one, and the two never show at once.
 */
export function landed<Post extends { channel: string; re: string | null; text: string; error: string | null }>(pending: Post[], message: MessageView, me: string): Post | undefined {
  if (message.by.actor !== me) return undefined
  const said = unmentioned(message.text)
  return pending.find((post) => post.error === null && post.channel === message.channel && post.re === message.re && unmentioned(post.text) === said)
}
// #endregion

/** When a listed thread was last active: its latest reply, or its root. */
function activity(state: State, root: string, row: Row): Pick<MessageView, 'createdAt' | 'id'> {
  return (row.last === null ? undefined : state.messages[row.last]) ?? state.messages[root] ?? { createdAt: '', id: root }
}

/**
 * Takes in a page of a channel's threads: one row per thread, the newer where a thread is listed already. The first
 * page read and every older one set where the next older page starts; the first page read again leaves it.
 */
export function mergeThreads(state: State, channel: string, page: ThreadsPage, which: 'first' | 'older', observedAt = 0): State {
  const next = merge(state, page.threads.flatMap((t) => (t.last ? [t.message, t.last] : [t.message])), observedAt)
  const listing = listingOf(next, channel)
  const rows = { ...listing?.rows }
  for (const { message, replies, last } of page.threads) {
    const row = { replies, last: last?.id ?? null }
    const kept = Object.hasOwn(rows, message.id) ? rows[message.id] : undefined
    if (!kept || byWritten(activity(next, message.id, kept), activity(next, message.id, row)) <= 0) rows[message.id] = row
  }
  const older = which === 'first' && listing?.loaded ? listing.older : (page.older ?? null)
  return { ...next, listings: { ...next.listings, [channel]: { rows, older, loaded: true } } }
}

/** A channel whose first page is on its way: from now, the stream's posts in it are kept for that page. */
export const listing = (state: State, channel: string): State =>
  listingOf(state, channel) ? state : { ...state, listings: { ...state.listings, [channel]: { rows: {}, older: null, loaded: false } } }

/** A channel whose first page didn't come: it's listed again when it's opened again. */
export function unlisted(state: State, channel: string): State {
  if (listingOf(state, channel)?.loaded !== false) return state
  const listings = { ...state.listings }
  delete listings[channel]
  return { ...state, listings }
}

/** A channel on a board whose thread pages have no `older`: it loads by messages. */
export const unpaged = (state: State, channel: string): State => ({ ...state, listings: { ...state.listings, [channel]: null } })

/** A post in a listed channel: a new thread gets a row, and a reply moves its thread's on, once. */
function listed(state: State, message: MessageView): State {
  const listing = listingOf(state, message.channel)
  if (!listing) return state
  const root = message.re ?? message.id
  const row = rowOf(listing, root)
  let next: Row
  if (message.re === null) {
    if (row) return state
    next = { replies: 0, last: null }
  } else {
    if (!row || byWritten(activity(state, root, row), message) >= 0) return state
    next = { replies: row.replies + 1, last: message.id }
  }
  return { ...state, listings: { ...state.listings, [message.channel]: { ...listing, rows: { ...listing.rows, [root]: next } } } }
}

/**
 * Your post, as the board answered it: in place of the post on its way, and a new thread listed in its
 * channel at once, so it never leaves the page while the stream catches up. A reply's thread moves on
 * when the stream brings it, in order, so replies the stream hasn't brought yet still count.
 */
export function sent(state: State, key: string, message: MessageView, observedAt = 0): State {
  const next = merge({ ...state, pending: state.pending.filter((p) => p.key !== key) }, [message], observedAt)
  return message.re === null ? listed(next, message) : next
}

/** A file of a post on its way, `sent` bytes of it gone, as its upload says. A post that's gone by then changes nothing. */
export function uploading(state: State, key: string, file: number, sent: number): State {
  const post = state.pending.find((p) => p.key === key)
  if (!post?.files?.[file]) return state
  const files = post.files.map((each, nth) => (nth === file ? { ...each, sent } : each))
  return { ...state, pending: state.pending.map((p) => (p === post ? { ...p, files } : p)) }
}

/** The channel of a live reply whose thread its listing doesn't have, so its first page is read again; else null. */
export function unlistedReply(state: State, event: BoardEventView): string | null {
  const message = event.message
  if (event.type !== 'message.posted' || !message || message.re === null) return null
  const listing = listingOf(state, message.channel)
  return listing?.loaded && !rowOf(listing, message.re) ? message.channel : null
}

/** `from`'s channel, its listing, and its messages, under `to`. One the page never saw at `from` changes nothing. */
function renamed(state: State, from: string, to: string): State {
  const channels = { ...state.channels }
  const channel = channels[from]
  delete channels[from]
  if (channel) channels[to] = { ...channel, path: to }
  const listings = { ...state.listings }
  if (Object.hasOwn(listings, from)) {
    listings[to] = listings[from]!
    delete listings[from]
  }
  const messages = Object.fromEntries(Object.entries(state.messages).map(([id, message]) => [id, message.channel === from ? { ...message, channel: to } : message]))
  return { ...state, channels, listings, messages }
}

export function described(state: State, channel: string, description: ChannelView['description']): State {
  const known = state.channels[channel]
  if (!known || known.description === description) return state
  const updated = { ...known }
  if (description) updated.description = description
  else delete updated.description
  return { ...state, channels: { ...state.channels, [channel]: updated } }
}

/** Folds one live event in: the message it concerns, channel counts, listed threads, and actor details. */
export function applyEvent(state: State, event: BoardEventView, observedAt = 0): State {
  let next = event.message ? merge(state, [event.message], observedAt) : state
  if (event.type === 'message.posted' && event.message) {
    next = listed(next, event.message)
    // One to send later isn't on its way as a message: nothing that lands now stands for it.
    const post = landed(next.pending.filter((pending) => pending.later === undefined), event.message, next.me?.actor ?? '')
    if (post) next = { ...next, pending: next.pending.filter((p) => p !== post) }
    next = postFollows(next, event.message)
    const { channel, re } = event.message
    const known = next.channels[channel]
    // A board that counts nothing in its channels (Vercel's API) gets no counts made up here,
    // for a channel a post shows first either.
    const uncounted = known ? known.lastIndex === undefined : Object.values(next.channels).some((c) => c.lastIndex === undefined)
    if (uncounted) {
      if (!known) next = { ...next, channels: { ...next.channels, [channel]: { path: channel } } }
    }
    // A new message's version is where it landed, as a channel's `lastIndex` is.
    else if (!known || (known.lastIndex ?? 0) < event.message.version)
      next = {
        ...next,
        channels: {
          ...next.channels,
          [channel]: {
            ...known,
            path: channel,
            lastIndex: event.message.version,
            messages: (known?.messages ?? 0) + 1,
            threads: (known?.threads ?? 0) + (re === null ? 1 : 0),
          },
        },
      }
  }
  // One made before anything posted to it lists at once, empty; a post that beat it here already did.
  if (event.type === 'channel.created' && !next.channels[event.payload.channel]) {
    const { channel } = event.payload
    next = { ...next, channels: { ...next.channels, [channel]: { path: channel, lastIndex: 0, messages: 0, threads: 0 } } }
  }
  if (event.type === 'channel.described') {
    const { channel, text, by } = event.payload
    next = described(next, channel, text === null ? undefined : { text, by })
  }
  // A channel under another path, with what's loaded of it: its messages say the new one, at the version each had.
  if (event.type === 'channel.renamed') next = renamed(next, event.payload.from, event.payload.to)
  if (event.type === 'actor.seen') {
    const { actor, kind, handle, name, avatar, via, platform } = event.payload
    const shown = event.actor ?? { kind: kind === 'profile' ? 'agent' : kind, handle, name, avatar, ...(via ? { via } : {}), ...(platform ? { platform } : {}) }
    next = { ...next, actors: { ...next.actors, [actor]: shown } }
  }
  // The stream comes in order, so the last event's cursor is where to resume.
  return { ...next, cursor: event.cursor }
}

export function addOp(state: State, message: string, id: string, op: Op): State {
  return { ...state, ops: { ...state.ops, [message]: [...(state.ops[message] ?? []), { id, op }] } }
}

export function dropOp(state: State, message: string, id: string): State {
  const left = (state.ops[message] ?? []).filter((entry) => entry.id !== id)
  const ops = { ...state.ops }
  if (left.length > 0) ops[message] = left
  else delete ops[message]
  return { ...state, ops }
}

/** A message as this page shows it: the board's view, your pending changes, and fresh author details. */
export function shown(state: State, id: string, now = new Date().toISOString()): MessageView | undefined {
  const message = state.messages[id]
  if (!message) return undefined
  let out = message
  for (const { op } of state.ops[id] ?? []) out = apply(out, op, state.me?.actor ?? '', now)
  const actor = state.actors[message.by.actor]
  if (!actor || out.author?.canonicalId || actor.canonicalId) return out
  const via = actor.via ?? out.author?.via
  const platform = actor.platform ?? out.author?.platform
  return { ...out, author: { ...actor, ...(via ? { via } : {}), ...(platform ? { platform } : {}) } }
}

export type Thread = { root: MessageView; replies: MessageView[]; pending: Pending[] }

/** A root's replies at a glance: how many, the latest, and the last three people who wrote one. */
export type ReplySummary = { count: number; last: MessageView | null; faces: MessageView[] }

/** A thread in a channel, with its replies summarized. */
export type ChannelThread = Thread & { summary: ReplySummary }

function summarize(replies: MessageView[], count = replies.length, last: MessageView | null = replies.at(-1) ?? null): ReplySummary {
  const newest = last && replies.length > 0 && byWritten(replies.at(-1)!, last) > 0 ? replies.at(-1)! : last
  const faces = [...new Map([...replies, ...(newest && !replies.includes(newest) ? [newest] : [])].map((r) => [r.by.actor, r])).values()].slice(-3)
  return { count: Math.max(count, replies.filter((r) => !r.deleted).length), last: newest, faces }
}

/**
 * Messages in the order they were written: by when, and between two in the same millisecond, by
 * ID, digits compared as numbers. IDs are the board's to choose, so this is only a tiebreak.
 */
export const byWritten = (a: Pick<MessageView, 'createdAt' | 'id'>, b: Pick<MessageView, 'createdAt' | 'id'>) =>
  a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id.localeCompare(b.id, undefined, { numeric: true })

/** A channel's threads, oldest first, from the messages loaded so far. */
export function channelThreads(state: State, channel: string): { threads: ChannelThread[]; pending: Pending[] } {
  const roots: MessageView[] = []
  const replies = new Map<string, MessageView[]>()
  for (const message of Object.values(state.messages)) {
    if (message.channel !== channel) continue
    const view = shown(state, message.id)!
    if (message.re === null) roots.push(view)
    else replies.set(message.re, [...(replies.get(message.re) ?? []), view])
  }
  roots.sort(byWritten)
  return {
    threads: roots.map((root) => {
      const loaded = (replies.get(root.id) ?? []).sort(byWritten)
      return { root, replies: loaded, pending: state.pending.filter((post) => post.re === root.id), summary: summarize(loaded) }
    }),
    pending: state.pending.filter((post) => post.channel === channel && post.re === null),
  }
}

/**
 * A channel's listed threads by latest activity, the latest last: each with its row's reply count and latest reply,
 * and the replies loaded so far, from an opened thread or the stream.
 */
export function channelRows(state: State, channel: string): { threads: ChannelThread[]; pending: Pending[] } {
  const rows = listingOf(state, channel)?.rows ?? {}
  const replies = new Map<string, MessageView[]>()
  for (const message of Object.values(state.messages))
    if (message.re !== null && Object.hasOwn(rows, message.re)) replies.set(message.re, [...(replies.get(message.re) ?? []), shown(state, message.id)!])
  const threads = Object.entries(rows).flatMap(([id, row]) => {
    const root = shown(state, id)
    if (!root) return []
    const loaded = (replies.get(id) ?? []).sort(byWritten)
    const last = row.last === null ? null : (shown(state, row.last) ?? null)
    return [{ root, replies: loaded, pending: state.pending.filter((post) => post.re === id), summary: summarize(loaded, row.replies, last) }]
  })
  threads.sort((a, b) => byWritten(a.summary.last ?? a.root, b.summary.last ?? b.root))
  return { threads, pending: state.pending.filter((post) => post.channel === channel && post.re === null) }
}

export function thread(state: State, root: string): Thread | null {
  const view = shown(state, root)
  if (!view) return null
  const replies = Object.values(state.messages)
    .filter((message) => message.re === root)
    .sort(byWritten)
    .map((message) => shown(state, message.id)!)
  return { root: view, replies, pending: state.pending.filter((post) => post.re === root) }
}

/** A channel's mirror in Slack, of the syncs the board runs: the one that runs, else the newest one waiting to be accepted, else one that stopped. */
export function mirrorOf(state: Pick<State, 'syncs'>, channel: string): ManagedSyncView | undefined {
  const of = (stands: ManagedSyncView['state']) => state.syncs?.filter((sync) => sync.source === 'slack' && sync.channel === channel && sync.state === stands).at(-1)
  return of('active') ?? of('pending') ?? of('paused')
}

/**
 * Whether a mirror is this handle's to ask for, or to stop. Vercel's board takes that from a person
 * and refuses a project's own credential, whatever its grants say. That's what a page an app serves
 * writes with, so a mirror is asked for there from a terminal.
 */
export const asksMirrors = (me: Pick<Me, 'principal'>): boolean => !me.principal.startsWith('vercel:project:')

/** A channel's path, as the board takes one: lowercase segments joined by `/`. */
const CHANNEL_PATH = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/
/** The longest path the board takes. */
const CHANNEL_PATH_MAX = 2048
/** A Slack channel's name, as Slack makes them in these letters: lowercase, digits, `-` and `_`, 80 at most. */
const SLACK_NAME = /^[a-z0-9_-]{1,80}$/
/** Where a team's board on Vercel is, as its discovery says it: its ID and its team's, which the CLI's `--url` finds it by. */
const VERCEL_BOARD = /^https:\/\/api\.vercel\.com\/v1\/messageboard\/boards\/[A-Za-z0-9_-]+\?teamId=[A-Za-z0-9_-]+$/

/** The commands that ask for a mirror, or what there's no command `without`. */
export type MirrorCommands = { commands: string[] } | { without: 'board' | 'channel' | 'slack' | 'name' }

/**
 * The commands that ask for a channel's mirror from a terminal, as whoever runs them, on the board
 * the page shows. They name it by where its discovery says it is, so a terminal that's on another
 * board asks this one all the same. A sync makes no channel, so one that isn't `there` yet is made first.
 *
 * The channel is whatever the page's address names, and a command is pasted into any shell. So
 * nothing is quoted for one shell's rules: only what every shell reads as plain words goes in. With
 * a board that didn't say where it is, a channel that isn't a path, no Slack channel yet, or one
 * that isn't a `name` in these letters, there are no commands.
 */
export function mirrorCommands(discovery: Pick<Discovery, 'url'> | null, channel: string, slack: string, there = true): MirrorCommands {
  if (!discovery || !VERCEL_BOARD.test(discovery.url)) return { without: 'board' }
  if (channel.length > CHANNEL_PATH_MAX || !CHANNEL_PATH.test(channel)) return { without: 'channel' }
  const named = slack.trim().replace(/^#/, '')
  if (named === '') return { without: 'slack' }
  if (!SLACK_NAME.test(named)) return { without: 'name' }
  // Its `?` is a pattern to a shell that reads it bare, and in double quotes every shell reads these letters as they are.
  const on = ` --url "${discovery.url}"`
  const sync = `npx @vercel/board sync ${channel} slack/vercel:#${named}${on}`
  return { commands: there ? [sync] : [`npx @vercel/board channels create ${channel}${on}`, sync] }
}

/**
 * Each channel's threads among what the page holds, the one last written in first, `limit` of them
 * at most: what a list of channels shows under each, with nothing read for it. A thread whose
 * first message the page doesn't hold, or that was removed, isn't listed.
 */
export function threadsHeld(state: State, limit: number): Map<string, MessageView[]> {
  const last = new Map<string, number>()
  for (const message of Object.values(state.messages)) {
    const root = message.re ?? message.id
    const at = Date.parse(message.createdAt)
    if (at > (last.get(root) ?? 0)) last.set(root, at)
  }
  const held = new Map<string, MessageView[]>()
  for (const [id] of [...last].sort((a, b) => b[1] - a[1])) {
    const root = shown(state, id)
    if (!root || root.re !== null || root.deleted) continue
    const under = held.get(root.channel) ?? []
    if (under.length < limit) held.set(root.channel, [...under, root])
  }
  return held
}

/** Your newest message among `messages`, for ↑ to edit. */
export const lastOwn = (messages: MessageView[], me: string) => [...messages].reverse().find((m) => m.by.actor === me && !m.deleted)

/** The newest messages across every channel (that `keep` keeps), oldest first. */
export function recent(state: State, limit = 200, keep: (m: MessageView) => boolean = () => true): MessageView[] {
  return Object.values(state.messages)
    .filter(keep)
    .sort((a, b) => byWritten(b, a))
    .slice(0, limit)
    .reverse()
    .map((message) => shown(state, message.id)!)
}

/** A view's filters, as the board's API takes them: `label` is `key`, `key=value`, or `key=a|b`. */
export type Filter = { from?: string; label: string[]; text?: string }

export const filtering = (filter: Filter) => !!(filter.from || filter.text || filter.label.length)

function hasLabel(labels: Record<string, string>, filter: string): boolean {
  const at = filter.indexOf('=')
  if (at === -1) return filter in labels
  const key = filter.slice(0, at)
  return key in labels && filter.slice(at + 1).split('|').includes(labels[key]!)
}

/** The board's filter rules, for messages already here: labels match on the message or its thread's root. */
export function matches(state: State, message: MessageView, filter: Filter): boolean {
  if (filter.from && (message.from ?? 'board') !== filter.from) return false
  if (filter.text && !message.text.toLowerCase().includes(filter.text.toLowerCase())) return false
  const root = message.re === null ? undefined : state.messages[message.re]
  return filter.label.every((label) => hasLabel(message.labels, label) || (root !== undefined && hasLabel(root.labels, label)))
}

/** Every label key on the loaded messages, with the values each has taken: suggestions for pickers. */
export function knownLabels(state: State): Map<string, Set<string>> {
  const known = new Map<string, Set<string>>()
  for (const message of Object.values(state.messages))
    for (const [key, value] of Object.entries(message.labels)) {
      let values = known.get(key)
      if (!values) known.set(key, (values = new Set()))
      values.add(value)
    }
  return known
}

const GROUP_MS = 5 * 60_000
const sameDay = (a: string, b: string) => new Date(a).toDateString() === new Date(b).toDateString()

export type Groupable = Pick<MessageView, 'by' | 'createdAt' | 'deleted' | 'channel' | 're'>

/**
 * The platform whose logo a message wears, for one that came from a platform: its author's, as their
 * sync key was registered, or else what the board's sync entries say of the key it came through.
 */
export const sourcePlatform = (m: Pick<MessageView, 'from' | 'author'>, platforms: Record<string, string> = {}): string | null =>
  m.from === null ? null : (m.author?.platform ?? platforms[m.from] ?? m.from)

/**
 * Whether `m` continues `previous` under one header, as Slack shows a run of messages: by the same
 * author in the same place (a channel's threads, or one thread's replies), the same day and close in
 * time, with nothing in between. A thread with replies ends the run, so the next shows who wrote it.
 */
export function continues(previous: Groupable | undefined, m: Groupable, hasReplies = false): boolean {
  return (
    !!previous &&
    !hasReplies &&
    !previous.deleted &&
    previous.by.actor === m.by.actor &&
    previous.channel === m.channel &&
    previous.re === m.re &&
    sameDay(previous.createdAt, m.createdAt) &&
    gap(previous, m) >= 0 &&
    gap(previous, m) < GROUP_MS
  )
}

// A channel lists threads by latest activity, so an older one can come after a newer one: it never runs on from it.
const gap = (previous: Groupable, m: Groupable) => Date.parse(m.createdAt) - Date.parse(previous.createdAt)


// --- who's who ---------------------------------------------------------------------------------

/** Who's looking: what the board says of you (`team.me()`), and what you may do where. */
export type Viewer = {
  actor: string
  principal: string
  /** The profile you write as, or null as yourself. */
  profile: string | null
  may(permission: 'post' | 'label' | 'sync' | 'manage', channel: string): boolean
  /** `manage` at `*`: what registering a schema and listing grants need. */
  manages: boolean
}

/**
 * An actor or a principal by name: as the board last said who they are, or else what their ID
 * says, a profile and the last part of its principal's (`local:user:julian+codex` is `codex via julian`).
 */
export function nameOf(state: State, id: string): string {
  const known = state.actors[id]
  if (known) return shownName(known)
  const plus = id.indexOf('+')
  const principal = plus === -1 ? id : id.slice(0, plus)
  const tail = state.actors[principal]?.name ?? principal.slice(principal.lastIndexOf(':') + 1)
  return plus === -1 ? tail : `${id.slice(plus + 1)} via ${tail}`
}

const NAMES = new WeakMap<State['actors'], Record<string, string>>()
/**
 * Every actor the page knows, by ID, by their own name, which a mention of them reads as: the same
 * record until one of them changes, so a row's text renders once.
 */
export function namesOf(state: State): Record<string, string> {
  let names = NAMES.get(state.actors)
  if (!names) NAMES.set(state.actors, (names = Object.fromEntries(Object.entries(state.actors).map(([id, actor]) => [id, actor.name]))))
  return names
}

// --- who a message can mention -----------------------------------------------------------------

/** Someone a message can mention, as a list of them shows: who they are, and the handle that's typed for them. */
export type Mentionable = { id: string; handle: string; name: string; avatar: string | null }

const MENTIONABLE = new WeakMap<State['actors'], Mentionable[]>()
/**
 * Everyone the page knows that a message can mention, by handle: each actor whose `@handle` reads as
 * a mention, and whose ID an `@[…]` can hold. The same list until one of them changes.
 */
export function mentionables(state: State): Mentionable[] {
  let list = MENTIONABLE.get(state.actors)
  if (!list) {
    list = Object.entries(state.actors)
      .filter(([id, actor]) => typable(actor.handle) && /^[^\]\s]+$/.test(id))
      .map(([id, actor]) => ({ id, handle: actor.handle, name: shownName(actor), avatar: actor.avatar }))
      .sort((a, b) => a.handle.localeCompare(b.handle) || a.id.localeCompare(b.id))
    MENTIONABLE.set(state.actors, list)
  }
  return list
}

/**
 * How well what's typed after an `@` finds someone, and 0 when it doesn't: the start of their handle
 * first, then the start of a part of it or of a word of their name (`cl` for `julian/claude`), then
 * anywhere in either.
 */
export function mentionRank(who: Pick<Mentionable, 'handle' | 'name'>, typed: string): number {
  const query = typed.toLowerCase()
  const handle = who.handle.toLowerCase()
  const name = who.name.toLowerCase()
  if (handle.startsWith(query)) return 3
  if ([...handle.split('/'), ...name.split(/\s+/)].some((part) => part.startsWith(query))) return 2
  return handle.includes(query) || name.includes(query) ? 1 : 0
}

// --- mentions of you ---------------------------------------------------------------------------

/**
 * The new post a live event brings when it mentions `person`, as `--mentions me` matches: their
 * actor ID (`@[id]`) or handle (`@julian`) in the text, outside code. A mention of one of their
 * profiles isn't one of them. Their own posts don't count; their agents' do.
 */
export function mentionOf(event: BoardEventView, person: Pick<Me, 'actor' | 'handle'>): MessageView | null {
  const message = event.message
  if (event.type !== 'message.posted' || !message || message.deleted || message.by.actor === person.actor) return null
  const mentioned = event.mentionsViewer ?? mentionsMe(message.text, { id: person.actor, handle: person.handle })
  return mentioned ? message : null
}

// --- tasks: a thread with a state ---------------------------------------------------------

// #region guide inspector/task-state.ts
export type TaskState = TaskView['state']

/**
 * A task's state as it stands now. A claim past its lease is over, so its task is ready, whatever
 * the board last wrote: a board with no timers says `claimed` until something asks.
 */
export function stateNow(task: TaskView, now: number): TaskState {
  return task.state === 'claimed' && task.claim !== null && Date.parse(task.claim.until) <= now ? 'ready' : task.state
}
// #endregion

/** A root that's a task. */
export type TaskRoot = MessageView & { task: TaskView }
export const isTask = (message: MessageView | null | undefined): message is TaskRoot => !!message?.task

/** A claim this tab made, by the epoch it was made at. Its token, a secret, stays out of the page's state: the data module keeps it. */
export type Claim = { epoch: number }

/** The states a task can still leave by being worked: what a list shows unless it's asked for more. */
export const OPEN_STATES: readonly TaskState[] = ['waiting', 'ready', 'claimed', 'blocked']

/** The profiles the board has seen a principal write as, then the usual agents: who a task of its can be for. */
export function profilesOf(state: State, principal: string): string[] {
  const seen = Object.keys(state.actors).flatMap((id) => (id.startsWith(`${principal}+`) ? [id.slice(principal.length + 1)] : []))
  return [...new Set([...seen, 'claude', 'codex'])]
}

/** Takes in a claim this tab made: the task as the claim left it, and what its writes carry. */
export function claimed(state: State, view: MessageView, claim: Claim, observedAt = 0): State {
  const next = merge({ ...state, claims: { ...state.claims, [view.id]: claim } }, [view], observedAt)
  // The feed can be ahead of the claim's answer: a task that has moved on since isn't held.
  const now = next.messages[view.id]?.task
  return now?.state === 'claimed' && now.epoch === claim.epoch ? next : unclaimed(next, view.id)
}

/** Forgets a claim: the board said it's over. */
export function unclaimed(state: State, task: string): State {
  if (!state.claims[task]) return state
  const claims = { ...state.claims }
  delete claims[task]
  return { ...state, claims }
}

/** The claim this tab holds on a task, while it's live: the board still shows it, and its lease hasn't run out. */
export function holding(state: State, root: TaskRoot, now: number): Claim | undefined {
  const claim = state.claims[root.id]
  const { task } = root
  return claim && task.state === 'claimed' && task.epoch === claim.epoch && task.claim !== null && Date.parse(task.claim.until) > now ? claim : undefined
}

/**
 * What the viewer can do to a task now, by the board's rules, so the page offers only that. The
 * board decides each write all the same: a view can be a moment old.
 */
export type Moves = {
  claim: boolean
  /** This tab holds its claim: it can renew, release, complete, fail, and block it. */
  held: boolean
  /** The viewer holds it, but not from this tab: the claim was made elsewhere, or a reload lost it. */
  elsewhere: boolean
  /** As its owner, or with `manage` in its channel. `hold` blocks one no one has claimed. */
  hold: boolean
  unblock: boolean
  reopen: boolean
  assign: boolean
  cancel: boolean
}

export function moves(state: State, root: TaskRoot, viewer: Viewer, now: number): Moves {
  const { task, channel } = root
  const current = stateNow(task, now)
  const finished = current === 'completed' || current === 'failed' || current === 'canceled'
  // Its owner changes it: the principal itself, as no profile, or the one of its actors that made
  // it a task (`by`). The owner comes first: another principal's own ID can read the same as `by`.
  const mine = task.owner === viewer.principal && (viewer.profile === null || task.by === viewer.actor)
  const owns = viewer.may('manage', channel) || (mine && (viewer.may('post', channel) || viewer.may('label', channel)))
  const held = holding(state, root, now) !== undefined
  return {
    claim: current === 'ready' && !root.deleted && viewer.may('label', channel) && (task.for === null || (task.for === viewer.actor && task.owner === viewer.principal)),
    held,
    elsewhere: !held && current === 'claimed' && task.claim?.actor === viewer.actor,
    hold: owns && (current === 'waiting' || current === 'ready'),
    unblock: owns && current === 'blocked',
    reopen: owns && current === 'failed',
    assign: owns && !finished,
    cancel: owns && current !== 'completed' && current !== 'canceled',
  }
}

/** Which tasks a list shows, as the board's API takes them: `channel` is a channel or, with a trailing `/`, it and what's under it. */
export type TaskFilter = { channel?: string; state: 'open' | 'all' | TaskState; label: string[]; owner?: string; for?: string }

const inChannel = (channel: string, wanted: string) => (wanted.endsWith('/') ? channel === wanted.slice(0, -1) || channel.startsWith(wanted) : channel === wanted)

/** Where a task list can look: a tree (`work/`, it and what's under it) or one channel, and how many of your channels it holds. */
export type TaskPlace = { place: string; channels: number }

/**
 * The places one level below `under`, a tree such as `work/`, or below the whole board without it:
 * the tree's own channel, each tree under it, and each channel with nothing under it, by name. For a
 * board that lists tasks a tree at a time, as Vercel's does for a caller who doesn't read every
 * channel: a tree that's still too big has places of its own.
 */
export function placesUnder(channels: string[], under?: string): TaskPlace[] {
  const base = under === undefined ? '' : under.endsWith('/') ? under : `${under}/`
  const own = base.slice(0, -1)
  const inside = channels.filter((path) => path.startsWith(base))
  const treeOf = (path: string) => `${base}${path.slice(base.length).split('/')[0]}/`
  const trees = new Set(inside.filter((path) => path.slice(base.length).includes('/')).map(treeOf))
  const found = new Map<string, TaskPlace>()
  if (base && channels.includes(own)) found.set(own, { place: own, channels: 1 })
  for (const path of inside) {
    // A channel with channels under it goes with them, in its tree: the tree holds it.
    const place = trees.has(treeOf(path)) ? treeOf(path) : path
    const known = found.get(place)
    if (known) known.channels++
    else found.set(place, { place, channels: 1 })
  }
  return [...found.values()].sort((a, b) => (a.place < b.place ? -1 : a.place > b.place ? 1 : 0))
}

/** The board's rules for a task list, for tasks already here, so one that changes state moves in or out as it happens. */
export function taskMatches(root: TaskRoot, filter: TaskFilter, now: number): boolean {
  const { task } = root
  if (root.deleted) return false
  if (filter.channel && !inChannel(root.channel, filter.channel)) return false
  // Open is what the task wears; a state by name is what it is now, so a lapsed claim lists as ready.
  if (filter.state === 'open' ? !OPEN_STATES.includes(task.state) : filter.state !== 'all' && stateNow(task, now) !== filter.state) return false
  if (filter.owner && task.owner !== filter.owner) return false
  if (filter.for && task.for !== filter.for) return false
  return filter.label.every((label) => hasLabel(root.labels, label))
}

/**
 * The loaded tasks a filter keeps, oldest first: the order a queue works them in. While the board
 * has more than it listed, the list ends at `through`, the last one it did, so a new task doesn't
 * show after a gap.
 */
export function tasks(state: State, filter: TaskFilter, now: number, through?: Pick<MessageView, 'createdAt' | 'id'>): TaskRoot[] {
  const found: TaskRoot[] = []
  for (const message of Object.values(state.messages)) {
    if (!isTask(message) || !taskMatches(message, filter, now)) continue
    if (through && byWritten(message, through) > 0) continue
    found.push(shown(state, message.id) as TaskRoot)
  }
  return found.sort(byWritten)
}

/** How many tasks are open, once every open one is loaded. */
export const openTasks = (state: State): number | null =>
  state.tasksCounted ? Object.values(state.messages).filter((m) => isTask(m) && !m.deleted && OPEN_STATES.includes(m.task.state)).length : null

// --- blocks and schemas -------------------------------------------------------------------

/** A piece of a message's body: prose, or a block the board read out of it. */
export type BodyPart = { text: string } | { block: BlockView }

/**
 * A message's text as prose and blocks, in order. A block is a fence in the text that names a
 * schema; only the ones the board lists are blocks (it checked them), so a fence in a platform's
 * text stays text. Blocks the text can't place come after it.
 */
export function bodyParts(text: string, blocks: BlockView[]): BodyPart[] {
  if (blocks.length === 0) return text.trim() ? [{ text }] : []
  const fences = findBlocks(text).filter((found) => found.data !== undefined && found.name !== undefined)
  if (fences.length !== blocks.length) return [...(text.trim() ? [{ text }] : []), ...blocks.map((block) => ({ block }))]
  const parts: BodyPart[] = []
  let at = 0
  fences.forEach((fence, i) => {
    const before = text.slice(at, fence.start)
    if (before.trim()) parts.push({ text: before })
    parts.push({ block: blocks[i]! })
    at = fence.end
  })
  if (text.slice(at).trim()) parts.push({ text: text.slice(at) })
  return parts
}

/** A registered schema version, or undefined for one the registry doesn't hold (or hasn't been read). */
export const schemaOf = (state: Pick<State, 'schemas'>, name: string, version: number): SchemaView | undefined =>
  state.schemas?.find((schema) => schema.name === name && schema.version === version)

/** A block's field names and descriptions, in schema order then extras, without reading values. */
export function blockFieldMeta(block: BlockView, schema: SchemaView | undefined): { name: string; description?: string }[] {
  const defined = schema?.schema.properties
  // A property's definition may be `true` or `false`, which says nothing of it.
  const properties = (isRecord(defined) ? defined : {}) as Record<string, unknown>
  const names = [...Object.keys(properties).filter((name) => Object.hasOwn(block.data, name)), ...Object.keys(block.data).filter((name) => !Object.hasOwn(properties, name))]
  return names.map((name) => {
    const property = properties[name]
    const description = isRecord(property) ? property.description : undefined
    return { name, ...(typeof description === 'string' ? { description } : {}) }
  })
}

/** A block's fields, in the order its schema lists them, then any it doesn't: each with what the schema says of it. */
export function blockFields(block: BlockView, schema: SchemaView | undefined): { name: string; value: unknown; description?: string }[] {
  return blockFieldMeta(block, schema).map((field) => ({ ...field, value: block.data[field.name] }))
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * A property's type in a word. A JSON Schema property is an object, or `true` for anything and
 * `false` for nothing, and an object may name no type at all.
 */
export function propertyType(property: unknown): string {
  if (property === false) return 'never'
  if (!isRecord(property)) return 'any'
  const type = Array.isArray(property.type) ? property.type.join(' | ') : typeof property.type === 'string' ? property.type : Array.isArray(property.enum) ? 'enum' : 'const' in property ? 'const' : 'any'
  return typeof property.format === 'string' ? `${type} (${property.format})` : type
}

/** A schema's properties as rows: each one's name, its type in a word, whether it's required, and what the schema says of it. */
export function schemaFields(schema: Record<string, unknown>): { name: string; type: string; required: boolean; description: string }[] {
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  return Object.entries(isRecord(schema.properties) ? schema.properties : {}).map(([name, property]) => ({
    name,
    type: propertyType(property),
    required: required.has(name),
    description: isRecord(property) && typeof property.description === 'string' ? property.description : '',
  }))
}

/** The registry by name: each schema's versions, oldest first, built-ins before the board's own. */
export function schemasByName(schemas: SchemaView[]): { name: string; builtIn: boolean; versions: SchemaView[] }[] {
  const names = new Map<string, SchemaView[]>()
  for (const schema of schemas) names.set(schema.name, [...(names.get(schema.name) ?? []), schema])
  return [...names]
    .map(([name, versions]) => ({ name, builtIn: versions.some((v) => v.builtIn), versions: versions.sort((a, b) => a.version - b.version) }))
    .sort((a, b) => Number(b.builtIn) - Number(a.builtIn) || a.name.localeCompare(b.name))
}

/** Takes in a schema version the board registered, once. */
export function addSchema(state: State, schema: SchemaView): State {
  if (state.schemas?.some((known) => known.id === schema.id)) return state
  return { ...state, schemas: [...(state.schemas ?? []), schema] }
}

// --- what a board answers when asked for a list ---------------------------------------------

/** A list the page asked the board for: not asked yet, on its way, here, or what the board answered instead. */
export type Listed<T> = { is: 'unasked' } | { is: 'loading' } | { is: 'here'; items: T[] } | { is: 'failed'; why: string }

// --- access -----------------------------------------------------------------------------------

/**
 * What a grant gives, from lines as the CLI writes them: `work/=read,post`, `secrets/=none`,
 * `*=all`. Which patterns and permissions exist is the board's to say; this only reads the shape.
 */
export function canFromLines(text: string): { can: Record<string, 'all' | 'none' | string[]> } | { problem: string } {
  const can: Record<string, 'all' | 'none' | string[]> = {}
  for (const line of text.split(/[\n;]/).map((line) => line.trim()).filter(Boolean)) {
    const at = line.indexOf('=')
    const pattern = at === -1 ? '' : line.slice(0, at).trim()
    const gives = line.slice(at + 1).trim()
    if (!pattern || !gives) return { problem: `${line} isn't pattern=permissions, like work/=read,post` }
    can[pattern] = gives === 'all' || gives === 'none' ? gives : gives.split(',').map((permission) => permission.trim()).filter(Boolean)
  }
  return Object.keys(can).length > 0 ? { can } : { problem: 'Say what it gives: a line like work/=read,post' }
}

// --- schedules ---------------------------------------------------------------------------------

/** The pending schedules that reply in a thread, soonest first. */
export function threadSchedules(state: State, root: string): ScheduleView[] {
  if (state.schedules.is !== 'here') return []
  return state.schedules.items.filter((schedule) => schedule.re === root && schedule.state === 'pending').sort((a, b) => (a.next ?? '').localeCompare(b.next ?? ''))
}

// --- your inbox: what reached you, and what you follow --------------------------------------

// #region guide inspector/inbox-state.ts
/** What a page keeps of an inbox: its items by key, the version each one it saw removed went at, and where its feed is. */
export type Kept = { items: Record<string, InboxItemView>; gone: Record<string, number>; cursor: string | null }

/** What an item is known by: whose inbox it's in, its thread, and the one message it is when it was added by itself. */
export const itemKey = (item: Pick<InboxItemView, 'reader' | 'thread' | 'message'>) => `${item.reader} ${item.thread} ${item.message ?? ''}`

/** The newest the page knows of an item: its version, or its removal's. */
const known = (inbox: Kept, key: string) => inbox.items[key]?.version ?? inbox.gone[key] ?? 0

/**
 * Folds in one event of the inbox's feed: an item as it is now, or one its reader removed. Each
 * has a version, so an event older than what the page holds moves only where the feed is.
 */
export function heardOf<Inbox extends Kept>(inbox: Inbox, event: InboxEventView): Inbox {
  const key = itemKey(event.type === 'inbox.item' ? event.item : event)
  const version = event.type === 'inbox.item' ? event.item.version : event.version
  if (version < known(inbox, key)) return { ...inbox, cursor: event.cursor }
  const items = { ...inbox.items }
  const gone = { ...inbox.gone }
  if (event.type === 'inbox.item') {
    items[key] = event.item
    delete gone[key]
  } else {
    delete items[key]
    gone[key] = version
  }
  return { ...inbox, items, gone, cursor: event.cursor }
}

/**
 * Takes in items a read or a write answered, each unless the page holds newer of it: a later
 * version, or its removal. So an answer that comes in late never undoes what the feed said since.
 */
export function answered<Inbox extends Kept>(inbox: Inbox, views: InboxItemView[]): Inbox {
  const items = { ...inbox.items }
  const gone = { ...inbox.gone }
  for (const view of views) {
    const key = itemKey(view)
    if (view.version < known(inbox, key)) continue
    items[key] = view
    delete gone[key]
  }
  return { ...inbox, items, gone }
}
// #endregion

/**
 * An item gone by its reader's own write: `item` is it as the page held it when it asked. One the
 * page has heard newer of since stays, and the feed says what became of it.
 */
export function removed(inbox: Inbox, item: InboxItemView): Inbox {
  const key = itemKey(item)
  if (inbox.items[key]?.version !== item.version) return inbox
  const items = { ...inbox.items }
  delete items[key]
  return { ...inbox, items, gone: { ...inbox.gone, [key]: item.version } }
}

/** The messages an item shows: its thread's first, and its newest, or the message it is. */
const shownBy = (items: InboxItemView[]) => items.flatMap((item) => (item.last.id === item.first.id ? [item.first] : [item.first, item.last]))

/**
 * The messages an item's row shows, as the page has them now. The item's own copies are from when
 * the item was read, and nothing in the inbox changes when a message is edited or deleted: the
 * board's feed says so, and the page's messages have it.
 */
export function itemShows(state: State, item: InboxItemView): Pick<InboxItemView, 'first' | 'last'> {
  return { first: shown(state, item.first.id) ?? item.first, last: shown(state, item.last.id) ?? item.last }
}

/** Why an item is in the inbox, as the one reason its row names: a mention first, then its task, one you added, a thread you follow, and its channel last. Null when the board gives none. */
export const itemKind = (item: Pick<InboxItemView, 'reasons'>): InboxItemView['reasons'][number] | null =>
  (['mention', 'task', 'added', 'thread', 'channel'] as const).find((reason) => item.reasons.includes(reason)) ?? null

/** Folds one event of the inbox's feed into the page: the item, and the messages it shows. */
export function applyInboxEvent(state: State, event: InboxEventView): State {
  const next = event.type === 'inbox.item' ? merge(state, shownBy([event.item])) : state
  return { ...next, inbox: heardOf(next.inbox, event) }
}

/** Takes in what a read or a write of the inbox answered: its items, and the messages they show. */
export function takeInbox(state: State, items: InboxItemView[]): State {
  const next = merge(state, shownBy(items))
  return { ...next, inbox: answered(next.inbox, items) }
}

/**
 * Takes in a page of the inbox, the page's `asked`-th read of it: its items, and the board's count
 * of the unread ones, which is of the whole inbox whatever the page holds. What's kept is how many
 * of them the page doesn't hold, so reading one it does hold counts at once. A read asked before
 * the one the count is from, and answered after it, leaves the count alone.
 */
export function takeInboxCount(state: State, page: InboxPage, asked: number, now: number): State {
  const next = takeInbox(state, page.items)
  if (asked >= next.inbox.counted) return { ...next, inbox: { ...next.inbox, unseen: Math.max(0, page.unread - inboxRows(next, 'unread', now).length), counted: asked } }
  if (next.inbox.unseen === null) return next
  // The unread items it brought in were among the ones the count had past the page: held now, each counts once.
  const brought = inboxRows(next, 'unread', now).filter((row) => !Object.hasOwn(state.inbox.items, itemKey(row))).length
  return { ...next, inbox: { ...next.inbox, unseen: Math.max(0, next.inbox.unseen - brought) } }
}

/** Takes in a page of one of the inbox's lists, the page's `asked`-th read of it, and where the list goes on from. A list's first page says where the inbox is. */
export function takeInboxPage(state: State, list: InboxList, page: InboxPage, asked: number, now: number): State {
  const next = takeInboxCount(state, page, asked, now)
  return { ...next, inbox: { ...next.inbox, older: { ...next.inbox.older, [list]: page.older }, cursor: next.inbox.cursor ?? page.cursor } }
}

/** Whether an item is snoozed at `now`: hidden until its time comes, which the page's clock says, on any board. */
export const snoozedAt = (item: InboxItemView, now: number) => item.snoozed !== null && Date.parse(item.snoozed) > now

/** The board's order for an inbox: the item something last arrived in first. Negative when `a` comes before `b`. */
const byArrival = (a: Pick<InboxItemView, 'at' | 'thread'>, b: Pick<InboxItemView, 'at' | 'thread'>) => Date.parse(b.at) - Date.parse(a.at) || (a.thread < b.thread ? 1 : -1)

/** Whether an item has something its reader hasn't read: a message that arrived, or what its task did, assigned to them or ready. */
export const itemUnread = (item: Pick<InboxItemView, 'unread' | 'unreadTask'>) => item.unread > 0 || Boolean(item.unreadTask)

/** What an item's row says is new in it: what its task did, then how many messages. */
export const itemNews = (item: Pick<InboxItemView, 'unread' | 'unreadTask'>): string[] => [...(item.unreadTask ? [item.unreadTask] : []), ...(item.unread > 0 ? [`${item.unread} new`] : [])]

/** One of the inbox's lists as the board orders it: the item something last arrived in first. */
export function inboxRows(state: State, list: InboxList, now: number, open: Pick<InboxItemView, 'thread' | 'message'> | null = null): InboxItemView[] {
  const { reader, items } = state.inbox
  // Opening an item reads it. Opened from the unread ones, it stays among them while it's open: `open` is that item.
  const stays = (item: InboxItemView) => open !== null && list === 'unread' && item.thread === open.thread && item.message === open.message
  return Object.values(items)
    .filter((item) => item.reader === reader && snoozedAt(item, now) === (list === 'snoozed'))
    .filter((item) => (list === 'unread' ? itemUnread(item) || stays(item) : list === 'read' ? !itemUnread(item) : true))
    .sort(byArrival)
}

/** What names an item, in an address and to the board: the message it is, or its thread's first. */
export const itemId = (item: Pick<InboxItemView, 'thread' | 'message'>) => item.message ?? item.thread

/** The reader's item an ID names, as the board names one: a reply's own, when it was added by itself, and its thread's otherwise. */
export function itemNamed(state: State, id: string): InboxItemView | undefined {
  const { reader, items } = state.inbox
  if (reader === null) return undefined
  const own = Object.values(items).find((item) => item.reader === reader && item.message === id)
  return own ?? items[itemKey({ reader, thread: state.messages[id]?.re ?? id, message: null })]
}

/**
 * The message to mark a thread's item unread from, for it to be unread from `from` on: `from`
 * itself, unless that reply is in the inbox by itself too. An ID names a reply's own item before
 * its thread's, so the thread's is then marked from the nearest message before `from` that names
 * it: one with no item of its own, the root at the furthest. What others wrote between the two is
 * unread again with it.
 */
export function unreadAnchor(state: State, item: Pick<InboxItemView, 'reader' | 'thread' | 'message'>, from: string): string {
  if (item.message !== null) return from
  const own = new Set(Object.values(state.inbox.items).flatMap((other) => (other.reader === item.reader && other.thread === item.thread && other.message !== null ? [other.message] : [])))
  if (!own.has(from)) return from
  const before = (thread(state, item.thread)?.replies ?? []).map((reply) => reply.id)
  const earlier = before.slice(0, Math.max(before.indexOf(from), 0)).findLast((id) => !own.has(id))
  return earlier ?? item.thread
}

/**
 * Where going through an inbox one by one goes next: the unread item after `from` in the unread
 * list, or the list's first when there's no `from`. `from` is an item as it stood when it was
 * shown, so what arrives in it meanwhile moves nothing. Null at the list's end: what's still unread
 * then was passed over, or arrived since.
 */
export function nextUnread(state: State, from: Pick<InboxItemView, 'at' | 'thread' | 'message'> | null, now: number): InboxItemView | null {
  const rows = inboxRows(state, 'unread', now)
  if (from === null) return rows[0] ?? null
  return rows.find((row) => itemId(row) !== itemId(from) && byArrival(from, row) < 0) ?? null
}

/**
 * How many of the reader's items are unread now: in all, the ones the page holds and the ones the
 * board counted past them, which is what the sidebar says beside the inbox. And in each channel,
 * among the ones the page holds.
 */
export function unreadIn(state: State, now: number): { total: number; channels: Map<string, number> } {
  const rows = inboxRows(state, 'unread', now)
  const channels = new Map<string, number>()
  for (const item of rows) channels.set(item.first.channel, (channels.get(item.first.channel) ?? 0) + 1)
  return { total: rows.length + (state.inbox.unseen ?? 0), channels }
}

/** The reader's item for a thread, as a thread: not a message of it added by itself. */
export const threadItem = (state: State, thread: string): InboxItemView | undefined =>
  state.inbox.reader === null ? undefined : state.inbox.items[itemKey({ reader: state.inbox.reader, thread, message: null })]

/** Where one reader of a thread open beside a view is in it: whose place it is, the message its "new" line is above, and whether they're at it, looking. */
export type Place = { reader: string | null; newFrom: string | null; looking: boolean }

/** A thread just opened: no line yet, and nobody has looked. */
export const arriving: Place = { reader: null, newFrom: null, looking: false }

/**
 * The "new" line of a thread that opening reads, as its reader looks at it and away: `unreadFrom`
 * is their item's, as the board has it now, and `visible` whether the page is in front of them. The
 * line goes above the first unread message they came to, by opening the thread or by coming back to
 * its tab, and stays there while they read on: reading it moves nothing. What arrives while they're
 * looking is read as it comes, and draws no line. The place is one reader's: whoever the page reads
 * as next, a profile say, arrives as anyone does.
 */
export function lookedAt(place: Place, reader: string | null, unreadFrom: string | null, visible: boolean): Place {
  const was = place.reader === reader ? place : { ...arriving, reader }
  if (!visible) return was.looking ? { ...was, looking: false } : was
  if (was.looking) return was
  return { reader, newFrom: unreadFrom ?? was.newFrom, looking: true }
}

/** The message a thread's "new" line is above for `reader`: none while the place kept is another reader's. */
export const newFromFor = (place: Place, reader: string | null) => (place.reader === reader ? place.newFrom : null)

/** What a follow is known by: a channel's name behind `#` (`#www/` for a subtree), or a thread's root. */
export const followKey = (follow: { channel: string } | { thread: string } | FollowView) => ('channel' in follow && follow.channel !== undefined ? `#${follow.channel}` : (follow as { thread: string }).thread)

/** Takes in follows the board listed, or one a write answered. */
export function following(state: State, follows: FollowView[]): State {
  return { ...state, inbox: { ...state.inbox, follows: { ...state.inbox.follows, ...Object.fromEntries(follows.map((follow) => [followKey(follow), follow])) } } }
}

/** A follow its reader left. */
export function unfollowed(state: State, key: string): State {
  if (!state.inbox.follows?.[key]) return state
  const follows = { ...state.inbox.follows }
  delete follows[key]
  return { ...state, inbox: { ...state.inbox, follows } }
}

/**
 * Posting in a thread follows it, and so does a message there that mentions its reader: a post the
 * feed brings says either without asking the board.
 */
function postFollows(state: State, message: MessageView): State {
  const { reader, follows } = state.inbox
  const thread = message.re ?? message.id
  if (follows === null || reader === null) return state
  if (message.by.actor === reader) return follows[thread]?.by === 'posted' ? state : following(state, [{ thread, by: 'posted', at: message.createdAt }])
  if (follows[thread] || !mentionsMe(message.text, { id: reader, handle: '' })) return state
  return following(state, [{ thread, by: 'mentioned', at: message.createdAt }])
}
