import { createHash } from 'node:crypto'
import type { Board, MessageView, Watcher } from '@vercel/board'
import { gitlabChannel, type gitlab } from './gitlab.ts'

export function reviewOf(message: Readonly<MessageView>, base?: string) {
  if (!base?.startsWith('https://')) return
  const { mr, head } = message.labels
  const match = /^((?:[\w-][\w.-]*\/)+[\w-][\w.-]*)!([1-9]\d*)$/.exec(mr)
  if (!match || !/^[a-f0-9]{40}$/.test(head)) return
  const lines = message.text.split('\n')
  if (lines.length !== 3 || !lines[0].startsWith('Review ') || lines[2] !== head) return
  const url = `${base}/${match[1]}/-/merge_requests/${match[2]}`
  const title = lines[0].slice(7).trim()
  if (title && lines[1] === url) return { title, url, mr, head, project: match[1] }
}

type ReadReview = ReturnType<typeof gitlab>['readReview']
type Status = NonNullable<Awaited<ReturnType<ReadReview>>>
const hold = 'gitlab.review'

function localReview(message: MessageView, base: string) {
  if (!message.task || message.re !== null || message.from !== null || message.origin || message.deleted || message.noSync
    || message.task.by !== message.by.actor || message.task.owner !== message.by.principal) return
  return reviewOf(message, base)
}

// The CLI derives the client UUID under the profile, then scopes the key to its principal.
function cliKey({ principal, profile }: MessageView['by'], id: string) {
  const bytes = createHash('sha256').update(JSON.stringify(['board-client', profile ?? '', id])).digest()
  bytes[6] = (bytes[6]! & 15) | 128
  bytes[8] = (bytes[8]! & 63) | 128
  const hex = bytes.toString('hex', 0, 16)
  const uuid = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
  const key = createHash('sha256')
    .update('board-key\u001f' + uuid)
    .digest('hex')
    .slice(0, 32)
  return `key:${principal}:${key}`
}

function managed(message: MessageView) {
  const { mr, head } = message.labels
  const id = `lfr:${mr}:${head}`
  return message.task?.for === null && !message.task.needs.length &&
    (message.thread === id || message.thread === cliKey(message.by, id))
}

async function apply(board: Board, base: string, message: MessageView, status: Status) {
  const { id } = message
  if (message.task?.state === 'ready' || message.task?.state === 'blocked') {
    message = (await board.thread(id, { limit: 1 })).message
  }
  const request = localReview(message, base)
  if (!request || request.url !== status.url || request.mr !== status.mr) return
  const { mr, head } = request
  const closed = status.review === 'closed' || status.review === 'merged'
  const review = closed || status.head === head ? status.review : 'superseded'
  const reviewers = status.head === head ? status.reviewers : ''
  const pause = ['closed', 'merged', 'draft', 'superseded'].includes(review) || (review !== 'approved' && reviewers !== '')
  let task = message.task!
  if (managed(message)) {
    if (task.state === 'blocked' && task.blocked?.kind === hold && !pause && review !== 'unverified') {
      task = (await board.tasks.unblock(id)).task!
    }
    if (task.state === 'ready' && pause) {
      task = (await board.tasks.block(id, 'Check the merge request status and reviewers on GitLab.', { kind: hold })).task!
    } else if (task.state === 'ready' && review === 'approved') {
      const claim = await board.tasks.claim(id, { lease: 30 })
      const current = localReview(claim.task, base)
      if (!current || current.url !== request.url || current.head !== head || !managed(claim.task)) {
        await claim.release()
        return
      }
      task = (await claim.complete()).task!
    }
  }
  const set: Record<string, string> = { review, progress: task.state }
  if (reviewers) set.reviewers = reviewers
  const unset = ['review.sync']
  if (!reviewers) unset.push('reviewers')
  if (task.state !== 'claimed' && message.task?.state !== 'completed') unset.push('reviewer')
  if (Object.entries(set).every(([key, value]) => message.labels[key] === value)
    && unset.every((key) => !(key in message.labels))) return
  await board.label(id, { set, unset, if: { mr, head, 'board.task': task.state } })
}

export function reviewWatcher(base: string, channels: Set<string>, readReview: ReadReview): Watcher {
  return {
    tail: '--label mr',
    run: async ({ board, event }) => {
      const root = event.message
      if (!root || root.re !== null || root.deleted || !root.labels.mr) return
      const { mr } = root.labels
      let source = root
      const requests: MessageView[] = []
      if (root.from === 'gitlab') {
        if (event.type !== 'message.posted' && event.type !== 'labels.changed') return
        if (event.type === 'labels.changed') {
          const { set, unset } = event.payload
          if (!['head', 'state', 'review', 'reviewers', 'review.first_vote'].some((key) => key in set || unset.includes(key))) return
        }
        for (const channel of channels) {
          let after: string | undefined
          for (;;) {
            const page = await board.tasks.list({ channel, state: 'all', label: { mr }, after, limit: 100 })
            for (const { message } of page.tasks) if (localReview(message, base)) requests.push(message)
            if (page.tasks.length < 100 || !page.cursor || after === page.cursor) break
            after = page.cursor
          }
        }
        if (!requests.length) return
      } else {
        const refresh = event.type === 'message.edited' || (event.type === 'labels.changed' &&
          (event.payload.set['review.sync'] === '1' || 'mr' in event.payload.set || 'head' in event.payload.set))
        if (!channels.has(root.channel) || (!event.type.startsWith('task.') && !refresh)) return
        const review = localReview(root, base)
        if (!review) return
        const { message } = await board.thread(root.id, { limit: 1 })
        if (!localReview(message, base) || message.labels.mr !== mr) return
        const task = message.task!
        if (!refresh && event.type !== 'task.created' && event.type !== 'task.ready') {
          if (root.task!.epoch !== task.epoch || root.task!.state !== task.state) return
          const reviewer = ['task.claimed', 'task.renewed', 'task.completed'].includes(event.type) && event.actor?.handle
          const set = { progress: task.state, ...(reviewer ? { reviewer } : {}) }
          await board.label(root.id, { set, unset: reviewer ? [] : ['reviewer'], if: { mr, head: review.head, 'board.task': task.state } })
        }
        if (!refresh && task.state !== 'ready') return
        const { threads } = await board.threads({ channel: gitlabChannel(review.project), from: 'gitlab', label: { mr }, limit: 1 })
        if (!threads[0]) return
        source = threads[0].message
        requests.push(message)
      }
      const match = /^gitlab:(\d+):mr:(\d+)$/.exec(source.origin?.thread ?? '')
      if (source.from !== 'gitlab' || !match || source.labels.mr !== mr) return
      const status = await readReview(match[1], match[2])
      if (status) for (const message of requests) await apply(board, base, message, status)
    },
  }
}
