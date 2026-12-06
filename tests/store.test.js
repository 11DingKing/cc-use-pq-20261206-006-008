import assert from 'node:assert/strict';
import test from 'node:test';
import { NORTH, SOUTH } from '../samples/shop.js';
import { instructionHash, issueReceipt } from '../src/distribution/protocol.js';
import { setup, failure } from './support.js';

test('opening protocol is fail closed until each participant declares the actual bootstrap price', (t) => {
  const ctx = setup(t);
  assert.throws(() => ctx.quote('bread'), failure('price_unconfirmed', 409, {
    revision: 0, sku: 'bread', holds: [
      { terminal: 'till', status: 'showing_unconfirmed' },
      { terminal: 'bread-a', status: 'showing_unconfirmed' },
      { terminal: 'bread-b', status: 'showing_unconfirmed' },
    ],
  }));
  ctx.sync('till');
  ctx.sync('tea-a');
  const tea = ctx.quote('tea');
  assert.equal(tea.cents, 450);
  assert.equal(tea.proof.length, 2);
  assert.deepEqual(tea.proof.map(({ terminal }) => terminal), ['till', 'tea-a']);
  ctx.sync('bread-a');
  assert.throws(() => ctx.quote('bread'), failure('price_unconfirmed', 409, {
    revision: 0, sku: 'bread', holds: [{ terminal: 'bread-b', status: 'showing_unconfirmed' }],
  }));
  ctx.sync('bread-b');
  assert.equal(ctx.quote('bread').cents, 680);
  assert.throws(() => ctx.quote('tea', 'tea-a'), failure('checkout_scope', 403));
  assert.throws(() => ctx.quote('sample'), failure('checkout_scope', 403));
});

test('full staging barrier protects the authorized release and unrelated prices during partial switch', (t) => {
  const ctx = setup(t);
  ctx.all();
  const plan = ctx.issue('bread', 810);
  assert.equal(plan.base, 0);
  assert.deepEqual(plan.changed, ['bread']);
  assert.equal(ctx.quote('bread').cents, 680);
  ctx.sync('bread-a');
  ctx.sync('bread-b');
  ctx.sync('tea-a');
  assert.throws(() => ctx.action(plan), failure('terminals_not_prepared', 409, { waiting: ['till'] }));
  assert.equal(ctx.device('bread-a').display().revision, 0);
  ctx.sync('till');
  const decided = ctx.action(plan);
  assert.equal(decided.release.state, 'active');
  assert.deepEqual(ctx.action(plan), { ...decided, repeated: true });
  assert.equal(ctx.inspect(NORTH, 0).state, 'retired');

  assert.throws(() => ctx.quote('bread'), failure('price_unconfirmed', 409, {
    revision: 1, sku: 'bread', holds: ['till', 'bread-a', 'bread-b']
      .map((terminal) => ({ terminal, status: 'other_price', revision: 0 })),
  }));
  const tea = ctx.quote('tea');
  assert.equal(tea.revision, 1);
  assert.deepEqual(tea.proof.map(({ revision }) => revision), [0, 0]);
  ctx.sync('bread-a');
  ctx.sync('till');
  assert.throws(() => ctx.quote('bread'), failure('price_unconfirmed', 409, {
    revision: 1, sku: 'bread', holds: [{ terminal: 'bread-b', status: 'other_price', revision: 0 }],
  }));
  ctx.sync('bread-b');
  assert.equal(ctx.quote('bread').cents, 810);
  assert.equal(ctx.device('till').display().entries.find(({ sku }) => sku === 'bread').cents, 810);
  assert.equal(ctx.inspect(SOUTH).active.revision, 0);
});

test('fault after preparing revokes both readiness and price coverage until fresh evidence', (t) => {
  const ctx = setup(t);
  ctx.all();
  const plan = ctx.issue('bread', 720);
  ctx.all();
  const failed = ctx.device('bread-a').fault();
  ctx.flush('bread-a');
  assert.equal(failed.body.revision, 0);
  assert.equal(ctx.device('bread-a').display(), null);
  assert.deepEqual(ctx.inspect().pending.waiting, ['bread-a']);
  assert.throws(() => ctx.action(plan), failure('terminals_not_prepared', 409, { waiting: ['bread-a'] }));
  assert.throws(() => ctx.quote('bread'), failure('price_unconfirmed', 409, {
    revision: 0, sku: 'bread', holds: [{ terminal: 'bread-a', status: 'fault_reported' }],
  }));
  assert.equal(ctx.quote('tea').cents, 450);
  ctx.reconnect('bread-a');
  ctx.restart();
  ctx.sync('bread-a');
  assert.equal(ctx.quote('bread').cents, 680);
  assert.equal(ctx.action(plan).release.state, 'active');
  assert.throws(() => ctx.quote('bread'), failure('price_unconfirmed', 409));
  ctx.all();
  assert.equal(ctx.quote('bread').cents, 720);
});

test('re-entering a previous nominal amount cannot use two-generation-old shown evidence', (t) => {
  const ctx = setup(t);
  ctx.all();
  const first = ctx.issue('bread', 810);
  ctx.all();
  ctx.action(first);
  for (const id of ctx.ids.filter((name) => name !== 'bread-a')) ctx.sync(id);

  const id = 'bread-a';
  const auth = ctx.auth('north/' + id);
  const lost = ctx.device(id).apply(ctx.hub.packets(auth, NORTH, id).current[1]);
  assert.equal(lost.body.kind, 'shown');
  assert.equal(ctx.device(id).display().entries[0].cents, 810);
  ctx.device(id).markDelivered(lost.body.seq);
  const second = ctx.issue('bread', 680, 'change-return');
  ctx.device(id).apply(ctx.hub.packets(auth, NORTH, id).next);
  ctx.flush(id);
  for (const name of ctx.ids.filter((terminal) => terminal !== id)) ctx.sync(name);
  ctx.action(second, 'activate', 'second-decision');
  for (const name of ctx.ids.filter((terminal) => terminal !== id)) ctx.sync(name);
  assert.throws(() => ctx.quote('bread'), failure('price_unconfirmed', 409, {
    revision: 2, sku: 'bread',
    holds: [{ terminal: 'bread-a', status: 'display_too_old', revision: 0 }],
  }));
  assert.equal(ctx.device(id).display().entries[0].cents, 810);
  ctx.sync(id);
  assert.equal(ctx.quote('bread').cents, 680);
});

test('terminal receipts cannot bypass authorization or force acceptance of an unseen local package', (t) => {
  const ctx = setup(t);
  ctx.all();
  const chosen = ctx.issue('tea', 499);
  const id = 'tea-a';
  const auth = ctx.auth('north/' + id);
  const inbox = ctx.hub.packets(auth, NORTH, id);
  const maybe = inbox.next.body;
  const seq = ctx.hub.inspect(ctx.auth('auditor'), NORTH).terminals.find(({ terminal }) => terminal === id).confirmedSequence + 1;
  const premature = issueReceipt(ctx.key('north/' + id).privateKey, {
    v: 1, kind: 'shown', store: NORTH, terminal: id, revision: chosen.revision,
    seq, prepareHash: instructionHash(maybe),
  });
  assert.throws(() => ctx.hub.ingest(auth, NORTH, id, premature), failure('switch_not_authorized', 409));
  assert.deepEqual(ctx.hub.inspect(ctx.auth('auditor'), NORTH, 1).prepared, []);
  ctx.all();
  ctx.action(chosen);
  ctx.device(id).fault();
  ctx.flush(id);
  const forgedPreparation = issueReceipt(ctx.key('north/' + id).privateKey, {
    ...premature.body, seq: seq + 4,
  });
  assert.throws(() => ctx.hub.ingest(auth, NORTH, id, forgedPreparation), failure('preparation_missing', 409));
  ctx.sync(id);
  ctx.sync('till');
  assert.equal(ctx.quote('tea').cents, 499);
});

test('abort persists a final decision, preserves the active price and allocates a fresh later generation', (t) => {
  const ctx = setup(t);
  ctx.all();
  const abandoned = ctx.issue('tea', 399);
  const id = 'tea-a';
  const packets = ctx.hub.packets(ctx.auth('north/' + id), NORTH, id);
  ctx.device(id).apply(packets.next);
  const closing = ctx.action(abandoned, 'abort');
  assert.equal(closing.release.state, 'aborted');
  assert.throws(() => ctx.action(abandoned), failure('decision_final', 409));
  ctx.restart();
  const pending = ctx.device(id).pendingReceipts()[0];
  assert.throws(() => ctx.hub.ingest(ctx.auth('north/' + id), NORTH, id, pending),
    failure('receipt_release_gone', 409));
  ctx.device(id).markDelivered(pending.body.seq);
  assert.equal(ctx.quote('tea').cents, 450);
  const next = ctx.issue('tea', 400, 'change2');
  assert.deepEqual([next.revision, next.base], [2, 0]);
  ctx.all();
  ctx.action(next, 'activate', 'decision2');
  ctx.all();
  assert.equal(ctx.quote('tea').cents, 400);
  assert.equal(ctx.inspect(NORTH, 1).state, 'aborted');
  assert.equal(ctx.inspect(NORTH, 0).state, 'retired');
});

test('canonical request IDs, stale base and scope prevent conflicting or vacuous plans', (t) => {
  const ctx = setup(t);
  const auth = ctx.auth('planner');
  const initial = {
    requestId: 'price-bundle', base: 0, changes: [{ sku: 'tea', cents: 415 }, { sku: 'bread', cents: 700 }],
  };
  const creation = ctx.hub.propose(auth, NORTH, initial);
  const restart = ctx.hub.propose(auth, NORTH, { ...initial, changes: initial.changes.toReversed() });
  assert.deepEqual(restart, { ...creation, repeated: true });
  assert.throws(() => ctx.hub.propose(auth, NORTH, { ...initial, changes: [{ sku: 'tea', cents: 400 }] }),
    failure('plan_request_conflict', 409));
  assert.throws(() => ctx.hub.propose(auth, NORTH, { ...initial, requestId: 'other' }), failure('pending_exists', 409));
  assert.throws(() => ctx.hub.propose(ctx.auth('controller'), NORTH, initial), failure('operator_scope', 403));
  assert.throws(() => ctx.action({ ...creation.release, releaseHash: '0'.repeat(64) }), failure('release_hash_changed', 409));
  assert.throws(() => ctx.hub.propose(auth, SOUTH, {
    requestId: 'other-store', base: 0, changes: [{ sku: 'coffee', cents: 200 }],
  }), failure('unknown_sku', 422));
  assert.throws(() => ctx.hub.propose(auth, SOUTH, {
    requestId: 'unchanged', base: 0, changes: [{ sku: 'tea', cents: 450 }],
  }), failure('unchanged_prices', 422));
  ctx.all();
  ctx.action(creation.release);
  assert.throws(() => ctx.hub.propose(auth, NORTH, { ...initial, requestId: 'stale' }), failure('base_changed', 409));
});

test('audit trail pages and release history keep aborted and retired records addressable', (t) => {
  const ctx = setup(t);
  ctx.all();
  const first = ctx.issue('bread', 590);
  ctx.action(first, 'abort');
  const second = ctx.issue('tea', 490, 'second');
  ctx.all();
  ctx.advance(33);
  ctx.action(second, 'activate', 'new');
  const auth = ctx.auth('auditor');
  const page = ctx.hub.releases(auth, NORTH, -1, 2);
  assert.deepEqual(page.releases.map(({ revision, decision }) => [revision, decision]), [[0, null], [1, 'abort']]);
  assert.equal(page.nextCursor, 1);
  const tail = ctx.hub.releases(auth, NORTH, page.nextCursor, 2);
  assert.deepEqual(tail.releases.map(({ revision, decision }) => [revision, decision]), [[2, 'activate']]);
  assert.equal(tail.nextCursor, null);
  const events = ctx.hub.events(auth, NORTH, 0, 1);
  assert.equal(events.events[0].type, 'store_initialized');
  assert.equal(events.nextCursor, events.events[0].serial);
  const remaining = ctx.hub.events(auth, NORTH, events.nextCursor, 100);
  assert.equal(remaining.nextCursor, null);
  assert.deepEqual(remaining.events.filter(({ type }) => type.startsWith('release_'))
    .map(({ type }) => type), ['release_proposed', 'release_aborted', 'release_proposed', 'release_authorized']);
  assert.throws(() => ctx.hub.releases(ctx.auth('south-auditor'), NORTH, -1, 10), failure('operator_scope', 403));
});
