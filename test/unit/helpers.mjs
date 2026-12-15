// Build tiny git repos with two revisions and index them through the real pipeline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Idx } from '../../server/server.js';
import { semanticDiff } from '../../server/diff.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function repoWith(revs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spx-'));
  const git = (...a) => execFileSync('git', ['-C', dir, ...a], { stdio: 'pipe' }).toString().trim();
  git('init', '-q', '-b', 'main');
  const shas = [];
  for (const files of revs) {
    for (const [p, body] of Object.entries(files)) {
      const f = path.join(dir, p);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      if (body === null) fs.rmSync(f, { force: true }); else fs.writeFileSync(f, body);
    }
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', `rev${shas.length}`, '--allow-empty');
    shas.push(git('rev-parse', 'HEAD'));
  }
  const index = (sha) => new Idx('t', sha, JSON.parse(execFileSync('ruby', [path.join(ROOT, 'indexer/index.rb'), dir, sha], { maxBuffer: 1 << 28 }).toString()));
  const diff = (i = 0, j = 1) => {
    const a = index(shas[i]), b = index(shas[j]);
    const files = git('diff', '--name-only', shas[i], shas[j]).split('\n').filter(Boolean);
    return { d: semanticDiff(a, b, files), a, b };
  };
  return { dir, shas, index, diff };
}

export const SCHEMA = `ActiveRecord::Schema[7.1].define(version: 1) do
  create_table "orders" do |t|
    t.string "status"
    t.integer "total_cents"
  end
end
`;
export const BASE = {
  'db/schema.rb': SCHEMA,
  'app/models/application_record.rb': 'class ApplicationRecord < ActiveRecord::Base\nend\n',
  'app/models/order.rb': 'class Order < ApplicationRecord\n  before_save :touch_up\n  def touch_up; end\nend\n',
};
export const changesOf = (d, id) => (d.methods[id]?.changes || []);
