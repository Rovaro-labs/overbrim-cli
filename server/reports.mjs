// Receives the app's «Report» (screenshot or video + console + device details) and keeps each one in its own folder.
// Loopback only; published by the sites gateway as a public site, so every request is checked here:
//   POST /reports   needs `Authorization: Bearer <token>`
//   GET  /setup     only for the signed-in owner (`x-sites-owner: 1`, set by the gateway): a link that
//                   configures the app with this server's address and token
//   GET  /demo/<name>.html   public: design mock-ups in `server/demo/` shown to the owner before they are built
//                            (and the scripts beside them, /demo/<name>.js)
//   GET  /.well-known/apple-app-site-association  public: tells iOS that `/open` links belong to the app (`APP_ID`,
//                   team id + bundle id), so a tap goes straight to it without the browser in between
//   GET  /open/<host>/<path>  public: the same page for `https://<host>/<path>`, the form meant for sharing
//   GET  /open?url=<address>  public: a page that hands an http(s) address to the app (`overbrim://open?url=…`), so
//                   a link written in a chat opens the page in Overbrim; `openLink` builds such a link
//   GET  /feed      needs the token: the projects and their links for the app's list (`server/feed.mjs`), when the
//                   server was given a `feed` to ask (here: the file named by `FEED_FILE`)
//   GET  /pad/…     public: the iPhone as the controller of a game in a computer's browser (`server/pad-assets.mjs`;
//                   its WebSocket relay, `/pad/ws`, is `server/pad-relay.mjs`, on the server's upgrade event)
// Remote control (same bearer token; `server/remote.mjs` is the command line for it):
//   GET  /remote/poll     the app asks for the next command; held until there is one or the hold runs out
//   POST /remote/result   the app answers a command
//   POST /remote/command  queues a command for the app and answers with its result
//   GET  /remote/status   whether the app is asking for commands
import { createServer } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cleanFeed } from './feed.mjs';

const MAX_BODY = 30 * 1024 * 1024;
const KEEP = 50;
const DEMOS = join(dirname(fileURLToPath(import.meta.url)), 'demo');

const digest = (text) => createHash('sha256').update(text).digest();
const sameToken = (a, b) => timingSafeEqual(digest(a), digest(b));

const send = (res, status, body, type = 'application/json') => {
  res.writeHead(status, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
};

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

const escapeHtml = (text) =>
  text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/// The address to write in a chat so a tap opens `url` in the app; null when `url` is not an http(s) address.
export const openTarget = (text) => {
  try {
    const url = new URL(String(text || '').trim());
    return ['http:', 'https:'].includes(url.protocol) && url.hostname ? url : null;
  } catch {
    return null;
  }
};

/// The page a path-form link names: `rest` is what follows `/open/` exactly as it was written (`game.example`,
/// `game.example/play?room=AB12#top`), and the page is always https. The first stretch must read as a plain host
/// name (letters, digits, hyphens, at least one dot, a port if any) BEFORE anything is put together, so nothing
/// in it can move the host elsewhere (`a.example@evil.example`, a backslash, `%2F`, a second slash). The open
/// page runs this same text in the browser (`targetFromPath.toString()`), and `OverbrimApp.open` follows the same
/// rule in Swift: change the three together.
export function targetFromPath(rest) {
  const found = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(:[0-9]{1,5})?(?=[/?#]|$)/i.exec(String(rest));
  if (!found) return null;
  try {
    const url = new URL('https://' + rest);
    return url.hostname === found[1].toLowerCase() && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

/// `path: true` writes the short form (`…/open/game.example/play`) when the page is https and reads back as itself;
/// anything else (http on the local network, a host the short form does not take) keeps `?url=`. Builds up to 24
/// only open `?url=` links directly, so the short form is asked for, not the default.
export const openLink = (publicUrl, text, { path = false } = {}) => {
  const url = openTarget(text);
  if (!url) return null;
  if (path && url.protocol === 'https:') {
    const bare = url.pathname === '/' && !url.search && !url.hash;
    const rest = url.href.slice('https://'.length, bare ? -1 : undefined);
    if (targetFromPath(rest)?.href === url.href) return `${publicUrl}/open/${rest}`;
  }
  return `${publicUrl}/open?url=${encodeURIComponent(url.href)}`;
};

/// What iOS reads to hand `/open` links of a domain to the app.
export const association = (appId) => ({
  applinks: { details: [{ appIDs: [appId], components: [{ '/': '/open' }, { '/': '/open/*' }] }] },
});

// Chats only make http(s) links tappable, so the app's own scheme needs this page in between. It goes to the app
// by itself; Safari asks first, and the button is there for when it does not (an in-app browser, a second visit).
// Whoever has no app stays on this page: after a moment it says so and puts the way on first (`installUrl` when
// there is one, else the browser). Off an iPhone or iPad nothing is tried. `appStoreId` adds Safari's own banner
// («View in the App Store» / «Open»), which only exists for an app published in the App Store.
// Without `url` the page reads the address from its own (`/open/<host>/…` or `?url=`) in the browser, so a host
// of plain files can serve it (`scripts/site.mjs`): nothing from the address is ever written as markup, only as
// text and as the two links, and only once it has read as an http(s) address. `head` is extra markup for that
// site's own head (its visit counter), which needs to be told where it is asked from: `referrer` then names the
// site alone (`strict-origin`), never the address; the link to the page itself stays `noreferrer`.
// The app icon's filament, drawn as light above the open page's words.
const FILAMENT = 'M 230 660 C 230 360, 420 250, 530 370 C 640 490, 570 660, 460 610 C 350 560, 440 390, 610 420 C 740 442, 794 540, 794 690';

export const openPage = (url, { installUrl, appStoreId, head = '', referrer = 'no-referrer' } = {}) => {
  const app = url ? `overbrim://open?url=${encodeURIComponent(url.href)}` : '';
  const banner = appStoreId ? `\n<meta name="apple-itunes-app" content="app-id=${appStoreId}${url ? `, app-argument=${escapeHtml(app)}` : ''}">` : '';
  const host = url ? escapeHtml(url.host) : '';
  const href = url ? escapeHtml(url.href) : '';
  const read = url ? '' : `
  ${targetFromPath.toString()}
  const asked = (() => {
    if (location.pathname.startsWith('/open/')) return targetFromPath(location.href.slice(location.origin.length + '/open/'.length));
    try {
      const url = new URL((new URLSearchParams(location.search).get('url') || '').trim());
      return ['http:', 'https:'].includes(url.protocol) && url.hostname ? url : null;
    } catch {
      return null;
    }
  })();
  if (asked) {
    document.title = 'Overbrim · ' + asked.host;
    id('host').textContent = asked.host;
    id('address').textContent = asked.href;
    id('app').href = 'overbrim://open?url=' + encodeURIComponent(asked.href);
    id('web').href = asked.href;
  } else {
    id('host').textContent = 'Overbrim';
    id('wrong').hidden = false;
    id('app').hidden = id('web').hidden = true;
  }`;
  const get = installUrl
    ? `\n  <a class="store" id="get" href="${escapeHtml(installUrl)}"><img class="en" src="https://overbrim.app/assets/app-store-en.svg" alt="Download on the App Store" width="150" height="50"><img class="es" src="https://overbrim.app/assets/app-store-es.svg" alt="Consíguelo en el App Store" width="150" height="50"></a>`
    : '';
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="referrer" content="${referrer}">${banner}${head}
<title>Overbrim${url ? ` · ${host}` : ''}</title>
<style>
  /* The app's look: one warm light on near-black; the button is lit, never a flat fill. The display face comes from
     the product site's /assets (elsewhere the system's own stands in). */
  @font-face { font-family: 'Bricolage'; src: url('/assets/bricolage.woff2') format('woff2'); font-weight: 200 800;
               font-stretch: 75% 100%; font-display: swap; }
  html { background: #070504; color-scheme: dark; }
  body { margin: 0; min-height: 100vh; min-height: 100svh; display: grid; place-items: center; color: #cdbfae;
         font: 17px/1.5 -apple-system, system-ui, sans-serif; -webkit-font-smoothing: antialiased;
         background: radial-gradient(70% 45% at 50% 38%, #ff7a1a1f, #0000 70%), #070504; }
  main { width: min(100%, 24rem); padding: max(2rem, env(safe-area-inset-top)) 1.5rem 2rem; text-align: center; box-sizing: border-box; }
  .mark { display: block; width: 3.4rem; height: 2.6rem; margin: 0 auto 1.6rem; overflow: visible; }
  h1 { margin: 0 0 0.3rem; color: #fff1d6; font: 800 2.1rem/1 'Bricolage', 'Arial Narrow', sans-serif; font-stretch: 80%;
       letter-spacing: -0.01em; overflow-wrap: anywhere; }
  p { margin: 0.6rem 0; color: #9c8d7c; font-size: 0.9rem; overflow-wrap: anywhere; }
  p.note { margin-top: 1.6rem; color: #e9dfd2; font-size: 1rem; }
  a.button { display: block; margin-top: 1.8rem; padding: 0.95rem 1.2rem; border-radius: 1rem; border: 1px solid #ff7a1a;
             background: #ff7a1a14; color: #fff1d6; font-weight: 600; text-decoration: none;
             box-shadow: 0 0 1.4rem #ff7a1a59, inset 0 0 1.1rem #ff7a1a2e; }
  a.plain { display: block; margin-top: 1.2rem; color: #b9aa97; text-underline-offset: 0.25em; }
  /* Apple's own badge (the product site's files), one per language. */
  a.store { display: block; margin-top: 1.6rem; }
  a.store img { display: block; height: 3.2rem; width: auto; margin: 0 auto; }
  html[lang="es"] a.store .en, html:not([lang="es"]) a.store .es { display: none; }
  [hidden] { display: none !important; }
</style>
<main>
  <svg class="mark" viewBox="40 120 944 760" aria-hidden="true"><defs><filter id="glow" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="34"/></filter></defs><g fill="none" stroke-linecap="round"><path d="${FILAMENT}" stroke="#ff7a1a" stroke-width="120" opacity="0.6" filter="url(#glow)"/><path d="${FILAMENT}" stroke="#ff7a1a" stroke-width="56"/><path d="${FILAMENT}" stroke="#fff1d6" stroke-width="20"/></g></svg>
  <h1 id="host">${host}</h1>
  <p id="address">${href}</p>
  <p class="note" id="wrong" hidden data-en="This link does not lead to a web page." data-es="Este enlace no lleva a ninguna página web."></p>
  <p class="note" id="missing" hidden data-en="Nothing opened? This link needs the Overbrim app, and it is not on this device." data-es="¿No se ha abierto nada? Este enlace necesita la app Overbrim, y no está en este dispositivo."></p>
  <p class="note" id="other" hidden data-en="Overbrim is an iPhone app. You can open the page in the browser." data-es="Overbrim es una app para iPhone. Puedes abrir la página en el navegador."></p>
  <a class="button" id="app" href="${escapeHtml(app)}" data-en="Open in Overbrim" data-es="Abrir en Overbrim">Open in Overbrim</a>${get}
  <a class="plain" id="web" href="${href}" rel="noreferrer" data-en="Open in the browser" data-es="Abrir en el navegador">Open in the browser</a>
</main>
<script>
  const words = (navigator.language || '').toLowerCase().startsWith('es') ? 'es' : 'en';
  document.documentElement.lang = words;
  for (const node of document.querySelectorAll('[data-en]')) node.textContent = node.dataset[words];
  const id = (name) => document.getElementById(name);${read}
  const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  // The app did not take the link: say what is missing and put the way that works first.
  const stayed = (note) => {
    id(note).hidden = false;
    id('app').className = 'plain';
    id('app').hidden = !apple;
    if (!id('get')) id('web').className = 'button';
  };
  if (apple${url ? '' : ' && asked'}) {
    // When the app opens, this page goes to the background and the wait is dropped.
    let wait = setTimeout(() => { if (!document.hidden) stayed('missing'); }, 1500);
    document.addEventListener('visibilitychange', () => { if (document.hidden) clearTimeout(wait); });
    location.href = id('app').href;
  } else if (${url ? 'true' : 'asked'}) {
    stayed('other');
  }
</script>
</html>`;
};

const setupPage = (publicUrl, token) => {
  const link = `overbrim://dev-server?url=${encodeURIComponent(`${publicUrl}/reports`)}&token=${encodeURIComponent(token)}`;
  return `<!doctype html>
<html lang="es">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Overbrim · servidor de desarrollo</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f1b2d; color: #eef3fa;
         font: 17px/1.5 -apple-system, system-ui, sans-serif; }
  main { max-width: 22rem; padding: 2rem; text-align: center; }
  a { display: block; margin: 1.5rem 0; padding: 0.9rem 1.2rem; border-radius: 0.8rem; background: #f2b84b;
      color: #0f1b2d; font-weight: 600; text-decoration: none; }
  p { margin: 0.6rem 0; color: #b9c6d8; }
</style>
<main>
  <h1>Overbrim</h1>
  <p>Abre esta página dentro de Overbrim y pulsa el botón. La app guardará la dirección y el token de este servidor.</p>
  <a href="${escapeHtml(link)}">Conectar esta app</a>
  <p>Después, «Informe» («Report» en inglés) en el menú de tres dedos envía aquí la captura y la consola.</p>
</main>
</html>`;
};

async function saveReport(dir, report) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let host = 'page';
  try {
    host = new URL(String(report.url)).hostname.replace(/[^a-z0-9.-]/gi, '').slice(0, 60) || 'page';
  } catch {}
  const id = `${stamp}-${host}`;
  const folder = join(dir, id);
  await mkdir(folder, { recursive: true });
  const { screenshot, video, console: consoleText, network, performanceLog, ...details } = report;
  await writeFile(join(folder, 'report.json'), JSON.stringify(details, null, 2) + '\n');
  if (typeof consoleText === 'string') await writeFile(join(folder, 'console.txt'), consoleText + '\n');
  if (typeof network === 'string' && network) await writeFile(join(folder, 'network.txt'), network + '\n');
  if (typeof performanceLog === 'string' && performanceLog) await writeFile(join(folder, 'performance.txt'), performanceLog + '\n');
  if (typeof video === 'string') await writeFile(join(folder, 'video.mp4'), Buffer.from(video, 'base64'));
  if (typeof screenshot === 'string') await writeFile(join(folder, 'screenshot.jpg'), Buffer.from(screenshot, 'base64'));
  const folders = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  for (const old of folders.slice(0, Math.max(0, folders.length - KEEP))) {
    await rm(join(dir, old), { recursive: true, force: true });
  }
  return id;
}

// One app at a time: commands wait in a queue until the app's next poll takes them.
function createRemote(pollHold) {
  const queue = [];
  const results = new Map();
  let waiter = null;
  let lastPoll = 0;
  let device = '';
  let nextId = 1;

  // The app does not poll while it runs a command: it is busy, not gone.
  const connected = () => waiter !== null || results.size > 0 || Date.now() - lastPoll < 15000;
  const release = (command) => {
    const current = waiter;
    waiter = null;
    clearTimeout(current.timer);
    lastPoll = Date.now();
    current.resolve(command);
  };

  return {
    status: () => ({ connected: connected(), busy: results.size > 0, device, lastPoll: lastPoll ? new Date(lastPoll).toISOString() : null }),
    poll(name, res) {
      device = name;
      lastPoll = Date.now();
      if (waiter) release(null);
      if (queue.length) return Promise.resolve(queue.shift());
      return new Promise((resolve) => {
        const current = { resolve, timer: setTimeout(() => waiter === current && release(null), pollHold) };
        waiter = current;
        res.on('close', () => waiter === current && release(null));
      });
    },
    send(command, timeout) {
      if (!connected()) return Promise.reject(Object.assign(new Error('the app is not connected'), { status: 409 }));
      const id = String(nextId++);
      // `limit`: the seconds the app may take; it answers with an error before the wait here runs out.
      const queued = { ...command, id, limit: Math.round(timeout / 1000) };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          results.delete(id);
          const index = queue.indexOf(queued);
          if (index >= 0) queue.splice(index, 1);
          reject(Object.assign(new Error('the app did not answer'), { status: 504 }));
        }, timeout);
        results.set(id, { resolve, timer });
        if (waiter) release(queued);
        else queue.push(queued);
      });
    },
    finish(result) {
      const pending = results.get(String(result.id));
      if (!pending) return false;
      results.delete(String(result.id));
      clearTimeout(pending.timer);
      // The app has just spoken: it is there until its next poll, however long the command took.
      lastPoll = Date.now();
      pending.resolve(result);
      return true;
    },
  };
}

export function createApp({ dir, token, publicUrl, appId, feed, installUrl, appStoreId, pollHold = 20000 }) {
  const remote = createRemote(pollHold);
  const authorized = (req) => {
    const header = req.headers.authorization || '';
    return header.startsWith('Bearer ') && sameToken(header.slice(7).trim(), token);
  };
  const readJson = async (req, res) => {
    try {
      const body = JSON.parse((await readBody(req)).toString('utf8'));
      if (body && typeof body === 'object' && !Array.isArray(body)) return body;
      send(res, 400, { error: 'bad json' });
    } catch (error) {
      send(res, error.status || 400, { error: error.status ? 'too large' : 'bad json' });
    }
    return null;
  };

  const handler = async (req, res) => {
    try {
      const { pathname } = new URL(req.url, 'http://localhost');
      if (pathname.startsWith('/remote/')) {
        if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
        if (req.method === 'GET' && pathname === '/remote/status') return send(res, 200, remote.status());
        if (req.method === 'GET' && pathname === '/remote/poll') {
          const device = String(req.headers['x-overbrim-device'] || '').replace(/[^\w ,.()-]/g, '').slice(0, 60);
          const command = await remote.poll(device, res);
          if (!res.destroyed) send(res, 200, { command });
          return;
        }
        if (req.method === 'POST' && pathname === '/remote/result') {
          const result = await readJson(req, res);
          if (result) send(res, 200, { ok: remote.finish(result) });
          return;
        }
        if (req.method === 'POST' && pathname === '/remote/command') {
          const command = await readJson(req, res);
          if (!command) return;
          const { timeout = 30000, ...rest } = command;
          try {
            return send(res, 200, await remote.send(rest, Math.min(Math.max(Number(timeout) || 30000, 1000), 600000)));
          } catch (error) {
            return send(res, error.status || 500, { ok: false, error: error.message });
          }
        }
        return send(res, 404, { error: 'not found' });
      }
      if (req.method === 'GET' && pathname === '/health') return send(res, 200, { ok: true });
      const demo = req.method === 'GET' && pathname.match(/^\/demo\/([\w-]+\.(html|js))$/);
      if (demo) {
        try {
          return send(res, 200, readFileSync(join(DEMOS, demo[1]), 'utf8'), demo[2] === 'js' ? 'text/javascript' : 'text/html');
        } catch {
          return send(res, 404, { error: 'not found' });
        }
      }
      // The site's own address (it shows in the app's list) leads to where a phone types a game's code.
      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(302, { location: '/pad/', 'cache-control': 'no-store' });
        return res.end();
      }
      if (req.method === 'GET' && (pathname === '/pad' || pathname.startsWith('/pad/'))) {
        // Loaded when asked: the command on a developer's computer serves this file without the pad's.
        let file = null;
        try {
          file = await (await import('./pad-assets.mjs')).padFile(pathname, { relay: publicUrl });
        } catch (error) {
          // The npm package leaves the pad out (its files need the app's Swift source): there it is just not found.
          if (error.code !== 'ERR_MODULE_NOT_FOUND') console.error(error);
        }
        return file ? send(res, 200, file.body, file.type) : send(res, 404, { error: 'not found' });
      }
      if (req.method === 'GET' && pathname === '/.well-known/apple-app-site-association' && appId) {
        return send(res, 200, association(appId));
      }
      if (req.method === 'GET' && req.url.startsWith('/open/')) {
        // The address as it was written: nothing decoded on the way.
        const url = targetFromPath(req.url.slice('/open/'.length));
        return url ? send(res, 200, openPage(url, { installUrl, appStoreId }), 'text/html') : send(res, 400, { error: 'not an address to open' });
      }
      if (req.method === 'GET' && pathname === '/open') {
        const url = openTarget(new URL(req.url, 'http://localhost').searchParams.get('url'));
        return url ? send(res, 200, openPage(url, { installUrl, appStoreId }), 'text/html') : send(res, 400, { error: 'url must be an http(s) address' });
      }
      if (req.method === 'GET' && pathname === '/setup' && req.headers['x-sites-owner'] === '1') {
        return send(res, 200, setupPage(publicUrl, token), 'text/html');
      }
      if (req.method === 'GET' && pathname === '/feed' && feed) {
        if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
        let list = null;
        try {
          list = await feed();
        } catch {}
        return list ? send(res, 200, cleanFeed(list)) : send(res, 503, { error: 'no feed' });
      }
      if (req.method === 'POST' && pathname === '/reports') {
        if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
        const report = await readJson(req, res);
        if (!report) return;
        const id = await saveReport(dir, report);
        console.log(`report ${id}`);
        return send(res, 200, { ok: true, id });
      }
      return send(res, 404, { error: 'not found' });
    } catch (error) {
      console.error(error);
      if (!res.headersSent) send(res, 500, { error: 'server error' });
    }
  };
  // For a program that queues commands itself instead of through `/remote/command` (`mcp/overbrim-mcp.mjs`).
  handler.remote = remote;
  return handler;
}

// Run as a program (not imported; a program without a file of its own, `node -e`, has no `argv[1]`).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 9050);
  const dir = process.env.REPORTS_DIR;
  const token = readFileSync(process.env.TOKEN_FILE, 'utf8').trim();
  const publicUrl = process.env.PUBLIC_URL;
  if (!dir || !publicUrl || token.length < 32) throw new Error('REPORTS_DIR, PUBLIC_URL and a token of 32+ characters are required');
  const feedFile = process.env.FEED_FILE;
  const feed = feedFile ? () => JSON.parse(readFileSync(feedFile, 'utf8')) : undefined;
  // Where to get the app, shown on the open page to who has none: an https address (a public TestFlight link, the
  // App Store page) and the App Store's numeric id for Safari's banner. Both empty until the app can be had.
  const installUrl = /^https:\/\/\S+$/.test(process.env.INSTALL_URL || '') ? process.env.INSTALL_URL : undefined;
  const appStoreId = /^\d+$/.test(process.env.APP_STORE_ID || '') ? process.env.APP_STORE_ID : undefined;
  const server = createServer(createApp({ dir, token, publicUrl, appId: process.env.APP_ID, feed, installUrl, appStoreId }));
  const { createPadRelay } = await import('./pad-relay.mjs');
  server.on('upgrade', createPadRelay().handleUpgrade);
  server.listen(port, '127.0.0.1', () => console.log(`overbrim reports on 127.0.0.1:${port} → ${dir}`));
}
