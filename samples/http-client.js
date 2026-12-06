export async function listen(server) {
  return await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port));
  });
}

export async function stop(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

export function api(origin) {
  return async function request(path, { auth, data, body, method, headers } = {}) {
    const supplied = data === undefined ? body : JSON.stringify(data);
    const response = await fetch(origin + path, {
      method: method ?? (supplied === undefined ? 'GET' : 'POST'),
      headers: {
        ...(auth && { authorization: auth }),
        ...(data !== undefined && { 'content-type': 'application/json' }),
        ...headers,
      },
      body: supplied,
    });
    return { status: response.status, headers: response.headers, data: await response.json() };
  };
}
