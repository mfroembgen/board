import { createHash } from 'node:crypto'
import type { BoardEventView, Watcher } from '@vercel/board'

export type NotifyTarget = {
  name: string
  url: string
  tails: string[]
  ignorePrincipal?: string
}

export function notifyFromEnv(env: NodeJS.ProcessEnv): NotifyTarget[] {
  const configured = env.BOARD_NOTIFY_TARGETS?.trim()
  if (!configured) {
    if (env.BOARD_NOTIFY_URL?.trim()) throw new Error('BOARD_NOTIFY_URL was replaced by BOARD_NOTIFY_TARGETS and a URL for each target')
    return []
  }
  const names = configured.split(',').map((name) => name.trim())
  if (new Set(names).size !== names.length) throw new Error('BOARD_NOTIFY_TARGETS contains a duplicate name')
  return names.map((name) => {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name))
      throw new Error('BOARD_NOTIFY_TARGETS names must start with a lowercase letter and have at most 40 lowercase letters, digits or hyphens')
    const prefix = `BOARD_NOTIFY_${name.toUpperCase().replaceAll('-', '_')}`
    const endpoint = URL.parse(env[`${prefix}_URL`]?.trim() ?? '')
    if (endpoint?.protocol !== 'https:' || endpoint.username || endpoint.password)
      throw new Error(`${prefix}_URL must be an HTTPS URL without user info`)
    const expressions = env[`${prefix}_TAILS`] ?? ''
    const tails = expressions.split('\n').map((tail) => tail.trim()).filter(Boolean)
    if (tails.length === 0) throw new Error(`${prefix}_TAILS needs at least one watcher expression`)
    return { name, url: endpoint.href, tails, ignorePrincipal: env[`${prefix}_IGNORE_PRINCIPAL`]?.trim() || undefined }
  })
}

type Notification = {
  type: 'message.posted' | 'message.edited'
  cursor: string
  channel: string
  messageId: string
}

async function postNotification(url: string, notification: Notification) {
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(notification),
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    })
  } catch {
    throw new Error('notification request failed')
  }
  void response.body?.cancel().catch(() => {})
  if (!response.ok) throw new Error(`notification returned HTTP ${response.status}`)
}

export function notifyWatchers(targets: NotifyTarget[]): Record<string, Watcher> {
  return Object.fromEntries(targets.flatMap(targetWatchers))
}

function targetWatchers({ name, url, tails, ignorePrincipal }: NotifyTarget): [string, Watcher][] {
  const recent = new Map<string, Promise<void>>()
  const run = ({ event }: { event: BoardEventView }) => {
    const { type, cursor, message } = event
    if ((type !== 'message.posted' && type !== 'message.edited') || !message) return
    if (event.payload.by.principal === ignorePrincipal) return

    const existing = recent.get(cursor)
    if (existing) return existing
    const notification = { type, cursor, channel: message.channel, messageId: message.id } satisfies Notification
    const delivery = postNotification(url, notification).catch((error) => {
      if (recent.get(cursor) === delivery) recent.delete(cursor)
      throw error
    })
    recent.set(cursor, delivery)
    if (recent.size > 1024) recent.delete(recent.keys().next().value!)
    return delivery
  }
  return tails.map((tail) => [`notify-${name}-${createHash('sha256').update(tail).digest('hex').slice(0, 16)}`, { tail, run }])
}
