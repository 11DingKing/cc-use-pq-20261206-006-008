import { createPublicKey } from 'node:crypto';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { readRegistry } from '../catalog/registry.js';
import { loadRegistry, loadSigningKey } from '../security/local-files.js';
import { Terminal } from './device.js';
import { terminalClient } from './sync.js';

async function main() {
  const { values } = parseArgs({ options: {
    registry: { type: 'string' }, key: { type: 'string' }, database: { type: 'string' },
    url: { type: 'string' }, store: { type: 'string' }, terminal: { type: 'string' },
    fault: { type: 'boolean' }, status: { type: 'boolean' }, help: { type: 'boolean' },
  } });
  const usage = 'node src/terminal/cli.js --registry <registry.json> --key <terminal-key> --database <terminal.sqlite> --url <origin> --store <store> --terminal <terminal> [--fault]; local status uses --status without --url';
  if (values.help) {
    console.log(usage);
    return;
  }
  const { registry: path, key, database, url, store, terminal } = values;
  const token = process.env.SHELF_TERMINAL_TOKEN;
  if (!(path && key && database && store && terminal) || values.status && values.fault) {
    throw new Error(usage);
  }
  if (!values.status && (!url || !/^[A-Za-z0-9_-]{32,128}$/.test(token ?? ''))) {
    throw new Error(usage + ' (set SHELF_TERMINAL_TOKEN for communication with the hub)');
  }
  if ([path, key].some((file) => resolve(file) === resolve(database))) {
    throw new Error('database path must differ from key and registry paths');
  }
  const registry = readRegistry(await loadRegistry(path));
  const privateKey = await loadSigningKey(key);
  const identity = registry.stores.get(store)?.terminals.get(terminal);
  if (!identity || !createPublicKey(privateKey).equals(identity.key)) {
    throw new Error('signing key does not match the registered terminal');
  }
  const device = new Terminal({ database, store, terminal, authority: registry.issuer, privateKey });
  try {
    if (values.status) {
      console.log(JSON.stringify(device.localStatus()));
      return;
    }
    const client = terminalClient({ url, store, terminal, authorization: 'Bearer ' + token, device });
    const result = values.fault ? await client.reportFault() : await client.refresh();
    console.log(JSON.stringify(result));
  } finally {
    device.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
