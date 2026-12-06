import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { hash } from '../src/security/input.js';

export const NORTH = 'north';
export const SOUTH = 'south';
export const PRICE_EPOCH = 1_796_000_000_000;
export const ACTORS = ['planner', 'controller', 'auditor', 'south-auditor'];

function pair() {
  return generateKeyPairSync('ed25519');
}

function encoded(key) {
  return key.export({ type: 'spki', format: 'der' }).toString('base64url');
}

export function syntheticChain() {
  const keys = new Map();
  const tokens = new Map();
  const issuer = pair();
  const stores = [NORTH, SOUTH].map((store) => {
    const terminals = [
      ['bread-a', 'label', ['bread']],
      ['bread-b', 'label', ['bread']],
      ['tea-a', 'label', ['tea']],
      ['till', 'pos', ['tea', 'bread']],
    ].map(([id, kind, skus]) => {
      const token = randomBytes(27).toString('base64url');
      const key = pair();
      keys.set(store + '/' + id, key);
      tokens.set(store + '/' + id, token);
      return { id, kind, skus, publicKey: encoded(key.publicKey), tokenHash: hash(token) };
    });
    return { id: store, currency: 'CNY', prices: [{ sku: 'tea', cents: 450 }, { sku: 'bread', cents: 680 }], terminals };
  });
  const operators = ACTORS.map((id) => {
    const token = randomBytes(27).toString('base64url');
    tokens.set(id, token);
    const stores = id === 'south-auditor' ? [SOUTH] : id === 'auditor' ? [NORTH] : [NORTH, SOUTH];
    return { id, stores, role: id === 'south-auditor' ? 'auditor' : id, tokenHash: hash(token) };
  });
  return {
    config: { version: 1, issuerKey: encoded(issuer.publicKey), stores, operators },
    issuer,
    auth(name) { return 'Bearer ' + tokens.get(name); },
    key(name) { return keys.get(name); },
  };
}
