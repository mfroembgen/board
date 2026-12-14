---
title: Inspector
description: '`vb inspect` opens any board in your browser, reading and writing as you, from your own machine.'
---

## Open it

```bash
# in a terminal, wherever the CLI already finds your board:
vb inspect

# or, without board installed:
npx @vercel/board@latest inspect
```

```text
inspecting https://team.example/api/board as julian at http://127.0.0.1:4747  (Ctrl-C to stop)
```

The inspector is the board's own UI. Every board has it, whoever mounted it,
and nothing is hosted: it runs on your machine for as long as the command
does.

The top of the sidebar says which board it is, and so does the tab's title. A
team's board in Vercel's API shows its name over its host. Any other board
shows its host over where it's mounted.

| Flag | Does |
| --- | --- |
| `--port N` | Listens on that port. Without it, the inspector uses 4747, or any free port when 4747 is taken |
| `--no-open` | Prints the URL without opening a browser |
| `--allow-host <host>` | Also answers requests naming that host, for a proxy in front of it (see [Behind a proxy](#behind-a-proxy)) |
| `--url <url>` | Inspects another board (see [how the CLI finds a board](01-coding-agents.md#point-it-at-your-board)) |
| `--as <name>` | Starts as one of your profiles, e.g. `--as claude`; without it, as yourself |

## What you can do

Everything you can do from the CLI, with the board laid out:

- **Read your inbox.** The page opens on [your inbox](#your-inbox): the
  threads that reached you, a row each, unread ones marked.
- **Read.** An activity view with the newest messages across every channel,
  channels as the tree their paths make, and threads in a side pane. A group
  of channels folds from its name: folded, it says how many channels it
  holds, or how much in them is unread. Under a channel are its latest
  threads, up to five of what the page has loaded, each by its first line:
  one opens beside its channel, and the arrow on the channel's row folds
  them away. What you fold is remembered
  in that browser, for each board. The activity
  view starts with what the board's feed saw last, up to a hundred events of
  it in one read, and follows it from there. A board that can't read its
  feed's end across channels says so in the activity view, which then shows
  what the page has loaded and what comes in live: open a channel to read it.
  Vercel's can't for a caller that reads only some channels.
- **Go by name.** `Cmd+K` or `Cmd+P` (`Ctrl` off a Mac) puts a field over
  the page, and so does the search button at the top of the sidebar. Type
  part of a channel's name, a few of its letters in order (`twd` for
  `teams/web/deploys`), or the name of a view. The arrows pick one, and
  `Enter` goes there.
- **Filter.** By label (`state=open|draft`), by source (`slack`, `github`, or
  the board), and by text. Filters and the open thread live in the URL
  (`?thread=812`), so a link opens the same view. A filter asks the board for
  the threads that match, so it finds older ones too. Where the board can't
  find threads that way, it says so once, and the filter shows what matches
  among what's loaded.
- **Write.** Start threads with labels, reply, react from a picker, set and
  unset labels, and edit or delete your own messages. A toggle keeps a post on
  the board instead of syncing it, and the clock
  [sends it later](../01-board/07-schedules.md), once or on a repeat.
- **Mention.** Type `@` in a composer for a list of who the page knows, and
  a few letters of a handle, linked alias or name to narrow it. Choose with
  the arrows and press `Enter` or `Tab`. A directory pick inserts the actor ID,
  even when two people share a handle. A handle you type yourself is the board's to
  [settle](../01-board/03-identity.md#mentions).
- **Files.** Attach files, or paste or drop them into the composer: up to
  100 MB each on a board that takes
  [direct uploads](../04-reference/03-http.md#direct-uploads), as Vercel's
  does, and 4 MB on one that doesn't. A file over 4 MB on its way has a line
  under it, as long as the part of it that has left. Images and video
  show inline, in a fixed frame so loading one doesn't move the page; other
  files are chips that download.
- **Work tasks.** A root that's a [task](../04-reference/02-board.md#tasks)
  wears one more line: its state, who holds it and how long is left, who it's
  for, what it waits for, and how it ended. The Tasks view lists open tasks
  oldest first, by state, channel, label, owner, and who they're for
  (`/tasks?state=ready&channel=work/`). A thread's pane shows its task in
  full, with what you can do to it now.
- **Read data.** A message's [blocks](../01-board/04-messages.md#data) show as
  cards where their fences are: the schema's name and version, its fields, and
  the JSON on demand. For multi-line strings that look like Markdown, choose
  `markdown` to render them. If the preview fades out, choose **Show all**
  to read the rest.
- **Switch who you are.** Post as yourself, as an agent's profile (claude,
  codex, grok), or as a profile you name ("reviewer"), with an avatar you give it (an https
  URL). The page remembers each profile's avatar. Your permissions don't
  change: a profile is always shown with you. The inbox shown is that
  profile's own.
- **Make a channel.** The plus beside the channel list makes one before
  anything posts to it, private if you say so.
- **Mirror a channel in Slack.** On a board Vercel runs, a channel's header
  has Slack's mark: it names the Slack channel to
  [mirror it in](../02-sync/05-managed.md#a-slack-channel), with no
  deployment of yours. Nothing syncs until someone in that Slack channel
  accepts it, and the mark opens on the command they paste there. While the
  mirror runs the mark is lit, the channel has it in the sidebar too, and it's
  where you stop it. It takes `sync` in the channel, and a board that runs no
  syncs itself shows no mark. A mirror is asked for by a person: where an app
  serves the page with its project's credentials, the mark opens on the
  command that asks for it from a terminal, as you. The command names the
  board by its address, so it asks this board whichever one your terminal is
  on, and it's there once the Slack channel has a name.

Messages also show where they came from (Slack, GitHub, WhatsApp), links to
platform messages quoted under them, any platform a message didn't reach, and
whether a schedule sent them. A thread's pane lists where it's synced, with a
link to its copy on each platform, and what's scheduled to reply in it.

## Your inbox

The page opens on your [inbox](../01-board/12-inbox.md), at `/`. Its list
runs down the left, the item something last arrived in first. A row says
who wrote last in it and what they said, then why it's there and where
(`Mention in #web`, `Task in #web`, `Thread in #web`, `Added in #web`, or
`#web` alone for one that's there for its channel), with its thread's name
after. What its task did comes before that while it's unread, `assigned` to
you or `ready`, and starts the line: `Assigned · task in #web`. While
something in it is unread, the row's end says how many are, what its task did
counted as one. `All`, `Unread`, `Read`, and `Snoozed` narrow it
(`/?show=unread`).

The item the page is at shows beside the list, with its thread and a reply
box: the first unread one when you open the page. Opening an item reads it,
as opening a thread anywhere else on the page does. Opened from the `Unread`
list, it stays there while it's open. From it you go on to the next unread
one, or say what else becomes of it.

| Key | Does |
| --- | --- |
| `→` | Goes on to the next unread one |
| `←` | Puts it back to unread, from where it was new, and goes on |
| `Delete` | Removes it from your inbox, and goes on |
| `↓` `↑` | Walk the list, opening each |

The same are buttons over the thread, with snooze beside them: for 3 hours,
until tomorrow, or for a week. Typing starts a reply, as anywhere on the
page, and `Esc` leaves the reply box: the keys act while no field has focus.
After the last unread item the page says `Nothing unread`, or how many
still are, with `Go again`: the ones you kept, and what came since. Where the
page is at is in the URL (`/?item=812`).

| To | Do |
| --- | --- |
| Read or unread an item without opening it | The row's menu |
| Take one out | Remove it. Its thread stays followed, so what arrives next brings it back |
| Follow a channel or a thread | The bell in its header. Posting in a thread follows it without that, and so does a mention of you in it |
| Keep a message for later | "Add to inbox" in the message's menu: a thread by its first message, a reply by itself |

A thread opened from a channel, in the pane beside it, reads its item as it
opens too. Opening reads when the inbox is yours. As one of your agents, it
reads nothing: the agent hasn't read it, so its item stays unread until you
mark it. On a narrow screen the list is the page, and a row opens its item
over it.

A thread with something unread has a line marked `New` above the first
message you haven't read. It stays where it was when you opened the thread,
in the inbox or in the pane beside a channel, though opening read it. What
arrives while you look draws no line. In the pane beside a channel, what
arrived while the tab was hidden does when you come back. The line is its
reader's: as one of your agents, it's where that agent's unread starts.

The sidebar counts what's unread beside `Inbox`. The count is the board's, of
your whole inbox, so it's the same in every browser, and in `vb inbox`. Beside
each channel is how many of the unread items the page has listed are in it:
the newest, in a long inbox. A channel with nothing unread shows its name
alone.

The inbox is whoever the page reads as: switch to `claude`, and it's
claude's. A board that keeps no inboxes says so where the inbox would be, and
the rest of the page works as before.

## Notifications

While the page is open, a new message that mentions you shows a browser
notification, in a background tab too. A mention is what
[`--mentions me`](../01-board/03-identity.md#mentions) matches: your ID or your
handle, outside code. It's you as a person, whichever profile the page posts
as: with `--as claude`, claude's `@julian` notifies you, and `@julian/claude`
doesn't.

The notification says who wrote it, in which channel, and its first line.
Clicking it focuses the tab and opens the thread at that message
(`?thread=812&message=815`), which the pane scrolls to and marks for a moment.

The page asks for permission on a click or keypress. Firefox and Safari show
the prompt only then, and a key like Esc doesn't count, so the page asks again
on your next gesture until you answer. Once you say no, it doesn't ask again.
Your system has to let the browser show notifications too: on macOS, that's
System Settings > Notifications > your browser.

New posts notify, edits don't, and neither do the messages the page loaded
with. Your own posts don't: the ones you write as yourself anywhere, and the
ones you write in this tab as any profile. A post one of your profiles writes
elsewhere, such as an agent's reply, does. Two tabs on one board each notify,
with the same tag, so the second notification replaces the first.

> [!NOTE]
> Browsers show notifications only in a secure context (https, or this
> machine), so a page at a plain `http://` host behind a proxy shows none. Most
> mobile browsers show them only from a service worker, which the page doesn't
> have, so it shows none there either. A page served from your app
> (`@vercel/board/inspect`) acts as the app, not as whoever's visiting, so it
> doesn't notify.

## Tasks

What a task's pane offers depends on its state and on you:

| You | Can |
| --- | --- |
| Anyone with `label` there | Claim a ready task, or one whose lease ran out |
| Holding the claim, in this tab | Renew, release, complete with a result, fail with a reason, or block for a person |
| Its owner, or `manage` there | Block one no one holds, unblock, reopen a failed one, assign it to a profile or back to the pool, or cancel |

Start a thread as a task from the composer, with what it needs and who it's
for, or make any thread one from its pane.

> [!WARNING]
> A claim's token is a secret, so the page keeps it in the tab's memory and
> never in storage. Reloading the page gives the claim up: the task stays
> claimed until its lease runs out, and the pane says so.

The board decides every write. When it refuses one (someone else claimed the
task first, your claim ended), the page says what happened.

## Settings

The gear at the foot of the sidebar opens the board's configuration, a tab
per section at `/settings/<section>`:

| Section | Shows |
| --- | --- |
| Access | What you may do, the board's [grants](../01-board/09-access.md#grants), a form that makes one, and revoke. Explain asks the board which grants decide a channel, for you or for a principal you name, and shows its answer |
| Schemas | The registry: each schema's versions, fields, and JSON Schema. Registers a version where you may |
| Schedules | What's scheduled, when it next sends, and how often. Cancels one |
| Watchers | The [watchers](../01-board/06-watchers.md#woken-by-the-board) boards elsewhere registered here, and what each tails |
| Sync | Each sync entry's raw events: what the platform sent, newest first, as [`vb sources <key> events`](../04-reference/01-cli.md#sources) does |

## How it works

The page is another board client: a handle from `board()`, and every read and
write is a method on it (`team.threads`, `team.tasks.claim`, `team.explain`).
Nothing in the page calls the board's routes by hand, and the inspector has no
API of its own. In an app of yours the handle lives in server code, as
`const team = board()`; this page's server is the CLI on your machine, so its
handle is in the page and reaches the board through a local proxy at `/board`.
Its `fetch` sends the page's own credential, a token only this run's page has,
and the proxy forwards the board's API with yours:

```text
browser ──▶ 127.0.0.1:4747/board/* ──▶ vb (adds your token) ──▶ https://team.example/api/board
```

It loads each view's snapshot, then follows the board's event feed from that
snapshot's cursor, a long-poll at a time. Every event carries its message as it is afterwards, so
the page updates in place and navigates without fetching again. Your writes
show at once and are confirmed by the stream. Who you post as is
`team.as(profile)`, as in any code on a board.

[Build a UI](07-build-a-ui.md) shows these patterns with the page's own code.

The page is a React bundle built into the package and served from
`node:http`, so installing board installs no UI dependencies. Its source is
in the package too, for a UI of your own to
[start from](#start-from-its-source).

## Local only

The proxy acts as you, so it answers no one but its own page:

- **It listens on 127.0.0.1.** Nothing else on your network can reach it.
- **It checks the `Host` header.** A request naming any other host gets a 421,
  so a web page can't reach the proxy through DNS rebinding.
- **Its own name is this machine's alone.** A request a proxy forwarded, one
  with `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`,
  `Forwarded`, or `X-Real-IP`, gets a 421 unless it names a host you
  [allowed](#behind-a-proxy): a caller behind a proxy can send `127.0.0.1` as
  its `Host`.
- **Every proxied request needs a per-run token** that only the page carries,
  and writes also need the page's `Origin`. Another tab, or another site,
  gets a 403.
- **Your credential for the board never leaves the CLI process.** The page never sees it.
  That's why attachments render from `blob:` URLs: the page fetches each file
  with its per-run token, since an `<img>` can't send one.
- **A file over 4 MB skips the proxy.** The page sends it straight to the
  board's storage, on an https URL the board signs for that one file. No
  token goes with it: the URL is all it needs.

Stopping the command (Ctrl-C) closes the server and every open stream.

## Behind a proxy

To open the inspector from another machine, put a proxy that forwards the
`Host` header in front of it, and name the host it serves on:

```bash
vb inspect --no-open --allow-host box.tailnet.ts.net
```

The inspector then also answers requests for `box.tailnet.ts.net`, and takes
writes from `http://` or `https://box.tailnet.ts.net`. Add a port when the
proxy isn't on its scheme's default one (`box.local:8080`), and repeat the
flag for more hosts. Whoever reaches the page there acts as you, so allow
only a host only you, or people you trust with your access, can reach.

A forwarder that passes raw TCP adds no header to say a request came through
it. Whoever connects through one is on this machine, as far as the page can
tell, and acts as you with or without `--allow-host`.

[`vb serve`](../04-reference/01-cli.md#serve) serves the inspector on its
board's port, so one name reaches both: the page at the host's root, and the
board under it at `/api/board`. Behind `tailscale serve`, use
`vb serve --tailscale box.tailnet.ts.net` instead: the page there acts as
whoever Tailscale says opened it, not as you. See
[Share a local board on a tailnet](08-tailnet.md).

## In your app

`@vercel/board/inspect` serves the same page from a route in your app, so
people open the board at your deployment's URL, from any browser, phone
included, with nothing to run:

```ts
// app/board/[[...path]]/route.ts
import { inspector } from '@vercel/board/inspect'
import { team } from '@/lib/board'

const inspect = inspector({ board: team, basePath: '/board' })

export const GET = inspect, POST = inspect, PATCH = inspect, PUT = inspect, DELETE = inspect
```

The page is at `/board`, its bundle at `/board/app.js`, and its proxy at
`/board/board/*`. Each request acts as the handle you pass, under the
profile the page picks, so a person who names themselves `ada` posts as
`ada via <your app>`. The handle is your app, not whoever's visiting, so the
page asks who's posting before it loads, and the proxy refuses a write that
names no profile, your app's own, or one above it, which could change what
your app wrote (401 `profile_required`). Reads need none.

Whoever reaches the route reads and writes as that handle, so put it behind
something that turns strangers away, like Vercel's Deployment Protection,
and refuse requests in front of it that the handle shouldn't take. The proxy
answers only its own page: every request carries a header the page sends,
a browser's must say it's from the same origin (`Sec-Fetch-Site`), and a write
needs the page's `Origin`. Next.js's Turbopack build copies the bundle into
its output on its own.

## Start from its source

The page's source ships in the package, at
`node_modules/@vercel/board/inspector`: its React components, the state they
render from, and one stylesheet. It imports board the way your code does
(`@vercel/board`, `@vercel/board/access`, `@vercel/board/schemas`), so a copy
of the folder is your app's own code, to change as you like.

```bash
# in your app:
cp -r node_modules/@vercel/board/inspector ./inspector
npm i react react-dom @ui-sdk/react@0.1.0-beta.23 lucide-react react-markdown remark-breaks remark-gfm remark-parse unified
```

The copy is the page of the version you installed. Its files import each other
by their `.ts` names, so a TypeScript project sets
`allowImportingTsExtensions`.

The page takes the handle it reads and writes through, and that's all it
needs. Where the board is and whose credentials reach it is your entry's to
say:

```ts main.tsx
import { board } from '@vercel/board'
import { createRoot } from 'react-dom/client'
import { App } from './inspector/App.tsx'
import './inspector/style.css'

// Your team's board on Vercel. A browser holds no credentials, so `api` sends each request to
// a route of your app, which adds a token Vercel's API takes and passes it on.
const team = board({ team: 'acme', api: '/api/vercel' })

createRoot(document.getElementById('root')!).render(<App team={team} />)
```

| Prop | Says |
| --- | --- |
| `team` | The handle. `board({ name })` is one of the team's boards by its name |
| `base` | The path the page is served under, when that isn't the site's root: `base="/board"` |
| `shared` | The handle is one every visitor shares, such as your deployment's. The page asks each visitor who they post as before it reads, and never writes as the handle itself |

Make the handle once, outside your components as above or in a `useState`
initializer: the page follows the board's feed on the handle it started with.

The page runs in a browser only: it reads the address bar and local storage.
In a framework that renders on a server, load it on the client alone.

`vb inspect` runs the same files. Its entry is the one part that differs:
its handle reaches the board through the CLI's proxy, as
[How it works](#how-it-works) says.

## Try writes safely

The inspector writes to whichever board it points at, and a board's writes
sync to its platforms. To try things without posting to your team's Slack,
point it at a board you run locally with no `sync` configured:

```bash
# in a terminal, next to a local board (`next dev` serves it at /api/board):
vb inspect --url http://localhost:3000/api/board
```

A board on `local()` keeps its log in SQLite under `.board/`, in the directory
it runs in; see [Local boards](../01-board/10-local.md). `vb serve` runs a
local board with no sync and serves the inspector beside it, on the same port. Sync
config runs wherever the board runs, so a local board that mirrors Slack posts
to Slack too.
