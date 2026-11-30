import { createHash } from 'node:crypto'
import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export type GitLabDelivery = { id: string; event: string; body: string }

type Pending = GitLabDelivery & { attempt: number; next: number }
type ApplyOnce = (eventId: string, apply: () => Promise<boolean>) => Promise<void>

const INBOX_NAME = 'gitlab-inbox.db'
const MAX_ATTEMPTS = 10
const MAX_QUEUED_BYTES = 16 * 1024 * 1024
const DELIVERY_OVERHEAD_BYTES = 1024

function privateInboxPath(boardDir: string) {
  const dir = join(boardDir, 'gitlab-inbox')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  const path = join(dir, INBOX_NAME)
  closeSync(openSync(path, 'a', 0o600))
  chmodSync(path, 0o600)
  for (const suffix of ['-journal', '-wal', '-shm']) {
    try {
      chmodSync(path + suffix, 0o600)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return path
}

export function gitlabInbox(
  dir: string | { memory: true },
  process: (delivery: GitLabDelivery, once: ApplyOnce) => Promise<void>,
  exhausted: () => void,
) {
  const path = typeof dir === 'string' ? privateInboxPath(dir) : ':memory:'
  const db = new DatabaseSync(path)
  if (typeof dir === 'string') {
    try {
      const mode = db.prepare('PRAGMA journal_mode = DELETE').get()?.journal_mode
      if (mode !== 'delete') throw new Error('GitLab inbox could not switch to DELETE journal mode')
    } catch (error) {
      db.close()
      throw error
    }
  }
  db.exec(`
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS deliveries (
      id TEXT NOT NULL UNIQUE,
      event TEXT NOT NULL,
      body TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 0,
      next INTEGER NOT NULL DEFAULT 0,
      bytes INTEGER NOT NULL DEFAULT 0,
      accepted INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS completed_events (id BLOB PRIMARY KEY) WITHOUT ROWID;
  `)

  const insert = db.prepare(`
    INSERT INTO deliveries (id, event, body, bytes, accepted)
    SELECT ?, ?, ?, ?, ?
    WHERE (SELECT coalesce(sum(bytes), 0) FROM deliveries) + ? <= ?
    ON CONFLICT (id) DO NOTHING
  `)
  const queued = db.prepare('SELECT 1 FROM deliveries WHERE id = ?')
  const first = db.prepare('SELECT id, event, body, attempt, next FROM deliveries ORDER BY rowid LIMIT 1')
  const oldest = db.prepare('SELECT accepted FROM deliveries ORDER BY rowid LIMIT 1')
  const remove = db.prepare('DELETE FROM deliveries WHERE id = ?')
  const retry = db.prepare('UPDATE deliveries SET attempt = ?, next = ? WHERE id = ?')
  const completed = db.prepare('SELECT 1 FROM completed_events WHERE id = ?')
  const markCompleted = db.prepare('INSERT OR IGNORE INTO completed_events (id) VALUES (?)')
  let timer: NodeJS.Timeout | undefined
  let running = false

  function wake(delay = 0) {
    if (running || timer) return
    timer = setTimeout(() => {
      timer = undefined
      void drain()
    }, delay).unref()
  }

  async function drain() {
    running = true
    let delay: number | undefined
    try {
      const delivery = first.get() as Pending | undefined
      if (!delivery) return
      delay = Math.max(0, delivery.next - Date.now())
      if (delay > 0) return
      await handle(delivery)
    } catch {
      console.error('[board] could not update the GitLab inbox')
      delay = 1_000
    } finally {
      running = false
      if (delay !== undefined) wake(delay)
    }
  }

  async function once(eventId: string, apply: () => Promise<boolean>) {
    const digest = createHash('sha256').update(eventId).digest()
    if (completed.get(digest)) return
    if (await apply()) markCompleted.run(digest)
  }

  async function handle(delivery: Pending) {
    try {
      await process(delivery, once)
    } catch {
      const attempt = delivery.attempt + 1
      const willRetry = attempt < MAX_ATTEMPTS
      const reason = willRetry ? 'attempt_failed' : 'retry_exhausted'
      const { id, event } = delivery
      console.error(`[board] GitLab delivery failed ${JSON.stringify({ id, event, reason })}`)
      if (willRetry) {
        const delay = Math.min(30_000, 250 * 2 ** (attempt - 1))
        retry.run(attempt, Date.now() + delay, delivery.id)
        return
      }
      remove.run(delivery.id)
      exhausted()
      return
    }
    remove.run(delivery.id)
  }

  wake()
  return {
    enqueue({ id, event, body }: GitLabDelivery) {
      const bytes = Buffer.byteLength(id) + Buffer.byteLength(event) + Buffer.byteLength(body) + DELIVERY_OVERHEAD_BYTES
      const result = insert.run(id, event, body, bytes, Date.now(), bytes, MAX_QUEUED_BYTES)
      if (!result.changes && !queued.get(id)) return false
      wake()
      return true
    },
    oldestAgeSeconds() {
      const found = oldest.get()
      return found ? Math.max(0, Date.now() - Number(found.accepted)) / 1000 : 0
    },
  }
}
