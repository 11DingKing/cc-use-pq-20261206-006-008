import { createPrivateKey } from 'node:crypto';
import { open } from 'node:fs/promises';
import { parseJson } from './input.js';

async function readFile(path, maxBytes) {
  const file = await open(path, 'r');
  try {
    const status = await file.stat();
    if (!status.isFile() || status.size > maxBytes) throw new Error('input file is outside the supported size');
    const buffer = Buffer.alloc(status.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== status.size) throw new Error('input file changed size during read');
    return buffer.subarray(0, offset);
  } finally {
    await file.close();
  }
}

export async function loadRegistry(path) {
  return parseJson(await readFile(path, 8 * 1024 * 1024));
}

export async function loadSigningKey(path) {
  const key = createPrivateKey(await readFile(path, 4096));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('signing key must be Ed25519');
  return key;
}

export async function loadQuoteProof(path) {
  return parseJson(await readFile(path, 16 * 1024 * 1024));
}
