import { sign, verify } from 'node:crypto';
import { quote } from './quote.js';
import { readRegistry } from '../catalog/registry.js';
import { readInstruction, readReceipt, revision } from '../distribution/protocol.js';
import { canonical, decodeBytes, digest, id, integer, object, invalid, reject } from '../security/input.js';

const PURPOSE = 'shelf-price:audited-quote:v1\n';

function signedBytes(body) {
  return Buffer.from(PURPOSE + canonical(body), 'utf8');
}

function attachment(ledger, store, terminal, revision, sequence) {
  const prepare = ledger.frame(store, revision, terminal, 'prepare');
  const change = ledger.frame(store, revision, terminal, 'switch');
  const receipt = sequence ? ledger.receiptPacket(store, terminal, sequence) : null;
  return { prepare: JSON.parse(prepare.packet), switch: JSON.parse(change.packet),
    ...(receipt && { shown: JSON.parse(receipt.packet) }) };
}

export function certifyQuote(ledger, issuer, store, terminal, sku, sampledAt) {
  const result = quote(ledger, store, terminal, sku);
  const active = ledger.release(store.id, result.revision);
  const participants = result.proof.map(({ terminal, revision, sequence }) => ({
    terminal,
    ...attachment(ledger, store.id, terminal, revision, sequence),
  }));
  const body = {
    version: 1,
    sampledAt,
    store: store.id,
    terminal: terminal.id,
    sku,
    release: result.revision,
    base: active.base,
    releaseHash: active.digest,
    currency: result.currency,
    cents: result.cents,
    authorized: attachment(ledger, store.id, terminal.id, result.revision),
    participants,
  };
  return { body, signature: sign(null, signedBytes(body), issuer).toString('base64url') };
}

function assignedEntry(proof, registry, store, device, sku) {
  const preparation = readInstruction(registry.issuer, proof.prepare);
  const activation = readInstruction(registry.issuer, proof.switch);
  const shown = preparation.body;
  const control = activation.body;
  if (shown.store !== store.id || shown.terminal !== device.id ||
      control.store !== store.id || control.terminal !== device.id ||
      shown.kind !== 'prepare' || control.kind !== 'switch' ||
      shown.revision !== control.revision || shown.releaseHash !== control.releaseHash ||
      control.prepareHash !== preparation.hash) {
    invalid('signed instruction and switch do not corroborate the same terminals and packages');
  }
  const item = shown.entries.find((entry) => entry.sku === sku);
  if (!item || shown.currency !== store.currency || !device.skus.includes(sku) ||
      shown.entries.length !== device.skus.length ||
      shown.entries.some((entry, index) => entry.sku !== device.skus[index])) {
    invalid('evidence is not an authorized assortment for ' + device.id);
  }
  return { cents: item.cents, revision: shown.revision, digest: preparation.hash, releaseHash: shown.releaseHash };
}

function verifyParticipant(proof, registry, store, device, summary) {
  object(proof, ['terminal', 'prepare', 'switch', 'shown'], 'participant proof');
  const assigned = assignedEntry(proof, registry, store, device, summary.sku);
  if (assigned.revision !== summary.release && assigned.revision !== summary.base) {
    invalid('proof refers to neither the active release nor its immediate base');
  }
  if (assigned.revision === summary.release && assigned.releaseHash !== summary.releaseHash) {
    invalid('terminal proof is bound to a different release commitment');
  }
  const { body: receipt } = readReceipt(device.key, proof.shown);
  if (receipt.kind !== 'shown' || receipt.revision !== assigned.revision ||
      receipt.prepareHash !== assigned.digest || receipt.store !== store.id || receipt.terminal !== device.id) {
    invalid('receipt is not signed evidence of this package being shown');
  }
  if (assigned.cents !== summary.cents) invalid('device does not confirm the quoted amount');
  return { terminal: device.id, revision: assigned.revision, sequence: receipt.seq };
}

export function verifyQuoteProof(config, bundle) {
  object(bundle, ['body', 'signature'], 'price proof');
  const { body } = bundle;
  object(body, ['version', 'sampledAt', 'store', 'terminal', 'sku', 'release', 'base', 'releaseHash',
    'currency', 'cents', 'authorized', 'participants'], 'price proof body');
  integer(body.version, 1, 1, 'proof version');
  integer(body.sampledAt, 0, Number.MAX_SAFE_INTEGER, 'sampledAt');
  revision(body.release);
  if (body.base !== null) revision(body.base);
  if ((body.release === 0) !== (body.base === null) || (body.base !== null && body.base >= body.release)) {
    invalid('invalid base release on proof');
  }
  digest(body.releaseHash, 'proof releaseHash');
  const registry = readRegistry(config);
  const store = registry.stores.get(id(body.store, 'proof store'));
  const terminal = store?.terminals.get(id(body.terminal, 'proof terminal'));
  const sku = id(body.sku, 'proof SKU');
  if (!store || terminal?.kind !== 'pos' || !terminal.skus.includes(sku)) {
    invalid('proof checkout terminal is outside the trusted scope');
  }
  const expected = [terminal.id, ...store.labelsBySku.get(sku)].sort();
  if (!Array.isArray(body.participants) || body.participants.length !== expected.length) {
    invalid('proof requires all assigned displays and the checkout terminal');
  }
  const signature = decodeBytes(bundle.signature, 64, 'issuer proof signature');
  if (!verify(null, signedBytes(body), registry.issuer, signature)) {
    reject(401, 'quote_signature_invalid', 'issuer signature on the quote is invalid');
  }
  object(body.authorized, ['prepare', 'switch'], 'active price proof');
  const current = assignedEntry(body.authorized, registry, store, terminal, sku);
  if (body.release !== current.revision || body.releaseHash !== current.releaseHash ||
      body.cents !== current.cents || body.currency !== store.currency) {
    invalid('authorized price differs from proof summary');
  }
  const order = [...body.participants].sort((a, b) => a?.terminal < b?.terminal ? -1 : Number(a?.terminal !== b?.terminal));
  const evidence = expected.map((device, index) => {
    if (order[index]?.terminal !== device) invalid('unexpected or duplicate terminal in proof');
    return verifyParticipant(order[index], registry, store, store.terminals.get(device), body);
  });
  return {
    sampledAt: body.sampledAt, release: body.release, store: store.id,
    terminal: terminal.id, sku, cents: current.cents, currency: body.currency, evidence,
  };
}
