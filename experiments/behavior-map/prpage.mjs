// Joins prdiff.mjs output (computed) with Claude's notes for the same PR into the page's pr-<n>.json.
// Usage: node experiments/behavior-map/prpage.mjs diff.json notes.json out.json
import fs from 'node:fs';
const [, , diffF, notesF, outF] = process.argv;
const d = JSON.parse(fs.readFileSync(diffF, 'utf8')), n = JSON.parse(fs.readFileSync(notesF, 'utf8'));
const { migrations: migrationsInfo, ...notes } = n;
fs.writeFileSync(outF, JSON.stringify({ ...d, ...notes, migrations: d.migrations.map((m) => ({ file: m.file })), migrationsInfo }));
