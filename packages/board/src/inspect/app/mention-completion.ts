import type { ActorDirectoryEntry } from '../../api/routes.ts'

export type MentionQuery = { start: number; end: number; text: string }

function protectedMarkdown(before: string): boolean {
  let fence: string | null = null
  let inline = 0
  let destination = 0
  for (const token of before.matchAll(/(?<!\\)(?:^ {0,3}(?:`{3,}|~{3,})|`+|\]\(|[()])/gm)) {
    const mark = token[0].trim()
    const start = token.index
    const lineStart = start === 0 || before[start - 1] === '\n'
    if (fence) {
      const closes = lineStart && mark[0] === fence[0] && mark.length >= fence.length
      if (closes && /^[ \t]*(?:\n|$)/.test(before.slice(start + token[0].length))) fence = null
      continue
    }
    if (destination) {
      if (mark === '(' || mark === '](') destination++
      if (mark === ')') destination--
      continue
    }
    if (inline) {
      if (mark[0] === '`' && mark.length === inline) inline = 0
      continue
    }
    if (lineStart && /^(?:`{3,}|~{3,})$/.test(mark)) fence = mark
    else if (mark[0] === '`') inline = mark.length
    else if (mark === '](') destination = 1
  }
  return fence !== null || inline > 0 || destination > 0
}

export function mentionQuery(text: string, start: number, end: number): MentionQuery | null {
  if (start !== end) return null
  const match = /(?<![\p{L}\p{N}_@./\\-])@([\p{L}\p{N}_./-]*)$/u.exec(text.slice(0, start))
  if (!match || protectedMarkdown(text.slice(0, match.index))) return null
  const suffix = /^[\p{L}\p{N}_./-]*/u.exec(text.slice(start))![0]
  if (text[start + suffix.length] === '@') return null
  return { start: match.index, end: start + suffix.length, text: match[1]!.toLowerCase() }
}

function rank(actor: ActorDirectoryEntry, query: string): number {
  const handles = [actor.handle, ...(actor.aliases ?? [])].map((handle) => handle.toLowerCase())
  const name = actor.name.toLowerCase()
  if (handles.includes(query)) return 0
  if (handles.some((handle) => handle.startsWith(query))) return 1
  if (name.startsWith(query)) return 2
  return [...handles, name].some((term) => term.includes(query)) ? 3 : 4
}

export function mentionChoices(actors: readonly ActorDirectoryEntry[], query: string, participants: readonly string[]) {
  const inThread = new Set(participants)
  const seen = new Set<string>()
  return actors.map((actor) => ({ actor, rank: rank(actor, query) }))
    .filter(({ actor, rank }) => rank < 4 && /^[^\]\s]+$/.test(actor.id))
    .sort((a, b) => a.rank - b.rank
      || Number(inThread.has(b.actor.id)) - Number(inThread.has(a.actor.id))
      || a.actor.handle.localeCompare(b.actor.handle) || a.actor.id.localeCompare(b.actor.id))
    .map(({ actor }) => actor)
    .filter((actor) => !seen.has(actor.id) && !!seen.add(actor.id))
    .slice(0, 8)
}
