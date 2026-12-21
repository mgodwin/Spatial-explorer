# Results, decisions and open problems (slice 1)

Status as of 2026-12-15. All numbers below come from runs in this repository's
harnesses (`test/perf.mjs`, `test/stress.mjs`) on a cloud container running
headless Chrome. On real hardware with a GPU, frame times should be the same or
better.

## 1. What exists

1. **Opening a real repository.** `repos.json` maps names to local git repos. The
   working tree, or any revision, is indexed through `git cat-file`, so the checkout
   is never touched.
2. **Search** over classes, modules, methods, files and tables, in under 15ms on Mastodon.
3. **Exact source on the canvas.** It's syntax highlighted, scrolls inside its card,
   and has a gutter of IR markers that link source lines to ops and their edges.
4. **Semantic abstractions when zooming out.** A method card drops through seven
   representations: *source → expressions → control flow → contract → gist → name →
   block*. A class becomes a single labelled block, a folder becomes a region, and
   its parent folder becomes the label once the children are too small to read.
5. **Revealing neighbours through ports.** Only the member at the other end of the
   relation is materialized; the rest of the class stays behind a `+N hidden` badge.
6. **Following relationships into source.** Every port maps to IR ops, and every op
   has an exact source location.
7. **Local variation of semantic detail.** Detail follows focus and graph distance,
   and can be biased per card, independently of camera zoom.
8. **Git diff as an architectural overlay**, with before / diff / after views on
   one stable layout.
9. **Interacting with contracts.** Parameters, return fields, writes, reads, spawns,
   raises, external calls, resolved calls, own helpers and unresolved operations are
   all individually clickable.

## 2. Architecture

### 2.1 Behavioral IR (language-independent core)

`indexer/index.rb` compiles each method into an ordered list of ops:

`INPUT TRANSFORM DECIDE CALL READ WRITE EMIT SPAWN AWAIT RETURN THROW REGION`. The
`UNKNOWN` primitive is represented as `CALL` with `unknown: true`, so that
uncertainty stays attached to a concrete operation and location.

Each op records:

- its source range;
- `guard`: the stack of `[DECIDE op, branch]` it runs under, covering if/unless,
  case/when, loops, short-circuit `&&`/`||`, and rescue;
- `ctx`: the enclosing `REGION`s, which are transaction, lock and rescue boundaries;
- `defs` and `uses`: local variables, giving intra-method data dependencies;
- `target`: the resolved method id, if there is one;
- a confidence level: `exact`, `convention`, `name` or `untyped`.

Return statements record the returned *fields* when the value is a hash literal, a
keyword `Struct.new`, or a local variable bound to one. Field reads in callers
(`res[:total]`, `res.fetch(:total)`, `res.total`) are recorded as `field_uses`. This
lets you click one return field and get only its consumers.

**Dialects** (an MLIR-inspired idea, implemented as tables plus classification
rules):

- **persistence (Active Record):** each persistence verb has a lifecycle
  description: validations, callbacks, transaction, raises, bulk. For example,
  `update!` runs validations, `before_save`/`after_save`/`after_commit` and a
  transaction, while `update_all` runs none of them. The dialect also covers
  queries (one / many / scalar, and lazy relations), scopes, associations (typed
  traversal), attribute writes (dirty tracking), and columns from `db/schema.rb`.
- **lifecycle:** callbacks declared on a model, its superclasses or its concerns
  (`included do … end`) are bound to the write ops that trigger them. Callbacks are
  therefore reported as effects of `order.update!(…)`, even though no code in the
  caller names them.
- **concurrency:** `perform_later`, `perform_async`, `perform_in`, `deliver_later`
  and `set(...).perform_later` become `SPAWN` ops with a payload and a target in a
  separate execution context.
- **external interfaces:** Faraday, Net::HTTP, Stripe, Redis and similar. Constants
  from outside the repository become *opaque* calls: known to exist, deliberately
  not expanded.
- **http:** `params` is an `INPUT`, and `render`/`redirect_to`/`head` are a `RETURN`
  of kind `http`, with JSON response fields.

**Symbol resolution** is deliberately cheap: lexical constant resolution,
superclass and include chains, `X.new`/`find`/`where`, association traversal,
typed block parameters for collection iteration, class-wide ivar typing, and naming
conventions (a parameter called `order` is an `Order`; `object` in
`FooSerializer` is a `Foo`). Anything resolved by convention is marked `~` in the
UI. Mailer actions (`Mailer.action` → `Mailer#action`) and service objects
(`Foo.call` → `Foo#call`) are resolved by convention too.

### 2.2 Cached semantic summaries

`Idx.summary(method)` walks *self-calls into the same class or its ancestors* and
merges the effects of those helpers: writes, spawns, external calls, raises, and
calls to other components. Each merged effect is tagged `via #helper`. The public
contract therefore describes what the method really does without expanding its
private implementation. On Mastodon, `PostStatusService#call` has no direct effects;
its summary has 6 spawned workers, `Status.save!`, `Quote.create` and 14 other
components, all reached through helpers.

### 2.3 Server

There is one in-memory index per `repo@sha`, cached on disk per sha. The working
tree is cached by HEAD plus a status digest. The server builds reverse indexes
(callers, lifecycle callers) and answers lazy neighbourhood queries (`/api/entity`,
`/api/method`, `/api/consumers`, `/api/table`, `/api/tests`). The client never
downloads the whole graph. Mastodon's full IR is 16MB, and a typical interaction
transfers a few KB.

### 2.4 Semantic diff (`server/diff.js`)

Ops are aligned by LCS on op keys (kind, label, target, persistence verb, attrs).
The differences are then classified:

| Category | Examples detected |
|---|---|
| contract | parameters, return fields added or removed, return kinds, returned values |
| async | a synchronous call replaced by a `SPAWN` whose job reaches the same target ("moved to background"), plus the payload |
| path | new or removed calls and spawns |
| guard | new or removed conditions; an op that now runs under a different condition |
| db | new, removed or changed writes; validations or callbacks no longer running; bulk vs per-record; **a write that moved into a background job** (comparing the lifecycle semantics of the old write with the job's write) |
| transaction | boundaries added or removed; ops moved into or out of a transaction |
| multiplicity | an op that is now inside or outside a loop |
| failure | new or removed raises, changed rescue handling |
| lifecycle (class level) | effective callbacks, including those from concerns, added or removed |
| affected | unchanged callers of methods whose contract changed or that were removed; unchanged writers of models whose callbacks changed; plus one transitive hop |

The PR view materializes only the significant changed methods, the targets of
their new or moved paths, and the affected consumers.

### 2.5 Canvas

- **Two independent detail controls.** A card's *footprint tier* (stub → contract →
  flow → source) is set by focus: distance 0 is flow, 1 is contract, 2 and beyond is
  stub. Pins, PR significance and per-card bias (`[`/`]`) adjust it. The *rendered
  LOD* is then chosen from the footprint's projected screen size, picking the
  richest LOD whose text would be legible. Going beyond a footprint's native LOD
  requires comfortably large text, so contracts don't flicker into control flow.
  Together these give foveation: you can read one method while the architecture
  around it stays visible.
- **Stable spatial identity.** Each component gets a (column, insertion order) slot
  on first reveal: downstream components go right, callers left, and the slot never
  changes. Lanes come from the grouping lens. Changing focus moves cards smoothly
  while the camera compensates, so the focused card stays where it was on screen.
  PR before/after views share one union layout.
- **Ports, not classes.** Edges anchor to the exact port row or op row, or to the
  exact source line when a card shows source. In a collapsed class block, each
  member gets its own stub on the boundary, inputs on the left and outputs on the
  right. Bundling only merges the middle of parallel paths. This keeps contraction
  from implying false dependencies: A→B.x plus B.y→C never draws an A→C path
  through a shared point.
- **Edge kinds look different:** invoke (solid), async (animated dashed orange,
  labelled with the payload), lifecycle (dotted purple, labelled with the callback
  event), data (teal, labelled with the field), write/read (blue), error (red
  dashed), external.
- **Grouping lenses** change only regions, never edges. Nested folders is the
  default: when leaf folders get too small to label, their parent folder takes over
  the label, which works like map labels. Breadcrumbs at the top follow the active
  lens and zoom depth: folders → file → class → method.

## 3. Measurements

### Indexing (cold; Prism parse + IR compile, single process)

| Repo | Files | Classes/modules | Methods | IR ops | Index time |
|---|---:|---:|---:|---:|---:|
| Mastodon | 1,539 | 1,758 | 7,641 | ~55k | 3.1–4.0 s |
| Lobsters | 346 | 333 | 1,058 | 11k | 0.6–0.8 s |
| Sidekiq | 107 | 159 | 831 | 5.9k | 0.37–0.4 s |
| Rack | 51 | 94 | 578 | 3.9k | 0.21–0.33 s |
| Solid Queue | 84 | 97 | 569 | 3.2k | 0.2–0.3 s |

Warm start, from the on-disk cache, takes about 1s for Mastodon (JSON parse plus
reverse indexes). Diffing two Mastodon revisions takes about 4s cold, since both
are indexed in parallel, and about 70ms once cached.

### Interaction latency (headless Chrome, 1600×1000)

| Repo / target | Search | Open (fetch + layout + render) | Refocus | Zoom frame p50 / p95 | Pan frame p95 |
|---|---:|---:|---:|---:|---:|
| Mastodon / PostStatusService | 12 ms | 50–57 ms | 19–26 ms | 16.7 / 17.7–20 ms | 16.8 ms |
| Mastodon / Account (60 members, many concerns) | 9.5 ms | 88 ms | 34 ms | 16.7 / 21.7 ms | 17.1 ms |
| Lobsters / Story | 5 ms | 89 ms | 48 ms | 16.7 / 20.2 ms | 17.5 ms |
| Sidekiq / Sidekiq::Client | 5 ms | 95 ms | 35 ms | 16.7 / 18.5 ms | 17.8 ms |
| Rack / Rack::Request | 4 ms | 48 ms | 33 ms | 16.7 / 18.3 ms | 19.1 ms |

A frame p50 of 16.7ms means the frame budget is set by vsync, not by the app. The
occasional 30–50ms frames happen when cards cross an LOD threshold and are
re-rendered. Only cards whose LOD changed are rebuilt.

### Stress test (`node test/stress.mjs`)

| | shop | shop-noise |
|---|---:|---:|
| methods in repo | 15 | 4,015 |
| `Order` members / associations | 3 / 3 | 4,003 / 203 |
| methods shown for the receipt PR | **3** | **3** |
| hidden dependency found | ✔ | ✔ |

The PR moves receipt delivery from `ReceiptMailer.receipt(order).deliver_now` into
`SendReceiptJob`. It also replaces `order.update!(receipt_sent_at:)` with
`Order.where(id:).update_all(...)` inside the job, and changes the return
contract.

In both repos the diff reports:

- "moved to background" with payload `order.id`;
- "write moved into background job: callbacks no longer run, validations no longer
  run, now a bulk operation; skipped callbacks: `recalculate_total`,
  `notify_warehouse`";
- the transaction boundary;
- the new guard;
- `:receipt_status` added and `:order` removed;
- `OrdersController#create` as an unchanged but affected consumer.

The *seemingly unrelated* follow-up commit adds a concern with
`after_save :award_points`. The tool reports it as a class-level lifecycle change
on `Order` and marks `Order#mark_paid!` as affected (it persists an Order).
`mark_paid!`'s write now lists `after_save LoyaltyPoints#award_points` as an effect.

### Real PRs (Mastodon)

- `0a8b993` (removes a refresh hack in `Account#needs_background_refresh?`): contract
  change in the returned values, two removed guards, removed cache reads, and **5
  unchanged callers flagged as affected**, including `AccountRefreshWorker#perform`
  and two ActivityPub handlers.
- `a86e3ea` ("use cascade" in `BatchedRemoveStatusService`): reports the removed
  `PreviewCardsStatus.delete_all` and the associated reads. It does **not** yet show
  that the deletion moved into a database `ON DELETE CASCADE` added by a migration.
  See the limitations below.
- `304077f` (removes account merging): 4 removed methods, the removed call from
  `ActivityPub::ProcessAccountService#call`, and the mixin change on `Account`.

## 4. Design decisions and why

- **Prism plus a home-grown light resolver instead of a full type system.** It's
  fast (Mastodon in about 3s) and keeps every op attached to an exact location. Types
  come from Rails conventions and local inference. Where inference fails, the op
  stays visible as `?` / unresolved; it is never dropped.
- **Lazy neighbourhoods instead of a precomputed global graph.** The visible diagram
  scales with what you are investigating; the stress test exists to prove that.
- **Two detail controls (footprint tier and rendered LOD), not a global zoom
  threshold.** Footprint is about attention and LOD is about legibility; combining
  them is what produces the foveated look.
- **DOM plus SVG, not canvas or WebGL.** It gives readable, selectable source text,
  native scrolling inside cards, and cheap pan/zoom through a single CSS transform.
  It runs at 60fps at the scale we show (tens of cards). WebGL would only pay off for
  thousands of on-screen nodes, which the product deliberately avoids.
- **A custom deterministic slot layout instead of ELK for now.** ELK lays out the
  whole graph globally, so revealing one node can move everything. Insertion-stable
  slots keep spatial memory intact. ELK is still promising for ordering *within* a
  column and for edge routing; see the next experiments.
- **Semantic diff on IR ops, not lines.** It lets a change from `update!` to
  `update_all` read as "callbacks no longer run", which no text diff can say.

## 5. Known limitations (honest list)

- **Resolution gaps.** Dynamic dispatch (`send`, `public_send`, `method_missing`),
  metaprogrammed methods (`define_method`, `delegate` is only partial), and most
  instance types across method boundaries are unresolved. About 27% of Mastodon's IR
  ops are `unknown` calls. Many are framework helpers (`t`, `can?`, `redirect_to`)
  or untyped receivers; they are shown, not hidden.
- **Returned fields** are only known for literal hashes, keyword `Struct.new`, and
  locals bound to them. Serializers, `as_json` and POROs with readers are not traced.
- **Schema-level effects** (`ON DELETE CASCADE`, triggers, DB-enforced constraints) are
  not part of the persistence dialect yet. That's why `a86e3ea` reads as a removed
  write rather than a moved effect.
- **Callback conditions** (`if:`, `on:`) are shown but not evaluated against the
  calling path. `after_commit on: :update` is still listed for a create.
- **Error propagation** in the Failure projection connects raises to visible callers;
  it does not yet match exception classes against `rescue` clauses on the path.
- **Layout.** Long intra-column edges can cross cards. There is no ordering
  optimization within a column yet, and edge labels are thinned by greedy
  collision removal rather than placed.
- **The exploded view** is a visual prototype. Its plates are generated from the
  dialect descriptions, but you can't navigate into them yet, and tilt interactions
  (picking, panning in perspective) are basic.
- **Tests panel** relies on textual mentions in `spec/` / `test/` files, not on
  coverage.
- **Cold diff indexing** re-parses both revisions in full. Incremental indexing by
  blob sha would make it near-instant (see below).
- The `shop` fixture is synthetic by design, so the receipt story is reproducible.
  The real-repo results above are the ones that matter for comprehension.

## 6. Promising next experiments

1. **Incremental, per-blob indexing.** Cache the skeleton and ops per file blob sha,
   and re-resolve only files that reference changed constants. Cold PR diffs should
   drop from about 4s to well under 1s.
2. **ruby-lsp / RBS / Sorbet signatures as a type oracle** to shrink the `unknown`
   set. The IR already carries confidence levels, so these can be layered in.
3. **Schema dialect**: parse migrations and `schema.rb` foreign keys
   (`on_delete`), unique indexes and check constraints as DB-side effects of writes.
4. **Evaluate callback conditions on the path** (`on:`, `if: :saved_change_to_x?`
   against the attrs actually written), so lifecycle effects are narrowed rather than
   only listed.
5. **ELK for local ordering and orthogonal routing** inside the stable slot frame:
   run it per column or region with fixed slot constraints.
6. **Exploded view, part 2**: make framework plates navigable (click a stage to open
   the actual Rails callback chain), animate the separation with zoom, and put
   generated association methods, scopes and `delegate` targets on the same back
   plate. This is Mark's "go behind the code" idea.
7. **Machine-inferred grouping lens** (optional, off by default): embeddings of
   normalized IR plus contracts, clustered into domain regions. It changes regions
   only and can never create edges. It's already structurally supported, because
   lenses are pure functions from component to region.
8. **Runtime evidence**: ingest OpenTelemetry or ActiveSupport::Notifications traces to
   weight edges, confirm dynamic-dispatch targets, and show example payloads on
   async edges. This would never execute mutations.
9. **Across-revision identity**: keep layout slots in localStorage keyed by entity
   id, so a component stays where you last saw it across sessions and revisions.
10. **Value-level flow across methods**: connect parameter ports to the argument
    producers at call sites (the IR already has `uses` per call op), giving true
    interprocedural "follow this value".

## Diff correctness: review blind spots (regression tests in test/unit/diff.test.mjs)

| Blind spot | Fix |
|---|---|
| Changed arguments to the same call were invisible (method `sig` and call matching ignored args) | IR ops carry `args`; `sig` includes args; LCS-paired CALL/SPAWN with different args → `changed arguments` |
| Changed value written to the same attribute | WRITE ops carry `kv` (attr → value expr); same model/op/attrs with different values → `changed written value` (sev 4) |
| Edge dedup collapsed distinct port relationships | `web/core.js` `edgeKey` includes from/to ports and label |
| PR canvas capped at 10 methods | `prSeed`: every method with a sev≥3 change, added or removed is seeded (limit 60, rest listed as overflow in the panel) |
| Cyclic helper summaries depended on traversal order | `Idx.summary` is a BFS over the whole helper graph; only complete results are cached |

`npm test` runs the unit tests and the noise stress test. Stress still PASSes; the three real Mastodon diffs show no new noise from argument comparison.

## Design principle: files and classes are provenance, not hard boundaries

Files and classes are where code *lives*, not mandatory grouping boundaries.
Under the folder lens they are hard regions. Under other lenses (transaction,
flow, domain) members may move into the lens's groups, keeping a subtle
provenance chip (file / class) and staying near their siblings unless the lens
has a real reason to split them. Lens switches animate. Later experiment: flag
members whose behavior clusters with a different class than the one they are
declared in ("misplaced code").

## Round 2 additions (Dec 15)

- **Behavioral story** (server/story.js): each method compiled into guard / call-with-effects / write (+callbacks) / async / external / raise / return steps; transaction, loop, branch, rescue and helper regions as blocks; same-class helpers inlined; `after_commit` callbacks hoisted after the transaction; async work enqueued inside a transaction flagged.
- **Shapes, not text, above source** (Mark: "more rectangles, less text"; "no lines of things until the actual lines of code"). Effects are rectangles, regions are boxes, order is arrows. A shape budget from the card's on-screen size opens blocks by importance, so zoom unfolds the story. The IR-operations listing was removed; zoom goes from shapes to source.
- **Value trace** (server/trace.js, `/api/trace`): param or return field → callees (arg→param by position/keyword), jobs (payload→param), instance variables into same-object helpers, return fields into reading callers, and upstream to every write of a model attribute. ~0.4 s on Mastodon PostStatusService (80-hop cap). Limitation: value matching inside an op uses the op's captured expression texts.
- **Transaction-boundary lens**: regions = inside a transaction (opens one, or called inside one) / after commit / background jobs / outside. Switching to it brings in after-commit callbacks of visible writes.

## Experiment: deterministic domain grouping (Dec 16)

`experiments/clusters.mjs` builds an entity graph from the IR alone: calls, spawned jobs,
records written (1.5) and read (0.5), and model callbacks. Edge weight is
log1p(count)/sqrt(deg_a·deg_b), which damps hubs. Plumbing is excluded: any base class or
mixin shared by 8 or more entities (ApplicationController, Redisable, ApplicationRecord…).
The graph is clustered with Louvain, then each large group is clustered again with its two
hubs removed. Source: `app/` only.

Results on Mastodon (1,374 entities, 2,618 relations), run in about 1 s after indexing:
- 37 groups of 3 or more entities. 365 entities land in groups of 1–2, mostly errors and DTOs.
- The top-level groups read as domains: social graph, posts, accounts, read API and
  timelines, tags/collections/pins, sign-in, trends, notifications, moderation (account,
  domain, reports), outbound HTTP, announcements, media.
- Groups cut across folders. Each mixes controllers, models, workers and services, which
  the folder lens cannot show.
- The second level is crisp. Posts splits into polls, incoming remote posts, quotes,
  mentions, posting and edits.

Failures:
- Borderline members: RemoveStatusService lands in the social graph via FeedManager;
  Server checks lands in Trends; Annual report lands in Tags.
- Names taken from the strongest member are poor ("Pagination", "ErrorResponses").
- Louvain depends on input order and is sensitive to small graph changes. Groups moved
  when the plumbing filter changed. A persistent layout will need seeded or incremental
  clustering keyed to the previous commit.

Conclusion: membership and nesting can be deterministic. Names need a naming pass, and a
few borderline moves need judgment. That matches the hybrid plan: an LLM only names groups
and moves borderline members, with results cached per commit. The names in
`experiments/out/mastodon-groups.png` panel B were written by hand as a stand-in for that
step.

## Zoom: magnify vs. semantic zoom (Dec 16)

Mark, after using the app: "I don't necessarily want to zoom and see more information
always, sometimes want to zoom just to see an area of the chart more directly."

The two are now separate:
- Plain scroll or pinch only magnifies. Zooming out still compresses whatever becomes
  too small to read.
- Alt/Option+scroll is semantic zoom: the camera and the level of detail move together.
- Double-click or `[` and `]` change the detail of one card.
- Zooming no longer moves the focus by itself.

The level of detail is `min(camera zoom, max(S.detailZ, camera zoom / 3))`. Detail may lag magnification, but by no more than 3x, because far past that a card is just a big empty shape (Mark: "if you zoom in too far the box goes empty"). Edge labels follow the same level.

## Entry points (Dec 16)

Opening a method or a class now reveals what reaches it from outside, on its left.
`server/entry.js` has a core that needs only the IR call graph. It walks callers backwards
to roots: code nothing in the index calls, or a framework hook (a lifecycle callback).
SPAWN edges are walked through, and entries reached across one are marked async (dashed).
A chain longer than one call is drawn as a single "via A › B" edge.

Framework adapters only label roots; they never change the walk. The Rails adapter maps
controller actions to routes by resource convention (not read from routes.rb) and marks
jobs. On Mastodon:
- PostStatusService#call is reached from POST /api/v1/statuses, and from the scheduled
  statuses scheduler through PublishScheduledStatusWorker (async).
- RemoveStatusService#call is reached from DELETE /api/v1/statuses/:id and the reblog
  route (both async through RemovalWorker), from the statuses cleanup scheduler, and from
  inbound ActivityPub Delete and Undo.
- Some roots (ActivityPub::Activity::*#perform) have no static caller because they are
  reached by dynamic dispatch. They are shown as roots, not hidden.
- Noise fix: some roots looked like entry points only because their real caller is not
  indexed. View helpers (ApplicationHelper#…) are called from templates, and private
  controller filters (ApplicationController#require_functional!) are run by the
  framework. The Rails adapter now labels these as weak, and they are shown only when
  nothing stronger reaches the code.

## Top-down layers (Dec 16)

Mark: "shouldn't the grouping hierarchy make sense, e.g. in a web app layers are like
top down". The layout now runs top to bottom by call depth: entry points on top, then
what they call, down to models and external systems. The active lens's groups are
vertical bands across those rows. Depth comes from the call graph, so this is not
Rails-specific. Edges leave a card from the bottom and enter the next card from the top.
`S.vertical = false` restores the old left-to-right layout.
- Follow-up from Mark: background jobs belong at the bottom of the stack and HTTP at the
  top, and folders should stack like a file tree. Now each lens picks its orientation.
  Execution context, folders and transaction stack their groups as rows. Execution
  context runs from HTTP at the top down to background jobs at the bottom. The domain
  lens keeps vertical bands. Clicking a folder name collapses that folder into one
  compact row of class chips; edges still attach to the chips.
- Rendering fixes: the dot grid no longer turns into a gray wash when zoomed far out,
  and route chips no longer squeeze out the method name.
- `test/interact.mjs` drives the app with real wheel, drag and click events, and reports
  page errors and average frame time (about 16 ms per frame while zooming on Mastodon).

## "What it does" layer (Dec 16)
Cards above source now show a deterministic reading of the method (server/purpose.js),
built only from the IR + story: a headline (verb from class/method name + main input,
with a model type guessed from the variable name and marked `?`), the names it binds
(`source account = migration's account`), and numbered steps named after helpers, each
with what it changes (`source account: moved to account → target account`) or starts
(`later: move (source account, target account)` + the job's own first steps). `if/unless`
pairs become one decision (`target account local and source account local?` yes/no).
Mark's hand-written MoveService/MoveWorker target is the fixture to aim at. Gaps vs it:
labels are helper names, not intent ("transfer relationships"); no direct-vs-downstream
split in header badges yet; edges still start at the card, not the producing step (ports).
An optional LLM pass could rewrite step labels from this structure, cached per commit.

## Go to meaning (Dec 16)
Clicking a type chip (e.g. `AccountMigration?`) opens a concept panel (server/meaning.js,
`/api/meaning`). Deterministic, each fact with its line: what it connects (belongs_to as
source → destination), what it holds (columns + annotated types), business rules (from
`validates` options and custom validators read line by line: each `errors.add` with its
guard, using the app's own English from config/locales via a one-shot Ruby YAML flatten),
limits (constants), save-time lifecycle, named scopes, and IR usage counts. For
AccountMigration it recovers all of Mark's hand-written rules (exists, alias required,
not self, not again, 30-day cooldown). Missing: the "why it exists" paragraph (needs docs
or an LLM grounded on these facts), and processes that use the concept.
- Plain-language layer (server/explain.js, `/api/explain`): Claude Haiku 5.5 (`EXPLAIN_MODEL` to
  override) reads the facts card + the concept's source + README head and returns
  {summary, terms, example} via structured output, effort low. Lazy (on panel open), cached
  per commit in .cache/explain/<repo>/<sha>/. It cannot add links or rules; the deterministic
  card stays beneath it. Without credentials the panel says how to turn it on.
- Parameter types from callers (server/argtypes.js): when every readable caller builds an
  argument the same way (`x.migrations.build`, `Model.find`, a variable assigned from one),
  the parameter gets that model (`type_conf: 'callers'`) and its `param.assoc` reads become
  READs of that table. Mastodon: 16 parameters typed, 15 reads resolved; MoveService#call
  `migration` → AccountMigration from both callers. Also fixed: associations inside
  `with_options` blocks (most of Account's) were not indexed.

## Fidelity, camera and focus as separate controls (Dec 16)

Camera (pan/zoom), fidelity (what a card shows) and focus (who gets more) are now
independent. Controls: **Detail Auto | Manual** (with −/+ for the manual level),
**Scope All | Focus**, and per-card overrides (−/+ on a card, or pin).

- Levels: name → purpose → contract → behavior → implementation → source.
- A card keeps roughly the same world footprint at every level; deeper levels set
  their type smaller in world units. Auto picks the richest level whose text is
  readable at the current magnification (11.5 px to gain a level, 9.8 px to keep it),
  so zooming in fills the same object with more, instead of ballooning it.
- Cards are measured off-screen at their level's width and sized to what they show.
- An explicitly chosen level (Manual, a pin, the Focus boost) that is richer than the
  zoom can show scales that card up once, when chosen, so it is readable at once.
  Zooming never rescales it afterwards.
- Level changes keep the point under the pointer fixed. Nothing auto-fits after a
  fidelity change.
- Implementation/source regions are bounded and scroll on their own (plain wheel);
  pinch still zooms the canvas; scroll position survives re-renders.
  Double-click or `i` inspects a card at reading size.
- Concept cards (AccountMigration, Account) follow the same levels:
  name → what it is → links → rules.

Checks (`node test/fidelity.mjs`, real Chromium, Mastodon MoveService): all 8 pass.
1. Manual: zoom 0.3→2.4 and pan leave levels and layout untouched.
2. Uniform: every card moves to the requested level.
3. Focus: focused MoveWorker at behavior (local vs remote decision), others at purpose.
4. Two workers pinned at source for side-by-side comparison, rest at purpose.
5. Auto zoom 0.39→5.2: levels rise monotonically (purpose at 0.58, contract 1.06,
   behavior 1.57, implementation 2.34, source 3.49); point under the pointer drifts 0%.
6. Zooming back out keeps selection, revealed concepts and per-card overrides.
7. AccountMigration shows its links (account, target account) and 6 rules.

## Per-node annotations (Haiku), lazy and fingerprinted

`server/annotate.js`, `/api/annotate?id=…&mode=cached|generate`. For one method, Haiku
gets the method's file (numbered), the static purpose card, callers, the source of the
jobs/methods it hands off to, facts about its input concepts, a test that names the
class, and the README head (~6–7k tokens; ≈$0.0007 per method on Haiku 5.5). It
returns a domain headline, one-sentence explanation, input roles, outputs, conditions,
async/external effects, concepts, line-cited evidence and an "unsure" field.
The cache key hashes all of that material, so an annotation is invalidated exactly when
the method or any dependency changes. Zoom/pan only reads the cache; generation happens
when a method is opened or a card is focused. Without credentials the cards show the
deterministic layer and a one-time notice. Annotated text carries a ✦ whose tooltip
lists the model, evidence lines and anything it was unsure about.
Not yet verified live from this sandbox (no credentials here).

## Models open as domain objects (Dec 16)

Searching a model (e.g. `Mute`) used to open its class box, which for Mute held only
two private cache callbacks and no connections. A model now opens as its concept: the
records it points at, the records that point at it (including associations declared in
concerns, mapped to the model that includes the concern), the code that creates or
changes it, and its save-time callbacks inside the card. Indexer fix: `with_options
class_name: 'Mute' do has_many … end` now applies its options, so
`Account#mute_relationships` resolves to Mute instead of a non-existent class. Locals
made from an association chain (`mute = mute_relationships.find_or_initialize_by(…)`)
now type their writes (`mute.save!` writes Mute). Mute: 3 writes found (was 0).

## Model view leads with actions, not the object graph (Dec 16, Mark)

Opening a big model and drawing every association (Account has 82) is noise. A model
now opens as one card listing what you can do to it: `create` / `update` / `destroy`
with the number of callbacks each runs and the jobs they start, then its own public
methods (including concerns) that change something, each with its direct and
downstream effects (writes X · later: Y · calls Z). Relationships are indexed and
counted; small models (≤ 6 links, e.g. AccountMigration, Mute) show them, big ones
show "82 relationships ▸" until asked. Clicking an action reveals that method, or the
callbacks the verb runs, plus what they reach, each card stating what it does
(Haiku headline when available). Edges run from the action row to what it opened.

Dec 16: Mark found the Haiku summaries weak (they paraphrase identifiers). Default
summary model is now Claude Opus 5.5 (`EXPLAIN_MODEL=claude-haiku-5-5` restores the
cheap tier); prompt tightened to product-language headlines (3–7 words) and a
≤20-word explanation. Estimated cost ~$0.03 per method annotated on Opus 5.5.
Writes now also reveal the record and the callbacks that kind of write runs
(create/update/destroy; bulk writes are marked as skipping callbacks).

## Plain-language context, discovered in place (Dec 16)

`server/primer.js` (`/api/primer`) writes, once per repo, what the product is, a short
primer and a glossary of core concepts in everyday words (from README, docs, the
product's own UI help text, the most-used models and routes; ~10k tokens, cached by
a hash of that material). Mark does not want to read background first, so the primer
is mainly hidden context: every node summary is written with it and now has three
depths (plain sentence for a non-technical reader, domain explanation, then the
static contract). Glossary words in summaries are underlined; hovering gives the
plain definition and clicking opens that concept. Concept cards use the glossary
definition as their "what it is" line. The full page is behind an "About" button,
optional. Untested live here (no credentials); rendering verified with a temporary
local fixture that was deleted.
Summary length follows fidelity (Mark: "the summary gets shorter as you zoom out"):
name level shows the domain headline under the method name; purpose adds one plain
sentence; contract keeps that plus the static takes/changes/later; behavior adds the
domain explanation, conditions and the concepts it touches. Concept cards: name →
glossary definition → plus the concept summary → plus an example. Zooming only reads
caches; summaries are written when a card is opened or focused.
Simplified (Mark: not "800 levels"): annotations are a headline (label at far zoom),
a one-sentence **summary** in the product's own words (purpose and contract levels)
and a 2–5 sentence **detail** (behavior level). No familiarity mode: domain words stay
short and undefined in the text but are underlined; hovering one shows its plain
definition and marks it known (per repo, in localStorage), after which it is no longer
underlined anywhere.

## Methods as behavior regions (Dec 16, Mark's visual grammar)
Behavior fidelity now draws a method as a region built from the story tree (web/region.js), not a doc card:
public method = region; guard clauses and if/else pairs = a question with yes/no lanes (the card widens with
lane nesting); own-class helpers = nested, collapsed steps (click to expand in place, ↗ to open the definition)
that keep the records they create visible as data objects; creates = "new record" objects with their fields
(fields of `assoc << assoc.build(k: v)` now come from the inner build call); saves/updates = a state marker
with a "runs N callbacks" chip that lists them on click; methods registered as callbacks get an
"also before create" badge (`registeredAs` on /api/method). Unresolved operations stay visible as "?" chips.
Auto-reveal on open is narrowed to components the method hands work to (calls with effects, jobs); written
records and their callbacks are no longer revealed as neighbour cards; error edges only for the focused card.
`push_bulk` counts as starting a job. Inspect now centres tall cards vertically.
Limitations: condition wording is mechanical ("local, no public key, no keypairs?"), not domain phrasing;
some association appends are attributed to the wrong model (MoveWorker#rewrite_follows! shows "Account new record").

## Method panes: interface card + pseudocode + Why (Dec 17, from the design canvas)

Double-click a method card (or select it and press Enter) to open it as a pane on the right; Shift+double-click still inspects on the canvas. Esc closes. `#pane=A,B` in the URL restores open panes.

- **Interface card** (server/pane.js, deterministic): name; in = parameters plus instance variables read before being set (rewrite_follows! "reads @source_account, @target_account"); lookups done before anything else ("looks up Account ×2"); out = job → "nothing · runs as a background job", else fields / tail value / "result of X"; a rescue around the whole method becomes an out note ("returns true on RecordNotFound"); callers ("queued by MoveService").
- **Pseudocode body**: rows from the method's own IR ops, not inlined helpers. If / Otherwise (else of the same decision), For each, In one transaction, If it fails with. Guards fold to one row. Own helpers are one row each that open their own pane; other components only when they have effects (predicates and readers are plumbing). Tags = records written / jobs started / external systems of the callee.
- **"Say more than the code" rule**: top lookups move to the interface; repeated calls fold (update_count! ×2); 3+ consecutive single-line helpers merge into one group row (expand to see/open each); unresolved chained lookups are counted in the footer and shown in the </> view instead of as rows (unresolved calls with arguments or a bang stay as rows).
- **Claude layer** (only when a pane opens, cached under .cache/pane per material hash): one call relabels rows (ids fixed, cannot add/remove) and writes a one/two-sentence summary + plain "out". Without credentials the pane shows the deterministic labels.
- **Why** (per row, on demand): `git log -L a,b:file` on the row's lines (a condition includes its branches), formatting commits dropped (rubocop/lint/style), then one Claude call with source, callee source and commit messages → why + confidence (confident / likely / unclear purpose) + basis + history sentence. Cached under .cache/why. History shows even without credentials.
- Sweep over 262 Mastodon methods: 0 errors, 4.3 rows per pane on average (max 29). MoveWorker#perform reads: If both local → rewrite follows, update_count ×2; Otherwise → queue follow unfollows; group(copy notes, carry blocks, carry mutes); raise saved error. Why on its condition returns the same 4 commits found by hand (#11980, #12301, #19998, #24808).
- Not built yet: the "not carried over" gap check, PR-diff highlighting of interface cards, lines from the canvas card to the first pane.

## Flow view: ways in (upstream to the roots) and everything it runs (downstream), Dec 17

`web/flow.html?repo=mastodon&m=FollowService%23call` (also "Flow ↗" in a method pane header). Server: `server/flow.js`, endpoints `/api/flow/node` and `/api/flow/up`.

What it shows, all deterministic from the IR plus a few Rails conventions read from source:
- **Downstream** = all of the app's own code that runs because of a line. Three kinds of line: direct calls (solid, like go to definition); implied (dotted violet) from the exact line that saves a record to each callback and validation Rails runs for that save, grouped and ordered as Rails runs them, framework code hidden; later (dashed orange) to jobs (`perform_async`) and mailers (`deliver_later`). A mailer method chosen at runtime (`public_send(type)`) is shown as "picked at runtime" with its candidate methods, not guessed.
- Every card and step carries what it sets off **transitively**: records written, jobs, email, HTTP, Redis, and how many methods can run. FollowService#call reaches 233 methods, 7 models, 5 jobs, email and HTTP (the HTTP is ActivityPub::DeliveryWorker → Request#perform, three hops into a job).
- **Upstream** walks callers back to the roots (HTTP routes by controller convention, tootctl commands, rake tasks read from lib/tasks, incoming ActivityPub activities, schedulers), crossing jobs ("later") and callbacks ("on save"). Never a caller count. The rail groups roots by kind and calls out the minority kinds ("Not only web requests: also tootctl accounts migrate, another server sends FeatureRequest, scheduled: ScheduledStatuses"). Pinning a root lays its path out as cards on the left.
- Cards: − / + per card (name → purpose (doc comment, file) → steps → source), `</>` flips to the real file scrolled to the method, ▸ opens everything a card runs, a step or code line opens just what that line runs, double-click re-centers, Esc undoes one action. Zoom is only the camera (pinch / ⌘-scroll); plain scroll pans; scroll inside a file scrolls the file.

New resolution done in `flowIndex` (lazy, once per index, ~290 ms on Mastodon; queries then take 0–2 ms):
- Receiver types for calls the indexer left open: params and ivars typed by callers or by name (`source_account` → Account, exact class names like `request` → Request), associations (`active_relationships.create_with(...).find_or_create_by!` → Follow, has_many through ancestors and concerns), and return types (`build_request(...)` returns `Request.new(...).tap {}` so `.perform` → Request#perform). 307 more calls resolved across Mastodon (268 by name, 34 typed, 5 by callers). Spot check: 25 random name-typed edges all looked right reading the call sites. Paths that rely on a name-typed step are marked "likely" in the rail.
- Implied edges: 1,459 across Mastodon. Includes `validates ... language: true` → LanguageValidator, `validates_with FollowLimitValidator, on: :create` (respects on:), and callbacks added by concern macros (`rate_limit by: :account` → the after_create/after_rollback blocks inside RateLimitable's `class_methods`), shown with their source since they have no method name.
- Mastodon numbers for FollowService#call: 40 entry points (38 HTTP incl. filters, 8 incoming activities, 5 tootctl, 1 schedule); 33 only through a background job. Account#follow!: 47. Follow#increment_cache_counters (a callback): 44, reached via "on save" edges.

Limitations:
- Routes are by controller convention, not read from routes.rb (custom routes show the conventional path).
- `before_action` filters are roots only when nothing else reaches; they are listed last, folded.
- Dynamic dispatch (`public_send`, `constantize`, ActivityPub::Activity.factory) has no edge; activity handlers become roots as "another server sends X", which is the right reading for this app but not a general rule.
- Name-based typing can be wrong on unusual names; such edges are marked, and unresolved calls ending in `!` stay visible on the card ("Not resolved").
- Upstream stops after 600 methods or 14 hops (it says so). Source is read from the working tree, so a non-HEAD rev may show slightly different lines.
- Walkthrough: `node test/walkthrough.mjs out.webm` (server on :4173).

## Use-case walkthroughs (Dec 17, evening)

Three cold walkthroughs on Mastodon, recorded with `node test/review-video.mjs <pr-invite|pr-strike|ui-boost> out.webm`.

**1. Mentioned on PR #41458 (invite uses, `?pr=048c1f099`).** What helped: the PR box shows the *behavior* diff of saving a User (counter_cache +1/−1 replaced by an after_create +1), so the point of the fix (deleting an account no longer returns the invite use) is readable before any diff line. "Created by / Destroyed by" lists who runs it. Friction found and fixed: counter_cache and Devise sign-up were invisible; `x = X.new; x.save` counted as an update; camera fit ignored the rail.

**2. Mentioned on PR #41945 (moderation strikes, `?pr=db13cc1ea`).** The changed method lives in an abstract base class. Friction found and fixed: template-method dispatch left "no caller found"; then override fan-out produced wrong paths until upstream became receiver-aware (per-seed BFS with a class constraint) and local variables got typed. Now 4 real paths through two subclasses. Still missing: a data-flow answer to "where does status_ids come from?" (server/trace.js has traceValue, not wired in).

**3. Start from the screen ("Boost").** New: `server/ui.js` maps words on screen → en.json key → components showing it → imported action (one more hop through thin wrappers) → API request → controller. Boost, Authorize, Mute, Block resolve to the right controller action. Limits: when the screen doesn't import the action directly we match by name (labelled "matched by name"); "Unboost" wrongly lands on the reblog request; server-rendered (Rails view) screens are not covered.

**Routes are read, not guessed.** `indexer/routes.rb` walks config/routes (Prism AST, nothing executes): 664 routes on Mastodon; skipped: mount ×3, devise_for, doorkeeper, 17 verb lines with no resolvable controller. FollowService upstream went from mostly "likely" guessed paths to 0 guesses; public controller methods with no route are no longer shown as endpoints. Limit: routes come from the working tree even in PR mode.

**Entry-point compression.** Upstream is a trie: at most 4 callers per node (HTTP > federation > CLI > scheduled > rake, roots first, fewest hops), then "+N more callers" and "N entry points behind this" stacks; single-child chains auto-expand. FollowService: 70 roots → 4 cards + 3 stacks on first view.

## Editor card and split (Dec 17, late)

Model agreed with Mark: a card is code; a line = "this line calls code that lives elsewhere" (direct, callbacks via save, jobs later); left = who uses it back to the roots, right = what it uses. The editor is the most zoomed-in card.

- ✎ on a code view edits the real file in place (highlighted overlay on a textarea; no autocomplete). ⌘S → `POST /api/flow/save` writes the file (existing .rb inside the repo only) and re-indexes: 4.0–4.8 s on Mastodon (full re-index; per-file incremental indexing is the next speedup). The canvas redraws, new edges from the edited card open and flash, changed lines are green, and a toast diffs what the focus sets off (e.g. "+ job BootstrapTimelineWorker · 233 → 245 methods").
- Edits made outside the app are noticed: the working-tree index is re-checked (git status + mtimes) at most every 2 s.
- ⌘-click a name in code view: another file → its card opens to the right from that line; same file → scroll in place with "← back to line N". If a line dispatches to several subclasses, ⌘-click picks the one whose name matches.
- ⫽ (or ⌥-click) opens a second trace in a split (iframe of the same page). Cards on both sides get an "in both" marker; hovering one lights its twin. Opening a split hides the rail for room.
- Recorded: `node test/review-video.mjs editor out.webm` (edits mastodon/app/services/follow_service.rb; revert with git checkout afterwards).

## Static answers: choices, columns, effects, breakage, gaps (Dec 18)

Mark: production data is optional; patterns are labelled only when they hide which code runs.

- **Hidden choices.** A call whose receiver is picked at runtime fans out to every candidate and says what decides it: `TranslationService.configured` (strategy, chosen by `configuration.deepl[:api_key].present?`, each an adapter over an external API), `ActivityPub::Activity.factory` (16 handlers, picked by `json['type']`), `send("end_of_support_#{…}")` (3 mailer methods). 8 such sites on Mastodon. Template method: "each subclass defines its own".
- **Columns are cards.** db/schema.rb + every write/read: setters, hash keys in create/update/where, permitted params, serializer `attributes`, predicate checks. 3313 uses over 123 tables. `accounts.locked`: 5 writers, 11 readers grouped by checks / queries / computes / reads, 2 serializers.
- **What it changes** (rail tab ⚡). Records and the columns set, cascades (dependent: and database foreign keys with on_delete), jobs, email, HTTP, Redis writes, cache, broadcasts, search index, files. Each item keeps its path; click to lay it out. FollowService#call: 35 items over 233 methods (17 now, 18 later). Pure reads (redis get/type, cache read, client setup) are left out.
- **Not undone on rollback.** Items reached inside a transaction (a `transaction` block, or before/after save/destroy callbacks) that can't be rolled back. after_commit resets it; paths through a runtime choice are "possible" and never flagged. Scan of service `call` and controller create/update/destroy: 11 flagged. Real ones include ProcessLinksService resolving remote URLs (HTTP, then RemoveStatusService broadcasts) inside `Status.transaction`, ProcessMentionsService making HTTP requests inside one, and Bookmark's after_destroy writing Redis.
- **PR mode: what could break.** Per changed method: return value nil vs not (with every caller, marking those that test for nil), parameters (removed / new required, with call sites), worker `perform` arguments (jobs already queued), schema changes (removed column → code still using it; NULL allowed → readers; NOT NULL → writers). Plus an effects diff per changed method. #41945: "status_ids could return nil before; now always returns a value" with its 3 callers: the delete query, the RemovalWorker push, the strike email, which is exactly the bug. #42359: 3 columns can now be NULL, with their readers.
- **Scheduler roots.** config/sidekiq.yml (every / cron / interval), sidekiq-cron, Solid Queue recurring.yml and whenever: "every 1 minute: AccountsStatusesCleanup", "daily (cron): UserCleanup".
- Walkthrough: `node test/review-video.mjs static out.webm`.
- **Gap check.** Other public services, controllers, jobs or handlers that create or delete the same record (callers of the same writer, plus other writers); effects most of them have and this one lacks. Mastodon finds few peers; the useful hit: an incoming ActivityPub Block doesn't remove the blocker from the target's collections or delete NotificationPermission, unlike BlockService. Unknown whether intended.

**Accuracy (`node test/accuracy.mjs`, seed 7).** 40 random entry-point paths (243 hops) and 40 random effects (121 hops). Every hop's source line was checked to contain the callee's name, its job class, or a save for a callback: 359/364; the 5 others are `super` calls, which are correct. Hand-checked 70 random hops for the right target: 70/70. Every effect points at a real write line after dropping reads. Precision is high; **recall is the weak side**. `node test/recall.mjs`: of app calls to a uniquely named app method, 24% are linked; hand-classifying 25 misses, about a quarter are true misses (the rest are the same name on another receiver). True misses: Rails `delegate`, helper modules mixed into views/controllers, methods on objects the HTTP library returns, Devise's `resource`. Fixed this round: `X.instance` (Singleton, +386 edges: ActivityPub::TagManager is everywhere) and concern `class_methods do` (Account.find_local!, Account.representative were instance methods in the index).

## More languages: Python, TypeScript, Go (Dec 17)

Mark asked whether the explorer generalizes ("universal codebase grokking").
The test: write a frontend per language that emits the *same* behavioral IR
(same op kinds, guards, regions, ids, `rails` dialect block) and change
nothing in the views. Server dispatch is `server/indexers.js` (language
detected from tracked files; `repos.json` may pin `{ "path", "lang" }`).

| frontend | parser / resolver | dialects |
|---|---|---|
| `indexer/python/index.py` | stdlib `ast` (no deps); imports + annotations + `Model.objects` chains for types | Django ORM (fields → schema, FK → belongs_to + reverse has_many, managers/querysets → READ/WRITE, `atomic()` → transaction region, `pre/post_save` receivers → callbacks), urls.py routes (follows `include()`), `request.GET/POST` inputs, responses, Celery `.delay`, `on_commit` |
| `indexer/ts/index.mjs` | TypeScript compiler API + **type checker** (tsconfig path aliases; packages need not be installed) | sequelize-typescript (`@Table`, `@Column`, `@BelongsTo/@HasMany`, `@BeforeSave`… → callbacks), instance/static persistence, `sequelize.transaction(cb)` region, Koa/Express `router.post("x", …mw, handler)` → synthetic route methods, `XTask.schedule()` → SPAWN to `perform`, `Event.create({name})` → EMIT with subscribing processors, Prisma, raw SQL, fetch/axios/AWS/Redis/SMTP |
| `indexer/go` | `go/parser` + `go/types` (stdlib type-checked from GOROOT source; third-party modules opaque) | `database/sql` with the SQL text parsed (verb, table, SET/INSERT columns, joins), `CREATE TABLE`/`ALTER TABLE` strings → schema, tables matched to structs by name, GORM, `mux.HandleFunc("POST /x", h)` routes, `go` → SPAWN (inline closures get a `goroutine` execution context), channel send → EMIT linked to functions that receive from a channel of the same element type, interface calls → implementations in the repo, returned non-nil `error` → THROW |

### Measurements (cold index, this container, one process)

| repo (lang) | files | entities | methods | ops | index | calls resolved | calls unknown | external calls | data effects | models / tables | assocs | callbacks | routes |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Mastodon 80261bc (Ruby, reference) | 1541 | 1760 | 7653 | 56216 | 3.0s | 38% | 54% | 50 | 8156 | 239 / 123 | 558 | 141 | (convention) |
| Healthchecks d46613e (Python/Django) | 230 | 467 | 752 | 7747 | 0.6s | 53% | 27% | 36 | 1518 | 12 / 12 | 21 | 0 | 132 |
| Outline 9ec8bab (TypeScript, whole repo incl. React app) | 2048 | 1801 | 5985 | 59060 | 8.5s | 55% | 30% | 116 | 4483 | 42 / 41 | 156 | 101 | 255 |
| Miniflux 2afb1e3 (Go) | 353 | 471 | 1527 | 17846 | 2.6s | 87% | 6% | 132 | 917 | 9 / 16 | 22 | 0 | 165 |

"Calls resolved" = CALL ops with an exact in-repo target; "unknown" = CALL
ops the frontend could not classify (stays visible, per the rules).
Outline's server alone (`SPATIAL_TS_DIRS=server`, 619 files) indexes in ~4.5s
with 69% of calls resolved. Indexing at a revision (PR mode) works for all
three (`git cat-file --batch`, never touches the work tree).

### What carried over unchanged
- Every view (folders lens, method cards, the new behavior regions, contract
  panel, lifecycle/callback panel, entry points, value tracing, diff) works on
  all four languages with no language branches in `web/` or `server/` beyond
  dispatch, the highlighter and a generic "declared route" entry adapter.
- The IR's dialect slots were general enough: Sequelize decorators and Django
  signals both land in `rails.callbacks` with Rails event names
  (`before_save`…), so "what does this save trigger" works across ORMs.
  Callbacks may now carry an explicit `target` (a module-level Django receiver
  is not a model method).
- Static typing is the biggest lever: Go (go/types) resolves 87% of calls,
  TypeScript (checker) 55–69%, Python (imports + annotations) 53%, Ruby
  (conventions) 38%. The untyped residue in each is mostly library receivers.

### Limitations found
- Language-specific idioms leak into "story" text: Python assigns fields one
  by one and then saves, so the behavior view shows five "Flip saved" rows
  for one `INSERT` (dirty writes rendered like saves). Fold dirty writes into
  the following persist op in the renderer, not the IR.
- Go error plumbing dominates: `if err != nil { return … }` is a DECIDE +
  THROW pair after almost every call. Marked `err_check: true` on the DECIDE
  so views can collapse it; not yet used.
- Go transactions (`tx := db.Begin() … tx.Commit()`) are not lexical, so they
  are CALLs tagged `tx: begin|commit|rollback`, not a REGION. Same for
  Outline's route-level `transaction()` middleware (named in `middleware`).
- Builder chains (Go `NewRequestBuilder().With…()`, TS `zod` schemas) produce
  one CALL per link, as in Ruby.
- Struct field access in Go is not a READ (plain memory); in Python/TS model
  attribute access is (lazy relations are real queries).
- Event subscribers are linked only where the subscription is declared as
  data (Outline `applicableEvents`, Go channel element types).
- TypeScript frontends (React) are indexed as "view" lane classes/functions;
  JSX is walked as expressions, components are not yet a first-class concept.

### Run it
`repos.example.json` lists the corpus; clone `outline/outline`,
`healthchecks/healthchecks`, `miniflux/v2` (as `miniflux`) beside the repo.
Needs `python3`, `go`, and `npm install` (adds `typescript`).

Screenshots: `docs/img/lang-python-healthchecks.png` (sendalerts `handle_going_down`
as behavior regions), `docs/img/lang-typescript-outline.png` (`documentCreator`
with the Sequelize hooks its save fires), `docs/img/lang-go-miniflux.png`
(`RefreshFeed` in its neighborhood).

## Streamlining: one canvas with a file tree (Dec 18)

Mark: "we've accumulated a bunch of cruft"; the canvas is the product, and "Flow" as a separate page was confusing. Audit (keep / merge / cut) against the agreed model, then:

- **One page at `/`.** The trace page became the home page. Deleted the first canvas and everything only it used: detail Auto/Manual and Scope, orientation toggle, grouping lenses and folder regions, projections, Explode, story/behavior regions, method panes UI, AI summaries / glossary / primer UI, inspect panel; server endpoints entrypoints, meaning, primer, annotate, explain, domains, consumers, entity, methods, table, pane (relabel); their tests. About 5,900 lines removed. server/pane.js (pseudocode rows, Why) and server/primer.js (context for Why) stay.
- **File tree on the left** (`/api/tree`): folders (single-child chains collapse: `app/models/concerns`), files, then methods grouped by class. Folders, files and methods with a card on the canvas are marked; the focused method is revealed and highlighted.
- **One detail control.** `−` / `+` walk name → purpose → steps → source → editing the file. The separate `</>`, `✎` and `◎` buttons are gone (double-click re-centers).
- **Less text per card.** Effect chips only on the focused card or a card given more detail; "⚡42 / ?12" spelled out ("42 callbacks", "12 unresolved"); the "Checks:" footer is gone (predicates are reached from their row). "Not resolved" stays (unknown operations stay visible).
- **Side panel on the right**, summing up entry points (the list of paths duplicated the left side of the canvas and covered it).
- **Layout:** each column stacks on its own, so opening a card adds to the next column and never moves its siblings. Names break at underscores, not mid-word.
- **Moved over:** "why?" on each step of the focused card (git history of the lines + Claude's reading when credentials exist); **Review a change…** commit picker that opens PR mode; repo picker; an empty state instead of silently opening FollowService#call.
- Not moved yet: model cards (Status: create/update/destroy with callbacks) and value tracing from parameters (server/trace.js is kept for it).

**Files open as editors (Dec 18, Mark).** Clicking a file in the tree no longer starts any analysis: it opens the whole file as an editable card (⌘S saves and re-indexes; read-only in PR mode). Clicking a method in the tree opens its file at that method. Tracing is on request: **Trace** on the file card traces the method the caret is in (the button names it; disabled while there are unsaved edits). `Esc` from a trace returns to the file. `/api/file` now returns each method's line range for this. Saving accepts any existing source file of the four languages, not only .rb.

**Cards can be dragged (Dec 18, Mark).** Any card (trace cards and the file editor) moves by its header or any part that isn't a control, step, code or editor text; lines follow live. Dragged positions override the automatic layout until the next trace starts (opening more cards keeps them). Only the dragged card moves, not its subtree.

## Behavior map: a table of contents by behavior, not folders (Dec 19)

Mark: "maybe you shouldn't actually see the code… but files are kind of the primitive." Mock-up of browsing an app by what it does: **Happenings** (verbs), **Things** (records), **Outside world** (where effects leave the app), each linking to the others; files only as "view source". Mastodon: https://claude.ai/artifact/2yWpJ7z4zQJeqzDCedGP64. Code: `experiments/behavior-map/` (`extract.mjs` → `build.mjs` → `index.html` + `data.json`).

- **Happenings** = entry points (`entries()`: routes, tootctl, timers, federation) that change something, grouped by their *core*: the one callee that accounts for ≥60% of the entry's effects, followed down (controller → `FollowService#call`); a callee with >14 distinct callers is a helper, not the work (stopped `AccountableConcern#log_action` from swallowing 8 admin actions). Same action from two screens (web admin vs API, v1 vs v2) with identical effects merges into one. Mastodon: 1,038 entry points, 683 only read, 303 happenings (133 people, 106 staff, 16 servers, 13 timers, 35 tootctl).
- **Another happening's work is linked, not inlined.** Effects whose path passes through another happening's core become "Can lead to" that happening. Without this, every account lookup "deleted 21 kinds of record" via ProcessAccountService → DeleteAccountService; with it, e.g. "View suggestion" shows 1 risk instead of 5.
- **Things** = models any happening writes (111), with columns from schema, create/change/delete lists, which outside systems their changes reach. **Outside world** = 10 groups by a rule table over effect kinds and paths (mail, push worker, streaming publish, ActivityPub delivery, webhooks, FASP, link fetches, search index, files, other HTTP).
- **Labels:** names and one-line meanings for 82 happenings and 36 things are written by Claude (`labels.mastodon.json`); the rest are named from the route ("Edit relay preference") and say so. Structure is all from the IR.
- **Engine fix found on the way:** `effects()` skipped every template-method hook (`override` edges), so "A moderator acts on an account" (suspend/silence via `Admin::BaseAction#save!` → `Admin::AccountAction#process_action!`) showed no effects and dropped out of the map. It now follows an override when the walk knows `self` is that subclass (receiver type of the call that got there). Stress test still PASS.
- **Limits:** effects ignore argument values, so "Someone follows" still lists conversation push and notification delete (known false positives from Dec 18). Risk score is a crude sum (deletes, cascades, federation, email, effects escaping transactions). Steps in a lane are ordered by call depth, not execution order.

**Behavior map, round 2 (Dec 19).** Mark asked for the blind spots to be shown as examples, and for a PR.
- Deep pages for "Someone follows an account" and "A moderator acts on an account": branches written as examples with ✓/✕ (Claude, citing the condition's line), records before/after, size and timing badges on steps, a "how sure" note, and an input → output table for the decision logic (who gets an email; which actions a moderator is offered). All of it lives in `labels.mastodon.json` under `deep`.
- A second gap in `effects()`: the walk keyed visited methods by id, so `Admin::BaseAction#save!` reached for `ModerationAction` hid the same method reached for `AccountAction`. Suspend still vanished on the web admin screen. Now an inherited method running for a known subclass is its own node (`id|Subclass`).
- Cores: a callee only becomes the happening's core if it does all the caller's own writes. Otherwise "Add relay" turned into "fetch the relay's account" and lost "Changes Relay".
- PR view: `prdiff.mjs` indexes the commit and its parent, builds both maps and matches happenings by way in. A change counts only when the PR touched the file behind it, or it comes from the schema (cascades). On mastodon#41636 (broadcast relays) it found 1 new happening, 4 changed, 3 that changed only through the new cascade, 1 new record and 4 migrations. It missed which relays get a post (a query scope, the same "Other servers" before and after) and a bulk `upsert_all` insert. Scenario cards found a real migration risk: the backfill deletes any relay it can't match to an account by inbox URL.

**PR as an overlay, not a tab (Dec 19, Mark).** "Happenings" is now **Behaviors** (and Things → Records). The Changes tab is gone. A PR picker in the header overlays one PR on the whole map in a single PR color (magenta). Tabs show how many items it changes. Each list pulls changed items to the top, marked new or changed. Each changed page gets a box with what changed there, plus that page's scenario cards and migrations; added steps are outlined and removed ones struck through. The opening wall of text is replaced by a three-line strip and a "Start with the riskiest part" button. Changes marked as noise don't mark records or systems. Records count as changed when the PR touches their model file (`changedThings` in prdiff).

## Behavior map on an unseen repo: Umami (Dec 19)

Umami (Next.js App Router + React + Prisma, 1,416 TS files, sha 71b7be5) was never indexed before. Out of the box the TypeScript
frontend gave 0 entry points and 0 models, so the map was empty. Fixes, all in the IR (no view branches on language):
Next.js `app/**/route.ts` exports become routes (147 files, 213 entry points); `schema.prisma` models become model entities
(29) and `prisma.client.x.op` / `tx.x.op` write them; raw-SQL helpers (`writeRawQuery(\`insert into session …\`)`) map to tables;
receivers typed by a package type (`let producer: Producer` from kafkajs) reach that package even without node_modules;
closures inside expressions (`runQuery({ [PRISMA]: () => …, [CLICKHOUSE]: () => … })`) are walked. flow.js takes routes the
frontend found as entry points and client-library systems (Kafka, ClickHouse, Stripe…) as a `service` effect.
Map: 65 happenings, 29 things, 2 outside systems; 145 of 213 routes only read. Indexing 5 s. Effects that >50% of happenings share
(API key last-used, auth refresh in Redis) are said once instead of on every happening. Names for all 65 happenings and 19 things
are Claude-written (experiments/behavior-map/labels.umami.json) after reading routes and the schema; ~1.5 h end to end, most of it IR fixes.
Limits: a happening's steps come from its core only, so work the entry does beside the core is dropped (POST /api/record's heatmap
writes); config-chosen stores (Postgres vs ClickHouse vs Kafka) show as if all happen; the tracker script and React UI are not
entry points (the map starts at the server). Unit tests fail in this container before and after (Prism gem version), outline not re-checked.

**Overlay round 2 (Dec 19, Mark).** The PR box now sits under each page's description. The strip at the top is one sentence on what the PR is for (Claude, `why` in the notes) plus a computed overview: new records, new behaviors, changed records and behaviors (all linked), how many more it ripples into through deletes, and how many migrations can delete data. A record's added columns are marked (`colsChanged` in prdiff). To reuse it on another repo: `extract.mjs` at REV=sha^ and sha → `build.mjs` each → `prdiff.mjs` → `prpage.mjs` with a notes file (`why`, `notes`, `scenarios[].on`, `migrations[].on`, `things`, `world`, `unseen`, `startHere`). `index.html` reads `pr-<n>.json`.

## Behavior map on a Rails app nobody here had read: Fizzy, with a PR (Dec 19)

Fizzy (basecamp/fizzy, 37signals' kanban app) at the merge of #2246 "Add self-service account deletion" (eceb6c9b4, Jan 2026).
Map: 75 behaviors, 34 records, 228 ways in (routes + Solid Queue timers), 146 only read; index 1.2 s. PR overlay: 2 new behaviors,
1 new record, 1 migration, and 12 behaviors that run code the PR edited (the webhook guard), from `prdiff.mjs`. Names, overview,
PR summary and scenario cards are Claude-written (`labels.fizzy.json`, `profiles/fizzy.mjs`, `pr-2246.notes.json`), ~1.5 h end to end.

Indexer fixes Fizzy needed (37signals style: thin controllers, behavior in many small model concerns):
- `include Closeable` inside `class Card` now resolves to `Card::Closeable` (Ruby looks inside the class body first); `include ::Eventable` resolves top-level only. Before, almost every card action reached nothing: 43 behaviors → 65.
- Inside a concern, an implicit-self call the concern doesn't define (`track_event`, `create_closure!`) is looked up on the one model that includes it.
- `create_<assoc>!` on a has_one/belongs_to is a create of the target model.
- `Current.account` / `Current.user` (ActiveSupport::CurrentAttributes) are typed by name.
- Solid Queue `config/recurring.yml`: entries are read as blocks (`class:` or `job:` or `command: "Model.method"`, schedule before or after); a command on a concern's class method finds the concern. Before, every timer got the wrong schedule or none.
- `prdiff.mjs` adds a `reaches` kind: walk each behavior's calls (jobs, callbacks) and mark it when it reaches a method whose lines the PR changed. This is what shows the "percolation" of a guard like `unless account.cancelled?` that changes no step.
- `ops.mjs` recognises Kamal (`config/deploy.yml`).

Page changes (shared with the Mastodon map; Mastodon still loads `pr-41636.json` when `data.meta` has no `pr`): the PR file comes from
`data.meta.pr`; an optional hand-written `summary` (with `[[t:Id|label]]` links) replaces the computed overview; behaviors that only run
changed code get their own "Run code #N changed" group and a box listing the edited lines in plain words (`edited` in the notes);
records named in the notes' `things` are marked; with no PR the strip and picker stay hidden (they showed an empty pink bar before).

Limits: `set_callback`/`run_callbacks` hooks aren't followed, so Stripe (saas/) is invisible and named in "Can't see" notes. Jobs whose
target is picked at runtime (`NotifyRecipientsJob`, digests, push) stop the walk, so "push notifications stop for cancelled accounts" is
a note, not a mark. Turbo Stream broadcasts (live updates) aren't effects yet. Routes and schedules are read from the working tree, so
the corpus is checked out at the PR's merge commit and the parent is indexed with REV.

**Fizzy map v2 (Dec 20, Mark said yes to the coordinator's UX list).** `experiments/behavior-map/v2.html`, same data.json and pr json, phone first.
Front door: one sentence, the PR banner (2 sentences + "Walk through it"), a picture (records packed in the middle sized by how many
behaviors write them, outside systems and other stores on the rim; tap to filter the tiles), then the 6 core flows as tiles.
Behavior pages: one sentence, a worked example (made-up people, real records and branches; `examples` in labels.fizzy.json), and
three marks: seen in code / guessed / can't see (profile `meta.blind` rules plus the PR's unseen notes); the rest is behind Details.
PR: a 5-stop walk (`walk` in the notes), riskiest first, Next/Back and arrow keys; elsewhere the PR is a one-line note and a small tag,
never a frame. Checked at iPhone 13 width, no horizontal overflow.

v2 two-panel (Dec 20): on screens 960px and wider the records/outside picture stays on the left (sticky) and pages open in the right panel. Clicking a piece of the map opens that record, system or store; the map lights whatever the current page touches (behavior, walk stop, record) and keeps one fixed arrangement so it works as orientation. Phones keep the single column with the picture inline on the front door.

Round 4 on the Fizzy v2 page (Dec 20, Mark):
- PR coverage check (prdiff `coverage`): every changed non-test line goes in one bucket: run by a behavior, a way in, a guard (called or before_action, writes nothing), read by the map (routes/timers/schema), screens, changed code with no caller, or a declaration outside any method. On #2246: 17 of 21 changed methods are on the map; not on the map were `discard_on ActiveJob::DeserializationError` added to 11 jobs (queued work for deleted records now vanishes quietly), `has_one :join_code, dependent: :destroy`, the Stripe set_callback hooks, and `reactivate`, which nothing calls. The walk's last stop shows this; `coverNotes` in the notes file give plain words per declaration.
- Why a step happens: extract.mjs records each effect's call path with the IR's guards on every hop (if / else / rescue / when). The page flags only conditions most of the behavior's steps don't share (so "if the form is valid" isn't noise) and shows the hops with source links. `stepWhy` in labels holds Claude's one-liners for surprising steps (signup "Deletes Account" = clean-up in a rescue).
- Indexer fix: a bare `session` / `cookies` / `flash` / `params` in a controller is Rails' request object, not a model (session.delete(:return_to) showed as "Deletes Session" on sign-in).
- Record pages say Created by / Changed by / Deleted by with each behavior's one sentence; examples are labeled "Example" with an op + record column and an "In the example" column. An Ask box (artifact `sample` capability) answers questions from the page's facts only.
- Swimlanes (Mark, Dec 20): on a behavior page (and behavior walk stops) the left panel shows that behavior as lanes (Way in, Records, Background jobs, Outside the app), left to right in time (right away / later / later still). Built from each step's call path: a `later` hop starts a job column. Jobs the map can't follow get the yellow dotted underline. Plus a header Back button (history back, front door if nothing to go back to).
- Drill-in (Mark, Dec 20): tapping a box in the swimlanes opens a panel about that box in this behavior instead of jumping to another page: for a record, what this behavior does to it, when, the example value, columns it sets and why; for an outside system, what is sent and to whom (Claude-written `worldDetail` in labels, e.g. webhooks: only 11 actions are ever sent, HMAC header, 7 s timeout); for a job, what it then does. Every panel has "The code that gets here": the source lines along the call path, embedded at build time (`SRC_DIR`, 147 snippets for Fizzy, ~30 KB).
- Code panel (Mark, Dec 20): code opens in its own panel over the right column (full screen on a phone), not under the lanes: the whole file in a read-only CodeMirror 5 editor (vendored in experiments/behavior-map/vendor, MIT, loaded on first use), syntax colours, line numbers, ⌘F search, scrolled to the line with every hop of the path marked, and the call path as clickable breadcrumbs across files. build.mjs writes the files a page needs with SRC_OUT (77 files, 97 KB for Fizzy).
- Flow before code (Mark, Dec 20): tapping a swimlane box opens the right-hand panel on a Flow tab: what happens there (the drill summary), then "How the code gets there" as a chain of method flowcharts built from the IR (decisions as pills with yes/no/if-it-fails branches, transactions as dashed "all or nothing" boxes, writes as coloured chips, queued jobs, the step that leads on highlighted, arrows saying "calls x", "that save runs a callback", "later, in a background job"). Any step or heading opens the Code tab at that line. extract.mjs now emits `methods` (ops of every method on a path; 121 for Fizzy).

### Behavior map v2: way in shows what each line leads to (Dec 21)
- Mark asked why tapping the way in on "Move a card to a column" didn't show where Event and Entry get created. The panel only drew the core method's own flowchart; Event is made one call deeper (Eventable#track_event) and Entry by an after-save callback (Card::Tracked#track_board_transfer -> Entry.record), so neither appeared.
- Now each line of the core flowchart lists the steps whose call path starts there, split into "leads to", "saving this also runs callbacks that", "and later, in background jobs" (from each step's `why` path). Tapping one draws that step's full chain below. Check: all 73 cores place every step on a drawn line (3 land on a decision whose test is the call).
