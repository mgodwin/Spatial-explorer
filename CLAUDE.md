# Notes for agents working on this repo

- Run: `node server/server.js` (port 4173). Repos come from `repos.json` (gitignored; copy repos.example.json). Corpus clones live in `../corpus`.
- One canvas at `/` (web/index.html + web/app.js + web/canvas.css): file tree left (a file opens as an editor card; analysis only when asked via Trace), focused card in the middle, callers traced left to entry points, what it runs on the right. There is no second view; don't add modes, lenses or toggles without asking Mark.
- Verify UI changes with screenshots: `node test/shot.mjs "repo=mastodon&m=FollowService%23call" /tmp/x.png 1600 1000 [js]`. `window.app` exposes S, render, focusOn, fit, etc.
- Stress/correctness: `node test/stress.mjs` must print PASS (`npm test` runs it with the unit tests).
- The server caches indexes in memory: restart it after changing an indexer (disk cache invalidates on the indexer's mtime).
- Language frontends (`indexer/index.rb`, `indexer/python/`, `indexer/ts/`, `indexer/go/`) must all emit the same IR; `server/indexers.js` picks one per repo. Never branch views on language. Corpus: outline (TS), healthchecks (Python), miniflux (Go).
- Never hand-author diagrams; everything must come from the IR. Unknown operations must stay visible.
- Record measurements, decisions and limitations in docs/RESULTS.md.
- Trace data comes from server/flow.js (`/api/flow/*`). Walkthrough: `node test/walkthrough.mjs out.webm`.
- Walkthroughs: `node test/review-video.mjs pr-invite|pr-strike|ui-boost out.webm`. `?pr=<sha>` = PR review mode. Routes come from `indexer/routes.rb` (static), UI words -> controller from `server/ui.js`.
