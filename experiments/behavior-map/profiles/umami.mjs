// Umami (Next.js + Prisma web analytics): who starts things and where effects leave the app.
export const AUD_ORDER = ['visitors', 'people', 'staff', 'apps'];
export function audience(e) {
  const p = e.text.split(' ')[1] || '';
  if (/^\/(api\/(send|batch|record)|p\/|q\/)/.test(p)) return 'visitors';
  if (/^\/api\/admin\//.test(p)) return 'staff';
  if (/^\/compat\//.test(p)) return 'apps';
  return 'people';
}
export const WORLD = [
  { id: 'clickhouse', name: 'ClickHouse', what: 'The analytics database for large installs. When it is configured, visits and events go here instead of the main database.', test: (f) => f.type === 'service' && /ClickHouse/.test(f.name || '') },
  { id: 'kafka', name: 'Kafka', what: 'A message stream in front of ClickHouse. When it is configured, events are sent here and ClickHouse reads them from it.', test: (f) => f.type === 'service' && /Kafka/.test(f.name || '') },
  { id: 'http', name: 'Other web requests', what: 'HTTP calls to other sites.', test: (f) => f.type === 'http' },
  { id: 'email', name: 'Email', what: 'Messages sent to people\'s inboxes.', test: (f) => f.type === 'mail' },
];
export const RISKY_WORLD = { kafka: 'Sends to Kafka (can\'t be taken back)', clickhouse: 'Writes to ClickHouse' };
export const meta = {
  title: 'Umami, by behavior',
  repoUrl: 'https://github.com/umami-software/umami',
  audiences: { visitors: 'Visitors to a tracked site', people: 'People using the dashboard', staff: 'Admins', apps: 'Old API clients (compat routes)' },
  who: { http: 'web' },
  ways: 'routes',
  start: 'src::app::api::send::route.POST',
};

// Where data is stored. Facts (tables, topics, settings, which happenings write) come from the index and ops.mjs;
// a store's test says which effects land in it.
export const STORES = [
  { id: 'postgres', name: 'PostgreSQL', role: 'Main database', what: 'Accounts, teams, websites, saved reports and settings, always. On installs without ClickHouse it also holds every visit and event.', models: true, env: /^(DATABASE_URL|DATABASE_REPLICA_URL|DIRECT_DATABASE_URL|DATABASE_TYPE|SKIP_DB_.*)$/ },
  { id: 'clickhouse', name: 'ClickHouse', role: 'Analytics database (optional)', what: 'Set CLICKHOUSE_URL and visits, events, replays and heatmaps are written here instead of PostgreSQL; the dashboards then read them from here.', sql: 'db/clickhouse', world: 'clickhouse', env: /^CLICKHOUSE_/ },
  { id: 'kafka', name: 'Kafka', role: 'Event stream (optional)', what: 'With ClickHouse and KAFKA_URL set, events go to Kafka topics first and ClickHouse reads them from there, so bursts of traffic don\'t hit the database directly.', topics: true, world: 'kafka', env: /^KAFKA_/ },
  { id: 'redis', name: 'Redis', role: 'Cache (optional)', what: 'Set REDIS_URL and sign-ins are kept here, and websites, links and pixels are cached so the tracking endpoint doesn\'t look them up in the database on every visit.', fx: 'redis', env: /^REDIS_/ },
  { id: 'geo', name: 'GeoIP file', role: 'Read-only lookup', what: 'A MaxMind GeoLite database file, downloaded at build time, that turns a visitor\'s IP address into country, region and city. Nothing is written to it.', env: /^(GEO|GEOLITE|MAXMIND|BUILD_GEO|SKIP_BUILD_GEO)/ },
];

// Claude-written orientation, after reading the README, routes, schema and deploy files.
export const OVERVIEW = {
  what: 'Umami is self-hosted web analytics, a privacy-friendly alternative to Google Analytics. Site owners paste a small tracking script into their websites; the script reports each page view and event, and people sign in to a dashboard to see visitors, sources, funnels and other reports. It also does tracked short links, tracking pixels, session replay and JavaScript error tracking.',
  how: 'It is one Next.js app: the dashboard, the API and the tracking endpoint run in the same server. PostgreSQL is the only thing it needs. Bigger installs add ClickHouse for the analytics data (optionally fed through Kafka) and Redis as a cache.',
  start: [
    { id: 'src::app::api::send::route.POST', why: 'Why the app exists, and the only write path visitors hit. Every chart is built from what this stores.' },
    { id: 'src::app::api::websites::route.POST', why: 'The setup step: everything recorded hangs off a website.' },
    { id: 'src::app::api::websites::_websiteId_::funnels::route.POST', why: 'How the analysis features (funnels, goals, journeys) are kept: as Report records holding their settings.' },
    { id: 'src::queries::prisma::team.createTeam', why: 'Who owns what: websites, links and boards belong to a person or a team.' },
    { id: 'src::app::api::websites::_websiteId_::shares::route.POST', why: 'The one way stats are seen without signing in.' },
    { id: 'src::queries::prisma::website.deleteWebsite', why: 'The most destructive action: one request deletes 17 kinds of record.' },
  ],
};
