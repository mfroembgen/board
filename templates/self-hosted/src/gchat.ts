import { AsyncLocalStorage } from 'node:async_hooks'
import { hash } from 'node:crypto'
import { GoogleChatAdapter } from '@chat-adapter/gchat'
import type { MessageView } from '@vercel/board'
import type { Renderer, SyncFn, SyncProvider } from '@vercel/board/sync'
import { chatSdk } from '@vercel/board/sync-chat-sdk'
import { convertEmojiPlaceholders, type AdapterPostableMessage } from 'chat'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import type { Drops } from './drops.ts'

export type GoogleChatSync = {
  credentials: { client_email: string; private_key: string }
  projectNumber: string
  botUserId?: string
  channelsBySpace?: Record<string, string>
  threadSpaces?: string[]
}

type Space = { name?: string; type?: string; spaceType?: string }
type AddOnEvent = {
  chat?: Record<string, { space?: Space; message?: { thread?: { threadKey?: string } } } | string | undefined>
}

const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com']
const googleKeys = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'))

async function callerRefusal(request: Request, endpointUrl: string, identity: string): Promise<string | null> {
  const header = request.headers.get('authorization') ?? ''
  if (!header.startsWith('Bearer ')) return 'no bearer token'
  try {
    const { payload } = await jwtVerify(header.slice('Bearer '.length), googleKeys, { issuer: GOOGLE_ISSUERS, audience: endpointUrl })
    return payload.email === identity && payload.email_verified === true ? null : 'a token for another identity'
  } catch (error) {
    return `an invalid token (${(error as { code?: unknown }).code ?? 'unreadable'})`
  }
}

function parsed(body: string): AddOnEvent | null {
  try {
    const event = JSON.parse(body) as unknown
    return event && typeof event === 'object' ? (event as AddOnEvent) : null
  } catch {
    return null
  }
}

const spaceOf = (chat: NonNullable<AddOnEvent['chat']>): Space | undefined =>
  Object.values(chat).flatMap((payload) => (typeof payload === 'object' && payload.space ? [payload.space] : []))[0]

const isDirectMessage = (space: Space | undefined) => space?.type === 'DM' || space?.spaceType === 'DIRECT_MESSAGE'

const BOARD_THREAD = 'board-thread'

function validThread(space: string, name: string | null | undefined): name is string {
  return !!name && name.startsWith(`${space}/threads/`) && /^spaces\/[\w-]+\/threads\/[\w-]+$/.test(name)
}

type Delivery = { space: string; requestId: string }

class BoardChatAdapter extends GoogleChatAdapter {
  readonly boardThread = new AsyncLocalStorage<Delivery>()

  override async postChannelMessage(channelId: string, message: AdapterPostableMessage) {
    const start = this.boardThread.getStore()
    if (!start?.requestId || channelId !== `${this.name}:${start.space}`) throw new Error('Google Chat thread start outside the configured space')
    return this.sendText(start, message)
  }

  override async postMessage(threadId: string, message: AdapterPostableMessage) {
    const delivery = this.boardThread.getStore()
    if (!delivery) return super.postMessage(threadId, message)
    const { spaceName, threadName } = this.decodeThreadId(threadId)
    if (!delivery.requestId || spaceName !== delivery.space || !validThread(spaceName, threadName)) throw new Error('Missing or mismatched Google Chat thread')
    return this.sendText(delivery, message, threadName)
  }

  private async sendText({ space: spaceName, requestId }: Delivery, message: AdapterPostableMessage, threadName?: string) {
    const text = convertEmojiPlaceholders(this.formatConverter.renderPostable(message), 'gchat')
    const { data } = await this.chatApi.spaces.messages.create({
      parent: spaceName,
      requestId,
      messageReplyOption: 'REPLY_MESSAGE_OR_FAIL',
      requestBody: { text, thread: threadName ? { name: threadName } : { threadKey: 'board-' + requestId } },
    }).catch((error: unknown) => {
      const status = (error as { response?: { status?: number } })?.response?.status
      throw new Error(status ? `Google Chat message creation failed (${status})` : 'Google Chat message creation failed')
    })
    const thread = data.thread?.name ?? threadName
    if (!validThread(spaceName, thread) || (threadName && thread !== threadName) || !data.name?.startsWith(`${spaceName}/messages/`))
      throw new Error('Google Chat returned no matching message and thread')
    return { id: data.name, threadId: this.encodeThreadId({ spaceName, threadName: thread }), raw: data }
  }
}

export function gchat(options: GoogleChatSync, endpointUrl: string, drops: Drops): SyncProvider {
  const identity = `service-${options.projectNumber}@gcp-sa-gsuiteaddons.iam.gserviceaccount.com`
  const adapter = new BoardChatAdapter({
    credentials: options.credentials,
    endpointUrl,
    workspaceAddOnServiceAccountEmail: identity,
    googleChatProjectNumber: '',
    pubsubTopic: '',
    pubsubAudience: '',
    pubsubServiceAccountEmail: '',
    impersonateUser: '',
    disableSignatureVerification: false,
    ...(options.botUserId ? { botUserId: options.botUserId } : {}),
  })
  const spaces = new Map(Object.entries(options.channelsBySpace ?? {}))
  const threadSpaces = new Set(options.threadSpaces)
  for (const space of threadSpaces) {
    if (!spaces.has(space) || !/^spaces\/[\w-]+$/.test(space))
      throw new Error('GOOGLE_CHAT_THREAD_SPACES requires space IDs mapped in GOOGLE_CHAT_SPACES')
  }
  const canStart = (space: string, message: MessageView) =>
    spaces.get(space) === message.channel && !message.origin && message.from === null
  const mappedOnly: SyncFn = async (sync) => {
    if (sync.direction === 'out' && sync.target === null) {
      for (const space of threadSpaces) if (canStart(space, sync.message)) await sync.start(space)
      return
    }
    const space = sync.channel ?? ''
    const channel = spaces.get(space)
    if (!channel) return drops.record('gchat', 'unmapped_space')
    if (sync.direction === 'in') {
      if (threadSpaces.has(space) && sync.event.raw === BOARD_THREAD) {
        await sync.import(channel, { root() { throw new Error('Waiting for a Google Chat thread receipt') } })
      } else await sync.import(channel)
      return
    }
    if (sync.target !== `${sync.key}:${space}`) return sync.deliver()
    if (sync.event.type === 'thread.synced' && (!threadSpaces.has(space) || !canStart(space, sync.message)))
      return drops.record('gchat', 'excluded_target')
    const delivery = { space, requestId: '' }
    const render: Renderer = (input) => {
      const { message } = input
      delivery.requestId = hash('sha256', JSON.stringify([endpointUrl, sync.target, message.thread, message.id, message.createdAt]))
      const text = provider.render(input)
      if (message.re !== null || !message.task) return text
      const url = new URL('/', endpointUrl)
      url.searchParams.set('thread', message.id)
      return `${text}\n\n[View task on Board](${url.href})`
    }
    return adapter.boardThread.run(delivery, () => sync.deliver({ render }))
  }
  const provider = chatSdk({ adapter, platform: 'gchat', canStartThreads: threadSpaces.size > 0 }, mappedOnly)
  const resolveTarget = provider.resolveTarget.bind(provider)
  provider.resolveTarget = async (target) => {
    const resolved = await resolveTarget(target)
    if (resolved.kind === 'channel' && !threadSpaces.has(resolved.channel)) throw new Error('Google Chat thread starts are disabled for this space')
    return resolved
  }
  const receive = provider.receive.bind(provider)
  provider.receive = async (key, request, emit) => {
    const event = parsed(await request.clone().text())
    if (!event) return new Response('Invalid JSON', { status: 400 })
    const refusal = await callerRefusal(request, endpointUrl, identity)
    if (refusal) {
      drops.record('gchat', 'refused_token', refusal)
      return new Response('Unauthorized', { status: 401 })
    }
    const space = event.chat ? spaceOf(event.chat) : undefined
    if (isDirectMessage(space)) {
      drops.record('gchat', 'direct_message')
      return Response.json({})
    }
    if (event.chat && !spaces.has(space?.name ?? '')) {
      drops.record('gchat', 'unmapped_space')
      return Response.json({})
    }
    const payload = event.chat?.messagePayload
    const threadKey = typeof payload === 'object' && payload?.message?.thread?.threadKey
    const raw = typeof threadKey === 'string' && /^board-[a-f0-9]{64}$/.test(threadKey) ? BOARD_THREAD : null
    return receive(key, request, (received) => emit({ ...received, raw }))
  }
  return provider
}
