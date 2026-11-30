import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { connect, createServer as createTcp } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KEY_PARAM, createBridge, findDevServer } from '../mcp/bridge.mjs';
import { createLocal } from '../mcp/overbrim-mcp.mjs';
import { parse, run } from '../mcp/overbrim.mjs';

const listen = (server, host = '127.0.0.1') => new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)));
const freePort = async () => {
  const probe = createTcp();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  return port;
};

// A dev server as strict as Vite: it only answers to its own name, says what it was sent, and echoes WebSockets.
async function devServer() {
  const server = createServer((req, res) => {
    if (req.headers.host !== `localhost:${server.address().port}`) {
      res.writeHead(403);
      return res.end('blocked host');
    }
    if (req.url === '/moved') {
      res.writeHead(302, { location: `http://localhost:${server.address().port}/there?x=1` });
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url: req.url, headers: req.headers }));
  });
  server.on('upgrade', (req, socket) => {
    if (req.headers.host !== `localhost:${server.address().port}`) return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Origin-Seen: ${req.headers.origin || ''}\r\n\r\n`);
    socket.pipe(socket);
  });
  const port = await listen(server);
  return { server, port, close: () => { server.close(); server.closeAllConnections(); } };
}

const get = (port, path, headers = {}) =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, headers, agent: false }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });

async function withBridge(runTest) {
  const dev = await devServer();
  const bridge = createBridge({
    target: { host: '127.0.0.1', port: dev.port },
    allow: new Map([['192.168.1.20', false], ['quick.tunnel.example', true]]),
    key: 'k'.repeat(24),
  });
  const port = await listen(bridge);
  try {
    await runTest({ dev, port });
  } finally {
    bridge.close();
    bridge.closeAllConnections();
    dev.close();
  }
}

test('the bridge shows the dev server under the address the phone uses', () =>
  withBridge(async ({ dev, port }) => {
    const reply = await get(port, '/page?a=1', { host: `192.168.1.20:${port}`, origin: `http://192.168.1.20:${port}`, 'x-forwarded-for': '1.2.3.4' });
    assert.equal(reply.status, 200);
    const seen = JSON.parse(reply.body);
    assert.equal(seen.url, '/page?a=1');
    assert.equal(seen.headers.host, `localhost:${dev.port}`);
    assert.equal(seen.headers.origin, `http://localhost:${dev.port}`);
    assert.equal(seen.headers['x-forwarded-for'], undefined);
    const moved = await get(port, '/moved', { host: `192.168.1.20:${port}` });
    assert.equal(moved.headers.location, '/there?x=1');
  }));

test('the bridge refuses any host name it was not given', () =>
  withBridge(async ({ port }) => {
    for (const host of ['evil.example', `localhost:${port}`, `127.0.0.1:${port}`, 'rebound.attacker.example:80']) {
      assert.equal((await get(port, '/', { host })).status, 421, host);
    }
  }));

test('a host that needs the key gets in with it once, then by its cookie; the dev server never sees either', () =>
  withBridge(async ({ port }) => {
    const host = 'quick.tunnel.example';
    const key = 'k'.repeat(24);
    assert.equal((await get(port, '/', { host })).status, 403);
    assert.equal((await get(port, `/?${KEY_PARAM}=wrong`, { host })).status, 403);
    assert.equal((await get(port, '/', { host, cookie: 'overbrim_key=wrong' })).status, 403);
    const first = await get(port, `/level?n=2&${KEY_PARAM}=${key}`, { host });
    assert.equal(first.status, 302);
    assert.equal(first.headers.location, '/level?n=2');
    assert.match(first.headers['set-cookie'][0], /^overbrim_key=k{24}; .*HttpOnly/);
    const second = await get(port, '/level?n=2', { host, cookie: `session=abc; overbrim_key=${key}` });
    assert.equal(second.status, 200);
    assert.equal(JSON.parse(second.body).headers.cookie, 'session=abc');
    assert.ok(!second.body.includes(key));
  }));

// A WebSocket handshake by hand, then one message both ways.
const upgrade = (port, headers) =>
  new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port }, () => {
      socket.write(['GET /hmr?token=t HTTP/1.1', ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        'Upgrade: websocket', 'Connection: Upgrade', '', ''].join('\r\n'));
    });
    let data = '';
    let sent = false;
    socket.on('data', (chunk) => {
      data += chunk;
      if (data.includes('\r\n\r\n') && data.startsWith('HTTP/1.1 101') && !sent) {
        sent = true;
        socket.write('ping-through');
      }
      if (data.endsWith('ping-through') || !data.startsWith('HTTP/1.1 101')) {
        socket.destroy();
        resolve(data);
      }
    });
    socket.on('close', () => resolve(data));
  });

test('hot reload sockets go through the bridge, and only for the hosts it answers to', () =>
  withBridge(async ({ dev, port }) => {
    const passed = await upgrade(port, { Host: `192.168.1.20:${port}`, Origin: `http://192.168.1.20:${port}` });
    assert.match(passed, /^HTTP\/1\.1 101/);
    assert.ok(passed.includes(`X-Origin-Seen: http://localhost:${dev.port}`));
    assert.ok(passed.endsWith('ping-through'));
    assert.match(await upgrade(port, { Host: 'evil.example' }), /^HTTP\/1\.1 421/);
    assert.match(await upgrade(port, { Host: 'quick.tunnel.example' }), /^HTTP\/1\.1 403/);
    assert.match(await upgrade(port, { Host: 'quick.tunnel.example', Cookie: `overbrim_key=${'k'.repeat(24)}` }), /^HTTP\/1\.1 101/);
  }));

test('the dev server is found by its port', async () => {
  const dev = await devServer();
  try {
    assert.equal((await findDevServer([await freePort(), dev.port])).port, dev.port);
    assert.equal(await findDevServer([await freePort()]), null);
  } finally {
    dev.close();
  }
});

test('the command line takes a port or a local address, and nothing that is not on this computer', () => {
  assert.deepEqual(parse([]), { tunnel: false, send: true, host: undefined, port: undefined, path: '/' });
  assert.equal(parse(['5173']).port, 5173);
  assert.deepEqual([parse(['http://localhost:3000/game?level=2']).port, parse(['localhost:3000/game?level=2']).path], [3000, '/game?level=2']);
  assert.deepEqual([parse(['--tunnel', '--no-send', '--host', '10.0.0.5']).tunnel, parse(['--no-send']).send, parse(['--host', '10.0.0.5']).host], [true, false, '10.0.0.5']);
  assert.throws(() => parse(['https://example.com/']), /on this computer/);
  assert.throws(() => parse(['http://192.168.1.9:5173/']), /on this computer/);
  assert.throws(() => parse(['--nonsense']), /unknown option/);
});

const token = 'b'.repeat(40);
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
// Plays the app once on a relay: takes the next command and answers it.
async function answerOne(base) {
  const { command } = await (await fetch(`${base}/remote/poll`, { headers })).json();
  await fetch(`${base}/remote/result`, { method: 'POST', headers, body: JSON.stringify({ id: command.id, ok: true }) });
  return command;
}

async function withLocals(runTest) {
  const dir = await mkdtemp(join(tmpdir(), 'overbrim-bridge-'));
  const port = await freePort();
  const make = () => createLocal({ port, host: '127.0.0.1', bind: '127.0.0.1', dir, token, project: 'My Game', pollHold: 300 });
  const locals = [];
  try {
    await runTest({ port, make: () => { const local = make(); locals.push(local); return local; } });
  } finally {
    for (const local of locals) local.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('the command gives a link to the bridged page, and with a tunnel one that carries the key', () =>
  withLocals(async ({ make }) => {
    const dev = await devServer();
    try {
      const plain = await run({ port: dev.port, path: '/game', tunnel: false, send: false }, { local: make() });
      assert.equal(plain.mode, 'own');
      assert.match(plain.page, /^http:\/\/127\.0\.0\.1:\d+\/game$/);
      const link = new URL(plain.link);
      assert.equal(link.host, 'dev-server');
      assert.deepEqual([link.searchParams.get('token'), link.searchParams.get('remote'), link.searchParams.get('open')], [token, '1', plain.page]);
      assert.match(link.searchParams.get('url'), /^http:\/\/127\.0\.0\.1:\d+\/reports$/);
      const reply = await get(new URL(plain.page).port, '/game', { host: new URL(plain.page).host });
      assert.equal(JSON.parse(reply.body).headers.host, `localhost:${dev.port}`);
      plain.stop();

      let stopped = false;
      let origin = '';
      const local = make();
      const tunnelled = await run({ port: dev.port, path: '/game?level=2', tunnel: true, send: false },
        { local, tunnel: async (to) => { origin = to; return { url: 'https://quick.tunnel.example', stop: () => { stopped = true; } }; } });
      assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.equal(tunnelled.page, `https://quick.tunnel.example/game?level=2&${KEY_PARAM}=${local.bridgeKey}`);
      const bridgePort = new URL(origin).port;
      assert.equal((await get(bridgePort, '/', { host: 'quick.tunnel.example' })).status, 403);
      tunnelled.stop();
      assert.ok(stopped, 'stopping the command stops the tunnel');
    } finally {
      dev.close();
    }
  }));

test('a second Overbrim program works through the first, and a local address reaches the phone bridged', () =>
  withLocals(async ({ port, make }) => {
    const dev = await devServer();
    try {
      const first = make();
      const second = make();
      assert.equal(await first.start(), 'own');
      assert.equal(await second.start(), 'other');
      assert.equal((await second.status()).connected, false);
      const base = `http://127.0.0.1:${port}`;
      const [command] = await Promise.all([answerOne(base), (async () => {
        // The app is known to the relay once it has asked; give the poll a moment to arrive.
        await new Promise((resolve) => setTimeout(resolve, 100));
        return second.command('open', { url: `http://localhost:${dev.port}/game?level=2` });
      })()]);
      assert.equal(command.type, 'open');
      assert.match(command.url, /^http:\/\/127\.0\.0\.1:\d+\/game\?level=2$/);
      assert.notEqual(new URL(command.url).port, String(dev.port));
      const seen = JSON.parse((await get(new URL(command.url).port, '/game', { host: new URL(command.url).host })).body);
      assert.equal(seen.headers.host, `localhost:${dev.port}`);
    } finally {
      dev.close();
    }
  }));

test('a port taken by something else is not mistaken for an Overbrim program', () =>
  withLocals(async ({ port, make }) => {
    const stranger = createServer((req, res) => { res.writeHead(200); res.end('hello'); });
    await new Promise((resolve) => stranger.listen(port, '127.0.0.1', resolve));
    try {
      await assert.rejects(make().start(), /taken by another program/);
    } finally {
      stranger.close();
      stranger.closeAllConnections();
    }
  }));

test('the local program lists the folder it runs in as a project with a «local» link, and nothing while no page is bridged', () =>
  withLocals(async ({ port, make }) => {
    const dev = await devServer();
    try {
      const local = make();
      await local.start();
      const ask = async () => (await fetch(`http://127.0.0.1:${port}/feed`, { headers })).json();
      assert.deepEqual((await ask()).projects, []);
      const session = await run({ port: dev.port, path: '/game', tunnel: false, send: false }, { local });
      const feed = await ask();
      assert.match(feed.source, /^overbrim-[0-9a-f]{12}$/);
      assert.deepEqual(feed.projects, [{ id: 'my-game', name: 'My Game', links: [{ id: 'local', label: 'local', url: session.page }] }]);
      assert.equal((await fetch(`http://127.0.0.1:${port}/feed`)).status, 401);
      assert.equal((await ask()).source, feed.source, 'the source is the same on every answer');
    } finally {
      dev.close();
    }
  }));
