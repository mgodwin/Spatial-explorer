// Regression tests for semantic-diff blind spots found in review.
import test from 'node:test';
import assert from 'node:assert/strict';
import { repoWith, BASE, changesOf } from './helpers.mjs';

const svc = (body) => ({ ...BASE, 'app/services/checkout.rb': `class Checkout\n${body}\nend\n` });

test('changed arguments to the same call are a semantic change', () => {
  const r = repoWith([
    svc('  def call(order)\n    Gateway.new.charge(order.total_cents)\n  end'),
    svc('  def call(order)\n    Gateway.new.charge(order.total_cents * 2)\n  end'),
  ]);
  const ch = changesOf(r.diff().d, 'Checkout#call');
  assert.ok(ch.some((c) => c.what === 'changed arguments' && /\* 2/.test(c.after)), JSON.stringify(ch));
});

test('changed value written to the same attribute is reported', () => {
  const r = repoWith([
    svc('  def call(order)\n    order.update!(status: "paid")\n  end'),
    svc('  def call(order)\n    order.update!(status: "refunded")\n  end'),
  ]);
  const ch = changesOf(r.diff().d, 'Checkout#call');
  const c = ch.find((x) => x.cat === 'db' && x.what === 'changed written value');
  assert.ok(c, JSON.stringify(ch));
  assert.match(c.before, /paid/);
  assert.match(c.after, /refunded/);
});

test('helper summaries are complete and order-independent on cyclic call graphs', () => {
  const r = repoWith([{
    ...BASE,
    'app/services/cyc.rb': `class Cyc
  def a
    b
    Order.where(status: "x").update_all(status: "y")
  end
  def b
    a if rand > 0.5
    NotifyJob.perform_later(1)
  end
end
class NotifyJob < ActiveJob::Base
  def perform(x); end
end
`,
  }]);
  const i1 = r.index(r.shas[0]);
  const sb1 = i1.summary('Cyc#b');
  const sa1 = i1.summary('Cyc#a');
  const i2 = r.index(r.shas[0]);
  const sa2 = i2.summary('Cyc#a');
  const sb2 = i2.summary('Cyc#b');
  // a reaches b's spawn; b reaches a's write, whichever is computed first
  for (const [sa, sb] of [[sa1, sb1], [sa2, sb2]]) {
    assert.ok(sa.spawns.some((x) => /NotifyJob/.test(x.target || x.label)), 'a should include b\'s spawn');
    assert.ok(sb.writes.some((x) => x.persist === 'update_all'), 'b should include a\'s write');
  }
});
