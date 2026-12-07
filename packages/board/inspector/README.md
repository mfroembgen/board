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

The page runs in a browser only: it reads the address bar and local storage. In a framework that
renders on a server, load it on the client alone.

## What's in it

- `board.ts` is the page's data: every read and write is a `team.*` call on the handle.
- `store.ts` is its state, as pure functions: views merge by their `version`, and your writes are
  overlays until the board confirms them.
- `App.tsx` and the other `.tsx` files render from that state. `style.css` is all of its CSS.
- `emoji.ts`, `mentions.ts`, and `logos.ts` are the page's own: the reactions it offers, how it
  reads mentions in a text, and the marks of the platforms a message came from.

[Build a UI](../docs/03-guides/07-build-a-ui.md) walks through the calls it makes.
