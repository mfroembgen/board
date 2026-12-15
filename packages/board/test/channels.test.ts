import { describe, expect, it, vi } from 'vitest'
import { caller, personToken, testBoard, workflowToken } from './harness.ts'
import { fakeQueue } from './queue.ts'
import { memory } from '../src/store/memory.ts'
import { sqlTables } from '../src/store/sql.ts'
import { sqliteDb } from '../src/store/sqlite-db.ts'
import type { MessageTables } from '../src/store/types.ts'

describe('creating a channel', () => {
  it('makes it once, however many ask at the same time', async () => {
    const { fetch } = testBoard()
    const julian = caller(fetch, await personToken())
    const answers = await Promise.all(Array.from({ length: 5 }, () => julian('POST', '/channels', { path: 'ops' })))
    // One made it, and said so; the rest found it there.
    expect(answers.map((answer) => [answer.status, answer.body.created]).sort()).toEqual([[200, false], [200, false], [200, false], [200, false], [201, true]])
    expect((await julian('GET', '/events?after=0&all=1')).body.events.filter((event: { type: string }) => event.type === 'channel.created')).toHaveLength(1)
    expect((await julian('GET', '/channels')).body.channels).toEqual([{ path: 'ops', lastIndex: 0, messages: 0, threads: 0 }])
  })

  it('takes a path up to 2048 characters, and refuses a longer one', async () => {
    const { fetch } = testBoard()
    const julian = caller(fetch, await personToken())
    const longest = `ops/${'a'.repeat(2044)}`
    expect((await julian('POST', '/messages', { channel: longest, text: 'deep' })).status).toBe(201)
    const tooLong = await julian('POST', '/messages', { channel: `${longest}b`, text: 'deeper' })
    expect([tooLong.status, tooLong.body.error.code]).toEqual([400, 'invalid_request'])
  })

  it("refuses a key it doesn't know, rather than make a channel that isn't what was asked for", async () => {
    const { fetch } = testBoard()
    const julian = caller(fetch, await personToken())
    const asked = await julian('POST', '/channels', { path: 'vault', private: true })
    expect([asked.status, asked.body.error.code]).toEqual([400, 'invalid_request'])
    expect((await julian('GET', '/channels')).body.channels).toEqual([])
  })

  it('answers one a post is making at the same time as there already, or makes it first', async () => {
    const { fetch } = testBoard()
    const julian = caller(fetch, await personToken())
    const [created, posted] = await Promise.all([julian('POST', '/channels', { path: 'race' }), julian('POST', '/messages', { channel: 'race', text: 'first' })])
    expect(posted.status).toBe(201)
    expect(created.status).toBe(created.body.created ? 201 : 200)
    // Whichever landed first, the channel holds the post, and a create after says it was there.
    const { body } = await julian('POST', '/channels', { path: 'race' })
    expect(body).toEqual({ channel: { path: 'race', lastIndex: Number(posted.body.message.id), messages: 1, threads: 1 }, created: false })
  })

  it("refuses a caller that posts where it can't read, alike whether the channel is there or not", async () => {
    const board = testBoard()
    const { fetch } = board
    await board.createGrant({ principals: [{ kind: 'github', repository: 'acme/web' }], can: { 'feedback/': ['post'] } })
    const julian = caller(fetch, await personToken())
    const widget = caller(fetch, await workflowToken())
    expect((await julian('POST', '/messages', { channel: 'feedback/acme', text: 'from acme' })).status).toBe(201)
    const there = await widget('POST', '/channels', { path: 'feedback/acme' })
    const not = await widget('POST', '/channels', { path: 'feedback/nobody' })
    expect([there.status, there.body.error.code]).toEqual([403, 'forbidden'])
    expect([not.status, not.body.error.code]).toEqual([403, 'forbidden'])
    expect(there.body.error.message.replace('acme', 'nobody')).toBe(not.body.error.message)
    // Posting still makes one, as it always has.
    expect((await widget('POST', '/messages', { channel: 'feedback/nobody', text: 'hello' })).status).toBe(201)
    expect((await julian('GET', '/channels')).body.channels.map((channel: { path: string }) => channel.path)).toEqual(['feedback/acme', 'feedback/nobody'])
  })
})

it('keeps a description and its verified author with the readable channel across a rename', async () => {
  const board = testBoard()
  const owner = caller(board.fetch, await personToken())
  await board.createGrant({ principals: [{ kind: 'github', repository: 'acme/web' }], can: { questions: ['read'] } })
  const reader = caller(board.fetch, await workflowToken())
  const path = 'questions'
  const text = 'General questions'
  await owner('POST', '/channels', { path })
  expect((await owner('POST', '/channels/describe', { path, text, by: 'someone' })).status).toBe(400)
  expect((await owner('POST', '/channels/describe', { path, text })).status).toBe(200)
  const description = { text, by: { actor: 'vercel:user:u_julian', principal: 'vercel:user:u_julian', profile: null } }
  expect((await reader('GET', '/threads?channel=questions')).body).toMatchObject({ description, threads: [] })
  expect((await owner('POST', '/channels/rename', { from: path, to: 'help' })).status).toBe(200)
  await owner('POST', '/messages', { channel: path, text: 'First post' })
  expect((await reader('GET', '/channels')).body.channels).toEqual([{ path: 'help', description, lastIndex: 0, messages: 0, threads: 0 }])
  expect((await owner('GET', '/threads?channel=questions')).body).not.toHaveProperty('description')
  expect((await owner('POST', '/channels/describe', { path, text: 'Another purpose' })).status).toBe(200)
  for (const route of ['/threads', '/messages']) expect((await reader('GET', `${route}?channel=questions`)).body).not.toHaveProperty('description')
  expect((await owner('POST', '/channels/describe', { path: 'help', text: null })).status).toBe(200)
  expect((await reader('GET', '/threads?channel=help')).body).not.toHaveProperty('description')
})

describe('renaming a channel', () => {
  /** A board with one thread and a reply in `ada/notes`, and an empty channel at `ops`. */
  async function seeded() {
    const board = testBoard()
    const julian = caller(board.fetch, await personToken())
    const root = (await julian('POST', '/messages', { channel: 'ada/notes', text: 'the plan' })).body.message
    const reply = (await julian('POST', '/messages', { re: root.id, text: 'and a detail' })).body.message
    await julian('POST', '/channels', { path: 'ops' })
    return { board, julian, root, reply }
  }
  const paths = (channels: { path: string }[]) => channels.map((channel) => channel.path)

  it('moves the channel and everything in it to the new path, and frees the old one', async () => {
    const { julian, root, reply } = await seeded()
    const renamed = await julian('POST', '/channels/rename', { from: 'ada/notes', to: 'channels/notes' })
    expect([renamed.status, renamed.body]).toEqual([200, { channel: { path: 'channels/notes', lastIndex: Number(reply.id), messages: 2, threads: 1 } }])
    expect(paths((await julian('GET', '/channels')).body.channels)).toEqual(['channels/notes', 'ops'])

    // Its threads and messages read under the new path, each saying it, at the version it had.
    const threads = (await julian('GET', '/threads?channel=channels/notes')).body.threads
    expect(threads.map((thread: { message: { id: string; channel: string; version: number } }) => [thread.message.id, thread.message.channel, thread.message.version])).toEqual([[root.id, 'channels/notes', root.version]])
    const read = (await julian('GET', `/messages/${root.id}`)).body
    expect(read.replies.map((message: { id: string; channel: string; version: number }) => [message.id, message.channel, message.version])).toEqual([[reply.id, 'channels/notes', reply.version]])
    expect((await julian('GET', '/messages?channel=channels/notes')).body.messages.map((message: { id: string }) => message.id)).toEqual([root.id, reply.id])
    // Nothing is left under the old one.
    expect((await julian('GET', '/threads?channel=ada/notes')).body.threads).toEqual([])
    expect((await julian('GET', '/threads?channel=ada/')).body.threads).toEqual([])
  })

  it('counts a reply where its thread is, after a path was renamed away and another channel renamed to it', async () => {
    const { julian, root } = await seeded()
    expect((await julian('POST', '/channels/rename', { from: 'ops', to: 'ops/old' })).status).toBe(200)
    expect((await julian('POST', '/channels/rename', { from: 'ada/notes', to: 'ops' })).status).toBe(200)
    const reply = (await julian('POST', '/messages', { re: root.id, text: 'after both' })).body.message
    expect(reply.channel).toBe('ops')
    expect((await julian('GET', '/channels')).body.channels).toEqual([
      { path: 'ops', lastIndex: Number(reply.id), messages: 3, threads: 1 },
      { path: 'ops/old', lastIndex: 0, messages: 0, threads: 0 },
    ])
  })

  it('lands a reply written after it in the new path, and a post to the old path in a new channel', async () => {
    const { julian, root } = await seeded()
    await julian('POST', '/channels/rename', { from: 'ada/notes', to: 'channels/notes' })
    const reply = (await julian('POST', '/messages', { re: root.id, text: 'after the move' })).body.message
    expect(reply.channel).toBe('channels/notes')
    const stale = (await julian('POST', '/messages', { channel: 'ada/notes', text: 'still here?' })).body.message
    expect(stale.channel).toBe('ada/notes')
    expect((await julian('GET', '/channels')).body.channels).toEqual([
      { path: 'ada/notes', lastIndex: Number(stale.id), messages: 1, threads: 1 },
      { path: 'channels/notes', lastIndex: Number(reply.id), messages: 3, threads: 1 },
      { path: 'ops', lastIndex: 0, messages: 0, threads: 0 },
    ])
    // The old thread stays where it went: the new channel at the old path holds only what was posted to it.
    expect((await julian('GET', '/threads?channel=ada/notes')).body.threads.map((thread: { message: { id: string } }) => thread.message.id)).toEqual([stale.id])
  })

  it('refuses a channel that is not there, a path a channel has, and its own path', async () => {
    const { julian } = await seeded()
    const missing = await julian('POST', '/channels/rename', { from: 'nowhere', to: 'somewhere' })
    expect([missing.status, missing.body.error.code]).toEqual([404, 'channel_not_found'])
    const taken = await julian('POST', '/channels/rename', { from: 'ada/notes', to: 'ops' })
    expect([taken.status, taken.body.error.code]).toEqual([409, 'channel_exists'])
    const same = await julian('POST', '/channels/rename', { from: 'ops', to: 'ops' })
    expect([same.status, same.body.error.code]).toEqual([400, 'invalid_request'])
    const invalid = await julian('POST', '/channels/rename', { from: 'ops', to: 'Not A Channel' })
    expect([invalid.status, invalid.body.error.code]).toEqual([400, 'invalid_request'])
    expect(paths((await julian('GET', '/channels')).body.channels)).toEqual(['ada/notes', 'ops'])
  })

  it('needs manage where the channel is and where it goes, and says no more to a caller without it', async () => {
    const { board, julian } = await seeded()
    await board.createGrant({ principals: [{ kind: 'github', repository: 'acme/web' }], can: { 'ada/': ['manage'], 'ops/': ['read', 'post'] } })
    const widget = caller(board.fetch, await workflowToken())
    const out = await widget('POST', '/channels/rename', { from: 'ada/notes', to: 'ops/notes' })
    expect([out.status, out.body.error.code]).toEqual([403, 'forbidden'])
    const into = await widget('POST', '/channels/rename', { from: 'ops', to: 'ada/ops' })
    expect([into.status, into.body.error.code]).toEqual([403, 'forbidden'])
    // The same answer for a channel that isn't there: only who manages both paths learns which.
    const nothing = await widget('POST', '/channels/rename', { from: 'ops/nothing', to: 'ada/nothing' })
    expect([nothing.status, nothing.body.error.code]).toEqual([403, 'forbidden'])
    expect(paths((await julian('GET', '/channels')).body.channels)).toEqual(['ada/notes', 'ops'])
    // Within what it manages, it renames.
    expect((await widget('POST', '/channels/rename', { from: 'ada/notes', to: 'ada/plans' })).status).toBe(200)
  })

  /** Each grant's `can` on `board`, by its ID. */
  const cans = async (board: ReturnType<typeof testBoard>) => Object.fromEntries((await board.grants()).map((grant) => [grant.id, grant.can]))
  /** A board where `security` is julian's alone, with a thread in it: a grant for him at `security/`, and one closing it to everyone. */
  async function closed() {
    const board = testBoard()
    const julian = caller(board.fetch, await personToken())
    const ada = caller(board.fetch, await personToken('u_ada'))
    const { grant: mine } = await board.createGrant({ principals: [{ kind: 'user', userId: 'u_julian' }], can: { 'security/': 'all' } })
    const { grant: lock } = await board.createGrant({ principals: [{ kind: 'everyone' }], can: { 'security/': [] } })
    const root = (await julian('POST', '/messages', { channel: 'security', text: 'the key is hunter2' })).body.message
    return { board, julian, ada, mine, lock, root }
  }

  it('keeps a private channel private: its grants go to its new path with it, and none is made', async () => {
    const { board, julian, ada, mine, lock, root } = await closed()
    expect((await ada('GET', `/messages/${root.id}`)).status).toBe(404)
    const before = await cans(board)
    expect((await julian('POST', '/channels/rename', { from: 'security', to: 'plans/security' })).status).toBe(200)
    expect((await ada('GET', `/messages/${root.id}`)).status).toBe(404)
    expect((await ada('GET', '/channels')).body.channels).toEqual([])
    expect((await ada('POST', '/messages', { re: root.id, text: 'let me in' })).status).toBe(404)
    expect((await julian('GET', `/messages/${root.id}`)).body.message.channel).toBe('plans/security')
    // The same grants, each with its line renamed.
    expect(await cans(board)).toEqual({ ...before, [mine.id]: { 'plans/security/': 'all' }, [lock.id]: { 'plans/security/': [] } })
    // Its old path is free, and no longer closed.
    expect((await ada('POST', '/messages', { channel: 'security', text: 'a new one, in the open' })).status).toBe(201)
  })

  it('shows who is typing in a renamed channel under its new path, and only to those who read it there', async () => {
    const { julian, ada, root } = await closed()
    expect((await julian('POST', `/messages/${root.id}/typing`, { status: 'writing it up', lease: 60 })).status).toBe(200)
    expect((await julian('POST', '/channels/rename', { from: 'security', to: 'plans/security' })).status).toBe(200)
    // The old path is open again, and whoever started typing started there: it's still not Ada's to see.
    expect((await ada('GET', '/typing')).body.typing).toEqual([])
    expect((await julian('GET', '/typing')).body.typing).toMatchObject([{ thread: root.id, channel: 'plans/security', status: 'writing it up' }])
    expect((await julian('GET', '/typing?channel=plans/security')).body.typing).toHaveLength(1)
    expect((await julian('GET', '/typing?channel=security')).body.typing).toEqual([])
  })

  it("copies a folder's grants onto a channel that leaves it, so whoever they let in or shut out stays so", async () => {
    const { board, julian, root } = await seeded()
    const { grant } = await board.createGrant({ principals: [{ kind: 'github', repository: 'acme/web' }], can: { 'ada/': ['read'] } })
    const widget = caller(board.fetch, await workflowToken())
    expect((await widget('GET', `/messages/${root.id}`)).status).toBe(200)
    expect((await julian('POST', '/channels/rename', { from: 'ada/notes', to: 'channels/notes' })).status).toBe(200)
    expect((await widget('GET', `/messages/${root.id}`)).body.message.channel).toBe('channels/notes')
    // In the same grant, for this channel: the folder's own line stays, and reaches nothing else at the new path.
    expect((await cans(board))[grant.id]).toEqual({ 'ada/': ['read'], 'channels/notes/': ['read'] })
    expect((await widget('POST', '/channels', { path: 'channels/other' })).status).toBe(403)

    // And a lock: a channel in a folder closed to everyone is closed where it goes.
    const { julian: owner, ada, root: secret, board: locked } = await closed()
    const inside = (await owner('POST', '/messages', { channel: 'security/incidents', text: 'the outage' })).body.message
    expect((await owner('POST', '/channels/rename', { from: 'security/incidents', to: 'incidents' })).status).toBe(200)
    expect((await ada('GET', `/messages/${inside.id}`)).status).toBe(404)
    expect((await owner('GET', `/messages/${inside.id}`)).body.message.channel).toBe('incidents')
    // The folder is as closed as it was.
    expect((await ada('GET', `/messages/${secret.id}`)).status).toBe(404)
    expect(Object.values(await cans(locked)).filter((can) => 'incidents/' in can)).toEqual([{ 'incidents/': 'all', 'security/': 'all' }, { 'incidents/': [], 'security/': [] }])
  })

  it("keeps a subtree's lines for a channel still under the old path", async () => {
    const { julian, ada, root } = await closed()
    const inside = (await julian('POST', '/messages', { channel: 'security/incidents', text: 'the outage' })).body.message
    expect((await julian('POST', '/channels/rename', { from: 'security', to: 'vault' })).status).toBe(200)
    // Both are closed: the one that moved, and the one that stayed.
    expect((await ada('GET', `/messages/${root.id}`)).status).toBe(404)
    expect((await ada('GET', `/messages/${inside.id}`)).status).toBe(404)
    expect((await julian('GET', `/messages/${inside.id}`)).body.message.channel).toBe('security/incidents')
  })

  it('gives a channel the grants of a folder it moves into, where none of its own decide', async () => {
    const { board, julian, root } = await seeded()
    const ada = caller(board.fetch, await personToken('u_ada'))
    await board.createGrant({ principals: [{ kind: 'user', userId: 'u_julian' }], can: { 'vault/': 'all' } })
    await board.createGrant({ principals: [{ kind: 'everyone' }], can: { 'vault/': [] } })
    const before = await cans(board)
    expect((await ada('GET', `/messages/${root.id}`)).status).toBe(200)
    expect((await julian('POST', '/channels/rename', { from: 'ada/notes', to: 'vault/notes' })).status).toBe(200)
    expect((await ada('GET', `/messages/${root.id}`)).status).toBe(404)
    expect(await cans(board)).toEqual(before)
  })

  it("refuses a rename the channel couldn't keep its access through, and changes nothing", async () => {
    const { board, julian, ada, root } = await closed()
    const before = await cans(board)
    /** What the board answers: the status, then its error as it words it. */
    const refused = async (to: string, as = julian) => {
      const answer = await as('POST', '/channels/rename', { from: 'security', to })
      return [answer.status, answer.body.error]
    }
    // A grant names the new path already: it would decide the channel there. The board names it, and what to take out of it.
    const { grant: named } = await board.createGrant({ principals: [{ kind: 'user', userId: 'u_ada' }], can: { 'taken/': ['read'] } })
    expect(await refused('taken')).toEqual([
      409,
      { code: 'channel_granted', message: `${named.id} names taken/ already, and would decide security there`, hint: `Take taken/ out of ${named.id}, or rename security to another path.` },
    ])
    // A channel is under the new path: the lock would close it too. No grant is in the way: another path is.
    expect((await ada('POST', '/messages', { channel: 'open/thread', text: 'in the open' })).status).toBe(201)
    expect(await refused('open')).toEqual([
      409,
      { code: 'channel_granted', message: 'a channel is under open/ already, which the grants of security would reach', hint: 'Rename security to a path with no channel under it.' },
    ])
    // Two patterns that each decide it for someone: one line for ada beside the channel's own, which names no everyone.
    const fresh = await seeded()
    const { grant: posts } = await fresh.board.createGrant({ principals: [{ kind: 'github', repository: 'acme/web' }], can: { 'ada/notes/': ['post'] } })
    const { grant: reads } = await fresh.board.createGrant({ principals: [{ kind: 'user', userId: 'u_ada' }], can: { 'ada/': ['read'] } })
    const nested = await fresh.julian('POST', '/channels/rename', { from: 'ada/notes', to: 'notes' })
    expect([nested.status, nested.body.error]).toEqual([
      409,
      {
        code: 'channel_granted',
        message: `${posts.id} at ada/notes/ and ${reads.id} at ada/ both decide ada/notes: only one can go with it`,
        hint: `Take ada/notes/ out of ${posts.id} or ada/ out of ${reads.id}, or close ada/notes/ to everyone.`,
      },
    ])
    expect(paths((await fresh.julian('GET', '/channels')).body.channels)).toEqual(['ada/notes', 'ops'])

    expect(await cans(board)).toEqual({ ...before, [named.id]: { 'taken/': ['read'] } })
    expect((await julian('GET', `/messages/${root.id}`)).body.message.channel).toBe('security')
    expect((await ada('GET', `/messages/${root.id}`)).status).toBe(404)
  })

  it("names no grant's ID to a caller who can't list the grants", async () => {
    const { board } = await closed()
    // It manages the channel and the path it's renaming to, and can't list the board's grants.
    const { grant: theirs } = await board.createGrant({ principals: [{ kind: 'github', repository: 'acme/web' }], can: { 'security/': 'all', kept: 'all' } })
    const widget = caller(board.fetch, await workflowToken())
    expect((await widget('GET', '/grants')).status).toBe(403)
    const refused = await widget('POST', '/channels/rename', { from: 'security', to: 'kept' })
    expect([refused.status, refused.body.error]).toEqual([
      409,
      { code: 'channel_granted', message: 'a grant names kept already, and would decide security there', hint: 'Take kept out of that grant, or rename security to another path.' },
    ])
    expect(JSON.stringify(refused.body)).not.toContain(theirs.id)
  })

  it("needs manage wherever a grant's line would change, not only at the two paths", async () => {
    const { board, julian, root } = await closed()
    // Let in to the channel by a line for it alone: it manages `security`, and nothing under it.
    await board.createGrant({ principals: [{ kind: 'github', repository: 'acme/web' }], can: { '*': 'all', security: 'all' } })
    const widget = caller(board.fetch, await workflowToken())
    expect((await widget('GET', `/messages/${root.id}`)).status).toBe(200)
    const before = await cans(board)
    const refused = await widget('POST', '/channels/rename', { from: 'security', to: 'vault' })
    expect([refused.status, refused.body.error.code]).toEqual([403, 'forbidden'])
    expect(await cans(board)).toEqual(before)
    expect((await julian('GET', `/messages/${root.id}`)).body.message.channel).toBe('security')
    // Whoever manages the subtree renames it.
    expect((await julian('POST', '/channels/rename', { from: 'security', to: 'vault' })).status).toBe(200)
  })

  it("carries no grant's line over a spot whoever renames can't manage, as they couldn't write it there themselves", async () => {
    const board = testBoard()
    const julian = caller(board.fetch, await personToken())
    const ada = caller(board.fetch, await personToken('u_ada'))
    // Ada manages grants everywhere but under `dest/private/`, and lets a repository of hers manage `src/`.
    await board.createGrant({ principals: [{ kind: 'user', userId: 'u_ada' }], can: { 'dest/private/': [] } })
    const theirs = { principals: [{ kind: 'github', repository: 'acme/web' }] }
    expect((await ada('POST', '/grants', { ...theirs, can: { 'src/': 'all' } })).status).toBe(200)
    const root = (await ada('POST', '/messages', { channel: 'src', text: 'the plan' })).body.message
    // She can't write that line at `dest/`, which reaches where she can't manage: a rename that would is refused alike.
    expect((await ada('POST', '/grants', { ...theirs, can: { 'dest/': 'all' } })).status).toBe(403)
    const before = await cans(board)
    const refused = await ada('POST', '/channels/rename', { from: 'src', to: 'dest' })
    expect([refused.status, refused.body.error.code]).toEqual([403, 'forbidden'])
    expect(await cans(board)).toEqual(before)
    expect((await ada('GET', `/messages/${root.id}`)).body.message.channel).toBe('src')
    // Where nothing under the new path is out of her reach, she renames it. And Julian, whom nothing limits, renames it there.
    expect((await ada('POST', '/channels/rename', { from: 'src', to: 'elsewhere' })).status).toBe(200)
    expect((await julian('POST', '/channels/rename', { from: 'elsewhere', to: 'dest' })).status).toBe(200)
  })

  /**
   * `closed()`, on a store where `write` runs just before a rename's own write lands, each time
   * or only the first: between the rename's look at the board and its grants, and its move.
   */
  async function closedWith(write: (board: ReturnType<typeof testBoard>) => Promise<unknown>, { once = true } = {}) {
    const store = memory()
    const state = { ran: 0 }
    const between = async (events: readonly { type: string }[]) => {
      if (!events.some((event) => event.type === 'channel.renamed') || (once && state.ran > 0)) return
      state.ran += 1
      await write(board)
    }
    // A rename is one write: to the board's log alone, or to it and the grants' together.
    const append = store.log.append.bind(store.log)
    store.log.append = async (session, events, options) => {
      await between(events)
      return append(session, events, options)
    }
    const together = store.log.appendTogether!.bind(store.log)
    store.log.appendTogether = async (writes) => {
      await between(writes.flatMap(({ events }) => events))
      return together(writes)
    }
    const board = testBoard({ store })
    const julian = caller(board.fetch, await personToken())
    const ada = caller(board.fetch, await personToken('u_ada'))
    const { grant: mine } = await board.createGrant({ principals: [{ kind: 'user', userId: 'u_julian' }], can: { 'security/': 'all' } })
    const { grant: lock } = await board.createGrant({ principals: [{ kind: 'everyone' }], can: { 'security/': [] } })
    const root = (await julian('POST', '/messages', { channel: 'security', text: 'the key is hunter2' })).body.message
    return { board, julian, ada, mine, lock, root, state }
  }

  it("moves the channel and its lines in one write: no line is written ahead of it, and none is left behind", async () => {
    let lines: unknown[] = []
    const { board, julian, mine, lock } = await closedWith(async (board) => {
      const now = await cans(board)
      lines = [now[mine.id], now[lock.id]]
    })
    expect((await julian('POST', '/channels/rename', { from: 'security', to: 'vault' })).status).toBe(200)
    // Until the channel moved, its grants were as they were. Then it's closed where it is, and nowhere else.
    expect(lines).toEqual([{ 'security/': 'all' }, { 'security/': [] }])
    const now = await cans(board)
    expect([now[mine.id], now[lock.id]]).toEqual([{ 'vault/': 'all' }, { 'vault/': [] }])
  })

  it('decides again on a grant written between its look and its move: one that shuts the renamer out of a spot under it refuses the rename', async () => {
    const shutOut = { principals: [{ kind: 'user' as const, userId: 'u_julian' }], can: { 'security/audit/': [] } }
    const { board, julian, ada, mine, lock, root, state } = await closedWith((board) => board.createGrant(shutOut))
    const refused = await julian('POST', '/channels/rename', { from: 'security', to: 'vault' })
    expect(state.ran).toBe(1)
    // The lines reach a spot that's no longer his to change, so nothing moves: no channel, and no line.
    expect([refused.status, refused.body.error.code]).toEqual([403, 'forbidden'])
    const now = await cans(board)
    expect([now[mine.id], now[lock.id]]).toEqual([{ 'security/': 'all' }, { 'security/': [] }])
    expect((await julian('GET', `/messages/${root.id}`)).body.message.channel).toBe('security')
    expect((await ada('GET', `/messages/${root.id}`)).status).toBe(404)
  })

  it('refuses, with no line written, when a channel is made under the new path between its look and its move', async () => {
    const { board, julian, ada, mine, lock, root, state } = await closedWith((board) => board.post('vault/x', 'made in between'))
    const refused = await julian('POST', '/channels/rename', { from: 'security', to: 'vault' })
    expect(state.ran).toBe(1)
    expect([refused.status, refused.body.error.code]).toEqual([409, 'channel_granted'])
    // The channel made in between is as open as it was made, and the one that didn't move as closed.
    expect((await ada('GET', '/threads?channel=vault/x')).body.threads).toHaveLength(1)
    expect((await ada('GET', `/messages/${root.id}`)).status).toBe(404)
    const now = await cans(board)
    expect([now[mine.id], now[lock.id]]).toEqual([{ 'security/': 'all' }, { 'security/': [] }])
  })

  it('says to try again when the board keeps changing under it, with no line written', async () => {
    // Something lands before each try, so none of them does.
    const { board, julian, ada, mine, lock, root, state } = await closedWith((board) => board.post('ops', 'busy'), { once: false })
    const refused = await julian('POST', '/channels/rename', { from: 'security', to: 'vault' })
    expect(state.ran).toBeGreaterThan(1)
    expect([refused.status, refused.body.error.code]).toEqual([503, 'unavailable'])
    const now = await cans(board)
    expect([now[mine.id], now[lock.id]]).toEqual([{ 'security/': 'all' }, { 'security/': [] }])
    expect((await ada('GET', `/messages/${root.id}`)).status).toBe(404)
    expect((await julian('GET', `/messages/${root.id}`)).body.message.channel).toBe('security')
  })

  it('closes only the path of the rename that won, of several asked at once', async () => {
    const { board, julian, ada, mine, lock, root } = await closed()
    const answers = await Promise.all(['a', 'b', 'c'].map((to) => julian('POST', '/channels/rename', { from: 'security', to })))
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 404, 404])
    const { path } = answers.find((answer) => answer.status === 200)!.body.channel
    const now = await cans(board)
    expect([now[mine.id], now[lock.id]]).toEqual([{ [`${path}/`]: 'all' }, { [`${path}/`]: [] }])
    expect((await ada('GET', `/messages/${root.id}`)).status).toBe(404)
    // The paths that lost are as open as before.
    for (const to of ['a', 'b', 'c'].filter((to) => to !== path)) expect((await ada('POST', '/channels', { path: to })).status).toBe(201)
  })

  it('keeps a private channel closed when the same rename lands between its look and its move', async () => {
    // The rename in between runs inside the first one's call, as a consumer's write does in the request that woke it: it lands for itself alone.
    const { board, julian, ada, mine, lock, root, state } = await closedWith((board) => board.renameChannel('security', 'vault'))
    // The lock names a second path, so it stays a grant whichever of its lines goes.
    await board.updateGrant(lock.id, { can: { 'security/': [], 'elsewhere/': [] } })
    const lost = await julian('POST', '/channels/rename', { from: 'security', to: 'vault' })
    expect(state.ran).toBe(1)
    // The one in between moved it: this one finds no channel to rename, and changes no line.
    expect([lost.status, lost.body.error.code]).toEqual([404, 'channel_not_found'])
    const now = await cans(board)
    expect([now[mine.id], now[lock.id]]).toEqual([{ 'vault/': 'all' }, { 'vault/': [], 'elsewhere/': [] }])
    expect((await ada('GET', `/messages/${root.id}`)).status).toBe(404)
    expect((await julian('GET', `/messages/${root.id}`)).body.message.channel).toBe('vault')
  })

  it('keeps a thread whole when replies are written as its channel is renamed', async () => {
    const { julian, root } = await seeded()
    // A reply that read its thread before the rename landed still names the old path when it lands after.
    const [renamed, ...replies] = await Promise.all([
      julian('POST', '/channels/rename', { from: 'ada/notes', to: 'channels/notes' }),
      ...Array.from({ length: 12 }, (_, n) => julian('POST', '/messages', { re: root.id, text: `reply ${n}` })),
    ])
    expect(replies.map((reply) => reply.status)).toEqual(replies.map(() => 201))
    // The rename lands only while nothing else does: on a busy board it may be told to try again.
    if (renamed.status !== 200) expect((await julian('POST', '/channels/rename', { from: 'ada/notes', to: 'channels/notes' })).status).toBe(200)
    const thread = (await julian('GET', `/messages/${root.id}`)).body
    expect(new Set([thread.message, ...thread.replies].map((message: { channel: string }) => message.channel))).toEqual(new Set(['channels/notes']))
    expect(thread.replies).toHaveLength(13)
    // One channel holds them all: none is counted under the path it left.
    const last = Math.max(...thread.replies.map((reply: { id: string }) => Number(reply.id)))
    expect((await julian('GET', '/channels')).body.channels).toEqual([
      { path: 'channels/notes', lastIndex: last, messages: 14, threads: 1 },
      { path: 'ops', lastIndex: 0, messages: 0, threads: 0 },
    ])
    expect((await julian('GET', '/threads?channel=ada/')).body.threads).toEqual([])
  })

  it('tells the feed, and shows what came before it by the path the channel has now', async () => {
    const { board, julian, root, reply } = await seeded()
    await board.createGrant({ principals: [{ kind: 'github', repository: 'acme/web' }], can: { 'ada/': ['read'], 'channels/': ['read'] } })
    const widget = caller(board.fetch, await workflowToken())
    const before = (await widget('GET', '/events?after=0&all=1')).body
    expect(before.events.map((event: { type: string; message: { channel: string } }) => [event.type, event.message.channel])).toEqual([['message.posted', 'ada/notes'], ['message.posted', 'ada/notes']])

    await julian('POST', '/channels/rename', { from: 'ada/notes', to: 'channels/notes' })
    // From where it had read to: the rename, to a reader of both paths.
    const since = (await widget('GET', `/events?after=${before.cursor}&all=1`)).body.events
    expect(since.map((event: { type: string; payload: unknown }) => [event.type, event.payload])).toEqual([
      ['channel.renamed', { from: 'ada/notes', to: 'channels/notes', by: expect.objectContaining({ actor: expect.any(String) }) }],
    ])
    // From the start: each post in the channel it's in now, by its message and by its payload.
    const replayed = (await widget('GET', '/events?after=0&all=1')).body.events.filter((event: { type: string }) => event.type === 'message.posted')
    expect(replayed.map((event: { payload: { channel: string }; message: { id: string; channel: string } }) => [event.message.id, event.message.channel, event.payload.channel])).toEqual([
      [root.id, 'channels/notes', 'channels/notes'],
      [reply.id, 'channels/notes', 'channels/notes'],
    ])
    // What happens to a message after it says the new path too.
    await julian('POST', `/messages/${reply.id}/reactions`, { emoji: 'eyes' })
    const reacted = (await widget('GET', '/events?after=0')).body.events.at(-1)
    expect([reacted.type, reacted.message.channel]).toEqual(['reaction.added', 'channels/notes'])
  })

  it("shows nothing of a channel to a caller that read its old path and can't read its new one", async () => {
    const { board, julian, root } = await seeded()
    // It reads every channel but those under `channels/`: no line names the folder the channel leaves, so none is copied.
    await board.createGrant({ principals: [{ kind: 'github', repository: 'acme/web' }], can: { '*': ['read'], 'channels/': [] } })
    const widget = caller(board.fetch, await workflowToken())
    expect((await widget('GET', '/events?after=0&all=1')).body.events).toHaveLength(2)
    await julian('POST', '/channels/rename', { from: 'ada/notes', to: 'channels/notes' })
    await julian('POST', '/messages', { re: root.id, text: 'said after the move' })
    // Not what was posted while it could read, not the rename, and not what's posted since.
    expect((await widget('GET', '/events?after=0&all=1')).body.events).toEqual([])
    expect((await widget('GET', '/events?last=10&all=1')).body.events).toEqual([])
    expect((await widget('GET', '/threads')).body.threads).toEqual([])
  })

  it('shows and cancels a schedule that replies by where its thread is now, and one that starts threads by its path', async () => {
    const board = testBoard({ scheduler: fakeQueue().scheduler })
    const julian = caller(board.fetch, await personToken())
    const root = (await julian('POST', '/messages', { channel: 'ada/notes', text: 'the plan' })).body.message
    const replying = (await julian('POST', '/schedules', { re: root.id, text: 'is the plan done?', in: '1h' })).body.schedule
    const starting = (await julian('POST', '/schedules', { channel: 'ada/notes', text: 'weekly notes', in: '1h' })).body.schedule
    // One reads and manages every channel but those under the new path, the other only what's under it.
    await board.createGrant({ principals: [{ kind: 'github', repository: 'acme/web' }], can: { '*': ['read', 'manage'], 'channels/': [] } })
    await board.createGrant({ principals: [{ kind: 'github', repository: 'acme/api' }], can: { 'channels/': ['read', 'manage'] } })
    const old = caller(board.fetch, await workflowToken())
    const next = caller(board.fetch, await workflowToken({ repository: 'acme/api', repository_id: '654321', workflow_ref: 'acme/api/.github/workflows/deploy.yml@refs/heads/main' }))
    const listed = async (as: typeof julian, query = '') =>
      (await as('GET', `/schedules${query}`)).body.schedules.map((schedule: { id: string; channel: string; text: string }) => [schedule.id, schedule.channel, schedule.text])
    expect(await listed(old)).toEqual([[replying.id, 'ada/notes', 'is the plan done?'], [starting.id, 'ada/notes', 'weekly notes']])
    expect(await listed(next)).toEqual([])

    await julian('POST', '/channels/rename', { from: 'ada/notes', to: 'channels/notes' })
    // The reply went with its thread. The other names a path: it stays there, and its send makes a channel at it.
    expect(await listed(old)).toEqual([[starting.id, 'ada/notes', 'weekly notes']])
    expect(await listed(next)).toEqual([[replying.id, 'channels/notes', 'is the plan done?']])
    expect(await listed(julian, '?channel=channels/notes')).toEqual([[replying.id, 'channels/notes', 'is the plan done?']])
    expect(await listed(julian, '?channel=ada/notes')).toEqual([[starting.id, 'ada/notes', 'weekly notes']])
    expect((await next('GET', `/messages/${root.id}`)).body.schedules.map((schedule: { id: string; channel: string }) => [schedule.id, schedule.channel])).toEqual([[replying.id, 'channels/notes']])
    // Managing the old path cancels nothing in the thread, and doesn't say it's there. Managing the new one does.
    const refused = await old('POST', `/schedules/${replying.id}/cancel`)
    expect([refused.status, refused.body.error.code]).toEqual([404, 'schedule_not_found'])
    const canceled = await next('POST', `/schedules/${replying.id}/cancel`)
    expect([canceled.status, canceled.body.canceled, canceled.body.schedule.channel]).toEqual([200, true, 'channels/notes'])
    expect((await old('POST', `/schedules/${starting.id}/cancel`)).status).toBe(200)
  })

  /**
   * `closed()`, with a thread in `lobby` that anyone reads, as two instances of one board, as two
   * of a deployment's are: one log and one database, and each instance with its own tables over
   * it. What a rename made on one changed, the other learns only from what it reads. `stage` sets
   * up a moment on them: `read` and `during` hold the first instance's next read of its tables by
   * that method until `during` ran, `landed` runs in the first instance's next post, once it's on
   * the board and before it's answered, and while `behind` is pending no tables apply a rename.
   */
  async function closedTwice() {
    const shared = memory().log
    const db = sqliteDb(':memory:')
    type Read = 'message' | 'threads' | 'roots'
    const stage: { read?: Read | undefined; during?: () => Promise<unknown>; landed?: (() => Promise<unknown>) | undefined; behind?: Promise<void>; looking?: (() => Promise<unknown>) | undefined } = {}
    // The log both instances share. `stage.looking` runs once a call has read the grants, before its next read of the board: where it looks a channel up.
    let granted = false
    const log = new Proxy(shared, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target)
        if (typeof value !== 'function') return value
        if (key !== 'read') return value.bind(target)
        return async (session: string, ...rest: unknown[]) => {
          const { looking } = stage
          if (looking && granted && session === 'board\u001fboard') {
            stage.looking = undefined
            granted = false
            await looking()
          }
          const read = await value.call(target, session, ...rest)
          if (stage.looking && session === 'board-access\u001faccess') granted = true
          return read
        }
      },
    })
    const tables = (first: boolean): MessageTables => {
      const raw = sqlTables(db)
      const reading = <A extends unknown[], T>(name: Read, read: (...args: A) => Promise<T>) => async (...args: A) => {
        if (first && stage.read === name) {
          stage.read = undefined
          await stage.during!()
        }
        return read(...args)
      }
      type Applied = Parameters<MessageTables['apply']>[0]
      const applying = <T>(apply: (event: Applied) => Promise<T>) => async (event: Applied) => {
        if (event.type === 'channel.renamed') await stage.behind
        return apply(event)
      }
      return {
        ...raw,
        message: reading('message', raw.message),
        threads: reading('threads', raw.threads),
        roots: reading('roots', raw.roots),
        apply: applying(raw.apply),
        // What writes a post hands it to the tables itself, right after it landed.
        applyNext: applying(async (event) => {
          const applied = await raw.applyNext(event)
          const landed = first && event.type === 'message.posted' ? stage.landed : undefined
          stage.landed = landed ? undefined : stage.landed
          await landed?.()
          return applied
        }),
      }
    }
    const [here, there] = [true, false].map((first) => testBoard({ store: { log, tables: tables(first), close: async () => {} } })) as [ReturnType<typeof testBoard>, ReturnType<typeof testBoard>]
    const julian = caller(here.fetch, await personToken())
    const ada = caller(here.fetch, await personToken('u_ada'))
    const elsewhere = caller(there.fetch, await personToken())
    const { grant: lock } = await here.createGrant({ principals: [{ kind: 'everyone' }], can: { 'security/': [] } })
    await here.createGrant({ principals: [{ kind: 'user', userId: 'u_julian' }], can: { 'security/': 'all' } })
    const root = (await julian('POST', '/messages', { channel: 'security', text: 'the key is hunter2' })).body.message
    await julian('POST', '/messages', { channel: 'lobby', text: 'hello' })
    let moves = 0
    const path = () => (moves === 0 ? 'security' : `vault-${moves}`)
    /** Renames the channel to a path it never had, on the other instance, or on the first one. */
    const rename = async (on = elsewhere) => {
      const from = path()
      moves += 1
      expect((await on('POST', '/channels/rename', { from, to: path() })).status).toBe(200)
    }
    return { here, there, julian, ada, elsewhere, lock, root, stage, rename, path }
  }
  const texts = (thread: { message: { text: string }; replies: { text: string }[] }) => thread.replies.map((reply) => reply.text)
  const shown = (threads: { message: { text: string; channel: string } }[]) => threads.map(({ message }) => [message.text, message.channel]).sort()

  it('answers no caller by grants from before a rename its read came after', async () => {
    const { julian, ada, root, stage, rename, path } = await closedTwice()
    // Each caller's grants are read, then the channel is renamed elsewhere, and then its message is read: where
    // the channel is now, which the grants from before don't close.
    const after = async <T>(read: 'message' | 'threads', call: () => Promise<T>) => {
      stage.read = read
      stage.during = () => rename()
      const answered = await call()
      expect(stage.read).toBeUndefined()
      return answered
    }
    expect((await after('message', () => ada('GET', `/messages/${root.id}`))).status).toBe(404)
    expect((await after('message', () => ada('POST', '/messages', { re: root.id, text: 'let me in' }))).status).toBe(404)
    expect((await after('message', () => ada('POST', `/messages/${root.id}/reactions`, { emoji: 'eyes' }))).status).toBe(404)
    expect(shown((await after('threads', () => ada('GET', '/threads'))).body.threads)).toEqual([['hello', 'lobby']])
    // Whoever reads it under both names is answered, and writes once.
    expect((await after('message', () => julian('GET', `/messages/${root.id}`))).body.message).toMatchObject({ text: 'the key is hunter2', channel: path() })
    expect((await after('message', () => julian('POST', '/messages', { re: root.id, text: 'rotated' }))).status).toBe(201)
    // The channels he may read were listed before the rename, and their threads read after it: none is missed.
    expect(shown((await after('threads', () => julian('GET', '/threads'))).body.threads)).toEqual([['hello', 'lobby'], ['the key is hunter2', path()]])
    const thread = (await julian('GET', `/messages/${root.id}`)).body
    expect(texts(thread)).toEqual(['rotated'])
    expect(thread.message.reactions).toEqual({})
  })

  it('renames and makes no channel by grants from before a rename that put one at its path', async () => {
    const { here, julian, ada, elsewhere, root, stage } = await closedTwice()
    // Hers by name, under a path no channel has yet.
    await here.createGrant({ principals: [{ kind: 'user', userId: 'u_ada' }], can: { 'landing/child': 'all' } })
    // Her grants are read, then the private channel is renamed to `landing` elsewhere, and then the board looks up what she named.
    const after = async (change: () => Promise<{ status: number }>, call: () => Promise<{ status: number; body: { error?: { code: string } } }>) => {
      stage.looking = async () => expect((await change()).status).toBeLessThan(300)
      const answered = await call()
      expect(stage.looking).toBeUndefined()
      return [answered.status, answered.body.error?.code]
    }
    // Under `landing/child` her own grant would decide it, and no line of the grants would change.
    expect(await after(() => elsewhere('POST', '/channels/rename', { from: 'security', to: 'landing' }), () => ada('POST', '/channels/rename', { from: 'landing', to: 'landing/child' }))).toEqual([403, 'forbidden'])
    expect((await ada('GET', `/messages/${root.id}`)).status).toBe(404)
    expect((await julian('GET', `/messages/${root.id}`)).body.message.channel).toBe('landing')
    // Whether a channel is where it just went is said to no one it's closed to: not as a name that's taken, not as a channel that's there.
    const back = () => elsewhere('POST', '/channels/rename', { from: 'landing', to: 'security' })
    const again = () => elsewhere('POST', '/channels/rename', { from: 'security', to: 'landing' })
    expect((await back()).status).toBe(200)
    expect(await after(again, () => ada('POST', '/channels/rename', { from: 'lobby', to: 'landing' }))).toEqual([403, 'forbidden'])
    expect((await back()).status).toBe(200)
    expect(await after(again, () => ada('POST', '/channels', { path: 'landing' }))).toEqual([403, 'forbidden'])
    expect((await back()).status).toBe(200)
    expect(await after(again, () => ada('POST', '/channels', { path: 'landing/annex' }))).toEqual([403, 'forbidden'])
    expect((await julian('GET', '/channels')).body.channels.map((channel: { path: string }) => channel.path).sort()).toEqual(['landing', 'lobby'])
  })

  it('renames no channel to a path a grant closed to its caller meanwhile', async () => {
    const { here, julian, ada, stage } = await closedTwice()
    // Her grants are read, then `hall` is closed to everyone, and then she'd move the lobby there: a rename that changes no line of the grants.
    stage.looking = () => here.createGrant({ principals: [{ kind: 'everyone' }], can: { hall: [] } })
    const answered = await ada('POST', '/channels/rename', { from: 'lobby', to: 'hall' })
    expect([stage.looking, answered.status]).toEqual([undefined, 403])
    expect((await julian('GET', '/channels')).body.channels.map((channel: { path: string }) => channel.path).sort()).toEqual(['lobby', 'security'])
  })

  it('writes once a reply that landed just before its channel was renamed', async () => {
    const { julian, root, stage, rename, path } = await closedTwice()
    // The reply is on the board, and the rename lands on its instance before the reply is answered.
    let renamed = false
    stage.landed = async () => {
      await rename(julian)
      renamed = true
    }
    const replied = await julian('POST', '/messages', { re: root.id, text: 'rotated' })
    expect([renamed, replied.status, replied.body.message.text]).toEqual([true, 201, 'rotated'])
    const thread = (await julian('GET', `/messages/${root.id}`)).body
    expect(thread.replies.map((reply: { text: string; channel: string }) => [reply.text, reply.channel])).toEqual([['rotated', path()]])
  })

  /** Renames `lobby` away and the private channel to its path, on the other instance. */
  const swapped = (elsewhere: ReturnType<typeof caller>) => async () => {
    expect((await elsewhere('POST', '/channels/rename', { from: 'lobby', to: 'hall' })).status).toBe(200)
    expect((await elsewhere('POST', '/channels/rename', { from: 'security', to: 'lobby' })).status).toBe(200)
  }

  it('lists nothing of a private channel renamed to a path the caller read, between listing her channels and reading them', async () => {
    const { ada, elsewhere, stage } = await closedTwice()
    stage.read = 'threads'
    stage.during = swapped(elsewhere)
    expect(shown((await ada('GET', '/threads')).body.threads)).toEqual([['hello', 'hall']])
    expect(stage.read).toBeUndefined()
  })

  it('claims no task of a private channel renamed to a path the caller labels in, between listing her channels and reading their tasks', async () => {
    const { julian, ada, elsewhere, stage } = await closedTwice()
    expect((await julian('POST', '/tasks', { channel: 'security', text: 'rotate the key' })).status).toBe(201)
    stage.read = 'roots'
    stage.during = swapped(elsewhere)
    const claimed = await ada('POST', '/tasks/claim', { channel: 'lobby', from: ['vercel:user:u_julian'] })
    expect(stage.read).toBeUndefined()
    expect([claimed.status, claimed.body.task]).toEqual([403, undefined])
    expect((await julian('GET', '/tasks?state=ready')).body.tasks.map((task: { message: { text: string; channel: string } }) => [task.message.text, task.message.channel])).toEqual([['rotate the key', 'lobby']])
    // With no rename under it, she takes what she may: a task of his, where she labels.
    expect((await julian('POST', '/tasks', { channel: 'hall', text: 'water the plants' })).status).toBe(201)
    expect((await ada('POST', '/tasks/claim', { channel: 'hall', from: ['vercel:user:u_julian'] })).body.task.text).toBe('water the plants')
  })

  it('reads no message at the path its channel left, where the tables are behind the rename', async () => {
    const { there, julian, ada, elsewhere, lock, root, stage } = await closedTwice()
    // The instance's tables have followed the whole log once: a read by ID waits for nothing more.
    expect((await ada('GET', `/messages/${root.id}`)).status).toBe(404)
    let apply!: () => void
    stage.behind = new Promise((resolve) => (apply = resolve))
    // The rename is in the log, the grants' lines with it, and no tables have applied it: `security` is closed to no one now.
    const renaming = elsewhere('POST', '/channels/rename', { from: 'security', to: 'vault' })
    await vi.waitFor(async () => expect((await cans(there))[lock.id]).toEqual({ 'vault/': [] }))
    const reads = [ada('GET', `/messages/${root.id}`), ada('GET', '/threads?channel=security'), ada('GET', '/events?after=0&all=1'), julian('GET', `/messages/${root.id}`)]
    setTimeout(apply, 50)
    const [message, threads, events, his] = await Promise.all(reads)
    expect([message!.status, threads!.body.threads, events!.body.events.map((event: { payload: { text: string } }) => event.payload.text)]).toEqual([404, [], ['hello']])
    expect(his!.body.message).toMatchObject({ text: 'the key is hunter2', channel: 'vault' })
    expect((await renaming).status).toBe(200)
  })

  it('shows a feed that waits nothing of a private channel renamed meanwhile, and its readers all of it', async () => {
    const { julian, ada, elsewhere, rename, path } = await closedTwice()
    const head = (await julian('GET', '/events?all=1')).body.cursor
    const started = Date.now()
    const waiting = [ada, julian].map((who) => who('GET', `/events?after=${head}&all=1&wait=20`))
    // Both wait with the grants they came with, which close `security` and no other path.
    await new Promise((resolve) => setTimeout(resolve, 50))
    await rename()
    // A new thread there: nothing of it was on the board before, so only the rename says where it is.
    await elsewhere('POST', '/messages', { channel: path(), text: 'the new key is hunter3' })
    const [hers, his] = await Promise.all(waiting)
    // Each was read again with what its caller may read now, and answered then: neither waited on.
    expect(Date.now() - started).toBeLessThan(10_000)
    expect(hers!.body.events).toEqual([])
    expect((await ada('GET', `/events?after=${hers!.body.cursor}&all=1`)).body.events).toEqual([])
    // He is told of both, in that answer or the next.
    const told = [...his!.body.events, ...(await julian('GET', `/events?after=${his!.body.cursor}&all=1`)).body.events]
    expect(told.map((event: { type: string; payload: { to?: string; text?: string } }) => [event.type, event.payload.to ?? event.payload.text])).toEqual([
      ['channel.renamed', path()],
      ['message.posted', 'the new key is hunter3'],
    ])
  })

  it('renames once, however many ask at the same time', async () => {
    const { julian } = await seeded()
    const answers = await Promise.all(['a', 'b', 'c'].map((to) => julian('POST', '/channels/rename', { from: 'ada/notes', to })))
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 404, 404])
    const renamed = (await julian('GET', '/events?after=0&all=1')).body.events.filter((event: { type: string }) => event.type === 'channel.renamed')
    expect(renamed).toHaveLength(1)
    expect(paths((await julian('GET', '/channels')).body.channels)).toEqual([renamed[0].payload.to, 'ops'])
  })
})
