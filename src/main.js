import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { openHub } from './hub.js';
import { createHttp } from './http.js';
import { verifyQuoteProof } from './checkout/proof.js';
import { loadQuoteProof, loadRegistry, loadSigningKey } from './security/local-files.js';

const usage = [
  'node src/main.js --registry <registry.json> --issuer <issuer-key> --database <hub.sqlite> [--port 8080]',
  'node src/main.js --registry <registry.json> --verify-proof <price-proof.json>',
].join('\n');

async function main() {
  const { values } = parseArgs({ options: {
    registry: { type: 'string' }, issuer: { type: 'string' }, database: { type: 'string' },
    'verify-proof': { type: 'string' }, port: { type: 'string', default: '8080' }, help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (values['verify-proof']) {
    if (!values.registry || values.issuer || values.database) throw new Error(usage);
    const [config, proof] = await Promise.all([loadRegistry(values.registry), loadQuoteProof(values['verify-proof'])]);
    console.log(JSON.stringify(verifyQuoteProof(config, proof)));
    return;
  }
  if (!values.registry || !values.issuer || !values.database || !/^(?:0|[1-9][0-9]{0,4})$/.test(values.port) ||
      Number(values.port) > 65535) throw new Error(usage);
  if ([values.issuer, values.registry].some((path) => resolve(path) === resolve(values.database))) {
    throw new Error('database path must differ from configuration and key paths');
  }
  const [config, issuer] = await Promise.all([loadRegistry(values.registry), loadSigningKey(values.issuer)]);
  const hub = openHub({ config, issuer, database: values.database });
  const server = createHttp(hub);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(Number(values.port), '127.0.0.1', resolve);
    });
  } catch (error) {
    hub.close();
    throw error;
  }
  server.once('close', () => hub.close());
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
  console.log(JSON.stringify({ listening: '127.0.0.1', port: server.address().port }));
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
