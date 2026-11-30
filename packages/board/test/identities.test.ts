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
  const launch = () => {
    const backend = local({ dir, identities: () => snapshot })
    const team = board({
      backend,
      url: BOARD_URL,
      authenticate: oidcTokens({ ...testAuth, local: testLocal }),
      sync: { slack: slack({ adapter: platform.adapter }, channels({ C1: 'public', C2: 'private' })) },
    })
    return { team, backend }
  }
  let hosted = launch()
  const ada = caller((request) => hosted.team.fetch(request), await personToken('ada'))
  const pat = caller((request) => hosted.team.fetch(request), await personToken('pat'))
  const intake = (threadId: string, id: string, text: string, user: string, name: string) => hosted.team.fetch(new Request(`${BOARD_URL}/webhooks/slack`, {
    method: 'POST', body: JSON.stringify({ type: 'message', threadId, id, text, user, name, raw: { text } }),
  }))
  try {
    await intake('slack:C1:100', '100', 'old import', 'U_ADA', 'was-ada')
    await vi.waitFor(async () => expect((await ada('GET', '/messages?channel=public')).body.messages).toHaveLength(1))
    const original = (await ada('GET', '/messages?channel=public')).body.messages[0]
    expect(original.author.name).toBe('was-ada')
    await hosted.backend.close()
    snapshot = new IdentitySnapshot([{
      actor: { id, handle: 'ada', name: 'Ada Rivera', avatar: null },
      accounts: [{ id: alias, key: 'slack', routable: true, author: { id: alias, handle: 'was-ada', name: 'was-ada', avatar: null, isBot: false } }],
    }])
    hosted = launch()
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
    const exact = await pat('POST', '/messages', { channel: 'public', text: `see @[${alias}]`, noSync: true })
    await ada('POST', '/messages', { channel: 'public', text: `self @[${id}]`, noSync: true })
    const page = await ada('GET', '/events?after=0&mentions=me')
    const posts = page.body.events.filter((event: { type: string }) => event.type === 'message.posted')
    expect(posts.map((event: { mentionsViewer: boolean }) => event.mentionsViewer)).toEqual([true, true, false])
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

it('uses validated actor visibility and canonical handles for scoped lookups', async () => {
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
    expect((await scoped('GET', `/actors?id=${id}&id=${alias}`)).body.actors).toEqual([])
    await intake('C1', '101', 'U_ADA')
    await intake('C1', '102', 'U_OTHER')
    await vi.waitFor(async () => expect((await scoped('GET', '/messages?channel=public')).body.messages).toHaveLength(3))
    expect((await scoped('GET', `/actors?id=${id}`)).body.actors).toMatchObject([{ id, canonicalId: id }])
    for (const by of [id, 'ada']) {
      expect((await scoped('GET', `/threads?by=${by}`)).body.threads).toMatchObject([{ message: { by: { actor: alias } } }])
    }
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
