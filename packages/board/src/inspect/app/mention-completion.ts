import remarkParse from 'remark-parse'
import { unified } from 'unified'
import type { ActorDirectoryEntry } from '../../api/routes.ts'
import { own } from '../../contract/own.ts'

export type MentionQuery = { start: number; end: number; text: string }

const markdown = unified().use(remarkParse)

type MarkdownNode = {
  type: string
  position?: { start: { offset?: number }; end: { offset?: number } }
  children?: MarkdownNode[]
}

function codeBlocks(node: MarkdownNode): [number, number][] {
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  if (node.type === 'code' && start !== undefined && end !== undefined) return [[start, end]]
  return node.children?.flatMap(codeBlocks) ?? []
}

function protectedMarkdown(prefix: string): boolean {
  const blocks = codeBlocks(markdown.parse(prefix))
  if (blocks.at(-1)?.[1] === prefix.length) return true
  let prose = prefix
  for (const [start, end] of blocks.toReversed()) prose = prose.slice(0, start) + '\n\n' + prose.slice(end)
  let inline = 0
  let destination = 0
  for (const content of prose.split(/\r?\n/)) {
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
  return inline > 0 || destination > 0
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

export function mentionText(text: string, end: number, id: string): string {
  const next = text[end]
  const separator = next && /[\s\p{P}]/u.test(next) ? '' : ' '
  return `@[${id}]${separator}`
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

export function sourceMentionText(text: string, sources: Record<string, string>): string {
  return text.replace(/@\[([^\]\s]+)\]/g, (token, id: string) => {
    const source = own(sources, id)
    return source ? `@[${source}]` : token
  })
}

export function mentionAccount(actor: ActorDirectoryEntry, choices: readonly ActorDirectoryEntry[]): string | null {
  const collisions = choices.filter(({ name, handle }) => name === actor.name && handle === actor.handle)
  if (collisions.length < 2) return null
  const platform = actor.platform
  return platform && collisions.filter((other) => other.platform === platform).length === 1 ? platform : actor.id
}
