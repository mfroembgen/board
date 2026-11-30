import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { oidcTokens } from '../src/access/index.ts'
import { IdentitySnapshot, local, type LinkedAccount } from '../src/backend-local/index.ts'
import { slack } from '../src/sync/slack.ts'
import { channels } from '../src/sync/fn.ts'
import { board, BOARD_URL, caller, personToken, testAuth, testLocal } from './harness.ts'
import { fakePlatform } from './sync-fixtures.ts'

it('projects old imports and routes exact mentions without granting ownership', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'board-identities-'))
  const id = 'vercel:user:ada'
  const alias = 'slack:user:U_ADA'
  const platform = fakePlatform('slack')
  let snapshot = new IdentitySnapshot([])
  let unavailable = false
  const launch = (linked: boolean) => {
    const identities = () => {
      if (unavailable) throw new Error('directory unavailable')
      return snapshot
    }
    const backend = local({ dir, ...(linked ? { identities } : {}) })
    const team = board({
      backend,
      url: BOARD_URL,
      authenticate: oidcTokens({ ...testAuth, local: testLocal }),
      sync: { slack: slack({ adapter: platform.adapter }, channels({ C1: 'public', C2: 'private' })) },
    })
    return { team, backend }
  }
  let hosted = launch(false)
  const ada = caller((request) => hosted.team.fetch(request), await personToken('ada'))
  const fetch = (request: Request) => hosted.team.fetch(request)
  const patToken = await personToken('pat')
  const pat = caller(fetch, patToken)
  const scoped = caller(fetch, patToken, { 'x-board-can': 'public=read,post' })
  const intake = (threadId: string, id: string, text: string, user: string, name: string) => hosted.team.fetch(new Request(`${BOARD_URL}/webhooks/slack`, {
    method: 'POST', body: JSON.stringify({ type: 'message', threadId, id, text, user, name, raw: { text } }),
  }))
  try {
    await intake('slack:C1:100', '100', 'old import', 'U_ADA', 'was-ada')
    await vi.waitFor(async () => expect((await ada('GET', '/messages?channel=public')).body.messages).toHaveLength(1))
    const original = (await ada('GET', '/messages?channel=public')).body.messages[0]
    expect(original.author.name).toBe('was-ada')
    await intake('slack:C2:99', '99', 'only private', 'U_GRACE', 'grace')
    await vi.waitFor(async () => expect((await pat('GET', '/messages?channel=private')).body.messages).toHaveLength(1))
    await pat('POST', '/messages', { channel: 'public', text: 'old @[slack:user:U_GRACE]', noSync: true })
    const oldMention = async () => (await scoped('GET', '/actors?id=slack:user:U_GRACE')).body.actors
    expect(await oldMention()).toMatchObject([{ id: 'slack:user:U_GRACE', name: 'grace' }])
    await hosted.backend.close()
    snapshot = new IdentitySnapshot([{
      actor: { id, handle: 'ada', name: 'Ada Rivera', avatar: null },
      accounts: [{ id: alias, key: 'slack', routable: true, author: { id: alias, handle: 'was-ada', name: 'was-ada', avatar: null, isBot: false } }],
    }])
    hosted = launch(true)
    expect(await oldMention()).toMatchObject([{ id: 'slack:user:U_GRACE', name: 'grace' }])
    const linked = (await ada('GET', '/messages?channel=public')).body.messages[0]
    expect(linked).toMatchObject({ by: original.by, from: original.from, origin: original.origin, author: { canonicalId: id, name: 'Ada Rivera' } })
    expect(linked.author.verified).toBe(original.author.verified)
    expect((await ada('POST', `/messages/${linked.id}/edit`, { text: 'changed' })).status).toBe(403)
    expect((await ada('POST', `/messages/${linked.id}/delete`)).status).toBe(403)
    expect((await ada('GET', '/actors')).body.actors.filter((actor: { canonicalId?: string }) => actor.canonicalId === id))
      .toMatchObject([{ id, aliases: ['was-ada'] }])
    expect((await ada('GET', `/actors?id=${alias}`)).body.actors).toMatchObject([{ id: alias, canonicalId: id, name: 'Ada Rivera' }])
    const posted = await pat('POST', '/messages', { re: linked.id, text: 'thanks @was-ada' })
    expect(posted.body.message.text).toBe(`thanks @[${id}]`)
    await vi.waitFor(() => expect(platform.posts.some((post) => post.text.includes('<@U_ADA>'))).toBe(true))
    unavailable = true
    const restricted = await scoped('POST', '/messages', { re: linked.id, text: `scoped @[${id}]` })
    expect(restricted.status).toBe(201)
    await vi.waitFor(() => expect(platform.posts.find((post) => post.text.includes('scoped '))).toBeDefined())
    expect(platform.posts.find((post) => post.text.includes('scoped '))?.text).not.toContain('<@U_ADA>')
    expect((await scoped('POST', `/messages/${posted.body.message.id}/edit`, { text: `limited edit @[${id}]` })).status).toBe(200)
    await vi.waitFor(() => expect(platform.edits.find((edit) => edit.text.includes('limited edit '))).toBeDefined())
    expect(platform.edits.find((edit) => edit.text.includes('limited edit '))?.text).not.toContain('<@U_ADA>')
    unavailable = false
    const exact = await pat('POST', '/messages', { channel: 'public', text: `see @[${alias}]`, noSync: true })
    const self = await ada('POST', '/messages', { channel: 'public', text: `self @[${id}]`, noSync: true })
    const page = await ada('GET', '/events?after=0&mentions=me')
    const notified = (id: string) => page.body.events.find((event: { type: string; message?: { id: string } }) =>
      event.type === 'message.posted' && event.message?.id === id)?.mentionsViewer
    expect(notified(posted.body.message.id)).toBe(true)
    expect(notified(exact.body.message.id)).toBe(true)
    expect(notified(self.body.message.id)).toBe(false)
    expect((await ada('GET', `/threads?mentions=${alias}`)).body.threads.map((thread: { message: { id: string } }) => thread.message.id))
      .toEqual([exact.body.message.id])
    expect((await ada('GET', '/threads?by=was-ada&from=slack')).body.threads).toMatchObject([{ message: { id: linked.id } }])
    snapshot = new IdentitySnapshot([])
    const unlinked = (await ada('GET', '/messages?channel=public')).body.messages[0]
    expect(unlinked).toMatchObject({ by: original.by, author: original.author })
    expect(unlinked.author.canonicalId).toBeUndefined()
  } finally {
    await hosted.backend.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('uses source actors and handles for scoped lookups', async () => {
  const id = 'vercel:user:ada'
  const alias = 'slack:user:U_ADA'
  const other = 'slack:user:U_OTHER'
  const provider = fakePlatform('slack')
  const account = (id: string): LinkedAccount => ({
    id, key: 'slack', routable: true, author: { id, handle: 'ada', name: 'ada', avatar: null, isBot: false },
  })
  const backend = local({ memory: true, identities: () => new IdentitySnapshot([
    { actor: { id, handle: 'ada', name: 'Ada Rivera', avatar: null }, accounts: [account(alias)] },
    { actor: { id: 'vercel:user:lee', handle: 'lee', name: 'Lee', avatar: null }, accounts: [account(other)] },
  ]) })
  const team = board({
    backend, url: BOARD_URL, authenticate: oidcTokens({ ...testAuth, local: testLocal }),
    sync: { slack: slack({ adapter: provider.adapter }, channels({ C1: 'public', C2: 'private' })) },
  })
  const fetch = (request: Request) => team.fetch(request)
  const token = await personToken('pat')
  const pat = caller(fetch, token)
  const scoped = caller(fetch, token, { 'x-board-can': 'public=read' })
  const intake = (channel: string, id: string, user: string) => team.fetch(new Request(`${BOARD_URL}/webhooks/slack`, {
    method: 'POST', body: JSON.stringify({ type: 'message', threadId: `slack:${channel}:${id}`, id, text: 'import', user, name: 'ada' }),
  }))
  try {
    await intake('C2', '100', 'U_ADA')
    await vi.waitFor(async () => expect((await pat('GET', '/messages?channel=private')).body.messages).toHaveLength(1))
    await pat('POST', '/messages', { channel: 'public', text: `label @[${alias}]` })
    expect((await scoped('GET', `/actors?id=${id}&id=${alias}`)).body.actors).toMatchObject([{ id: alias, name: 'ada' }])
    await intake('C1', '101', 'U_ADA')
    await intake('C1', '102', 'U_OTHER')
    await vi.waitFor(async () => expect((await scoped('GET', '/messages?channel=public')).body.messages).toHaveLength(3))
    expect((await scoped('GET', `/actors?id=${id}`)).body.actors).toEqual([])
    expect((await scoped('GET', `/actors?id=${alias}`)).body.actors).toMatchObject([{ id: alias, name: 'ada' }])
    expect((await scoped('GET', `/threads?by=${id}`)).body.threads).toEqual([])
    expect((await scoped('GET', '/threads?by=ada')).body.threads).toHaveLength(2)
    expect((await scoped('GET', '/threads?mentions=me')).body.threads).toEqual([])
    const [source] = (await scoped('GET', '/threads?by=ada')).body.threads
    expect(source.message.author.name).toBe('ada')
    expect(source.message.author.canonicalId).toBeUndefined()
    const posted = await pat('POST', '/messages', { channel: 'public', text: 'thanks @ada', noSync: true })
    expect(posted.body.message.text).toBe(`thanks @[${id}]`)
  } finally {
    await backend.close()
  }
})

it('returns the committed post with its source author if identity resolution fails', async () => {
  const backend = local({ memory: true, identities: () => { throw new Error('directory unavailable') } })
  const team = board({ backend, url: BOARD_URL, authenticate: oidcTokens({ ...testAuth, local: testLocal }) })
  const pat = caller((request) => team.fetch(request), await personToken('pat'))
  try {
    const first = await pat('POST', '/messages', { channel: 'public', text: 'one message', id: 'once' })
    const repeated = await pat('POST', '/messages', { channel: 'public', text: 'one message', id: 'once' })
    expect(first.status).toBe(201)
    expect(first.body.message.author.name).toBe('pat')
    expect(repeated.body.message.id).toBe(first.body.message.id)
  } finally {
    await backend.close()
  }
})

it('includes the first post from a linked source in a live by=me filter', async () => {
  const id = 'vercel:user:ada'
  const alias = 'slack:user:U_ADA'
  const platform = fakePlatform('slack')
  const snapshot = new IdentitySnapshot([{
    actor: { id, handle: 'ada', name: 'Ada Rivera', avatar: null },
    accounts: [{ id: alias, key: 'slack', routable: true, author: { id: alias, handle: 'source-ada', name: 'Source Ada', avatar: null, isBot: false } }],
  }])
  const resolve = vi.fn(() => snapshot)
  const backend = local({ memory: true, identities: resolve })
  const team = board({
    backend, url: BOARD_URL, authenticate: oidcTokens({ ...testAuth, local: testLocal }),
    sync: { slack: slack({ adapter: platform.adapter }, channels({ C1: 'public' })) },
  })
  const ada = caller((request) => team.fetch(request), await personToken('ada'))
  try {
    const poll = ada('GET', '/events?after=0&by=me&wait=2')
    await vi.waitFor(() => expect(resolve).toHaveBeenCalled())
    await team.fetch(new Request(`${BOARD_URL}/webhooks/slack`, {
      method: 'POST',
      body: JSON.stringify({ type: 'message', threadId: 'slack:C1:100', id: '100', text: 'first post', user: 'U_ADA', name: 'source-ada' }),
    }))
    expect((await poll).body.events).toContainEqual(expect.objectContaining({
      type: 'message.posted',
      message: expect.objectContaining({ text: 'first post', author: expect.objectContaining({ canonicalId: id }) }),
    }))
  } finally {
    await backend.close()
  }
})
