import { reject } from '../security/input.js';

function coverage(ledger, store, terminal, sku, expected, active) {
  const state = ledger.terminal(store.id, terminal);
  if (state.fault_seq > state.shown_seq) return { terminal, status: 'fault_reported' };
  if (!state.shown_seq) return { terminal, status: 'showing_unconfirmed' };
  if (state.shown_revision !== active.revision && state.shown_revision !== active.base) {
    return { terminal, status: 'display_too_old', revision: state.shown_revision };
  }
  const release = ledger.release(store.id, state.shown_revision);
  const actual = JSON.parse(release.plan).prices.find((entry) => entry.sku === sku)?.cents;
  if (actual !== expected) return { terminal, status: 'other_price', revision: release.revision };
  return { terminal, status: 'confirmed', revision: release.revision, sequence: state.shown_seq };
}

export function quote(ledger, store, terminal, sku) {
  if (terminal.kind !== 'pos' || !terminal.skus.includes(sku)) {
    reject(403, 'checkout_scope', 'only a POS assigned to this SKU can request a checkout quote');
  }
  const head = ledger.head(store.id);
  const active = ledger.release(store.id, head.active);
  const expected = JSON.parse(active.plan).prices.find((entry) => entry.sku === sku);
  const participants = [terminal.id, ...store.labelsBySku.get(sku)];
  const proof = participants.map((device) => coverage(ledger, store, device, sku, expected.cents, active));
  const holds = proof.filter(({ status }) => status !== 'confirmed');
  if (holds.length) {
    reject(409, 'price_unconfirmed', 'the register and its shelf displays cannot yet confirm the same authorized price', {
      revision: active.revision, sku, holds,
    });
  }
  return {
    store: store.id,
    sku,
    terminal: terminal.id,
    revision: active.revision,
    releaseHash: active.digest,
    currency: store.currency,
    cents: expected.cents,
    proof,
  };
}
