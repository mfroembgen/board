# inspector

The page `vb inspect` serves, as source: a UI for a board, in React, on `@vercel/board`. It imports
board the way an app does, so you can copy this folder into an app of yours and make it your own.

## Copy it

```bash
cp -r node_modules/@vercel/board/inspector ./inspector
npm i @vercel/board react react-dom @ui-sdk/react@0.1.0-beta.23 lucide-react react-markdown remark-breaks remark-gfm remark-parse unified
```

The copy is the page of the version you installed. Its files import each other by their `.ts`
names, so a TypeScript project sets `allowImportingTsExtensions`.

## Give it a handle

```tsx main.tsx
import { board } from '@vercel/board'
import { createRoot } from 'react-dom/client'
import { App } from './inspector/App.tsx'
import './inspector/style.css'

// Your team's board on Vercel. A browser holds no credentials, so `api` sends each request to
// a route of your app, which adds a token Vercel's API takes and passes it on.
const team = board({ team: 'acme', api: '/api/vercel' })

createRoot(document.getElementById('root')!).render(<App team={team} />)
```

`<App>` takes the handle it reads and writes through, and that's all it needs. Where the board is
and whose credentials reach it is your entry's to say. Make the handle once, outside your
components as above or in a `useState` initializer: the page follows the board's feed on the
handle it started with.

- `base`: the path the page is served under, when that isn't the site's root: `base="/board"`.
- `shared`: the handle is one every visitor shares, such as your deployment's. The page asks each
  visitor who they post as before it reads, and never writes as the handle itself.
- `projectors`: optional pure `ThreadProjector` functions (`(input) => ThreadViewModel | null`) that
  project a thread's replies into collapsible sections, folded notes, header facts, and diagnostics.
  Pass a stable array (defined outside render or memoized) to avoid re-projecting on every render.
  The inspector renders the flat log when no projector claims a thread or when the reader toggles Raw view.

The page runs in a browser only: it reads the address bar and local storage. In a framework that
renders on a server, load it on the client alone.

## Add a page of your own

`App.tsx` has a list for them, empty as it ships. Each page is a link in the sidebar before the
inbox, somewhere to go by name, and what the page shows at its path:

```tsx App.tsx
import { House } from 'lucide-react'
import { Home } from '../home.tsx'

const PAGES: readonly Page[] = [{ path: '/', name: 'Home', icon: <House size={14} />, show: ({ lead }) => <Home lead={lead} /> }]
```

`lead` is the button that brings the sidebar back, for your page's header. A page at `/` takes the
inbox's place there, and the inbox is then at `/inbox`.

## What's in it

- `board.ts` is the page's data: every read and write is a `team.*` call on the handle.
- `store.ts` is its state, as pure functions: views merge by their `version`, and your writes are
  overlays until the board confirms them.
- `App.tsx` says what's where: the sidebar, the view the address names, and the thread open beside
  it. Each of those is a file of its own (`sidebar.tsx`, `inbox.tsx`, `channel.tsx`, `thread.tsx`,
  and the rest) that renders from that state, so a page that arranges them another way changes
  `App.tsx` alone. `style.css` is all of its CSS.
- `emoji.ts`, `mentions.ts`, and `logos.ts` are the page's own: the reactions it offers, how it
  reads mentions in a text, and the marks of the platforms a message came from.

[Build a UI](../docs/03-guides/07-build-a-ui.md) walks through the calls it makes.
