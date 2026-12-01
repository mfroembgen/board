import { expect, it, vi } from 'vitest'
import { oidcTokens } from '../src/access/index.ts'
import { IdentitySnapshot, local } from '../src/backend-local/index.ts'
import { slack } from '../src/sync/slack.ts'
import { channels } from '../src/sync/fn.ts'
import { mentionsMe } from '../src/contract/mentions.ts'
import { board, BOARD_URL, caller, deploymentToken, personToken, testAuth, testLocal } from './harness.ts'
import { fakePlatform } from './sync-fixtures.ts'

const ADA = 'vercel:user:ada'
const SOURCE = 'slack:user:U_ADA'
const PERSON = { actor: { id: ADA, handle: 'ada', name: 'Ada Rivera', avatar: null }, accounts: [{ id: SOURCE }] }

async function open(identities?: () => IdentitySnapshot | Promise<IdentitySnapshot>) {
  const platform = fakePlatform('slack')
  const backend = local({ memory: true, identities })
  const team = board({
    backend,
    url: BOARD_URL,
    authenticate: oidcTokens({ ...testAuth, local: testLocal }),
    sync: { slack: slack({ adapter: platform.adapter }, channels({ C1: 'public', C2: 'private' })) },
  })
  const fetch = (request: Request) => team.fetch(request)
  const token = await personToken('ada')
  const ada = caller(fetch, token)
  const scoped = caller(fetch, token, { 'x-board-can': 'public=read,post' })
  const pat = caller(fetch, await personToken('pat'))
  const intake = async (text: string, id = '100', user = 'U_ADA', name = 'source-ada') => {
    await fetch(new Request(`${BOARD_URL}/webhooks/slack`, {
      method: 'POST', body: JSON.stringify({ type: 'message', threadId: `slack:C1:${id}`, id, text, user, name }),
    }))
  }
  return { backend, platform, ada, scoped, pat, intake, fetch }
}

it('projects source authors, tasks, the directory, and filters without changing shared text or ownership', async () => {
  let snapshot = new IdentitySnapshot([PERSON])
  const { backend, ada, scoped, pat, intake } = await open(() => snapshot)
  try {
    await intake('an imported task')
    const source = await vi.waitFor(async () => {
      const page = await scoped('GET', '/messages?channel=public')
      expect(page.body.messages).toHaveLength(1)
      return page.body.messages[0]
    })
    expect((await pat('POST', '/tasks', { re: source.id })).body.task.author.canonicalId).toBe(ADA)
    const { tasks } = (await ada('GET', '/tasks?by=me')).body
    expect(tasks).toMatchObject([{ message: { id: source.id, author: { canonicalId: ADA } } }])
    expect((await scoped('GET', '/tasks?by=me')).body.tasks).toEqual([])
    expect((await scoped('GET', '/tasks')).body.tasks).toMatchObject([{ message: { author: source.author } }])
    expect((await ada('GET', '/threads?by=ada')).body.threads).toMatchObject([{ message: { id: source.id, by: source.by, author: { canonicalId: ADA, name: 'Ada Rivera' } } }])
    expect((await ada('POST', `/messages/${source.id}/edit`, { text: 'changed' })).status).toBe(403)
    expect((await ada('GET', `/actors?id=${ADA}&id=${SOURCE}`)).body.actors).toMatchObject([
      { id: SOURCE, canonicalId: ADA }, { id: ADA, aliases: ['source-ada'] },
    ])
    expect((await ada('GET', '/actors')).body.actors.map(({ id }: { id: string }) => id)).toEqual([ADA, 'vercel:user:pat'])
    expect((await scoped('GET', `/actors?id=${ADA}&id=${SOURCE}`)).body.actors).toMatchObject([{ id: SOURCE, name: 'source-ada' }])
    const post = await pat('POST', '/messages', { channel: 'public', text: 'thanks @source-ada', noSync: true })
    const text = `thanks @[${SOURCE}]`
    expect(post.body.message.text).toBe(text)
    expect((await scoped('GET', `/messages/${post.body.message.id}`)).body.message.text).toBe(text)
    expect((await ada('GET', '/threads?mentions=me')).body.threads).toMatchObject([{ message: { id: post.body.message.id } }])
    expect((await scoped('GET', '/threads?mentions=me')).body.threads).toEqual([])
    const linked = (await ada('GET', `/messages/${source.id}`)).body.message
    expect(linked.author.canonicalId).toBe(ADA)
    expect(source).not.toHaveProperty('identityAsOf')
    snapshot = new IdentitySnapshot([])
    expect((await ada('GET', '/tasks?by=me')).body.tasks).toEqual([])
    expect((await ada('GET', '/threads?mentions=me')).body.threads).toEqual([])
    expect((await ada('GET', '/threads?by=source-ada')).body.threads).toMatchObject([{ message: { id: source.id, author: source.author } }])
    const unlinked = (await ada('GET', `/messages/${source.id}`)).body.message
    expect(unlinked.author.canonicalId).toBeUndefined()
    expect(unlinked.version).toBe(linked.version)
    expect(unlinked.identityAsOf).toBeGreaterThan(linked.identityAsOf)
  } finally {
    await backend.close()
  }
})

it('settles and delivers the same text during a resolver outage as with linking disabled', async () => {
  async function send(identities?: () => IdentitySnapshot) {
    const { backend, platform, ada, pat, intake } = await open(identities)
    try {
      await intake('an imported thread')
      const root = await vi.waitFor(async () => {
        const { messages } = (await ada('GET', '/messages?channel=public')).body
        expect(messages).toHaveLength(1)
        return messages[0]
      })
      const post = await pat('POST', '/messages', { re: root.id, text: 'ask @source-ada' })
      expect(post.status).toBe(201)
      await vi.waitFor(() => expect(platform.posts).toHaveLength(1))
      const read = await ada('GET', `/messages/${post.body.message.id}`)
      return { text: read.body.replies[0].text, outbound: platform.posts[0]?.text }
    } finally {
      await backend.close()
    }
  }

  const disabled = await send()
  expect(disabled.text).toBe(`ask @[${SOURCE}]`)
  expect(disabled.outbound).toContain('ask <@U_ADA>')
  expect(await send(() => { throw new Error('directory unavailable') })).toEqual(disabled)
})

it('changes only the board notification for a linked source mention', async () => {
  for (const identities of [undefined, () => new IdentitySnapshot([PERSON])]) {
    const { backend, platform, ada, pat, intake } = await open(identities)
    try {
      await intake('import @someone exactly as written')
      const imported = await vi.waitFor(async () => {
        const page = await ada('GET', '/messages?channel=public')
        expect(page.body.messages).toHaveLength(1)
        return page.body.messages[0]
      })
      expect(imported.text).toBe('import @someone exactly as written')
      const post = await pat('POST', '/messages', { re: imported.id, text: 'ask @source-ada' })
      expect(post.body.message.text).toBe(`ask @[${SOURCE}]`)
      await vi.waitFor(() => expect(platform.posts.some(({ text }) => text.includes('ask <@U_ADA>'))).toBe(true))
      const page = await ada('GET', '/events?after=0')
      const event = page.body.events.find((event: { message?: { id: string } }) => event.message?.id === post.body.message.id)
      expect(event.mentionsViewer ?? mentionsMe(event.message.text, { id: ADA, handle: 'ada' })).toBe(!!identities)
      if (!identities) expect(event).not.toHaveProperty('mentionsViewer')
    } finally {
      await backend.close()
    }
  }
})

it('matches a linked source before the board has seen it when a poll begins', async () => {
  const resolve = vi.fn(() => new IdentitySnapshot([PERSON]))
  const { backend, ada, intake } = await open(resolve)
  try {
    const poll = ada('GET', '/events?after=0&by=me&wait=2')
    await vi.waitFor(() => expect(resolve).toHaveBeenCalled())
    await intake('first post')
    expect((await poll).body.events).toContainEqual(expect.objectContaining({
      type: 'message.posted',
      message: expect.objectContaining({ text: 'first post', author: expect.objectContaining({ canonicalId: ADA }) }),
    }))
  } finally {
    await backend.close()
  }
})

it('uses the link state after a long poll wakes', async () => {
  let snapshot = new IdentitySnapshot([PERSON])
  const resolve = vi.fn(() => snapshot)
  const { backend, ada, pat, intake } = await open(resolve)
  try {
    await intake('before waiting')
    const { cursor, events } = await vi.waitFor(async () => {
      const { body } = await ada('GET', '/events?after=0')
      expect(body.events).toContainEqual(expect.objectContaining({ message: expect.objectContaining({ text: 'before waiting' }) }))
      return body
    })
    expect(events[0].message.author.canonicalId).toBe(ADA)
    resolve.mockClear()
    const projected = ada('GET', `/events?after=${cursor}&wait=2`)
    const filtered = ada('GET', `/events?after=${cursor}&by=me&wait=2`)
    const notified = ada('GET', `/events?after=${cursor}&text=ask&wait=2`)
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(3))
    snapshot = new IdentitySnapshot([])
    await intake('after revocation', '101')
    const page = await projected
    expect(page.body.events[0].message.author).toMatchObject({ name: 'source-ada' })
    expect(page.body.events[0].message.author).not.toHaveProperty('canonicalId')
    const post = await pat('POST', '/messages', { channel: 'public', text: `ask @[${SOURCE}]`, noSync: true })
    expect(post.status).toBe(201)
    const notification = (await notified).body.events[0]
    expect(notification.message.id).toBe(post.body.message.id)
    expect(notification).not.toHaveProperty('mentionsViewer')
    expect((await filtered).body.events).toEqual([])
  } finally {
    await backend.close()
  }
}, 7000)

it('uses the confirmed username for notifications without waiting for the former owner to post', async () => {
  let snapshot = new IdentitySnapshot([PERSON])
  const { backend, ada, pat, intake } = await open(() => snapshot)
  try {
    await intake('Ada posted', '100', 'U_ADA', 'old-ada')
    const { cursor } = await vi.waitFor(async () => {
      const { body } = await ada('GET', '/events?after=0')
      expect(body.events).toContainEqual(expect.objectContaining({ message: expect.objectContaining({ text: 'Ada posted' }) }))
      return body
    })
    const account = { id: SOURCE, handle: 'new-ada' }
    snapshot = new IdentitySnapshot([{ ...PERSON, accounts: [account] }])
    await intake('ask @old-ada', '101', 'U_PAT', 'pat')
    await intake('ask @new-ada', '102', 'U_PAT', 'pat')
    expect((await pat('POST', '/messages', { channel: 'public', text: `ask @[${SOURCE}]`, noSync: true })).status).toBe(201)
    const events = await vi.waitFor(async () => {
      const { body } = await ada('GET', `/events?after=${cursor}`)
      const posts = body.events.filter((event: { type: string }) => event.type === 'message.posted')
      expect(posts).toHaveLength(3)
      return new Map(posts.map((event: { message: { text: string }; mentionsViewer: boolean }) => [event.message.text, event.mentionsViewer]))
    })
    expect(events).toEqual(new Map([['ask @old-ada', false], ['ask @new-ada', true], [`ask @[${SOURCE}]`, true]]))
  } finally {
    await backend.close()
  }
})


it('uses source views while an HTTP sync is registered', async () => {
  const { backend, ada, fetch, intake } = await open(() => new IdentitySnapshot([PERSON]))
  try {
    await intake('an imported thread')
    const root = await vi.waitFor(async () => {
      const { messages } = (await ada('GET', '/messages?channel=public')).body
      expect(messages).toHaveLength(1)
      return messages[0]
    })
    expect(root.author.canonicalId).toBe(ADA)
    const sync = caller(fetch, await deploymentToken())
    expect((await sync('POST', '/watchers', { watch: {}, sync: [{ key: 'remote', platform: 'slack' }] })).status).toBe(200)
    const read = await ada('GET', `/messages/${root.id}`)
    expect(read.body.message.author).toMatchObject({ name: 'source-ada' })
    expect(read.body.message.author).not.toHaveProperty('canonicalId')
    expect((await ada('GET', '/threads?by=me')).body.threads).toEqual([])
    expect((await sync('POST', '/watchers', { watch: {} })).status).toBe(200)
    expect((await ada('GET', `/messages/${root.id}`)).body.message.author.canonicalId).toBe(ADA)
  } finally {
    await backend.close()
  }
})
