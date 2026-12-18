// A self-hosted board: @vercel/board on a disk of its own, for people (AuthKit) and machines (OIDC grants).
import { createHash, timingSafeEqual } from 'node:crypto'
import { board } from '@vercel/board'
import { oidcTokens, type OidcTokensOptions } from '@vercel/board/access'
import * as boardLocal from '@vercel/board/backend-local'
import { decodeJwt } from 'jose'
import { browser, type BrowserOptions } from './browser.ts'
import { createIdentityDb } from './identity.ts'
import type { GoogleLinkOptions } from './google-identity.ts'
import { authkitPeople, type PeopleOptions } from './people.ts'
import { drops } from './drops.ts'
import { notifyWatchers, type NotifyTarget } from './notify.ts'
import { syncEntries, triage, type SyncOptions } from './sync.ts'

export type AppOptions = {
  /** The board's public URL, which every token's audience must equal. */
  url: string
  /** Where the SQLite log and attachments live; `memory` keeps them in memory, for tests. */
  dir: string | { memory: true }
  people: Omit<PeopleOptions, 'audience'>
  /** Keys for grant-named issuers, for tests. Default: each issuer's published JWKS. */
  machines?: OidcTokensOptions
  browser?: Pick<BrowserOptions, 'clientId' | 'label'>
  sync?: SyncOptions
  notify?: NotifyTarget[]
  workflowNames?: ReadonlyMap<string, string> | undefined
  identityMetricsToken?: string
  identity?: {
    directoryFile?: string
    gitlabApiUrl?: string
    googleLink?: Omit<GoogleLinkOptions, 'domain'>
  }
}

/**
 * Ends an event stream when the token that opened it expires. The board checks a token once per request,
 * and people carry no expiry of their own (what they schedule must outlive their token), so without
 * this an open stream would outlast the token by up to the board's stream limit.
 */
function untilExpiry(request: Request, response: Response): Response {
  if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) return response
  let exp: number | undefined
  try {
    exp = decodeJwt(request.headers.get('authorization')?.replace(/^Bearer /i, '') ?? '').exp
  } catch {
    return response
  }
  // Past setTimeout's 24.8-day limit the timer would fire at once; the board ends a stream far sooner anyway.
  const remaining = exp === undefined ? Infinity : exp * 1000 - Date.now()
  if (remaining > 2 ** 31 - 1) return response
  let end = () => {}
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>({ start: (controller) => void (end = () => controller.terminate()) })
  // At expiry, terminate: the client sees a clean end at once, even with a write pending, and the pipe
  // fails and cancels the board's stream. The pipe settles however the stream ends, and clears the timer.
  const timer = setTimeout(() => {
    try {
      end()
    } catch {}
  }, Math.max(0, remaining))
  void response.body
    .pipeTo(writable)
    .catch(() => {})
    .finally(() => clearTimeout(timer))
  return new Response(readable, response)
}

const prometheus = (text: string) => new Response(text, { headers: { 'content-type': 'text/plain; version=0.0.4' } })

export function createApp(options: AppOptions) {
  const basePath = new URL(options.url).pathname.replace(/\/+$/, '')
  const dir = typeof options.dir === 'string' ? options.dir : null
  const domain = options.people.domain.toLowerCase()
  const gitlabApiUrl = options.sync?.gitlab?.apiUrl ?? options.identity?.gitlabApiUrl
  if (!options.identity && gitlabApiUrl && dir !== null)
    createIdentityDb({ dir, domain, gitlabApiUrl }).close()
  const identities = options.identity ? createIdentityDb({
    dir, domain,
    directoryFile: options.identity.directoryFile,
    gitlabApiUrl,
  }) : undefined
  const unresolved = new Set<string>()
  const observe: PeopleOptions['observe'] = identities && (async (id, email, handle) => {
    try {
      await identities.authkit(id, email, handle)
      unresolved.delete(id)
      return true
    } catch {
      unresolved.add(id)
      return false
    }
  })
  const { workflowNames } = options
  const fixed = !identities && workflowNames?.size ? new boardLocal.IdentitySnapshot([], workflowNames) : undefined
  const resolve = identities
    ? () => identities.snapshot(unresolved, workflowNames)
    : fixed && (() => fixed)
  const people = authkitPeople({ ...options.people, audience: options.url, ...(observe ? { observe } : {}) })
  // CI jobs and pods: OIDC tokens for the board's URL from an issuer a grant names, with what that grant gives.
  const machines = oidcTokens(options.machines)
  const dropped = drops()
  const triageChannel = options.sync?.triageChannel
  const rootOf = async (message: string): Promise<import('@vercel/board').MessageView> => {
    const thread = await team.thread(message)
    return thread.message
  }
  const { sync, watch } = syncEntries(options.sync ?? {}, options.url, dropped, rootOf, resolve)
  const team = board({
    backend: boardLocal.local({ ...(dir !== null ? { dir } : { memory: true }), identities: resolve }),
    url: options.url,
    basePath,
    authenticate: async (request) => (await people.authenticate(request)) ?? (await machines(request)),
    sync,
    watch: {
      ...watch,
      ...(triageChannel ? { triage: triage(triageChannel) } : {}),
      ...notifyWatchers(options.notify ?? []),
    },
  })

  const serve = async (request: Request) => untilExpiry(request, await team.fetch(request))
  const page = browser({
    ...options.browser,
    url: options.url,
    issuer: options.people.issuer,
    team,
    serve,
    dir,
    ...(identities && options.identity?.googleLink ? {
      googleChat: { identities, options: { ...options.identity.googleLink, domain }, verifiedEmail: people.verifiedEmail },
    } : {}),
    ...(options.people.fetch ? { fetch: options.people.fetch } : {}),
  })

  const fetch = async (request: Request) => {
    const { pathname } = new URL(request.url)
    if (pathname === '/healthz') return new Response('ok')
    if (pathname === '/metrics') return prometheus(dropped.metrics())
    if (pathname === basePath || pathname.startsWith(`${basePath}/`)) return serve(request)
    return page(request)
  }

  const digest = (token: string) => createHash('sha256').update(token).digest()
  const metricsToken = options.identityMetricsToken && digest(options.identityMetricsToken)
  const identityMetrics = async (request: Request) => {
    if (!identities || !metricsToken || new URL(request.url).pathname !== '/metrics') return new Response(null, { status: 404 })
    const bearer = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1]
    if (!bearer || !timingSafeEqual(metricsToken, digest(bearer)))
      return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer' } })
    return prometheus(await identities.metrics())
  }

  return { fetch, identityMetrics }
}
