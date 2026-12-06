import { createServer } from 'node:http';
import { invalid, parseJson, Rejection } from './security/input.js';

const key = '([0-9A-Za-z][0-9A-Za-z_-]{0,63})';
const number = '(0|[1-9][0-9]{0,15})';
const site = '/v1/stores/' + key;
const releases = site + '/releases';
const terminal = site + '/terminals/' + key;
const bodyLimit = 64 * 1024;

function operation(method, path, run, query = null) {
  return { method, path: new RegExp('^' + path + '$'), run, query };
}

function success(result, first = 200) {
  return [result.repeated ? 200 : first, result];
}

const routes = [
  operation('POST', releases, (hub, auth, [store], body) => success(hub.propose(auth, store, body), 201)),
  operation('GET', site, (hub, auth, [store]) => success(hub.inspect(auth, store))),
  operation('GET', releases + '/' + number, (hub, auth, [store, rev]) => success(hub.inspect(auth, store, Number(rev)))),
  operation('POST', releases + '/' + number + '/(activate|abort)', (hub, auth, [store, rev, action], body) =>
    success(hub.decide(auth, store, Number(rev), action, body), 201)),
  operation('GET', terminal + '/packets', (hub, auth, [store, device]) => success(hub.packets(auth, store, device))),
  operation('POST', terminal + '/receipts', (hub, auth, [store, device], body) =>
    success(hub.ingest(auth, store, device, body), 201)),
  operation('GET', terminal + '/receipts/' + number, (hub, auth, [store, device, seq]) =>
    success(hub.receipt(auth, store, device, Number(seq)))),
  operation('GET', terminal + '/quote/' + key, (hub, auth, [store, device, sku]) =>
    success(hub.quote(auth, store, device, sku))),
  operation('GET', terminal + '/price-proof/' + key, (hub, auth, [store, device, sku]) =>
    success(hub.certify(auth, store, device, sku))),
  operation('GET', releases, (hub, auth, [store], page) =>
    success(hub.releases(auth, store, page.after, page.limit)), { after: -1, limit: 10 }),
  operation('GET', site + '/events', (hub, auth, [store], page) =>
    success(hub.events(auth, store, page.after, page.limit)), { after: 0, limit: 25 }),
];

function sizeError() {
  return new Rejection(413, 'payload_too_large', 'request is larger than 64 KiB');
}

async function readBody(request) {
  const type = request.headers['content-type'];
  if (typeof type !== 'string' || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type) ||
      request.headers['content-encoding']) {
    throw new Rejection(415, 'media_not_supported', 'send UTF-8 JSON without compression');
  }
  if (Number(request.headers['content-length']) > bodyLimit) throw sizeError();
  const bytes = await new Promise((resolve, reject) => {
    let length = 0;
    const chunks = [];
    request.on('data', (chunk) => {
      length += chunk.length;
      if (length > bodyLimit) reject(sizeError());
      else chunks.push(chunk);
    });
    request.once('error', reject);
    request.once('aborted', () => reject(new Rejection(400, 'body_aborted', 'incomplete request body')));
    request.once('end', () => {
      if (length <= bodyLimit) resolve(Buffer.concat(chunks, length));
    });
  });
  return parseJson(bytes);
}

function parsePage(raw, defaults) {
  const page = { ...defaults };
  const seen = new Set();
  for (const [key, value] of new URLSearchParams(raw)) {
    if (!Object.hasOwn(page, key) || seen.has(key) || !/^(-1|[1-9][0-9]{0,15}|0)$/.test(value)) {
      invalid('invalid pagination parameters');
    }
    seen.add(key);
    page[key] = Number(value);
  }
  return page;
}

function send(response, status, body, headers = {}) {
  if (response.destroyed) return;
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  response.end(payload);
}

async function dispatch(hub, request, response) {
  const parsed = /^\/[A-Za-z0-9_/-]+(?:\?[^#]*)?$/.test(request.url) && request.url.length < 2048;
  if (!parsed) invalid('invalid HTTP target');
  const split = request.url.indexOf('?');
  const pathname = split === -1 ? request.url : request.url.slice(0, split);
  const parameters = split === -1 ? '' : request.url.slice(split + 1);
  const matching = routes.map((route) => ({ route, path: route.path.exec(pathname) })).filter(({ path }) => path);
  if (!matching.length) return send(response, 404, { error: 'route_unknown' }, { connection: 'close' });
  const selected = matching.find(({ route }) => route.method === request.method);
  if (!selected) {
    return send(response, 405, { error: 'method_not_allowed' }, {
      allow: matching.map(({ route }) => route.method).join(', '), connection: 'close',
    });
  }
  const { route, path } = selected;
  if (parameters && !route.query) invalid('this endpoint does not accept query parameters');
  if (route.method === 'GET' && (request.headers['transfer-encoding'] || Number(request.headers['content-length']))) {
    invalid('GET requests do not accept a request body');
  }
  const argumentsBody = route.query ? parsePage(parameters, route.query)
    : route.method === 'POST' ? await readBody(request) : undefined;
  const [status, data] = route.run(hub, request.headers.authorization, path.slice(1), argumentsBody);
  send(response, status, data);
}

export function createHttp(hub, onError = console.error) {
  const server = createServer({
    maxHeaderSize: 4096, requestTimeout: 15000, headersTimeout: 5000, connectionsCheckingInterval: 1500,
  }, (request, response) => {
    dispatch(hub, request, response).catch((error) => {
      if (error instanceof Rejection) {
        send(response, error.status, error.response(), request.complete ? {} : { connection: 'close' });
      } else {
        onError(error);
        send(response, 500, { error: 'internal_error' }, { connection: 'close' });
      }
    });
  });
  server.maxConnections = 128;
  server.maxRequestsPerSocket = 200;
  return server;
}
