#!/usr/bin/env node
// MCP server (stdio) for the Overbrim iPhone app, run on the owner's computer by their assistant (Claude Code,
// Claude Desktop, any MCP client):
//
//   { "mcpServers": { "overbrim": { "command": "npx", "args": ["overbrim-mcp"] } } }
//
// It is also the app's dev server, on the local network: the app (developer mode, «Remote control» on) asks it for
// commands the same way it asks `server/reports.mjs`, so nothing leaves the network. Pairing: open
// http://localhost:<port>/ on the computer and read the QR code with the iPhone's camera; that page only answers
// to the computer itself, because it carries the token.
//
// A page on this computer (`http://localhost:5173`) is carried to the phone through a bridge (`mcp/bridge.mjs`),
// so `page` with `open` takes the dev server's own address. When another Overbrim program already holds the port
// (the `overbrim` command a person runs, or a second assistant), this one works through it instead of failing.
//
//   OVERBRIM_PORT  port to listen on (9124)
//   OVERBRIM_HOST  address the iPhone reaches this computer at (first LAN address)
//   OVERBRIM_BIND  address to listen on (0.0.0.0: every network of this computer)
//   OVERBRIM_DIR   where reports and videos are kept (~/Overbrim)
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import QRCode from 'qrcode';
import { createApp } from '../server/reports.mjs';
import { createBridge, isLoopback, loopbackTarget } from './bridge.mjs';
import { createTools } from '../server/tools.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const lanAddress = () => {
  const addresses = Object.values(networkInterfaces()).flat().filter((entry) => entry && entry.family === 'IPv4' && !entry.internal);
  const home = addresses.find((entry) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address));
  return (home || addresses[0] || { address: '127.0.0.1' }).address;
};

// The token is kept so the app stays paired when the assistant starts this program again.
const savedToken = () => {
  const folder = join(homedir(), '.config', 'overbrim-mcp');
  const file = join(folder, 'token');
  try {
    const token = readFileSync(file, 'utf8').trim();
    if (token.length >= 32) return token;
  } catch {}
  const token = randomBytes(32).toString('hex');
  mkdirSync(folder, { recursive: true });
  writeFileSync(file, token + '\n', { mode: 0o600 });
  return token;
};

const text = (value) => ({ content: [{ type: 'text', text: String(value) }] });

const pairingPage = (link, qr) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Overbrim · pair the iPhone</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f1b2d; color: #eef3fa;
         font: 17px/1.5 -apple-system, system-ui, sans-serif; }
  main { max-width: 24rem; padding: 2rem; text-align: center; }
  svg { width: 16rem; height: 16rem; border-radius: 1rem; background: #fff; }
  p { margin: 0.8rem 0; color: #b9c6d8; }
  code { font-size: 0.75rem; word-break: break-all; color: #7f8ea3; }
</style>
<main>
  <h1>Overbrim</h1>
  <p>Read this code with the iPhone's camera and open it in Overbrim. The phone and this computer must be on the same network.</p>
  ${qr}
  <p>Keep Overbrim open while your assistant works: it only answers in the foreground.</p>
  <p><code>${link.replace(/&/g, '&amp;')}</code></p>
</main>
</html>`;

export function createLocal({ port = 9124, host = lanAddress(), bind = '0.0.0.0', dir = join(homedir(), 'Overbrim'), token = savedToken(),
  project = basename(process.cwd()), pollHold } = {}) {
  const publicUrl = `http://${host}:${port}`;
  const reports = join(dir, 'reports');
  // The feed for the app's list: the folder this runs in as a project, with the dev servers bridged from it as its
  // links («local»). The source is this computer's, the same on every run (it comes from the kept token), so the
  // app updates the link when the address changes and never touches what another dev server listed. A tunnel's
  // address is left out: it changes on every run and carries the key.
  const bridges = new Map();
  const feedSource = `overbrim-${createHash('sha256').update(`${token}:feed`).digest('hex').slice(0, 12)}`;
  const feed = () => {
    const links = [...bridges.values()].map((bridge, index) => ({
      id: index === 0 ? 'local' : `local-${bridge.target.port}`,
      label: index === 0 ? 'local' : `local :${bridge.target.port}`,
      url: bridge.url + (bridge.path || '/'),
    }));
    const id = project.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
    return { source: feedSource, projects: links.length ? [{ id, name: project, links }] : [] };
  };
  const app = createApp({ dir: reports, token, publicUrl, feed, ...(pollHold ? { pollHold } : {}) });
  const link = `overbrim://dev-server?url=${encodeURIComponent(`${publicUrl}/reports`)}&token=${encodeURIComponent(token)}&remote=1`;
  const pairingUrl = `http://localhost:${port}/`;
  const howToPair = `Ask the owner to open ${pairingUrl} on this computer, read the QR code with the iPhone's camera and accept in ` +
    'Overbrim. The app must stay open in the foreground, on the same network as this computer.';

  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    if (req.method === 'GET' && pathname === '/' && local) {
      const qr = await QRCode.toString(link, { type: 'svg', margin: 2 });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(pairingPage(link, qr));
      return;
    }
    return app(req, res);
  });

  // The relay the commands go through: this program's own, or, when another Overbrim program on this computer
  // already holds the port, that one (asked over HTTP with the shared token, as `server/remote.mjs` does).
  const own = {
    send: (body, timeout) => app.remote.send(body, timeout),
    status: async () => app.remote.status(),
  };
  const other = (base) => {
    const ask = async (path, body) => {
      const response = await fetch(base + path, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const reply = await response.json().catch(() => ({}));
      if (!response.ok) throw Object.assign(new Error(reply.error || `the relay answered ${response.status}`), { status: response.status });
      return reply;
    };
    return { send: (body, timeout) => ask('/remote/command', { ...body, timeout }), status: () => ask('/remote/status') };
  };
  let relay = own;
  let mode = 'own';

  // Bridges to dev servers on this computer, one per port, kept for as long as the program runs.
  // `reach`: the host names the bridges answer to → whether that host needs the key (a public tunnel does).
  const reach = new Map([[host.toLowerCase(), false]]);
  const bridgeKey = createHash('sha256').update(`${token}:bridge`).digest('hex').slice(0, 24);
  const expose = async (targetPort) => {
    if (bridges.has(targetPort)) return bridges.get(targetPort);
    const target = await loopbackTarget(targetPort);
    if (!target) throw new Error(`Nothing is listening on port ${targetPort} of this computer. Start the dev server first.`);
    const bridge = createBridge({ target, allow: reach, key: bridgeKey });
    const listen = (wanted) => new Promise((resolve, reject) => {
      bridge.once('error', reject);
      bridge.listen(wanted, bind, () => {
        bridge.off('error', reject);
        resolve();
      });
    });
    // The same port every time when it is free, so an address saved on the phone keeps working.
    const preferred = targetPort + 10000 < 65536 ? targetPort + 10000 : 0;
    await listen(preferred).catch((error) => (error.code === 'EADDRINUSE' && preferred ? listen(0) : Promise.reject(error)));
    const entry = { server: bridge, target, port: bridge.address().port, url: `http://${host}:${bridge.address().port}` };
    bridges.set(targetPort, entry);
    return entry;
  };
  /// An address of this computer as the phone can reach it; any other address as it is.
  const reachable = async (address) => {
    let url;
    try {
      url = new URL(String(address));
    } catch {
      return address;
    }
    if (url.protocol !== 'http:' || !isLoopback(url.hostname)) return address;
    const bridge = await expose(Number(url.port) || 80);
    return bridge.url + url.pathname + url.search + url.hash;
  };

  const command = async (type, fields = {}, timeout = 30000) => {
    try {
      const sent = type === 'open' && fields.url ? { ...fields, url: await reachable(fields.url) } : fields;
      const reply = await relay.send({ type, ...sent }, timeout);
      if (reply.ok === false) throw new Error(reply.error || 'the app could not do it');
      return reply;
    } catch (error) {
      if (error.status === 409) throw new Error(`The Overbrim app is not connected. ${howToPair}`);
      if (error.status === 504) throw new Error('The app did not answer: it may be in the background or locked. Ask the owner to bring Overbrim to the front.');
      throw error;
    }
  };
  const tools = createTools({ command, status: () => relay.status(), dir, howToPair });

  /// Starts listening. When the port is taken by another Overbrim program that knows the same token, works through
  /// it; by anything else, fails. Answers 'own' or 'other'.
  const start = () => new Promise((resolve, reject) => {
    if (server.listening || mode === 'other') return resolve(mode);
    server.once('error', async (error) => {
      if (error.code !== 'EADDRINUSE') return reject(error);
      const candidate = other(`http://127.0.0.1:${port}`);
      try {
        // Only a relay of ours, with the same token, says whether the app is connected.
        if (typeof (await candidate.status()).connected !== 'boolean') throw new Error('not a relay');
      } catch {
        return reject(new Error(`port ${port} is taken by another program; set OVERBRIM_PORT to a free one`));
      }
      relay = candidate;
      mode = 'other';
      resolve(mode);
    });
    server.listen(port, bind, () => resolve(mode));
  });

  const close = () => {
    for (const bridge of bridges.values()) {
      bridge.server.close();
      bridge.server.closeAllConnections();
    }
    bridges.clear();
    if (server.listening) {
      server.close();
      server.closeAllConnections();
    }
  };

  const call = async (name, args = {}) => {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) return { ...text(`unknown tool ${name}`), isError: true };
    try {
      return await tool.run(args || {});
    } catch (error) {
      return { ...text(error.message), isError: true };
    }
  };

  return {
    server, port, host, bind, pairingUrl, link, tools, call, command, token, start, close, expose, reach, bridgeKey,
    status: () => relay.status(),
    get mode() { return mode; },
  };
}

// One JSON-RPC message of the MCP protocol; `null` when it needs no answer.
export async function handleRpc(local, message) {
  const { id, method, params = {} } = message;
  const result = (value) => ({ jsonrpc: '2.0', id, result: value });
  if (id === undefined || id === null) return null;
  switch (method) {
    case 'initialize':
      return result({
        protocolVersion: params.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'overbrim', version: VERSION },
        instructions: 'Drives the Overbrim app on the owner\'s iPhone, a full-screen web view for testing web pages and games on the ' +
          'real device. Call `status` first. Bracket a task with `owner` say … done. To spend few tokens: chain steps with ' +
          '`sequence`, use `wait` instead of polling, and prefer `game`, `inspect` or a cropped screenshot to a full picture.',
      });
    case 'ping':
      return result({});
    case 'tools/list':
      return result({ tools: local.tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    case 'tools/call':
      return result(await local.call(params.name, params.arguments));
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } };
  }
}

export const fromEnvironment = () => ({
  port: Number(process.env.OVERBRIM_PORT) || undefined,
  host: process.env.OVERBRIM_HOST || undefined,
  bind: process.env.OVERBRIM_BIND || undefined,
  dir: process.env.OVERBRIM_DIR || undefined,
});

/// The MCP server over standard input and output, until the assistant closes them.
export function serveStdio(local = createLocal(fromEnvironment())) {
  // Standard output belongs to the protocol: everything for people goes to standard error.
  local.start().then(
    (mode) => console.error(mode === 'own'
      ? `overbrim-mcp: the iPhone connects to ${local.host}:${local.port}; pair it at ${local.pairingUrl}`
      : `overbrim-mcp: working through the Overbrim program already running on port ${local.port}`),
    (error) => console.error(`overbrim-mcp: ${error.message}`));
  const lines = createInterface({ input: process.stdin });
  lines.on('line', async (line) => {
    if (!line.trim()) return;
    let reply;
    try {
      reply = await handleRpc(local, JSON.parse(line));
    } catch (error) {
      reply = { jsonrpc: '2.0', id: null, error: { code: -32700, message: error.message } };
    }
    if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
  });
  lines.on('close', () => process.exit(0));
}

// Run as a program (npx starts it through a link, so the real path is what counts), not imported.
export const isProgram = (meta) => {
  try {
    return meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
};

if (isProgram(import.meta)) serveStdio();
