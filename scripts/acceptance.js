import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { api, listen, stop } from '../samples/http-client.js';
import { NORTH, SOUTH, syntheticChain } from '../samples/shop.js';
import { openHub } from '../src/hub.js';
import { createHttp } from '../src/http.js';
import { Terminal } from '../src/terminal/device.js';
import { terminalClient } from '../src/terminal/sync.js';
import { verifyQuoteProof } from '../src/checkout/proof.js';

const fixture = syntheticChain();
const directory = await mkdtemp(join(tmpdir(), 'price-channel-demo-'));
const storePath = '/v1/stores/' + NORTH;
const devices = [];
let hub;
let server;

try {
  hub = openHub({ config: fixture.config, issuer: fixture.issuer.privateKey, database: join(directory, 'hub.sqlite') });
  server = createHttp(hub);
  const url = await listen(server);
  const request = api(url);
  const terminals = fixture.config.stores[0].terminals;
  const clients = new Map(terminals.map(({ id }) => {
    const device = new Terminal({
      database: join(directory, id + '.sqlite'), store: NORTH, terminal: id,
      authority: fixture.issuer.publicKey, privateKey: fixture.key(NORTH + '/' + id).privateKey,
    });
    devices.push(device);
    return [id, terminalClient({ url, store: NORTH, terminal: id, device,
      authorization: fixture.auth(NORTH + '/' + id) })];
  }));
  const tillAuth = fixture.auth(NORTH + '/till');
  const quote = (sku) => request(storePath + '/terminals/till/quote/' + sku, { auth: tillAuth });
  async function sync(except) {
    for (const [name, client] of clients) if (name !== except) await client.refresh();
  }
  assert.equal((await quote('bread')).status, 409);
  await sync();
  assert.equal((await quote('bread')).data.cents, 680);
  const proposed = await request(storePath + '/releases', {
    auth: fixture.auth('planner'), data: { requestId: 'normal-open', base: 0, changes: [{ sku: 'bread', cents: 799 }] },
  });
  assert.equal(proposed.status, 201);
  const { revision, releaseHash } = proposed.data.release;
  const activate = () => request(storePath + '/releases/' + revision + '/activate', {
    auth: fixture.auth('controller'), data: { requestId: 'controller-ack', releaseHash },
  });
  await sync('bread-b');
  const denied = await activate();
  assert.equal(denied.status, 409);
  assert.deepEqual(denied.data.waiting, ['bread-b']);
  await clients.get('bread-b').refresh();
  assert.equal((await activate()).status, 201);
  await sync('bread-b');
  const blocked = await quote('bread');
  assert.deepEqual(blocked.data.holds, [{ terminal: 'bread-b', status: 'other_price', revision: 0 }]);
  assert.equal((await quote('tea')).data.cents, 450);
  await clients.get('bread-b').refresh();
  assert.equal((await quote('bread')).data.cents, 799);

  const proofResponse = await request(storePath + '/terminals/till/price-proof/bread', { auth: fixture.auth('auditor') });
  assert.equal(proofResponse.status, 200);
  const historical = verifyQuoteProof(fixture.config, proofResponse.data);
  assert.deepEqual(historical.evidence.map(({ revision }) => revision), [1, 1, 1]);
  await clients.get('bread-b').reportFault();
  assert.equal((await quote('bread')).data.holds[0].status, 'fault_reported');
  assert.equal(verifyQuoteProof(fixture.config, proofResponse.data).cents, 799);
  await clients.get('bread-b').refresh();
  assert.equal((await quote('bread')).status, 200);
  assert.equal((await request('/v1/stores/' + SOUTH, { auth: fixture.auth('south-auditor') })).data.active.revision, 0);
  console.log(JSON.stringify({
    authorizedRevision: historical.release, verifiedPriceCents: historical.cents,
    heldFor: blocked.data.holds[0].terminal, independentUnchangedPriceCents: (await quote('tea')).data.cents,
    recoveredQuoteCents: (await quote('bread')).data.cents,
  }, null, 2));
} finally {
  if (server?.listening) await stop(server);
  for (const device of devices) device.close();
  hub?.close();
  await rm(directory, { recursive: true, force: true });
}
