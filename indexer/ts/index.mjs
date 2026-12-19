#!/usr/bin/env node
// Spatial Software Explorer — TypeScript / JavaScript indexer.
//
// Compiles TS/JS (TypeScript compiler API: real parser + type checker) into the
// same language-independent behavioral IR as indexer/index.rb:
//   INPUT TRANSFORM DECIDE CALL READ WRITE EMIT SPAWN RETURN THROW REGION
// Call targets come from the type checker (resolved signatures across files,
// path aliases from tsconfig), so `this.x()`, imported helpers, and calls on
// typed receivers resolve exactly; third-party packages need not be installed.
// Dialects: Sequelize / sequelize-typescript (models, decorators, hooks,
// associations, transactions), Prisma (client.model.op), Koa/Express routers,
// queue tasks (.schedule / queue.add), fetch/axios/AWS/Redis/SMTP externals.
//
// Usage: node indexer/ts/index.mjs REPO_ROOT [REV] > index.json
// Ids follow the Ruby IR: entity = path::Class (module path with '::'),
// method = Owner#name (instance) / Owner.name (static, module function).
import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const IR_VERSION = 3;
const t0 = Date.now();
const [ROOT_ARG = '.', REV] = process.argv.slice(2);
const ROOT = path.resolve(ROOT_ARG);
const sha1 = (s) => crypto.createHash('sha1').update(s).digest('hex');

// ---------------------------------------------------------------- finalize entities
const symOf = (n) => { let s = n && checker.getSymbolAtLocation(n); if (s && s.flags & ts.SymbolFlags.Alias) { try { s = checker.getAliasedSymbol(s); } catch { /* unresolved */ } } return s; };
const entityOfSymbol = (s) => { for (const d of s?.declarations || []) { if (classId.has(d)) return classId.get(d); } return null; };
const entityOfExpr = (n) => entityOfSymbol(symOf(n));

// ---------------------------------------------------------------- source access
function listFiles() {
  try {
    const out = REV ? execFileSync('git', ['-C', ROOT, 'ls-tree', '-r', '--name-only', REV], { maxBuffer: 1 << 28 })
      : execFileSync('git', ['-C', ROOT, 'ls-files', '--cached', '--others', '--exclude-standard'], { maxBuffer: 1 << 28 });
    return out.toString().split('\n').filter(Boolean);
  } catch { return []; }
}
function readAll(paths) {
  const res = new Map();
  if (!REV) { for (const p of paths) { try { res.set(p, fs.readFileSync(path.join(ROOT, p), 'utf8')); } catch { /* gone */ } } return res; }
  const buf = execFileSync('git', ['-C', ROOT, 'cat-file', '--batch'], { input: paths.map((p) => `${REV}:${p}\n`).join(''), maxBuffer: 1 << 30 });
  let i = 0;
  for (const p of paths) {
    const nl = buf.indexOf(10, i);
    const header = buf.subarray(i, nl).toString();
    i = nl + 1;
    if (header.endsWith('missing')) continue;
    const size = +header.split(' ')[2];
    res.set(p, buf.subarray(i, i + size).toString('utf8'));
    i += size + 1;
  }
  return res;
}

const SKIP = /(^|\/)(node_modules|dist|build|out|coverage|vendor|__mocks__|__tests__|test|tests|e2e|fixtures|migrations|\.next|public|static)\//;
const IS_TEST = /\.(test|spec|stories)\.[cm]?[jt]sx?$|\.d\.ts$/;
const all = listFiles();
const dirs = (process.env.SPATIAL_TS_DIRS || '').split(',').filter(Boolean);
const srcFiles = all.filter((p) => /\.(ts|tsx|mts|cts|js|jsx|mjs)$/.test(p) && !SKIP.test(p) && !IS_TEST.test(p) && !/\.config\.[cm]?[jt]s$/.test(p) &&
  (!dirs.length || dirs.some((d) => p.startsWith(d))));
const tests = all.filter((p) => IS_TEST.test(p) && !p.endsWith('.d.ts'));
const hasTs = srcFiles.some((p) => /\.tsx?$/.test(p));
const files = hasTs ? srcFiles.filter((p) => /\.(ts|tsx|mts|cts)$/.test(p)) : srcFiles;
const texts = readAll(files);

// ---------------------------------------------------------------- program
function compilerOptions() {
  const base = { allowJs: !hasTs, noEmit: true, skipLibCheck: true, noResolve: false, types: [], experimentalDecorators: true,
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve };
  const cfgPath = path.join(ROOT, 'tsconfig.json');
  if (!fs.existsSync(cfgPath)) return base;
  const cfg = ts.readConfigFile(cfgPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(cfg.config || {}, ts.sys, ROOT);
  const o = parsed.options;
  return { ...base, baseUrl: o.baseUrl || ROOT, paths: o.paths, pathsBasePath: ROOT, experimentalDecorators: true, jsx: o.jsx || base.jsx };
}
const abs = (p) => path.join(ROOT, p);
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
const options = compilerOptions();
const host = ts.createCompilerHost(options, true);
const origRead = host.readFile.bind(host), origExists = host.fileExists.bind(host);
host.readFile = (f) => { const r = rel(f); return texts.has(r) ? texts.get(r) : (REV && !f.includes('node_modules') ? undefined : origRead(f)); };
host.fileExists = (f) => { const r = rel(f); return texts.has(r) || (!REV && origExists(f)); };
host.getSourceFile = ((orig) => (f, lang, onErr) => {
  const r = rel(f);
  if (texts.has(r)) return ts.createSourceFile(f, texts.get(r), lang, true);
  if (f.includes('node_modules') && !/typescript\/lib\/lib\./.test(f)) return undefined; // packages stay opaque: fast + REV-safe
  return orig(f, lang, onErr);
})(host.getSourceFile.bind(host));
const program = ts.createProgram({ rootNames: files.map(abs), options: { ...options, noLib: false }, host });
const checker = program.getTypeChecker();

// ---------------------------------------------------------------- tables
const SEQ_INSTANCE = {
  save: ['validation', 'save'], update: ['validation', 'save', 'update'], destroy: ['destroy'], restore: ['save'],
  increment: [], decrement: [], set: null, changed: null, reload: null,
};
const SEQ_STATIC_WRITE = { create: ['validation', 'save', 'create'], bulkCreate: [], findOrCreate: ['validation', 'save', 'create'], upsert: [],
  update: [], destroy: [], truncate: [], increment: [], decrement: [], restore: [], findCreateFind: ['save', 'create'] };
const SEQ_STATIC_READ = new Set('findOne findAll findByPk findAndCountAll count max min sum aggregate findAllInBatches scope unscoped findOrBuild'.split(' '));
const PRISMA_WRITE = new Set('create createMany update updateMany upsert delete deleteMany'.split(' '));
const PRISMA_READ = new Set('findUnique findUniqueOrThrow findFirst findFirstOrThrow findMany count aggregate groupBy'.split(' '));
const HOOKS = { BeforeValidate: 'before_validation', AfterValidate: 'after_validation', BeforeCreate: 'before_create', AfterCreate: 'after_create',
  BeforeUpdate: 'before_update', AfterUpdate: 'after_update', BeforeSave: 'before_save', AfterSave: 'after_save', BeforeDestroy: 'before_destroy',
  AfterDestroy: 'after_destroy', BeforeUpsert: 'before_save', AfterUpsert: 'after_save', BeforeRestore: 'before_save', AfterRestore: 'after_save',
  BeforeInit: null, AfterFind: 'after_find', BeforeFind: null, BeforeBulkCreate: 'before_create', AfterBulkCreate: 'after_create',
  BeforeBulkUpdate: 'before_update', AfterBulkUpdate: 'after_update', BeforeBulkDestroy: 'before_destroy', AfterBulkDestroy: 'after_destroy',
  BeforeCreateMany: null };
const ASSOC = { BelongsTo: 'belongs_to', HasMany: 'has_many', HasOne: 'has_one', BelongsToMany: 'has_and_belongs_to_many' };
const EXTERNAL_PKGS = [[/^(axios|node-fetch|got|undici|superagent|ky|request)$/, 'HTTP'], [/^@aws-sdk|^aws-sdk/, 'AWS'], [/^(ioredis|redis)$/, 'Redis'],
  [/^nodemailer/, 'SMTP'], [/^stripe$/, 'Stripe'], [/^@slack\//, 'Slack'], [/^(openai|@anthropic-ai)/, 'LLM'], [/^(pg|mysql2?|sqlite3|better-sqlite3)$/, 'Database'],
  [/^(child_process|node:child_process)$/, 'Process'], [/^(net|node:net|dgram|tls|http|https|node:http|node:https)$/, 'Network'], [/^(fs|node:fs|fs-extra|fs\/promises|node:fs\/promises)$/, 'Filesystem'],
  [/^@octokit/, 'GitHub'], [/^kafkajs$/, 'Kafka'], [/^@clickhouse\//, 'ClickHouse'], [/^(@sendgrid|resend|postmark)/, 'Email API'], [/^(googleapis|@google-cloud)/, 'Google'], [/^(bull|bullmq)$/, 'Queue'], [/^(socket\.io|ws)$/, 'WebSocket']];
const BENIGN_PKGS = /^(lodash|lodash\/.*|date-fns.*|dayjs|moment|zod|yup|joi|invariant|tiny-invariant|uuid|crypto|node:crypto|path|node:path|url|node:url|util|node:util|class-validator|validator|chalk|debug|ms|slugify|escape-string-regexp|fractional-index|semver|qs|querystring|he|mime-types|i18next|react|react-dom|styled-components|mobx|mobx-react|@shared\/.*)$/;
const BENIGN_METHODS = new Set(('push pop shift unshift slice splice concat join split map filter reduce find findIndex some every includes indexOf forEach sort reverse keys values entries ' +
  'trim toLowerCase toUpperCase startsWith endsWith replace replaceAll match test exec toString toISOString getTime valueOf padStart padEnd substring substr charAt at flat flatMap fill ' +
  'has get set add delete clear then catch finally bind call apply toFixed toJSON stringify parse assign freeze from isArray isInteger floor ceil round max min abs random now log debug info warn error trace')
  .split(' '));
const LOOP_METHODS = new Set('map forEach filter flatMap reduce some every find findIndex sort'.split(' '));

// ---------------------------------------------------------------- index structures
const entities = new Map(), methods = new Map(), tables = {}, filesOut = {};
const declId = new Map(); // function-like declaration node -> method id
const classId = new Map(); // class declaration node -> entity id
const byName = new Map();
const pendingRoutes = [];
const overloads = [];

const loc = (n, sf = n.getSourceFile()) => {
  const s = sf.getLineAndCharacterOfPosition(n.getStart(sf)), e = sf.getLineAndCharacterOfPosition(n.getEnd());
  return [s.line + 1, s.character + 1, e.line + 1, e.character + 1];
};
const text = (n, max = 120) => { if (!n) return ''; let s = n.getText().replace(/\s+/g, ' '); return s.length > max ? s.slice(0, max - 1) + '…' : s; };
const modId = (p) => p.replace(/\.(d\.)?[cm]?[jt]sx?$/, '').replace(/\/index$/, '').replace(/[.#@[\]()]/g, '_').split('/').join('::');

function addEntity(id, kind, file, node, superclass = null) {
  let e = entities.get(id);
  if (!e) {
    e = { id, name: id.split('::').pop(), kind, files: [], locs: [], superclass, includes: [], members: [],
      rails: { associations: [], callbacks: [], validations: [], scopes: [] }, consts: [], lang: 'typescript' };
    entities.set(id, e);
    if (!byName.has(e.name)) byName.set(e.name, []);
    byName.get(e.name).push(id);
  }
  if (!e.files.includes(file)) e.files.push(file);
  e.locs.push(node ? [file, loc(node)[0], loc(node)[2]] : [file, 1, 1]);
  return e;
}
function addMethod(node, owner, name, singleton, file, extra = {}) {
  const id = `${owner}${singleton ? '.' : '#'}${name}`;
  if (methods.has(id)) return null;
  const params = [];
  for (const p of node.parameters || []) {
    const nm = ts.isIdentifier(p.name) ? p.name.text : '(destructure)';
    params.push({ name: nm, kind: p.dotDotDotToken ? 'rest' : p.questionToken || p.initializer ? 'opt' : 'req', _node: p });
  }
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) || [] : [];
  const priv = mods.some((m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword) || /^#|^_/.test(name);
  const m = { id, owner, name, singleton, visibility: priv ? 'private' : 'public', file, loc: loc(node), params, ops: [], returns: { fields: [], kinds: [] },
    field_uses: [], sig: null, lines: loc(node)[2] - loc(node)[0] + 1, async: !!mods.some((x) => x.kind === ts.SyntaxKind.AsyncKeyword), ...extra, _node: node };
  methods.set(id, m);
  declId.set(node, id);
  const e = entities.get(owner);
  if (!e.members.includes(id)) e.members.push(id);
  return m;
}
const decoName = (d) => { const x = d.expression; const c = ts.isCallExpression(x) ? x.expression : x; return ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : ''; };
const decorators = (n) => (ts.canHaveDecorators(n) ? ts.getDecorators(n) || [] : []);
const isFn = (n) => n && (ts.isArrowFunction(n) || ts.isFunctionExpression(n));

// ---------------------------------------------------------------- Prisma schema models
// model Website { id String @id ... user User? @relation(fields: [userId]) ... @@map("website") }
// Each model becomes a model entity; prisma.client.website.create(...) then writes it.
const prismaModels = new Map(); // client accessor (website) -> entity id
for (const [file, src] of readAll(all.filter((p) => /(^|\/)schema\.prisma$/.test(p) && !SKIP.test(p)))) {
  const L = src.split('\n');
  const names = new Set([...src.matchAll(/^model\s+(\w+)\s*\{/gm)].map((x) => x[1]));
  let cur = null;
  L.forEach((ln, i) => {
    const h = /^model\s+(\w+)\s*\{/.exec(ln);
    if (h) {
      cur = { id: h[1], name: h[1], kind: 'model', files: [file], locs: [[file, i + 1, i + 1]], superclass: null, includes: [], members: [],
        rails: { associations: [], callbacks: [], validations: [], scopes: [] }, consts: [], lang: 'typescript', ar: true, _cols: [] };
      return;
    }
    if (!cur) return;
    if (/^\}/.test(ln)) { cur.locs[0][2] = i + 1; cur.table = cur.sqlTable || cur.name; delete cur.sqlTable; tables[cur.table] = cur._cols; delete cur._cols; entities.set(cur.id, cur); byName.set(cur.name, [cur.id]); prismaModels.set(cur.name.charAt(0).toLowerCase() + cur.name.slice(1), cur.id); cur = null; return; }
    const mp = /@@map\("([^"]+)"\)/.exec(ln); if (mp) { cur.sqlTable = mp[1]; return; }
    const f = /^\s+(\w+)\s+(\w+)(\[\])?(\?)?/.exec(ln); if (!f) return;
    const [, fname, type, many] = f;
    if (names.has(type)) {
      const fk = /fields:\s*\[(\w+)/.exec(ln)?.[1] || null;
      const del = /onDelete:\s*(\w+)/.exec(ln)?.[1] || null;
      cur.rails.associations.push({ kind: many ? 'has_many' : fk ? 'belongs_to' : 'has_one', name: fname, class_name: type, foreign_key: fk, line: i + 1, file, through: null, dependent: del === 'Cascade' ? 'delete_all' : null, polymorphic: false });
    } else cur._cols.push(fname);
  });
}

// Next.js App Router: src/app/api/websites/[websiteId]/route.ts exporting POST -> "POST /api/websites/:websiteId"
function nextRoute(file, name, st) {
  if (!/^(GET|POST|PUT|PATCH|DELETE)$/.test(name)) return null;
  if (!(ts.getModifiers(st) || []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return null;
  const m = /(?:^|\/)app\/(.*?)\/?route\.[cm]?[jt]sx?$/.exec(file);
  if (!m) return null;
  const p = m[1].split('/').filter((x) => x && !/^\(.*\)$/.test(x) && !x.startsWith('@'))
    .map((x) => x.replace(/^\[\[?\.\.\.(\w+)\]\]?$/, '*$1').replace(/^\[(\w+)\]$/, ':$1')).join('/');
  return { kind: 'http', text: `${name} /${p}` };
}

// ---------------------------------------------------------------- pass 1: skeleton
for (const file of files) {
  const sf = program.getSourceFile(abs(file));
  if (!sf) continue;
  const src = texts.get(file);
  filesOut[file] = { lines: src.split('\n').length, digest: sha1(src).slice(0, 12) };
  const fileMod = modId(file);
  let mid = null; // module entity, created when the file has module-level functions
  const modOwner = () => {
    if (mid) return mid;
    mid = entities.has(fileMod) ? `${fileMod}::module` : fileMod;
    addEntity(mid, 'module', file, null);
    return mid;
  };
  const visitClass = (c, nameHint) => {
    const cname = c.name ? c.name.text : nameHint || 'default';
    // server/models/Document.ts + class Document -> server::models::Document
    const id = fileMod.split('::').pop() === cname ? fileMod : `${fileMod}::${cname}`;
    const eid = entities.has(id) ? `${fileMod}::${cname}` : id;
    const ext = (c.heritageClauses || []).find((h) => h.token === ts.SyntaxKind.ExtendsKeyword);
    const impl = (c.heritageClauses || []).find((h) => h.token === ts.SyntaxKind.ImplementsKeyword);
    const e = addEntity(eid, 'class', file, c, ext ? text(ext.types[0].expression, 80) : null);
    e.includes = impl ? impl.types.map((t) => text(t.expression, 60)) : [];
    e._node = c;
    e._decos = decorators(c).map(decoName);
    classId.set(c, eid);
    const tableDeco = decorators(c).find((d) => ['Table', 'Entity'].includes(decoName(d)));
    if (tableDeco && ts.isCallExpression(tableDeco.expression)) {
      const a = tableDeco.expression.arguments[0];
      if (a && ts.isObjectLiteralExpression(a)) for (const p of a.properties) if (ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer) && ['tableName', 'name'].includes(p.name.getText())) e._table = p.initializer.text;
      if (a && ts.isStringLiteral(a)) e._table = a.text;
    }
    e._fields = [];
    for (const m of c.members) {
      const nm = m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name) || ts.isPrivateIdentifier(m.name)) ? m.name.text : m.name ? m.name.getText() : null;
      const isStatic = (ts.getModifiers(m) || []).some((x) => x.kind === ts.SyntaxKind.StaticKeyword);
      const ds = decorators(m).map((d) => [decoName(d), d]);
      if (ts.isSetAccessor(m) && m.body && nm) { addMethod(m, eid, `${nm}=`, isStatic, file, { property: true }); continue; }
      if ((ts.isMethodDeclaration(m) || ts.isGetAccessor(m)) && m.body && nm) {
        const meth = addMethod(m, eid, nm, isStatic, file, ts.isGetAccessor(m) ? { property: true } : {});
        for (const [dn] of ds) if (HOOKS[dn] && meth) e.rails.callbacks.push({ event: HOOKS[dn], method: nm, target: meth.id, line: loc(m)[0], file, on: null, if: null, unless: null });
      } else if (ts.isConstructorDeclaration(m) && m.body) {
        addMethod(m, eid, 'constructor', false, file);
      } else if (ts.isPropertyDeclaration(m) && nm) {
        if (isFn(m.initializer)) addMethod(m.initializer, eid, nm, isStatic, file);
        for (const [dn, d] of ds) {
          if (['Column', 'PrimaryKey', 'ForeignKey', 'CreatedAt', 'UpdatedAt', 'DeletedAt', 'PrimaryGeneratedColumn', 'CreateDateColumn', 'UpdateDateColumn', 'ManyToOne', 'JoinColumn'].includes(dn)) e._fields.push({ name: nm, kind: 'column', line: loc(m)[0] });
          if (ASSOC[dn] || ['ManyToOne', 'OneToMany', 'OneToOne', 'ManyToMany'].includes(dn)) {
            const args = ts.isCallExpression(d.expression) ? d.expression.arguments : [];
            const tgt = args[0] && isFn(args[0]) ? text(args[0].body, 60) : args[0] ? text(args[0], 60) : null;
            const fk = args[1] && ts.isStringLiteral(args[1]) ? args[1].text : null;
            const kind = ASSOC[dn] || { ManyToOne: 'belongs_to', OneToMany: 'has_many', OneToOne: 'has_one', ManyToMany: 'has_and_belongs_to_many' }[dn];
            e._fields.push({ name: nm, kind: 'assoc', assoc: kind, target: tgt, fk, line: loc(m)[0], node: args[0] && isFn(args[0]) ? args[0].body : args[0] });
          }
        }
        if (nm === 'applicableEvents' && m.initializer && ts.isArrayLiteralExpression(m.initializer)) e._events = m.initializer.elements.filter(ts.isStringLiteral).map((x) => x.text);
      }
    }
    // overload signatures resolve to the implementation
    for (const m of c.members) {
      if ((ts.isMethodDeclaration(m) || ts.isConstructorDeclaration(m)) && !m.body) {
        const nm = ts.isConstructorDeclaration(m) ? 'constructor' : m.name?.getText();
        const isStatic = (ts.getModifiers(m) || []).some((x) => x.kind === ts.SyntaxKind.StaticKeyword);
        const id = `${eid}${isStatic ? '.' : '#'}${nm}`;
        if (methods.has(id)) declId.set(m, id);
      }
    }
    return e;
  };
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && !st.body && st.name) {
      const impl = sf.statements.find((x) => ts.isFunctionDeclaration(x) && x.body && x.name?.text === st.name.text);
      if (impl) overloads.push([st, impl]);
    }
    if (ts.isFunctionDeclaration(st) && st.body) {
      const nm = st.name ? st.name.text : 'default';
      const nx = nextRoute(file, nm, st);
      addMethod(st, modOwner(), nm, true, file, nx ? { route: nx, visibility: 'public' } : {});
    } else if (ts.isClassDeclaration(st)) {
      visitClass(st, path.basename(file).replace(/\..*$/, ''));
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && isFn(d.initializer)) { const nx = nextRoute(file, d.name.text, st); addMethod(d.initializer, modOwner(), d.name.text, true, file, nx ? { route: nx, visibility: 'public' } : {}); }
        else if (ts.isIdentifier(d.name) && d.initializer && ts.isClassExpression(d.initializer)) visitClass(d.initializer, d.name.text);
      }
    } else if (ts.isExportAssignment(st) && isFn(st.expression)) {
      addMethod(st.expression, modOwner(), 'default', true, file);
    }
  }
  // route registrations: router.post("documents.list", mw..., async (ctx) => {...}); app.get('/x', handler)
  const visit = (n) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(get|post|put|patch|delete|del|all|use)$/.test(n.expression.name.text) &&
        n.arguments.length >= 2 && ts.isStringLiteralLike(n.arguments[0]) && /router|app|server|api|route/i.test(text(n.expression.expression, 40))) {
      const verb = n.expression.name.text.replace('del', 'delete').toUpperCase();
      const route = n.arguments[0].text;
      const h = n.arguments[n.arguments.length - 1];
      pendingRoutes.push({ file, mid: modOwner(), verb, route, h, call: n });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
for (const r of pendingRoutes) {
  const route = { kind: 'http', text: `${r.verb === 'USE' ? '' : r.verb + ' '}${r.route.startsWith('/') ? '' : '/'}${r.route}` };
  if (isFn(r.h)) {
    const m = addMethod(r.h, r.mid, `${r.verb.toLowerCase()} ${r.route}`.replace(/[#.]/g, '_'), true, r.file, { route, visibility: 'public' });
    if (m) m.middleware = r.call.arguments.slice(1, -1).map((a) => text(a, 60));
  } else {
    r.lateRoute = route;
  }
}

for (const [sig, impl] of overloads) if (declId.has(impl)) declId.set(sig, declId.get(impl));

// ---------------------------------------------------------------- React front ends
// A browser app's ways in are the things a person does on a screen, not routes on a server:
//   - JSX event props (onClick, onChange, onSubmit, onDrop, and component callbacks like onAddCard) become entry
//     points of kind 'ui', named from what the element shows ("Click "Delete" in CardActionsMenu");
//   - useEffect callbacks become 'ui' entry points too (the component appears or its inputs change);
//   - functions handed to listener registrations (wsClient.addOnChange(fn, 'block'), addEventListener('keydown', fn))
//     become entry points of kind 'event';
//   - <Route path=...> elements become screens, and the JSX render tree says which screens show each component.
// Client state: Redux Toolkit createSlice() is a store entity (lane model, table "store.<name>") whose actions write it;
// createAsyncThunk payload functions are methods, and the slices that handle thunk.fulfilled are written when it finishes.
// Inner functions of components and hooks (const onSave = useCallback(() => ...)) become methods, so a handler that
// calls them resolves.
const UI = { screens: [] };
const sliceAction = new Map(); // declaration node of an action creator -> { slice, reducer }
const thunkDecl = new Map(); // VariableDeclaration of a createAsyncThunk -> method id
const handledBy = new Map(); // declaration node (action creator or thunk) -> [{ slice, phase }]
const calleeName = (c) => (ts.isIdentifier(c) ? c.text : ts.isPropertyAccessExpression(c) ? c.name.text : null);
const declOf = (n) => { const s = symOf(n); return s?.valueDeclaration || s?.declarations?.[0] || null; };
const hasJsx = (n) => { let f = false; const v = (x) => { if (f) return; if (ts.isJsxElement(x) || ts.isJsxSelfClosingElement(x) || ts.isJsxFragment(x)) f = true; else ts.forEachChild(x, v); }; v(n); return f; };
const moduleOwner = (file) => {
  const fm = modId(file);
  for (const id of [fm, `${fm}::module`]) if (entities.get(id)?.kind === 'module') return id;
  const id = entities.has(fm) ? `${fm}::module` : fm;
  addEntity(id, 'module', file, null);
  return id;
};
const strOf = (n) => {
  if (!n) return null;
  if (ts.isStringLiteralLike(n)) return n.text.trim() || null;
  let found = null;
  const v = (x) => {
    if (found) return;
    if ((ts.isPropertyAssignment(x) || ts.isJsxAttribute(x)) && /^(defaultMessage|text)$/.test(x.name.getText()) && x.initializer && ts.isStringLiteralLike(x.initializer)) { found = x.initializer.text; return; }
    if (ts.isJsxText(x) && x.text.trim()) { found = x.text.trim().replace(/\s+/g, ' '); return; }
    ts.forEachChild(x, v);
  };
  if (ts.isJsxExpression(n) && n.expression && ts.isStringLiteralLike(n.expression)) return n.expression.text;
  v(n);
  return found;
};
const tagText = (el) => (ts.isJsxElement(el) ? el.openingElement.tagName : el.tagName).getText();
function jsxLabel(open) {
  const attrs = open.attributes.properties.filter(ts.isJsxAttribute);
  for (const k of ['name', 'title', 'aria-label', 'text', 'label', 'placeholder', 'tooltip', 'buttonText', 'confirmButtonText', 'heading']) {
    const a = attrs.find((p) => p.name.getText() === k);
    const s = a && strOf(a.initializer);
    if (s && s.length < 60) return s;
  }
  if (ts.isJsxElement(open.parent)) { const s = strOf(open.parent); if (s && s.length < 60) return s; }
  const ic = attrs.find((p) => /icon/i.test(p.name.getText()));
  if (ic) { let t = null; const v = (x) => { if (t) return; if (ts.isJsxSelfClosingElement(x) || ts.isJsxOpeningElement(x)) t = x.tagName.getText(); else ts.forEachChild(x, v); }; v(ic); if (t) return `${t.replace(/Icon$/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()} icon`; }
  const id = attrs.find((p) => /^(id|className)$/.test(p.name.getText()));
  const s = id && strOf(id.initializer);
  return s && s.length < 40 ? s : null;
}
const EVENT_VERB = { onClick: 'Click', onMouseDown: 'Press', onChange: 'Change', onSubmit: 'Submit', onDrop: 'Drop on', onBlur: 'Leave', onFocus: 'Focus', onKeyDown: 'Press a key in', onKeyUp: 'Press a key in', onKeyPress: 'Press a key in', onPaste: 'Paste into', onDoubleClick: 'Double-click', onDragStart: 'Drag', onDragEnd: 'Drag', onSelect: 'Select' };
const words = (s) => s.replace(/([a-z\d])([A-Z])/g, '$1 $2').toLowerCase();
function uiText(attr, open, comp) {
  const ev = attr.name.getText();
  const verb = EVENT_VERB[ev] || words(ev.replace(/^on/, '')).replace(/^./, (c) => c.toUpperCase());
  const label = jsxLabel(open);
  const tag = open.tagName.getText();
  const what = label ? `"${label}"` : /^[a-z]/.test(tag) ? tag : tag.split('.').pop();
  return `${verb} ${what} in ${comp}`;
}
// <X/> -> the component's method id (function, const arrow, memo/connect wrapper, class render)
function componentOf(tagName, depth = 0) {
  if (depth > 4) return null;
  const d = declOf(tagName);
  if (!d) return null;
  if (declId.has(d)) return declId.get(d);
  if (ts.isClassDeclaration(d) && classId.has(d)) return methods.has(`${classId.get(d)}#render`) ? `${classId.get(d)}#render` : null;
  if (ts.isVariableDeclaration(d) && d.initializer) {
    let x = d.initializer;
    while (x && ts.isCallExpression(x)) { const a = x.arguments.find((y) => ts.isIdentifier(y) || isFn(y) || ts.isCallExpression(y)); if (!a) { x = ts.isCallExpression(x.expression) ? x.expression : null; continue; } x = a; }
    if (x && isFn(x) && declId.has(x)) return declId.get(x);
    if (x && ts.isIdentifier(x)) return componentOf(x, depth + 1);
  }
  if (ts.isExportAssignment(d)) { const x = d.expression; if (ts.isIdentifier(x)) return componentOf(x, depth + 1); if (ts.isCallExpression(x)) { const a = x.arguments.find(ts.isIdentifier); if (a) return componentOf(a, depth + 1); } }
  return null;
}
const pendingRefs = []; // { node (handler expression), route, ui }
// callback props: <Kanban addCard={addCard}/> binds Kanban's Props.addCard to that function, so props.addCard() inside Kanban resolves
const propBind = new Map(); // PropertySignature -> Set of method ids
const propAlias = new Map(); // PropertySignature -> Set of PropertySignature (onClick={props.onClick} pass-through)
const pendingProps = [];
const rendersOf = new Map(); // component method id -> Set of tag name nodes
for (const file of files) {
  const sf = program.getSourceFile(abs(file));
  if (!sf) continue;
  // the nearest enclosing method and the top-level component it belongs to
  const visit = (n, enc, comp) => {
    if (declId.has(n) && n !== enc?.node) {
      const id = declId.get(n);
      const m = methods.get(id);
      enc = { node: n, id, m };
      if (!comp || !methods.get(comp)) comp = entities.get(m.owner)?.kind === 'class' && methods.has(`${m.owner}#render`) ? `${m.owner}#render` : id;
    }
    // createSlice / createAsyncThunk / actions export
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isCallExpression(n.initializer)) {
      const fn = calleeName(n.initializer.expression);
      const arg = n.initializer.arguments[0];
      if (fn === 'createSlice' && arg && ts.isObjectLiteralExpression(arg)) {
        const prop = (k) => arg.properties.find((p) => p.name?.getText() === k);
        const nameP = prop('name');
        const sname = nameP && ts.isPropertyAssignment(nameP) && ts.isStringLiteralLike(nameP.initializer) ? nameP.initializer.text : n.name.text.replace(/Slice$/, '');
        const id = `${modId(file)}::${n.name.text}`;
        const e = addEntity(id, 'store', file, n);
        e.name = sname; e._store = true; e.table = `store.${sname}`; e.store = { kind: 'redux', slice: sname, reducers: [] };
        const init = prop('initialState');
        let cols = [];
        try { const t = init && checker.getTypeAtLocation(ts.isPropertyAssignment(init) ? init.initializer : init.name); cols = t ? t.getProperties().map((p) => p.getName()) : []; } catch { /* untyped */ }
        tables[e.table] = cols;
        const red = prop('reducers');
        if (red && ts.isPropertyAssignment(red) && ts.isObjectLiteralExpression(red.initializer)) e.store.reducers = red.initializer.properties.map((p) => p.name?.getText()).filter(Boolean);
        const extra = prop('extraReducers');
        if (extra) {
          const v = (x) => {
            let key = null;
            if (ts.isCallExpression(x) && calleeName(x.expression) === 'addCase' && x.arguments[0]) key = x.arguments[0];
            if (ts.isComputedPropertyName(x)) key = x.expression;
            if (key) {
              let phase = 'action', k = key;
              if (ts.isPropertyAccessExpression(k) && /^(fulfilled|pending|rejected)$/.test(k.name.text)) { phase = k.name.text; k = k.expression; }
              if (ts.isPropertyAccessExpression(k) && k.name.text === 'type') k = k.expression;
              const d = declOf(ts.isPropertyAccessExpression(k) ? k.name : k);
              if (d) { if (!handledBy.has(d)) handledBy.set(d, []); handledBy.get(d).push({ slice: id, phase }); }
            }
            ts.forEachChild(x, v);
          };
          v(extra);
        }
        UI.stores ||= []; UI.stores.push(id);
      }
      if (fn === 'createAsyncThunk' && n.initializer.arguments.some(isFn)) {
        const f = n.initializer.arguments.find(isFn);
        const m = addMethod(f, moduleOwner(file), n.name.text, true, file, { thunk: ts.isStringLiteralLike(arg) ? arg.text : n.name.text });
        if (m) thunkDecl.set(n, m.id);
      }
    }
    if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer && ts.isPropertyAccessExpression(n.initializer) && n.initializer.name.text === 'actions') {
      const sd = declOf(n.initializer.expression);
      const sid = sd && ts.isVariableDeclaration(sd) && ts.isIdentifier(sd.name) ? `${modId(rel(sd.getSourceFile().fileName))}::${sd.name.text}` : null;
      if (sid) for (const el of n.name.elements) sliceAction.set(el, { slice: sid, reducer: (el.propertyName || el.name).getText() });
    }
    if (enc && comp) {
      const compM = methods.get(comp);
      const compName = compM ? (compM.name === 'render' ? compM.owner.split('::').pop() : compM.name) : '?';
      const inUi = /\.(tsx|jsx)$/.test(file) || /^use[A-Z]/.test(compM?.name || '');
      // inner named functions of components and hooks
      if (inUi && ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        let f = n.initializer;
        if (ts.isCallExpression(f) && /^(useCallback|useMemo|debounce|throttle)$/.test(calleeName(f.expression) || '') && isFn(f.arguments[0]) && calleeName(f.expression) !== 'useMemo') f = f.arguments[0];
        if (isFn(f) && !declId.has(f)) addMethod(f, enc.m.owner, `${compName}/${n.name.text}`, true, file, { inner: comp });
      }
      if (inUi && ts.isFunctionDeclaration(n) && n.name && n.body && !declId.has(n)) addMethod(n, enc.m.owner, `${compName}/${n.name.text}`, true, file, { inner: comp });
      // JSX event props
      if (ts.isJsxAttribute(n) && /^on[A-Z]/.test(n.name.getText()) && n.initializer && ts.isJsxExpression(n.initializer) && n.initializer.expression) {
        const open = n.parent.parent;
        const x = n.initializer.expression;
        const route = { kind: 'ui', text: uiText(n, open, compName) };
        const ui = { component: comp, event: n.name.getText(), element: open.tagName.getText(), label: jsxLabel(open) };
        if (isFn(x)) addMethod(x, enc.m.owner, `${compName}/${n.name.getText()}@${loc(x)[0]}`, true, file, { route, ui, visibility: 'public' });
        else pendingRefs.push({ node: x, route, ui });
      }
      if (ts.isJsxAttribute(n) && n.initializer && ts.isJsxExpression(n.initializer) && n.initializer.expression && /^[A-Z]/.test(n.parent.parent.tagName.getText())) {
        const x = n.initializer.expression;
        if (isFn(x) && !declId.has(x)) addMethod(x, enc.m.owner, `${compName}/${n.name.getText()}@${loc(x)[0]}`, true, file, { inner: comp });
        if (isFn(x) || ts.isIdentifier(x) || ts.isPropertyAccessExpression(x)) pendingProps.push({ attr: n, x });
      }
      // useEffect: the component appears (or what it depends on changes)
      if (ts.isCallExpression(n) && /^(useEffect|useLayoutEffect)$/.test(calleeName(n.expression) || '') && isFn(n.arguments[0])) {
        const deps = n.arguments[1];
        const once = deps && ts.isArrayLiteralExpression(deps) && deps.elements.length === 0;
        addMethod(n.arguments[0], enc.m.owner, `${compName}/effect@${loc(n)[0]}`, true, file,
          { route: { kind: 'ui', text: `${compName} appears${once ? '' : deps && ts.isArrayLiteralExpression(deps) ? ` or ${deps.elements.map((d) => text(d, 30)).join(', ')} changes` : ' or re-renders'}` }, ui: { component: comp, event: 'appear' }, visibility: 'public' });
      }
      // what this component renders
      if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && /^[A-Z]/.test(n.tagName.getText())) {
        if (!rendersOf.has(comp)) rendersOf.set(comp, []);
        rendersOf.get(comp).push(ts.isPropertyAccessExpression(n.tagName) ? n.tagName.name : n.tagName);
      }
      // <Route path="/board/:id"><BoardPage/></Route>
      if (ts.isJsxElement(n) && /Route$/.test(n.openingElement.tagName.getText())) {
        const pa = n.openingElement.attributes.properties.find((p) => ts.isJsxAttribute(p) && p.name.getText() === 'path');
        if (pa) {
          const paths = []; const v = (x) => { if (ts.isStringLiteralLike(x)) paths.push(x.text); ts.forEachChild(x, v); }; v(pa.initializer);
          const kid = n.children.find((c) => ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c));
          const open = kid && (ts.isJsxElement(kid) ? kid.openingElement : kid);
          const props = open ? open.attributes.properties.filter(ts.isJsxAttribute).map((p) => p.name.getText() + (p.initializer ? '=' + text(p.initializer, 20) : '')) : [];
          if (paths.length) UI.screens.push({ paths, file, line: loc(n)[0], tag: open?.tagName.getText(), props, _tag: open?.tagName });
        }
      }
    }
    // listeners: wsClient.addOnChange(fn, 'block'), document.addEventListener('keydown', fn)
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(addOn\w+|addEventListener|addListener|subscribe)$/.test(n.expression.name.text)) {
      const recv = text(n.expression.expression, 30);
      const strs = n.arguments.filter(ts.isStringLiteralLike).map((s) => s.text);
      const route = { kind: 'event', text: `${recv}.${n.expression.name.text}${strs.length ? ` '${strs.join("', '")}'` : ''}`, source: recv };
      for (const a of n.arguments) {
        if (isFn(a) && enc) addMethod(a, enc.m.owner, `${enc.m.name}/${n.expression.name.text}@${loc(a)[0]}`, true, file, { route, visibility: 'public' });
        else if (ts.isIdentifier(a) || ts.isPropertyAccessExpression(a)) pendingRefs.push({ node: a, route, late: true });
      }
    }
    ts.forEachChild(n, (c) => visit(c, enc, comp));
  };
  visit(sf, null, null);
}
// handlers passed by reference: onClick={handleDelete}, onClick={this.deleteClicked}, addOnChange(incrementalBlockUpdate)
for (const r of pendingRefs) {
  let d = declOf(ts.isPropertyAccessExpression(r.node) ? r.node.name : r.node);
  if (!d) continue;
  let f = d.initializer || d;
  if (f && ts.isCallExpression(f) && isFn(f.arguments[0])) f = f.arguments[0];
  const id = declId.get(f) || declId.get(d);
  const m = id && methods.get(id);
  if (!m) continue;
  if (!m.route) { m.route = r.route; if (r.ui) m.ui = r.ui; m.visibility = 'public'; }
  else (m.alsoFrom ||= []).push(r.route.text);
}
const fnMethod = (x) => {
  if (isFn(x)) return declId.get(x) || null;
  const d = declOf(ts.isPropertyAccessExpression(x) ? x.name : x);
  if (!d) return null;
  let f = d.initializer || d;
  if (f && ts.isCallExpression(f) && isFn(f.arguments[0])) f = f.arguments[0];
  return declId.get(f) || declId.get(d) || null;
};
for (const { attr, x } of pendingProps) {
  let ps = null;
  try { ps = checker.getSymbolAtLocation(attr.name)?.declarations?.find((d) => ts.isPropertySignature(d) || ts.isPropertyDeclaration(d)); } catch { /* untyped */ }
  if (!ps) { // no React typings installed: read the prop off the component's own props type
    try {
      const tag = attr.parent.parent.tagName;
      const cm = methods.get(componentOf(ts.isPropertyAccessExpression(tag) ? tag.name : tag));
      let t = null;
      if (cm?.name === 'render') { const cls = [...classId].find(([, id]) => id === cm.owner)?.[0]; const h = cls?.heritageClauses?.[0]?.types?.[0]; if (h?.typeArguments?.[0]) t = checker.getTypeFromTypeNode(h.typeArguments[0]); }
      else if (cm?._node?.parameters?.[0]) t = checker.getTypeAtLocation(cm._node.parameters[0]);
      ps = t?.getProperty(attr.name.getText())?.declarations?.find((d) => ts.isPropertySignature(d)) || null;
    } catch { /* untyped */ }
  }
  if (!ps) continue;
  const mid = fnMethod(x);
  if (mid) { if (!propBind.has(ps)) propBind.set(ps, new Set()); propBind.get(ps).add(mid); continue; }
  const src = !isFn(x) && declOf(ts.isPropertyAccessExpression(x) ? x.name : x);
  const sp = src && (ts.isPropertySignature(src) ? src : ts.isBindingElement(src) ? (() => { try { const t = checker.getTypeAtLocation(src.parent); const pn = (src.propertyName || src.name).getText(); return t.getProperty(pn)?.declarations?.find(ts.isPropertySignature); } catch { return null; } })() : null);
  if (sp) { if (!propAlias.has(ps)) propAlias.set(ps, new Set()); propAlias.get(ps).add(sp); }
}
const propTargets = (ps, seen = new Set()) => {
  if (seen.has(ps)) return [];
  seen.add(ps);
  return [...new Set([...(propBind.get(ps) || []), ...[...(propAlias.get(ps) || [])].flatMap((a) => propTargets(a, seen))])];
};
// the render tree, and which screens show each component
const renders = new Map();
for (const [comp, tags] of rendersOf) renders.set(comp, [...new Set(tags.map((t) => componentOf(t)).filter((x) => x && x !== comp))]);
for (const s of UI.screens) {
  s.component = s._tag ? componentOf(ts.isPropertyAccessExpression(s._tag) ? s._tag.name : s._tag) : null;
  delete s._tag;
  const seen = new Set(s.component ? [s.component] : []);
  const q = [...seen];
  while (q.length) for (const c of renders.get(q.shift()) || []) if (!seen.has(c)) { seen.add(c); q.push(c); }
  for (const c of seen) { const m = methods.get(c); if (m) (m.screens ||= []).push(s.paths[0]); }
}
for (const [comp, kids] of renders) if (methods.has(comp)) methods.get(comp).renders = kids;
for (const m of methods.values()) if (m.ui && methods.get(m.ui.component)?.screens) m.ui.screens = [...new Set(methods.get(m.ui.component).screens)];
for (const e of entities.values()) {
  if (e.kind !== 'class') continue;
  const ext = (e._node.heritageClauses || []).find((h) => h.token === ts.SyntaxKind.ExtendsKeyword);
  e.superclass_id = ext ? entityOfExpr(ext.types[0].expression) : null;
  e.include_ids = [];
}
const ancestors = (id, seen = new Set()) => {
  const e = entities.get(id);
  if (!e || seen.has(id)) return [];
  seen.add(id);
  return e.superclass_id ? [e.superclass_id, ...ancestors(e.superclass_id, seen)] : [];
};
const pluralize = (s) => (/(s|x|z|ch|sh)$/.test(s) ? s + 'es' : /[^aeiou]y$/.test(s) ? s.slice(0, -1) + 'ies' : s + 's');
for (const e of entities.values()) {
  if (e.kind !== 'class') continue;
  const chain = [e, ...ancestors(e.id).map((a) => entities.get(a))];
  const unresolvedBase = chain[chain.length - 1].superclass;
  e.ar = !!(e._table || chain.some((x) => (x._decos || []).some((d) => ['Table', 'Entity'].includes(d))) ||
    (unresolvedBase && /^(Model|BaseEntity|Sequelize\.Model)$/.test(unresolvedBase) && chain.some((x) => x._fields?.length)));
  const abstract = (ts.getModifiers(e._node) || []).some((m) => m.kind === ts.SyntaxKind.AbstractKeyword) || !(e._decos || []).some((d) => ['Table', 'Entity'].includes(d)) && !e._table;
  if (e.ar && abstract && chain.length > 1 && !e._fields.some((f) => f.kind === 'assoc')) e.ar = !!e._table; // base model classes are not tables
  e.table = e.ar ? e._table || pluralize(e.name.charAt(0).toLowerCase() + e.name.slice(1)) : null;
  if (e.table) {
    const cols = ['id'];
    for (const x of chain) for (const f of x._fields || []) { if (f.kind === 'column') cols.push(f.name); if (f.kind === 'assoc' && f.assoc === 'belongs_to') cols.push(f.fk || `${f.name}Id`); }
    tables[e.table] = [...new Set(cols)];
  }
}
for (const e of entities.values()) {
  for (const f of e._fields || []) {
    if (f.kind !== 'assoc') continue;
    let tid = f.node ? entityOfExpr(f.node) : null;
    if (!tid && f.target) tid = (byName.get(f.target) || []).find((i) => entities.get(i).ar) || null;
    e.rails.associations.push({ kind: f.assoc, name: f.name, class_name: tid, foreign_key: f.fk || (f.assoc === 'belongs_to' ? `${f.name}Id` : null), line: f.line,
      file: e.files[0], through: null, dependent: null, polymorphic: false });
  }
}
function classifyLane(e) {
  const f = e.files[0] || '';
  const chain = [e, ...ancestors(e.id).map((a) => entities.get(a))].map((x) => `${x.name} ${x.superclass || ''}`).join(' ');
  if (/(^|\/)(routes?|controllers?|api|handlers?|endpoints|pages\/api|app\/api)\//.test(f) || /Controller\b/.test(chain)) return 'http';
  if (/(^|\/)(queues?|tasks?|jobs?|workers?|processors?|cron|consumers?)\//.test(f) || /\b(BaseTask|CronTask|BaseProcessor|Job|Worker)\b/.test(chain)) return 'job';
  if (e._store) return 'model';
  if (e.ar || /(^|\/)(models?|entities|schema)\//.test(f)) return 'model';
  if (/(^|\/)(emails?|mailers?|notifications?\/email)\//.test(f)) return 'mail';
  if (/(^|\/)(commands?|services?|usecases?|interactors?|domain)\//.test(f)) return 'service';
  if (/\.(tsx|jsx)$/.test(f) || /(^|\/)(components?|views?|presenters?|scenes|pages|hooks|stores|menus|editor|styles)\//.test(f) || /^app\//.test(f)) return 'view';
  if (/(^|\/)(config|env|settings)(\/|\.|$)/.test(f)) return 'config';
  if (/(^|\/)(utils?|lib|helpers?|shared)\//.test(f)) return 'lib';
  return 'app';
}
for (const e of entities.values()) { e.lane = classifyLane(e); e.role = e.lane; }
// method-reference route handlers: router.get('/x', controller.list)
for (const r of pendingRoutes) {
  if (!r.lateRoute) continue;
  const sig = symOf(r.h);
  for (const d of sig?.declarations || []) { const target = d.initializer && isFn(d.initializer) ? d.initializer : d; const id = declId.get(target); if (id) methods.get(id).route = r.lateRoute; }
}
// event processors: static applicableEvents = ["documents.publish", ...]
const subscribers = new Map();
for (const e of entities.values()) for (const ev of e._events || []) {
  const pm = findMethod(e.id, 'perform', false);
  if (pm) { if (!subscribers.has(ev)) subscribers.set(ev, []); subscribers.get(ev).push(pm); }
}

function findMethod(cls, name, singleton) {
  for (const c of [cls, ...ancestors(cls)]) {
    for (const sep of singleton == null ? ['#', '.'] : [singleton ? '.' : '#']) { const id = `${c}${sep}${name}`; if (methods.has(id)) return id; }
  }
  return null;
}
const lifecycleEvents = (stages) => {
  const ev = [];
  if (!stages || !stages.length) return ev;
  if (stages.includes('validation')) ev.push('before_validation', 'after_validation');
  if (stages.includes('save')) ev.push('before_save', 'after_save', 'after_commit');
  if (stages.includes('create')) ev.push('before_create', 'after_create');
  if (stages.includes('update')) ev.push('before_update', 'after_update');
  if (stages.includes('destroy')) ev.push('before_destroy', 'after_destroy', 'after_commit');
  return [...new Set(ev)];
};

// raw SQL in a string/template literal -> { verb, table, write, cols, joins }
function sqlOf(n) {
  if (ts.isStringLiteralLike(n)) return n.text;
  if (ts.isTemplateExpression(n)) return n.head.text + n.templateSpans.map((s) => '?' + s.literal.text).join('');
  return null;
}
function parseSQL(sql) {
  const s = sql.replace(/\s+/g, ' ').trim();
  const m = s.match(/^\s*(?:WITH\b.*?\)\s*)?(SELECT|INSERT|UPDATE|DELETE|UPSERT|REPLACE|MERGE)\b/i);
  if (!m) return null;
  const verb = m[1].toUpperCase();
  const ident = '"?([a-zA-Z_][\\w.]*)"?';
  const tm = verb === 'SELECT' ? s.match(new RegExp(`\\bFROM\\s+${ident}`, 'i')) : verb === 'UPDATE' ? s.match(new RegExp(`^\\s*UPDATE\\s+${ident}`, 'i'))
    : verb === 'DELETE' ? s.match(new RegExp(`\\bFROM\\s+${ident}`, 'i')) : s.match(new RegExp(`\\bINTO\\s+${ident}`, 'i'));
  const table = tm ? tm[1].split('.').pop() : null;
  const joins = [...s.matchAll(new RegExp(`\\bJOIN\\s+${ident}`, 'gi'))].map((x) => x[1].split('.').pop());
  let cols = [];
  if (verb === 'UPDATE') { const sm = s.match(/\bSET\s+(.*?)(\bWHERE\b|\bRETURNING\b|$)/i); if (sm) cols = [...sm[1].matchAll(/"?(\w+)"?\s*=/g)].map((x) => x[1]); }
  if (verb === 'INSERT') { const im = s.match(/INTO\s+\S+\s*\(([^)]*)\)/i); if (im) cols = im[1].split(',').map((x) => x.trim().replace(/"/g, '')); }
  return { verb, table, write: verb !== 'SELECT', cols, joins };
}

// ---------------------------------------------------------------- pass 2: compile
// A type is { c: entityId, coll, cls (the class itself, not an instance), conf }
function typeOfNode(n) {
  let t;
  try { t = checker.getTypeAtLocation(n); } catch { return null; }
  return typeFrom(t, 0);
}
function typeFrom(t, depth) {
  if (!t || depth > 3) return null;
  if (t.flags & ts.TypeFlags.TypeParameter) { const c = checker.getBaseConstraintOfType(t); if (c && c !== t) return typeFrom(c, depth + 1); }
  if (t.isUnion && t.isUnion()) { for (const u of t.types) { const r = typeFrom(u, depth + 1); if (r) return r; } return null; }
  const sym = t.getSymbol?.() || t.aliasSymbol;
  if (sym) {
    const id = entityOfSymbol(sym);
    if (id) return { c: id, conf: 'exact', cls: !!(sym.flags & ts.SymbolFlags.Class) && !!(t.objectFlags & ts.ObjectFlags.Anonymous) };
    // typeof Class (static side)
    if (sym.flags & ts.SymbolFlags.Class) { const cid = entityOfSymbol(sym); if (cid) return { c: cid, conf: 'exact', cls: true }; }
  }
  if (checker.isArrayType?.(t)) { const el = checker.getTypeArguments(t)[0]; const r = typeFrom(el, depth + 1); return r ? { ...r, coll: true, cls: false } : null; }
  const name = sym?.getName();
  if ((name === 'Promise' || name === 'Array' || name === 'ReadonlyArray') && t.typeArguments?.length) {
    const r = typeFrom(t.typeArguments[0], depth + 1);
    return r ? { ...r, coll: name !== 'Promise' || r.coll } : null;
  }
  return null;
}
function staticSide(n) { // `Document` used as a value: typeof Document
  const id = entityOfExpr(n);
  return id ? { c: id, conf: 'exact', cls: true } : null;
}

class MethodCompiler {
  constructor(m) {
    this.m = m; this.ops = m.ops; this.guards = []; this.regions = []; this.varDef = new Map(); this.seenInputs = new Set(); this.vars = new Map();
    this.owner = m.owner; this.isClass = entities.get(m.owner).kind === 'class';
  }
  add(h) {
    h.i = this.ops.length;
    if (this.guards.length) h.guard = this.guards.map((g) => [...g]);
    if (this.regions.length) h.ctx = this.regions.map((r) => `${r[0]}:${r[1]}`);
    if (this.sometimes) h.sometimes = 'only on undo / error';
    if (!('loc' in h)) h.loc = null;
    for (const k of Object.keys(h)) if (h[k] === undefined || h[k] === null && k !== 'loc') delete h[k];
    this.ops.push(h);
    return h.i;
  }
  compile() {
    const node = this.m._node;
    this.m.params.forEach((p, i) => {
      const pn = p._node;
      const ty = pn.type ? typeOfNode(pn.name) : null;
      const http = this.m.route || /^(ctx|req|request|context)$/.test(p.name) && entities.get(this.owner).lane === 'http';
      const op = this.add({ k: 'INPUT', label: p.name, loc: loc(pn), defs: ts.isIdentifier(pn.name) ? [p.name] : this.bindingNames(pn.name), param: i,
        type: ty?.c, type_conf: ty?.conf, source: http && /^(ctx|req|request|context)$/.test(p.name) ? 'http' : undefined });
      for (const d of this.ops[op].defs) this.varDef.set(d, op);
      delete p._node;
    });
    const body = node.body;
    if (!body) { /* abstract */ } else if (ts.isBlock(body)) this.walkStmts(body.statements);
    else { const before = this.ops.length; const op = this.walk(body); this.addReturn(body, body, op != null && op >= before ? op : null); }
    if (!this.m.returns.kinds.length) this.m.returns.kinds.push('nil');
    this.m.sig = sha1(this.ops.map((o) => this.opSig(o)).join('|')).slice(0, 12);
    this.m.effects = this.summarize();
    delete this.m._node;
  }
  opSig(o) {
    return [o.k, o.label, o.target, o.field, (o.guard || []).map((g) => `${this.ops[g[0]].label}:${g[1]}`).join(','), (o.ctx || []).join(','),
      (o.args || []).join(','), (o.attrs || []).join(','), o.persist].join('~');
  }
  summarize() {
    const eff = {};
    const put = (k, i) => (eff[k] ||= []).push(i);
    for (const o of this.ops) {
      if (o.k === 'WRITE' && o.state !== 'ivar') put('writes', o.i);
      else if (o.k === 'READ') put('reads', o.i);
      else if (o.k === 'SPAWN') put('spawns', o.i);
      else if (o.k === 'EMIT') put('emits', o.i);
      else if (o.k === 'THROW') put('throws', o.i);
      else if (o.k === 'CALL') { if (o.external) put('external', o.i); if (o.target) put('calls', o.i); if (o.unknown) put('unknown', o.i); }
      else if (o.k === 'DECIDE') put('decides', o.i);
      else if (o.k === 'REGION') put('regions', o.i);
    }
    return eff;
  }
  bindingNames(b) {
    const out = [];
    const v = (x) => { if (ts.isIdentifier(x)) out.push(x.text); else if (ts.isObjectBindingPattern(x) || ts.isArrayBindingPattern(x)) for (const el of x.elements) if (!ts.isOmittedExpression(el)) v(el.name); };
    v(b);
    return out;
  }
  usesOf(n) {
    const out = [];
    const v = (x) => {
      if (ts.isIdentifier(x) && this.varDef.has(x.text) && !out.includes(x.text)) out.push(x.text);
      else if (ts.isPropertyAccessExpression(x) && x.expression.kind === ts.SyntaxKind.ThisKeyword) { const k = `this.${x.name.text}`; if (!out.includes(k)) out.push(k); }
      if (!isFn(x)) ts.forEachChild(x, v);
    };
    if (n) v(n);
    return out;
  }
  hasCall(n) { let f = false; const v = (x) => { if (f) return; if (ts.isCallExpression(x) || ts.isNewExpression(x) || ts.isAwaitExpression(x)) f = true; else ts.forEachChild(x, v); }; if (n) v(n); return f; }
  walkStmts(list) { for (const s of list) this.walk(s); }
  pushGuard(d, br) { this.guards.push([d, br]); }

  walk(n) {
    if (!n) return null;
    const K = ts.SyntaxKind;
    switch (n.kind) {
      case K.Block: this.walkStmts(n.statements); return null;
      case K.ExpressionStatement: return this.walk(n.expression);
      case K.ParenthesizedExpression: case K.AsExpression: case K.NonNullExpression: case K.TypeAssertionExpression: case K.SatisfiesExpression:
        return this.walk(n.expression);
      case K.FunctionDeclaration: case K.ClassDeclaration: case K.InterfaceDeclaration: case K.TypeAliasDeclaration:
        return null;
      // a closure inside an expression ({ [PRISMA]: () => relationalQuery(args) }): its calls are this method's, run when the receiver chooses
      case K.ArrowFunction: case K.FunctionExpression:
        this.walkFnBody(n); return null;
      case K.VariableStatement: { let r = null; for (const d of n.declarationList.declarations) r = this.walkVar(d); return r; }
      case K.IfStatement: {
        this.walk(n.expression);
        const d = this.add({ k: 'DECIDE', label: `if ${text(n.expression, 70)}`, loc: loc(n.expression), uses: this.usesOf(n.expression), cond: text(n.expression), negated: false });
        this.pushGuard(d, 'then'); this.walk(n.thenStatement); this.guards.pop();
        if (n.elseStatement) { this.pushGuard(d, 'else'); this.walk(n.elseStatement); this.guards.pop(); }
        return d;
      }
      case K.ForOfStatement: case K.ForInStatement: {
        this.walk(n.expression);
        const names = ts.isVariableDeclarationList(n.initializer) ? n.initializer.declarations.flatMap((d) => this.bindingNames(d.name)) : [text(n.initializer, 30)];
        const d = this.add({ k: 'DECIDE', label: `for each ${names.join(', ')} in ${text(n.expression, 40)}`, loc: loc(n), loop: true, uses: this.usesOf(n.expression), cond: 'for', defs: names });
        for (const nm of names) this.varDef.set(nm, d);
        this.pushGuard(d, 'loop'); this.walk(n.statement); this.guards.pop();
        return d;
      }
      case K.ForStatement: case K.WhileStatement: case K.DoStatement: {
        const cond = n.condition || n.expression;
        if (cond) this.walk(cond);
        const d = this.add({ k: 'DECIDE', label: `${n.kind === K.ForStatement ? 'for' : 'while'} ${text(cond, 60)}`, loc: loc(n), loop: true, uses: this.usesOf(cond), cond: text(cond) });
        this.pushGuard(d, 'loop'); this.walk(n.statement); if (n.incrementor) this.walk(n.incrementor); this.guards.pop();
        return d;
      }
      case K.TryStatement: {
        let op = null;
        if (n.catchClause) {
          op = this.add({ k: 'REGION', label: 'rescue boundary', region: 'rescue', loc: loc(n), rescues: ['Error'] });
          this.regions.push(['rescue', op]);
        }
        this.walk(n.tryBlock);
        if (n.catchClause) {
          this.regions.pop();
          const v = n.catchClause.variableDeclaration;
          if (v) for (const nm of this.bindingNames(v.name)) this.varDef.set(nm, op);
          this.pushGuard(op, 'rescue Error'); this.walk(n.catchClause.block); this.guards.pop();
        }
        if (n.finallyBlock) this.walk(n.finallyBlock);
        return op;
      }
      case K.SwitchStatement: {
        this.walk(n.expression);
        const d = this.add({ k: 'DECIDE', label: `case ${text(n.expression, 60)}`, loc: loc(n), uses: this.usesOf(n.expression), cond: text(n.expression) });
        for (const c of n.caseBlock.clauses) {
          this.pushGuard(d, ts.isCaseClause(c) ? `when ${text(c.expression, 40)}` : 'else');
          this.walkStmts(c.statements); this.guards.pop();
        }
        return d;
      }
      case K.ReturnStatement: {
        const before = this.ops.length;
        const op = n.expression ? this.walk(n.expression) : null;
        return this.addReturn(n.expression, n, op != null && op >= before ? op : null);
      }
      case K.ThrowStatement: {
        const e = n.expression;
        if (e && (ts.isNewExpression(e) || ts.isCallExpression(e))) for (const a of e.arguments || []) this.walk(a);
        const exc = e && (ts.isNewExpression(e) || ts.isCallExpression(e)) ? text(e.expression, 40) : e ? text(e, 40) : 'Error';
        return this.add({ k: 'THROW', label: exc, exc, loc: loc(n), uses: this.usesOf(e), expr: text(n) });
      }
      case K.AwaitExpression: { const op = this.walk(n.expression); if (op != null) this.ops[op].await = true; return op; }
      case K.CallExpression: return this.walkCall(n);
      case K.NewExpression: return this.walkNew(n);
      case K.BinaryExpression: return this.walkBinary(n);
      case K.ConditionalExpression: {
        this.walk(n.condition);
        if (!this.hasCall(n.whenTrue) && !this.hasCall(n.whenFalse)) return null;
        const d = this.add({ k: 'DECIDE', label: `if ${text(n.condition, 60)}`, loc: loc(n.condition), uses: this.usesOf(n.condition), cond: text(n.condition) });
        this.pushGuard(d, 'then'); this.walk(n.whenTrue); this.guards.pop();
        this.pushGuard(d, 'else'); this.walk(n.whenFalse); this.guards.pop();
        return d;
      }
      case K.PropertyAccessExpression: return this.walkProp(n);
      case K.ElementAccessExpression: this.walk(n.expression); this.walk(n.argumentExpression); return null;
      default: ts.forEachChild(n, (c) => { this.walk(c); }); return null;
    }
  }
  walkVar(d) {
    if (!d.initializer) return null;
    const before = this.ops.length;
    const names = this.bindingNames(d.name);
    // request inputs: const { a, b } = ctx.input.body
    const init = d.initializer;
    const it = text(init, 60);
    if (/^(ctx|req|request|context)\.(input|request|params|query|body|state|headers)/.test(it) && entities.get(this.owner).lane === 'http' || this.m.route && /^(ctx|req)\./.test(it)) {
      const op = this.add({ k: 'INPUT', label: it, source: 'http', loc: loc(d), defs: names, expr: text(d) });
      for (const nm of names) this.varDef.set(nm, op);
      return op;
    }
    this.walk(init);
    const last = [...this.ops.slice(before)].reverse().find((o) => (['CALL', 'READ', 'WRITE', 'SPAWN'].includes(o.k) || o.constructs) && o.loc && String(o.loc) === String(loc(this.unwrap(init))));
    let op;
    if (last && names.length === 1 && ts.isIdentifier(d.name) && !typeOfNode(d.name)) { // checker lost the type (library generics): use the IR's
      const c = last.constructs || last.model;
      if (c && entities.has(c)) this.vars.set(names[0], { c, conf: 'default', coll: last.k === 'READ' && /^(findAll|scope|unscoped)$/.test(last.query || '') });
    }
    if (last) { (last.defs ||= []).push(...names); op = last.i; }
    else {
      op = this.add({ k: 'TRANSFORM', label: `${names.join(', ')} = ${text(init, 50)}`, loc: loc(d), defs: names, uses: this.usesOf(init), expr: text(d) });
      if (ts.isObjectLiteralExpression(init)) this.ops[op].hash_fields = init.properties.map((p) => p.name?.getText()).filter(Boolean);
    }
    for (const nm of names) this.varDef.set(nm, op);
    return op;
  }
  unwrap(n) { while (n && (ts.isAwaitExpression(n) || ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n))) n = n.expression; return n; }
  walkBinary(n) {
    const K = ts.SyntaxKind, op = n.operatorToken.kind;
    if (op === K.AmpersandAmpersandToken || op === K.BarBarToken || op === K.QuestionQuestionToken) {
      this.walk(n.left);
      if (!this.hasCall(n.right)) return null;
      const d = this.add({ k: 'DECIDE', label: `${op === K.AmpersandAmpersandToken ? 'if' : 'unless'} ${text(n.left, 60)}`, loc: loc(n.left), uses: this.usesOf(n.left), short: true, cond: text(n.left) });
      this.pushGuard(d, 'then'); const r = this.walk(n.right); this.guards.pop();
      return r;
    }
    if (op >= K.FirstAssignment && op <= K.LastAssignment) {
      const L = n.left;
      this.walk(n.right);
      if (ts.isPropertyAccessExpression(L)) {
        const recvT = L.expression.kind === K.ThisKeyword ? null : this.typeOf(L.expression);
        if (/^(ctx|context)\.body$/.test(text(L, 30)) || /^res\.(body|locals)$/.test(text(L, 30))) return this.addReturn(n.right, n, null, true);
        { const sd = declOf(L.name); if (sd && ts.isSetAccessor(sd) && declId.has(sd)) return this.add({ k: 'CALL', label: `${text(L, 40)} =`, target: declId.get(sd), conf: 'exact', loc: loc(n), uses: this.usesOf(n.right), expr: text(n), recv: text(L.expression, 50), name: `${L.name.text}=` }); }
        if (L.expression.kind === K.ThisKeyword) return this.add({ k: 'WRITE', label: `this.${L.name.text} =`, state: 'ivar', field: `this.${L.name.text}`, loc: loc(n), uses: this.usesOf(n.right), expr: text(n) });
        if (recvT && !recvT.cls && entities.get(recvT.c)?.ar) {
          const e = entities.get(recvT.c);
          return this.add({ k: 'WRITE', label: `${e.name}#${L.name.text}=`, model: recvT.c, table: e.table, attrs: [L.name.text], kv: { [L.name.text]: text(n.right, 80) }, dirty: true,
            conf: recvT.conf, loc: loc(n), uses: [...this.usesOf(n.right), ...this.usesOf(L.expression)], expr: text(n), recv: text(L.expression, 50) });
        }
        this.walk(L.expression);
        return null;
      }
      if (ts.isIdentifier(L)) {
        const op2 = this.add({ k: 'TRANSFORM', label: `${L.text} = ${text(n.right, 50)}`, loc: loc(n), defs: [L.text], uses: this.usesOf(n.right), expr: text(n) });
        this.varDef.set(L.text, op2);
        return op2;
      }
      this.walk(L);
      return null;
    }
    this.walk(n.left); this.walk(n.right);
    return null;
  }
  walkProp(n) {
    const t = text(n, 60);
    if (/^(ctx|req|request|context)\.(input|request\.body|params|query|body|headers)\b/.test(t) && (entities.get(this.owner).lane === 'http' || this.m.route)) {
      const lbl = t.split('.').slice(0, 3).join('.');
      if (this.seenInputs.has(lbl)) return null;
      this.seenInputs.add(lbl);
      return this.add({ k: 'INPUT', label: lbl, source: 'http', loc: loc(n), expr: t });
    }
    this.walk(n.expression);
    if (n.expression.kind === ts.SyntaxKind.ThisKeyword) return null;
    const rt = this.typeOf(n.expression);
    if (rt && !rt.cls && !rt.coll) {
      const e = entities.get(rt.c);
      if (e?.ar) {
        const nm = n.name.text;
        const a = this.assoc(rt.c, nm);
        if (a) return this.add({ k: 'READ', label: `${e.name}#${nm}`, model: a.class_name, assoc: nm, assoc_kind: a.kind, assoc_owner: rt.c, table: entities.get(a.class_name)?.table,
          conf: rt.conf, lazy: true, loc: loc(n), uses: this.usesOf(n.expression), expr: text(n), recv: text(n.expression, 50) });
        if (tables[e.table]?.includes(nm)) return this.add({ k: 'READ', label: `${e.name}#${nm}`, model: rt.c, attr: nm, table: e.table, conf: rt.conf, attr_read: true,
          loc: loc(n), uses: this.usesOf(n.expression), expr: text(n), recv: text(n.expression, 50) });
      }
      const g = findMethod(rt.c, n.name.text, false);
      if (g && methods.get(g).property && !ts.isCallExpression(n.parent)) return this.add({ k: 'CALL', label: `${text(n.expression, 30)}.${n.name.text}`, target: g, conf: rt.conf, loc: loc(n),
        uses: this.usesOf(n.expression), expr: text(n), rfields: methods.get(g).returns.fields });
    }
    if (ts.isIdentifier(n.expression) && this.varDef.has(n.expression.text) && !rt) this.m.field_uses.push({ var: n.expression.text, field: n.name.text, def_op: this.varDef.get(n.expression.text), loc: loc(n) });
    return null;
  }
  assoc(cls, name) {
    for (const c of [cls, ...ancestors(cls)]) { const a = entities.get(c).rails.associations.find((x) => x.name === name); if (a) return a; }
    return null;
  }
  addReturn(val, n, fromOp = null, http = false) {
    let fields = [], kind = 'value';
    const v = this.unwrap(val);
    if (!v || v.kind === ts.SyntaxKind.NullKeyword || v.kind === ts.SyntaxKind.UndefinedKeyword) kind = 'nil';
    else if (v.kind === ts.SyntaxKind.TrueKeyword || v.kind === ts.SyntaxKind.FalseKeyword) kind = 'bool';
    else if (ts.isObjectLiteralExpression(v)) { kind = 'hash'; fields = v.properties.map((p) => (p.name ? p.name.getText() : ts.isSpreadAssignment(p) ? null : null)).filter(Boolean); }
    else if (v.kind === ts.SyntaxKind.ThisKeyword) kind = 'self';
    else if (ts.isIdentifier(v) && this.varDef.has(v.text)) fields = this.ops[this.varDef.get(v.text)].hash_fields || [];
    if (http) kind = 'http';
    for (const f of fields) if (!this.m.returns.fields.includes(f)) this.m.returns.fields.push(f);
    if (!this.m.returns.kinds.includes(kind)) this.m.returns.kinds.push(kind);
    if (fromOp != null && !http && ['CALL', 'READ', 'WRITE', 'SPAWN'].includes(this.ops[fromOp].k)) {
      return this.add({ k: 'RETURN', label: this.ops[fromOp].label, loc: loc(n), uses: [], from: fromOp, rkind: 'value', fields: this.ops[fromOp].rfields || [] });
    }
    return this.add({ k: 'RETURN', label: http ? `ctx.body = ${text(val, 50)}` : val ? text(val, 60) : 'undefined', loc: loc(n), uses: this.usesOf(val), fields, explicit: true, rkind: kind, http: http || undefined });
  }

  // ------------------------------------------------------------ calls
  walkNew(n) {
    for (const a of n.arguments || []) this.walk(a);
    const cid = entityOfExpr(n.expression);
    const base = { loc: loc(n), uses: (n.arguments || []).flatMap((a) => this.usesOf(a)), expr: text(n, 160), args: (n.arguments || []).map((a) => text(a, 80)) };
    if (cid) {
      const e = entities.get(cid);
      const init = findMethod(cid, 'constructor', false);
      if (init && !e.ar) return this.add({ ...base, k: 'CALL', label: `new ${e.name}`, target: init, conf: 'exact', constructs: cid });
      return this.add({ ...base, k: 'TRANSFORM', label: `new ${e.name}`, constructs: cid, model: e.ar ? cid : undefined });
    }
    const pkg = this.packageOf(ts.isPropertyAccessExpression(n.expression) ? this.rootIdent(n.expression) : n.expression);
    if (pkg) return this.external(base, pkg, `new ${text(n.expression, 40)}`);
    return null;
  }
  rootIdent(n) { while (ts.isPropertyAccessExpression(n) || ts.isCallExpression(n) || ts.isElementAccessExpression(n)) n = n.expression; return n; }
  packageOf(id) {
    if (!id || !ts.isIdentifier(id)) return null;
    const s = checker.getSymbolAtLocation(id);
    for (const d of s?.declarations || []) {
      let imp = d;
      while (imp && !ts.isImportDeclaration(imp)) imp = imp.parent;
      if (imp && ts.isStringLiteral(imp.moduleSpecifier)) {
        const spec = imp.moduleSpecifier.text;
        if (spec.startsWith('.') || spec.startsWith('@server') || spec.startsWith('~') || /^(@shared|plugins)\//.test(spec)) {
          // in-repo module: resolved by the checker when it exists
          const target = symOf(id);
          if (target?.declarations?.some((x) => texts.has(rel(x.getSourceFile().fileName)))) return null;
          if (spec.startsWith('.')) return null;
        }
        return spec;
      }
    }
    return null;
  }
  // let producer: Producer (imported from 'kafkajs') -> calls on producer reach that package, even when its typings are not installed
  packageOfType(id) {
    if (!id || !ts.isIdentifier(id)) return null;
    for (const d of checker.getSymbolAtLocation(id)?.declarations || []) {
      const t = ts.isVariableDeclaration(d) || ts.isParameter(d) || ts.isPropertyDeclaration(d) ? d.type : null;
      const names = [];
      const v = (x) => { if (ts.isTypeReferenceNode(x) && ts.isIdentifier(x.typeName)) names.push(x.typeName); ts.forEachChild(x, v); };
      if (t) v(t);
      for (const nm of names) { const p = this.packageOf(nm); if (p) return p; }
    }
    return null;
  }
  walkCall(n) {
    const callee = n.expression;
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : null;
    // transaction(async (t) => {...}) opens a REGION
    if (name === 'transaction' && n.arguments.some(isFn)) {
      const op = this.add({ k: 'REGION', label: 'transaction', region: 'transaction', loc: loc(n) });
      this.regions.push(['transaction', op]);
      const fn = n.arguments.find(isFn);
      this.walkFnBody(fn);
      this.regions.pop();
      return op;
    }
    if (ts.isPropertyAccessExpression(callee)) this.walk(callee.expression);
    const fnArgs = [];
    for (const a of n.arguments) { if (isFn(a)) fnArgs.push(a); else this.walk(a); }
    let op = this.classifyCall(n, name);
    for (const fn of fnArgs) {
      if (name && LOOP_METHODS.has(name) && ts.isPropertyAccessExpression(callee)) {
        if (op != null && op === this.ops.length - 1 && this.ops[op].k === 'CALL' && this.ops[op].unknown) { this.ops.pop(); op = null; }
        const names = fn.parameters.slice(0, 1).flatMap((p) => this.bindingNames(p.name));
        const d = this.add({ k: 'DECIDE', label: `for each ${names.join(', ')} in ${text(callee.expression, 40)}`, loc: loc(n), loop: true, uses: this.usesOf(callee.expression), cond: name, defs: names });
        for (const nm of names) this.varDef.set(nm, d);
        this.pushGuard(d, 'loop'); this.walkFnBody(fn); this.guards.pop();
        if (op == null) op = d;
      } else {
        // a closure handed over as the callee's undo / error / cancel path runs only sometimes
        let pname = null;
        try { const sd = checker.getResolvedSignature(n)?.declaration; const pi = n.arguments.indexOf(fn); pname = sd?.parameters?.[pi]?.name?.getText?.() || null; } catch { /* unresolved */ }
        const sometimes = pname && /^(undo|rollback|revert|on(Error|Fail|Failure|Cancel|Reject|Undo)|fallback|catch)/i.test(pname) ? pname : null;
        if (sometimes) this.sometimes = (this.sometimes || 0) + 1;
        if (op != null) this.pushGuard(op, sometimes ? `block (${sometimes})` : 'block');
        this.walkFnBody(fn);
        if (op != null) this.guards.pop();
        if (sometimes) this.sometimes--;
      }
    }
    return op;
  }
  walkFnBody(fn) {
    for (const p of fn.parameters) for (const nm of this.bindingNames(p.name)) this.varDef.set(nm, this.ops.length ? this.ops.length - 1 : 0);
    if (ts.isBlock(fn.body)) {
      // returns inside a callback are not returns of this method
      const save = this.addReturn;
      this.addReturn = (v, n2, from) => { if (v) this.walk(v); return from; };
      this.walkStmts(fn.body.statements);
      this.addReturn = save;
    } else this.walk(fn.body);
  }
  external(base, pkg, label) {
    if (BENIGN_PKGS.test(pkg)) return null;
    for (const [re, sys] of EXTERNAL_PKGS) if (re.test(pkg)) {
      if (sys === 'Queue' && /\.(add|addBulk)$/.test(label)) return this.add({ ...base, k: 'SPAWN', label, exec: 'job', async: 'add', payload: base.args || [], payload_uses: base.uses });
      return this.add({ ...base, k: 'CALL', label, external: sys, unknown: false, mail: sys === 'SMTP' || undefined });
    }
    return this.add({ ...base, k: 'CALL', label, opaque: pkg, name: label.split('.').pop() });
  }
  classifyCall(n, name) {
    const callee = n.expression;
    const recv = ts.isPropertyAccessExpression(callee) ? callee.expression : null;
    const args = n.arguments.filter((a) => !isFn(a));
    const uses = [...new Set([...(recv ? this.usesOf(recv) : []), ...args.flatMap((a) => this.usesOf(a))])];
    const base = { loc: loc(n), uses, expr: text(n, 160), recv: recv ? text(recv, 50) : undefined, args: args.length ? args.map((a) => text(a, 80)) : undefined };
    const objArg = args.find(ts.isObjectLiteralExpression);
    const kwKeys = objArg ? objArg.properties.map((p) => p.name?.getText()).filter(Boolean) : [];
    const kv = objArg ? Object.fromEntries(objArg.properties.filter(ts.isPropertyAssignment).map((p) => [p.name.getText(), text(p.initializer, 80)])) : undefined;
    const label = recv ? `${text(recv, 30)}.${name}` : name || text(callee, 40);

    if (callee.kind === ts.SyntaxKind.SuperKeyword) return this.add({ ...base, k: 'CALL', label: 'super', super: true, target: findMethod(entities.get(this.owner)?.superclass_id, 'constructor', false) || undefined });
    if (!recv && name === 'fetch') {
      const u = this.urlOf(n.arguments[0]);
      const mp = n.arguments[1] && ts.isObjectLiteralExpression(n.arguments[1]) ? n.arguments[1].properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === 'method') : null;
      const verb = mp && ts.isStringLiteralLike(mp.initializer) ? mp.initializer.text.toUpperCase() : 'GET';
      const path = u ? ('/' + u.split('?')[0].replace(/^\/+/, '')).replace(/\/+$/, '') || '/' : null;
      return this.add({ ...base, k: 'CALL', label: path ? `fetch ${verb} ${path}` : 'fetch', external: 'HTTP', unknown: false, http_verb: verb, http_path: path || undefined });
    }
    if (recv && /^(ctx|context|res|reply)$/.test(text(recv, 20)) && /^(redirect|render|json|send|sendStatus|attachment|status)$/.test(name)) {
      return this.add({ ...base, k: 'RETURN', label: `${text(recv, 20)}.${name} ${args[0] ? text(args[0], 40) : ''}`.trim(), http: true, rkind: 'http', fields: kwKeys });
    }
    if ((recv && /^(query|raw|\$queryRaw|\$executeRaw|\$queryRawUnsafe|\$executeRawUnsafe|execute|exec)$/.test(name) || /^\w*(Raw|Sql)Query$/i.test(name || '')) && args[0] && sqlOf(args[0])) {
      return this.sqlOp(base, sqlOf(args[0]), label);
    }
    if (ts.isTaggedTemplateExpression?.(n)) return null;

    // queue tasks: new XTask().schedule(props) / XTask.schedule(props)
    if (recv && /^(schedule|scheduleOptional|enqueue|dispatch|perform_later|performLater)$/.test(name)) {
      const t = this.typeOf(recv);
      const target = t ? findMethod(t.c, 'perform', false) : null;
      if (target || t && entities.get(t.c)?.lane === 'job') {
        return this.add({ ...base, k: 'SPAWN', label: `${entities.get(t.c).name}.${name}`, target: target || undefined, conf: 'exact', payload: args.map((a) => text(a, 40)), payload_uses: uses, async: name, exec: 'job' });
      }
    }
    // events: Event.schedule({ name: "documents.publish" }) / Event.create(...) / emitter.emit("x")
    if (recv && (/^Event$/.test(text(recv, 20)) && /^(create|schedule|createFromContext|add)$/.test(name) ||
        /^(emit|publish|broadcast|trigger)$/.test(name) && /emitter|events?|bus|pubsub|socket|io\b|channel|redis|hub/i.test(text(this.rootIdent(callee), 30)))) {
      const ev = objArg?.properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === 'name' && ts.isStringLiteralLike(p.initializer))?.initializer.text ||
        (args[0] && ts.isStringLiteralLike(args[0]) ? args[0].text : null) ||
        (args[1] && ts.isObjectLiteralExpression(args[1]) ? args[1].properties.find((p) => ts.isPropertyAssignment(p) && p.name.getText() === 'name' && ts.isStringLiteralLike(p.initializer))?.initializer.text : null);
      if (ev || /^(emit|publish)$/.test(name)) return this.add({ ...base, k: 'EMIT', label: `${name} ${ev || ''}`.trim(), event: ev || label, subscribers: ev && subscribers.get(ev) || undefined });
    }
    // Redux Toolkit: an action creator writes its slice (and every slice that listens for it); a thunk runs its payload function
    if (name && (sliceAction.size || thunkDecl.size)) {
      const d = declOf(ts.isPropertyAccessExpression(callee) ? callee.name : callee);
      const sa = d && sliceAction.get(d) || (recv && ts.isPropertyAccessExpression(recv) && recv.name.text === 'actions' ? (() => { const sd = declOf(recv.expression); return sd && ts.isVariableDeclaration(sd) && ts.isIdentifier(sd.name) ? { slice: `${modId(rel(sd.getSourceFile().fileName))}::${sd.name.text}`, reducer: name } : null; })() : null);
      if (sa && entities.has(sa.slice)) {
        const first = this.storeWrite(base, sa.slice, sa.reducer);
        for (const h of (d && handledBy.get(d)) || []) if (h.slice !== sa.slice) this.storeWrite(base, h.slice, sa.reducer);
        return first;
      }
      const th = d && thunkDecl.get(d);
      if (th) return this.add({ ...base, k: 'CALL', label: `${name} (thunk)`, target: th, conf: 'exact' });
      // a function picked into a variable: const loadAction = useMemo(() => readonly ? initialReadOnlyLoad : initialLoad) -> calls one of them
      if (d && ts.isVariableDeclaration(d) && d.initializer && !isFn(d.initializer) && ts.isIdentifier(callee)) {
        const picks = [];
        const v = (x) => { if (ts.isIdentifier(x) && x !== d.name) { const xd = declOf(x); const t = xd && (thunkDecl.get(xd) || declId.get(xd) || (xd.initializer && declId.get(xd.initializer))); if (t && !picks.includes(t)) picks.push(t); } ts.forEachChild(x, v); };
        v(d.initializer);
        if (picks.length && picks.length <= 6) {
          const first = this.add({ ...base, k: 'CALL', label: `${name} (${picks.length > 1 ? `one of ${picks.length}` : 'held in a variable'})`, target: picks[0], conf: picks.length > 1 ? 'prop' : 'exact', picks: picks.length > 1 ? picks : undefined });
          for (const t of picks.slice(1)) this.add({ ...base, k: 'CALL', label: `${name} (one of ${picks.length})`, target: t, conf: 'prop' });
          return first;
        }
      }
    }
    // useSelector(getCards) / useAppSelector((state) => state.cards.current): this component reads that slice
    if (/^use(App)?Selector$/.test(name || '') && n.arguments[0] && UI.stores?.length) {
      const a = n.arguments[0];
      let slice = null;
      if (isFn(a)) { const m = /^\s*\(?\s*(\w+)[^=]*=>\s*\1\.(\w+)/.exec(a.getText()); if (m) slice = UI.stores.find((id) => entities.get(id).store.slice === m[2]); }
      else { const d = declOf(ts.isCallExpression(a) ? a.expression : a); const f = d && rel(d.getSourceFile().fileName); slice = f && UI.stores.find((id) => entities.get(id).files[0] === f); }
      if (slice) { const e = entities.get(slice); return this.add({ ...base, k: 'READ', label: `select ${e.name}${isFn(a) ? '' : '.' + text(a, 40)}`, model: slice, table: e.table, query: 'select', conf: isFn(a) ? 'exact' : 'convention', store: e.store.kind }); }
    }
    // browser: navigation, storage, sockets
    if (recv && /^(push|replace|goBack|goForward|go)$/.test(name) && /(^|\.)history$/i.test(text(recv, 40))) return this.add({ ...base, k: 'CALL', label: `navigate ${args[0] ? this.urlOf(args[0]) ?? text(args[0], 60) : name}`, external: 'Navigation', unknown: false });
    if (recv && /^(window\.)?(localStorage|sessionStorage)$/.test(text(recv, 40))) {
      if (!/^(setItem|removeItem|clear)$/.test(name)) return null;
      return this.add({ ...base, k: 'CALL', label: `${text(recv, 40).replace(/^window\./, '')}.${name} ${args[0] ? text(args[0], 40) : ''}`.trim(), external: 'Browser storage', unknown: false });
    }
    if (recv && name === 'send' && (/\b(ws|socket|webSocket)\b/i.test(text(recv, 40)) || /WebSocket/.test((() => { try { return checker.typeToString(checker.getTypeAtLocation(recv)); } catch { return ''; } })()))) {
      return this.add({ ...base, k: 'CALL', label: `${text(recv, 30)}.send`, external: 'WebSocket', unknown: false });
    }
    // props.addCard(...) inside a component: the functions its parents pass for that prop
    {
      let pd = null;
      try { pd = checker.getResolvedSignature(n)?.declaration; } catch { /* unresolved */ }
      const ps = pd && (ts.isPropertySignature(pd) ? pd : pd.parent && ts.isPropertySignature(pd.parent) ? pd.parent : null);
      const ts2 = ps && propTargets(ps).filter((t) => t !== this.m.id);
      if (ts2?.length) {
        const first = this.add({ ...base, k: 'CALL', label: `${label} (prop)`, target: ts2[0], conf: ts2.length > 1 ? 'prop' : 'exact', prop: ts2.length });
        for (const t of ts2.slice(1, 8)) this.add({ ...base, k: 'CALL', label: `${label} (prop)`, target: t, conf: 'prop', prop: ts2.length });
        return first;
      }
    }
    // resolved by the type checker
    let decl = null;
    try { decl = checker.getResolvedSignature(n)?.declaration; } catch { /* checker gave up */ }
    const tid = decl && (declId.get(decl) || (decl.parent && ts.isPropertyDeclaration(decl.parent) ? null : null));
    const rtype = recv ? this.typeOf(recv) : null;
    if (tid && !(rtype && entities.get(rtype.c)?.ar && (SEQ_STATIC_WRITE[name] || SEQ_INSTANCE[name] !== undefined || SEQ_STATIC_READ.has(name)) && !methods.get(tid).owner.startsWith(rtype.c))) {
      const m = methods.get(tid);
      return this.add({ ...base, k: 'CALL', label, target: tid, conf: 'exact', rfields: m.returns.fields });
    }
    // the checker could not resolve it (generic `this`, mixins), but the receiver's class defines it
    const own = rtype && name ? findMethod(rtype.c, name, rtype.cls ? true : null) : null;
    if (own) return this.add({ ...base, k: 'CALL', label, target: own, conf: rtype.conf === 'exact' ? 'default' : rtype.conf, rfields: methods.get(own).returns.fields });
    // persistence on a typed model receiver
    if (rtype && entities.get(rtype.c)?.ar) {
      const e = entities.get(rtype.c);
      if (rtype.cls && name === 'build') return this.add({ ...base, k: 'TRANSFORM', label: `${e.name}.build`, constructs: rtype.c, model: rtype.c, kv });
      if (rtype.cls) {
        if (SEQ_STATIC_WRITE[name]) {
          const st = SEQ_STATIC_WRITE[name];
          return this.add({ ...base, k: 'WRITE', label: `${e.name}.${name}`, model: rtype.c, table: e.table, persist: name, sem: { lifecycle: st, callbacks: st.length > 0, transaction: false, bulk: !st.length },
            attrs: kwKeys, kv, conf: rtype.conf, bulk: !st.length || name === 'bulkCreate', lifecycle_events: lifecycleEvents(st) });
        }
        if (SEQ_STATIC_READ.has(name)) return this.add({ ...base, k: 'READ', label: `${e.name}.${name}`, model: rtype.c, table: e.table, query: name, conf: rtype.conf, lazy: false });
      } else if (!rtype.coll && name in SEQ_INSTANCE) {
        const st = SEQ_INSTANCE[name];
        if (name === 'reload') return this.add({ ...base, k: 'READ', label: `${e.name}#reload`, model: rtype.c, table: e.table, query: 'reload', conf: rtype.conf });
        if (st) return this.add({ ...base, k: 'WRITE', label: `${e.name}#${name}`, model: rtype.c, table: e.table, persist: name, sem: { lifecycle: st, callbacks: st.length > 0, transaction: true },
          attrs: kwKeys, kv, conf: rtype.conf, lifecycle_events: lifecycleEvents(st) });
        if (name === 'set') return this.add({ ...base, k: 'WRITE', label: `${e.name}#set`, model: rtype.c, table: e.table, attrs: kwKeys, kv, dirty: true, conf: rtype.conf });
        return null;
      }
    }
    // Prisma: prisma.user.findMany(...), tx.user.deleteMany(...) inside a transaction
    if (recv && ts.isPropertyAccessExpression(recv) && (/prisma|db|client/i.test(text(recv.expression, 20)) || prismaModels.has(recv.name.text)) && (PRISMA_WRITE.has(name) || PRISMA_READ.has(name))) {
      const model = recv.name.text;
      if (PRISMA_WRITE.has(name)) return this.add({ ...base, k: 'WRITE', label: `${model}.${name}`, model: prismaModels.get(model) || null, table: model, persist: name, attrs: kwKeys, conf: 'convention', bulk: /Many$/.test(name) });
      return this.add({ ...base, k: 'READ', label: `${model}.${name}`, model: prismaModels.get(model) || null, table: model, query: name, conf: 'convention' });
    }
    // packages outside the repository
    const root = this.rootIdent(callee);
    const pkg = this.packageOf(root) || (recv && this.packageOfType(root));
    if (pkg) return this.external(base, pkg, label);
    if (rtype) {
      if (BENIGN_METHODS.has(name)) return null;
      return this.add({ ...base, k: 'CALL', label, unknown: true, name, recv_type: rtype.c, conf: rtype.conf });
    }
    if (!recv && name && (/^(require|parseInt|parseFloat|String|Number|Boolean|Array|Object|Symbol|BigInt|isNaN|setTimeout|clearTimeout|setInterval|structuredClone|encodeURIComponent|decodeURIComponent)$/.test(name))) return null;
    if (recv && (BENIGN_METHODS.has(name) || /^(Logger|logger|console|Math|JSON|Object|Array|Promise|Date|Number|String|Reflect|Buffer|Metrics|tracer)$/.test(text(root, 20)))) return null;
    if (recv && /^(save|update|destroy|create|bulkCreate|upsert|findOne|findAll|findByPk|count)$/.test(name) && decl == null) {
      const w = /^(save|update|destroy|create|bulkCreate|upsert)$/.test(name);
      return this.add({ ...base, k: w ? 'WRITE' : 'READ', label, model: null, persist: w ? name : undefined, query: w ? undefined : name, attrs: kwKeys, conf: 'untyped', unknown: true });
    }
    if (decl && !tid) { // resolved, but to something we do not index (library typings, interfaces): opaque but known
      const f = decl.getSourceFile().fileName;
      if (!texts.has(rel(f))) return BENIGN_METHODS.has(name) ? null : this.add({ ...base, k: 'CALL', label, opaque: 'lib', name });
      return this.add({ ...base, k: 'CALL', label, unknown: true, name, interface: true });
    }
    return this.add({ ...base, k: 'CALL', label, unknown: true, name: name || label, framework: false });
  }
  storeWrite(base, slice, reducer) {
    const e = entities.get(slice);
    const w = /^(remove|delete|clear|reset|unset)/i.test(reducer) ? 'delete' : /^(add|create|insert|push|append)/i.test(reducer) ? 'create' : 'update';
    return this.add({ ...base, k: 'WRITE', label: `${e.name}.${reducer}`, model: slice, table: e.table, persist: w, reducer, conf: 'exact', store: e.store?.kind });
  }
  // a URL as written: `${base}/api/v2/boards/${boardId}` -> /api/v2/boards/:boardId (base URLs drop out, helpers that return a path are followed)
  urlOf(n, depth = 0) {
    n = this.unwrap(n);
    if (!n || depth > 5) return null;
    const isBase = (x) => /base_?ur[il]|baseURL|origin|host/i.test(text(x, 60));
    if (ts.isStringLiteralLike(n)) return n.text;
    if (ts.isTemplateExpression(n)) return n.head.text + n.templateSpans.map((sp) => (this.urlOf(sp.expression, depth + 1) ?? `:${text(sp.expression, 20)}`) + sp.literal.text).join('');
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken) return (this.urlOf(n.left, depth + 1) ?? '') + (this.urlOf(n.right, depth + 1) ?? '');
    if (isBase(n)) return '';
    if (ts.isIdentifier(n)) { const d = declOf(n); if (d && ts.isVariableDeclaration(d) && d.initializer && !isFn(d.initializer)) { const u = this.urlOf(d.initializer, depth + 1); if (u != null) return u; } return `:${n.text}`; }
    if (ts.isCallExpression(n)) {
      const nm = calleeName(n.expression);
      if (/^(encodeURIComponent|encodeURI|String)$/.test(nm || '') && n.arguments[0]) return this.urlOf(n.arguments[0], depth + 1);
      const d = declOf(ts.isPropertyAccessExpression(n.expression) ? n.expression.name : n.expression);
      const body = d && d.body;
      if (body) { const ret = ts.isBlock(body) ? body.statements.find(ts.isReturnStatement)?.expression : body; const u = ret && this.urlOf(ret, depth + 1); if (u != null) return u; }
      return `:${nm || 'x'}`;
    }
    if (ts.isPropertyAccessExpression(n)) return `:${n.name.text}`;
    if (ts.isConditionalExpression(n)) return this.urlOf(n.whenTrue, depth + 1);
    return null;
  }
  sqlOp(base, sql, label) {
    const q = parseSQL(sql);
    if (!q) return this.add({ ...base, k: 'CALL', label, external: 'Database', unknown: false, sql: sql.slice(0, 200) });
    const model = q.table && [...entities.values()].find((e) => e.table === q.table)?.id;
    if (q.write) return this.add({ ...base, k: 'WRITE', label: `${q.verb} ${q.table}`, model, table: q.table, persist: q.verb.toLowerCase(), attrs: q.cols, bulk: true, sql: sql.slice(0, 200), conf: 'sql' });
    return this.add({ ...base, k: 'READ', label: `${q.verb} ${q.table}`, model, table: q.table, query: 'sql', sql: sql.slice(0, 200), conf: 'sql', joins: q.joins.length ? q.joins : undefined });
  }
  typeOf(n) {
    const s = staticSide(n);
    if (s) return s;
    return typeOfNode(n) || (ts.isIdentifier(n) ? this.vars.get(n.text) || null : null);
  }
}

for (const m of methods.values()) {
  try { new MethodCompiler(m).compile(); } catch (err) { m.ops.push({ k: 'UNKNOWN', label: `indexer error: ${err.message}`.slice(0, 120), i: m.ops.length, loc: m.loc }); delete m._node; m.effects ||= {}; m.sig ||= 'error'; }
}

// a thunk's result lands in every slice that handles thunk.fulfilled (extraReducers)
for (const [d, mid] of thunkDecl) {
  const m = methods.get(mid);
  for (const h of handledBy.get(d) || []) {
    if (h.phase !== 'fulfilled') continue;
    const e = entities.get(h.slice);
    if (!e) continue;
    const i = m.ops.length;
    m.ops.push({ k: 'WRITE', i, label: `${e.name} ← ${m.name} result`, model: h.slice, table: e.table, persist: 'update', reducer: `${m.name}.fulfilled`, conf: 'exact', store: e.store?.kind, loc: m.loc });
    (m.effects.writes ||= []).push(i);
  }
}
// ---------------------------------------------------------------- output
for (const e of entities.values()) for (const k of Object.keys(e)) if (k.startsWith('_')) delete e[k];
for (const m of methods.values()) { delete m._node; for (const p of m.params) delete p._node; }
const out = { ir_version: IR_VERSION, lang: 'typescript', root: ROOT, rev: REV || null, entities: [...entities.values()], methods: [...methods.values()], tables, files: filesOut, tests, ui: UI.screens.length || UI.stores ? UI : undefined };
out.stats = { files: Object.keys(filesOut).length, entities: entities.size, methods: methods.size, ops: [...methods.values()].reduce((s, m) => s + m.ops.length, 0), ms: Date.now() - t0 };
process.stdout.write(JSON.stringify(out));
