import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';

const HOP = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade'];

function cleanHeaders(headers) {
  const result = { ...headers };
  const connection = String(headers.connection || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
  for (const key of [...HOP, ...connection, 'forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto']) {
    delete result[key];
  }
  return result;
}

function normalizeUpstream(upstream) {
  const target = new URL(upstream);
  if (target.protocol !== 'https:' || target.username || target.password || target.search || target.hash) {
    throw new Error('UPSTREAM must be an HTTPS URL without credentials, query or fragment');
  }
  return target;
}

function normalizeProxy(proxy) {
  if (!proxy) return null;
  const gateway = new URL(proxy);
  if (gateway.protocol !== 'http:' || gateway.username || gateway.password) {
    throw new Error('PROXY must be an HTTP proxy URL without credentials');
  }
  return gateway;
}

function createDirectAgent(target, ca) {
  return new https.Agent({
    keepAlive: true,
    maxSockets: 64,
    servername: target.hostname,
    ...(ca ? { ca } : {}),
  });
}

function createConnectAgent(target, gateway, ca) {
  const agent = new https.Agent({ keepAlive: true, maxSockets: 64 });
  agent.createConnection = (_options, callback) => {
    const authority = `${target.hostname}:${target.port || 443}`;
    let settled = false;
    const done = (err, socket) => {
      if (settled) return;
      settled = true;
      callback(err, socket);
    };
    const connect = http.request({
      hostname: gateway.hostname,
      port: gateway.port || 80,
      method: 'CONNECT',
      path: authority,
      headers: { Host: authority },
      agent: false,
    });
    connect.setTimeout(15000, () => connect.destroy(new Error('Proxy CONNECT timeout')));
    connect.once('error', done);
    connect.once('connect', (response, socket, head) => {
      connect.setTimeout(0);
      if (response.statusCode !== 200) {
        socket.destroy();
        done(new Error(`Proxy CONNECT returned ${response.statusCode}`));
        return;
      }
      if (head.length) socket.unshift(head);
      const secure = tls.connect({
        socket,
        servername: target.hostname,
        ...(ca ? { ca } : {}),
        ALPNProtocols: ['http/1.1'],
      });
      secure.setTimeout(15000, () => secure.destroy(new Error('TLS handshake timeout')));
      secure.once('error', done);
      secure.once('secureConnect', () => {
        secure.setTimeout(0);
        done(null, secure);
      });
    });
    connect.end();
  };
  return agent;
}

export function createProxy({ upstream, proxy, idleTimeout = 300000, ca } = {}) {
  if (!upstream) throw new Error('upstream is required');
  const target = normalizeUpstream(upstream);
  const gateway = normalizeProxy(proxy);
  const agent = gateway ? createConnectAgent(target, gateway, ca) : createDirectAgent(target, ca);
  const upstreamBase = target.origin + target.pathname.replace(/\/$/, '');

  const server = http.createServer((req, res) => {
    // No CORS: this is a server-to-server loopback endpoint, not a public web proxy.
    if (req.headers.origin || !/^\/(?!\/)/.test(req.url || '')) {
      req.resume();
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('Only local server-to-server requests are supported\n');
      return;
    }
    if (req.url === '/healthz') {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        ok: true,
        upstream: upstreamBase,
        proxy: gateway ? gateway.origin : null,
        mode: gateway ? 'connect-proxy' : 'direct',
        note: 'Local health only; upstream not checked',
      }));
      return;
    }

    const headers = cleanHeaders(req.headers);
    headers.host = target.host;
    const path = target.pathname.replace(/\/$/, '') + req.url;
    const outgoing = https.request({
      hostname: target.hostname,
      port: target.port || 443,
      path,
      method: req.method,
      headers,
      agent,
    }, incoming => {
      res.writeHead(incoming.statusCode || 502, cleanHeaders(incoming.headers));
      res.flushHeaders();
      incoming.on('error', () => res.destroy());
      incoming.on('aborted', () => res.destroy());
      incoming.pipe(res); // Backpressure and SSE chunks are preserved, no buffering.
    });

    outgoing.setTimeout(idleTimeout, () => outgoing.destroy(new Error('Upstream idle timeout')));
    outgoing.on('error', error => {
      // Never log API keys, request bodies, query strings or upstream error text.
      console.error(`Upstream transport error: ${error.code || error.name}`);
      if (res.headersSent) res.destroy();
      else {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          error: {
            type: 'proxy_error',
            message: 'Forwarding failed. Check upstream and proxy settings.',
          },
        }));
      }
    });
    req.on('aborted', () => outgoing.destroy());
    res.on('close', () => { if (!res.writableFinished) outgoing.destroy(); });
    req.pipe(outgoing);
  });

  server.requestTimeout = 300000;
  server.headersTimeout = 30000;
  server.on('connect', (_req, socket) => socket.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n'));
  server.on('close', () => agent.destroy());
  return server;
}

function readEnv(name, ...aliases) {
  for (const key of [name, ...aliases]) {
    const value = process.env[key];
    if (value) return value;
  }
  return undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 8787);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
  const host = process.env.HOST || '127.0.0.1';
  const upstream = readEnv('UPSTREAM');
  if (!upstream) throw new Error('UPSTREAM is required, e.g. UPSTREAM=https://example.com');
  const proxy = readEnv('PROXY', 'FORWARD_PROXY', 'CLASH_PROXY');
  const server = createProxy({ upstream, proxy });
  server.on('error', error => { console.error(error.message); process.exit(1); });
  server.listen(port, host, () => {
    const target = new URL(upstream);
    const base = target.origin + target.pathname.replace(/\/$/, '');
    console.log(`Local forwarding endpoint: http://${host}:${port}`);
    console.log(`Upstream: ${base}`);
    console.log(`Proxy: ${proxy || '(direct)'}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
