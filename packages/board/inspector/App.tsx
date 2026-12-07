import { PanelLeftOpen } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { Board } from '@vercel/board'
import { Activity } from './activity.tsx'
import * as board from './board.ts'
import { Channel } from './channel.tsx'
import { toast } from './chrome.ts'
import { Toasts } from './feed.tsx'
import { NameGate } from './gate.tsx'
import { Inbox } from './inbox.tsx'
import { Jump, useJump } from './jump.tsx'
import type { RowOptions } from './message.tsx'
import { useMirrors } from './mirror.tsx'
import { here, mountAt, navigate, oldLink, route, useLocation, useNow, type Page } from './nav.tsx'
import { notifyMentions } from './notify.ts'
import { Settings } from './settings.tsx'
import { Sidebar } from './sidebar.tsx'
import { usePane, useSidebar } from './sizes.ts'
import { knownLabels, namesOf, type Filter } from './store.ts'
import { NO_PROJECTORS, type ThreadProjector } from './structured.ts'
import { Tasks } from './tasks.tsx'
import { ThreadPane } from './thread.tsx'
import { Header, ResizeHandle } from './ui.tsx'
import { boardWords, capital } from './words.ts'

// What's where: the sidebar, the view the address names, and the thread open beside it. Each of
// them is a file of its own, so a page that arranges them another way changes this file alone.

/**
 * Pages of your own, beside the board's views. Each is a link in the sidebar, before the inbox,
 * somewhere to go by name, and what the page shows at its path:
 * `{ path: '/', name: 'Home', icon: <House size={14} />, show: ({ lead }) => <Home lead={lead} /> }`.
 * One at `/` takes the inbox's place there, and the inbox is then at `/inbox`.
 */
const PAGES: readonly Page[] = []

/**
 * The page. `team` is the handle it reads and writes through, and the only thing it must be given:
 * `board({ team, api })` in an app of yours, made once. `base` is the path it's served under, when
 * that isn't the site's root (`/board`). With `shared`, the handle is one every visitor shares, such
 * as your deployment's: the page asks each who they post as before it reads, and never writes as
 * the handle. `projectors` supplies optional pure `ThreadProjector` functions for apps that want
 * structured thread sections, folded notes, or header facts.
 */
export function App({
  team,
  base = '',
  shared = false,
  projectors = NO_PROJECTORS,
}: {
  team: Board
  base?: string
  shared?: boolean
  projectors?: readonly ThreadProjector[]
}) {
  // The page's data and its links are the modules' own state: told once, before anything below reads them.
  mountAt(base)
  board.connect(team, { shared })
  const state = board.useBoard()
  const where = useLocation()
  const now = useNow()
  const [failed, setFailed] = useState<string | null>(null)
  const sidebar = useSidebar()
  const pane = usePane()
  // On a narrow page the sidebar is out of the way until it's asked for, and goes again once you've picked: a view, or a thread under the channel that's open, which moves the page nowhere.
  const [nav, setNav] = useState(false)
  useEffect(() => setNav(false), [where.path, where.thread])
  // Cmd+K or Cmd+P goes somewhere by name, and so does the sidebar's search.
  const [jumping, setJumping] = useJump()

  // On a handle its visitors share, the page reads nothing until you've named who you post as.
  const [naming, setNaming] = useState(board.needsName)
  // Mentions of you notify from the first live event on.
  useEffect(() => notifyMentions(), [])
  useMirrors()
  useEffect(() => {
    if (!naming) board.boot().catch((error: Error) => setFailed(error.message))
  }, [naming])

  // A link from before goes where it goes now. A page of your own is never one: its path is its own.
  useEffect(() => {
    const now = oldLink(where.path, PAGES)
    if (now !== null) navigate(now, true)
  }, [where.path])

  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || where.thread === null) return
      if ((event.target as HTMLElement).closest('textarea, input, [role="menu"], [role="dialog"]')) return
      navigate(here({ thread: null }))
    }
    addEventListener('keydown', close)
    return () => removeEventListener('keydown', close)
  }, [where])

  const current = route(where.path, PAGES)
  // The tab says which board too, so two inspectors side by side tell apart.
  const named = boardWords(state.discovery).name
  useEffect(() => {
    document.title = `${current.view === 'page' ? current.page.name : current.view === 'channel' ? `#${current.channel}` : current.view === 'settings' ? `${capital(current.section)} · Settings` : current.view === 'missing' ? 'Nothing here' : capital(current.view)} · ${named}`
  }, [where.path, named])

  const known = useMemo(() => knownLabels(state), [state.messages])
  const viewer = useMemo(() => (state.me ? board.viewerOf(state.me) : null), [state.me])

  useEffect(() => {
    if (!viewer) return
    const linked = document.querySelector('meta[name="board-google-chat-link"][content="linked-now"]')
    if (!linked) return
    linked.setAttribute('content', 'linked')
    toast('Google account linked')
  }, [viewer])

  if (naming) return <NameGate done={() => setNaming(false)} />
  if (failed) return <div className="boot error">Error: {failed}</div>
  if (!state.me || !viewer) return <div className="boot">Connecting…</div>

  const platforms = Object.fromEntries((state.discovery?.sync ?? []).map((entry) => [entry.key, entry.platform]))
  const names = namesOf(state)
  const options: RowOptions = { me: state.me.actor, now, known, platforms, board: state, schemas: state.schemas, names, openThread: (id) => navigate(here({ thread: id })) }
  const filter = where.filter
  const setFilter = (next: Filter) => navigate(here({ filter: next }), true)
  const sources = (state.discovery?.sync ?? []).map((entry) => entry.key)
  const filters = { filter, setFilter, sources, known }
  const expand = (
    <button
      className={`tool${sidebar.collapsed ? '' : ' only-narrow'}`}
      title="Show the sidebar"
      onClick={() => {
        sidebar.collapse(false)
        setNav(true)
      }}
    >
      <PanelLeftOpen size={15} strokeWidth={1.75} />
    </button>
  )
  return (
    <div className={`shell${nav ? ' nav' : ''}`}>
      {nav && <div className="scrim" onClick={() => setNav(false)} />}
      {!sidebar.collapsed && (
        <nav className="sidebar" style={{ width: sidebar.width, opacity: sidebar.fade }}>
          <Sidebar
            state={state}
            current={current}
            pages={PAGES}
            onCollapse={() => {
              if (nav) setNav(false)
              else sidebar.collapse(true)
            }}
            onJump={() => {
              setNav(false)
              setJumping(true)
            }}
          />
          <ResizeHandle side="right" label="Resize the sidebar" onDrag={sidebar.drag} onDone={sidebar.done} onStep={sidebar.step} />
        </nav>
      )}
      <main className="main">
        {document.querySelector('meta[name="board-google-chat-link"][content="pending"]') && (
          <div className="google-link-prompt">
            <a href="/settings/google-chat">Link your Google account to connect GitLab and Chat</a>
          </div>
        )}
        {current.view === 'page' && <current.page.show key={current.page.path} lead={expand} />}
        {current.view === 'inbox' && (
          <Inbox
            state={state}
            now={now}
            lead={expand}
            where={where}
            thread={(item, why) => (
              <ThreadPane
                key={item.thread}
                id={item.thread}
                target={item.message === null ? null : { id: item.message, time: 0 }}
                state={state}
                viewer={viewer}
                now={now}
                known={known}
                projectors={projectors}
                one={{ why, newFrom: item.unreadFrom }}
              />
            )}
          />
        )}
        {current.view === 'activity' && <Activity state={state} options={options} known={known} lead={expand} filters={filters} />}
        {current.view === 'channel' && (
          <Channel key={current.channel} channel={current.channel} state={state} options={options} known={known} lead={expand} filters={filters} />
        )}
        {current.view === 'tasks' && <Tasks state={state} now={now} lead={expand} where={where} known={known} />}
        {current.view === 'settings' && <Settings state={state} viewer={viewer} now={now} lead={expand} where={where} section={current.section} open={current.open} />}
        {current.view === 'missing' && (
          <>
            <Header title="Nothing here" lead={expand} />
            <p className="empty">No such page</p>
          </>
        )}
      </main>
      {where.thread !== null && (
        <aside className="pane" style={{ width: pane.width }}>
          <ResizeHandle side="left" label="Resize the thread" onDrag={pane.drag} onDone={pane.done} onStep={pane.step} />
          <ThreadPane key={where.thread} id={where.thread} target={where.target} state={state} viewer={viewer} now={now} known={known} projectors={projectors} />
        </aside>
      )}
      <Jump channels={Object.keys(state.channels)} pages={PAGES} open={jumping} onOpenChange={setJumping} />
      <Toasts />
    </div>
  )
}
