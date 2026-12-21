// Fizzy (37signals' kanban app, Rails 8 + Hotwire + Solid Queue/Cache/Cable): who starts things and where effects leave the app.
export const AUD_ORDER = ['people', 'owners', 'entry', 'schedule'];
export function audience(e) {
  if (e.kind === 'scheduled') return 'schedule';
  const [verb, p = ''] = e.text.split(' ');
  if (/^\/(session|signup|join)\b|^\/users\/(joins|verifications)\b/.test(p)) return 'entry';
  if (/^\/account\b|^\/users\/:user_id\/role|\/webhooks\b/.test(p) || (verb === 'DELETE' && /^\/users\/:id$/.test(p))) return 'owners';
  return 'people';
}
export const WORLD = [
  { id: 'webhooks', name: 'Webhooks', what: 'URLs a board admin registered to hear about card events. Each event is posted to them, signed, from a background job.', test: (f, p) => (f.type === 'http' || f.type === 'job') && /Webhook/.test((f.name || '') + p) },
  { id: 'email', name: 'Email', what: 'Sign-in links, notification digests, export-ready and account messages, through SMTP.', test: (f) => f.type === 'mail' },
  { id: 'push', name: 'Push notifications', what: 'Browser push messages (Web Push, with the VAPID keys) for new notifications.', test: (f, p) => /Push/.test((f.name || '') + p) && (f.type === 'job' || f.type === 'http') },
  { id: 'files', name: 'File storage', what: 'Disk or S3 (Active Storage) where attachments, avatars and exports are kept.', test: (f) => f.type === 'file' },
  { id: 'http', name: 'Other web requests', what: 'HTTP calls to other sites, such as fetching an OAuth client\'s metadata document.', test: (f) => f.type === 'http' },
];
export const RISKY_WORLD = { webhooks: 'Posts to webhooks (can\'t be taken back)', email: 'Sends email', push: 'Sends push notifications' };
export const meta = {
  title: 'Fizzy, by behavior',
  repoUrl: 'https://github.com/basecamp/fizzy',
  audiences: { people: 'People working on cards', owners: 'Account owners and admins', entry: 'Signing up, signing in, joining', schedule: 'On a schedule' },
  who: { http: 'web', scheduled: 'timer' },
  ways: 'routes and timers',
  start: 'CardsController#create',
  pr: 'pr-2246.json',
  // what the map can't see, said on each page whose steps match (regex over step labels)
  blind: [
    { when: 'notify recipients', mark: true, t: 'Who gets notified: the notify job picks its target at runtime, so the map stops at queuing it.' },
    { when: 'Creates Event', t: 'Live updates to open pages (Turbo Stream broadcasts) aren\'t tracked yet.' },
    { when: '^Deletes', t: 'Attached files are purged by Active Storage later; not shown.' },
  ],
};

export const STORES = [
  { id: 'db', name: 'Main database', role: 'SQLite (default) or MySQL', what: 'Every record on the Records tab: accounts, boards, cards, comments, events, notifications. SQLite files under storage/ unless DATABASE_ADAPTER=mysql. Full-text search lives here too, in its own search tables.', models: true, env: /^(DATABASE_ADAPTER|PRIMARY_DATACENTER|MULTI_TENANT)$/ },
  { id: 'queue', name: 'Job queue (Solid Queue)', role: 'Background jobs, in the database', what: 'Jobs wait in their own database tables, not Redis. Notifications, webhooks, mentions, storage totals and the scheduled cleanups all run from here. It can run inside the web server process.', env: /^(SOLID_QUEUE_IN_PUMA|WEB_CONCURRENCY)$/ },
  { id: 'files', name: 'File storage (Active Storage)', role: 'Disk or S3', what: 'Card images, attachments in descriptions and comments, avatars and export zips. Local disk by default; S3 when configured.', world: 'files', env: /^ACTIVE_STORAGE_/ },
  { id: 'cable', name: 'Live updates (Solid Cable)', role: 'Database-backed pub/sub', what: 'Open pages update themselves (Turbo Streams) through a small database that Solid Cable polls every 0.1 s. Not shown as steps on the map: the indexer doesn\'t see Turbo broadcasts yet.' },
  { id: 'cache', name: 'Cache (Solid Cache)', role: 'Database-backed cache', what: 'Rendered fragments and rate-limit counters, kept for up to 60 days in their own database.' },
];

// Claude-written orientation, after reading the README, routes, models and deploy files.
export const OVERVIEW = {
  what: 'Fizzy is 37signals\' kanban tool for issues and ideas. An account has boards; a board has cards that move through columns. New cards land in a "Maybe?" stream to be triaged; cards can be closed as done, or put aside as "Not now", and idle cards are put aside automatically after a while. Every change to a card is recorded as an event, and events drive notifications, the activity feed and webhooks.',
  how: 'One Rails app with server-rendered pages (Hotwire). It needs nothing but its database: SQLite by default, MySQL optional. Jobs, cache and live updates all run on the database too (Solid Queue, Solid Cache, Solid Cable). Ships as a Docker image, deployed with Kamal. A separate saas/ folder adds billing (Stripe) for the hosted version.',
  start: [
    { id: 'Cards::PublishesController#create', why: 'How a card appears: drafted, then published. Shows the event fan-out every card change goes through.' },
    { id: 'Card::Triageable#triage_into', why: 'How a card moves on a board: into a column, back to the stream.' },
    { id: 'Card::Closeable#close', why: 'Done. Small, and the cleanest example of "change + event".' },
    { id: 'Cards::CommentsController#create', why: 'Comments create mentions, notifications and webhooks.' },
    { id: 'Signup#complete', why: 'What a new account starts with (it seeds a board and cards).' },
    { id: 'Account::Incineratable#incinerate', why: 'The most destructive thing it does: a timer deletes a whole account.' },
  ],
};
