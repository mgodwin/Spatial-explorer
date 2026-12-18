# Spatial Software Explorer

A development environment for **understanding** software rather than writing it.

It shows a real codebase (Ruby/Rails, Python/Django, TypeScript, Go) on an infinite canvas with continuous semantic
zoom. You can go from system-level relationships down to the exact line of source
without losing track of how the two relate. Every box, port and edge is generated from
the source through a behavioral intermediate representation (IR). Nothing is
hand-drawn, and nothing comes from an LLM.

![PR review: receipt delivery moved to a background job](docs/img/pr-receipt-diff.png)

## Quick start

```bash
gem install prism              # Prism >= 1.x (tested with 2.3)
cp repos.example.json repos.json   # name -> path of any local git repo
node server/server.js          # http://localhost:4173
```

The language of each repo is detected from its files. Ruby needs the `prism` gem,
Python needs `python3` (stdlib only), TypeScript/JavaScript needs `npm install`
(the `typescript` package), Go needs a `go` toolchain (the indexer is built into
`.cache/` on first use). All four emit the same IR, so every view works the same.

`puppeteer-core` is used only by the
screenshot and performance scripts in `test/`.

To build the synthetic fixture used for the PR walkthrough and the stress test, run:

```bash
ruby test/fixtures/make_shop.rb ../corpus/shop
ruby test/fixtures/make_shop.rb ../corpus/shop-noise --noise 4000
node test/stress.mjs
```

## Using it

| Action | How |
|---|---|
| Find something | The file tree on the left (folders → files → methods), or `/` to search methods, routes and words you see on screen |
| Read or edit a file | Click it in the tree: it opens as an editor (⌘S saves and re-indexes). Clicking a method in the tree opens its file at that method. Nothing is traced yet |
| Trace a method | **Trace** on the file card (for the method the caret is in), or pick a search result. Its card goes in the middle: callers traced back to their entry points on the left, everything it runs on the right. `Esc` goes back to the file |
| Detail | `−` / `+` on a card: name → purpose → steps → source → edit the file (⌘S saves and re-indexes) |
| Follow a line | Click a step (or a line of source) to open just what that line runs; `▸` opens everything; ⌘-click a name in source goes to its definition |
| Zoom | ⌘+ / ⌘− (Ctrl on Windows/Linux) zoom the canvas, ⌘0 back to 100%; pinch or ⌘-scroll zooms at the pointer. Plain scroll pans |
| Move a card | Drag it by its header or any part that isn't a button, step or code. Lines follow; the spot is kept until you trace something else |
| Re-center | Double-click a card. `Esc` steps back |
| Why is this here? | Hover a step on the focused card and click **why?**: git history of those lines, plus Claude's reading of it when credentials are set |
| Side panel | **Entry points** sums up the ways in; **What it changes** lists records, jobs, email, HTTP and more, each with its path |
| Compare two traces | `⫽` on a card (or ⌥-click) opens a second trace beside the first |
| Review a change | **Review a change…**, pick a commit: changed methods are marked, plus a behavior diff and what could break |

## Layout of the repository

```
indexer/index.rb   Prism -> behavioral IR (+ ActiveRecord / ActiveJob / Sidekiq / ActionMailer dialects)
indexer/python/    Python ast -> same IR (+ Django ORM / urls / signals, Celery)
indexer/ts/        TypeScript compiler API + type checker -> same IR (+ Sequelize, Prisma, Koa/Express, queues)
indexer/go/        go/parser + go/types -> same IR (+ database/sql with parsed SQL, GORM, net/http, goroutines, channels)
server/indexers.js picks the frontend per repo
server/server.js   in-memory indexes per repo@rev, lazy neighborhood API, source, tests, commits
server/diff.js     semantic diff on IR (not text): async moves, lifecycle, contracts, guards, txns
web/               the canvas (vanilla JS, DOM + SVG): file tree, cards, traces
test/              stress test, screenshot helper, walkthrough recorders, fixture generator
docs/RESULTS.md    what works, measurements, design decisions, limitations, next experiments
```

See [docs/RESULTS.md](docs/RESULTS.md) for the details.
