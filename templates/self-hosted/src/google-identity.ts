import { createHash, randomBytes } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose'
import { domainOf, emailAddress, isGoogleSubject, record } from './directory.ts'

const googleIssuers = ['https://accounts.google.com', 'accounts.google.com']
const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'))

async function verifiedGoogleUser(
  token: unknown, audience: string, domain: string, key: JWTVerifyGetKey = googleKeys, nonce: string,
): Promise<{ subject: string; email: string } | null> {
  if (typeof token !== 'string' || token.length > 8192) return null
  try {
    const { payload } = await jwtVerify(token, key, {
      issuer: googleIssuers,
      audience,
      algorithms: ['RS256'],
      requiredClaims: ['sub', 'exp', 'email', 'email_verified', 'hd'],
    })
    const subject = payload.sub
    if (!isGoogleSubject(subject)) return null
    const email = emailAddress(payload.email)
    if (!email || domainOf(email) !== domain || payload.hd !== domain || payload.email_verified !== true
        || payload.aud !== audience || (payload.azp !== undefined && payload.azp !== audience) || payload.nonce !== nonce)
      return null
    return { subject, email }
  } catch {
    return null
  }
}

export type GoogleLinkOptions = { clientId: string; clientSecret: string; domain: string; fetch?: typeof fetch; key?: JWTVerifyGetKey }
type Pending = { session: string; principal: string; verifier: string; nonce: string; until: number; returnTo?: string }
const LINK_MS = 10 * 60 * 1000

export function googleLink(options: GoogleLinkOptions, redirectUri: string) {
  const pending = new Map<string, Pending>()
  const request = options.fetch ?? fetch
  const domain = options.domain.toLowerCase()
  const random = () => randomBytes(32).toString('base64url')

  async function verify(params: URLSearchParams, expected: Pending) {
    const code = params.get('code')
    if (!code || params.has('error')) return null
    try {
      const response = await request('https://oauth2.googleapis.com/token', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
        body: new URLSearchParams({
          client_id: options.clientId, client_secret: options.clientSecret, redirect_uri: redirectUri,
          grant_type: 'authorization_code', code_verifier: expected.verifier, code,
        }),
      })
      if (!response.ok) return null
      const tokens = record(await response.json())
      return verifiedGoogleUser(tokens?.id_token, options.clientId, domain, options.key, expected.nonce)
    } catch {
      return null
    }
  }

  return {
    start(session: string, principal: string, silent?: { email: string; returnTo: string }) {
      const now = Date.now()
      for (const [id, link] of pending) {
        if (link.until <= now || link.session === session) pending.delete(id)
      }
      if (pending.size >= 1000) return null
      const state = random()
      const nonce = random()
      const verifier = random()
      pending.set(state, { session, principal, verifier, nonce, until: now + LINK_MS, returnTo: silent?.returnTo })
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
      url.search = new URLSearchParams({
        client_id: options.clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'openid email',
        state, nonce, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
        hd: domain,
        ...(silent ? { prompt: 'none', login_hint: silent.email } : { prompt: 'select_account' }),
      }).toString()
      return url
    },
    async complete(url: URL, session: string, principal: string) {
      const state = url.searchParams.get('state') ?? ''
      const expected = pending.get(state)
      if (expected?.session !== session || expected.principal !== principal) return null
      pending.delete(state)
      if (expected.until < Date.now()) return null
      return { verified: await verify(url.searchParams, expected), returnTo: expected.returnTo }
    },
  }
}
