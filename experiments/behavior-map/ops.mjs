// How an app runs, read from the repo's files (any language): settings it reads from the environment,
// where data is stored, how it's built and shipped, and what there is to watch it with.
// Usage: node experiments/behavior-map/ops.mjs REPO_ROOT /tmp/ops.json
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const [, , ROOT, OUT = '/tmp/ops.json'] = process.argv;
const files = execFileSync('git', ['-C', ROOT, 'ls-files'], { maxBuffer: 1 << 28 }).toString().split('\n').filter(Boolean);
const read = (f) => { try { return fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { return ''; } };
const has = (f) => files.includes(f);
const SRC = /\.(ts|tsx|js|mjs|cjs|rb|py|go)$/;
const SKIP = /(^|\/)(node_modules|vendor|dist|build|test|tests|spec|__tests__|e2e|fixtures|migrations?)\/|\.(test|spec)\.\w+$/;

// ---- settings read from the environment
const ENV_RE = [/process\.env\.([A-Z][A-Z0-9_]+)/g, /process\.env\[['"]([A-Z][A-Z0-9_]+)['"]\]/g, /ENV(?:\.fetch\(|\[)\s*['"]([A-Z][A-Z0-9_]+)['"]/g,
  /os\.(?:environ(?:\.get\(|\[)|getenv\()\s*['"]([A-Z][A-Z0-9_]+)['"]/g, /os\.(?:Getenv|LookupEnv)\(\s*"([A-Z][A-Z0-9_]+)"/g];
const env = new Map();
for (const f of files) {
  if (!SRC.test(f) || SKIP.test(f)) continue;
  const L = read(f).split('\n');
  L.forEach((ln, i) => { for (const re of ENV_RE) for (const m of ln.matchAll(re)) { if (!env.has(m[1])) env.set(m[1], { name: m[1], n: 0, at: [] }); const e = env.get(m[1]); e.n++; if (e.at.length < 3) e.at.push(`${f}:${i + 1}`); } });
}
// documented settings: compose files, app.json, .env samples
const documented = new Map();
for (const f of files.filter((x) => /(^|\/)(docker-compose[^/]*\.ya?ml|app\.json|\.env[^/]*|env\.sample|[^/]*\.env\.example)$/.test(x))) {
  for (const m of read(f).matchAll(/^\s*-?\s*"?([A-Z][A-Z0-9_]{2,})"?\s*[:=]/gm)) if (!documented.has(m[1])) documented.set(m[1], f);
}
// grouped by the words in the name (APP_SECRET -> secrets), first match wins
const GROUPS = [
  ['storage', 'Where data lives', /^(DATABASE|DB|POSTGRES|PG|MYSQL|REDIS|CLICKHOUSE|KAFKA|MONGO|ELASTIC|ELASTICSEARCH|S3|BUCKET|STORAGE|CACHE|REPLICA|DIRECT)$/],
  ['secrets', 'Secrets and sign-in', /^(SECRET|KEY|TOKEN|PASSWORD|SALT|AUTH|LOGIN|ENCRYPTION|FACTOR|SASL|LICENSE)$/],
  ['monitoring', 'Logs and monitoring', /^(LOG|DEBUG|TELEMETRY|SENTRY|DATADOG|OTEL|METRICS?|TRACE|TRACK|RECORD|ERRORS)$/],
  ['network', 'URLs, proxies and network', /^(URL|HOST|HOSTNAME|PORT|PATH|PROXY|PROXIES|IP|CORS|SSL|HEADER|HEADERS|FRAME|ENDPOINT|DOMAIN|BROKER)$/],
  ['features', 'Features and behavior', /./],
];
const groupOf = (name) => GROUPS.find((g) => name.split('_').some((w) => g[2].test(w)))[0];
const PLATFORM = /^(NODE_ENV|VERCEL|NETLIFY|RAILWAY_ENVIRONMENT|NEXT_PHASE|HOSTNAME|TZ|CI|PLAYWRIGHT_.*|UMAMI_TEST_.*|COMPOSE_PROJECT_NAME|API_COVERAGE|OPENAPI_.*|ENABLE_TEST_CONSOLE)$/;
const settings = [...env.values()].filter((e) => !PLATFORM.test(e.name)).map((e) => ({ ...e, group: groupOf(e.name), documented: documented.get(e.name) || null }))
  .sort((a, b) => !!b.documented - !!a.documented || b.n - a.n);

// ---- how it's built and shipped
const dockerfiles = files.filter((f) => /(^|\/)Dockerfile[^/]*$/.test(f)).map((f) => {
  const t = read(f);
  return { file: f, stages: [...t.matchAll(/^FROM\s+(\S+)(?:\s+AS\s+(\w+))?/gim)].map((m) => ({ from: m[1], as: m[2] || null })),
    expose: [...t.matchAll(/^EXPOSE\s+(.+)$/gim)].map((m) => m[1].trim()), cmd: (/^(?:CMD|ENTRYPOINT)\s+(.+)$/gim.exec(t) || [])[1] || null,
    build: [...t.matchAll(/^RUN\s+(?:pnpm|npm|yarn|bundle|make|go)\s+(?:run\s+)?([\w:.-]+)/gim)].map((m) => m[1]).filter((x) => !/^(install|i|add|-g)$/.test(x)) };
});
// docker compose: services with image, ports, depends_on, healthcheck (indentation-based, enough for compose files)
const compose = files.filter((f) => /(^|\/)(docker-|podman-)?compose[^/]*\.ya?ml$/.test(f)).map((f) => {
  const L = read(f).split('\n'); const svcs = []; let inS = false, cur = null, key = null;
  for (const ln of L) {
    if (/^services:/.test(ln)) { inS = true; continue; }
    if (/^\S/.test(ln)) inS = false;
    if (!inS) continue;
    const s = /^ {2}([\w.-]+):\s*$/.exec(ln); if (s) { cur = { name: s[1], image: null, ports: [], depends: [], health: null }; svcs.push(cur); continue; }
    if (!cur) continue;
    const k = /^ {4}([\w_]+):\s*(.*)$/.exec(ln); if (k) { key = k[1]; if (key === 'image') cur.image = k[2].trim(); if (key === 'build') cur.image ||= '(built here)'; continue; }
    const item = /^ {6}-\s*"?([^"]+)"?\s*$/.exec(ln) || /^ {6}([\w.-]+):/.exec(ln);
    if (item && key === 'ports') cur.ports.push(item[1]);
    if (item && key === 'depends_on') cur.depends.push(item[1]);
    const ht = /^ {6}test:\s*(.+)$/.exec(ln); if (ht && key === 'healthcheck') cur.health = ht[1].replace(/[[\]"]/g, '').replace(/^CMD(-SHELL)?,\s*/, '');
  }
  return { file: f, services: svcs };
});
const workflows = files.filter((f) => /^\.github\/workflows\/.+\.ya?ml$/.test(f)).map((f) => {
  const t = read(f);
  const on = /^on:\s*(.+)$/m.exec(t)?.[1]?.trim() || (/^on:\s*\n((?:\s+.+\n)+)/m.exec(t)?.[1] || '');
  const triggers = typeof on === 'string' && on.includes('\n') ? [...on.matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]) : on.replace(/[[\]]/g, '').split(',').map((x) => x.trim()).filter(Boolean);
  for (let i = 0; i < triggers.length; i++) triggers[i] = triggers[i].replace(/:$/, '');
  const tags = [...t.matchAll(/^\s+tags:\s*\n\s+-\s*"?([^"\n]+)"?/gm)].map((m) => m[1]);
  const branches = [...t.matchAll(/^\s+branches:\s*\n((?:\s+-\s*.+\n)+)/gm)].flatMap((m) => [...m[1].matchAll(/-\s*"?([^"\n]+)"?/g)].map((x) => x[1].trim()));
  return { file: f, name: /^name:\s*(.+)$/m.exec(t)?.[1]?.trim() || path.basename(f), triggers, tags, branches,
    runs: [...t.matchAll(/^\s+-?\s*run:\s*(.+)$/gm)].map((m) => m[1].trim()).filter((x) => x !== '|').slice(0, 12),
    pushesImage: /docker\/build-push-action|docker-build-push|docker push/.test(t), images: [...new Set([...t.matchAll(/(?:image|images):\s*([\w./-]+)/g)].map((m) => m[1]))],
    platforms: /platforms:\s*(.+)/.exec(t)?.[1]?.trim() || null };
});
const PLATFORMS = [['vercel.json', 'Vercel'], ['netlify.toml', 'Netlify'], ['app.json', 'Heroku (app.json)'], ['fly.toml', 'Fly.io'], ['render.yaml', 'Render'], ['Procfile', 'Procfile (Heroku-style)'], ['railway.json', 'Railway'], ['config/deploy.yml', 'Kamal'], ['kamal/deploy.yml', 'Kamal']];
const platforms = PLATFORMS.filter(([f]) => has(f)).map(([file, name]) => ({ file, name }));
for (const f of files.filter((x) => /\.service$/.test(x))) platforms.push({ file: f, name: 'systemd service' });
const pkg = has('package.json') ? JSON.parse(read('package.json')) : null;
const scripts = pkg?.scripts || {};
const steps = (s) => (scripts[s] || '').replace(/^npm-run-all\s+/, '').split(/\s+/).filter((x) => scripts[x]);

// ---- monitoring: health routes, log namespaces, monitoring libraries
const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
const MON_LIBS = [[/^@sentry\//, 'Sentry'], [/^(dd-trace|datadog)/, 'Datadog'], [/^newrelic$/, 'New Relic'], [/^@opentelemetry\//, 'OpenTelemetry'], [/^prom-client$/, 'Prometheus metrics'],
  [/^(pino|winston|bunyan)$/, 'Structured logging'], [/^debug$/, 'debug (DEBUG=namespace logging)'], [/^@vercel\/(analytics|speed-insights)$/, 'Vercel analytics']];
const monLibs = [...new Set(Object.keys(deps).flatMap((d) => MON_LIBS.filter(([re]) => re.test(d)).map(([, n]) => n)))];
const health = files.filter((f) => /(^|\/)(health|healthz|heartbeat|ping|readyz?|livez?)(\/route\.\w+|\.\w+$)/.test(f) && !SKIP.test(f));
const logNames = new Set();
for (const f of files) if (SRC.test(f) && !SKIP.test(f)) for (const m of read(f).matchAll(/\bdebug\(\s*['"]([\w:-]+)['"]\s*\)/g)) logNames.add(m[1]);

// ---- stores declared outside code: Prisma datasource, SQL schema files, message topics
const stores = [];
for (const f of files.filter((x) => /schema\.prisma$/.test(x))) { const p = /datasource\s+\w+\s*\{[^}]*provider\s*=\s*"(\w+)"/.exec(read(f))?.[1]; if (p) stores.push({ kind: 'prisma', provider: p, file: f }); }
for (const f of files.filter((x) => /(^|\/)(schema|structure)\.sql$/.test(x) && !/prisma\/migrations/.test(x))) {
  const tables = [...read(f).matchAll(/CREATE\s+(?:TABLE|MATERIALIZED VIEW)\s+(?:IF NOT EXISTS\s+)?([\w.]+)/gi)].map((m) => m[1].split('.').pop());
  if (tables.length) stores.push({ kind: 'sql', file: f, dir: path.dirname(f), tables: [...new Set(tables)] });
}
const topics = new Map();
for (const f of files) {
  if (!SRC.test(f) || SKIP.test(f)) continue;
  const t = read(f); if (!/kafka/i.test(t)) continue;
  t.split('\n').forEach((ln, i) => { const m = /\b(?:sendMessage|produce|publish)\(\s*['"]([\w.-]+)['"]/.exec(ln); if (m && !topics.has(m[1])) topics.set(m[1], `${f}:${i + 1}`); });
}
const readme = read(files.find((f) => /^readme\.md$/i.test(f)) || '');
fs.writeFileSync(OUT, JSON.stringify({
  groups: GROUPS.map(([id, name]) => ({ id, name })), settings, dockerfiles, compose, workflows, platforms, build: { build: steps('build'), docker: steps('build:docker'), start: scripts['start:docker'] || scripts.start || null },
  monitoring: { libs: monLibs, health, logNames: [...logNames].sort() }, stores, topics: [...topics].map(([name, at]) => ({ name, at })),
  readmeIntro: readme.split('\n').filter((l) => l.trim() && !/^(#|!|\[|<|>)/.test(l.trim())).slice(0, 3).join(' ').slice(0, 400),
}, null, 1));
console.log(`settings ${settings.length}, dockerfiles ${dockerfiles.length}, compose ${compose.length}, workflows ${workflows.length}, platforms ${platforms.length}, stores ${stores.length}, topics ${topics.size}`);
