import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxy } from './proxy.mjs';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); });

function request(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('generic forwarding: CONNECT proxy, direct mode, SSE, status preservation, isolation, and failures', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'proxy-forward-test-'));
  const sockets = new Set();
  let upstream, clash, proxyServer, directServer, failedServer;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
      '-keyout', join(dir, 'key'), '-out', join(dir, 'cert')], { stdio: 'ignore' });
    const ca = readFileSync(join(dir, 'cert'));

    let seen;
    upstream = https.createServer({ key: readFileSync(join(dir, 'key')), cert: ca }, (req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        seen = { path: req.url, method: req.method, headers: req.headers, body };
        if (req.url?.includes('/stream')) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: first\n\n');
          setTimeout(() => res.end('data: [DONE]\n\n'), 250);
        } else {
          res.writeHead(401, { 'content-type': 'application/json' });
          res.end('{"error":"test upstream"}');
        }
      });
    });
    const upstreamPort = await listen(upstream);

    let connects = 0;
    clash = http.createServer();
    clash.on('connect', (req, client, head) => {
      connects++;
      assert.equal(req.url, `localhost:${upstreamPort}`);
      const remote = net.connect(upstreamPort, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) remote.write(head);
        remote.pipe(client);
        client.pipe(remote);
      });
      for (const socket of [remote, client]) {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => { remote.destroy(); client.destroy(); });
      }
    });
    const clashPort = await listen(clash);

    proxyServer = createProxy({
      upstream: `https://localhost:${upstreamPort}/prefix`,
      proxy: `http://127.0.0.1:${clashPort}`,
      ca,
    });
    const proxyPort = await listen(proxyServer);

    const health = await request(proxyPort, '/healthz');
    assert.equal(health.status, 200);
    const healthBody = JSON.parse(health.text);
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.upstream, `https://localhost:${upstreamPort}/prefix`);
    assert.equal(healthBody.proxy, `http://127.0.0.1:${clashPort}`);
    assert.equal(healthBody.mode, 'connect-proxy');
    assert.equal(connects, 0);

    const result = await request(proxyPort, '/v1/chat/completions?q=1', {
      method: 'POST',
      headers: {
        authorization: 'Bearer dummy-test-key',
        'content-type': 'application/json',
        'proxy-authorization': 'must-not-forward',
        'x-forwarded-for': 'must-not-forward',
      },
      body: '{"stream":true}',
    });
    assert.equal(result.status, 401);
    assert.equal(seen.path, '/prefix/v1/chat/completions?q=1');
    assert.equal(seen.method, 'POST');
    assert.equal(seen.body, '{"stream":true}');
    assert.equal(seen.headers.authorization, 'Bearer dummy-test-key');
    assert.equal(seen.headers['proxy-authorization'], undefined);
    assert.equal(seen.headers['x-forwarded-for'], undefined);
    assert.equal(seen.headers.host, `localhost:${upstreamPort}`);

    await new Promise((resolve, reject) => {
      http.get(`http://127.0.0.1:${proxyPort}/stream`, res => {
        let first = false;
        res.once('data', chunk => {
          first = true;
          assert.equal(chunk.toString(), 'data: first\n\n');
        });
        res.on('end', () => { assert.ok(first); resolve(); });
        res.on('error', reject);
      }).on('error', reject);
    });
    assert.ok(connects > 0);

    assert.equal((await request(proxyPort, '/v1/models', { headers: { origin: 'https://example.com' } })).status, 403);
    assert.equal((await request(proxyPort, '//example.com/')).status, 403);

    directServer = createProxy({
      upstream: `https://localhost:${upstreamPort}/direct`,
      ca,
    });
    const directPort = await listen(directServer);
    const directHealth = JSON.parse((await request(directPort, '/healthz')).text);
    assert.equal(directHealth.mode, 'direct');
    assert.equal(directHealth.proxy, null);
    const directResult = await request(directPort, '/ok', { method: 'GET' });
    assert.equal(directResult.status, 401);
    assert.equal(seen.path, '/direct/ok');

    failedServer = createProxy({
      upstream: `https://localhost:${upstreamPort}`,
      proxy: `http://127.0.0.1:${upstreamPort}`,
      ca,
    });
    const failedPort = await listen(failedServer);
    assert.equal((await request(failedPort, '/v1/models')).status, 502);

    assert.throws(() => createProxy({}), /upstream is required/);
    assert.throws(() => createProxy({ upstream: 'http://example.com' }), /HTTPS URL/);
    assert.throws(() => createProxy({ upstream: 'https://example.com', proxy: 'socks5://127.0.0.1:1080' }), /HTTP proxy URL/);
  } finally {
    for (const socket of sockets) socket.destroy();
    for (const server of [proxyServer, directServer, failedServer, clash, upstream]) if (server) await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});
