import { integer, reject } from '../security/input.js';
import { releaseView } from './releases.js';

function pages(records, limit, cursorOf, convert) {
  const page = records.slice(0, limit);
  return {
    rows: page.map(convert),
    nextCursor: records.length > limit ? cursorOf(page.at(-1)) : null,
  };
}

export function auditTrail(ledger, store, cursor, limit) {
  const after = integer(cursor, 0, Number.MAX_SAFE_INTEGER, 'event cursor');
  const size = integer(limit, 1, 100, 'page size');
  const records = ledger.eventsAfter(store, after, size + 1);
  const { rows, nextCursor } = pages(records, size, ({ serial }) => serial,
    (row) => ({ ...row, detail: JSON.parse(row.detail) }));
  return { events: rows, nextCursor };
}

export function findReceipt(ledger, store, terminal, sequence) {
  const seq = integer(sequence, 1, Number.MAX_SAFE_INTEGER, 'receipt sequence');
  const receipt = ledger.receiptPacket(store, terminal, seq);
  if (!receipt) reject(404, 'receipt_unknown', 'receipt not found');
  return { digest: receipt.digest, envelope: JSON.parse(receipt.packet) };
}

export function releaseHistory(ledger, store, cursor, limit) {
  const after = integer(cursor, -1, 2_147_483_647, 'release cursor');
  const size = integer(limit, 1, 20, 'release page size');
  const records = ledger.releasesAfter(store.id, after, size + 1);
  const { rows, nextCursor } = pages(records, size, ({ revision }) => revision, (row) => {
    const { prices, prepared, waiting, ...summary } = releaseView(ledger, store, row);
    return summary;
  });
  return { releases: rows, nextCursor };
}

export function terminalProgress(ledger, store, terminal, current, pending) {
  const state = ledger.terminal(store.id, terminal);
  const latest = (number) => {
    if (number === null) return null;
    const prepared = ledger.latestPreparation(store.id, number, terminal);
    const frame = ledger.frame(store.id, number, terminal, 'prepare');
    return {
      revision: number,
      prepareHash: frame.digest,
      ready: prepared > state.fault_seq,
      lastPrepared: prepared || null,
    };
  };
  let display = 'unconfirmed';
  if (state.fault_seq > state.shown_seq) display = 'fault_reported';
  else if (state.shown_seq) display = state.shown_revision === current ? 'current' : 'previous';
  return {
    terminal,
    display,
    confirmedRevision: state.shown_revision,
    confirmedSequence: state.shown_seq || null,
    latestFaultSequence: state.fault_seq || null,
    current: latest(current),
    pending: latest(pending),
  };
}
