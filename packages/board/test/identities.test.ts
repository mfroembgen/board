import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { oidcTokens } from '../src/access/index.ts'
import { IdentitySnapshot, local } from '../src/backend-local/index.ts'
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
