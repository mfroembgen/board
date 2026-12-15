import { describe, expect, it } from 'vitest'
import type { BoardEventView, InboxEventView, InboxItemView, MessageView, ScheduleView, SchemaView, TaskView, TypingView } from '../src/api/routes.ts'
import { block } from '../src/contract/blocks.ts'
import * as store from '../inspector/store.ts'
import { continues } from '../inspector/store.ts'
import { boardWords, cadence, clock, grantedTo, laterFields, laterTiming, localInput, principalName, refusal, span, timingWords, until } from '../inspector/words.ts'

const ME = 'vercel:user:u_julian'

function message(id: number, overrides: Partial<MessageView> = {}): MessageView {
  return {
    id: String(id),
    version: id,
    revision: id,
    channel: 'ops',
    text: `message ${id}`,
    re: null,
    replyTo: null,
    thread: `t${id}`,
    labels: {},
    reactions: {},
    by: { actor: ME, principal: 'vercel:user:u_julian', profile: null },
    noSync: false,
    origin: null,
    from: null,
    blocks: [],
    createdAt: '2026-10-01T00:00:00.000Z',
    editedAt: null,
    deleted: false,
    undelivered: {},
    attachments: [],
    links: [],
    author: { kind: 'person', handle: 'julian', name: 'julian', avatar: null },
    ...overrides,
  }
}

/** A message.posted event as the stream sends it: its payload mirrors the message. */
const postedEvent = (m: MessageView): BoardEventView => ({
  cursor: String(m.version),
  type: 'message.posted',
  createdAt: '',
  payload: {
    channel: m.channel,
    text: m.text,
    re: m.re,
    replyTo: m.replyTo,
    thread: m.thread,
    labels: m.labels,
    noSync: m.noSync,
    by: m.by,
    origin: m.origin,
    from: m.from,
  },
  message: m,
})

const start: store.State = { ...store.initialState, me: { actor: ME } as store.State['me'] }

describe('schedules answered late', () => {
  it('keep the rows of the list the view asks for now: a read that answers after a switch shows nothing', () => {
    const pending = { ...store.initialState, everySchedule: false }
    const rows = { is: 'here' as const, items: [] }
    expect(store.schedulesAnswered(pending, false, rows).schedules).toBe(rows)
    // All was asked for, then the view switched back to pending before it answered.
    expect(store.schedulesAnswered(pending, true, rows)).toBe(pending)
    expect(store.schedulesAnswered({ ...pending, everySchedule: true }, true, rows).schedules).toBe(rows)
  })
})

describe('the inspector store', () => {
  it('keeps the newest view of a message, whatever order views arrive in', () => {
    let state = store.merge(start, [message(1, { text: 'new', version: 10 })])
    state = store.merge(state, [message(1, { text: 'old', version: 5 })])
    expect(state.messages['1']!.text).toBe('new')
    state = store.merge(state, [message(1, { text: 'newer', version: 11 })])
    expect(state.messages['1']!.text).toBe('newer')
  })

  it('folds live events in, and counts new threads', () => {
    const posted = postedEvent(message(3, { channel: 'new' }))
    let state = store.applyEvent(start, posted)
    expect(state.channels.new).toMatchObject({ threads: 1, messages: 1, lastIndex: 3 })
    expect(state.cursor).toBe('3')
    state = store.applyEvent(state, posted) // a repeat counts once
    expect(state.channels.new!.messages).toBe(1)
    state = store.applyEvent(state, {
      cursor: '4',
      type: 'actor.seen',
      createdAt: '',
      payload: { actor: ME, kind: 'person', handle: 'julian', name: 'Julian', avatar: 'https://example.com/a.png' },
    })
    expect(store.shown(state, '3')!.author).toMatchObject({ name: 'Julian', avatar: 'https://example.com/a.png' })
  })

  it("makes up no counts on a board that keeps none, as a team board in Vercel's API doesn't", () => {
    let state: store.State = { ...start, channels: { general: { path: 'general' } } }
    state = store.applyEvent(state, postedEvent(message(1, { channel: 'general' })))
    state = store.applyEvent(state, postedEvent(message(2, { channel: 'dev/web' })))
    expect(state.channels).toEqual({ general: { path: 'general' }, 'dev/web': { path: 'dev/web' } })
  })

  it('lists a channel created while it is open, and keeps the counts of one a post made first', () => {
    const created = (channel: string, cursor: string): BoardEventView => ({
      cursor,
      type: 'channel.created',
      createdAt: '',
      payload: { channel, by: { actor: ME, principal: ME, profile: null } },
    })
    let state = store.applyEvent(start, created('dev/alerts', '2'))
    expect(state.channels['dev/alerts']).toEqual({ path: 'dev/alerts', lastIndex: 0, messages: 0, threads: 0 })
    state = store.applyEvent(state, postedEvent(message(3, { channel: 'ops' })))
    state = store.applyEvent(state, created('ops', '4'))
    expect(state.channels.ops).toMatchObject({ messages: 1, threads: 1, lastIndex: 3 })
    const description = { text: 'Tooling help', by: { actor: ME, principal: ME, profile: null } }
    state = store.applyEvent(state, { cursor: '5', type: 'channel.described', createdAt: '', payload: { channel: 'ops', ...description } })
    state = store.applyEvent(state, postedEvent(message(6, { channel: 'ops' })))
    expect(state.channels.ops).toMatchObject({ description, messages: 2, threads: 2, lastIndex: 6 })
  })

  it('moves a channel renamed while it is open, with its counts and its messages, each at the version it had', () => {
    let state = store.applyEvent(start, postedEvent(message(1, { channel: 'ada/notes' })))
    state = store.applyEvent(state, postedEvent(message(2, { channel: 'ops' })))
    state = store.applyEvent(state, { cursor: '3', type: 'channel.renamed', createdAt: '', payload: { from: 'ada/notes', to: 'channels/notes', by: { actor: ME, principal: ME, profile: null } } })
    expect(state.channels).toEqual({
      ops: { path: 'ops', lastIndex: 2, messages: 1, threads: 1 },
      'channels/notes': { path: 'channels/notes', lastIndex: 1, messages: 1, threads: 1 },
    })
    expect([state.messages['1'], state.messages['2']]).toMatchObject([{ channel: 'channels/notes', version: 1 }, { channel: 'ops', version: 2 }])
    expect(state.cursor).toBe('3')
  })

  it('shows your changes at once, until the board confirms them', () => {
    let state = store.merge(start, [message(1)])
    state = store.addOp(state, '1', 'a', { kind: 'react', emoji: '+1', remove: false })
    state = store.addOp(state, '1', 'b', { kind: 'label', set: { status: 'open' }, unset: [] })
    expect(store.shown(state, '1')).toMatchObject({ reactions: { thumbs_up: [ME] }, labels: { status: 'open' } })

    // The board confirms the reaction; the label is still on its way.
    state = store.merge(state, [message(1, { reactions: { thumbs_up: [ME] }, version: 2 })])
    expect(state.ops['1']!.map((entry) => entry.id)).toEqual(['b'])
    expect(store.shown(state, '1')).toMatchObject({ reactions: { thumbs_up: [ME] }, labels: { status: 'open' } })

    state = store.dropOp(state, '1', 'b') // the write failed
    expect(store.shown(state, '1')!.labels).toEqual({})
  })

  it('removes a reaction you take back, and tombstones a delete', () => {
    let state = store.merge(start, [message(1, { reactions: { eyes: [ME, 'slack:user:U1'] } })])
    state = store.addOp(state, '1', 'a', { kind: 'react', emoji: 'eyes', remove: true })
    expect(store.shown(state, '1')!.reactions).toEqual({ eyes: ['slack:user:U1'] })
    state = store.addOp(state, '1', 'b', { kind: 'delete' })
    expect(store.shown(state, '1')).toMatchObject({ deleted: true, text: '', reactions: {} })
  })

  it("keeps how much of each file of a post on its way has left, and nothing for a post that's gone", () => {
    const post: store.Pending = { key: 'k', channel: 'ops', re: null, text: 'the run', noSync: false, labels: {}, files: [{ name: 'run.mov', size: 900 }, { name: 'run.log', size: 40 }], createdAt: '', error: null }
    const other: store.Pending = { ...post, key: 'k2', files: [{ name: 'other.mov', size: 900 }] }
    let state: store.State = { ...start, pending: [post, other] }
    state = store.uploading(state, 'k', 0, 300)
    state = store.uploading(state, 'k', 1, 40)
    state = store.uploading(state, 'k', 0, 600)
    expect(state.pending.map((p) => p.files)).toEqual([
      [{ name: 'run.mov', size: 900, sent: 600 }, { name: 'run.log', size: 40, sent: 40 }],
      [{ name: 'other.mov', size: 900 }],
    ])
    // Its upload can speak after the post landed or was discarded: there's nothing to say it of.
    expect(store.uploading(state, 'gone', 0, 300)).toBe(state)
    expect(store.uploading(state, 'k2', 3, 300)).toBe(state)
  })

  it('never shows a post twice when the stream beats the board\'s answer', () => {
    const post: store.Pending = { key: 'k', channel: 'ops', re: null, text: 'four', noSync: false, labels: {}, createdAt: '', error: null }
    const other: store.Pending = { ...post, key: 'k2', text: 'five' }
    let state: store.State = { ...start, pending: [post, other] }
    state = store.applyEvent(state, postedEvent(message(17, { text: 'four' })))
    expect(state.pending.map((p) => p.key)).toEqual(['k2'])
    expect(store.channelThreads(state, 'ops').threads.map((t) => t.root.text)).toEqual(['four'])
    // Someone else's identical message isn't yours.
    state = store.applyEvent(
      state,
      postedEvent(message(18, { text: 'five', by: { actor: 'slack:user:U1', principal: 'slack:user:U1', profile: null } })),
    )
    expect(state.pending.map((p) => p.key)).toEqual(['k2'])
  })

  it('filters like the board: source, text, and labels on the message or its root', () => {
    const state = store.merge(
      start,
      [
        message(1, { labels: { pr: 'x/y#1', state: 'open' }, from: 'github' }),
        message(2, { re: '1', text: 'Flaky test', from: 'slack' }),
        message(3, { labels: { state: 'draft' } }),
      ],
    )
    const ids = (filter: Partial<store.Filter>) =>
      Object.values(state.messages)
        .filter((m) => store.matches(state, m, { label: [], ...filter }))
        .map((m) => m.id)
    expect(ids({ label: ['pr'] })).toEqual(['1', '2'])
    expect(ids({ label: ['state=open|draft'] })).toEqual(['1', '2', '3'])
    expect(ids({ label: ['pr=x/y#1'], text: 'flaky' })).toEqual(['2'])
    expect(ids({ from: 'board' })).toEqual(['3'])
    expect(store.filtering({ label: [] })).toBe(false)
  })

  it("groups a thread's replies, and a channel's threads, by author and time", () => {
    const at = (minutes: number) => new Date(Date.UTC(2026, 9, 1, 12, minutes)).toISOString()
    const first = message(1, { createdAt: at(0), re: '9' })
    expect(continues(first, message(2, { createdAt: at(4), re: '9' }))).toBe(true)
    expect(continues(first, message(2, { createdAt: at(6), re: '9' }))).toBe(false) // too late
    expect(continues(first, message(2, { createdAt: at(1), re: '9', channel: 'other' }))).toBe(false) // elsewhere
    expect(continues(first, message(2, { createdAt: at(1), re: '8' }))).toBe(false) // another thread
    expect(continues(first, message(2, { createdAt: at(1), re: '9' }), true)).toBe(false) // the first has replies
    expect(continues(first, message(2, { createdAt: at(1), re: '9', by: { actor: 'slack:user:U1', principal: 'slack:user:U1', profile: null } }))).toBe(false)
    // Two threads one author started a minute apart show who once, as Slack does, unless the first has replies.
    expect(continues(message(1, { createdAt: at(0) }), message(2, { createdAt: at(1) }))).toBe(true)
    expect(continues(message(1, { createdAt: at(0) }), message(2, { createdAt: at(1) }), true)).toBe(false)
    // A reply moves an older thread below a newer one by the same author: it shows who started it again.
    expect(continues(message(2, { createdAt: at(1) }), message(1, { createdAt: at(0) }))).toBe(false)
  })

  it("lists a channel by the board's thread pages: a task that came in from the task list shows there once a page has it", () => {
    const on = (day: string) => `2026-${day}T00:00:00.000Z`
    const row = (m: MessageView) => ({ message: m, replies: 0, last: null })
    // The channel's first page, then an open task from the list that is older than anything on it.
    let state = store.listing(start, 'ops')
    state = store.mergeThreads(state, 'ops', { threads: [row(message(101, { createdAt: on('10-02') })), row(message(102, { createdAt: on('10-03') }))], cursor: '102', older: 'before-101' }, 'first')
    const task = message(5, { createdAt: on('09-01'), text: 'an old task' })
    state = store.merge(state, [task])
    const roots = (s: store.State) => store.channelRows(s, 'ops').threads.map((t) => t.root.id)
    // It is held, for the Tasks view and its thread, and the channel shows no thread above ones it hasn't read.
    expect(store.thread(state, '5')!.root.text).toBe('an old task')
    expect(roots(state)).toEqual(['101', '102'])
    // Once a page further back has it, it shows in its place.
    state = store.mergeThreads(state, 'ops', { threads: [row(task)], cursor: '102', older: null }, 'older')
    expect(roots(state)).toEqual(['5', '101', '102'])
  })

  it('offers the profiles the board has seen a principal write as, then the usual agents, each once', () => {
    const actor = (handle: string): store.State['actors'][string] => ({ kind: 'agent', handle, name: handle, avatar: null })
    const state: store.State = { ...start, actors: Object.fromEntries(['vercel:user:u_julian+fixer', 'vercel:user:u_julian+claude', 'vercel:user:u_ada+scout', 'vercel:user:u_julian'].map((id) => [id, actor(id)])) }
    expect(store.profilesOf(state, 'vercel:user:u_julian')).toEqual(['fixer', 'claude', 'codex'])
    expect(store.profilesOf(state, 'vercel:user:u_ada')).toEqual(['scout', 'claude', 'codex'])
  })

  it('groups a channel into threads, with pending posts', () => {
    let state = store.merge(start, [message(1), message(2, { re: '1' }), message(3), message(4, { channel: 'other' })])
    state = { ...state, pending: [{ key: 'k', channel: 'ops', re: '3', text: 'soon', noSync: false, labels: {}, createdAt: '', error: null }] }
    const { threads } = store.channelThreads(state, 'ops')
    expect(threads.map((t) => [t.root.id, t.replies.map((r) => r.id), t.pending.length])).toEqual([
      ['1', ['2'], 0],
      ['3', [], 1],
    ])
    expect(store.thread(state, '1')!.replies.map((r) => r.id)).toEqual(['2'])
    expect(store.recent(state, 2).map((m) => m.id)).toEqual(['3', '4'])
  })

  const NOW = Date.parse('2026-10-01T12:00:00.000Z')
  const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString()
  const PRINCIPAL = 'vercel:user:u_julian'

  // --- tasks ---


  /** A root that's a task, as the board shows one. */
  const task = (id: number, overrides: Partial<TaskView> = {}, root: Partial<MessageView> = {}) =>
    message(id, {
      channel: 'work',
      labels: { 'board.task': overrides.state ?? 'ready' },
      task: { state: 'ready', owner: PRINCIPAL, by: ME, for: null, assignedBy: null, needs: [], needsBy: null, epoch: 0, claim: null, blocked: null, result: null, reason: null, ...overrides },
      ...root,
    }) as store.TaskRoot
  const claimedBy = (actor: string, until: string, epoch = 1): Partial<TaskView> => ({ state: 'claimed', epoch, claim: { actor, until } })

  /** A viewer with what `can` lists in every channel. */
  const viewer = (can: string[], who: Partial<store.Viewer> = {}): store.Viewer => ({ actor: ME, principal: PRINCIPAL, profile: null, may: (permission) => can.includes(permission), manages: false, ...who })

  it('reads a claim past its lease as over: the task is ready, whatever the board last wrote', () => {
    const held = task(1, claimedBy('vercel:user:u_ada', at(5)))
    expect(store.stateNow(held.task, NOW)).toBe('claimed')
    expect(store.stateNow(held.task, NOW + 5 * 60_000)).toBe('ready')
    expect(store.stateNow(task(2, { state: 'blocked' }).task, NOW)).toBe('blocked')
  })

  it("keeps this tab's claim while the board shows it, and drops it once the task moves on", () => {
    const claim = { epoch: 1 }
    const mine = task(1, claimedBy(ME, at(15)), { version: 10 })
    let state = store.claimed(start, mine, claim)
    expect(store.holding(state, mine, NOW)).toEqual(claim)
    // A renewal is the same claim, later.
    const renewed = task(1, claimedBy(ME, at(30)), { version: 11 })
    state = store.merge(state, [renewed])
    expect(store.holding(state, renewed, NOW + 20 * 60_000)).toEqual(claim)
    // Past its lease it holds nothing, though the board hasn't said so yet.
    expect(store.holding(state, renewed, NOW + 31 * 60_000)).toBeUndefined()
    // An older view of the task, from before the claim, changes nothing.
    state = store.merge(state, [task(1, {}, { version: 5 })])
    expect(state.claims['1']).toEqual(claim)
    // Someone else claimed it since: the same state at another epoch isn't this tab's.
    const taken = task(1, claimedBy('vercel:user:u_ada', at(40), 2), { version: 12 })
    state = store.merge(state, [taken])
    expect(state.claims['1']).toBeUndefined()
    expect(store.holding(state, taken, NOW)).toBeUndefined()

    // Released, completed, held, or canceled: each ends it.
    for (const next of ['ready', 'completed', 'blocked', 'canceled'] as const) {
      const after = store.merge(store.claimed(start, mine, claim), [task(1, { state: next, epoch: 1 }, { version: 11 })])
      expect(after.claims['1'], next).toBeUndefined()
    }
    // A claim whose answer arrives after the board moved on is dropped as it lands.
    const late = store.claimed(store.merge(start, [taken]), mine, claim)
    expect(late.claims['1']).toBeUndefined()
    expect(store.unclaimed(store.claimed(start, mine, claim), '1').claims).toEqual({})
  })

  it('offers what the viewer can do to a task now, and nothing else', () => {
    const can = (root: store.TaskRoot, who: store.Viewer, state: store.State = start) =>
      Object.entries(store.moves(state, root, who, NOW))
        .filter(([, yes]) => yes)
        .map(([move]) => move)
    const owner = viewer(['post', 'label'])
    const teammate = viewer(['post', 'label'], { actor: 'vercel:user:u_ada', principal: 'vercel:user:u_ada' })
    const manager = viewer(['post', 'label', 'manage'], { actor: 'vercel:user:u_ada', principal: 'vercel:user:u_ada' })
    const reader = viewer([], { actor: 'vercel:user:u_ada', principal: 'vercel:user:u_ada' })

    // Ready: anyone with label claims it; its owner, or manage there, changes it.
    expect(can(task(1), owner)).toEqual(['claim', 'hold', 'assign', 'cancel'])
    expect(can(task(1), teammate)).toEqual(['claim'])
    expect(can(task(1), manager)).toEqual(['claim', 'hold', 'assign', 'cancel'])
    expect(can(task(1), reader)).toEqual([])
    // An owner narrowed to reading doesn't change its principal's tasks.
    expect(can(task(1), viewer([]))).toEqual([])

    // Of its owner's actors, the one that made it a task changes it, and the owner itself, as no profile, changes any.
    const made = task(1, { by: `${PRINCIPAL}+fixer` })
    expect(can(made, viewer(['post', 'label'], { actor: `${PRINCIPAL}+fixer`, profile: 'fixer' }))).toEqual(['claim', 'hold', 'assign', 'cancel'])
    expect(can(made, viewer(['post', 'label'], { actor: `${PRINCIPAL}+other`, profile: 'other' }))).toEqual(['claim'])
    expect(can(made, owner)).toEqual(['claim', 'hold', 'assign', 'cancel'])
    // Another principal whose own ID reads the same as `by` isn't its owner.
    expect(can(made, viewer(['post', 'label'], { actor: `${PRINCIPAL}+fixer`, principal: `${PRINCIPAL}+fixer` }))).toEqual(['claim'])

    // Assigned: only that actor of its owner's claims it.
    const assigned = task(1, { for: `${PRINCIPAL}+codex` })
    expect(can(assigned, owner)).not.toContain('claim')
    expect(can(assigned, viewer(['label'], { actor: `${PRINCIPAL}+codex` }))).toContain('claim')
    // Another principal's actor can be the same string, and isn't who it's for.
    expect(can(assigned, viewer(['label'], { actor: `${PRINCIPAL}+codex`, principal: 'vercel:user:u_ada' }))).not.toContain('claim')

    // Claimed by someone else: no one claims or holds it; its owner still assigns and cancels.
    const theirs = task(1, claimedBy('vercel:user:u_ada', at(10)))
    expect(can(theirs, owner)).toEqual(['assign', 'cancel'])
    expect(can(theirs, teammate)).toEqual(['elsewhere'])
    // Once that lease runs out, it's claimable again, and its owner can hold it.
    expect(can(task(1, claimedBy('vercel:user:u_ada', at(-1))), owner)).toEqual(['claim', 'hold', 'assign', 'cancel'])

    // Claimed from this tab: the claim's own moves. Claimed as the viewer from elsewhere: none of them.
    const mine = task(1, claimedBy(ME, at(10)))
    expect(can(mine, owner, store.claimed(start, mine, { epoch: 1 }))).toEqual(['held', 'assign', 'cancel'])
    expect(can(mine, owner)).toEqual(['elsewhere', 'assign', 'cancel'])

    expect(can(task(1, { state: 'waiting', needs: ['9'] }), owner)).toEqual(['hold', 'assign', 'cancel'])
    expect(can(task(1, { state: 'blocked', blocked: { kind: null, reason: 'why?' } }), owner)).toEqual(['unblock', 'assign', 'cancel'])
    expect(can(task(1, { state: 'failed', reason: 'exited 1' }), owner)).toEqual(['reopen', 'cancel'])
    expect(can(task(1, { state: 'completed' }), owner)).toEqual([])
    expect(can(task(1, { state: 'canceled', reason: 'no' }), owner)).toEqual([])
  })

  it('takes in a task event it has never heard of, by the root it carries', () => {
    let state = store.merge(start, [task(1, { state: 'waiting', needs: ['5'] }, { version: 3 })])
    // What a task waits for can change: the event says so with the root as it is after.
    const changed = { cursor: '9', type: 'task.needs_changed', createdAt: '', payload: { id: '1', needs: ['6', '7'] }, message: task(1, { state: 'waiting', needs: ['6', '7'] }, { version: 9 }) }
    state = store.applyEvent(state, changed as unknown as BoardEventView)
    expect((store.shown(state, '1') as store.TaskRoot).task.needs).toEqual(['6', '7'])
    expect(store.tasks(state, { state: 'waiting', label: [] }, NOW).map((t) => t.task.needs)).toEqual([['6', '7']])
    expect(state.cursor).toBe('9')
  })

  it('lists tasks like the board: oldest first, by state, place, labels, owner, and who they are for', () => {
    const state = store.merge(start, [
      task(1, {}, { createdAt: at(1), labels: { step: 'fix' } }),
      task(2, { state: 'waiting', needs: ['1'] }, { createdAt: at(2), channel: 'work/security' }),
      task(3, claimedBy(ME, at(-1)), { createdAt: at(3) }), // its lease ran out
      task(4, { state: 'completed', result: 'done' }, { createdAt: at(4) }),
      task(5, { owner: 'vercel:user:u_ada', for: 'vercel:user:u_ada+fixer' }, { createdAt: at(0), channel: 'workshop' }),
      task(6, {}, { createdAt: at(5), deleted: true }),
      message(7, { channel: 'work' }), // a thread that isn't a task
    ])
    const ids = (filter: Partial<store.TaskFilter>, through?: MessageView) => store.tasks(state, { state: 'open', label: [], ...filter }, NOW, through).map((t) => t.id)
    expect(ids({})).toEqual(['5', '1', '2', '3'])
    expect(ids({ state: 'all' })).toEqual(['5', '1', '2', '3', '4'])
    // A lapsed claim lists as ready, and not as claimed.
    expect(ids({ state: 'ready' })).toEqual(['5', '1', '3'])
    expect(ids({ state: 'claimed' })).toEqual([])
    expect(ids({ state: 'completed' })).toEqual(['4'])
    // A channel is itself; with a trailing slash, itself and what's under it, and nothing that only starts like it.
    expect(ids({ channel: 'work' })).toEqual(['1', '3'])
    expect(ids({ channel: 'work/' })).toEqual(['1', '2', '3'])
    expect(ids({ label: ['step=fix'] })).toEqual(['1'])
    expect(ids({ owner: 'vercel:user:u_ada' })).toEqual(['5'])
    expect(ids({ for: 'vercel:user:u_ada+fixer' })).toEqual(['5'])
    // While the board has more, the list ends at the last task it listed.
    expect(ids({}, state.messages['1'])).toEqual(['5', '1'])
    // They're counted only once every open one is here.
    expect(store.openTasks(state)).toBeNull()
    expect(store.openTasks({ ...state, tasksCounted: true })).toBe(4)
  })

  it('says what is left of a lease, and what a refusal means', () => {
    expect(clock(15 * 60_000)).toBe('15:00')
    expect(clock(59_400)).toBe('1:00') // rounds up, so it reads 0:00 only once it's over
    expect(clock(3_725_000)).toBe('1h 02m')
    expect(clock(-5)).toBe('0:00')
    const board = (code: string) => Object.assign(new Error('the board said so'), { code })
    // A refusal the page knows is said in its words; any other in the board's.
    expect(refusal(board('claim_lost'))).not.toContain('the board said so')
    expect(refusal(board('claim_lost'))).toMatch(/claim/)
    expect(refusal(board('invalid_needs'))).toBe('the board said so')
  })

  // --- blocks and schemas ---

  it("names an actor as the board last showed them, or by what their ID says", () => {
    const state: store.State = { ...start, actors: { [`${PRINCIPAL}+claude`]: { kind: 'agent', handle: 'julian/claude', name: 'claude', avatar: null, via: { name: 'Julian', environment: null } } } }
    expect(store.nameOf(state, `${PRINCIPAL}+claude`)).toBe('claude via Julian')
    expect(store.nameOf(state, 'local:user:ada+fixer')).toBe('fixer via ada')
    expect(store.nameOf(state, 'local:user:ada')).toBe('ada')
  })

  const schema = (name: string, version: number, overrides: Partial<SchemaView> = {}): SchemaView => ({
    id: `${name}@${version}`,
    name,
    version,
    description: null,
    schema: { type: 'object', properties: {} },
    builtIn: false,
    by: ME,
    at: '2026-10-01T00:00:00.000Z',
    ...overrides,
  })

  it("splits a message into prose and the blocks the board lists, where their fences are", () => {
    const run = { schema: 'test-run', version: 1, data: { suite: 'unit', passed: 3 } }
    const commit = { schema: 'git-commit', version: 1, data: { sha: 'a1b2', title: 'fix' } }
    const text = `Tests pass.\n\n${block('test-run@1', run.data)}\n\nBuilt from:\n${block('git-commit@1', commit.data)}`
    expect(store.bodyParts(text, [run, commit])).toEqual([{ text: 'Tests pass.\n\n' }, { block: run }, { text: '\n\nBuilt from:\n' }, { block: commit }])
    // Prose after the last block is kept.
    expect(store.bodyParts(`${block('test-run@1', run.data)}\nDone.`, [run])).toEqual([{ block: run }, { text: '\nDone.' }])
    // A message that is only its data has no prose around it.
    expect(store.bodyParts(block('test-run@1', run.data), [run])).toEqual([{ block: run }])
    // A fence the board lists no block for stays text: a platform's text is never checked.
    expect(store.bodyParts(text, [])).toEqual([{ text }])
    expect(store.bodyParts('plain', [])).toEqual([{ text: 'plain' }])
    expect(store.bodyParts('', [])).toEqual([])
    // Blocks the text can't place still show, after it.
    expect(store.bodyParts('no fence here', [run])).toEqual([{ text: 'no fence here' }, { block: run }])
  })

  it("orders a block's fields as its schema lists them, with what it says of each", () => {
    const run = { schema: 'test-run', version: 1, data: { extra: true, passed: 3, suite: 'unit' } }
    const known = schema('test-run', 1, { schema: { type: 'object', properties: { suite: { type: 'string', description: 'The suite that ran' }, passed: { type: 'integer' }, failed: { type: 'integer' } } } })
    expect(store.blockFields(run, known)).toEqual([
      { name: 'suite', value: 'unit', description: 'The suite that ran' },
      { name: 'passed', value: 3 },
      { name: 'extra', value: true },
    ])
    // A schema the registry doesn't hold: the data as it is.
    expect(store.blockFields(run, undefined).map((field) => field.name)).toEqual(['extra', 'passed', 'suite'])
  })

  it('reads the registry by name, and takes in a new version once', () => {
    const registry = [schema('test-run', 2), schema('git-commit', 1, { builtIn: true }), schema('test-run', 1), schema('deploy', 1)]
    expect(store.schemasByName(registry).map((group) => [group.name, group.builtIn, group.versions.map((v) => v.version)])).toEqual([
      ['git-commit', true, [1]],
      ['deploy', false, [1]],
      ['test-run', false, [1, 2]],
    ])
    let state: store.State = { ...start, schemas: registry }
    expect(store.schemaOf(state, 'test-run', 2)).toBe(registry[0])
    expect(store.schemaOf(state, 'test-run', 3)).toBeUndefined()
    expect(store.schemaOf(start, 'test-run', 1)).toBeUndefined() // not read yet
    state = store.addSchema(state, schema('test-run', 3))
    expect(store.schemaOf(state, 'test-run', 3)).toBeDefined()
    expect(store.addSchema(state, schema('test-run', 3))).toBe(state)
  })

  // --- lists the board may not give, and access ---

  it("reads a grant's lines as the CLI writes them, and leaves what they mean to the board", () => {
    expect(store.canFromLines('work/=read,post\n secrets/ = none \n*=all')).toEqual({ can: { 'work/': ['read', 'post'], 'secrets/': 'none', '*': 'all' } })
    expect(store.canFromLines('ops=read; dev=post')).toEqual({ can: { ops: ['read'], dev: ['post'] } })
    // A permission it has never heard of goes as written: the board says whether there's one.
    expect(store.canFromLines('ops=shout')).toEqual({ can: { ops: ['shout'] } })
    expect(store.canFromLines('work/')).toHaveProperty('problem')
    expect(store.canFromLines('=read')).toHaveProperty('problem')
    expect(store.canFromLines('work/=')).toHaveProperty('problem')
    expect(store.canFromLines('  \n')).toHaveProperty('problem')
  })

  it('names who a grant is for', () => {
    expect(principalName({ kind: 'user', userId: 'u_1', email: 'ada@acme.com' })).toBe('ada@acme.com')
    expect(principalName({ kind: 'user', userId: 'u_1', email: null })).toBe('u_1')
    expect(principalName({ kind: 'project', projectId: 'prj_1', name: 'web', environments: ['production', 'preview'], teamId: null })).toBe('web (production, preview)')
    expect(principalName({ kind: 'github', repositoryId: null, repository: 'acme/web', workflow: 'ci.yml', branch: 'main' })).toBe('acme/web · ci.yml · main')
    expect(principalName({ kind: 'app', clientId: 'cl_1', name: null })).toBe('cl_1')
    expect(principalName({ kind: 'everyone' })).toBe('everyone')
  })

  it('starts a grant row with a capital only where it starts with a word', () => {
    expect(grantedTo([{ kind: 'all-users' }, { kind: 'all-apps' }])).toBe('Every user, every app')
    expect(grantedTo([{ kind: 'all-projects', environments: ['production'] }])).toBe('Every project (production)')
    expect(grantedTo([{ kind: 'everyone' }])).toBe('Everyone')
    expect(grantedTo([{ kind: 'user', userId: 'u_1', email: 'ada@acme.com' }, { kind: 'everyone' }])).toBe('ada@acme.com, everyone')
    expect(grantedTo([{ kind: 'app', clientId: 'cl_1', name: null }])).toBe('cl_1')
    expect(grantedTo([])).toBe('')
  })

  // --- schedules ---

  it("finds a thread's pending scheduled replies, soonest first, and says when and how often each sends", () => {
    const schedule = (id: string, overrides: Partial<ScheduleView>) => ({ id, re: '17', state: 'pending', next: at(60), every: null, times: null, sent: 0, until: null, ...overrides }) as ScheduleView
    const listed = [schedule('s1', { next: at(120) }), schedule('s2', { next: at(5) }), schedule('s3', { re: '9' }), schedule('s4', { state: 'canceled', next: null }), schedule('s5', { re: null })]
    const state: store.State = { ...start, schedules: { is: 'here', items: listed } }
    expect(store.threadSchedules(state, '17').map((s) => s.id)).toEqual(['s2', 's1'])
    expect(store.threadSchedules(start, '17')).toEqual([]) // not listed yet

    expect(until(at(125), NOW)).toBe('in 2h')
    expect(until(at(59), NOW)).toBe('in 59m')
    expect(until(at(3 * 24 * 60), NOW)).toBe('in 3d')
    expect(until(at(-1), NOW)).toBe('now')
    expect(span(86_400_000)).toBe('1d')
    expect(span(90 * 60_000)).toBe('90m')
    expect(span(36 * 3_600_000)).toBe('36h')
    expect(cadence({ every: null, times: null, sent: 0, until: null })).toBe('once')
    expect(cadence({ every: 7 * 86_400_000, times: 4, sent: 1, until: null })).toBe('every 7d · 1 of 4 sent')
    expect(cadence({ every: 3_600_000, times: null, sent: 12, until: null })).toBe('every 1h · 12 sent')
  })

  it('says which board it is: its name and host where it has a name, else its host and where on it', () => {
    // A team's board in Vercel's API has a name, and every one is on the same host.
    expect(boardWords({ url: 'https://api.vercel.com/v1/messageboard/boards/brd_1?teamId=team_1', name: 'General' })).toEqual({ name: 'General', at: 'api.vercel.com' })
    // A board mounted on a deployment is known by its host, and where it's mounted there.
    expect(boardWords({ url: 'https://board.acme.com/api/board' })).toEqual({ name: 'board.acme.com', at: '/api/board' })
    expect(boardWords({ url: 'http://localhost:4000/' })).toEqual({ name: 'localhost:4000', at: null })
    // Before it has answered.
    expect(boardWords(null)).toEqual({ name: 'Board', at: null })
  })

  it("keeps a post to send later through a message that lands saying the same", () => {
    const post: store.Pending = { key: 'k', channel: 'ops', re: null, text: 'standup', noSync: false, labels: {}, createdAt: '', error: null }
    const later: store.Pending = { ...post, key: 'k2', later: { in: '2h' } }
    // Yours, in the same place, saying the same: it stands for the post on its way, never for the one to send later.
    const state = store.applyEvent({ ...start, pending: [later, post] }, postedEvent(message(17, { text: 'standup' })))
    expect(state.pending.map((pending) => pending.key)).toEqual(['k2'])
  })

  it("starts the send-later form from the timing it has, the time as a datetime-local input takes it", () => {
    // Local, to the minute: built in local time here, so it reads the same in any zone.
    const nine = new Date(2026, 10, 12, 9, 5)
    expect(localInput(nine)).toBe('2026-11-12T09:05')
    expect(localInput(nine.toISOString())).toBe('2026-11-12T09:05')
    expect(localInput('not a time')).toBe('')
    // What the form sends back for it is the same instant.
    expect(new Date(localInput(nine.toISOString())).toISOString()).toBe(nine.toISOString())

    expect(laterFields({ at: nine.toISOString(), every: '1d', times: 3 })).toEqual({ after: '', at: '2026-11-12T09:05', every: '1d', times: '3' })
    expect(laterFields({ in: '2h' })).toEqual({ after: '2h', at: '', every: '', times: '' })
    expect(laterFields(null)).toEqual({ after: '', at: '', every: '', times: '' })
    expect(timingWords({ in: '2h', every: '1d' })).toBe('in 2h, every 1d')
    expect(timingWords({ every: '7d' })).toBe('every 7d')
  })

  it('sends a count as typed, so the board refuses one it would not take instead of the form dropping it', () => {
    const daily = { after: '', at: '', every: '1d' }
    expect(laterTiming({ ...daily, times: '2' })).toEqual({ every: '1d', times: 2 })
    expect(laterTiming({ ...daily, times: '0' })).toEqual({ every: '1d', times: 0 })
    // Reopened, the form shows the count it has, 0 included, so setting it again sends it again.
    expect(laterTiming(laterFields({ every: '1d', times: 0 }))).toEqual({ every: '1d', times: 0 })
    expect(laterTiming({ ...daily, times: '-2' })).toEqual({ every: '1d', times: -2 })
    expect(laterTiming({ ...daily, times: '2.5' })).toEqual({ every: '1d', times: 2.5 })
    expect(laterTiming({ ...daily, times: '' })).toEqual({ every: '1d' })
    // A count means nothing without a repeat.
    expect(laterTiming({ after: '2h', at: '', every: '', times: '3' })).toEqual({ in: '2h' })
  })

  it("reads every shape a schema's property takes, a bare true or false included", () => {
    const definition = {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'What it is called' },
        anything: true,
        nothing: false,
        when: { type: 'string', format: 'date-time' },
        size: { type: ['integer', 'null'] },
        kind: { enum: ['a', 'b'] },
        fixed: { const: 1 },
        untyped: {},
      },
    }
    expect(store.schemaFields(definition)).toEqual([
      { name: 'name', type: 'string', required: true, description: 'What it is called' },
      { name: 'anything', type: 'any', required: false, description: '' },
      { name: 'nothing', type: 'never', required: false, description: '' },
      { name: 'when', type: 'string (date-time)', required: false, description: '' },
      { name: 'size', type: 'integer | null', required: false, description: '' },
      { name: 'kind', type: 'enum', required: false, description: '' },
      { name: 'fixed', type: 'const', required: false, description: '' },
      { name: 'untyped', type: 'any', required: false, description: '' },
    ])
    // A schema with no properties, or with something else in their place, has no rows.
    expect(store.schemaFields({ type: 'object' })).toEqual([])
    expect(store.schemaFields({ properties: true })).toEqual([])
    // A block of such a schema shows its data all the same.
    const registered = { id: 'thing@1', name: 'thing', version: 1, description: null, schema: definition, builtIn: false, by: null, at: null }
    expect(store.blockFields({ schema: 'thing', version: 1, data: { anything: 1, name: 'x' } }, registered)).toEqual([
      { name: 'name', value: 'x', description: 'What it is called' },
      { name: 'anything', value: 1 },
    ])
  })

  it('offers the places one level down to list tasks from, for a board that lists them a tree at a time', () => {
    const channels = ['ops', 'work', 'work/api', 'work/web', 'v0/a/b', 'v0/c', 'solo']
    // A channel with channels under it goes with them, in its tree, which counts it.
    expect(store.placesUnder(channels)).toEqual([
      { place: 'ops', channels: 1 },
      { place: 'solo', channels: 1 },
      { place: 'v0/', channels: 2 },
      { place: 'work/', channels: 3 },
    ])
    // A tree that's still too big has places of its own: its own channel, its trees, and its channels.
    expect(store.placesUnder(channels, 'work/')).toEqual([
      { place: 'work', channels: 1 },
      { place: 'work/api', channels: 1 },
      { place: 'work/web', channels: 1 },
    ])
    expect(store.placesUnder(channels, 'v0/')).toEqual([
      { place: 'v0/a/', channels: 1 },
      { place: 'v0/c', channels: 1 },
    ])
    // A tree written without its slash is the same tree.
    expect(store.placesUnder(channels, 'v0')).toEqual(store.placesUnder(channels, 'v0/'))
  })
})

describe("the inspector's inbox", () => {
  const CLAUDE = `${ME}+claude`
  /** An item for a thread, as the board answers one: its thread's first and newest messages, and what's unread. */
  const item = (thread: number, overrides: Partial<InboxItemView> = {}): InboxItemView => ({
    thread: String(thread),
    message: null,
    reader: ME,
    first: message(thread),
    last: message(thread),
    unread: 1,
    unreadFrom: String(thread),
    unreadTask: null,
    reasons: ['mention'],
    snoozed: null,
    at: `2026-10-01T00:00:${String(thread).padStart(2, '0')}.000Z`,
    version: 1,
    ...overrides,
  })
  /** The feed's events, as a board whose versions are its inbox's cursors tells them: an item as it is at `version`, and one removed then. */
  const changed = (version: number, view: InboxItemView): InboxEventView => ({ type: 'inbox.item', cursor: String(version), change: 'arrived', item: { ...view, version } })
  const gone = (version: number, view: InboxItemView): InboxEventView => ({ type: 'inbox.removed', cursor: String(version), version, thread: view.thread, message: view.message, reader: view.reader })
  /** A page of the inbox as the board answers one. */
  const pageOf = (items: InboxItemView[], rest: { cursor?: string; older?: string | null; unread?: number } = {}) => ({ items, cursor: rest.cursor ?? '1', older: rest.older ?? null, unread: rest.unread ?? items.filter((one) => one.unread > 0).length })
  const mine: store.State = { ...start, inbox: { ...store.emptyInbox, reader: ME } }
  const NOW = Date.parse('2026-10-02T00:00:00.000Z')
  const threads = (state: store.State, list: store.InboxList = 'all', now = NOW) => store.inboxRows(state, list, now).map((row) => row.message ?? row.thread)

  it('folds its feed in order: an item as it is now, one that is gone, and where the feed is', () => {
    let state = store.applyInboxEvent(mine, changed(1, item(1)))
    state = store.applyInboxEvent(state, changed(2, item(2)))
    state = store.applyInboxEvent(state, changed(3, item(1, { unread: 0 })))
    expect(store.inboxRows(state, 'all', NOW).map((row) => [row.thread, row.unread])).toEqual([
      ['2', 1],
      ['1', 0],
    ])
    state = store.applyInboxEvent(state, gone(4, item(2)))
    expect(threads(state)).toEqual(['1'])
    expect(state.inbox.cursor).toBe('4')
    // The messages an item shows are the page's messages, like any the board showed it.
    expect(state.messages['1']?.text).toBe('message 1')
  })

  it("keeps the newest it knows of an item, by its version: an answer that's older news changes nothing, and neither does one from before the item was removed", () => {
    // Marked read at version 2, and a message arrived, at version 3, before the write's answer did.
    let state = store.applyInboxEvent(mine, changed(3, item(1, { unread: 2 })))
    state = store.takeInbox(state, [item(1, { unread: 0, version: 2 })])
    expect(store.threadItem(state, '1')?.unread).toBe(2)
    // An answer to a write made since is news.
    state = store.takeInbox(state, [item(1, { unread: 0, version: 4 })])
    expect(store.threadItem(state, '1')?.unread).toBe(0)
    // An item the feed took out isn't put back by a page read before it was, and is by what arrives after.
    state = store.applyInboxEvent(state, gone(5, item(1)))
    state = store.takeInboxPage(state, 'all', pageOf([item(1, { version: 4 })]), 1, NOW)
    expect(threads(state)).toEqual([])
    state = store.applyInboxEvent(state, changed(6, item(1)))
    expect(threads(state)).toEqual(['1'])
    // An event the feed tells again, older than what the page holds, moves only where the feed is.
    state = store.applyInboxEvent(state, gone(5, item(1)))
    expect([threads(state), state.inbox.cursor]).toEqual([['1'], '5'])
    // Its reader's own removal goes at once, unless the page has heard newer of the item since it asked.
    state = store.takeInbox(state, [item(3, { version: 7 })])
    const held = store.threadItem(state, '3')!
    expect(threads({ ...state, inbox: store.removed(state.inbox, held) })).toEqual(['1'])
    state = store.applyInboxEvent(state, changed(8, item(3, { unread: 4 })))
    expect(threads({ ...state, inbox: store.removed(state.inbox, held) })).toEqual(['3', '1'])
    // And once it's gone, an answer from before it left doesn't bring it back.
    const left = { ...state, inbox: store.removed(state.inbox, store.threadItem(state, '3')!) }
    expect(threads(store.takeInbox(left, [item(3, { version: 7 })]))).toEqual(['1'])
  })

  it('takes a page of a list: its items, where the list goes on, and where the inbox is, which the feed then moves', () => {
    let state = store.takeInboxPage(mine, 'all', pageOf([item(2), item(1)], { cursor: '7', older: 'o1' }), 1, NOW)
    expect([threads(state), state.inbox.older, state.inbox.cursor]).toEqual([['2', '1'], { all: 'o1' }, '7'])
    // Another list's page leaves the first one's end, and the inbox's place.
    state = store.takeInboxPage(state, 'snoozed', pageOf([item(3, { snoozed: '2026-10-03T00:00:00.000Z' })], { cursor: '9', unread: 2 }), 2, NOW)
    expect([state.inbox.older, state.inbox.cursor]).toEqual([{ all: 'o1', snoozed: null }, '7'])
    expect(store.applyInboxEvent(state, changed(8, item(4))).inbox.cursor).toBe('8')
  })

  it("counts the unread as the board does, past what the page holds: what it holds counts at once, and a count from an earlier read, answered late, changes nothing", () => {
    // Two of the inbox's five unread items are on the page.
    let state = store.takeInboxPage(mine, 'unread', pageOf([item(2), item(1)], { older: 'o1', unread: 5 }), 1, NOW)
    expect(store.unreadIn(state, NOW).total).toBe(5)
    // Reading one the page holds counts at once, with no read of the board.
    state = store.takeInbox(state, [item(1, { unread: 0, version: 2 })])
    expect(store.unreadIn(state, NOW).total).toBe(4)
    // The board's next count is the whole inbox's again: two more arrived, in threads the page doesn't hold.
    state = store.takeInboxCount(state, pageOf([], { unread: 6 }), 3, NOW)
    expect(store.unreadIn(state, NOW).total).toBe(6)
    // A count from a read asked before that one, and answered after it, is older news.
    state = store.takeInboxCount(state, pageOf([], { unread: 2 }), 2, NOW)
    expect(store.unreadIn(state, NOW).total).toBe(6)
    // A page that brings items in counts them once: held now, they're no longer past what the page holds.
    state = store.takeInboxPage(state, 'unread', pageOf([item(4), item(3)], { older: 'o2', unread: 6 }), 4, NOW)
    expect([store.unreadIn(state, NOW).total, threads(state, 'unread')]).toEqual([6, ['4', '3', '2']])
    // So does a page from a read asked before the count and answered after it: the count had its items, as ones the page didn't hold.
    state = store.takeInboxPage(state, 'unread', pageOf([item(6), item(5), item(4)], { older: 'o3', unread: 9 }), 3, NOW)
    expect([store.unreadIn(state, NOW).total, threads(state, 'unread')]).toEqual([6, ['6', '5', '4', '3', '2']])
    // A channel's count is of what the page holds.
    expect([...store.unreadIn(state, NOW).channels]).toEqual([['ops', 5]])
  })

  it("shows an item's messages as the page has them now: one edited or deleted since the item was read, as the board's feed told it", () => {
    let state = store.takeInbox(mine, [item(1, { last: message(11, { re: '1' }) })])
    expect(store.itemShows(state, store.threadItem(state, '1')!)).toMatchObject({ first: { text: 'message 1' }, last: { text: 'message 11' } })
    // Nothing in the inbox changes for an edit or a delete: the item is as it was, and its row isn't.
    state = store.merge(state, [message(1, { text: 'said better', version: 2 }), message(11, { re: '1', deleted: true, text: '', version: 12 })])
    expect(store.threadItem(state, '1')).toMatchObject({ first: { text: 'message 1' }, last: { deleted: false } })
    expect(store.itemShows(state, store.threadItem(state, '1')!)).toMatchObject({ first: { text: 'said better' }, last: { deleted: true } })
  })

  it('counts an item whose task was assigned or turned ready as unread, though no message in it is, and says which in its row', () => {
    const state = store.takeInbox(mine, [item(1, { unread: 0, unreadFrom: null, unreadTask: 'ready' }), item(2, { unread: 0, unreadFrom: null }), item(3, { unread: 2, unreadTask: 'assigned' })])
    expect(threads(state, 'unread')).toEqual(['3', '1'])
    expect(threads(state, 'read')).toEqual(['2'])
    expect(store.unreadIn(state, NOW).total).toBe(2)
    expect(store.nextUnread(state, store.threadItem(state, '3')!, NOW)?.thread).toBe('1')
    expect(['1', '2', '3'].map((thread) => store.itemNews(store.threadItem(state, thread)!))).toEqual([['ready'], [], ['assigned', '2 new']])
  })

  it('lists what is unread, read, or snoozed, the item something last arrived in first, and a snoozed one again once its time comes', () => {
    let state = store.takeInbox(mine, [item(1), item(2, { unread: 0 }), item(3, { snoozed: '2026-10-03T00:00:00.000Z' }), item(4, { message: '5' })])
    expect(threads(state)).toEqual(['5', '2', '1'])
    expect(threads(state, 'unread')).toEqual(['5', '1'])
    expect(threads(state, 'read')).toEqual(['2'])
    expect(threads(state, 'snoozed')).toEqual(['3'])
    // No event says a snooze ran out: the page's clock does, on any board.
    const later = Date.parse('2026-10-03T00:00:00.000Z')
    expect(threads(state, 'snoozed', later)).toEqual([])
    expect(threads(state, 'all', later)).toEqual(['5', '3', '2', '1'])
    // A message added by itself isn't its thread's item.
    expect(store.threadItem(state, '4')).toBeUndefined()
    state = store.takeInbox(state, [item(4)])
    expect(store.threadItem(state, '4')?.message).toBeNull()
  })

  it("is one reader's: another's items, an agent's under a person say, are kept out of its lists and its dots", () => {
    const state = store.takeInbox(mine, [item(1), item(2, { reader: CLAUDE })])
    expect(threads(state)).toEqual(['1'])
    expect(store.threadItem(state, '2')).toBeUndefined()
    expect(store.unreadIn(state, NOW).total).toBe(1)
  })

  it('says how much is unread and in which channels, snoozed ones aside', () => {
    const state = store.takeInbox(
      mine,
      [
        item(1, { first: message(1, { channel: 'dev' }) }),
        item(2, { first: message(2, { channel: 'dev' }) }),
        item(3, { first: message(3, { channel: 'ops' }), unread: 0 }),
        item(4, { first: message(4, { channel: 'incidents' }), snoozed: '2026-10-03T00:00:00.000Z' }),
      ],
    )
    const unread = store.unreadIn(state, NOW)
    expect([unread.total, [...unread.channels]]).toEqual([2, [['dev', 2]]])
  })

  it('goes through what is unread one by one: the next after where you are, past what you read or passed over, to the end of the list', () => {
    // Newest first: 3, 2, 1. And a reply of thread 9 added by itself, read already.
    let state = store.takeInboxPage(mine, 'unread', pageOf([item(3), item(2, { last: message(21, { re: '2' }) }), item(1)], { cursor: '4' }), 1, NOW)
    state = store.takeInbox(state, [item(9, { message: '10', last: message(10, { re: '9' }), unread: 0 })])
    const next = (from: InboxItemView | null) => store.nextUnread(state, from, NOW)?.thread ?? null
    // It starts at the top, and an address names an item as the board does: a reply's own, when it was added by itself, and its thread's otherwise.
    expect(next(null)).toBe('3')
    expect(store.itemNamed(state, '2')?.thread).toBe('2')
    expect(store.itemNamed(state, '10')).toMatchObject({ thread: '9', message: '10' })
    expect(store.itemNamed(state, '21')).toMatchObject({ thread: '2', message: null })
    expect(store.itemNamed(state, '404')).toBeUndefined()
    expect(store.itemId(item(9, { message: '10' }))).toBe('10')
    // Read where you are, or pass over it: the next is the one after it either way.
    const shown = store.itemNamed(state, '3')!
    expect(next(shown)).toBe('2')
    state = store.takeInbox(state, [item(3, { unread: 0, version: 2 })])
    expect(next(shown)).toBe('2')
    // What arrives meanwhile moves nothing: a new thread goes on top, and a reply in the one you're on moves it there too.
    state = store.applyInboxEvent(state, changed(5, item(4)))
    state = store.applyInboxEvent(state, changed(6, item(2, { unread: 2, at: '2026-10-01T00:00:30.000Z' })))
    expect(next(store.itemNamed(state, '2')!)).toBe('4')
    expect(next(item(2))).toBe('1')
    // After the last, nothing: what's unread then was passed over, or came since.
    expect(next(item(1))).toBeNull()
    expect(store.inboxRows(state, 'unread', NOW).map((row) => row.thread)).toEqual(['2', '4', '1'])
    // A snoozed one is no one's turn.
    state = store.takeInbox(state, [item(1, { snoozed: '2026-10-03T00:00:00.000Z', version: 7 })])
    expect(next(item(2))).toBeNull()
  })

  it("draws a thread's new line where what was unread started when its reader came to it, and leaves it there while they read on", () => {
    /** The line the reader sees, after looking at the thread or away from it with their item's unread starting at `unreadFrom`. */
    const look = (place: store.Place, unreadFrom: string | null, visible: boolean) => store.lookedAt(place, ME, unreadFrom, visible)
    const line = (place: store.Place) => store.newFromFor(place, ME)
    // Opened with the third message unread: the line goes above it, and reading it, which the board answers with nothing unread, moves nothing.
    const opened = look(store.arriving, '3', true)
    expect(line(opened)).toBe('3')
    expect(line(look(opened, null, true))).toBe('3')
    // What arrives while they're looking is read as it comes: no line for it, where there was none, and the one there stays.
    const caughtUp = look(store.arriving, null, true)
    expect(line(look(caughtUp, '4', true))).toBeNull()
    expect(line(look(opened, '4', true))).toBe('3')
    // Away, nothing moves. Back, the line is at what arrived meanwhile, or where it was when nothing did.
    const away = look(opened, null, false)
    expect(line(look(away, '5', false))).toBe('3')
    expect(line(look(look(away, '5', false), '5', true))).toBe('5')
    expect(line(look(away, null, true))).toBe('3')
    // And once back they're looking again: what comes next draws nothing.
    expect(line(look(look(away, '5', true), '6', true))).toBe('5')
  })

  it("keeps a thread's new line for the reader it was drawn for: read as a profile, the thread shows that profile's, or none", () => {
    const mine = store.lookedAt(store.arriving, ME, '3', true)
    // The page reads as claude now, whose inbox isn't in yet: the line that was Julian's is gone.
    expect(store.newFromFor(mine, CLAUDE)).toBeNull()
    // Claude never had the thread unread, so there's no line. Had it been unread from the seventh message, the line is there.
    expect(store.newFromFor(store.lookedAt(mine, CLAUDE, null, true), CLAUDE)).toBeNull()
    expect(store.newFromFor(store.lookedAt(mine, CLAUDE, '7', true), CLAUDE)).toBe('7')
    // Back as Julian, the thread is read by now: nothing is new.
    expect(store.newFromFor(store.lookedAt(store.lookedAt(mine, CLAUDE, '7', true), ME, null, true), ME)).toBeNull()
  })

  it('knows what its reader follows: what the board listed, what a write answered, a thread they post in, and one that mentions them', () => {
    const ada = { actor: 'vercel:user:u_ada', principal: 'vercel:user:u_ada', profile: null }
    let state = store.following(mine, [
      { channel: 'www/', by: 'asked', at: '2026-10-01T00:00:00.000Z' },
      { thread: '7', by: 'asked', at: '2026-10-01T00:00:00.000Z' },
    ])
    expect(Object.keys(state.inbox.follows ?? {}).sort()).toEqual(['#www/', '7'])
    // Posting in a thread follows it, and the feed brings the post: a reply follows its thread, by its root.
    state = store.applyEvent(state, postedEvent(message(9, { re: '8' })))
    expect(state.inbox.follows?.['8']).toMatchObject({ thread: '8', by: 'posted' })
    // Someone else's post follows nothing for this reader, and their own in a thread they asked for is how they follow it now, as the board says it.
    state = store.applyEvent(state, postedEvent(message(10, { by: ada })))
    state = store.applyEvent(state, postedEvent(message(11, { re: '7' })))
    expect(Object.keys(state.inbox.follows ?? {}).sort()).toEqual(['#www/', '7', '8'])
    expect(state.inbox.follows?.['7']?.by).toBe('posted')
    // A message that mentions them follows its thread too, and one in a thread followed already changes nothing.
    state = store.applyEvent(state, postedEvent(message(13, { re: '12', by: ada, text: `@[${ME}] can you look?` })))
    expect(state.inbox.follows?.['12']).toMatchObject({ thread: '12', by: 'mentioned' })
    state = store.applyEvent(state, postedEvent(message(14, { re: '8', by: ada, text: `@[${ME}] and here` })))
    expect(state.inbox.follows?.['8']?.by).toBe('posted')
    // Naming someone else follows nothing.
    state = store.applyEvent(state, postedEvent(message(15, { by: ada, text: `@[${CLAUDE}] over to you` })))
    expect(Object.keys(state.inbox.follows ?? {}).sort()).toEqual(['#www/', '12', '7', '8'])
    // A message kept on the board follows like any other: that only keeps it off the platforms a thread is synced to.
    state = store.applyEvent(state, postedEvent(message(16, { by: ada, noSync: true, text: `@[${ME}] kept on the board` })))
    expect(state.inbox.follows?.['16']).toMatchObject({ thread: '16', by: 'mentioned' })
    expect(Object.keys(store.unfollowed(state, '#www/').inbox.follows ?? {}).sort()).toEqual(['12', '16', '7', '8'])
    // Before the board has listed them, a post is no news of what's followed: the list is still to come.
    expect(store.applyEvent(mine, postedEvent(message(12))).inbox.follows).toBeNull()
  })
})

describe("a thread's typing line", () => {
  const typer = (name: string, thread: string, more: { status?: string; via?: string } = {}): TypingView => ({
    thread,
    channel: 'ops',
    actor: {
      id: more.via ? `vercel:user:u_${more.via}+${name}` : `vercel:user:u_${name}`,
      kind: more.via ? 'agent' : 'person',
      handle: more.via ? `${more.via}/${name}` : name,
      name,
      avatar: null,
      ...(more.via ? { via: { name: more.via, environment: null } } : {}),
    },
    ...(more.status === undefined ? {} : { status: more.status }),
  })
  const line = (typing: TypingView[], thread = '5') => store.typingLine({ typing, me: start.me }, thread)

  it('names who else is typing in the thread, and what each says they are doing', () => {
    expect(line([])).toBe('')
    expect(line([typer('ada', '5')])).toBe('ada is typing…')
    expect(line([typer('ada', '5'), typer('grace', '5')])).toBe('ada and grace are typing…')
    expect(line([typer('ada', '5'), typer('grace', '5'), typer('lin', '5')])).toBe('ada, grace, and lin are typing…')
    // What someone says they're doing stands in for "is typing", after those who only type.
    expect(line([typer('claude', '5', { via: 'ada', status: 'running tests…' }), typer('grace', '5')])).toBe('grace is typing… · claude via ada: running tests…')
  })

  it('leaves out you, and whoever types in another thread', () => {
    expect(line([typer('julian', '5')])).toBe('')
    expect(line([typer('julian', '5'), typer('ada', '6')])).toBe('')
    // Your agent is someone else: its typing shows while you read as yourself.
    expect(line([typer('claude', '5', { via: 'julian' })])).toBe('claude via julian is typing…')
  })
})
