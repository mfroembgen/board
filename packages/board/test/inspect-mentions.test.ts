import { describe, expect, it } from 'vitest'
import type { BoardEventView, MessageView } from '../src/api/routes.ts'
import { withPicked } from '../inspector/mentions.ts'
import * as store from '../inspector/store.ts'
import { mentionAccount, mentionChoices, mentionQuery, mentionText } from '../inspector/mention-completion.ts'
import { notice } from '../inspector/words.ts'

const ME = { actor: 'vercel:user:u_julian', handle: 'julian' }
const ADA = 'vercel:user:u_ada'

function message(id: number, text: string, overrides: Partial<MessageView> = {}): MessageView {
  return {
    id: String(id),
    version: id,
    revision: id,
    channel: 'ops',
    text,
    re: null,
    replyTo: null,
    thread: `t${id}`,
    labels: {},
    reactions: {},
    by: { actor: ADA, principal: ADA, profile: null },
    noSync: false,
    origin: null,
    from: null,
    blocks: [],
    createdAt: new Date(Date.UTC(2026, 9, 1, 0, id)).toISOString(),
    editedAt: null,
    deleted: false,
    undelivered: {},
    attachments: [],
    links: [],
    author: { kind: 'person', handle: 'ada', name: 'Ada', avatar: 'https://example.com/ada.png' },
    ...overrides,
  }
}

const event = (type: 'message.posted' | 'message.edited', m: MessageView) =>
  ({ cursor: String(m.version), type, createdAt: m.createdAt, payload: {}, message: m }) as unknown as BoardEventView

const mentioned = (...events: BoardEventView[]) => events.flatMap((e) => store.mentionOf(e, ME)?.id ?? [])
const posted = (id: number, text: string, overrides: Partial<MessageView> = {}) => event('message.posted', message(id, text, overrides))

describe('which live messages mention you', () => {
  it('counts your actor ID and your handle, as `--mentions me` does', () => {
    expect(mentioned(posted(1, `@[${ME.actor}] can you look?`), posted(2, 'ping @Julian when it lands'), posted(3, 'no one here'))).toEqual(['1', '2'])
  })

  it("doesn't count a mention of one of your profiles", () => {
    expect(mentioned(posted(1, `@[${ME.actor}+claude] take this`), posted(2, '@julian/claude take this'))).toEqual([])
  })

  it("doesn't count a mention in code", () => {
    expect(mentioned(posted(1, 'run `vb read --mentions @julian`'), posted(2, `\`\`\`\n@[${ME.actor}]\n\`\`\``))).toEqual([])
  })

  it("doesn't count your own posts, by your actor, and counts your agents'", () => {
    const mine = posted(1, 'note to self, @julian', { by: { actor: ME.actor, principal: ME.actor, profile: null } })
    const agent = posted(2, '@julian done', { by: { actor: `${ME.actor}+claude`, principal: ME.actor, profile: 'claude' } })
    expect(mentioned(mine, agent)).toEqual(['2'])
  })

  it("doesn't count a deleted message", () => {
    expect(mentioned(posted(1, '@julian', { deleted: true }))).toEqual([])
  })

  it('uses the viewer flag for linked accounts and suppresses their own posts', () => {
    const linked = { ...posted(1, '@[gitlab:user:18]'), mentionsViewer: true }
    const own = { ...posted(2, '@julian'), mentionsViewer: false }
    expect(mentioned(linked, own)).toEqual(['1'])
  })

  it('counts new posts only, not edits', () => {
    expect(mentioned(event('message.edited', message(1, 'can @julian look?')))).toEqual([])
  })
})

describe('what a mention notification says', () => {
  it("says who wrote it and where, its first line with each mention by name, and the author's avatar", () => {
    expect(notice(message(7, `\n@[${ME.actor}] the deploy failed\nlogs below`, { channel: 'incidents' }), { [ME.actor]: 'Julian' }, 'https://team.example/api/board')).toEqual({
      title: 'Ada in #incidents',
      body: '@Julian the deploy failed',
      icon: 'https://example.com/ada.png',
      tag: 'board:https://team.example/api/board:7',
    })
  })

  it('shows no avatar that is not an https URL', () => {
    expect(notice(message(7, '@julian', { author: { kind: 'person', handle: 'ada', name: 'Ada', avatar: 'http://example.com/ada.png' } }), {}, 'b')).not.toHaveProperty('icon')
  })
})

describe('a post on its way, when the feed brings it first', () => {
  it('settles for the message, though the board wrote its typed mention as an ID', () => {
    const mine = { actor: ME.actor, principal: ME.actor, profile: null }
    const pending: store.Pending = { key: 'k1', channel: 'ops', re: null, text: '@ada can you look?', noSync: false, labels: {}, createdAt: '2026-10-01T00:00:00.000Z', error: null }
    const state = { ...store.initialState, me: { actor: ME.actor } as store.State['me'], pending: [pending] }
    const after = store.applyEvent(state, event('message.posted', message(1, `@[${ADA}] can you look?`, { by: mine })))
    expect(after.pending).toEqual([])
    const other = store.applyEvent(state, event('message.posted', message(2, `@[${ADA}] can you look now?`, { by: mine })))
    expect(other.pending).toEqual([pending])
  })
})

describe('who an `@` offers to mention', () => {
  const actors: store.State['actors'] = {
    'vercel:user:u_julian': { kind: 'person', handle: 'julian', name: 'Julian', avatar: 'https://example.com/julian.png' },
    'vercel:user:u_julian+claude': { kind: 'agent', handle: 'julian/claude', name: 'claude', avatar: null, via: { name: 'Julian', environment: null } },
    'slack:T1:U_julian': { kind: 'external', handle: 'julian', name: 'Julian B', avatar: null },
    'vercel:user:u_ada': { kind: 'person', handle: 'ada', name: 'Ada', avatar: null },
    // No `@…` written in a message names either of these: a handle with a space ends at it, and an `@[…]` ends at the ID's.
    'slack:T1:U_grace': { kind: 'external', handle: 'Grace Hopper', name: 'Grace Hopper', avatar: null },
    'email:lin smith': { kind: 'external', handle: 'lin', name: 'Lin', avatar: null },
  }
  const state: store.State = { ...store.initialState, actors }

  it('lists everyone a message can name, by handle, as they show on the page', () => {
    expect(store.mentionables(state)).toEqual([
      { id: 'vercel:user:u_ada', handle: 'ada', name: 'Ada', avatar: null },
      { id: 'slack:T1:U_julian', handle: 'julian', name: 'Julian B', avatar: null },
      { id: 'vercel:user:u_julian', handle: 'julian', name: 'Julian', avatar: 'https://example.com/julian.png' },
      { id: 'vercel:user:u_julian+claude', handle: 'julian/claude', name: 'claude via Julian', avatar: null },
    ])
  })

  it('finds them by what is typed: the start of a handle, then of a part of it or of the name, then anywhere', () => {
    const found = (typed: string) =>
      [
        { handle: 'acl-bot', name: 'Access bot' },
        { handle: 'ada', name: 'Ada' },
        { handle: 'ada/claude', name: 'claude via Ada' },
        { handle: 'claire', name: 'Claire' },
        { handle: 'slackbot', name: 'Cleo' },
      ]
        .map((who) => ({ who: who.handle, rank: store.mentionRank(who, typed) }))
        .filter(({ rank }) => rank > 0)
        .sort((a, b) => b.rank - a.rank)
        .map(({ who }) => who)
    expect(found('cl')).toEqual(['claire', 'ada/claude', 'slackbot', 'acl-bot'])
    expect(found('CL')).toEqual(found('cl'))
    expect(found('ada/cl')).toEqual(['ada/claude'])
    // Nothing typed yet: everyone, in the order they're listed.
    expect(found('')).toEqual(['acl-bot', 'ada', 'ada/claude', 'claire', 'slackbot'])
    expect(found('zed')).toEqual([])
  })

  it('sends a picked handle as the actor that was picked, and leaves a typed one to the board', () => {
    const picked = { julian: 'slack:T1:U_julian' }
    expect(withPicked('@Julian can you look? cc @ada', picked)).toBe('@[slack:T1:U_julian] can you look? cc @ada')
    // Their agent has another handle, and code names no one.
    expect(withPicked('@julian/claude ran `vb read --mentions @julian`', picked)).toBe('@julian/claude ran `vb read --mentions @julian`')
    // A handle that's also a name every object has is still only a handle.
    expect(withPicked('@constructor', picked)).toBe('@constructor')
  })
})

describe('completing a draft mention', () => {
  it.each(['email@ada', 'email@', `\`@ada`, '~~~ts\n@ada', '[label](@ada', '[@](https://example.com/@ada', '\\@ada'])('skips protected text in %s', (text) => {
    expect(mentionQuery(text, text.length, text.length)).toBeNull()
  })

  it('replaces the whole word at the caret and preserves the rest of a draft', () => {
    const text = 'Ask @ada now'
    expect(mentionQuery(text, 7, 7)).toEqual({ start: 4, end: 8, text: 'ad' })
    expect(mentionQuery(text, 6, 7)).toBeNull()
    const fence = '\`\`\`\n@code\n\`\`\`\n@ada'
    expect(mentionQuery(fence, fence.length, fence.length)?.text).toBe('ada')
  })

  it('ranks a visible alias once and breaks ties with participants', () => {
    const actors = [
      { id: ADA, kind: 'person' as const, handle: 'ada', name: 'Ada Rivera', avatar: null, aliases: ['arivera', 'ada-chat'] },
      { id: `${ADA}+review`, kind: 'agent' as const, handle: 'ada/review', name: 'review', avatar: null },
      { id: 'gitlab:user:20', kind: 'external' as const, handle: 'ada-b', name: 'Ada Baker', avatar: null },
    ]
    expect(mentionChoices(actors, 'arivera', []).map(({ id }) => id)).toEqual([ADA])
    expect(mentionChoices(actors, 'ada', ['gitlab:user:20']).map(({ id }) => id)).toEqual([ADA, 'gitlab:user:20', `${ADA}+review`])
  })
})

it.each([
  '    @ada', '\t@ada', '>     @ada', '```ts\n@ada', '> ~~~ts\n> @ada',
  '> > ```ts\n> > @ada', '``@ada', '~~~\n@code\n~~~ @ada',
  '100. sample\n     ```ts\n     @ada', '- sample\n\n      @ada',
])('keeps completion closed in %s', (text) => {
  expect(mentionQuery(text, text.length, text.length)).toBeNull()
})

it.each(['.', ',', ': ', '  now', ')', '\nnext'])('keeps %j after a completed handle', (suffix) => {
  const text = `Ask @ada${suffix}`
  const { start, end } = mentionQuery(text, 7, 7)!
  expect(text.slice(0, start) + mentionText(text, end, ADA) + text.slice(end)).toBe(`Ask @[${ADA}]${suffix}`)
})

it('opens completion after quoted fenced code', () => {
  const text = '> ~~~ts\n> @code\n> ~~~\n> @ada'
  expect(mentionQuery(text, text.length, text.length)?.text).toBe('ada')
})

it('keeps the projected message author when the feed has the source actor', () => {
  const actor = 'gitlab:user:12'
  const raw = { kind: 'external' as const, handle: 'old-name', name: 'Old Name', avatar: null }
  const author = { ...raw, handle: 'ada', name: 'Ada Rivera', canonicalId: ADA }
  const projected = message(1, 'hello', { by: { actor, principal: actor, profile: null }, author })
  const state = store.merge({ ...store.initialState, actors: { [actor]: raw } }, [projected])
  expect(store.shown(state, projected.id)?.author).toEqual(author)
})

it.each(['100. sample\n     @ada', '- sample\n  ```\n  @code\n  ```\n  @ada'])('completes ordinary list continuation in %s', (text) => {
  expect(mentionQuery(text, text.length, text.length)?.text).toBe('ada')
})

it('orders author projections separately from edits on the same message', () => {
  const actor = 'gitlab:user:12'
  const raw = { kind: 'external' as const, handle: 'old-name', name: 'Old Name', avatar: null }
  const author = { ...raw, handle: 'ada', name: 'Ada Rivera', canonicalId: ADA }
  const linked = message(1, 'hello', { by: { actor, principal: actor, profile: null }, author, identityAsOf: 10 })
  const state = store.merge({ ...store.initialState, actors: { [actor]: author } }, [linked])
  const refreshed = store.merge(state, [{ ...linked, author: raw, identityAsOf: 20 }])
  const delayed = store.merge(refreshed, [linked])
  expect(store.shown(delayed, linked.id)?.author).toEqual(raw)
  const edited = { ...linked, version: 2, revision: 2, text: 'edited' }
  const afterEdit = store.merge(delayed, [edited])
  expect(store.shown(afterEdit, linked.id)).toMatchObject({ version: 2, text: 'edited', author: raw })
  expect(store.shown(afterEdit, linked.id)?.author).not.toHaveProperty('canonicalId')
  const relinked = store.merge(afterEdit, [{ ...linked, identityAsOf: 30 }])
  expect(store.shown(relinked, linked.id)).toMatchObject({ version: 2, text: 'edited', author })
  const { identityAsOf: _stamp, ...source } = { ...linked, author: raw }
  const scoped = store.merge(relinked, [source], 4)
  expect(store.shown(scoped, linked.id)).toMatchObject({ version: 2, text: 'edited', author: raw })
  expect(store.shown(scoped, linked.id)?.identityAsOf).toBeUndefined()
  const lateProjected = store.merge(scoped, [{ ...edited, version: 3, text: 'newer edit', identityAsOf: 40 }], 3)
  expect(store.shown(lateProjected, linked.id)).toMatchObject({ version: 3, text: 'newer edit', author: raw })
  const back = store.merge(lateProjected, [{ ...linked, identityAsOf: 50 }], 5)
  const lateScoped = store.merge(back, [source], 4)
  expect(store.shown(lateScoped, linked.id)).toMatchObject({ version: 3, text: 'newer edit', author, identityAsOf: 50 })
  const lateBeforeScopeChange = store.merge(lateScoped, [{ ...linked, author: raw, identityAsOf: 60 }], 3)
  expect(store.shown(lateBeforeScopeChange, linked.id)).toMatchObject({ author, identityAsOf: 50 })
})

it('leaves a boundary before typing another word after a completion', () => {
  const text = 'Ask @ada'
  const { start, end } = mentionQuery(text, text.length, text.length)!
  const completed = text.slice(0, start) + mentionText(text, end, ADA)
  expect(completed + 'smith').toBe(`Ask @[${ADA}] smith`)
})

it('completes linked people with their board actor and unlinked accounts with their source actor', () => {
  const people = [
    { id: ADA, canonicalId: ADA, kind: 'person' as const, handle: 'ada', name: 'Ada', avatar: null, aliases: ['source-ada'] },
    { id: 'gitlab:user:12', kind: 'external' as const, handle: 'pat', name: 'Pat', avatar: null },
  ]
  for (const [handle, id] of [['source-ada', ADA], ['pat', 'gitlab:user:12']]) {
    const draft = `See \`@[${ADA}]\` and @${handle}`
    const query = mentionQuery(draft, draft.length, draft.length)!
    const [choice] = mentionChoices(people, query.text, [])
    expect(choice?.id).toBe(id)
    expect(draft.slice(0, query.start) + mentionText(draft, query.end, choice!.id)).toBe(`See \`@[${ADA}]\` and @[${id}] `)
  }
})

it('distinguishes colliding picker labels by provider or account ID', () => {
  const raw = { kind: 'external' as const, handle: 'ada', name: 'Ada', avatar: null }
  const gitlab = { ...raw, id: 'gitlab:user:12', platform: 'gitlab' }
  const chat = { ...raw, id: 'gchat:user:22', platform: 'gchat' }
  const others = [gitlab, chat, { ...gitlab, id: 'gitlab:user:13' }]
  expect(mentionAccount(gitlab, others)).toBe(gitlab.id)
  expect(mentionAccount(chat, others)).toBe('gchat')
  expect(mentionAccount(chat, [chat])).toBeNull()
})
