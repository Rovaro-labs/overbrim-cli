// Carries a dev server that only listens on this computer (Vite and most others, by default) to where the iPhone
// can reach it: a small HTTP + WebSocket proxy. The dev server sees requests as if they came from this computer
// (`Host: localhost:<port>`), so it needs no configuration, and hot reload keeps working.
//
// That rewriting takes away the dev server's own guard against foreign host names, so the bridge keeps one:
//   - it only ever talks to the loopback target it was made for, never to an address taken from a request;
//   - it only answers to the host names it was told it is reached by (`allow`); anything else gets 421;
//   - a host can be marked as needing the key (the public tunnel): the first visit carries `?overbrim_key=…`, which
//     becomes a cookie and is taken off the address; without it the answer is 403. The key and its cookie are never
//     passed on to the dev server.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, request } from 'node:http';
import { connect } from 'node:net';

export const KEY_PARAM = 'overbrim_key';
const COOKIE = 'overbrim_key';

const hostname = (value) => {
  const text = String(value || '').trim().toLowerCase();
  if (text.startsWith('[')) return text.slice(1, text.indexOf(']'));
  return text.split(':')[0];
};

const same = (a, b) => {
  const digest = (text) => createHash('sha256').update(String(text)).digest();
  return timingSafeEqual(digest(a), digest(b));
};

const cookies = (header) =>
  String(header || '').split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
    const at = part.indexOf('=');
    return at < 0 ? [part, ''] : [part.slice(0, at), part.slice(at + 1)];
  });

export const isLoopback = (host) => ['localhost', '127.0.0.1', '::1'].includes(String(host || '').toLowerCase().replace(/^\[|\]$/g, ''));

/// Whether something accepts connections there.
export const listening = (host, port, timeout = 400) =>
  new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (answer) => {
      socket.destroy();
      resolve(answer);
    };
    socket.setTimeout(timeout, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });

/// Where a dev server on this computer listens: `localhost` is IPv4 for some and IPv6 for others.
export async function loopbackTarget(port) {
  for (const host of ['127.0.0.1', '::1']) if (await listening(host, port)) return { host, port };
  return null;
}

export const USUAL_PORTS = [5173, 3000, 8080, 4321, 5174, 4173, 8000, 4200, 1234, 3001, 5500, 8888];

/// The first of the usual dev server ports that answers HTTP on this computer.
export const findDevServer = async (ports = USUAL_PORTS) => (await findDevServers(ports, 1))[0] || null;

/// Those of the ports that answer HTTP on this computer, in the order given, `limit` at most.
export async function findDevServers(ports = USUAL_PORTS, limit = ports.length) {
  const found = [];
  for (const port of ports) {
    if (found.length >= limit) break;
    const target = await loopbackTarget(port);
    if (!target) continue;
    const answers = await new Promise((resolve) => {
      const probe = request({ host: target.host, port, path: '/', method: 'GET', headers: { host: `localhost:${port}` }, timeout: 1500 },
        (res) => {
          res.resume();
          resolve(true);
        });
      probe.on('timeout', () => probe.destroy());
      probe.on('error', () => resolve(false));
      probe.end();
    });
    if (answers) found.push(target);
  }
  return found;
}

/// `target`: { host, port } on loopback. `allow`: a Map of the host names the bridge is reached by → whether that
/// host needs the key. `key`: the key for those that do.
export function createBridge({ target, allow = new Map(), key = '' }) {
  if (!isLoopback(target.host)) throw new Error('the bridge only carries servers on this computer');
  const upstreamHost = `localhost:${target.port}`;
  const upstreamOrigin = `http://${upstreamHost}`;

  // What to do with a request: { pass: true }, { redirect, cookie } or { status, text }.
  const gate = (req) => {
    const host = hostname(req.headers.host);
    if (!allow.has(host)) return { status: 421, text: 'This address is not one Overbrim opened for this dev server.' };
    if (!allow.get(host)) return { pass: true };
    if (key && cookies(req.headers.cookie).some(([name, value]) => name === COOKIE && same(value, key))) return { pass: true };
    const url = new URL(req.url, 'http://bridge');
    if (key && same(url.searchParams.get(KEY_PARAM) || '', key)) {
      url.searchParams.delete(KEY_PARAM);
      return { redirect: url.pathname + url.search, cookie: `${COOKIE}=${key}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax` };
    }
    return { status: 403, text: 'Open this page from the link or the QR code that Overbrim gave you.' };
  };

  // The request's headers as the dev server should see them.
  const forward = (req) => {
    const headers = { ...req.headers, host: upstreamHost };
    for (const name of ['origin', 'referer']) {
      const value = headers[name];
      if (!value) continue;
      try {
        const url = new URL(value);
        if (allow.has(url.hostname.toLowerCase())) headers[name] = upstreamOrigin + (name === 'referer' ? url.pathname + url.search : '');
      } catch {}
    }
    if (headers.cookie) {
      const kept = cookies(headers.cookie).filter(([name]) => name !== COOKIE).map(([name, value]) => `${name}=${value}`);
      if (kept.length) headers.cookie = kept.join('; ');
      else delete headers.cookie;
    }
    for (const name of Object.keys(headers)) if (name.startsWith('x-forwarded-') || name.startsWith('cf-') || name === 'cdn-loop') delete headers[name];
    return headers;
  };

  const refuse = (res, verdict) => {
    if (verdict.redirect) {
      res.writeHead(302, { location: verdict.redirect, 'set-cookie': verdict.cookie, 'cache-control': 'no-store' });
      return res.end();
    }
    res.writeHead(verdict.status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(verdict.text + '\n');
  };

  const server = createServer((req, res) => {
    const verdict = gate(req);
    if (!verdict.pass) return refuse(res, verdict);
    const upstream = request({ host: target.host, port: target.port, method: req.method, path: req.url, headers: forward(req) }, (answer) => {
      const headers = { ...answer.headers };
      // A redirect to the dev server's own address would take the phone to its own localhost.
      if (typeof headers.location === 'string') {
        headers.location = headers.location.replace(/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+(?=\/|$)/i, (origin) =>
          (origin.toLowerCase().endsWith(`:${target.port}`) ? '' : origin)) || '/';
      }
      res.writeHead(answer.statusCode, answer.statusMessage, headers);
      answer.pipe(res);
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`The dev server on port ${target.port} is not answering.\n`);
    });
    req.pipe(upstream);
  });

  // WebSockets (hot reload): the same request line and headers, then bytes both ways.
  server.on('upgrade', (req, socket, head) => {
    const verdict = gate(req);
    if (!verdict.pass) {
      socket.end(`HTTP/1.1 ${verdict.redirect ? 403 : verdict.status} Refused\r\nConnection: close\r\n\r\n`);
      return;
    }
    const upstream = connect({ host: target.host, port: target.port }, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [name, value] of Object.entries(forward(req))) {
        for (const one of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${one}`);
      }
      upstream.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });

  return server;
}
