import { createHash } from 'node:crypto'
import type { BoardEventView, Watcher } from '@vercel/board'

export type NotifyOptions = {
  url: string
  tails: string[]
  ignorePrincipal?: string
}

export function notifyFromEnv(env: NodeJS.ProcessEnv): NotifyOptions | undefined {
  const url = env.BOARD_NOTIFY_URL?.trim()
  if (!url) return
  const endpoint = URL.parse(url)
  if (endpoint?.protocol !== 'https:' || endpoint.username || endpoint.password)
    throw new Error('BOARD_NOTIFY_URL must be an HTTPS URL without user info')
  const tails = (env.BOARD_NOTIFY_TAILS ?? '').split('\n').map((tail) => tail.trim()).filter(Boolean)
  if (tails.length === 0) throw new Error('BOARD_NOTIFY_URL needs BOARD_NOTIFY_TAILS too')
  return { url: endpoint.href, tails, ignorePrincipal: env.BOARD_NOTIFY_IGNORE_PRINCIPAL?.trim() || undefined }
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

export function notifyWatchers({ url, tails, ignorePrincipal }: NotifyOptions): Record<string, Watcher> {
  const recent = new Map<string, Promise<void>>()
  const run = ({ event }: { event: BoardEventView }) => {
    const { type, cursor, message } = event
    if ((type !== 'message.posted' && type !== 'message.edited') || !message) return
    if (event.payload.by.principal === ignorePrincipal) return

    const existing = recent.get(cursor)
    if (existing) return existing
    const delivery = postNotification(url, { type, cursor, channel: message.channel, messageId: message.id }).catch((error) => {
      if (recent.get(cursor) === delivery) recent.delete(cursor)
      throw error
    })
    recent.set(cursor, delivery)
    if (recent.size > 1024) recent.delete(recent.keys().next().value!)
    return delivery
  }
  return Object.fromEntries(tails.map((tail) => [`notify-${createHash('sha256').update(tail).digest('hex').slice(0, 16)}`, { tail, run }]))
}
