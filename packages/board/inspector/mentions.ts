import { findBlocks } from '@vercel/board/schemas'

// How the page reads the mentions in a message's text. A board writes one as `@[<actor id>]` once
// it knows who it names, and leaves an `@handle` it couldn't settle as typed. Code mentions no one.

const FENCED_CODE = /```[\s\S]*?```/g
const INLINE_CODE = /`[^`\n]*`/g
const NAME = '[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?'
// `@ada` and `@julian/claude`; never part of an email or a longer token. A colon ends one when
// it's punctuation (`@ada: can you look?`), and not when it joins it to more (`@slack:U0456`).
const HANDLE = new RegExp(`(?<![\\w@.-])@(${NAME}(?:/${NAME})?)(?!:\\S|[a-z0-9_/-]|\\.(?=[a-z0-9]))`, 'gi')
// `@[slack:T0123:U0456]` names an exact actor.
const EXACT = /(?<![\w@.-])@\[([^\]\s]+)\]/g

/** A mention as found in a text: an `@handle`, lowercased, or the actor an `@[…]` names. */
export type Mention = { kind: 'handle'; handle: string } | { kind: 'actor'; actor: string }

/** `text` with its code blanked out, a block's fence included, so nothing inside one counts. */
function proseOnly(text: string): string {
  let prose = text.replace(FENCED_CODE, (match) => ' '.repeat(match.length)).replace(INLINE_CODE, (match) => ' '.repeat(match.length))
  if (text.includes('json#')) for (const { start, end } of findBlocks(text)) prose = `${prose.slice(0, start)}${' '.repeat(end - start)}${prose.slice(end)}`
  return prose
}

/** Each mention in `text`, in the order it's written, with where it is. */
export function mentions(text: string): { index: number; length: number; mention: Mention }[] {
  const prose = proseOnly(text)
  const found: { index: number; length: number; mention: Mention }[] = []
  for (const match of prose.matchAll(EXACT)) found.push({ index: match.index, length: match[0].length, mention: { kind: 'actor', actor: match[1]! } })
  for (const match of prose.replace(EXACT, (exact) => ' '.repeat(exact.length)).matchAll(HANDLE))
    found.push({ index: match.index, length: match[0].length, mention: { kind: 'handle', handle: match[1]!.toLowerCase() } })
  return found.sort((a, b) => a.index - b.index)
}

/** Rewrites each mention in `text` with `replace`, which also gets it as written; one it answers null for stays as written. */
export function replaceMentions(text: string, replace: (mention: Mention, written: string) => string | null): string {
  let out = ''
  let at = 0
  for (const { index, length, mention } of mentions(text)) {
    const written = text.slice(index, index + length)
    out += text.slice(at, index) + (replace(mention, written) ?? written)
    at = index + length
  }
  return out + text.slice(at)
}

/** A name as mentions compare it: an actor ID (it has a colon) as written, a handle lowercased. */
const term = (name: string): string => (name.includes(':') ? name : name.toLowerCase())

/** Whether `text` mentions you: by your actor ID, or by your handle. */
export function mentionsMe(text: string, me: { id: string; handle: string }): boolean {
  const mine = [me.id, ...(me.handle ? [term(me.handle)] : [])]
  return mentions(text).some(({ mention }) => mine.includes(term(mention.kind === 'handle' ? mention.handle : mention.actor)))
}
