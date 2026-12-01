import { expect, it, vi } from 'vitest'
import { oidcTokens } from '../src/access/index.ts'
import { IdentitySnapshot, local } from '../src/backend-local/index.ts'
import { slack } from '../src/sync/slack.ts'
import { channels } from '../src/sync/fn.ts'
import { mentionsMe } from '../src/contract/mentions.ts'
import { board, BOARD_URL, caller, personToken, testAuth, testLocal } from './harness.ts'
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
  return { backend, platform, ada, scoped, pat, intake }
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
      { id: SOURCE, canonicalId: ADA }, { id: ADA, aliases: ['source-ada'], mentionId: SOURCE },
    ])
    expect((await ada('GET', '/actors')).body.actors.map(({ id }: { id: string }) => id)).toEqual([ADA, 'vercel:user:pat'])
    expect((await scoped('GET', `/actors?id=${ADA}&id=${SOURCE}`)).body.actors).toMatchObject([{ id: SOURCE, name: 'source-ada' }])
    const post = await pat('POST', '/messages', { channel: 'public', text: 'thanks @source-ada', noSync: true })
    const text = `thanks @[${SOURCE}]`
    expect(post.body.message.text).toBe(text)
    expect((await scoped('GET', `/messages/${post.body.message.id}`)).body.message.text).toBe(text)
    expect((await ada('GET', '/threads?mentions=me')).body.threads).toMatchObject([{ message: { id: post.body.message.id } }])
    expect((await scoped('GET', '/threads?mentions=me')).body.threads).toEqual([])
    snapshot = new IdentitySnapshot([])
    expect((await ada('GET', '/tasks?by=me')).body.tasks).toEqual([])
    expect((await ada('GET', '/threads?mentions=me')).body.threads).toEqual([])
    expect((await ada('GET', '/threads?by=source-ada')).body.threads).toMatchObject([{ message: { id: source.id, author: source.author } }])
    expect((await ada('GET', `/messages/${source.id}`)).body.message.author.canonicalId).toBeUndefined()
  } finally {
    await backend.close()
  }
})

it('uses source views and leaves known handles literal during a resolver outage', async () => {
  let unavailable = false
  const { backend, ada, pat } = await open(async () => {
    if (unavailable) throw new Error('directory unavailable')
    return new IdentitySnapshot([PERSON])
  })
  try {
    await ada('POST', '/messages', { channel: 'public', text: 'introduce Ada', noSync: true })
    unavailable = true
    const post = await pat('POST', '/messages', { channel: 'public', text: 'ask @ada', id: 'outage', noSync: true })
    expect(post.status).toBe(201)
    expect(post.body.message).toMatchObject({ text: 'ask @ada', author: { name: 'pat' } })
    const { messages } = (await ada('GET', '/messages?channel=public')).body
    expect(messages[0].author.canonicalId).toBeUndefined()
    expect((await ada('GET', '/events?after=0')).body.events).toContainEqual(expect.objectContaining({ message: expect.objectContaining({ text: 'ask @ada' }) }))
  } finally {
    await backend.close()
  }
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
