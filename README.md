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
| Find something | `/` then type a class, method, file or table name |
| Pan / zoom | Drag or two-finger scroll to pan. Pinch, ctrl+wheel or the mouse wheel to zoom |
| Focus (foveation) | Click a card. Zooming deep into a card also focuses it |
| Local detail, independent of camera zoom | `]` / `[` or the `+` / `−` buttons on a card |
| Read source | Keep zooming into a focused card, or press `]` twice. Source scrolls inside the card |
| Follow a port | Click a parameter (follows the value), a return field (reveals only its consumers), a write (table plus the lifecycle callbacks it fires), a spawn (the job), `→ X` (the callee), or `callers` |
| Hidden members | `+N hidden` on a class lists the members that aren't shown. Nothing expands automatically |
| Projections | Execution / Data / State / Failure / All: different edge sets over the same graph |
| Grouping lens | Folders (nested, default) / Execution context / Namespace / Data ownership |
| Review a change | **Review diff…**, pick a commit, then switch between Before / Diff / After. The layout stays the same |
| Exploded view (experiment) | **Explode ⧉** tilts the canvas and shows framework behavior on a plate behind the code |
| Shareable state | The URL hash stores repo, nodes, focus, camera, lens, projection and PR range |

## Layout of the repository

```
indexer/index.rb   Prism -> behavioral IR (+ ActiveRecord / ActiveJob / Sidekiq / ActionMailer dialects)
indexer/python/    Python ast -> same IR (+ Django ORM / urls / signals, Celery)
indexer/ts/        TypeScript compiler API + type checker -> same IR (+ Sequelize, Prisma, Koa/Express, queues)
indexer/go/        go/parser + go/types -> same IR (+ database/sql with parsed SQL, GORM, net/http, goroutines, channels)
server/indexers.js picks the frontend per repo
server/server.js   in-memory indexes per repo@rev, lazy neighborhood API, source, tests, commits
server/diff.js     semantic diff on IR (not text): async moves, lifecycle, contracts, guards, txns
web/               canvas client (vanilla JS, DOM + SVG)
test/              stress test, perf harness, screenshot helper, fixture generator
docs/RESULTS.md    what works, measurements, design decisions, limitations, next experiments
```

See [docs/RESULTS.md](docs/RESULTS.md) for the details.
