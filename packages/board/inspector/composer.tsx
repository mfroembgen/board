import { TriggerMenu, TriggerMenuContent, TriggerMenuInput, TriggerMenuItem, TriggerMenuList, type TriggerDefinition, type TriggerMenuDataItem } from '@ui-sdk/react/trigger-menu'
import { Clock, CloudOff, FileText, ListTodo, Paperclip, Tag, X } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BoardError, type ListedActor, type ScheduleTiming } from '@vercel/board'
import { mentionActors, refreshMentionChoice } from './board.ts'
import { toast } from './chrome.ts'
import { mentionAccount, mentionChoices, mentionQuery, mentionText } from './mention-completion.ts'
import { withPicked } from './mentions.ts'
import { Avatar } from './message.tsx'
import { mentionRank, profilesOf, type Mentionable, type State } from './store.ts'
import { actorFor, taskIds } from './task.tsx'
import { fieldMenu, LabelEditor, Panel, Suggest, type KnownLabels } from './ui.tsx'
import { capital, fileSize, laterFields, laterTiming, timingWords } from './words.ts'

/** The most a message carries, and the biggest file any board takes: one that takes less says so when you send. */
const FILES_MAX = 10
const FILE_BYTES_MAX = 100 * 1024 * 1024

// Just Chat's composer: one outlined box, the textarea, a quiet toolbar.
// Enter sends, Shift+Enter breaks a line, ⌘B / ⌘I / ⌘E format, lists continue,
// ↑ in an empty box edits your last message, and every place keeps its draft.

/** What a handle is made of: letters, digits, and `.`, `_`, `-`, with a `/` before a profile's name. */
const HANDLE_CHARS = /[\p{L}\p{N}._/-]/u
/** The keys that are the list's while it's open. */
const LIST_KEYS = ['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown']

const MAX_HEIGHT = 160

const draftKey = (scope: string) => `board.draft:${scope}`
function readDraft(scope: string): string {
  try {
    return sessionStorage.getItem(draftKey(scope)) ?? ''
  } catch {
    return ''
  }
}
function writeDraft(scope: string, text: string) {
  try {
    if (text) sessionStorage.setItem(draftKey(scope), text)
    else sessionStorage.removeItem(draftKey(scope))
  } catch {}
}

/** Replaces the selection through the browser, so ⌘Z undoes it. */
function insert(el: HTMLTextAreaElement, start: number, end: number, text: string, caret: [number, number]) {
  el.focus()
  el.setSelectionRange(start, end)
  if (!document.execCommand('insertText', false, text)) el.setRangeText(text, start, end, 'end')
  el.setSelectionRange(caret[0], caret[1])
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

const LIST_ITEM = /^(\s*)([-*]|\d+\.)\s(.*)$/

export type Send = {
  text: string
  noSync: boolean
  channel: string
  labels: Record<string, string>
  files: File[]
  /** Set when the thread starts as a task: what it waits for, and the actor it's for. */
  task?: { needs: string[]; for: string | null }
  /** Set to post it later: when, and how often. */
  later?: ScheduleTiming
}

export function Composer(props: {
  scope: string
  /** `data-composer`, for typing anywhere to land here. */
  role: string
  placeholder: string
  known: KnownLabels
  /** Who an `@` offers to mention. */
  people: Mentionable[]
  participants?: readonly string[]
  channels?: string[]
  /** The channel it starts on, where it picks one. */
  channel?: string
  /** Where a new thread can start as a task: the page's state, for who you are and what's open; `always` for a view that only starts tasks. */
  tasks?: { state: State; always?: boolean }
  /** Leaves focus where it is when it opens, for a view whose keys act while no field has it: typing still lands here. */
  unfocused?: boolean
  onSend: (send: Send) => void
  onEditLast?: () => void
  /** Hears each change that leaves something written, where the board is told its writer is typing. */
  onTyping?: () => void
}) {
  const [text, setText] = useState(() => readDraft(props.scope))
  const [channel, setChannel] = useState(props.channel ?? '')
  const [task, setTask] = useState(props.tasks?.always ?? false)
  const [needs, setNeeds] = useState('')
  // What a task waits for and who it's for: there when wanted, out of the way until then.
  const [detail, setDetail] = useState(false)
  const [later, setLater] = useState<ScheduleTiming | null>(null)
  const [laterOpen, setLaterOpen] = useState(false)
  const [assignee, setAssignee] = useState('')
  const tasking = props.tasks
  const asTask = tasking !== undefined && task
  const [noSync, setNoSync] = useState(false)
  const [labels, setLabels] = useState<Record<string, string>>({})
  const [labelsOpen, setLabelsOpen] = useState(false)
  const [files, setFiles] = useState<File[]>([])
  const area = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const directory = useRef<ListedActor[]>([])
  const scope = useRef(props.scope)
  scope.current = props.scope
  const participants = useRef(props.participants)
  participants.current = props.participants
  const people = useMemo(() => new Map(props.people.map((who) => [who.id, who])), [props.people])
  const mention = useMemo(
    (): TriggerDefinition[] => [
      {
        char: '@',
        pattern: HANDLE_CHARS,
        items: async (typed, { signal }) => {
          const el = area.current
          if (!el || !mentionQuery(el.value, el.selectionStart, el.selectionEnd)) return []
          const actors = await mentionActors().catch((error: unknown) => {
            if (error instanceof BoardError && error.code === 'not_found') return null
            throw error
          })
          if (signal.aborted) return []
          directory.current = actors ? mentionChoices(actors, typed.toLowerCase(), participants.current ?? []) : []
          const choices = actors ? directory.current : props.people.filter((who) => mentionRank(who, typed))
          return choices.map((who) => ({ value: who.id, label: who.handle }))
        },
      },
    ],
    [props.people],
  )
  async function pick(actor: ListedActor) {
    const el = area.current
    if (!el) return
    const text = el.value
    const start = el.selectionStart
    const query = mentionQuery(text, start, el.selectionEnd)
    if (!query) return
    try {
      const { choice } = await refreshMentionChoice(actor, query, props.participants ?? [])
      if (scope.current !== props.scope || area.current !== el || el.value !== text || el.selectionStart !== start || el.selectionEnd !== start) return
      if (!choice) return toast('The account changed. Pick it again.')
      const token = mentionText(text, query.end, choice.id)
      if (text.length - (query.end - query.start) + token.length > el.maxLength) return
      const caret = query.start + token.length
      insert(el, query.start, query.end, token, [caret, caret])
      change(el.value)
    } catch (error) {
      toast(error instanceof Error ? error.message : 'Could not refresh the actor directory')
    }
  }
  const listing = useRef(false)
  // Who each handle picked from the list is, by the handle lowercased: what's sent names that actor, whoever else has the handle.
  const picked = useRef<Record<string, string>>({})

  /** Adds files from the picker, a paste or a drop, up to what a message can carry. */
  const attach = (added: File[]) => {
    const fitting = added.filter((file) => {
      if (file.size <= FILE_BYTES_MAX) return true
      toast(`${file.name} is over ${FILE_BYTES_MAX / 1024 / 1024} MB`)
      return false
    })
    setFiles((current) => {
      const next = [...current, ...fitting]
      if (next.length > FILES_MAX) toast(`A message carries at most ${FILES_MAX} files`)
      return next.slice(0, FILES_MAX)
    })
    area.current?.focus()
  }

  useEffect(() => {
    setText(readDraft(props.scope))
    picked.current = {}
    if (!props.unfocused && !matchMedia('(max-width: 900px)').matches && !props.channels) area.current?.focus({ preventScroll: true })
  }, [props.scope])

  useLayoutEffect(() => {
    const el = area.current!
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT)}px`
  }, [text])

  const change = (value: string) => {
    setText(value)
    writeDraft(props.scope, value)
    if (value.trim()) props.onTyping?.()
  }

  const target = channel.trim().replace(/^#/, '')
  const canSend = (text.trim().length > 0 || files.length > 0) && (!props.channels || target.length > 0)

  const send = () => {
    if (!text.trim() && files.length === 0) return
    if (props.channels && !target) return toast('Pick a channel to post in')
    const me = tasking?.state.me
    props.onSend({
      text: withPicked(text.trim(), picked.current),
      noSync,
      channel: target,
      labels,
      files,
      ...(asTask && me ? { task: { needs: taskIds(needs), for: assignee.trim() ? actorFor(me.principal, assignee) : null } } : {}),
      ...(later && !asTask ? { later } : {}),
    })
    setLater(null)
    picked.current = {}
    change('')
    setLabels({})
    setFiles([])
    setNeeds('')
    setAssignee('')
    setDetail(false)
    setTask(props.tasks?.always ?? false)
  }

  const wrap = (el: HTMLTextAreaElement, marker: string) => {
    const { selectionStart: start, selectionEnd: end, value } = el
    const selected = value.slice(start, end)
    insert(el, start, end, `${marker}${selected}${marker}`, [start + marker.length, end + marker.length])
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const el = event.currentTarget
    const mod = event.metaKey || event.ctrlKey
    // Alone, they're the list's. Held with another key they're the composer's still: ⌘Enter sends, Shift+Enter breaks a line.
    if (listing.current && LIST_KEYS.includes(event.key) && !mod && !event.shiftKey && !event.altKey) return
    if (event.key === 'Escape') return el.blur()
    if (mod && !event.shiftKey && ['b', 'i', 'e'].includes(event.key.toLowerCase())) {
      event.preventDefault()
      return wrap(el, { b: '**', i: '_', e: '`' }[event.key.toLowerCase()]!)
    }
    if (event.key === 'ArrowUp' && !el.value && props.onEditLast) {
      event.preventDefault()
      return props.onEditLast()
    }
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    if (mod) {
      event.preventDefault()
      return send()
    }
    if (event.shiftKey) return
    const caret = el.selectionStart
    if (caret === el.selectionEnd) {
      const lineStart = el.value.lastIndexOf('\n', caret - 1) + 1
      const line = el.value.slice(lineStart, caret)
      const item = LIST_ITEM.exec(line)
      if (item) {
        event.preventDefault()
        // An empty item ends the list; otherwise the next one starts.
        if (!item[3]!.trim()) return insert(el, lineStart, caret, '', [lineStart, lineStart])
        const marker = /^\d+\.$/.test(item[2]!) ? `${Number.parseInt(item[2]!, 10) + 1}.` : item[2]!
        const next = `\n${item[1]}${marker} `
        return insert(el, caret, caret, next, [caret + next.length, caret + next.length])
      }
    }
    event.preventDefault()
    send()
  }

  const labelEntries = Object.entries(labels)
  return (
    <div className="composer">
      <div
        className="composer-box"
        onClick={(event) => {
          if ((event.target as HTMLElement).closest('button, input, [role="dialog"]')) return
          area.current?.focus()
        }}
        onDragOver={(event) => {
          // Taking a drag of files is what lets a drop land here instead of opening the file in the tab.
          if (event.dataTransfer.types.includes('Files')) event.preventDefault()
        }}
        onDrop={(event) => {
          const dropped = [...event.dataTransfer.files]
          if (dropped.length === 0) return
          event.preventDefault()
          attach(dropped)
        }}
      >
        {props.channels && (
          <Suggest
            className="composer-channel"
            prefix="#"
            value={channel}
            onChange={setChannel}
            items={props.channels}
            placeholder="channel"
            label={(item) => (
              <>
                <span className="faint">#</span>
                {item}
              </>
            )}
            onEnter={() => area.current?.focus()}
          />
        )}
        {asTask && (detail || needs.trim() !== '' || assignee.trim() !== '') && (
          <div className="composer-task">
            <label className="suggest grow" title="The tasks this one waits for, by their IDs">
              <span className="prefix">Needs</span>
              <input value={needs} onChange={(event) => setNeeds(event.target.value)} placeholder="task IDs it waits for" spellCheck={false} />
            </label>
            <Suggest className="grow" prefix="For" value={assignee} onChange={setAssignee} items={profilesOf(tasking.state, tasking.state.me?.principal ?? '')} placeholder="anyone, or one of your profiles" onEnter={() => area.current?.focus()} />
          </div>
        )}
        {labelEntries.length > 0 && (
          <div className="chips composer-labels">
            {labelEntries.map(([key, value]) => (
              <span key={key} className="label">
                {key}={value}
                <button
                  title={`Remove ${key}`}
                  onClick={() =>
                    setLabels((current) => {
                      const next = { ...current }
                      delete next[key]
                      return next
                    })
                  }
                >
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
        <TriggerMenu
          triggers={mention}
          onOpenChange={(open) => {
            listing.current = open
          }}
          onSelect={(id, details) => {
            const actor = directory.current.find((entry) => entry.id === id)
            if (actor) {
              details.preventDefault()
              return void pick(actor)
            }
            const who = people.get(id)
            if (who) picked.current[who.handle.toLowerCase()] = who.id
          }}
        >
          <TriggerMenuInput
            ref={area}
            data-composer={props.role}
            rows={2}
            maxLength={10_000}
            value={text}
            placeholder={props.placeholder}
            onChange={(event) => change(event.target.value)}
            onKeyDown={onKeyDown}
            onPaste={(event) => {
              const pasted = [...event.clipboardData.files]
              if (pasted.length === 0) return
              event.preventDefault()
              attach(pasted)
            }}
          />
          <TriggerMenuContent className="popup" side="top" align="start" sideOffset={6}>
            <div className="menu list mentions">
              <TriggerMenuList>
                {(list) =>
                  (list.items as TriggerMenuDataItem[]).map((item) => {
                    const actor = directory.current.find((entry) => entry.id === item.value)
                    const account = actor && mentionAccount(actor, directory.current)
                    const who = actor ?? people.get(item.value)
                    return who ? (
                      <TriggerMenuItem key={who.id} className="item" value={who.id} label={who.handle}>
                        <Avatar name={who.name} url={who.avatar} size={18} />
                        <span className="name">{who.name}</span>
                        <span className="hint">@{who.handle}{account && ` · ${account}`}</span>
                      </TriggerMenuItem>
                    ) : null
                  })
                }
              </TriggerMenuList>
            </div>
            <i className="dots" aria-hidden />
          </TriggerMenuContent>
        </TriggerMenu>
        {files.length > 0 && (
          <div className="chips composer-files">
            {files.map((file, i) => (
              <span key={i} className="file">
                <FileText size={14} strokeWidth={1.75} />
                <span className="file-name">{file.name}</span>
                <span className="faint">{fileSize(file.size)}</span>
                <button title={`Remove ${file.name}`} onClick={() => setFiles((current) => current.filter((_, j) => j !== i))}>
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="composer-footer">
          <button className="tool" title="Attach files (or paste or drop them)" onClick={() => picker.current?.click()}>
            <Paperclip size={14} />
          </button>
          <input
            ref={picker}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              attach([...(event.target.files ?? [])])
              event.target.value = ''
            }}
          />
          <Panel
            title="Labels"
            trigger={
              <>
                <Tag size={14} />
                {labelEntries.length > 0 && <span className="count">{labelEntries.length}</span>}
              </>
            }
            triggerTitle="Labels for this message"
            align="start"
            open={labelsOpen}
            onOpenChange={setLabelsOpen}
          >
            <LabelEditor
              labels={labels}
              known={props.known}
              onSet={(key, value) => setLabels((current) => ({ ...current, [key]: value }))}
              onUnset={(key) =>
                setLabels((current) => {
                  const next = { ...current }
                  delete next[key]
                  return next
                })
              }
            />
          </Panel>
          <button
            className={`tool${noSync ? ' on' : ''}`}
            aria-pressed={noSync}
            title={noSync ? 'Board only: this message stays off Slack and GitHub' : 'Syncs to Slack and GitHub (click to keep it on the board)'}
            onClick={() => setNoSync(!noSync)}
          >
            <CloudOff size={14} />
            {noSync && <span className="tool-label">Board only</span>}
          </button>
          {tasking && !tasking.always && (
            <button
              className={`tool${task ? ' on' : ''}`}
              aria-pressed={task}
              title={task ? 'Starts as a task: a thread with a state, for agents to claim (click for a plain thread)' : 'Start it as a task'}
              onClick={() => {
                setTask(!task)
              }}
            >
              <ListTodo size={14} />
              {task && <span className="tool-label">Task</span>}
            </button>
          )}
          {asTask && (
            <button className={`tool${detail ? ' on' : ''}`} aria-pressed={detail} title="What it waits for, and who it's for" onClick={() => setDetail(!detail)}>
              <span className="tool-label">Needs, for</span>
            </button>
          )}
          {!asTask && (
            <Panel
              title="Send later"
              trigger={
                <>
                  <Clock size={14} />
                  {later && <span className="tool-label">{capital(timingWords(later))}</span>}
                </>
              }
              triggerClass={`tool${later ? ' on' : ''}`}
              align="start"
              open={laterOpen}
              onOpenChange={setLaterOpen}
            >
              <Later
                value={later}
                onSet={(next) => {
                  setLater(next)
                  setLaterOpen(false)
                  area.current?.focus()
                }}
              />
            </Panel>
          )}
          <span className="hint">Enter to send · Shift+Enter for a new line</span>
          <button className="send" disabled={!canSend} onMouseDown={(event) => event.preventDefault()} onClick={send}>
            {asTask ? 'Start task' : later ? 'Schedule' : 'Send'}
          </button>
        </div>
      </div>
    </div>
  )
}

/** When a message goes out: in a while or at a time, and again every so often. The board checks it. */
function Later({ value, onSet }: { value: ScheduleTiming | null; onSet: (timing: ScheduleTiming | null) => void }) {
  const start = laterFields(value)
  const [after, setAfter] = useState(start.after)
  const [at, setAt] = useState(start.at)
  const [every, setEvery] = useState(start.every)
  const [times, setTimes] = useState(start.times)
  const set = () => onSet(laterTiming({ after, at, every, times }))
  const ready = after.trim() !== '' || at !== '' || every.trim() !== ''
  return (
    <form
      className="ask"
      onSubmit={(event) => {
        event.preventDefault()
        if (ready) set()
      }}
      {...fieldMenu}
    >
      <div className="label-add">
        <Suggest className="grow" prefix="In" value={after} onChange={setAfter} items={['10m', '1h', '3h', '1d']} placeholder="2h" autoFocus onEnter={() => ready && set()} />
        <span className="faint">or at</span>
        <label className="suggest grow">
          <input type="datetime-local" value={at} disabled={after.trim() !== ''} onChange={(event) => setAt(event.target.value)} />
        </label>
      </div>
      <div className="label-add">
        <Suggest className="grow" prefix="Every" value={every} onChange={setEvery} items={['1h', '1d', '7d']} placeholder="never" onEnter={() => ready && set()} />
        <label className="suggest grow" title="Stop after this many sends">
          <span className="prefix">Times</span>
          <input value={times} disabled={!every.trim()} onChange={(event) => setTimes(event.target.value)} placeholder="no limit" inputMode="numeric" />
        </label>
      </div>
      <div className="label-add end">
        {value && (
          <button type="button" className="clear" onClick={() => onSet(null)}>
            Send now instead
          </button>
        )}
        <button type="submit" className="send small" disabled={!ready}>
          Set
        </button>
      </div>
    </form>
  )
}
