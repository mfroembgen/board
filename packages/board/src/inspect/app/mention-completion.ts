import type { ActorDirectoryEntry } from '../../api/routes.ts'

export type MentionQuery = { start: number; end: number; text: string }

function protectedMarkdown(prefix: string): boolean {
  let fence: { mark: string; depth: number } | null = null
  let inline = 0
  let destination = 0
  const lines = prefix.split(/\r?\n/)
  for (const [index, line] of lines.entries()) {
    const quote = /^(?: {0,3}>[ \t]?)+/.exec(line)?.[0] ?? ''
    const depth = quote.split('>').length - 1
    const content = line.slice(quote.length)
    if (fence && depth < fence.depth) fence = null
    if (fence) {
      const closing = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(content)?.[1]
      if (depth === fence.depth && closing && closing[0] === fence.mark[0] && closing.length >= fence.mark.length) fence = null
      continue
    }
    if (/^(?: {4}| {0,3}\t)/.test(content)) {
      if (index === lines.length - 1) return true
      continue
    }
    const opener = /^ {0,3}(?:(`{3,})[^`]*$|(~{3,}))/.exec(content)
    const opening = opener?.[1] ?? opener?.[2]
    if (opening) {
      fence = { mark: opening, depth }
      inline = destination = 0
      continue
    }
    if (!content.trim()) inline = destination = 0
    for (const [mark] of content.matchAll(/(?<!\\)(?:`+|\]\(|[()])/g)) {
      if (destination) {
        if (mark === '(' || mark === '](') destination++
        if (mark === ')') destination--
      } else if (inline) {
        if (mark[0] === '`' && mark.length === inline) inline = 0
      } else if (mark[0] === '`') inline = mark.length
      else if (mark === '](') destination = 1
    }
  }
  return fence !== null || inline > 0 || destination > 0
}

export function mentionQuery(text: string, start: number, end: number): MentionQuery | null {
  if (start !== end) return null
  const match = /(?<![\p{L}\p{N}_@./\\-])@([\p{L}\p{N}_./-]*)$/u.exec(text.slice(0, start))
  if (!match || protectedMarkdown(text.slice(0, match.index) + '@')) return null
  const word = /^[\p{L}\p{N}_./-]*/u.exec(text.slice(match.index + 1))![0]
  if (text[match.index + 1 + word.length] === '@') return null
  const handle = word.replace(/[./-]+$/, '')
  if (start > match.index + 1 + handle.length) return null
  return { start: match.index, end: match.index + 1 + handle.length, text: match[1]!.toLowerCase() }
}

function rank(actor: ActorDirectoryEntry, query: string): number {
  const handles = [actor.handle, ...(actor.aliases ?? [])].map((handle) => handle.toLowerCase())
  const name = actor.name.toLowerCase()
  if (actor.kind !== 'external' && handles[0] === query) return 0
  if (handles.includes(query)) return 1
  if (handles.some((handle) => handle.startsWith(query))) return 2
  if (name.startsWith(query)) return 3
  return [...handles, name].some((term) => term.includes(query)) ? 4 : 5
}

export function mentionChoices(actors: readonly ActorDirectoryEntry[], query: string, participants: readonly string[]) {
  const inThread = new Set(participants)
  const seen = new Set<string>()
  return actors.map((actor) => ({ actor, rank: rank(actor, query) }))
    .filter(({ actor, rank }) => rank < 5 && /^[^\]\s]+$/.test(actor.id))
    .sort((a, b) => a.rank - b.rank
      || Number(inThread.has(b.actor.id)) - Number(inThread.has(a.actor.id))
      || a.actor.handle.localeCompare(b.actor.handle) || a.actor.id.localeCompare(b.actor.id))
    .map(({ actor }) => actor)
    .filter((actor) => !seen.has(actor.id) && !!seen.add(actor.id))
    .slice(0, 8)
}
