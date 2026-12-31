// Sends HTTP requests to a server over an in-memory connection, so that the tests
// also run in sandboxes that forbid listening.
import http from 'node:http';
import { duplexPair } from 'node:stream';

// Returns the client end of a new connection to the server.
export function connect(server) {
  const [client, remote] = duplexPair();
  server.emit('connection', remote);
  return client;
}

export function injector(app) {
  const server = http.createServer(app);
  return (method, path, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const request = http.request(
        { method, path, headers: { ...headers, connection: 'close' }, createConnection: () => connect(server) },
        (response) => {
          const chunks = [];
          response.on('data', (chunk) => chunks.push(chunk));
          response.on('error', reject);
          response.on('end', () =>
            resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }),
          );
        },
      );
      request.on('error', reject);
      request.end(body);
    });
}
