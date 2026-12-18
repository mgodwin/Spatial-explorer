# Notes for agents working on this repo

- Run: `node server/server.js` (port 4173). Repos come from `repos.json` (gitignored; copy repos.example.json). Corpus clones live in `../corpus`.
- Verify UI changes with screenshots: `node test/shot.mjs "repo=shop&open=CheckoutService%23call" /tmp/x.png 1600 1000 [js]`. `window.app` exposes S, G, relayout, fitAll, zoomAt, etc.
- Perf: `node test/perf.mjs mastodon PostStatusService`. Stress/correctness: `node test/stress.mjs` must print PASS.
- The server caches indexes in memory: restart it after changing an indexer (disk cache invalidates on the indexer's mtime).
- Language frontends (`indexer/index.rb`, `indexer/python/`, `indexer/ts/`, `indexer/go/`) must all emit the same IR; `server/indexers.js` picks one per repo. Never branch views on language. Corpus: outline (TS), healthchecks (Python), miniflux (Go).
- Never hand-author diagrams; everything must come from the IR. Unknown operations must stay visible.
- Record measurements, decisions and limitations in docs/RESULTS.md.
- Flow view: `web/flow.html?repo=mastodon&m=FollowService%23call` (server/flow.js). Screenshot with `node /tmp`-style playwright scripts or `node test/flow-video.mjs out.webm` for the walkthrough.
- Walkthroughs: `node test/review-video.mjs pr-invite|pr-strike|ui-boost out.webm`. `?pr=<sha>` = PR review mode. Routes come from `indexer/routes.rb` (static), UI words -> controller from `server/ui.js`.
