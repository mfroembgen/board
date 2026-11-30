import type { ChannelView } from '../../api/routes.ts'

export function groupChannels(channels: ChannelView[]) {
  const topLevel: ChannelView[] = []
  const groups = new Map<string, Map<string, ChannelView[]>>()
  for (const channel of [...channels].sort((a, b) => a.path.localeCompare(b.path))) {
    const first = channel.path.indexOf('/')
    if (first === -1) {
      topLevel.push(channel)
      continue
    }
    const group = channel.path.slice(0, first)
    const parent = channel.path.slice(first + 1, channel.path.lastIndexOf('/'))
    const sections = groups.get(group) ?? new Map<string, ChannelView[]>()
    const siblings = sections.get(parent) ?? []
    siblings.push(channel)
    sections.set(parent, siblings)
    groups.set(group, sections)
  }
  return { topLevel, groups }
}
