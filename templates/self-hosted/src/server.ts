import { serve } from 'srvx'
import { createApp } from './app.ts'
import { syncFromEnv } from './sync.ts'

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback
  if (!value) throw new Error(`${name} is required`)
  return value
}

const { BOARD_GITLAB_DIRECTORY_FILE, GOOGLE_CHAT_LINK_CLIENT_ID, GOOGLE_CHAT_LINK_CLIENT_SECRET } = process.env
const googleLink = GOOGLE_CHAT_LINK_CLIENT_ID || GOOGLE_CHAT_LINK_CLIENT_SECRET
  ? { clientId: env('GOOGLE_CHAT_LINK_CLIENT_ID'), clientSecret: env('GOOGLE_CHAT_LINK_CLIENT_SECRET') }
  : undefined
const identity = BOARD_GITLAB_DIRECTORY_FILE || googleLink
  ? { directoryFile: BOARD_GITLAB_DIRECTORY_FILE, gitlabApiUrl: process.env.GITLAB_API_URL, chatAudience: googleLink }
  : undefined

serve({
  port: Number(env('PORT', '4100')),
  hostname: env('HOST', '0.0.0.0'),
  fetch: createApp({
    url: env('BOARD_PUBLIC_URL'),
    dir: env('BOARD_DIR', '.board'),
    people: { issuer: env('AUTHKIT_ISSUER'), domain: env('TEAM_DOMAIN') },
    browser: { clientId: process.env.AUTHKIT_CLIENT_ID || undefined, label: process.env.SIGN_IN_LABEL || undefined },
    sync: syncFromEnv(process.env),
    identity,
  }),
})
