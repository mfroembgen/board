// The board's views as A2 reducers: the folds in `folds.ts`, named and seeded for the engine.
// Only the local board's engine loads this module; anything else folds with `folds.ts` directly.
import { reducer } from 'experimental-a2'
import { boardContract } from './contract.ts'
import { channelOfPost, foldActors, foldMessages, type ActorsState, type ChannelsState, type MessagesState } from './folds.ts'
import { own, setOwn } from './own.ts'

export const messagesReducer = reducer({
  contract: boardContract,
  name: 'board.messages.v5',
  initialState: { byId: {}, replies: {} } as MessagesState,
}).fold(foldMessages)

/**
 * Each post's event ID → its message: a retried write with the same ID is already on
 * the board, and doesn't go through the middleware again.
 */
export const postedReducer = reducer({
  contract: boardContract,
  name: 'board.posted.v1',
  initialState: {} as Record<string, number>,
}).fold((state, event) => {
  if (event.type === 'message.posted') setOwn(state, event.id, event.index)
  return state
})

const emptyChannel = (path: string) => ({ path, lastIndex: 0, messages: 0, threads: 0 })

export const channelsReducer = reducer({
  contract: boardContract,
  // v4 folds `channel.described`. An older deployment's snapshot may have passed one by.
  name: 'board.channels.v4',
  initialState: { byPath: {}, moved: {}, renamed: 0 } as ChannelsState,
}).fold((state, event) => {
  const { byPath } = state
  if (event.type === 'channel.created') {
    if (!own(byPath, event.payload.channel)) setOwn(byPath, event.payload.channel, emptyChannel(event.payload.channel))
    return state
  }
  if (event.type === 'channel.described') {
    const { channel, text, by } = event.payload
    const entry = own(byPath, channel)
    if (!entry) return state
    if (text === null) delete entry.description
    else entry.description = { text, by }
    return state
  }
  if (event.type === 'channel.renamed') {
    // The channel as it was, under its new path. A write renames only one that's there, to a path that's free.
    const { from, to } = event.payload
    const entry = own(byPath, from)
    if (!entry || own(byPath, to)) return state
    delete byPath[from]
    entry.path = to
    setOwn(byPath, to, entry)
    ;(own(state.moved, from) ?? setOwn(state.moved, from, [])).push({ to, index: event.index })
    state.renamed = event.index
    return state
  }
  if (event.type !== 'message.posted') return state
  const { re } = event.payload
  const channel = channelOfPost(state, event.payload.channel, re)
  const entry = own(byPath, channel) ?? setOwn(byPath, channel, emptyChannel(channel))
  entry.lastIndex = event.index
  entry.messages += 1
  if (re === null) entry.threads += 1
  return state
})

export const actorsReducer = reducer({
  contract: boardContract,
  // v3 meets the profiles above one that's seen (`claude` for `claude/812`): a v2 snapshot an older deployment made has none of them.
  name: 'board.actors.v3',
  initialState: { byId: {}, byHandle: {} } as ActorsState,
}).fold(foldActors)

/**
 * By actor, the first event that assigned a task to them: where their inbox may begin, though they
 * never wrote and nothing names them. One entry for each actor a task was ever for.
 */
export const assignedReducer = reducer({
  contract: boardContract,
  name: 'board.assigned.v1',
  initialState: {} as Record<string, number>,
}).fold((state, event) => {
  if ((event.type === 'task.created' || event.type === 'task.assigned') && event.payload.for !== null && own(state, event.payload.for) === undefined) setOwn(state, event.payload.for, event.index)
  return state
})
