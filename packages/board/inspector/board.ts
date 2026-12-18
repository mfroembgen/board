import { useSyncExternalStore } from 'react'
import {
  BoardError,
  type ListedActor,
  type Attachment,
  type Board,
  type BoardEventView,
  type ChannelView,
  type EventsState,
  type ExplainPrincipal,
  type Explanation,
  type FollowView,
  type GrantInput,
  type GrantWriteOptions,
  type InboxEventView,
  type InboxItemView,
  type Me,
  type MessageView,
  type PostOptions,
  type SchemaInput,
  type ScheduleTiming,
  type SourceEvent,
  type SyncedView,
  type TaskView,
  type TypingView,
} from '@vercel/board'
import { compileAccess } from '@vercel/board/access'
import { toast } from './chrome.ts'
import { listing } from './listing.ts'
import { mentionChoices, type MentionQuery } from './mention-completion.ts'
import { mentions } from './mentions.ts'
import * as store from './store.ts'
import { refusal, said } from './words.ts'

// The page's data: one handle on the board, and every read and write the page makes through it.
// The handle is the one the page's entry gives `<App team={…} />`, so where the board is and whose
// credentials reach it is the entry's to say. Everything here is plain `team.*` calls.

/** A profile you post as: its name, and the avatar you gave it (an https URL), if any. */
export type Profile = { name: string; avatar?: string }

/** The handle the page was given, and the same one as no profile: you, where the handle is yours. */
let given: Board
let yourself: Board

/**
 * Whether everyone who opens the page shares its handle, as they do an app's own: it isn't whoever's
 * visiting, so the page writes only as a profile you name, never as the handle itself.
 */
export let shared = false

/**
 * Gives the page its handle, before anything reads: `<App>` does, as it first renders. The page
 * acts as the handle until you pick who to post as, and with `shared`, only once you have.
 */
export function connect(handle: Board, options: { shared?: boolean } = {}) {
  if (handle === given) return
  if (given === undefined) {
    // A claim's token is only in this tab: leaving the page gives up what it holds, so the browser asks first.
    addEventListener('beforeunload', (event) => {
      if (Object.keys(state.claims).length > 0) event.preventDefault()
    })
  }
  given = handle
  yourself = handle.as(null)
  shared = options.shared ?? false
  team = handleFor(profile)
}

// --- who you post as: `team.as(profile)` ------------------------------------------------

const PROFILE_KEY = 'board.profile'
const AVATARS_KEY = 'board.avatars'

const stored = <T>(key: string): T | undefined => {
  try {
    const value = localStorage.getItem(key)
    return value === null ? undefined : (JSON.parse(value) as T)
  } catch {
    return undefined
  }
}

/** `undefined`: as the handle the page was given. `null`: yourself. Else that profile (stored by its name alone, before avatars). */
let profile: Profile | null | undefined = (() => {
  const value = stored<string | Profile | null>(PROFILE_KEY)
  return typeof value === 'string' ? { name: value } : value
})()

/** The avatar you last gave each profile, so picking it again brings it back. */
const avatars: Record<string, string> = stored<Record<string, string>>(AVATARS_KEY) ?? {}

export const getProfile = () => profile

/**
 * Whether the page waits for a profile before it reads anything: on a handle its visitors share, with
 * none picked yet. The handle's own profile doesn't count there: it's the app's name, not the visitor's.
 */
export const needsName = () => shared && (profile === undefined || profile === null)
export const avatarOf = (name: string): string | undefined => avatars[name]

const handleFor = (choice: Profile | null | undefined) => (choice === undefined && !shared ? given : choice ? yourself.as(choice) : yourself)

/** The handle every call below goes through: the one the page was given, or you as the profile you picked. */
let team: Board

/** Switches who you post as, then learns the identity that is, and remembers it once the board takes it. */
export async function setProfile(next: Profile | null | undefined): Promise<boolean> {
  const handle = handleFor(next)
  try {
    const me = await handle.me()
    team = handle
    profile = next
    // A read on its way is the last reader's: nothing this one asks waits for it.
    opening.clear()
    set((s) => ({ ...s, me }))
    // The inbox shown is that actor's, and who's typing is read as them.
    void openInbox()
    openTyping()
  } catch (error) {
    toast(`Couldn't switch: ${said(error)}`)
    return false
  }
  if (next) {
    if (next.avatar) avatars[next.name] = next.avatar
    else delete avatars[next.name]
  }
  try {
    if (next === undefined) localStorage.removeItem(PROFILE_KEY)
    else localStorage.setItem(PROFILE_KEY, JSON.stringify(next))
    localStorage.setItem(AVATARS_KEY, JSON.stringify(avatars))
  } catch {}
  return true
}

/** What you may do where: `me.can` is each channel pattern's permissions, and `compileAccess` answers for a channel. */
export function viewerOf(me: Me): store.Viewer {
  const access = compileAccess(me.can)
  return { actor: me.actor, principal: me.principal, profile: me.profile, may: (permission, channel) => access.can(permission, channel), manages: access.at('manage', '*') }
}

// --- the page's state: what the board said, folded by store.ts --------------------------------

let state = store.initialState
const listeners = new Set<() => void>()

function set(next: (state: store.State) => store.State) {
  const updated = next(state)
  if (updated === state) return
  state = updated
  for (const listener of listeners) listener()
}

export function useBoard(): store.State {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => state,
  )
}

export const getState = () => state

const loaded = new Map<string, Promise<void>>()

/** Loads once per key; a failure can be retried. */
function once(key: string, load: () => Promise<void>): Promise<void> {
  let promise = loaded.get(key)
  if (!promise) {
    promise = load().catch((error) => {
      loaded.delete(key)
      toast(said(error))
    })
    loaded.set(key, promise)
  }
  return promise
}

// --- reading -----------------------------------------------------------------------

/** The most channels a board lists in one read. */
const CHANNELS = 500

/** Every channel of the board, a page at a time: the sidebar lists them all. */
async function everyChannel(): Promise<ChannelView[]> {
  const channels: ChannelView[] = []
  let after: string | undefined
  do {
    const page = await team.channels({ limit: CHANNELS, ...(after !== undefined ? { after } : {}) })
    channels.push(...page.channels)
    after = page.next ?? undefined
  } while (after !== undefined)
  return channels
}

/** The most actors a board lists in one read. */
const ACTORS = 500

/** Every actor the board lists, a page at a time: people, and the profiles directly under them. */
async function everyActor(handle: Board) {
  const actors: Awaited<ReturnType<Board['actors']>>['actors'] = []
  let after: string | undefined
  do {
    const page = await handle.actors({ limit: ACTORS, ...(after !== undefined ? { after } : {}) })
    actors.push(...page.actors)
    after = page.next ?? undefined
  } while (after !== undefined)
  return actors
}

/** How many of the feed's newest events fill the activity view: the most one read of them answers. */
const RECENT = 100
let requestOrder = 0
const beginRead = () => ++requestOrder

/**
 * The page shows once it knows who you are and the channels. The feed's newest events across them fill the
 * activity view, in one read, and the feed goes on from that read's cursor. A board that can't read them
 * across channels says so: its words show there, and the feed starts from now.
 */
export async function boot() {
  // Settled either way: a refusal is what the view shows, not a failed boot.
  const recentOrder = beginRead()
  const recent = team.poll({ all: true, last: RECENT }).then(
    (page) => ({ page }),
    (error: unknown) => ({ refused: refusal(error) }),
  )
  const [me, discovery, channels, unprofiled] = await Promise.all([
    team.me(),
    team.discovery().catch(() => null),
    everyChannel(),
    // You as no profile, asked beside the rest where the handle is a profile you picked.
    shared || team === yourself || team === given ? null : yourself.me(),
  ])
  set((s) => ({ ...s, me, discovery, channels: Object.fromEntries(channels.map((c) => [c.path, c])) }))
  // The handle the page was given may be a profile already: who it is says so.
  person = shared ? null : (unprofiled ?? (me.profile === null ? me : await yourself.me()))
  void openInbox()
  openTyping()
  const latest = await recent
  // Folded as live events are, oldest first, so an edit or a delete among them leaves its message as it is now.
  if ('page' in latest) {
    listed.apply(latest.page.events, recentOrder)
    set((s) => ({ ...s, cursor: latest.page.cursor }))
  } else set((s) => ({ ...s, activityRefused: latest.refused }))
  // A burst of events is one render: they're folded in a frame at a time.
  let streamOrder = beginRead()
  let queue: BoardEventView[] = []
  const flush = () => {
    const events = queue
    queue = []
    listed.apply(events, streamOrder)
    // A schedule's own state isn't in the feed, but its sends are: one that landed means the list moved.
    if (events.some((event) => event.message?.schedule !== undefined)) void loadSchedules()
  }
  follow(
    'page' in latest ? latest.page.cursor : undefined,
    (event) => {
      for (const listener of live) listener(event)
      if (queue.push(event) === 1) requestAnimationFrame(flush)
    },
    (feed) => {
      if (feed === 'live' && state.live === 'reconnecting') {
        if (queue.length) flush()
        streamOrder = beginRead()
      }
      set((s) => ({ ...s, live: feed === 'live' ? 'live' : 'reconnecting' }))
    },
  ).catch((error) => toast(`Live updates stopped: ${said(error)}`))
  // Who's who, for the names of a task's owner and holder; and the open tasks, for their count.
  void mentionActors().then((actors) => {
    const listed = Object.fromEntries(actors.map((actor) => [actor.id, actor]))
    set((s) => ({ ...s, actors: { ...listed, ...s.actors } }))
  }, () => {})
  void loadSchemas()
  void loadSchedules()
  void loadSyncs()
  void loadTasks({ state: 'open', label: [] }).then((listed) => 'cursor' in listed && !listed.more && set((s) => ({ ...s, tasksCounted: true })))
}

/** You as a person, whichever profile the page posts as. None on a handle its visitors share, which has no visitor to be. */
let person: Me | null = null
export const getPerson = () => person

const ACTORS_TTL_MS = 30_000
const ACTORS_BY_ID_MAX = 100
let directory: { handle: typeof team; at: number; actors: Promise<ListedActor[]> } | undefined

export function mentionActors(): Promise<ListedActor[]> {
  const at = Date.now()
  if (directory?.handle === team && at - directory.at < ACTORS_TTL_MS) return directory.actors
  const handle = team
  const actors = everyActor(handle)
  directory = { handle, at, actors }
  void actors.catch(() => {
    if (directory?.actors === actors) directory = undefined
  })
  return actors
}

export async function refreshMentionChoice(asked: ListedActor, query: MentionQuery, participants: readonly string[]) {
  const handle = team
  const loaded = await mentionActors()
  const actors = handle === team ? loaded : []
  const choice = mentionChoices(actors, query.text, participants).find(({ id }) => id === asked.id)
  const unchanged = choice && choice.canonicalId === asked.canonicalId && choice.handle === asked.handle
    && choice.name === asked.name && choice.platform === asked.platform
  return { actors, choice: unchanged ? choice : undefined }
}

type LabelRead = { at: number; evidence: number | undefined }
let labels: { handle: typeof team; reads: Map<string, LabelRead>; pending: Set<string> } | undefined
const visibleMentions = new Map<string, number>()
let refreshVisibleMentions: ReturnType<typeof setInterval> | undefined

function mentionIds(text: string): string[] {
  if (!text.includes('@[')) return []
  const ids = mentions(text).flatMap(({ mention }) =>
    mention.kind === 'actor' && mention.actor.includes(':') && mention.actor.length <= 300 ? [mention.actor] : [])
  return [...new Set(ids)]
}

function readMentionLabels(ids: Iterable<string>, evidence?: number) {
  const handle = team
  if (labels?.handle !== handle) labels = { handle, reads: new Map(), pending: new Set() }
  const { reads, pending } = labels
  const now = Date.now()
  const scheduled = pending.size > 0
  for (const id of ids) {
    const previous = reads.get(id)
    const expired = !previous || now - previous.at >= ACTORS_TTL_MS
    const changed = evidence !== undefined && evidence !== previous?.evidence
    if (!expired && !changed) continue
    reads.set(id, { at: now, evidence })
    pending.add(id)
  }
  if (scheduled || pending.size === 0) return
  queueMicrotask(() => {
    const requested = [...pending]
    pending.clear()
    for (let offset = 0; offset < requested.length; offset += ACTORS_BY_ID_MAX) {
      const id = requested.slice(offset, offset + ACTORS_BY_ID_MAX)
      const sent = id.map((id) => [id, reads.get(id)] as const)
      void handle.actors({ id }).then(({ actors }) => {
        if (handle !== team) return
        const current = sent.filter(([id, read]) => reads.get(id) === read)
        if (!current.length) return
        const found = new Map(actors.map((actor) => [actor.id, actor]))
        set((s) => {
          const updated = { ...s.actors }
          for (const [id] of current) {
            const actor = found.get(id)
            if (actor) updated[id] = actor
            else delete updated[id]
          }
          return { ...s, actors: updated }
        })
      }, () => {
        for (const [id, read] of sent) if (reads.get(id) === read) reads.delete(id)
      })
    }
  })
}

export function loadMentionLabels(text: string, evidence?: number) {
  readMentionLabels(mentionIds(text), evidence)
}

export function watchMentionLabels(text: string) {
  const ids = mentionIds(text)
  if (ids.length === 0) return
  for (const id of ids) visibleMentions.set(id, (visibleMentions.get(id) ?? 0) + 1)
  refreshVisibleMentions ??= setInterval(() => readMentionLabels(visibleMentions.keys()), ACTORS_TTL_MS)
  return () => {
    for (const id of ids) {
      const remaining = (visibleMentions.get(id) ?? 1) - 1
      if (remaining > 0) visibleMentions.set(id, remaining)
      else visibleMentions.delete(id)
    }
    if (!visibleMentions.size) {
      clearInterval(refreshVisibleMentions)
      refreshVisibleMentions = undefined
    }
  }
}

const live = new Set<(event: BoardEventView) => void>()

/**
 * Hears each live event as the feed brings it, before the page folds it in a frame: on the feed's
 * own callback, so a hidden tab, which gets no animation frames, hears it too.
 */
export function onLive(listener: (event: BoardEventView) => void): () => void {
  live.add(listener)
  return () => live.delete(listener)
}

/** What this tab posted, by ID, and the schedules it made: the feed brings them like anyone's. */
const written = new Set<string>()
const scheduledHere = new Set<string>()

/** Whether this tab wrote a message: a post it sent, one on its way that the feed brought first, or a schedule's send. */
export const wroteHere = (message: MessageView): boolean =>
  written.has(message.id) ||
  (message.schedule !== undefined && scheduledHere.has(message.schedule.id)) ||
  (state.me !== null && store.landed(state.pending.filter((post) => post.later === undefined), message, state.me.actor) !== undefined)

// #region guide inspector/live.ts
/**
 * Follows the board's feed from `after`, a read's cursor, or from now without one: every event since,
 * as it happens. `onState` hears whether it's connected, `live` or `retrying`, each time that changes.
 * The handle retries a dropped connection itself; this throws only when the board refuses the feed (a
 * token that ran out, say).
 */
async function follow(after: string | undefined, each: (event: BoardEventView) => void, onState: (state: EventsState) => void) {
  for await (const event of team.events({ all: true, ...(after !== undefined ? { after } : {}) }, { onState })) each(event)
}
// #endregion

// #region guide inspector/read.ts
const PAGE = 200

/** One channel's newest messages across its threads, roots and replies alike, oldest first. */
const readChannel = (channel: string) => team.channel(channel).messages({ limit: PAGE })

/** A thread: its root, its replies oldest first, and the cursor to follow it from. */
const readThread = (id: string) => team.thread(id)
// #endregion

/**
 * Each channel's view, a page of its threads at a time (by messages on a board from before `older`), through
 * whichever handle you post as now.
 */
const listed = listing(
  { threads: (query) => team.threads(query), messages: (channel) => readChannel(channel) },
  () => state,
  set,
  undefined,
  beginRead,
)

export const loadChannel = (channel: string) => once(`channel:${channel}`, () => listed.load(channel))

export async function loadOlder(channel: string): Promise<boolean> {
  try {
    return await listed.older(channel)
  } catch (error) {
    toast(said(error))
    return true
  }
}

export const loadThread = (id: string) =>
  once(`thread:${id}`, async () => {
    const observedAt = beginRead()
    const { message: root, replies } = await readThread(id)
    set((s) => store.merge(s, [root, ...replies], observedAt))
  })

export const loadInbox = (key: string): Promise<SourceEvent[]> => team.sourceEvents(key, { limit: 100 })

/** Threads a filtered view asks the board for, and how many of them it reads whole. */
const FILTERED = 50
const FILTERED_WHOLE = 30

/** The kinds of filtered read the board refused, each asked once: where, and by what. */
const unsupported = new Set<string>()

/**
 * History that matches a view's filters, from the board, so a filter finds older messages too; the
 * feed keeps it current. The board lists the threads with a match, and each longer one is read whole,
 * since the match may be any message of it. A board that can't find threads that way says so once,
 * and the filter then shows what matches among what's loaded.
 */
export const loadFiltered = (channel: string | undefined, filter: store.Filter) => {
  const kind = `${channel ? 'channel' : 'board'}:${filter.from ? 'from' : ''}:${filter.text ? 'text' : ''}:${filter.label.length > 0 ? 'label' : ''}`
  if (unsupported.has(kind)) return Promise.resolve()
  return once(`filtered:${channel ?? '*'}:${JSON.stringify(filter)}`, async () => {
    const observedAt = beginRead()
    const page = await team
      .threads({
        ...(channel ? { channel } : {}),
        ...(filter.from ? { from: filter.from } : {}),
        ...(filter.text ? { text: filter.text } : {}),
        ...(filter.label.length > 0 ? { label: filter.label } : {}),
        limit: FILTERED,
      })
      .catch((error: unknown) => {
        if ((error as { status?: unknown } | null)?.status === 501) unsupported.add(kind)
        throw error
      })
    set((s) => store.merge(s, page.threads.flatMap((thread) => (thread.last ? [thread.message, thread.last] : [thread.message])), observedAt))
    await Promise.all(page.threads.filter((thread) => thread.replies > 1).slice(0, FILTERED_WHOLE).map((thread) => loadThread(thread.message.id)))
  })
}

// --- who's typing: everyone the board says is, and you while you write -----------------------

// #region guide inspector/typing.ts
/** How long one call keeps you typing, in seconds. */
const TYPING_LEASE = 8

/**
 * Everyone typing where you read, whoever started first first: the whole list, and again each time
 * it changes. There's nothing to merge and no timer to run: a list replaces the last. While the
 * board can't be read it's empty, since nobody can be known to be typing.
 */
async function followTyping(each: (typing: TypingView[]) => void, signal: AbortSignal) {
  for await (const typing of team.listTyping({}, { signal })) each(typing)
}

/**
 * Says you're typing in a thread, by any message in it. Nothing stops it: it ends when the lease
 * runs out, or when you post there, so a composer says so again while its writer goes on.
 */
const sayTyping = (thread: string) => team.typing(thread, undefined, { lease: TYPING_LEASE })
// #endregion

// Some browsers keep background tabs visible. Reserve two connections for typing and the
// inbox only while this tab has focus. The feed stays open for mentions in every tab.
function whileActive(owner: AbortSignal, start: (signal: AbortSignal) => void, pause: () => void) {
  let active: AbortController | undefined
  const change = () => {
    if (document.visibilityState === 'hidden' || document.hasFocus?.() === false) {
      active?.abort()
      active = undefined
      pause()
    } else if (!active) {
      active = new AbortController()
      start(active.signal)
    }
  }
  owner.addEventListener('abort', () => active?.abort(), { once: true })
  for (const event of ['focus', 'blur', 'visibilitychange']) addEventListener(event, change, { signal: owner })
  change()
}

/** The list being followed: stopped when the page reads as someone else. */
let typingFollow: AbortController | null = null

/** Follows who's typing as whoever the page reads as. A board that keeps none has no list: the page shows nobody. */
function openTyping() {
  typingFollow?.abort()
  const run = (typingFollow = new AbortController())
  const clear = () => set((s) => s.typing.length ? { ...s, typing: [] } : s)
  clear()
  const listen = (signal: AbortSignal) => {
    followTyping((typing) => !signal.aborted && set((s) => ({ ...s, typing })), signal).catch(() => {})
  }
  whileActive(run.signal, listen, clear)
}

/** How often a thread hears you're typing while you go on, in ms: under the lease, so it never lapses between two. */
const TYPING_EVERY_MS = 4000
const told = new Map<string, number>()

/**
 * You're writing in a thread. A composer calls this at every change, and the board hears it once
 * every few seconds. A thread you can't post in, or a board that keeps no typing, is nothing to say.
 */
export function typing(thread: string) {
  if (Date.now() - (told.get(thread) ?? 0) < TYPING_EVERY_MS) return
  told.set(thread, Date.now())
  sayTyping(thread).catch(() => {})
}

// --- your inbox: what reached you, and what you follow ----------------------------------------

// #region guide inspector/inbox.ts
/**
 * A page of your inbox: the threads that reached you (a mention, a thread or a channel you follow)
 * and what you put there, the one something last arrived in first. Its `cursor` is where the inbox
 * is now, its `older` reads the page before, as `before`, and its `unread` counts the unread items
 * of the whole inbox, whatever the page holds.
 */
const readInbox = (query: { unread?: boolean; read?: boolean; snoozed?: boolean; before?: string; limit?: number } = {}) => team.inbox.items(query)

/** What changes in your inbox after `after`, a page's `cursor`, as it happens: an item as it is now with what happened to it, or one you removed. */
async function followInbox(after: string, each: (event: InboxEventView) => void, signal: AbortSignal) {
  for await (const event of team.inbox.events({ after }, { signal })) each(event)
}

/** Reads an item up to a message, all of it by its thread's root, or with `unread` makes it unread from that message on. `on` is the handle whose inbox it's in. */
const markItem = (id: string, unread: boolean, on = team) => on.inbox.mark(id, { unread })

/** Hides an item until a time, or until something arrives in it. `null` ends a snooze. */
const snoozeItem = (id: string, until: Date | null) => team.inbox.snooze(id, until)

/** Puts a thread in your inbox by its root, or a reply by itself. Adding follows nothing. */
const addItem = (id: string) => team.inbox.add(id)

/** Takes an item out of the inbox of `on`. Its thread stays followed, so what arrives next brings it back. */
const removeItem = (id: string, on = team) => on.inbox.remove(id)

/** A channel (`dev`, or `www/` for it and every channel under it), or a thread by any message in it. */
export type Followed = { channel: string } | { thread: string }

/** What's written there from now on reaches your inbox. Posting in a thread follows it without this, and so does a mention of you there. */
const followIt = (what: Followed) => team.inbox.follow(what)

/** Stops it. A mention there still arrives, and follows it again, as posting in it does. */
const unfollowIt = (what: Followed) => team.inbox.unfollow(what)

/** What you follow: every channel, then your threads, a page at a time. `before` is a page's `older`. */
const readFollows = (before?: string) => team.inbox.follows({ limit: PAGE, ...(before !== undefined ? { before } : {}) })
// #endregion

/** What each of the inbox's lists asks the board for. */
const LISTS: Record<store.InboxList, { unread?: boolean; read?: boolean; snoozed?: boolean }> = { all: {}, unread: { unread: true }, read: { read: true }, snoozed: { snoozed: true } }

/** The inbox being followed: stopped when the page reads as someone else, and what it asked is no longer wanted. */
let reading: AbortController | null = null

const noop = () => {}

/** The lists read of the inbox being followed, each once: `all` is the read that opens it. */
let lists = new Map<store.InboxList, Promise<void>>()

/** How many reads of the inbox the page has asked for: each takes the next number, so the store tells a count from a later read from an earlier one's. */
let asks = 0

/** How long the page leaves between two counts of the unread while the inbox keeps changing, in ms. */
const RECOUNT_MS = 2000
let recount: ReturnType<typeof setTimeout> | null = null
let recounted = 0

/**
 * The inbox changed, so the board counts its unread again: what the page holds says nothing of the
 * items it doesn't. At once when it hasn't lately, and once more after a run of changes.
 */
function countAgain(run: AbortController) {
  if (recount !== null) return
  recount = setTimeout(
    async () => {
      recount = null
      recounted = Date.now()
      if (run !== reading) return
      const asked = ++asks
      try {
        const page = await readInbox({ limit: 1 })
        if (run === reading) set((s) => store.takeInboxCount(s, page, asked, Date.now()))
      } catch {
        // The next change asks again.
      }
    },
    Math.max(0, recounted + RECOUNT_MS - Date.now()),
  )
}

/**
 * Reads the inbox of whoever the page reads as, and follows it from that read's cursor: again from
 * scratch when the page reads as someone else. A board that keeps no inboxes says so, and its words
 * show where the inbox would be.
 */
export async function openInbox() {
  reading?.abort()
  if (recount !== null) clearTimeout(recount)
  recount = null
  const run = (reading = new AbortController())
  const reader = state.me?.actor ?? null
  set((s) => ({ ...s, inbox: { ...store.emptyInbox, reader } }))
  const asked = ++asks
  const first = readInbox()
  lists = new Map([['all', first.then(noop, noop)]])
  let cursor: string
  try {
    const page = await first
    if (run !== reading) return
    set((s) => store.takeInboxPage(s, 'all', page, asked, Date.now()))
    cursor = page.cursor
  } catch (error) {
    if (run === reading) set((s) => ({ ...s, inbox: { ...s.inbox, refused: refusal(error) } }))
    return
  }
  const heard = (event: InboxEventView) => {
    set((s) => store.applyInboxEvent(s, event))
    countAgain(run)
  }
  // Catch up before an open thread places its first unread marker and marks replies read.
  const pause = (paused: boolean) => set((s) => ({ ...s, inbox: { ...s.inbox, paused } }))
  const listen = async (signal: AbortSignal) => {
    let after = state.inbox.cursor ?? cursor
    let failures = 0
    while (state.inbox.paused) {
      try {
        const page = await team.inbox.poll({ after, wait: 0 }, signal)
        if (signal.aborted) return
        for (const event of page.events) heard(event)
        if (page.cursor === after) pause(false)
        after = page.cursor
      } catch (error) {
        if (signal.aborted) return
        const { status, retryAfter = 0 } = error instanceof BoardError ? error : { status: 0 }
        if (status === 501 || (status >= 400 && status < 500 && status !== 429)) throw error
        await new Promise((done) => setTimeout(done, 1000 * Math.max(retryAfter, Math.min(30, 2 ** failures++))))
        if (signal.aborted) return
      }
    }
    await followInbox(after, (event) => !signal.aborted && heard(event), signal)
  }
  whileActive(run.signal, (signal) => {
    listen(signal).catch((error) => {
      if (!signal.aborted) toast(`Inbox updates stopped: ${said(error)}`)
    })
  }, () => pause(true))
  // What's unread past the first page, for the sidebar's dots; and what's followed, for each channel's and thread's toggle.
  void loadInboxList('unread')
  void loadFollows(run)
}

/** One of the inbox's lists, its first page, once for the inbox the page shows: nothing, where the board refused the inbox itself. */
export async function loadInboxList(list: store.InboxList): Promise<void> {
  const run = reading
  await lists.get('all')
  if (run === null || run !== reading || state.inbox.refused !== null) return
  let read = lists.get(list)
  if (!read) {
    const asked = ++asks
    read = readInbox(LISTS[list]).then(
      (page) => {
        if (run === reading) set((s) => store.takeInboxPage(s, list, page, asked, Date.now()))
      },
      (error) => {
        if (run !== reading) return
        // A failure can be retried.
        lists.delete(list)
        toast(said(error))
      },
    )
    lists.set(list, read)
  }
  return read
}

/** The page before a list's last one: whether there was one, and it was read. */
export async function olderInbox(list: store.InboxList): Promise<boolean> {
  const run = reading
  const before = state.inbox.older[list]
  if (!before) return false
  const asked = ++asks
  try {
    const page = await readInbox({ ...LISTS[list], before })
    if (run === reading) set((s) => store.takeInboxPage(s, list, page, asked, Date.now()))
    return run === reading
  } catch (error) {
    toast(said(error))
    return false
  }
}

/**
 * The next unread item after `from`, an item as it stood when it was shown, or the first with no
 * `from`: among the ones the page holds, and past them in the unread list's next pages, which a
 * page may come back short of. Null at the list's end.
 */
export async function nextUnread(from: Pick<InboxItemView, 'at' | 'thread' | 'message'> | null): Promise<InboxItemView | null> {
  for (;;) {
    const next = store.nextUnread(state, from, Date.now())
    if (next !== null || !(await olderInbox('unread'))) return next
  }
}

/** How many follows the page reads at most: enough to say of any channel or thread whether it's followed. */
const FOLLOWS = 2000

async function loadFollows(run: AbortController) {
  try {
    const all: FollowView[] = []
    let before: string | undefined
    do {
      const page = await readFollows(before)
      all.push(...page.follows)
      before = page.older ?? undefined
    } while (before !== undefined && all.length < FOLLOWS && run === reading)
    // What a post of theirs followed while this read was on its way stays.
    if (run === reading) set((s) => store.following({ ...s, inbox: { ...s.inbox, follows: s.inbox.follows ?? {} } }, all))
  } catch {
    // The inbox's own read said what the board refuses.
  }
}

/** A write to the inbox: the item it answers goes in the store, unless the page holds a newer version of it, and a refusal is said. `run` is the read of the inbox it was asked in, when that was before now. */
async function inboxWrite(write: () => Promise<InboxItemView>, run = reading): Promise<boolean> {
  try {
    const item = await write()
    if (run === reading) set((s) => store.takeInbox(s, [item]))
    return true
  } catch (error) {
    toast(refusal(error))
    return false
  }
}

export const markRead = (id: string) => inboxWrite(() => markItem(id, false))
/** The reads of an opened item that are still on their way, by item: whether one of them was made. */
const opening = new Map<string, Promise<boolean>>()
/**
 * Reads a thread's item because its thread was opened: your own. Looking at a thread as one of your
 * profiles isn't that agent reading it, so its item stays unread until you mark it. Served from an
 * app, the profile is the visitor, and opening reads theirs.
 */
export async function readOpened(id: string): Promise<boolean> {
  if (person !== null && state.me?.actor !== person.actor) return false
  const read = markRead(id)
  const all = Promise.all([opening.get(id), read]).then((made) => made.includes(true))
  opening.set(id, all)
  void all.then(() => {
    if (opening.get(id) === all) opening.delete(id)
  })
  return read
}
export const markUnread = (id: string) => inboxWrite(() => markItem(id, true))
/**
 * Back to unread an item that opening read, from the message `from` on. A read of it that's still
 * on its way is waited for: the board keeps what it's told last, and that has to be this. It's the
 * inbox of whoever asked: a profile picked while this waits doesn't change whose. A thread's item
 * whose `from` is in the inbox by itself too is marked from a message that names the thread's.
 */
export async function keepUnread(id: string, from: string): Promise<void> {
  const mine = team
  const run = reading
  const item = store.itemNamed(state, id)
  const at = item ? store.unreadAnchor(state, item, from) : from
  if ((await opening.get(id)) === true || (item !== undefined && !store.itemUnread(item))) await inboxWrite(() => markItem(at, true, mine), run)
}
export const snooze = (id: string, until: Date | null) => inboxWrite(() => snoozeItem(id, until))
export async function addToInbox(id: string) {
  if (await inboxWrite(() => addItem(id))) toast('Added to your inbox')
}

/** Takes an item out, by the message it is or by its thread. */
export async function removeFromInbox(item: InboxItemView) {
  // The inbox of whoever asked: a profile picked while this waits doesn't change whose.
  const mine = team
  const run = reading
  // A read of it that's still on its way goes first: after this there's no item for it to read.
  // What's taken out is then the item as that read left it, which is how the page holds it by now.
  const read = opening.get(store.itemId(item))
  const held = read !== undefined && (await read) && run === reading ? (state.inbox.items[store.itemKey(item)] ?? item) : item
  try {
    await removeItem(item.message ?? item.thread, mine)
    if (run === reading) set((s) => ({ ...s, inbox: store.removed(s.inbox, held) }))
  } catch (error) {
    toast(refusal(error))
  }
}

/** Follows a channel or a thread, or stops: a thread by its root. */
export async function setFollowing(what: Followed, on: boolean) {
  const run = reading
  try {
    if (on) {
      const follow = await followIt(what)
      if (run === reading) set((s) => store.following(s, [follow]))
    } else {
      await unfollowIt(what)
      if (run === reading) set((s) => store.unfollowed(s, store.followKey(what)))
    }
  } catch (error) {
    toast(refusal(error))
  }
}

// --- writing -----------------------------------------------------------------------

// #region guide inspector/write.ts
/**
 * Posts a thread, or a reply in one. `id` is yours for this post: the same `id` never posts twice,
 * so sending it again after a dropped connection is safe.
 */
const write = (to: { channel: string } | { re: string }, message: PostOptions & { id: string }) => ('re' in to ? team.reply(to.re, message) : team.post(to.channel, message))

/** A reaction, by its short name (`eyes`), `:eyes:`, or the character; `remove` takes yours back. */
const setReaction = (id: string, emoji: string, remove: boolean) => team.react(id, emoji, { remove })

/** Sets and unsets labels on a message. */
const setLabels = (id: string, set: Record<string, string>, unset: string[]) => team.label(id, { set, unset })
// #endregion

/**
 * An ID of the page's own, for a post or a change on its way. `crypto.randomUUID` is there on https
 * and on localhost; a page served anywhere else makes one from random bytes.
 */
function randomId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 15) | 64
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** A post's files, kept until it lands so a retry can send them again. */
const outgoing = new Map<string, File[]>()

/**
 * Shows a post at once; the board's answer replaces it. Files upload first. One to send later is
 * kept the same way until the board has its schedule: a refusal stays as the post with why, and
 * retry schedules it again, so nothing typed is lost.
 */
export async function send(
  post: { channel: string; re: string | null; text: string; noSync: boolean; labels: Record<string, string>; files?: File[]; task?: store.Pending['task']; later?: ScheduleTiming },
  key: string = randomId(),
) {
  const files = post.files ?? outgoing.get(key) ?? []
  outgoing.set(key, files)
  // A post ends your typing in its thread: what you write there next says so again at once.
  if (post.re !== null) told.delete(post.re)
  const pending: store.Pending = {
    channel: post.channel,
    re: post.re,
    text: post.text,
    noSync: post.noSync,
    labels: post.labels,
    ...(files.length ? { files: files.map((f) => ({ name: f.name, size: f.size })) } : {}),
    ...(post.later ? { later: post.later } : {}),
    ...(post.task ? { task: post.task } : {}),
    key,
    createdAt: new Date().toISOString(),
    error: null,
  }
  set((s) => ({ ...s, pending: [...s.pending.filter((p) => p.key !== key), pending] }))
  try {
    // Each file says how much of it has left, which the post on its way shows under it.
    const attachments = await Promise.all(
      files.map((file, nth) => team.upload({ data: file, name: file.name }, { onProgress: ({ loaded }) => set((s) => store.uploading(s, key, nth, loaded)) })),
    )
    const content = {
      text: post.text,
      ...(attachments.length ? { attachments } : {}),
      ...(post.noSync ? { noSync: true } : {}),
      ...(Object.keys(post.labels).length > 0 ? { labels: post.labels } : {}),
    }
    if (post.later) {
      // Posts later, as you: a new thread in a channel, or a reply in a thread. Its files go with every send.
      const scheduled = await team.schedule(post.re === null ? post.channel : { re: post.re }, { ...content, ...post.later })
      scheduledHere.add(scheduled.id)
      outgoing.delete(key)
      set((s) => ({ ...s, pending: s.pending.filter((p) => p.key !== key) }))
      toast(`Scheduled for ${new Date(scheduled.next ?? scheduled.first).toLocaleString()}`)
      void loadSchedules()
      return
    }
    // The same `id` never posts twice, so a retry is safe.
    const options = { ...content, id: key }
    // A thread that starts as a task is one write: its root, files and all, and what makes it a task.
    const observedAt = beginRead()
    const sent = post.task
      ? (await team.tasks.create(post.channel, { ...options, needs: post.task.needs, for: post.task.for })).task
      : await write(post.re === null ? { channel: post.channel } : { re: post.re }, options)
    outgoing.delete(key)
    written.add(sent.id)
    set((s) => store.sent(s, key, sent, observedAt))
  } catch (error) {
    set((s) => ({ ...s, pending: s.pending.map((p) => (p.key === key ? { ...p, error: refusal(error) } : p)) }))
  }
}

export const retry = ({ files: _shown, ...pending }: store.Pending) => send(pending, pending.key)

export const discard = (key: string) => {
  outgoing.delete(key)
  set((s) => ({ ...s, pending: s.pending.filter((p) => p.key !== key) }))
}

/**
 * Applies a change at once and sends it. The board's next view of the message
 * confirms it; if that never comes, the overlay drops after a while and the
 * board's view stands.
 */
async function change(id: string, op: store.Op, run: () => Promise<unknown>) {
  const opId = randomId()
  set((s) => store.addOp(s, id, opId, op))
  try {
    await run()
    setTimeout(() => set((s) => store.dropOp(s, id, opId)), 8000)
  } catch (error) {
    set((s) => store.dropOp(s, id, opId))
    toast(said(error))
  }
}

export const react = (id: string, emoji: string, remove: boolean) => change(id, { kind: 'react', emoji, remove }, () => setReaction(id, emoji, remove))

export const edit = (id: string, text: string) => change(id, { kind: 'edit', text }, () => team.edit(id, text))

export const remove = (id: string) => change(id, { kind: 'delete' }, () => team.delete(id))

export const label = (id: string, put: Record<string, string>, unset: string[]) =>
  change(id, { kind: 'label', set: put, unset }, () => setLabels(id, put, unset))

// --- attachments -----------------------------------------------------------------

const objectUrls = new Map<string, Promise<string>>()

/** An attachment as a `blob:` URL. The page fetches it through its handle: an `<img>` can't send the page's token. */
export function attachmentUrl(id: string): Promise<string> {
  let url = objectUrls.get(id)
  if (!url) {
    url = team.download(id).then(async (response) => URL.createObjectURL(await response.blob()))
    url.catch(() => objectUrls.delete(id))
    objectUrls.set(id, url)
  }
  return url
}

/** Saves an attachment under its own name. */
export async function saveAttachment(attachment: Attachment) {
  try {
    const link = document.createElement('a')
    link.href = await attachmentUrl(attachment.id)
    link.download = attachment.name
    link.click()
  } catch (error) {
    toast(`Couldn't download ${attachment.name}: ${said(error)}`)
  }
}

// --- tasks: threads with a state ---------------------------------------------------

// #region guide inspector/tasks.ts
/**
 * Tasks, oldest first: the order a queue works them in. Each comes as its thread's summary, and
 * its root's `task` says its state, whose it is, what it waits for, and who holds it. Open ones
 * unless `state` asks for more; `channel` is a channel, or with a trailing `/` it and what's under
 * it; `after` is the `cursor` of the page before.
 */
const listTasks = (query: { state?: 'open' | 'all' | TaskView['state']; channel?: string; label?: string[]; owner?: string; for?: string; after?: string }) =>
  team.tasks.list({ ...query, limit: PAGE })
// #endregion

// #region guide inspector/claims.ts
/**
 * The claims this tab holds, by task: each claim's `epoch` and `token`, which its writes carry.
 * The token is a secret, so it lives in memory and nowhere else: never in storage, where a script
 * on the page or another tab could read it. A reload gives the claims up, and their leases run out.
 */
const claims = new Map<string, { epoch: number; token: string }>()

/** Claims a task, and keeps the claim. A task that can't be claimed now throws a 409: `task_claimed`, `task_waiting`, `task_assigned`. */
async function claim(id: string): Promise<MessageView> {
  const claimed = await team.tasks.claim(id)
  claims.set(id, { epoch: claimed.epoch, token: claimed.token })
  return claimed.task
}

/** What this tab's claim on a task does: `renew`, `release`, `complete`, `fail`, and `block`. Once the claim is over, each throws a 409 `claim_lost` and changes nothing. */
function held(id: string) {
  const mine = claims.get(id)
  if (!mine) throw new BoardError('claim_lost', 'this tab holds no claim on it', 409)
  return team.tasks.held(id, mine)
}
// #endregion

// The store knows which claims are live, from what the board shows; once it drops one it had,
// its token goes too. One the store hasn't taken in yet is kept: a claim's token is here a
// moment before the store hears of it, and anything that changes the store in between runs this.
const recorded = new Set<string>()
listeners.add(() => {
  for (const id of claims.keys()) {
    if (state.claims[id]) recorded.add(id)
    else if (recorded.delete(id)) claims.delete(id)
  }
})

/**
 * The tasks a filter keeps, a page at a time, into the store. Answers where the list ends for
 * now, or what the board refused it for: `tooWide` when the filter's tree holds more channels than
 * one list reads, as Vercel's board says for a caller who doesn't read every channel.
 */
export async function loadTasks(filter: store.TaskFilter, after?: string): Promise<{ cursor: string; last: MessageView | undefined; more: boolean } | { refused: string; tooWide: boolean }> {
  try {
    const observedAt = beginRead()
    const page = await listTasks({
        state: filter.state,
        ...(filter.channel ? { channel: filter.channel } : {}),
        ...(filter.label.length > 0 ? { label: filter.label } : {}),
        ...(filter.owner ? { owner: filter.owner } : {}),
        ...(filter.for ? { for: filter.for } : {}),
        ...(after ? { after } : {}),
      })
    const roots = page.tasks.map((task) => task.message)
    set((s) => store.merge(s, roots, observedAt))
    return { cursor: page.cursor, last: roots.at(-1), more: roots.length === PAGE }
  } catch (error) {
    return { refused: refusal(error), tooWide: (error as { code?: unknown } | null)?.code === 'channel_tree_too_large' }
  }
}

/** A task write: the root it answers goes in the store, and a refusal is said in the page's words. */
async function work(id: string, write: () => Promise<MessageView>): Promise<boolean> {
  try {
    const observedAt = beginRead()
    const root = await write()
    set((s) => store.merge(s, [root], observedAt))
    return true
  } catch (error) {
    // The board never says who holds it now, only that this claim doesn't.
    if (error instanceof BoardError && error.code === 'claim_lost') set((s) => store.unclaimed(s, id))
    toast(refusal(error))
    return false
  }
}

/** Claims a task for the board's default lease, and tells the store which claim this tab now holds. */
export async function claimTask(id: string): Promise<boolean> {
  try {
    const observedAt = beginRead()
    const root = await claim(id)
    set((s) => store.claimed(s, root, { epoch: claims.get(id)!.epoch }, observedAt))
    // The feed was ahead and the task has moved on: the store never held this claim, so its token goes here.
    if (!state.claims[id]) claims.delete(id)
    return true
  } catch (error) {
    toast(refusal(error))
    return false
  }
}

export const renewTask = (id: string) => work(id, async () => (await held(id).renew()).task)
export const releaseTask = (id: string) => work(id, async () => held(id).release())
export const completeTask = (id: string, result?: string) => work(id, async () => held(id).complete(result))
export const failTask = (id: string, reason: string) => work(id, async () => held(id).fail(reason))
/** Holds a task for a person: through this tab's claim while it has one, which ends the claim, or else as its owner. */
export const blockTask = (id: string, reason: string, kind?: string) =>
  work(id, async () => {
    const root = state.messages[id]
    const mine = store.isTask(root) && store.holding(state, root, Date.now()) !== undefined
    return mine ? held(id).block(reason, kind ? { kind } : {}) : team.tasks.block(id, reason, kind ? { kind } : {})
  })
export const unblockTask = (id: string) => work(id, () => team.tasks.unblock(id))
export const reopenTask = (id: string) => work(id, () => team.tasks.reopen(id))
/** `actor` is one of the owner's (`<owner>+<profile>`), or null for anyone who may claim it. */
export const assignTask = (id: string, actor: string | null) => work(id, () => team.tasks.assign(id, actor))
export const cancelTask = (id: string, reason: string) => work(id, () => team.tasks.cancel(id, reason))

/** Makes the thread `re` roots a task, as it is. */
export const makeTask = (re: string, options: { needs: string[]; for: string | null }) => work(re, async () => (await team.tasks.create({ re }, options)).task)

// --- mirrors: a channel the board itself syncs with a Slack channel ------------------------

/** False once the board said it runs no syncs itself (a local one, a backend of your own): it isn't asked again. */
let managed = true
/** How long until a first read that failed is tried again, and the timer that waits for it. */
let syncsWait = 2_500
let syncsRetry: ReturnType<typeof setTimeout> | undefined
/** How many of the page's own writes to the syncs the board has answered. A read asked before one of them and answered after it may be from before it. */
let syncsWritten = 0

/** Whether the board may run syncs itself: true until it says it doesn't. */
export const runsSyncs = () => managed

/**
 * The syncs the board runs itself, in one read: a board keeps a hundred at most. A board that runs
 * none refuses (`no_managed_sync`), and the page then offers no mirror. Any other failure is a read
 * to try again: one that fails later leaves what the page already knows, and one that fails before
 * the page knows any is asked again by itself, a little later each time, up to a minute apart.
 */
export async function loadSyncs(): Promise<void> {
  if (!managed) return
  const written = syncsWritten
  try {
    const syncs = await team.syncs()
    // The page wrote meanwhile: what this read says may be from before, so it's left, and the syncs are read again.
    if (written !== syncsWritten) return loadSyncs()
    set((s) => ({ ...s, syncs }))
  } catch (error) {
    if (error instanceof BoardError && error.code === 'no_managed_sync') managed = false
    else if (state.syncs === null && syncsRetry === undefined) {
      syncsWait = Math.min(syncsWait * 2, 60_000)
      syncsRetry = setTimeout(() => {
        syncsRetry = undefined
        void loadSyncs()
      }, syncsWait)
    }
  }
}

/** The page's ask of where the board is, while it's out. */
let discovering: Promise<void> | null = null

/**
 * Asks the board where it is again, when the page's first ask of that failed: a command the page
 * hands out names the board by what its discovery says, and by nothing else. One ask at a time,
 * and one that fails leaves it unknown, to be asked again.
 */
export function loadDiscovery(): Promise<void> {
  if (state.discovery !== null) return Promise.resolve()
  discovering ??= team
    .discovery()
    .then(
      (discovery) => set((s) => (s.discovery === null ? { ...s, discovery } : s)),
      () => {},
    )
    .finally(() => {
      discovering = null
    })
  return discovering
}

/**
 * Asks the board to mirror `channel` in a Slack channel, through Vercel's Slack app. It waits there
 * until someone in the Slack channel accepts it. What the board refuses is thrown, for whoever asked to say.
 */
export async function mirror(channel: string, slack: string): Promise<void> {
  // A sync makes no channel: one nothing was posted in yet is made first, and one that's there is left as it is.
  if (!state.channels[channel]) {
    const made = (await team.createChannel(channel)).channel
    set((s) => (s.channels[made.path] ? s : { ...s, channels: { ...s.channels, [made.path]: made } }))
  }
  const sync = await team.createSync({ channel, source: 'slack', slack: { app: 'slack/vercel', channel: slack } })
  syncsWritten++
  set((s) => ({ ...s, syncs: [...(s.syncs ?? []).filter((known) => known.id !== sync.id), sync] }))
  // One that wasn't running gives way to the one asked for: the list says which are left.
  void loadSyncs()
}

/** Stops a mirror, or takes back one nobody accepted. What it brought in stays. */
export async function unmirror(id: string) {
  try {
    await team.removeSync(id)
    syncsWritten++
    set((s) => ({ ...s, syncs: (s.syncs ?? []).filter((sync) => sync.id !== id) }))
  } catch (error) {
    toast(said(error))
  }
}

// --- schemas: what a message's blocks hold -------------------------------------------------

/** The board's registry: the built-ins, then its own. It says what each block's fields mean. */
export async function loadSchemas() {
  try {
    const schemas = await team.schemas()
    set((s) => ({ ...s, schemas, schemasRefused: null }))
  } catch (error) {
    // Blocks still show, by their data alone; the registry's view says what the board answered.
    set((s) => ({ ...s, schemasRefused: said(error) }))
  }
}

/** Reads the registry again for a schema it doesn't hold: someone may have registered it since, and nothing in the feed says so. Once per schema. */
export const findSchema = (id: string) => once(`schema:${id}`, loadSchemas)

/** Registers a schema version, for good. Answers what the board refused it for, in its words, or null once it's kept. */
export async function registerSchema(input: SchemaInput): Promise<string | null> {
  try {
    const { schema } = await team.createSchema(input)
    set((s) => store.addSchema(s, schema))
    return null
  } catch (error) {
    return said(error)
  }
}

// --- access: who is let in, and what each may do ---------------------------------------------

/** The board's grants. Listing them needs `manage` at `*`: for anyone else the board says so, and the page shows that. */
export async function loadGrants() {
  set((s) => (s.grants.is === 'here' ? s : { ...s, grants: { is: 'loading' } }))
  try {
    const grants = await team.grants()
    set((s) => ({ ...s, grants: { is: 'here', items: grants } }))
  } catch (error) {
    set((s) => ({ ...s, grants: { is: 'failed', why: said(error) } }))
  }
}

/** Whether the board refused a grant change as one its caller couldn't take back: it takes their own `manage` where it reaches. */
const lockout = (error: unknown) => error instanceof BoardError && error.code === 'grant_lockout'

/**
 * A grant change, asked about first when the board refuses it as a lockout: it's sent again with
 * `lockMeOut` on a yes, and a no leaves the board's refusal as it was.
 */
async function askingFirst<T>(write: (options: GrantWriteOptions) => Promise<T>): Promise<T> {
  try {
    return await write({})
  } catch (error) {
    if (!lockout(error) || !confirm(`${said(error)}: only someone who still manages grants there could change it then. Go ahead?`)) throw error
    return write({ lockMeOut: true })
  }
}

/** A new grant. Answers what the board refused it for, in its words, or null once it's made. */
export async function createGrant(input: GrantInput): Promise<string | null> {
  try {
    await askingFirst((options) => team.createGrant(input, options))
    await loadGrants()
    return null
  } catch (error) {
    // Kept open on a lockout they said no to, with what would avoid it.
    return lockout(error) ? `${said(error)}. Make a grant that names you there first.` : said(error)
  }
}

/** Revokes a grant: its principals' next requests are refused. */
export async function revokeGrant(id: string) {
  try {
    await askingFirst((options) => team.revokeGrant(id, options))
  } catch (error) {
    // A lockout they said no to is no failure: nothing was asked of the board again.
    if (!lockout(error)) toast(`Couldn't revoke ${id}: ${said(error)}`)
  }
  await loadGrants()
}

/** Which grants decide a channel, and what they give: the board's own answer, for you or for the principal `whom` names. */
export const explain = (channel: string, whom: ExplainPrincipal = {}): Promise<Explanation> => team.explain(channel, whom)

// --- schedules: messages that post later --------------------------------------------------------

/** What's scheduled: pending ones, or with `all`, done and canceled ones too. */
export async function loadSchedules(all = state.everySchedule) {
  set((s) => ({ ...s, everySchedule: all, schedules: s.schedules.is === 'here' ? s.schedules : { is: 'loading' } }))
  try {
    const schedules = await team.schedules({ all })
    set((s) => store.schedulesAnswered(s, all, { is: 'here', items: schedules }))
  } catch (error) {
    set((s) => store.schedulesAnswered(s, all, { is: 'failed', why: said(error) }))
  }
}

/** Stops a schedule: yours, or any where you have `manage`. */
export async function cancelSchedule(id: string) {
  try {
    await team.cancelSchedule(id)
  } catch (error) {
    toast(`Couldn't cancel ${id}: ${said(error)}`)
  }
  await loadSchedules()
}

// --- watchers, sync, and channels ------------------------------------------------------------

/** The watchers boards elsewhere registered here, and what each tails: all of them with `manage` everywhere, or else your own. */
export async function loadWatchers() {
  set((s) => (s.watchers.is === 'here' ? s : { ...s, watchers: { is: 'loading' } }))
  try {
    const watchers = await team.watchers()
    set((s) => ({ ...s, watchers: { is: 'here', items: watchers } }))
  } catch (error) {
    set((s) => ({ ...s, watchers: { is: 'failed', why: said(error) } }))
  }
}

/** Where a thread is synced: each target, and the platform's link to its copy there. Nothing, on a board that syncs nothing. */
export async function loadSynced(id: string): Promise<SyncedView['targets']> {
  if ((state.discovery?.sync ?? []).length === 0) return []
  try {
    return (await team.sync(id)).targets
  } catch {
    return []
  }
}

/** Makes a channel before anything posts to it; `private` closes it to everyone but you, with two grants. Answers whether it's there to open. */
export async function createChannel(path: string, options: { private?: boolean } = {}): Promise<boolean> {
  try {
    const { channel, created } = await team.createChannel(path, options)
    set((s) => (s.channels[channel.path] ? s : { ...s, channels: { ...s.channels, [channel.path]: channel } }))
    if (!created) toast(`#${path} is there already`)
    return true
  } catch (error) {
    toast(`Couldn't make #${path}: ${said(error)}`)
    return false
  }
}
