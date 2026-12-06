import { Rejection } from '../security/input.js';

export function terminalClient({ url, store, terminal, authorization, device, transport = fetch }) {
  const base = new URL(url);
  if ((base.protocol !== 'https:' && !(base.protocol === 'http:' && base.hostname === '127.0.0.1')) ||
      base.username || base.password || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('use an HTTPS hub origin or the loopback HTTP origin');
  }
  const path = '/v1/stores/' + store + '/terminals/' + terminal;
  async function call(suffix, headers, body) {
    const response = await transport(new URL(path + suffix, base), {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization, ...headers },
      body,
    });
    return { response, data: await response.json() };
  }

  async function flush(ignoreRetired) {
    let retired = false;
    let page;
    while ((page = device.pendingReceipts()).length > 0) {
      for (const receipt of page) {
        const { response, data } = await call('/receipts', { 'content-type': 'application/json' }, JSON.stringify(receipt));
        if (!response.ok) {
          if (!ignoreRetired || response.status !== 409 || data.error !== 'receipt_release_gone') {
            throw new Rejection(response.status, data.error, data.detail);
          }
          retired = true;
        } else if (data.sequence !== receipt.body.seq || data.revision !== receipt.body.revision ||
            data.kind !== receipt.body.kind) {
          throw new Error('hub acknowledgement belongs to a different receipt');
        }
        device.markDelivered(receipt.body.seq);
      }
    }
    return retired;
  }

  return {
    async refresh() {
      await flush(true);
      const { response, data } = await call('/packets');
      if (!response.ok) throw new Rejection(response.status, data.error, data.detail);
      for (const packet of [ ...data.current, ...(data.next ? [data.next] : []) ]) {
        try {
          device.apply(packet);
        } catch (error) {
          if (error.code !== 'instruction_regression') throw error;
        }
      }
      const raced = await flush(true);
      return { display: device.display(), hubRevision: data.active, refreshRequired: raced };
    },
    async reportFault() {
      device.fault();
      return { refreshRequired: await flush(true) };
    },
  };
}
