import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syntheticChain, NORTH, PRICE_EPOCH } from '../samples/shop.js';
import { openHub } from '../src/hub.js';
import { Terminal } from '../src/terminal/device.js';

export function setup(t) {
  const folder = mkdtempSync(join(tmpdir(), 'shop-channel-'));
  const scenario = syntheticChain();
  const database = join(folder, 'hub.sqlite');
  let time = PRICE_EPOCH;
  const open = (config = scenario.config) => openHub({ config, database,
    issuer: scenario.issuer.privateKey, clock: () => time });
  let hub = open();
  const devices = new Map();
  const options = (store, id, database = join(folder, store + '-' + id + '.sqlite')) => ({
    store, terminal: id, database, authority: scenario.issuer.publicKey,
    privateKey: scenario.key(store + '/' + id).privateKey,
  });
  function device(id, store = NORTH) {
    const key = store + '/' + id;
    if (!devices.has(key)) devices.set(key, new Terminal(options(store, id)));
    return devices.get(key);
  }
  t.after(() => {
    for (const client of devices.values()) client.close();
    hub?.close();
    rmSync(folder, { recursive: true, force: true });
  });
  function flush(id, store = NORTH) {
    const client = device(id, store);
    const auth = scenario.auth(store + '/' + id);
    for (const packet of client.pendingReceipts()) {
      hub.ingest(auth, store, id, packet);
      client.markDelivered(packet.body.seq);
    }
  }
  function sync(id, store = NORTH) {
    flush(id, store);
    const inbox = hub.packets(scenario.auth(store + '/' + id), store, id);
    for (const packet of inbox.current) device(id, store).apply(packet);
    if (inbox.next) device(id, store).apply(inbox.next);
    flush(id, store);
  }
  return {
    ...scenario, folder, database, device, options, flush, sync, open,
    get hub() { return hub; },
    get ids() { return scenario.config.stores[0].terminals.map(({ id }) => id); },
    advance(ms) { time += ms; },
    restart(config = scenario.config) {
      hub?.close();
      hub = undefined;
      hub = open(config);
    },
    reconnect(id, store = NORTH) {
      const key = store + '/' + id;
      devices.get(key)?.close();
      devices.delete(key);
      return device(id, store);
    },
    inspect(store = NORTH, revision) {
      return hub.inspect(scenario.auth(store === NORTH ? 'auditor' : 'south-auditor'), store, revision);
    },
    issue(sku, cents, requestId = 'change-1', store = NORTH) {
      return hub.propose(scenario.auth('planner'), store, { requestId, base: this.inspect(store).active.revision,
        changes: [{ sku, cents }] }).release;
    },
    action(release, action = 'activate', requestId = 'decision-1', store = NORTH) {
      return hub.decide(scenario.auth('controller'), store, release.revision, action,
        { requestId, releaseHash: release.releaseHash });
    },
    quote(sku, terminal = 'till', store = NORTH) {
      return hub.quote(scenario.auth(store + '/' + terminal), store, terminal, sku);
    },
    all(store = NORTH) {
      for (const id of this.ids) sync(id, store);
    },
  };
}

export function failure(code, status, detail) {
  return (error) => {
    assert.equal(error.code, code);
    assert.equal(error.status, status);
    if (detail) assert.deepEqual(error.fields, detail);
    return true;
  };
}
