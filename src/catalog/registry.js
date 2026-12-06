import {
  array, canonical, choose, digest, hash, id, integer, invalid, object, reject, unique,
} from '../security/input.js';
import { entries, MAX_ITEMS, publicKey } from '../distribution/protocol.js';

function ids(value, max, name) {
  const values = array(value, 1, max, name).map((item) => id(item, name));
  unique(values, (item) => item, name);
  return values.sort();
}

function readTerminal(value, store, prices) {
  object(value, ['id', 'kind', 'skus', 'publicKey', 'tokenHash'], 'terminal');
  const terminal = {
    id: id(value.id, 'terminal id'),
    kind: choose(value.kind, ['label', 'pos'], 'terminal kind'),
    skus: ids(value.skus, MAX_ITEMS, 'terminal SKUs'),
    publicKey: value.publicKey,
    tokenHash: digest(value.tokenHash, 'terminal tokenHash'),
  };
  for (const sku of terminal.skus) {
    if (!prices.has(sku)) invalid('terminal covers an unknown SKU: ' + sku);
  }
  return { ...terminal, store, key: publicKey(terminal.publicKey) };
}

function readStore(value) {
  object(value, ['id', 'currency', 'prices', 'terminals'], 'store');
  const store = id(value.id, 'store id');
  const currency = choose(value.currency, ['CNY'], 'currency');
  const prices = unique(entries(value.prices), ({ sku }) => sku, 'store prices');
  const terminals = unique(
    array(value.terminals, 2, 128, 'store terminals').map((terminal) => readTerminal(terminal, store, prices)),
    ({ id }) => id, 'terminal identifiers',
  );
  const labelsBySku = new Map();
  const checkoutSkus = new Set();
  for (const terminal of terminals.values()) {
    for (const sku of terminal.skus) {
      if (terminal.kind === 'pos') {
        checkoutSkus.add(sku);
      } else {
        const labels = labelsBySku.get(sku) ?? [];
        labels.push(terminal.id);
        labelsBySku.set(sku, labels);
      }
    }
  }
  for (const [sku] of prices) {
    if (!labelsBySku.has(sku) || !checkoutSkus.has(sku)) invalid('SKU requires a label and a POS: ' + sku);
  }
  return { id: store, currency, prices, terminals, labelsBySku };
}

function readOperator(value, stores) {
  object(value, ['id', 'stores', 'role', 'tokenHash'], 'operator');
  const operator = {
    id: id(value.id, 'operator id'),
    role: choose(value.role, ['planner', 'controller', 'auditor'], 'operator role'),
    stores: ids(value.stores, 64, 'operator stores'),
    tokenHash: digest(value.tokenHash, 'operator tokenHash'),
  };
  if (operator.stores.some((store) => !stores.has(store))) invalid('operator has an unregistered store');
  return operator;
}

function registryDigest(key, stores, operators) {
  const byId = (left, right) => left.id < right.id ? -1 : Number(left.id !== right.id);
  const manifest = [...stores.values()].sort(byId).map((store) => ({
    id: store.id,
    currency: store.currency,
    prices: [...store.prices.values()],
    terminals: [...store.terminals.values()].sort(byId)
      .map(({ id, kind, skus, publicKey, tokenHash }) => ({ id, kind, skus, publicKey, tokenHash })),
  }));
  return hash(canonical({ key, stores: manifest, operators: [...operators].sort(byId) }));
}

export function readRegistry(config) {
  object(config, ['version', 'issuerKey', 'stores', 'operators'], 'registry');
  integer(config.version, 1, 1, 'registry version');
  const issuer = publicKey(config.issuerKey);
  const stores = unique(array(config.stores, 1, 64, 'stores').map(readStore), ({ id }) => id, 'stores');
  const operators = array(config.operators, 3, 1024, 'operators').map((operator) => readOperator(operator, stores));
  unique(operators, ({ id }) => id, 'operator identifiers');
  const devices = [...stores.values()].flatMap((store) => [...store.terminals.values()]);
  unique([{ publicKey: config.issuerKey }, ...devices], ({ publicKey }) => publicKey, 'signing public keys');
  const credentials = unique([...operators, ...devices], ({ tokenHash }) => tokenHash, 'credential digests');
  for (const [store] of stores) {
    for (const role of ['planner', 'controller', 'auditor']) {
      if (!operators.some((operator) => operator.role === role && operator.stores.includes(store))) {
        invalid('store has no ' + role + ': ' + store);
      }
    }
  }
  return { issuer, stores, credentials, digest: registryDigest(config.issuerKey, stores, operators) };
}

function credential(registry, header) {
  const match = typeof header === 'string' && /^Bearer ([A-Za-z0-9_-]{32,128})$/i.exec(header);
  const actor = match && registry.credentials.get(hash(match[1]));
  if (!actor) reject(401, 'credentials_required', 'a valid registered credential is required');
  return actor;
}

export function requireOperator(registry, header, store, role) {
  const actor = credential(registry, header);
  if (actor.role !== role || !actor.stores.includes(store)) {
    reject(403, 'operator_scope', 'this action requires the specified role and store scope');
  }
  return actor;
}

export function requireTerminal(registry, header, store, terminal) {
  const actor = credential(registry, header);
  if (actor.store !== store || actor.id !== terminal) {
    reject(403, 'terminal_scope', 'credential is not assigned to this terminal and store');
  }
  return actor;
}
