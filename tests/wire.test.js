import assert from 'node:assert/strict';
import { createHash, verify } from 'node:crypto';
import test from 'node:test';
import { readRegistry } from '../src/catalog/registry.js';
import { instructionHash, issueInstruction, issueReceipt, readInstruction, readReceipt } from '../src/distribution/protocol.js';
import { parseJson } from '../src/security/input.js';
import { NORTH, SOUTH } from '../samples/shop.js';
import { failure, setup } from './support.js';

test('downloaded instruction is reproducible and scoped to the receiving terminal and store', (t) => {
  const ctx = setup(t);
  const inbox = ctx.hub.packets(ctx.auth('north/bread-a'), NORTH, 'bread-a');
  const prepare = inbox.current[0];
  const digest = instructionHash(prepare.body);
  const direct = '{"currency":"CNY","entries":[{"cents":680,"sku":"bread"}],"kind":"prepare","releaseHash":"' +
    prepare.body.releaseHash + '","revision":0,"store":"north","terminal":"bread-a","v":1}';
  const bytes = Buffer.from('shelf-price:instruction:v1\n' + direct, 'utf8');
  assert.equal(createHash('sha256').update(bytes).digest('hex'), digest);
  assert.ok(verify(null, bytes, ctx.issuer.publicKey, Buffer.from(prepare.signature, 'base64url')));
  assert.equal(inbox.current[1].body.prepareHash, digest);
  assert.deepEqual(prepare.body.entries, [{ cents: 680, sku: 'bread' }]);

  const reordered = { body: Object.fromEntries(Object.entries(prepare.body).reverse()), signature: prepare.signature };
  assert.equal(readInstruction(ctx.issuer.publicKey, reordered).hash, digest);
  assert.throws(() => ctx.device('bread-a', SOUTH).apply(prepare), failure('instruction_scope', 403));
  assert.throws(() => ctx.device('tea-a').apply(prepare), failure('instruction_scope', 403));
  assert.throws(() => ctx.hub.packets(ctx.auth('north/bread-a'), SOUTH, 'bread-a'), failure('terminal_scope', 403));
  assert.throws(() => ctx.hub.packets(ctx.auth('north/bread-a'), NORTH, 'bread-b'), failure('terminal_scope', 403));
  assert.throws(() => ctx.hub.packets(ctx.auth('planner'), NORTH, 'bread-a'), failure('terminal_scope', 403));
});

test('device rejects modified frames, unprepared controls, and unexpected generation contents', (t) => {
  const ctx = setup(t);
  const device = ctx.device('till');
  const { current: [prepare, change] } = ctx.hub.packets(ctx.auth('north/till'), NORTH, 'till');
  const altered = structuredClone(prepare);
  altered.body.entries[0].cents++;
  assert.throws(() => device.apply(altered), failure('signature_invalid', 401));
  assert.throws(() => device.apply(change), failure('package_not_staged', 409));
  assert.equal(device.display(), null);
  assert.deepEqual(device.pendingReceipts(), []);

  const staged = device.apply(prepare);
  assert.deepEqual(device.apply(prepare), null);
  assert.equal(staged.body.kind, 'prepared');
  assert.equal(staged.body.seq, 1);
  assert.equal(staged.body.prepareHash, instructionHash(prepare.body));
  assert.equal(device.display(), null);
  const signedCollision = issueInstruction(ctx.issuer.privateKey, altered.body);
  assert.throws(() => device.apply(signedCollision), failure('preparation_collision', 409));
  const wrongSwitch = issueInstruction(ctx.issuer.privateKey, { ...change.body, prepareHash: '4'.repeat(64) });
  assert.throws(() => device.apply(wrongSwitch), failure('package_not_staged', 409));
  assert.equal(device.apply(change).body.seq, 2);
  assert.equal(device.apply(change), null);
  assert.deepEqual(device.display().entries, [{ sku: 'bread', cents: 680 }, { sku: 'tea', cents: 450 }]);
});

test('receipt signatures are verified for the actual bearer, address, package and sequence before durable admission', (t) => {
  const ctx = setup(t);
  const auth = ctx.auth('north/bread-a');
  const catalog = ctx.hub.packets(auth, NORTH, 'bread-a');
  const packet = ctx.device('bread-a').apply(catalog.current[0]);
  const wrongAddress = issueReceipt(ctx.key('north/bread-a').privateKey, { ...packet.body, terminal: 'bread-b' });
  assert.throws(() => ctx.hub.ingest(auth, NORTH, 'bread-a', wrongAddress), failure('receipt_scope', 403));
  const wrongDigest = issueReceipt(ctx.key('north/bread-a').privateKey, { ...packet.body, prepareHash: 'f'.repeat(64) });
  assert.throws(() => ctx.hub.ingest(auth, NORTH, 'bread-a', wrongDigest), failure('receipt_wrong_package', 409));
  assert.throws(() => ctx.hub.ingest(ctx.auth('north/bread-b'), NORTH, 'bread-b', packet), failure('signature_invalid', 401));
  assert.deepEqual(ctx.inspect().active.prepared, []);
  const first = ctx.hub.ingest(auth, NORTH, 'bread-a', packet);
  assert.deepEqual(first, { repeated: false, kind: 'prepared', revision: 0, sequence: 1 });
  const contradictsSequence = issueReceipt(ctx.key('north/bread-a').privateKey, { ...packet.body, kind: 'fault' });
  assert.throws(() => ctx.hub.ingest(auth, NORTH, 'bread-a', contradictsSequence), failure('receipt_stale', 409));
  ctx.restart();
  assert.deepEqual(ctx.hub.ingest(auth, NORTH, 'bread-a', packet), { ...first, repeated: true });
  const inspected = ctx.hub.receipt(ctx.auth('auditor'), NORTH, 'bread-a', 1);
  assert.equal(inspected.digest, readReceipt(ctx.key('north/bread-a').publicKey, packet).hash);
  assert.deepEqual(inspected.envelope, packet);
});

test('registry checks coverage, independent signing keys and separate role credentials', (t) => {
  const ctx = setup(t);
  function altered(edit) {
    const registry = structuredClone(ctx.config);
    edit(registry);
    return registry;
  }
  const duplicates = altered((config) => {
    config.stores[1].terminals[0].publicKey = config.stores[0].terminals[0].publicKey;
  });
  assert.throws(() => readRegistry(duplicates), failure('invalid_input', 400));
  const collision = altered((config) => {
    config.operators[1].tokenHash = config.operators[0].tokenHash;
  });
  assert.throws(() => readRegistry(collision), failure('invalid_input', 400));
  const uncovered = altered((config) => {
    config.stores[0].terminals = config.stores[0].terminals.filter(({ id }) => id !== 'tea-a');
  });
  assert.throws(() => readRegistry(uncovered), failure('invalid_input', 400));
  const issuerIsMember = altered((config) => {
    config.issuerKey = config.stores[0].terminals[0].publicKey;
  });
  assert.throws(() => readRegistry(issuerIsMember), failure('invalid_input', 400));

  assert.throws(() => ctx.hub.inspect(ctx.auth('south-auditor'), NORTH), failure('operator_scope', 403));
  assert.throws(() => ctx.hub.inspect('Bearer invalid', NORTH), failure('credentials_required', 401));
  const equivalent = altered((config) => {
    config.stores.reverse();
    config.stores[1].terminals.reverse();
    config.stores[1].prices.reverse();
    config.operators.reverse();
  });
  ctx.restart(equivalent);
  assert.equal(ctx.inspect().active.revision, 0);
  assert.throws(() => ctx.restart(altered((config) => { config.stores[0].prices[0].cents++; })), /registry differs/);
  ctx.restart();
  assert.equal(ctx.inspect().active.revision, 0);
});

test('strict wire JSON preserves numeric price semantics and rejects duplicate escaped fields', () => {
  const parse = (raw) => parseJson(Buffer.from(raw, 'utf8'));
  assert.deepEqual(parse('{"x":[{"c":0},{"c":25}],"c":9}'), { x: [{ c: 0 }, { c: 25 }], c: 9 });
  assert.throws(() => parse('{"x":[{"c":9,"\\u0063":10}]}'), failure('invalid_input', 400));
  assert.throws(() => parse('{"entries":[ }'), failure('invalid_input', 400));
  assert.throws(() => parse('['.repeat(25) + '0' + ']'.repeat(25)), failure('invalid_input', 400));
  assert.throws(() => parseJson(Buffer.from([0xc0, 0xaf])), failure('invalid_input', 400));
});
