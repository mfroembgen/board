import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'
import { directoryUser, domainOf, emailAddress, gitlabDirectorySource, isGoogleSubject, parseDirectory, record, type DirectoryUser, type GitLabDirectory } from '../src/directory.ts'

const QUERY = 'pagination=keyset&order_by=id&sort=asc&per_page=100&active=true&exclude_internal=true&without_project_bots=true&humans=true'
const KEY = 'directory.json'
const SERVICE_ACCOUNT = '/var/run/secrets/kubernetes.io/serviceaccount'

class ExportError extends Error {}

export function directoryToken(token: string): string {
  if (!token || token.length > 8192 || /[^!-~]/.test(token)) throw new ExportError('Invalid GitLab directory exporter credentials')
  return token
}

function userSubject(value: unknown): string | null {
  if (!Array.isArray(value)) throw new ExportError('GitLab users response lacks private identities')
  const google = value.flatMap((identity) => record(identity)?.provider === 'google_oauth2' ? [record(identity)?.extern_uid] : [])
  if (!google.length) return null
  if (google.length !== 1 || !isGoogleSubject(google[0])) throw new ExportError('GitLab users response has an invalid Google identity')
  return google[0]
}

function nextPage(response: Response, endpoint: URL, lastId: number): URL | null {
  const link = response.headers.get('link')
  if (!link) {
    if (response.headers.get('x-next-page') || response.headers.get('x-next-cursor')) throw new ExportError('GitLab directory is missing a next-page link')
    return null
  }
  const match = /^\s*<([^>]+)>;\s*rel="next"\s*$/.exec(link)
  const next = match && URL.parse(match[1]!, endpoint)
  if (!next || next.origin !== endpoint.origin || next.pathname !== endpoint.pathname || next.username || next.password || next.hash
      || next.searchParams.size !== endpoint.searchParams.size + 1 || next.searchParams.get('id_after') !== String(lastId)
      || [...endpoint.searchParams].some(([key, value]) => next.searchParams.get(key) !== value))
    throw new ExportError('GitLab directory supplied an invalid next-page link')
  return next
}

export async function collectDirectory(options: {
  apiUrl: string
  domains: string[]
  token: string
  fetch?: typeof fetch
  now?: () => Date
}): Promise<GitLabDirectory> {
  const domains = new Set(options.domains.map((domain) => domain.trim().toLowerCase()))
  if (!domains.size || [...domains].some((domain) => !emailAddress(`check@${domain}`))) throw new ExportError('GitLab directory needs valid allowed domains')
  const source = gitlabDirectorySource(options.apiUrl)
  if (!source) throw new ExportError('GitLab directory needs an HTTPS GitLab API v4 URL')
  const endpoint = new URL(`${source}/users?${QUERY}`)
  const token = directoryToken(options.token)
  const users: DirectoryUser[] = []
  const request = options.fetch ?? fetch
  let lastId = 0
  let confirmingEnd = false
  for (let page: URL | null = endpoint; page;) {
    const response = await request(page, { headers: { 'private-token': token }, redirect: 'error', signal: AbortSignal.timeout(20_000) })
    if (!response.ok) throw new ExportError(`GitLab users answered ${response.status}`)
    const rows: unknown = await response.json().catch(() => {
      throw new ExportError('GitLab users returned invalid JSON')
    })
    if (!Array.isArray(rows) || rows.length > 100) throw new ExportError('GitLab users supplied an invalid page')
    if (confirmingEnd && (rows.length || nextPage(response, endpoint, lastId)))
      throw new ExportError('GitLab directory could not confirm the end of an unmarked full page')
    for (const row of rows) {
      const details = record(row) ?? {}
      const user = directoryUser({ ...details, googleSubject: userSubject(details.identities) })
      const { state, bot, confirmed_at } = details
      if (user.id <= lastId || typeof state !== 'string' || typeof bot !== 'boolean'
          || (confirmed_at !== null && (typeof confirmed_at !== 'string' || !Number.isFinite(Date.parse(confirmed_at)))))
        throw new ExportError('GitLab users supplied unordered IDs or invalid account fields')
      lastId = user.id
      if (state === 'active' && !bot && confirmed_at !== null && domains.has(domainOf(user.email))) users.push(user)
    }
    const next = nextPage(response, endpoint, lastId)
    if (next && !rows.length) throw new ExportError('GitLab users supplied a next page after an empty page')
    confirmingEnd = !next && rows.length === 100
    page = confirmingEnd ? new URL(`${endpoint}&id_after=${lastId}`) : next
  }
  const generatedAt = (options.now?.() ?? new Date()).toISOString()
  return parseDirectory(JSON.stringify({ version: 2, source, generatedAt, users }), source, Date.parse(generatedAt))
}

export async function updateSecret(snapshot: GitLabDirectory, url: URL, request: typeof fetch, token: string): Promise<void> {
  const validated = parseDirectory(JSON.stringify(snapshot), snapshot.source)
  const json = JSON.stringify(validated)
  const headers = { authorization: `Bearer ${directoryToken(token)}` }
  const current = await request(url, { headers, redirect: 'error', signal: AbortSignal.timeout(20_000) })
  if (!current.ok) throw new ExportError(`Reading the directory Secret answered ${current.status}`)
  const payload: unknown = await current.json().catch(() => {
    throw new ExportError('Reading the directory Secret returned invalid JSON')
  })
  const { metadata, data } = record(payload) ?? {}
  const resourceVersion = record(metadata)?.resourceVersion
  if (typeof resourceVersion !== 'string' || !resourceVersion) throw new ExportError('Directory Secret has no resource version')
  const existing = record(data)?.[KEY]
  if (typeof existing === 'string') {
    let previous: GitLabDirectory | undefined
    try { previous = parseDirectory(Buffer.from(existing, 'base64').toString('utf8'), validated.source) } catch {}
    if (previous && Date.parse(previous.generatedAt) >= Date.parse(validated.generatedAt)) return
  }
  const response = await request(url, {
    method: 'PATCH',
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
    headers: { ...headers, 'content-type': 'application/merge-patch+json' },
    body: JSON.stringify({ metadata: { resourceVersion }, data: { [KEY]: Buffer.from(json).toString('base64') } }),
  })
  if (!response.ok) throw new ExportError(`Updating the directory Secret answered ${response.status}`)
}

async function main() {
  const { GITLAB_API_URL, GITLAB_DIRECTORY_ALLOWED_DOMAINS, GITLAB_DIRECTORY_TOKEN_FILE, GITLAB_DIRECTORY_SECRET_NAME } = process.env
  if (!GITLAB_API_URL || !GITLAB_DIRECTORY_ALLOWED_DOMAINS || !GITLAB_DIRECTORY_TOKEN_FILE || !GITLAB_DIRECTORY_SECRET_NAME)
    throw new ExportError('Missing GitLab directory exporter settings')
  const token = directoryToken(await readFile(GITLAB_DIRECTORY_TOKEN_FILE, 'utf8'))
  const serviceToken = directoryToken(await readFile(`${SERVICE_ACCOUNT}/token`, 'utf8'))
  const snapshot = await collectDirectory({ apiUrl: GITLAB_API_URL, domains: GITLAB_DIRECTORY_ALLOWED_DOMAINS.split(','), token })
  const namespace = (await readFile(`${SERVICE_ACCOUNT}/namespace`, 'utf8')).trim()
  const ca = await readFile(`${SERVICE_ACCOUNT}/ca.crt`, 'utf8')
  setDefaultCACertificates([...getCACertificates('default'), ca])
  await updateSecret(snapshot, new URL(`https://kubernetes.default.svc/api/v1/namespaces/${encodeURIComponent(namespace)}/secrets/${encodeURIComponent(GITLAB_DIRECTORY_SECRET_NAME)}`), fetch, serviceToken)
  console.info(`Exported ${snapshot.users.length} GitLab directory users`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof ExportError ? error.message : 'GitLab directory export failed')
    process.exitCode = 1
  })
}
