import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createBoardClient, type BoardClient } from '../src/client/client.ts'
import { BOARD_URL, personToken, testBoard } from './harness.ts'

// The page's inbox, as the page runs it: its data module on the inspector's proxy, which here is a
// board in this process, with Julian's credentials added as the proxy adds them. What the page
// keeps is what a person at it sees, and what it wrote is what the board says afterwards.

const team = testBoard()
const tab = new EventTarget()
const waiting = new Map<AbortSignal, string>()
function focusTab(focused: boolean) {
  Object.assign(document, { hasFocus: () => focused })
  tab.dispatchEvent(new Event(focused ? 'focus' : 'blur'))
}
const JULIAN = 'vercel:user:u_julian'
const CLAUDE = `${JULIAN}+claude`

/** What the board answers next for the inbox's routes, instead of its own answer: used once each. */
const instead: (() => Response)[] = []
/** Holds the next read of Julian's own inbox until it settles: a board slow to answer. */
let slow: Promise<void> | null = null

let page: typeof import('../inspector/board.ts')
let store: typeof import('../inspector/store.ts')
let ada: BoardClient
/** Julian himself, somewhere else: another tab, the CLI. */
let elsewhere: BoardClient

const handle = async (user: string) =>
  createBoardClient({ url: BOARD_URL, token: await personToken(user), fetch: ((input: RequestInfo | URL, init?: RequestInit) => team.fetch(new Request(input, init))) as typeof globalThis.fetch, profile: null })

beforeAll(async () => {
  const token = await personToken('u_julian')
  vi.stubGlobal('document', { querySelector: () => null, visibilityState: 'visible' })
  vi.stubGlobal('location', { origin: 'http://127.0.0.1:4747' })
  vi.stubGlobal('requestAnimationFrame', (run: () => void) => setTimeout(run, 0))
  vi.stubGlobal('addEventListener', tab.addEventListener.bind(tab))
  // The proxy: the board's API under /board, with the credentials of whoever runs the inspector.
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    const path = url.pathname.slice('/board'.length)
    if (path.startsWith('/me/inbox') && instead.length > 0) return instead.shift()!()
    const headers = new Headers(request.headers)
    if (path === '/me/inbox' && slow !== null && !headers.has('x-board-profile')) {
      const held = slow
      slow = null
      await held
    }
    headers.set('authorization', `Bearer ${token}`)
    const body = request.method === 'GET' ? undefined : await request.arrayBuffer()
    const forwarded = new Request(`${BOARD_URL}${path}${url.search}`, { method: request.method, headers, ...(body?.byteLength ? { body } : {}), signal: request.signal })
    if (Number(url.searchParams.get('wait')) > 0) waiting.set(request.signal, path)
    return team.fetch(forwarded).finally(() => waiting.delete(request.signal))
  })
  ada = await handle('u_ada')
  elsewhere = await handle('u_julian')
  page = await import('../inspector/board.ts')
  store = await import('../inspector/store.ts')
  // As the page's entry does: the handle `vb inspect` sets up, on its proxy.
  const entry = (await import('../src/inspect/entry.ts')).entry()
  page.connect(entry.team, { shared: entry.shared })
})

/** The inbox's rows as the page lists them: each item's thread, why it's there, and how much of it is unread. */
const rows = (list: Parameters<typeof store.inboxRows>[1] = 'all') =>
  store.inboxRows(page.getState(), list, Date.now()).map((item) => ({ thread: item.thread, message: item.message, reasons: item.reasons, unread: item.unread }))
const unread = () => {
  const { total, channels } = store.unreadIn(page.getState(), Date.now())
  return { total, channels: [...channels.keys()].sort() }
}
/** The board's own word on Julian's inbox, read from somewhere else. */
const kept = async (reader: BoardClient = elsewhere) => (await reader.inbox.items()).items.map((item) => ({ thread: item.thread, message: item.message, unread: item.unread }))

describe("the inspector's inbox", () => {
  it('shows what reached you when it opens, and what arrives after, with no read between', async () => {
    const root = await ada.post('dev', `can you look at the refresh endpoint? @[${JULIAN}]`)
    await page.boot()
    await vi.waitFor(() => expect(rows()).toEqual([{ thread: root.id, message: null, reasons: ['mention'], unread: 1 }]))
    expect(unread()).toEqual({ total: 1, channels: ['dev'] })

    // More of the thread, and another one, as the inbox's feed brings them: named in the first, Julian follows it, so its next reply is his too.
    const reply = await ada.reply(root.id, 'it 500s on an expired token')
    const other = await ada.post('incidents', `db is down @[${JULIAN}]`)
    await vi.waitFor(() =>
      expect(rows()).toEqual([
        { thread: other.id, message: null, reasons: ['mention'], unread: 1 },
        { thread: root.id, message: null, reasons: ['mention', 'thread'], unread: 2 },
      ]),
    )
    expect(unread()).toEqual({ total: 2, channels: ['dev', 'incidents'] })
    // A row shows its thread's first message and its newest: both are the page's, with nothing else read.
    expect(page.getState().messages[reply.id]).toMatchObject({ text: 'it 500s on an expired token' })
  })

  it('reads an item on the board, so it is read everywhere, and hears of one read somewhere else', async () => {
    const [incident, refresh] = rows()
    expect(await page.markRead(refresh!.thread)).toBe(true)
    expect(rows('unread')).toEqual([{ ...incident, unread: 1 }])
    expect(rows('read')).toEqual([{ ...refresh, unread: 0 }])
    // The board's, not this browser's: the CLI lists the same.
    expect((await elsewhere.inbox.items({ unread: true })).items.map((item) => item.thread)).toEqual([incident!.thread])

    // A background tab, even if still visible, frees two connections but keeps listening
    // for mentions. A read in another tab clears its dot on return even if nobody posts again.
    const listening = () => [...waiting.values()].sort()
    const visible = ['/events', '/me/inbox/events', '/typing']
    await vi.waitFor(() => expect(listening()).toEqual(visible))
    focusTab(false)
    await vi.waitFor(() => expect(listening()).toEqual(['/events']))
    await elsewhere.inbox.mark(incident!.thread)
    focusTab(true)
    focusTab(true)
    await vi.waitFor(() => expect(listening()).toEqual(visible))
    await vi.waitFor(() => expect(unread()).toEqual({ total: 0, channels: [] }))
    // And unread again from the row's menu.
    expect(await page.markUnread(incident!.thread)).toBe(true)
    expect(unread()).toEqual({ total: 1, channels: ['incidents'] })
    await page.markRead(incident!.thread)
  })

  it('follows a channel and a thread, and knows a thread you were mentioned in or posted in is followed', async () => {
    const followed = () => Object.keys(page.getState().inbox.follows ?? {}).sort()
    await vi.waitFor(() => expect(page.getState().inbox.follows).not.toBeNull())
    // The two threads that mentioned Julian are followed, as the board lists them: a mention follows its thread.
    const mentioned = followed()
    expect(mentioned).toHaveLength(2)
    for (const thread of mentioned) expect(page.getState().inbox.follows![thread]).toMatchObject({ by: 'mentioned' })
    const boards = async () => (await elsewhere.inbox.follows()).follows.map((follow) => (follow.channel !== undefined ? `#${follow.channel}` : follow.thread)).sort()
    expect(await boards()).toEqual(mentioned)

    await page.setFollowing({ channel: 'ops' }, true)
    const quiet = await ada.post('ops', 'deploy at noon')
    await page.setFollowing({ thread: quiet.id }, true)
    expect(followed()).toEqual([...mentioned, '#ops', quiet.id].sort())
    // What's written there reaches the inbox: the follow is the board's.
    await vi.waitFor(() => expect(rows('unread')).toMatchObject([{ thread: quiet.id, reasons: ['channel'] }]))
    expect(await boards()).toEqual([...mentioned, '#ops', quiet.id].sort())

    await page.setFollowing({ channel: 'ops' }, false)
    await page.setFollowing({ thread: quiet.id }, false)
    expect(followed()).toEqual(mentioned)
    expect(await boards()).toEqual(mentioned)

    // A post of yours follows its thread, which the page learns from the board's feed, as the board keeps it.
    const asked = await ada.post('dev', 'who owns the refresh endpoint?')
    await elsewhere.reply(asked.id, 'me')
    await vi.waitFor(() => expect(followed()).toEqual([...mentioned, asked.id].sort()))
    expect(page.getState().inbox.follows![asked.id]).toMatchObject({ by: 'posted' })
    expect((await elsewhere.inbox.follows()).follows.find((follow) => follow.thread === asked.id)).toMatchObject({ by: 'posted' })
    // And a mention that arrives while the page is open follows its thread there too, with no read of what's followed.
    const named = await ada.post('dev', `one more for @[${JULIAN}]`)
    await vi.waitFor(() => expect(page.getState().inbox.follows![named.id]).toMatchObject({ by: 'mentioned' }))
    expect((await elsewhere.inbox.follows()).follows.find((follow) => follow.thread === named.id)).toMatchObject({ by: 'mentioned' })
    await page.markRead(quiet.id)
    await page.markRead(named.id)
  })

  it('adds a message by itself, snoozes it, and takes it out', async () => {
    const root = await ada.post('dev', 'release notes')
    const reply = await ada.reply(root.id, 'the part about caching is wrong')
    await page.addToInbox(reply.id)
    expect(rows('unread')).toEqual([{ thread: root.id, message: reply.id, reasons: ['added'], unread: 1 }])

    // Snoozed, it's out of every list but its own, and the sidebar counts it no more.
    expect(await page.snooze(reply.id, new Date(Date.now() + 3_600_000))).toBe(true)
    expect(rows('unread')).toEqual([])
    expect(rows('snoozed')).toMatchObject([{ message: reply.id }])
    expect(unread().total).toBe(0)
    expect((await elsewhere.inbox.items({ snoozed: true })).items).toMatchObject([{ message: reply.id }])
    expect(await page.snooze(reply.id, null)).toBe(true)
    expect(rows('snoozed')).toEqual([])

    const item = store.inboxRows(page.getState(), 'all', Date.now()).find((row) => row.message === reply.id)!
    await page.removeFromInbox(item)
    expect(rows().some((row) => row.message === reply.id)).toBe(false)
    expect((await kept()).some((row) => row.message === reply.id)).toBe(false)
  })

  it("shows a profile's own inbox once you switch to it, and yours again when you switch back", async () => {
    const mine = rows()
    expect(mine.length).toBeGreaterThan(0)

    expect(await page.setProfile({ name: 'claude' })).toBe(true)
    await vi.waitFor(() => expect(page.getState().inbox).toMatchObject({ reader: CLAUDE, older: { all: null } }))
    // Nothing of Julian's is claude's.
    expect(rows()).toEqual([])
    // A board reaches a profile it has met: once claude has written, a mention of it arrives, here, live.
    await page.send({ channel: 'general', re: null, text: 'hello', noSync: false, labels: {} })
    const forClaude = await ada.post('dev', `@[${CLAUDE}] rebase it, please`)
    await vi.waitFor(() => expect(rows()).toEqual([{ thread: forClaude.id, message: null, reasons: ['mention'], unread: 1 }]))
    // Opening its thread as claude reads nothing: the agent hasn't read it, and still finds it unread.
    expect(await page.readOpened(forClaude.id)).toBe(false)
    expect(rows()).toEqual([{ thread: forClaude.id, message: null, reasons: ['mention'], unread: 1 }])
    // Read as claude, it's claude's item that's read: Julian's inbox is as it was.
    await page.markRead(forClaude.id)
    expect(unread().total).toBe(0)
    expect(await kept()).toEqual(mine.map(({ thread, message, unread }) => ({ thread, message, unread })))

    expect(await page.setProfile(null)).toBe(true)
    await vi.waitFor(() => expect(rows()).toEqual(mine))
    expect(page.getState().inbox.reader).toBe(JULIAN)
    // As himself, opening a thread reads its item.
    const forJulian = await ada.post('dev', `@[${JULIAN}] and one for you`)
    await vi.waitFor(() => expect(rows()[0]).toMatchObject({ thread: forJulian.id, unread: 1 }))
    expect(await page.readOpened(forJulian.id)).toBe(true)
    expect(rows()[0]).toMatchObject({ thread: forJulian.id, unread: 0 })
    await page.removeFromInbox(Object.values(page.getState().inbox.items).find((item) => item.thread === forJulian.id)!)
    // Read again, each list of it: what's unread past the first page counts in the sidebar once more.
    await vi.waitFor(() => expect(page.getState().inbox.older).toEqual({ all: null, unread: null }))
  })

  it('drops what the board answers for an inbox the page no longer shows', async () => {
    // Julian's inbox, asked for and slow to answer, while the page switches to claude.
    let answer!: () => void
    slow = new Promise((resolve) => (answer = resolve))
    const opening = page.openInbox()
    expect(await page.setProfile({ name: 'claude' })).toBe(true)
    await vi.waitFor(() => expect(page.getState().inbox).toMatchObject({ reader: CLAUDE, older: { all: null } }))
    const claudes = rows()
    answer()
    await opening
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(rows()).toEqual(claudes)
    expect(Object.values(page.getState().inbox.items).map((item) => item.reader)).toEqual(claudes.map(() => CLAUDE))
    expect(await page.setProfile(null)).toBe(true)
  })

  it("counts what's unread in the whole inbox, past the page of it the page holds, and goes through all of it", async () => {
    // More unread threads than one page of the list holds.
    const before = unread().total
    const posted: string[] = []
    for (let n = 0; n < 60; n++) posted.push((await ada.post('dev', `one of many, ${n} @[${JULIAN}]`)).id)
    await page.openInbox()
    await vi.waitFor(() => expect(page.getState().inbox.older.unread).toBeDefined())
    const held = rows('unread').length
    expect(held).toBeLessThan(60)
    expect(unread().total).toBe(before + 60)
    // Reading one the page holds counts at once.
    expect(await page.markRead(posted.at(-1)!)).toBe(true)
    expect(unread().total).toBe(before + 59)
    // One the page doesn't hold, read somewhere else: the board counts again.
    await elsewhere.inbox.mark(posted[0]!)
    await vi.waitFor(() => expect(unread().total).toBe(before + 58), { timeout: 10_000, interval: 100 })
    // Going through them one by one goes on past what the page held, into the list's next page.
    const last = store.inboxRows(page.getState(), 'unread', Date.now()).at(-1)!
    const next = await page.nextUnread(last)
    expect(posted).toContain(next?.thread)
    expect(rows('unread').length).toBeGreaterThan(held)
    // To the end of the list, where nothing is next: every one of them is held then, and the count is still the board's.
    expect(await page.nextUnread(store.inboxRows(page.getState(), 'unread', Date.now()).at(-1)!)).toBeNull()
    expect(rows('unread')).toHaveLength(before + 58)
    expect(unread().total).toBe(before + 58)
    expect((await elsewhere.inbox.items({ limit: 1 })).unread).toBe(before + 58)
  }, 30_000)

  it('says what a board that keeps no inboxes answered, where the inbox would be', async () => {
    const words = "Vercel's boards don't keep inboxes yet"
    instead.push(() => Response.json({ error: { code: 'not_supported', message: words } }, { status: 501 }))
    await page.openInbox()
    expect(page.getState().inbox.refused).toBe(words)
    expect(rows()).toEqual([])
    // And asks for nothing a refusal answers: no toggle shows where nothing can be followed.
    expect(page.getState().inbox.follows).toBeNull()
  })
})
