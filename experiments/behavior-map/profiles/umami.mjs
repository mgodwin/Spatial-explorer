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
