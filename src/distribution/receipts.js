import { reject } from '../security/input.js';
import { readReceipt } from './protocol.js';

export function recordReceipt(ledger, store, terminal, envelope, now) {
  const { body, hash } = readReceipt(terminal.key, envelope);
  if (body.terminal !== terminal.id || body.store !== store.id) {
    reject(403, 'receipt_scope', 'signed receipt names a different terminal or store');
  }
  return ledger.write(() => {
    const known = ledger.receipt(store.id, terminal.id, body.seq);
    if (known?.digest === hash) return { repeated: true, sequence: body.seq, kind: known.kind, revision: known.revision };
    const state = ledger.terminal(store.id, terminal.id);
    if (body.seq <= state.last_seq) reject(409, 'receipt_stale', 'older sequence cannot replace current terminal evidence');
    const head = ledger.head(store.id);
    if (body.kind !== 'fault' && body.revision !== head.active && body.revision !== head.pending) {
      reject(409, 'receipt_release_gone', 'receipt does not refer to a current or pending release');
    }
    const prepare = ledger.frame(store.id, body.revision, terminal.id, 'prepare');
    if (!prepare || prepare.digest !== body.prepareHash) {
      reject(409, 'receipt_wrong_package', 'receipt does not identify the dispatched preparation');
    }
    if (body.kind === 'shown') {
      if (body.revision !== head.active || !ledger.frame(store.id, body.revision, terminal.id, 'switch')) {
        reject(409, 'switch_not_authorized', 'the quoted revision is not authorized to appear');
      }
      if (ledger.latestPreparation(store.id, body.revision, terminal.id) <= state.fault_seq) {
        reject(409, 'preparation_missing', 'a shown receipt needs preparation after the last fault');
      }
    }
    ledger.addReceipt(body, hash, { body, signature: envelope.signature });
    ledger.audit(store.id, terminal.id, 'terminal_' + body.kind,
      { revision: body.revision, sequence: body.seq, prepareHash: body.prepareHash }, now);
    return { repeated: false, sequence: body.seq, kind: body.kind, revision: body.revision };
  });
}
