import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { api, listen, stop } from '../samples/http-client.js';
import { NORTH, PRICE_EPOCH } from '../samples/shop.js';
import { verifyQuoteProof } from '../src/checkout/proof.js';
import { createHttp } from '../src/http.js';
import { terminalClient } from '../src/terminal/sync.js';
import { failure, setup } from './support.js';

const storePath = '/v1/stores/' + NORTH;

async function start(t, ctx) {
  const errors = [];
  const server = createHttp(ctx.hub, (error) => errors.push(error));
  const origin = await listen(server);
  t.after(async () => {
    await stop(server);
    assert.deepEqual(errors, []);
  });
  return { origin, request: api(origin) };
}

test('authenticated network pull, display and quote work across all required shelves', async (t) => {
  const ctx = setup(t);
  const { origin, request } = await start(t, ctx);
  const clients = ctx.ids.map((terminal) => terminalClient({
    url: origin, store: NORTH, terminal, authorization: ctx.auth('north/' + terminal), device: ctx.device(terminal),
  }));
  await Promise.all(clients.map((client) => client.refresh()));
  const path = storePath + '/terminals/till/quote/bread';
  const till = ctx.auth('north/till');
  const open = await request(path, { auth: till });
  assert.equal(open.status, 200);
  assert.equal(open.data.cents, 680);
  const change = await request(storePath + '/releases', {
    auth: ctx.auth('planner'), data: { requestId: 'net-plan', base: 0, changes: [{ sku: 'bread', cents: 730 }] },
  });
  assert.equal(change.status, 201);
  const { revision, releaseHash } = change.data.release;
  await Promise.all(clients.map((client) => client.refresh()));
  const authorized = await request(storePath + '/releases/' + revision + '/activate', {
    auth: ctx.auth('controller'), data: { requestId: 'net-decision', releaseHash },
  });
  assert.equal(authorized.status, 201);
  assert.equal((await request(path, { auth: till })).status, 409);
  await Promise.all(clients.filter((_, index) => index !== 1).map((client) => client.refresh()));
  const held = await request(path, { auth: till });
  assert.equal(held.status, 409);
  assert.deepEqual(held.data.holds, [{ terminal: 'bread-b', status: 'other_price', revision: 0 }]);
  await clients[1].refresh();
  assert.equal((await request(path, { auth: till })).data.cents, 730);
});

test('two concurrent authorized decisions cannot produce both an abort and a legitimate switch', async (t) => {
  const ctx = setup(t);
  ctx.all();
  const plan = ctx.issue('tea', 298);
  ctx.all();
  const { request } = await start(t, ctx);
  const decide = (action) => request(storePath + '/releases/1/' + action, {
    auth: ctx.auth('controller'), data: { requestId: 'concurrent-' + action, releaseHash: plan.releaseHash },
  });
  const outcomes = await Promise.all([decide('abort'), decide('activate')]);
  assert.deepEqual(outcomes.map(({ status }) => status).sort(), [201, 409]);
  const winning = outcomes.find(({ status }) => status === 201).data.release.decision;
  const failed = outcomes.find(({ status }) => status === 409).data;
  assert.equal(failed.error, 'decision_final');
  const auth = ctx.auth('north/tea-a');
  const inbox = (await request(storePath + '/terminals/tea-a/packets', { auth })).data;
  assert.equal(inbox.pending, null);
  assert.equal(inbox.current[1].body.revision, winning === 'activate' ? 1 : 0);
  assert.equal(ctx.hub.events(ctx.auth('auditor'), NORTH, 0, 100).events
    .filter(({ type }) => type === 'release_authorized' || type === 'release_aborted').length, 1);
});

test('network boundaries reject oversized and ambiguous payloads without creating a release', async (t) => {
  const ctx = setup(t);
  const { request } = await start(t, ctx);
  const auth = ctx.auth('planner');
  const route = storePath + '/releases';
  const oversized = await request(route, { auth, data: { stuffed: 'a'.repeat(66_000) } });
  assert.equal(oversized.status, 413);
  assert.equal(oversized.data.error, 'payload_too_large');
  const duplicate = await request(route, {
    auth, body: '{"base":0,"\\u0062ase":1}', headers: { 'content-type': 'application/json' },
  });
  assert.equal(duplicate.status, 400);
  assert.equal(duplicate.data.detail, 'duplicate JSON object field');
  const attackerInput = await request(route, { auth, data: {}, headers: { 'content-encoding': 'gzip' } });
  assert.equal(attackerInput.status, 415);
  const wronglyTyped = await request(route, { auth, data: {}, headers: { 'content-type': 'text/plain' } });
  assert.equal(wronglyTyped.status, 415);
  const disallowed = await request(route, { method: 'DELETE', auth });
  assert.deepEqual(new Set(disallowed.headers.get('allow').split(', ')), new Set(['POST','GET']));
  const query = await request(storePath + '/events?limit=1&limit=2', { auth: ctx.auth('auditor') });
  assert.equal(query.status, 400);
  assert.equal(ctx.inspect().pending, null);
});

test('signed audited quote preserves the actual participant evidence across future moves', async (t) => {
  const ctx = setup(t);
  ctx.all();
  const change = ctx.issue('bread', 990);
  ctx.all();
  ctx.action(change);
  const { request } = await start(t, ctx);
  const proofPath = storePath + '/terminals/till/price-proof/tea';
  const certified = await request(proofPath, { auth: ctx.auth('auditor') });
  assert.equal(certified.status, 200);
  assert.equal(certified.headers.get('cache-control'), 'no-store');
  assert.equal((await request(proofPath, { auth: ctx.auth('north/till') })).status, 403);
  const verified = verifyQuoteProof(ctx.config, certified.data);
  assert.equal(verified.release, 1);
  assert.equal(verified.sampledAt, PRICE_EPOCH);
  assert.equal(verified.cents, 450);
  assert.deepEqual(verified.evidence.map(({ terminal, revision }) => [terminal, revision]), [['tea-a', 0], ['till', 0]]);
  ctx.all();
  await ctx.device('tea-a').fault();
  ctx.flush('tea-a');
  assert.equal((await request(proofPath, { auth: ctx.auth('auditor') })).status, 409);
  assert.deepEqual(verifyQuoteProof(ctx.config, certified.data), verified);
  const corrupted = structuredClone(certified.data);
  corrupted.body.cents--;
  assert.throws(() => verifyQuoteProof(ctx.config, corrupted), failure('quote_signature_invalid', 401));
  const incomplete = structuredClone(certified.data);
  incomplete.body.participants.pop();
  assert.throws(() => verifyQuoteProof(ctx.config, incomplete), failure('invalid_input', 400));
  const registry = join(ctx.folder, 'registry.json');
  const receipt = join(ctx.folder, 'price-proof.json');
  writeFileSync(registry, JSON.stringify(ctx.config));
  writeFileSync(receipt, JSON.stringify(certified.data));
  const verify = spawnSync(process.execPath, ['src/main.js', '--registry', registry, '--verify-proof', receipt], { encoding: 'utf8' });
  assert.equal(verify.status, 0, verify.stderr);
  assert.deepEqual(JSON.parse(verify.stdout), verified);
});

async function runProcess(folder, config, issuer, database) {
  const registry = join(folder, 'runtime.json');
  const key = join(folder, 'authority.key');
  writeFileSync(registry, JSON.stringify(config));
  writeFileSync(key, issuer.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const child = spawn(process.execPath, ['src/main.js', '--port', '0', '--registry', registry,
    '--issuer', key, '--database', database], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  const stream = createInterface({ input: child.stdout });
  let timeout;
  let diagnostics = '';
  child.stderr.on('data', (chunk) => { diagnostics += chunk; });
  try {
    const announcement = await Promise.race([
      once(stream, 'line').then(([line]) => JSON.parse(line)),
      exit.then(([code]) => { throw new Error('hub stopped with ' + code + ': ' + diagnostics); }),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('hub failed to start: ' + diagnostics)), 4000);
      }),
    ]);
    return { child, exit, registry, origin: 'http://127.0.0.1:' + announcement.port };
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  } finally {
    clearTimeout(timeout);
    stream.close();
  }
}

test('terminal buffered receipts and committed authorization survive interruption and restart', async (t) => {
  const ctx = setup(t);
  const args = [ctx.folder, ctx.config, ctx.issuer.privateKey, ctx.database];
  let run = await runProcess(...args);
  t.after(async () => {
    run.child.kill('SIGKILL');
    await run.exit;
  });
  const tea = 'tea-a';
  const auth = ctx.auth('north/' + tea);
  const devices = ctx.ids.map((terminal) => terminalClient({
    url: run.origin, store: NORTH, terminal, authorization: ctx.auth('north/' + terminal), device: ctx.device(terminal),
  }));
  await Promise.all(devices.map((client) => client.refresh()));
  const release = ctx.issue('tea', 501);
  await Promise.all(devices.map((client) => client.refresh()));
  const conf = ctx.action(release);
  assert.equal(conf.release.state, 'active');
  const inbox = await api(run.origin)(storePath + '/terminals/' + tea + '/packets', { auth });
  ctx.device(tea).apply(inbox.data.current[1]);
  assert.equal(ctx.device(tea).display().entries[0].cents, 501);
  assert.equal(ctx.device(tea).localStatus().pendingReceipts.count, 1);

  run.child.kill('SIGKILL');
  await run.exit;
  run = await runProcess(...args);
  const restarted = ctx.reconnect(tea);
  assert.equal(restarted.localStatus().pendingReceipts.count, 1);
  assert.equal(ctx.inspect().terminals.find(({ terminal }) => terminal === tea).display, 'previous');
  const resumed = terminalClient({ url: run.origin, store: NORTH, terminal: tea, authorization: auth, device: restarted });
  await resumed.refresh();
  assert.equal(restarted.localStatus().pendingReceipts.count, 0);
  const after = ctx.inspect().terminals.find(({ terminal }) => terminal === tea);
  assert.equal(after.display, 'current');
  assert.equal(after.confirmedRevision, 1);
});
