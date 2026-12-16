import { serve } from 'srvx'
import { createApp, type AppOptions } from './app.ts'
import { workflowNamesFromEnv } from './identity.ts'
import { notifyFromEnv } from './notify.ts'
import { syncFromEnv } from './sync.ts'

function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback
  if (!value) throw new Error(`${name} is required`)
  return value
}

const { BOARD_GITLAB_DIRECTORY_FILE, BOARD_IDENTITY_METRICS_PORT, GOOGLE_CHAT_LINK_CLIENT_ID, GOOGLE_CHAT_LINK_CLIENT_SECRET } = process.env
const googleLink = GOOGLE_CHAT_LINK_CLIENT_ID || GOOGLE_CHAT_LINK_CLIENT_SECRET
  ? { clientId: env('GOOGLE_CHAT_LINK_CLIENT_ID'), clientSecret: env('GOOGLE_CHAT_LINK_CLIENT_SECRET') }
  : undefined
const identity: AppOptions['identity'] = BOARD_GITLAB_DIRECTORY_FILE || googleLink
  ? { directoryFile: BOARD_GITLAB_DIRECTORY_FILE, gitlabApiUrl: process.env.GITLAB_API_URL, googleLink }
  : undefined

const app = createApp({
  url: env('BOARD_PUBLIC_URL'),
  workflowNames: workflowNamesFromEnv(process.env.BOARD_WORKFLOW_NAMES),
  dir: env('BOARD_DIR', '.board'),
  people: { issuer: env('AUTHKIT_ISSUER'), domain: env('TEAM_DOMAIN') },
  browser: { clientId: process.env.AUTHKIT_CLIENT_ID || undefined, label: process.env.SIGN_IN_LABEL || undefined },
  sync: syncFromEnv(process.env),
  notify: notifyFromEnv(process.env),
  identity,
  identityMetricsToken: BOARD_IDENTITY_METRICS_PORT ? env('BOARD_IDENTITY_METRICS_TOKEN') : undefined,
})

const hostname = env('HOST', '0.0.0.0')
await serve({ port: Number(env('PORT', '4100')), hostname, fetch: app.fetch }).ready()
if (BOARD_IDENTITY_METRICS_PORT) await serve({ port: Number(BOARD_IDENTITY_METRICS_PORT), hostname, fetch: app.identityMetrics }).ready()
