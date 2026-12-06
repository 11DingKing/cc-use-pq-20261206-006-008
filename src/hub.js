import { createPublicKey } from 'node:crypto';
import { readRegistry, requireOperator, requireTerminal } from './catalog/registry.js';
import { certifyQuote } from './checkout/proof.js';
import { auditTrail, findReceipt, releaseHistory, terminalProgress } from './distribution/history.js';
import { quote } from './checkout/quote.js';
import { control, initializeStore, outbox, propose, releaseView } from './distribution/releases.js';
import { revision } from './distribution/protocol.js';
import { recordReceipt } from './distribution/receipts.js';
import { Ledger } from './persistence/ledger.js';
import { choose, id, reject } from './security/input.js';

export function openHub({ config, database, issuer, clock = Date.now }) {
  const registry = readRegistry(config);
  if (issuer.asymmetricKeyType !== 'ed25519' || !createPublicKey(issuer).equals(registry.issuer)) {
    throw new Error('issuer key does not match the registered signing authority');
  }
  const ledger = new Ledger(database, registry.digest);
  try {
    for (const store of registry.stores.values()) initializeStore(ledger, issuer, store, clock());
  } catch (error) {
    ledger.close();
    throw error;
  }

  function resolve(store) {
    const result = registry.stores.get(store);
    if (!result) reject(404, 'store_unknown', 'unknown store');
    return result;
  }

  return {
    close: () => ledger.close(),
    propose(auth, store, body) {
      const actor = requireOperator(registry, auth, store, 'planner');
      return propose(ledger, issuer, resolve(store), actor, body, clock());
    },
    decide(auth, store, number, action, body) {
      const actor = requireOperator(registry, auth, store, 'controller');
      return control(ledger, issuer, resolve(store), actor, revision(number),
        choose(action, ['activate', 'abort'], 'action'), body, clock());
    },
    inspect(auth, store, number) {
      requireOperator(registry, auth, store, 'auditor');
      return ledger.read(() => {
        const registered = resolve(store);
        const head = ledger.head(store);
        if (number !== undefined) {
          const release = ledger.release(store, revision(number));
          if (!release) reject(404, 'release_unknown', 'release does not exist');
          return releaseView(ledger, registered, release);
        }
        return {
          active: releaseView(ledger, registered, ledger.release(store, head.active)),
          pending: head.pending === null ? null : releaseView(ledger, registered, ledger.release(store, head.pending)),
          terminals: [...registered.terminals.keys()].map((terminal) =>
            terminalProgress(ledger, registered, terminal, head.active, head.pending)),
        };
      });
    },
    packets(auth, store, terminal) {
      const actor = requireTerminal(registry, auth, store, terminal);
      return ledger.read(() => outbox(ledger, resolve(store), actor));
    },
    ingest(auth, store, terminal, body) {
      const actor = requireTerminal(registry, auth, store, terminal);
      return recordReceipt(ledger, resolve(store), actor, body, clock());
    },
    quote(auth, store, terminal, sku) {
      const actor = requireTerminal(registry, auth, store, terminal);
      return ledger.read(() => quote(ledger, resolve(store), actor, id(sku, 'sku')));
    },
    certify(auth, store, terminal, sku) {
      requireOperator(registry, auth, store, 'auditor');
      const registered = resolve(store);
      const device = registered.terminals.get(terminal);
      if (!device) reject(404, 'terminal_unknown', 'terminal not found');
      return ledger.read(() => certifyQuote(ledger, issuer, registered, device, id(sku, 'sku'), clock()));
    },
    releases(auth, store, cursor, pageSize) {
      requireOperator(registry, auth, store, 'auditor');
      return ledger.read(() => releaseHistory(ledger, resolve(store), cursor, pageSize));
    },
    events(auth, store, cursor, pageSize) {
      requireOperator(registry, auth, store, 'auditor');
      return auditTrail(ledger, store, cursor, pageSize);
    },
    receipt(auth, store, terminal, seq) {
      requireOperator(registry, auth, store, 'auditor');
      return findReceipt(ledger, store, terminal, seq);
    },
  };
}
