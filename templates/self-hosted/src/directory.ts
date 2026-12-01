import { readFile, stat } from 'node:fs/promises'

export type DirectoryUser = { id: number; username: string; email: string; googleSubject: string | null }
export type GitLabDirectory = { version: 2; source: string; generatedAt: string; users: DirectoryUser[] }

export const DIRECTORY_MAX_AGE = 60 * 60 * 1000
export const DIRECTORY_MAX_BYTES = 900 * 1024
export const GITLAB_USERNAME = /^[a-z0-9_][a-z0-9_.-]{0,254}$/i

export function emailAddress(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 254 || value.trim() !== value) return null
  const email = value.toLowerCase()
  if (!/^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email)) return null
  const [local, host] = email.split('@') as [string, string]
  if (local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null
  return host.split('.').every((label) => label.length <= 63 && !label.startsWith('-') && !label.endsWith('-')) ? email : null
}

export const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1)

export const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null

export const directoryId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id > 0

export const isGoogleSubject = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 30 && !/\D/.test(value)

export function gitlabDirectorySource(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const url = URL.parse(value)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return null
  const path = url.pathname.replace(/\/+$/, '')
  return path.endsWith('/api/v4') ? url.origin + path : null
}

export function directoryUser(value: unknown): DirectoryUser {
  const { id, username, email: primary, googleSubject } = record(value) ?? {}
  const email = emailAddress(primary)
  if (!directoryId(id) || typeof username !== 'string' || !GITLAB_USERNAME.test(username) || !email || (googleSubject !== null && !isGoogleSubject(googleSubject)))
    throw new Error('GitLab directory has an invalid user or lacks a private primary email')
  return { id, username, email, googleSubject }
}

export function parseDirectory(json: string, expectedSource?: string, at = Date.now()): GitLabDirectory {
  if (Buffer.byteLength(json) > DIRECTORY_MAX_BYTES) throw new Error('GitLab directory exceeds its size limit')
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    throw new Error('GitLab directory is not valid JSON')
  }
  const { version, source: rawSource, generatedAt, users } = record(value) ?? {}
  const source = gitlabDirectorySource(rawSource)
  const timestamp = typeof generatedAt === 'string' ? Date.parse(generatedAt) : NaN
  if (version !== 2 || !source || rawSource !== source || (expectedSource !== undefined && source !== expectedSource) || typeof generatedAt !== 'string' || !Number.isFinite(timestamp) || timestamp > at + 60_000
      || new Date(timestamp).toISOString() !== generatedAt || !Array.isArray(users))
    throw new Error('GitLab directory has an invalid envelope')
  const rows = users.map(directoryUser)
  const names = new Set<string>()
  let previous = 0
  for (const { id, username } of rows) {
    const name = username.toLowerCase()
    if (id <= previous || names.has(name)) throw new Error('GitLab directory has duplicate or unordered users')
    previous = id
    names.add(name)
  }
  return { version, source, generatedAt, users: rows }
}

export function readDirectory(path: string, accept: (snapshot: GitLabDirectory) => void, report: () => void, now = Date.now) {
  let last = ''
  let current: Promise<void> | undefined
  async function refresh() {
    try {
      const file = await stat(path)
      const stamp = `${file.ino}:${file.mtimeMs}:${file.size}`
      if (stamp === last) return
      if (file.size > DIRECTORY_MAX_BYTES) {
        last = stamp
        return report()
      }
      const json = await readFile(path, 'utf8')
      let snapshot: GitLabDirectory
      try {
        snapshot = parseDirectory(json, undefined, now())
      } catch {
        last = stamp
        return report()
      }
      accept(snapshot)
      last = stamp
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') report()
      else last = ''
    }
  }
  return () => (current ??= refresh().finally(() => { current = undefined }))
}
