import { ChevronDown, ChevronRight, Layers, ListTodo, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { MessageView, SyncedView } from '@vercel/board'
import * as board from './board.ts'
import { setEditing, useEditing } from './chrome.ts'
import { Composer } from './composer.tsx'
import { Feed } from './feed.tsx'
import { FollowToggle } from './inbox.tsx'
import { Divider, Messages, Pendings, type RowOptions } from './message.tsx'
import { here, navigate, type Where } from './nav.tsx'
import { arriving, isTask, lastOwn, lookedAt, mentionables, namesOf, newFromFor, profilesOf, thread as threadOf, threadItem, threadSchedules, typingLine, type State, type Viewer } from './store.ts'
import { NO_PROJECTORS, resolveSectionDisclosure, runThreadProjectors, syncFrozenProjection, unreadReplyIds, type ThreadProjector } from './structured.ts'
import { actorFor, TaskCard, taskIds } from './task.tsx'
import { Ask, Header, nativeMenu, type KnownLabels } from './ui.tsx'
import { cadence, firstLine, until } from './words.ts'

/**
 * A thread: beside a view, where opening it reads it, or with `one`, the item the inbox is at,
 * which the inbox reads as it's opened. `one` is why the item is there and how much was new, and
 * where that starts: the item's `unreadFrom`, as its reader came to it.
 */
export function ThreadPane(props: {
  id: string
  target: Where['target']
  state: State
  viewer: Viewer
  now: number
  known: KnownLabels
  projectors?: readonly ThreadProjector[]
  one?: { why: string; newFrom: string | null }
}) {
  const { id, state, viewer } = props
  const [missing, setMissing] = useState(false)
  useEffect(() => {
    void board.loadThread(id).then(() => setMissing(!board.getState().messages[id]))
  }, [id])
  const t = useMemo(() => threadOf(state, id), [state.messages, state.ops, state.pending, state.actors, id])
  // Opening a thread reads its item, and so does what arrives while it's open and looked at: in a tab
  // nobody is looking at, once they come back to it. Your own item: as a profile, it's read when you say.
  const item = threadItem(state, id)
  // What its task did counts as one more thing to read: opening the thread reads that too.
  const unread = (item?.unread ?? 0) + (item?.unreadTask ? 1 : 0)
  // Opening reads it, so the pane keeps where what was new started: the item's `unreadFrom` as its
  // reader came to it. The line stays there while they read on. A page still loading waits for the
  // item, or for the unread list to say there's none. Read as someone else, it starts over as theirs.
  const reader = state.inbox.reader
  const unreadFrom = item?.unreadFrom ?? null
  const held = item !== undefined || state.inbox.older.unread !== undefined
  const [place, setPlace] = useState(arriving)
  useEffect(() => {
    if (!held || props.one !== undefined) return
    const look = () => setPlace((was) => lookedAt(was, reader, unreadFrom, document.visibilityState === 'visible'))
    look()
    document.addEventListener('visibilitychange', look)
    return () => document.removeEventListener('visibilitychange', look)
  }, [id, reader, unreadFrom, held, props.one !== undefined])
  useEffect(() => {
    if (unread === 0 || props.one !== undefined) return
    const read = () => {
      if (document.visibilityState === 'visible') void board.readOpened(id)
    }
    read()
    document.addEventListener('visibilitychange', read)
    return () => document.removeEventListener('visibilitychange', read)
  }, [id, unread, props.one !== undefined])
  // The inbox reads its own item, and says where its line is: where what was new started as its reader came to it.
  const newFrom = props.one ? props.one.newFrom : newFromFor(place, reader)
  // Where the thread's copies are, on the platforms it syncs with.
  const [synced, setSynced] = useState<SyncedView['targets']>([])
  useEffect(() => {
    void board.loadSynced(id).then(setSynced)
  }, [id])
  const scheduled = threadSchedules(state, id)
  const platforms = Object.fromEntries((state.discovery?.sync ?? []).map((entry) => [entry.key, entry.platform]))
  const names = namesOf(state)
  const options: RowOptions = { me: state.me!.actor, now: props.now, known: props.known, platforms, schemas: state.schemas, names }
  const projectors = props.projectors ?? NO_PROJECTORS
  const editingId = useEditing()
  // Stabilize the layout while an inline edit is active so a live reprojection
  // cannot move or remount the active editor and lose its unsaved draft.
  const stableProjection = useRef<ReturnType<typeof runThreadProjectors>>(null)
  const computedProjection = useMemo(
    () => (t ? runThreadProjectors({ root: t.root, replies: t.replies, schemas: state.schemas }, projectors, newFrom) : null),
    [t, state.schemas, projectors, newFrom],
  )
  const { projection, trailingReplies } = useMemo(() => {
    if (editingId !== null && stableProjection.current !== null && t) {
      const synced = syncFrozenProjection(stableProjection.current, t.replies)
      return { projection: synced.projection, trailingReplies: synced.trailing }
    }
    return { projection: computedProjection, trailingReplies: [] as MessageView[] }
  }, [editingId, computedProjection, t])
  useEffect(() => {
    if (editingId === null) stableProjection.current = computedProjection
  }, [editingId, computedProjection])

  const [structuredMode, setStructuredMode] = useState(true)
  const [openGroups, setOpenGroups] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const [openNotes, setOpenNotes] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const [seenOpen, setSeenOpen] = useState<ReadonlySet<string>>(() => new Set())
  const showStructured = Boolean(projection && structuredMode)
  const targetId = props.target?.id ?? null
  const unreadIds = useMemo(() => (t ? unreadReplyIds(t.replies, newFrom) : new Set<string>()), [t, newFrom])
  const projectedFacts = showStructured ? (projection?.facts ?? []) : []
  const projectedDiagnostics = showStructured ? (projection?.diagnostics ?? []) : []

  const sectionDisclosures = useMemo(() => {
    if (!showStructured || !projection) return []
    return projection.sections.map((section, idx) =>
      resolveSectionDisclosure({
        section,
        index: idx,
        total: projection.sections.length,
        explicitOpen: openGroups.get(section.id),
        explicitNotesOpen: openNotes.get(section.id),
        everOpened: seenOpen.has(section.id),
        unreadIds,
        targetId,
        editingId,
      }),
    )
  }, [showStructured, projection, openGroups, openNotes, seenOpen, unreadIds, targetId, editingId])

  useEffect(() => {
    if (!showStructured || !projection) return
    const newlyOpened = projection.sections.filter((s, i) => sectionDisclosures[i]?.open && !seenOpen.has(s.id)).map((s) => s.id)
    if (newlyOpened.length === 0) return
    setSeenOpen((prev) => {
      const next = new Set(prev)
      for (const sid of newlyOpened) next.add(sid)
      return next
    })
  }, [showStructured, projection, sectionDisclosures, seenOpen])

  return (
    <>
      <Header
        title={isTask(t?.root) ? 'Task' : 'Thread'}
        meta={
          t
            ? `in #${t.root.channel}${props.one ? ` · ${props.one.why}` : ''}${showStructured && projection && projection.sections.length >= 2 ? ` · ${projection.sections.length} sections` : ''}`
            : undefined
        }
      >
        {projection && (
          <button
            type="button"
            className={`tool${showStructured ? ' on' : ''}`}
            aria-pressed={showStructured}
            title={showStructured ? 'Show raw flat log' : 'Show projected thread'}
            onClick={() => setStructuredMode((was) => !was)}
          >
            <Layers size={14} strokeWidth={1.75} />
          </button>
        )}
        {t && !isTask(t.root) && !t.root.deleted && viewer.may('label', t.root.channel) && (
          <Ask
            label={<ListTodo size={15} strokeWidth={1.75} />}
            className="tool"
            title="Make this thread a task"
            submit="Make it a task"
            note="You own it, and agents claim it."
            fields={[
              { name: 'needs', placeholder: 'Needs: task IDs it waits for (optional)' },
              { name: 'for', placeholder: 'For one of your profiles (optional)', items: profilesOf(state, viewer.principal) },
            ]}
            onSubmit={(values) => void board.makeTask(id, { needs: taskIds(values.needs ?? ''), for: values.for ? actorFor(viewer.principal, values.for) : null })}
          />
        )}
        {t && <FollowToggle what={{ thread: id }} state={state} />}
        {props.one === undefined && (
          <button className="tool" title="Close (Esc)" onClick={() => navigate(here({ thread: null }))}>
            <X size={15} strokeWidth={1.75} />
          </button>
        )}
      </Header>
      {t && isTask(t.root) && <TaskCard root={t.root} state={state} viewer={viewer} />}
      {(synced.length > 0 || scheduled.length > 0 || projectedFacts.length > 0 || projectedDiagnostics.length > 0) && (
        <dl className={`facts thread-facts${projectedFacts.length > 0 || projectedDiagnostics.length > 0 ? ' projected' : ''}`} {...nativeMenu}>
          {projectedFacts.map((fact, i) => (
            <div key={`${fact.label}-${i}`} className="fact">
              <dt>{fact.label}</dt>
              <dd className={fact.tone ? `structured-status tone-${fact.tone}` : undefined}>{fact.value}</dd>
            </div>
          ))}
          {projectedDiagnostics.map((diag, i) => (
            <div key={`${diag.messageId}-${i}`} className="fact">
              <dt className={diag.tone === 'bad' ? 'error-text' : undefined}>Notice</dt>
              <dd className={diag.tone === 'bad' ? 'error-text' : 'structured-status tone-warn'}>
                #{diag.messageId}: {diag.detail}
              </dd>
            </div>
          ))}
          {synced.length > 0 && (
            <>
              <dt>Synced</dt>
              <dd className="copies">
                {synced.map((copy) => (
                  <span key={copy.target}>
                    {copy.url ? (
                      <a href={copy.url} target="_blank" rel="noreferrer" className="text-link">
                        {copy.target}
                      </a>
                    ) : (
                      copy.target
                    )}
                    {copy.undelivered && <span className="error-text"> didn't arrive: {copy.undelivered}</span>}
                  </span>
                ))}
              </dd>
            </>
          )}
          {scheduled.map((schedule) => (
            <div key={schedule.id} className="fact">
              <dt>Later</dt>
              <dd className="later">
                <span className="later-text" title={schedule.text}>
                  {schedule.next ? until(schedule.next, props.now) : ''} · {cadence(schedule)} · {firstLine(schedule.text)}
                </span>
                {(schedule.by.principal === viewer.principal || viewer.may('manage', schedule.channel)) && (
                  <button className="clear" onClick={() => void board.cancelSchedule(schedule.id)}>
                    Cancel
                  </button>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <Feed scope={`thread:${id}`} target={props.target} first={id} last={`${t?.replies.at(-1)?.id ?? id}+${t?.pending.length ?? 0}`}>
        {!t ? (
          <p className="empty">{missing ? 'No such thread' : 'Loading…'}</p>
        ) : (
          <>
            <Messages messages={[t.root]} now={props.now} options={options} newFrom={newFrom} />
            <Divider fresh={newFrom !== null && newFrom === t.replies[0]?.id}>{t.replies.length === 1 ? '1 reply' : `${t.replies.length} replies`}</Divider>
            {showStructured && projection ? (
              (() => {
                let lastDisplayed = t.root
                const ungroupedEl =
                  projection.ungrouped.length > 0 ? (
                    <Messages
                      messages={projection.ungrouped}
                      now={props.now}
                      options={options}
                      after={lastDisplayed}
                      newFrom={newFrom === t.replies[0]?.id ? null : newFrom}
                    />
                  ) : null
                if (projection.ungrouped.length > 0) lastDisplayed = projection.ungrouped.at(-1)!
                return (
                  <>
                    {ungroupedEl}
                    {projection.sections.map((section, idx) => {
                      const disclosure = sectionDisclosures[idx]!
                      const { open, lockedOpen, notesOpen, lockedNotesOpen } = disclosure
                      const afterForVisible = lastDisplayed
                      if (open && section.visible.length > 0) lastDisplayed = section.visible.at(-1)!
                      const afterForNotes = lastDisplayed
                      if (open && notesOpen && section.notes.length > 0) lastDisplayed = section.notes.at(-1)!
                      const headContent = (
                        <>
                          {!lockedOpen && (open ? <ChevronDown size={13} strokeWidth={1.75} /> : <ChevronRight size={13} strokeWidth={1.75} />)}
                          <span className="structured-section-label">{section.label}</span>
                          {section.token && <span className="structured-section-token faint">{section.token}</span>}
                          {!open && section.summary && <span className="structured-section-summary faint">{section.summary}</span>}
                          <span className="spacer" />
                          <span className="structured-section-meta">
                            {!open && section.notes.length > 0 && (
                              <span className="faint">
                                {section.notes.length} {section.notes.length === 1 ? 'note' : 'notes'}
                              </span>
                            )}
                            {!open && section.notes.length > 0 && section.status && <span className="faint"> · </span>}
                            {section.status && <span className={`structured-status tone-${section.status.tone}`}>{section.status.label}</span>}
                          </span>
                        </>
                      )
                      return (
                        <section key={section.id} className="structured-section">
                          {lockedOpen ? (
                            <div className="structured-section-head structured-section-static" title={section.id}>
                              {headContent}
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="structured-section-head"
                              aria-expanded={open}
                              title={section.id}
                              onClick={() =>
                                setOpenGroups((prev) => {
                                  const next = new Map(prev)
                                  next.set(section.id, !open)
                                  return next
                                })
                              }
                            >
                              {headContent}
                            </button>
                          )}
                          {open && (
                            <>
                              <Messages
                                messages={section.visible}
                                now={props.now}
                                options={options}
                                after={afterForVisible}
                                newFrom={newFrom === t.replies[0]?.id ? null : newFrom}
                              />
                              {section.notes.length > 0 && (
                                <div className="structured-notes">
                                  {!lockedNotesOpen && (
                                    <button
                                      type="button"
                                      className="structured-notes-toggle faint"
                                      aria-expanded={notesOpen}
                                      onClick={() =>
                                        setOpenNotes((prev) => {
                                          const next = new Map(prev)
                                          next.set(section.id, !notesOpen)
                                          return next
                                        })
                                      }
                                    >
                                      {notesOpen ? <ChevronDown size={12} strokeWidth={1.75} /> : <ChevronRight size={12} strokeWidth={1.75} />}
                                      <span>
                                        {notesOpen
                                          ? `Hide ${section.notes.length} ${section.notes.length === 1 ? 'note' : 'notes'}`
                                          : `Show ${section.notes.length} ${section.notes.length === 1 ? 'note' : 'notes'}`}
                                      </span>
                                    </button>
                                  )}
                                  {notesOpen && (
                                    <Messages
                                      messages={section.notes}
                                      now={props.now}
                                      options={options}
                                      after={afterForNotes}
                                      newFrom={newFrom === t.replies[0]?.id ? null : newFrom}
                                    />
                                  )}
                                </div>
                              )}
                            </>
                          )}
                        </section>
                      )
                    })}
                    {trailingReplies.length > 0 && (
                      <Messages
                        messages={trailingReplies}
                        now={props.now}
                        options={options}
                        after={lastDisplayed}
                        newFrom={newFrom === t.replies[0]?.id ? null : newFrom}
                      />
                    )}
                  </>
                )
              })()
            ) : (
              <Messages messages={t.replies} now={props.now} options={options} after={t.root} newFrom={newFrom === t.replies[0]?.id ? null : newFrom} />
            )}
            <Pendings posts={t.pending} me={state.me!} after={t.replies.at(-1)} />
          </>
        )}
      </Feed>
      {/* Always there, a line tall, so who starts and stops typing never moves what's being read. */}
      {t && (
        <p className="typing-line" aria-live="polite">
          {typingLine(state, id)}
        </p>
      )}
      {t && (
        <Composer
          scope={`thread:${id}`}
          role="thread"
          placeholder="Reply to thread…"
          known={props.known}
          people={mentionables(state)}
          participants={[t.root, ...t.replies].map((message) => message.author?.canonicalId ?? message.by.actor)}
          // The inbox's item is acted on by keys, which a field with focus would take: typing starts the reply.
          unfocused={props.one !== undefined}
          onSend={({ text, noSync, labels, files, later }) => void board.send({ channel: t.root.channel, re: id, text, noSync, labels, files, ...(later ? { later } : {}) })}
          onTyping={() => board.typing(id)}
          onEditLast={() => {
            const mine = lastOwn([t.root, ...t.replies], state.me!.actor)
            if (mine) setEditing(mine.id)
          }}
        />
      )}
    </>
  )
}
