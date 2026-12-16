import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as boardLocal from '@vercel/board/backend-local'
import { DIRECTORY_MAX_AGE, domainOf, gitlabDirectorySource, isGoogleSubject, readDirectory, type GitLabDirectory } from './directory.ts'

export function workflowNamesFromEnv(raw?: string): ReadonlyMap<string, string> | undefined {
  if (raw === undefined) return
  const error = new Error('BOARD_WORKFLOW_NAMES must map full OIDC actor IDs to display names')
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw error
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw error
  const names = new Map<string, string>()
  for (const [id, name] of Object.entries(value)) {
    if (!/^oidc:[^:\s]+:[^\s+\]]+$/.test(id) || typeof name !== 'string' || !name.trim() || name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name))
      throw error
    names.set(id, name.trim())
  }
  return names
}

const GOOGLE_PROOF_MAX_AGE = 30 * 24 * 60 * 60 * 1000
const GOOGLE_PROOF_RENEWAL_WINDOW = 7 * 24 * 60 * 60 * 1000

type BindingStatus = 'pending' | 'linked' | 'quarantined'
type Person = { id: string; handle: string; email: string | null; subject: string | null; oauth_proof_at: number | null; status: BindingStatus }
type GitLabAccount = { id: number; canonical: string; handle: string }

export type IdentityOptions = { directoryFile?: string; gitlabApiUrl?: string; domain: string; dir: string | null; clock?: () => number }

function openIdentityDb(dir: string | null): DatabaseSync {
  if (dir === null) return new DatabaseSync(':memory:')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'identity.db')
  closeSync(openSync(path, 'a', 0o600))
  return new DatabaseSync(path)
}

function hasBoardHistory(dir: string | null): boolean {
  if (dir === null) return false
  const path = join(dir, 'local.db')
  if (!existsSync(path)) return false
  try {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      return db.prepare("SELECT 1 FROM a2_events LIMIT 1").get() !== undefined
    } finally {
      db.close()
    }
  } catch {
    return true
  }
}

export function resetGitLabDirectory(dir: string | undefined, apiUrl: string | undefined) {
  const source = gitlabDirectorySource(apiUrl)
  if (!dir || !existsSync(join(dir, 'identity.db')) || !source) throw new Error('Set BOARD_DIR and the pinned GITLAB_API_URL to reset the GitLab directory')
  const db = openIdentityDb(dir)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    const result = db.prepare('UPDATE gitlab_directory_v2 SET disabled = 0, generated = NULL WHERE source = ? AND disabled = 1').run(source)
    if (!result.changes) throw new Error('No disabled GitLab directory for that API URL')
  } finally {
    db.close()
  }
}

export function createIdentityDb(options: IdentityOptions) {
  const source = gitlabDirectorySource(options.gitlabApiUrl)
  const { directoryFile } = options
  if (directoryFile && !source) throw new Error('GitLab directory needs a configured HTTPS GitLab API v4 URL')

  const db = openIdentityDb(options.dir)
  const now = options.clock ?? Date.now
  const domain = options.domain.toLowerCase()
  let invalidSnapshots = 0
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS google_person (
      id TEXT PRIMARY KEY, handle TEXT NOT NULL, email TEXT, subject TEXT, oauth_proof_at INTEGER,
      status TEXT NOT NULL DEFAULT 'pending'
    ) STRICT;
    CREATE INDEX IF NOT EXISTS google_person_subject ON google_person (subject);
    CREATE TABLE IF NOT EXISTS gitlab_account_v2 (
      id INTEGER PRIMARY KEY, handle TEXT NOT NULL, email TEXT NOT NULL, subject TEXT,
      seen INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', canonical TEXT
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gitlab_account_v2_subject ON gitlab_account_v2 (subject, status);
    CREATE TABLE IF NOT EXISTS gitlab_directory_v2 (
      source TEXT PRIMARY KEY, generated INTEGER, disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS binding_observations (status TEXT PRIMARY KEY, count INTEGER NOT NULL) STRICT;
  `)
  db.exec('BEGIN IMMEDIATE')
  try {
    const columns = db.prepare('PRAGMA table_info(google_person)').all()
    if (!columns.some(({ name }) => name === 'oauth_proof_at')) db.exec('ALTER TABLE google_person ADD COLUMN oauth_proof_at INTEGER')
    const directoryColumns = db.prepare('PRAGMA table_info(gitlab_directory_v2)').all()
    if (!directoryColumns.some(({ name }) => name === 'disabled'))
      db.exec('ALTER TABLE gitlab_directory_v2 ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0, 1))')
    if (source && !db.prepare('SELECT 1 FROM gitlab_directory_v2 LIMIT 1').get()) {
      const disabled = hasBoardHistory(options.dir)
      db.prepare('INSERT INTO gitlab_directory_v2 (source, disabled) VALUES (?, ?)').run(source, Number(disabled))
      if (disabled) console.warn('[board] GitLab directory disabled until the existing log source is confirmed')
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    db.close()
    throw error
  }
  const disableDirectory = db.prepare('UPDATE gitlab_directory_v2 SET disabled = 1 WHERE source <> ? AND disabled = 0')
  const directoryDisabled = db.prepare('SELECT disabled FROM gitlab_directory_v2 LIMIT 1')
  function observeSource(found: string) {
    if (disableDirectory.run(found).changes)
      console.warn('[board] GitLab directory disabled because its API URL changed')
  }
  if (options.gitlabApiUrl) observeSource(source ?? '')

  const getPerson = db.prepare('SELECT * FROM google_person WHERE id = ?')
  const observePerson = db.prepare(`
    INSERT INTO google_person (id, email, handle) VALUES (?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET email = excluded.email, handle = excluded.handle
  `)
  const prove = db.prepare("UPDATE google_person SET subject = ?, oauth_proof_at = ?, status = 'linked' WHERE id = ?")
  const quarantinePerson = db.prepare("UPDATE google_person SET status = 'quarantined' WHERE id = ? AND status <> 'quarantined'")
  const quarantineRivals = db.prepare("UPDATE google_person SET status = 'quarantined' WHERE subject = ? AND status <> 'quarantined'")
  const rival = db.prepare('SELECT id FROM google_person WHERE subject = ? AND id <> ? LIMIT 1')

  const directoryAt = db.prepare('SELECT generated FROM gitlab_directory_v2 WHERE source = ? AND disabled = 0')
  const saveDirectory = db.prepare('UPDATE gitlab_directory_v2 SET generated = ? WHERE source = ?')
  const existingGitLab = db.prepare('SELECT status FROM gitlab_account_v2 WHERE id = ?')
  const observeGitLab = db.prepare(`
    INSERT INTO gitlab_account_v2 (id, handle, email, subject, seen) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET handle = excluded.handle, email = excluded.email, seen = excluded.seen,
      status = CASE
        WHEN gitlab_account_v2.subject IS NOT NULL AND excluded.subject IS NOT NULL
          AND gitlab_account_v2.subject <> excluded.subject THEN 'quarantined'
        WHEN gitlab_account_v2.status IN ('pending', 'linked') AND gitlab_account_v2.subject IS NOT NULL
          AND excluded.subject IS NULL THEN 'retired'
        ELSE gitlab_account_v2.status
      END,
      subject = COALESCE(gitlab_account_v2.subject, excluded.subject)
    RETURNING status
  `)
  const retireMissing = db.prepare("UPDATE gitlab_account_v2 SET status = 'retired' WHERE seen < ? AND status IN ('pending', 'linked')")
  const quarantineGitLab = db.prepare(`
    UPDATE gitlab_account_v2 AS account SET status = 'quarantined'
    WHERE account.status IN ('pending', 'linked') AND account.subject IS NOT NULL AND (
      EXISTS (SELECT 1 FROM google_person AS person WHERE person.subject = account.subject
        AND (person.status = 'quarantined' OR person.email IS NOT account.email))
      OR EXISTS (SELECT 1 FROM gitlab_account_v2 AS rival
        WHERE rival.subject = account.subject AND rival.id <> account.id AND rival.seen = account.seen)
    )
  `)
  const linkGitLab = db.prepare(`
    UPDATE gitlab_account_v2 AS account SET canonical = person.id, status = 'linked'
    FROM google_person AS person
    WHERE account.status = 'pending' AND account.seen >= ?
      AND person.status = 'linked' AND account.subject = person.subject AND account.email = person.email
  `)
  const people = db.prepare("SELECT * FROM google_person WHERE email IS NOT NULL AND status = 'linked' AND oauth_proof_at >= ?")
  const linked = db.prepare("SELECT id, canonical, handle FROM gitlab_account_v2 WHERE status = 'linked' AND seen = ?")
  const gitlabForPerson = db.prepare(`
    SELECT handle, status FROM gitlab_account_v2
    WHERE seen = ? AND subject = ? AND (status = 'quarantined' OR (status = 'linked' AND canonical = ?))
    ORDER BY status LIMIT 1
  `)
  const countBinding = db.prepare(`
    INSERT INTO binding_observations VALUES (?, ?)
    ON CONFLICT (status) DO UPDATE SET count = count + excluded.count
  `)
  const bindingCounts = db.prepare('SELECT status, count FROM binding_observations')
  const gitlabCounts = db.prepare('SELECT status, count(*) AS count FROM gitlab_account_v2 GROUP BY status')
  const peopleCounts = db.prepare('SELECT status, count(*) AS count FROM google_person GROUP BY status')
  const person = (id: string) => getPerson.get(id) as Person | undefined
  const currentProof = (person: Person | undefined, at: number) =>
    person?.status === 'linked' && person.oauth_proof_at !== null && person.oauth_proof_at >= at - GOOGLE_PROOF_MAX_AGE
  const freshDirectory = (at: number) => {
    const generated = directoryFile && source ? directoryAt.get(source)?.generated : undefined
    return typeof generated === 'number' && at - generated <= DIRECTORY_MAX_AGE ? generated : null
  }
  const count = (status: 'pending' | 'quarantined', changes: number | bigint) => {
    if (Number(changes) > 0) countBinding.run(status, changes)
  }

  function transaction<T>(write: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function reconcile(at: number) {
    count('quarantined', quarantineGitLab.run().changes)
    if (directoryFile && source && directoryAt.get(source)) linkGitLab.run(at - DIRECTORY_MAX_AGE)
  }

  function accept(snapshot: GitLabDirectory) {
    if (snapshot.source !== source) {
      observeSource(snapshot.source)
      invalidSnapshots += 1
      return
    }
    const generated = Date.parse(snapshot.generatedAt)
    const at = now()
    if (at - generated > DIRECTORY_MAX_AGE) return
    transaction(() => {
      const directory = directoryAt.get(snapshot.source)
      if (!directory) return
      const previous = directory.generated
      if (typeof previous === 'number' && previous >= generated) return
      for (const { id, username, email, googleSubject } of snapshot.users) {
        if (domainOf(email) !== domain) continue
        const before = existingGitLab.get(id)?.status
        const after = observeGitLab.get(id, username, email, googleSubject, generated)?.status
        if (after === 'pending' || after === 'quarantined') count(after, Number(before !== after))
      }
      retireMissing.run(generated)
      saveDirectory.run(generated, snapshot.source)
      reconcile(at)
    })
  }

  const refresh = directoryFile && source ? readDirectory(directoryFile, accept, () => {
    invalidSnapshots += 1
    console.warn('[board] rejected a GitLab directory snapshot')
  }, now) : () => Promise.resolve()

  function linkGoogle(id: string, subject: string, email: string): boolean {
    if (!isGoogleSubject(subject)) return false
    return transaction(() => {
      const current = person(id)
      if (!current || current.status === 'quarantined') return false
      const at = now()
      if (current.email !== email || (current.subject !== null && current.subject !== subject)) {
        if (current.subject === subject || (current.email === email && currentProof(current, at))) {
          count('quarantined', quarantinePerson.run(id).changes)
          reconcile(at)
        }
        return false
      }
      if (rival.get(subject, id)) {
        count('quarantined', quarantinePerson.run(id).changes)
        count('quarantined', quarantineRivals.run(subject).changes)
        reconcile(now())
        return false
      }
      prove.run(subject, at, id)
      reconcile(at)
      return true
    })
  }

  return {
    async authkit(id: string, email: string | null, handle: string) {
      await refresh()
      transaction(() => {
        const previous = person(id)
        observePerson.run(id, email, handle)
        if (!previous) count('pending', 1)
        if (previous?.subject && previous.email !== email) {
          count('quarantined', quarantinePerson.run(id).changes)
          reconcile(now())
        }
      })
    },
    linkGoogle,
    shouldLinkGoogle(id: string, email: string) {
      const current = person(id)
      if (current?.email !== email || current.status === 'quarantined') return false
      return current.oauth_proof_at === null || current.oauth_proof_at + GOOGLE_PROOF_MAX_AGE <= now() + GOOGLE_PROOF_RENEWAL_WINDOW
    },
    googleLinked(id: string) {
      return currentProof(person(id), now())
    },
    async accountLinks(id: string) {
      await refresh()
      const current = person(id)
      if (current?.status === 'quarantined') return { status: 'quarantined' } as const
      if (!current?.email || !current.subject || current.oauth_proof_at === null) return { status: 'pending' } as const
      const at = now()
      const proof = { email: current.email, expiresAt: current.oauth_proof_at + GOOGLE_PROOF_MAX_AGE }
      if (!currentProof(current, at)) return { status: 'expired', ...proof } as const
      const generated = freshDirectory(at)
      const row = generated === null ? undefined : gitlabForPerson.get(generated, current.subject, id)
      const gitlab = row?.status === 'quarantined' ? { status: 'quarantined' } as const
        : typeof row?.handle === 'string' ? { status: 'linked', username: row.handle } as const : null
      return {
        status: 'linked', ...proof, gitlab,
        chatId: `gchat:user:users/${current.subject}`,
      } as const
    },
    async snapshot(excluded?: ReadonlySet<string>, workflowNames?: ReadonlyMap<string, string>) {
      if (typeof boardLocal.IdentitySnapshot !== 'function') throw new Error('Identity linking needs a Board package built from the same checkout')
      await refresh()
      const at = now()
      const entries = new Map<string, boardLocal.LinkedPerson & { accounts: boardLocal.LinkedAccount[] }>()
      for (const { id, handle, subject } of people.all(at - GOOGLE_PROOF_MAX_AGE) as Person[]) {
        if (!subject || excluded?.has(id)) continue
        entries.set(id, { actor: { id, handle, name: handle, avatar: null }, accounts: [{ id: `gchat:user:users/${subject}` }] })
      }
      const generated = freshDirectory(at)
      if (generated !== null) {
        for (const { id, canonical, handle } of linked.all(generated) as GitLabAccount[])
          entries.get(canonical)?.accounts.push({ id: `gitlab:user:${id}`, handle })
      }
      return new boardLocal.IdentitySnapshot([...entries.values()], workflowNames)
    },
    async metrics() {
      await refresh()
      const generated = directoryFile && source ? directoryAt.get(source)?.generated : undefined
      const age = typeof generated === 'number' ? [`board_gitlab_directory_age_seconds ${Math.max(0, (now() - generated) / 1000)}`] : []
      const counts = new Map(bindingCounts.all().map(({ status, count }) => [status, count]))
      return [
        ...age,
        `board_gitlab_directory_disabled ${directoryDisabled.get()?.disabled ?? 0}`,
        `board_gitlab_directory_rejected_total ${invalidSnapshots}`,
        '# TYPE board_identity_bindings_total counter',
        ...['pending', 'quarantined'].map((status) => `board_identity_bindings_total{status="${status}"} ${counts.get(status) ?? 0}`),
        ...[['authkit', peopleCounts.all()], ['gitlab', gitlabCounts.all()]].flatMap(([source, rows]) =>
          (rows as { status: string; count: number }[]).map(({ status, count }) => `board_identity_accounts{source="${source}",status="${status}"} ${count}`)),
      ].join('\n') + '\n'
    },
    close: () => db.close(),
  }
}

export type IdentityDb = ReturnType<typeof createIdentityDb>
