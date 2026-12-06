import { createPublicKey, sign, verify } from 'node:crypto';
import {
  array, canonical, choose, decodeBytes, digest, hash, id, integer, invalid, object, reject, unique,
} from '../security/input.js';

export const MAX_ITEMS = 1024;
export const MAX_REVISION = 2_147_483_647;
const MAX_CENTS = 9_999_999;
const INSTRUCTION = 'shelf-price:instruction:v1';
const EVIDENCE = 'shelf-price:evidence:v1';

export function entries(input, limit = MAX_ITEMS) {
  const rows = array(input, 1, limit, 'prices').map((entry) => {
    object(entry, ['sku', 'cents'], 'price');
    return { sku: id(entry.sku, 'sku'), cents: integer(entry.cents, 0, MAX_CENTS, 'price in minor units') };
  });
  unique(rows, (entry) => entry.sku, 'prices');
  return rows.sort((a, b) => a.sku < b.sku ? -1 : Number(a.sku !== b.sku));
}

export function revision(value) {
  return integer(value, 0, MAX_REVISION, 'revision');
}

export function publicKey(value) {
  const der = decodeBytes(value, 44, 'Ed25519 public key');
  let key;
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    invalid('invalid Ed25519 SPKI public key');
  }
  if (key.asymmetricKeyType !== 'ed25519' || !key.export({ format: 'der', type: 'spki' }).equals(der)) {
    invalid('public key must use canonical Ed25519 SPKI');
  }
  return key;
}

function scope(body) {
  return {
    v: integer(body.v, 1, 1, 'protocol version'),
    store: id(body.store, 'store'),
    terminal: id(body.terminal, 'terminal'),
    revision: revision(body.revision),
  };
}

function instruction(body) {
  const kind = choose(body?.kind, ['prepare', 'switch'], 'instruction kind');
  const fixed = ['v', 'kind', 'store', 'terminal', 'revision', 'releaseHash'];
  object(body, kind === 'prepare' ? [...fixed, 'currency', 'entries'] : [...fixed, 'prepareHash'], 'instruction');
  const base = { ...scope(body), kind, releaseHash: digest(body.releaseHash, 'releaseHash') };
  if (kind === 'switch') return { ...base, prepareHash: digest(body.prepareHash, 'prepareHash') };
  return { ...base, currency: choose(body.currency, ['CNY'], 'currency'), entries: entries(body.entries) };
}

function evidence(body) {
  object(body, ['v', 'kind', 'store', 'terminal', 'revision', 'seq', 'prepareHash'], 'receipt');
  return {
    ...scope(body),
    kind: choose(body.kind, ['prepared', 'shown', 'fault'], 'receipt kind'),
    seq: integer(body.seq, 1, MAX_REVISION, 'receipt sequence'),
    prepareHash: digest(body.prepareHash, 'prepareHash'),
  };
}

function statement(domain, body) {
  return Buffer.from(domain + '\n' + canonical(body), 'utf8');
}

function seal(domain, normalize, key, plain) {
  const body = normalize(plain);
  return { body, signature: sign(null, statement(domain, body), key).toString('base64url') };
}

function open(domain, normalize, key, envelope) {
  object(envelope, ['body', 'signature'], 'signed envelope');
  const body = normalize(envelope.body);
  const signed = statement(domain, body);
  const signature = decodeBytes(envelope.signature, 64, 'Ed25519 signature');
  if (!verify(null, signed, key, signature)) {
    reject(401, 'signature_invalid', 'signature is invalid for this message and identity');
  }
  return { body, hash: hash(signed) };
}

export function issueInstruction(key, body) {
  return seal(INSTRUCTION, instruction, key, body);
}

export function readInstruction(key, envelope) {
  return open(INSTRUCTION, instruction, key, envelope);
}

export function instructionHash(body) {
  return hash(statement(INSTRUCTION, instruction(body)));
}

export function issueReceipt(key, body) {
  return seal(EVIDENCE, evidence, key, body);
}

export function readReceipt(key, envelope) {
  return open(EVIDENCE, evidence, key, envelope);
}
