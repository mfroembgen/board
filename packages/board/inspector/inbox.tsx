import { AtSign, Bell, BellRing, CircleDot, Ellipsis, MessageSquare, Plus } from 'lucide-react'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { InboxItemView } from '@vercel/board'
import * as board from './board.ts'
import { Avatar } from './message.tsx'
import { Ago, here, Link, navigate, useTypeToFocus, type Where } from './nav.tsx'
import { followKey, inboxRows, itemId, itemKind, itemNamed, itemNews, itemShows, itemUnread, namesOf, nextUnread, snoozedAt, unreadIn, type InboxList, type State } from './store.ts'
import { ContextMenuArea, Header, Menu, MenuItem, MenuSeparator, nativeMenu } from './ui.tsx'
import { authorName, capital, firstLine, flat, unmarked, until, withNames } from './words.ts'

// Your inbox: what reached whoever the page reads as. Its list runs down the left, a row an item,
// the one something last arrived in first, and the item the page is at shows beside it with its
// thread. The item that's open is read, as a thread opened anywhere else is, and from there you go
// on to the next unread, or put it back to unread, snooze it, or take it out.

const LISTS: readonly InboxList[] = ['all', 'unread', 'read', 'snoozed']

const EMPTY: Record<InboxList, string> = {
  all: 'Nothing here yet: a mention arrives here, and so does what is written where you follow',
  unread: 'Nothing unread',
  read: 'Nothing read',
  snoozed: 'Nothing snoozed',
}

/** Why an item is here, as the word its row says before where it is. One that's there for its channel is told by the channel alone. */
const KINDS = { mention: 'mention', task: 'task', thread: 'thread', added: 'added', channel: null } as const
/** And the mark before that word. */
const MARKS = { mention: AtSign, task: CircleDot, thread: MessageSquare, added: Plus, channel: null } as const

/** When a snooze ends, by what it's called: a time from `now`, in this browser's zone. */
export const LATER: [string, (now: Date) => Date][] = [
  ['for 3 hours', (now) => new Date(now.getTime() + 3 * 3_600_000)],
  ['until tomorrow', (now) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 9)],
  ['for a week', (now) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7, 9)],
]

/** Where a pass through the inbox ends, in the address: no message has it for an ID. */
const END = 'end'

/** The inbox's address at an item, or at the end of a pass. */
const at = (item: InboxItemView | null) => here({ thread: null, params: { item: item ? itemId(item) : END } })

/** Whether the page is as narrow as a phone's: the list is the page there, until a row is opened. */
const narrow = () => typeof matchMedia === 'function' && matchMedia('(max-width: 900px)').matches

export function Inbox(props: { state: State; now: number; lead: ReactNode; where: Where; thread: (item: InboxItemView, why: string) => ReactNode }) {
  const { state, where, now } = props
  const list = LISTS.find((name) => name === where.params.get('show')) ?? 'all'
  const { reader, refused, older } = state.inbox
  useEffect(() => {
    void board.loadInboxList(list)
  }, [list, reader])
  const names = useMemo(() => namesOf(state), [state.actors])
  const [reading, setReading] = useState(false)
  // A list's first page isn't in until the board says where it ends.
  const loading = older[list] === undefined
  // The board's count: what's unread in the whole inbox, past what the page holds too.
  const left = unreadIn(state, now).total

  const asked = where.params.get('item')
  const item = asked === null || asked === END ? undefined : itemNamed(state, asked)
  // The item as it stood when it was shown: what arrives in it since doesn't move where the page is.
  const shown = useRef<InboxItemView | null>(null)
  if (item && (shown.current === null || itemId(shown.current) !== itemId(item))) shown.current = item
  if (!item) shown.current = null
  // Opened from the unread ones, it's read, and stays among them while it's open.
  const rows = inboxRows(state, list, now, shown.current !== null && itemUnread(shown.current) ? shown.current : null)

  // What's open beside the list is read: as it's opened, and as more arrives in it while it's
  // looked at. In a tab nobody is looking at, once they come back to it. Not one its reader just
  // asked to keep unread: that one waits until it's opened again.
  const openId = item ? itemId(item) : null
  // What its task did is one more thing to read, as in a thread opened in its channel.
  const openUnread = item ? item.unread + (item.unreadTask ? 1 : 0) : 0
  const kept = useRef<string | null>(null)
  if (kept.current !== openId) kept.current = null
  useEffect(() => {
    if (openId === null || openUnread === 0 || kept.current === openId || state.inbox.paused) return
    if (document.visibilityState === 'visible') void board.readOpened(openId)
  }, [openId, openUnread, state.inbox.paused])

  // With no thread or item open, show the first unread, or else the list's first.
  const listed = older.all !== undefined
  useEffect(() => {
    if (!listed || refused !== null || where.thread !== null || item || asked === END) return
    const first = narrow() ? null : (nextUnread(board.getState(), null, Date.now()) ?? inboxRows(board.getState(), list, Date.now())[0] ?? null)
    if (first) navigate(at(first), true)
    else if (asked !== null) navigate(here({ params: { item: null } }), true)
  }, [listed, refused, where.thread, asked, item === undefined, rows.length > 0])

  /** On to the next unread item after this one, or to the end of the pass: past what the page holds, the unread list's next page says. */
  const move = () => void board.nextUnread(shown.current).then((next) => navigate(at(next)))
  /** Back to unread, from a row's menu: the one that's open stays so while it's open. */
  const unread = (id: string) => {
    if (id === openId) kept.current = id
    void board.markUnread(id)
  }
  /** Back to unread as its reader came to it, from the message that was the first new one, and on: opening read it, or is about to. */
  const keep = () => {
    if (item) {
      kept.current = itemId(item)
      void board.keepUnread(itemId(item), shown.current?.unreadFrom ?? itemId(item))
    }
    move()
  }
  const remove = () => {
    if (item) void board.removeFromInbox(item)
    move()
  }
  const snooze = (until: Date) => {
    if (item) void board.snooze(itemId(item), until)
    move()
  }
  /** Up or down the list, changing nothing. */
  const step = (by: number) => {
    const here = item ? rows.findIndex((row) => itemId(row) === itemId(item)) : -1
    const next = rows[here === -1 ? 0 : here + by]
    if (next) navigate(at(next))
  }

  // A key for each: right goes on and left keeps it unread, both to the next unread, and up and down walk the list. Typing still starts a reply.
  const keys = useRef({ keep, move, remove, step })
  keys.current = { keep, move, remove, step }
  const acting = item !== undefined
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      const target = event.target as HTMLElement
      if (target !== document.body && target.closest('input, textarea, select, [contenteditable], [role="menu"], [role="dialog"], [role="listbox"]')) return
      if (event.key === 'ArrowDown') keys.current.step(1)
      else if (event.key === 'ArrowUp') keys.current.step(-1)
      else if (!acting) return
      else if (event.key === 'ArrowRight') keys.current.move()
      else if (event.key === 'ArrowLeft') keys.current.keep()
      else if (event.key === 'Backspace' || event.key === 'Delete') keys.current.remove()
      else return
      event.preventDefault()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [acting])
  useTypeToFocus('thread')

  /** The way back to the list, where the page is too narrow to show it beside what's open: an item, or the end of a pass. */
  const back = (
    <Link to={here({ params: { item: null } })} className="clear inbox-back">
      List
    </Link>
  )
  return (
    <>
      <Header title="Inbox" meta={refused !== null || !listed ? undefined : left === 0 ? 'Nothing unread' : `${left} unread`} live={state.live} lead={props.lead}>
        {item ? (
          <span className="inbox-acts">
            {back}
            <button className="act" title="Keep it unread, and go on to the next unread (←)" onClick={keep}>
              ← Keep unread
            </button>
            <Menu trigger="Snooze" title="Hide it for a while, and go on" className="act">
              {LATER.map(([name, when]) => (
                <MenuItem key={name} onClick={() => snooze(when(new Date()))}>
                  {capital(name)}
                </MenuItem>
              ))}
            </Menu>
            <button className="act" title="Take it out of your inbox, and go on (Delete)" onClick={remove}>
              Remove
            </button>
            <button className="act primary" title="On to the next unread (→)" onClick={move}>
              Next →
            </button>
          </span>
        ) : asked === END ? (
          back
        ) : null}
      </Header>
      {refused !== null ? (
        // A board that keeps no inboxes: its own words, where the inbox would be.
        <p className="empty error">{refused}</p>
      ) : (
        <div className={`inbox${item || asked === END ? ' at' : ''}`}>
          <div className="inbox-list">
            <nav className="tabs plain">
              {LISTS.map((name) => (
                <Link key={name} to={here({ params: { show: name === 'all' ? null : name } })} className="tab" current={list === name}>
                  {capital(name)}
                </Link>
              ))}
            </nav>
            <div className="page">
              {rows.length === 0 ? (
                <p className="empty">{loading ? 'Loading…' : EMPTY[list]}</p>
              ) : (
                <div className="inbox-items">
                  {rows.map((row) => (
                    <InboxRow key={`${row.thread} ${row.message ?? ''}`} item={row} state={state} names={names} now={now} open={item !== undefined && itemId(row) === itemId(item)} unread={unread} />
                  ))}
                </div>
              )}
              {older[list] && (
                <button
                  className="clear more"
                  disabled={reading}
                  onClick={() => {
                    setReading(true)
                    void board.olderInbox(list).finally(() => setReading(false))
                  }}
                >
                  Load older
                </button>
              )}
            </div>
          </div>
          <div className="inbox-at">
            {item ? (
              // As its reader came to it: what was new, and where that starts, stay while it's open.
              props.thread(shown.current ?? item, [...item.reasons, ...itemNews(shown.current ?? item)].join(' · '))
            ) : asked === END ? (
              <div className="inbox-end">
                <p>{left === 0 ? 'Nothing unread' : `${left} still unread`}</p>
                {left > 0 && (
                  <button className="act" onClick={() => void board.nextUnread(null).then((next) => navigate(at(next)))}>
                    Go again
                  </button>
                )}
              </div>
            ) : null}
          </div>
        </div>
      )}
    </>
  )
}

/**
 * One item in the list: who wrote last in it and when, what they said on a line or two, then why
 * it's here and where, quietest, with its thread's name after that unless what's said is the
 * thread's own start. While something in it is unread, how many are is at the row's end, level
 * with who, and one that's read is drawn quieter. Opens it beside the list, which reads it. `unread`
 * is the way back to unread from its menu.
 */
export function InboxRow({ item, state, names, now, open, unread: markUnread }: { item: InboxItemView; state: State; names: Record<string, string>; now: number; open: boolean; unread: (id: string) => void }) {
  /** What a message says, as it reads: its files' names when it says nothing. */
  const says = (message: InboxItemView['first'], text: (written: string) => string) =>
    message.deleted ? 'Message removed' : text(withNames(message.text, names)) || (message.attachments ?? []).map((file) => file.name).join(', ')
  // What was written last in it: the message itself, for one that was added by itself.
  const { first, last: said } = itemShows(state, item)
  const kind = itemKind(item)
  const Mark = kind ? MARKS[kind] : null
  const id = itemId(item)
  const unread = itemUnread(item)
  // How many things are unread in it: its messages, and what its task did as one more.
  const news = item.unread + (item.unreadTask ? 1 : 0)
  const snoozed = snoozedAt(item, now)
  const followed = state.inbox.follows?.[followKey({ thread: item.thread })]
  const go = () => navigate(at(item))
  const menu = (
    <>
      <MenuItem onClick={() => (unread ? void board.markRead(id) : markUnread(id))}>{unread ? 'Mark read' : 'Mark unread'}</MenuItem>
      <MenuSeparator />
      {snoozed ? (
        <MenuItem onClick={() => void board.snooze(id, null)}>End snooze</MenuItem>
      ) : (
        LATER.map(([name, when]) => (
          <MenuItem key={name} onClick={() => void board.snooze(id, when(new Date()))}>
            Snooze {name}
          </MenuItem>
        ))
      )}
      <MenuSeparator />
      {state.inbox.follows !== null && (
        <MenuItem onClick={() => void board.setFollowing({ thread: item.thread }, !followed)}>{followed ? 'Unfollow thread' : 'Follow thread'}</MenuItem>
      )}
      <MenuItem danger onClick={() => void board.removeFromInbox(item)}>
        Remove from inbox
      </MenuItem>
    </>
  )
  const who = authorName(said)
  return (
    <ContextMenuArea menu={menu}>
      <div
        className={`inbox-item${unread ? ' unread' : ''}`}
        role="link"
        tabIndex={0}
        aria-current={open ? 'true' : undefined}
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest('a, button, [role="menu"]')) go()
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && event.target === event.currentTarget) go()
        }}
      >
        <Avatar name={who} url={said.author?.avatar} size={32} />
        <span className="inbox-text" {...nativeMenu}>
          <span className="inbox-head">
            <span className="who">{who}</span>
            <Ago iso={item.at} />
          </span>
          <span className="inbox-said">{says(said, flat)}</span>
          <span className="inbox-kind" title={capital([...item.reasons, ...itemNews(item)].join(' · '))}>
            {Mark ? <Mark size={13} strokeWidth={1.75} /> : null}
            <span className="inbox-where">
              {/* A snoozed one says when it's back in place of why it's there: its mark still says that. The line starts with a capital, whichever word is first. */}
              {snoozed ? `Back ${until(item.snoozed!, now)} · ` : capital(`${item.unreadTask ? `${item.unreadTask} · ` : ''}${kind && KINDS[kind] ? `${KINDS[kind]} in ` : ''}`)}
              <b>#{item.first.channel}</b>
              {said.id === first.id ? null : ` · ${says(first, (written) => unmarked(firstLine(written)))}`}
            </span>
          </span>
        </span>
        {/* How many are unread, until the pointer is on the row: then what's done with it. */}
        <span className="inbox-mark">
          {unread ? (
            <i className="count" role="status" aria-label={`${news} unread`}>
              {news > 99 ? '99+' : news}
            </i>
          ) : null}
          <Menu trigger={<Ellipsis size={15} strokeWidth={1.75} />} title="More">
            {menu}
          </Menu>
        </span>
      </div>
    </ContextMenuArea>
  )
}

/** Whether you follow a channel or a thread, and the way to: what's written there reaches your inbox. Nothing, until the board has said what you follow. */
export function FollowToggle({ what, state }: { what: board.Followed; state: State }) {
  const follows = state.inbox.follows
  if (follows === null) return null
  const follow = follows[followKey(what)]
  const noun = 'channel' in what ? `#${what.channel}` : 'this thread'
  const why = follow?.by === 'posted' ? ', since you posted in it' : follow?.by === 'mentioned' ? ', since you were mentioned in it' : ''
  const title = follow ? `Following ${noun}${why}: unfollow` : `Follow ${noun}: what's written here reaches your inbox`
  return (
    <button className={`tool${follow ? ' on' : ''}`} aria-pressed={follow !== undefined} title={title} onClick={() => void board.setFollowing(what, !follow)}>
      {follow ? <BellRing size={15} strokeWidth={1.75} /> : <Bell size={15} strokeWidth={1.75} />}
    </button>
  )
}
