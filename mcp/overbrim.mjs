#!/usr/bin/env node
// Puts the page you are building on your iPhone, full screen in the Overbrim app. Run it in the project's folder
// while the dev server is running:
//
//   overbrim                 finds the dev server on the usual ports, shows a QR code to read with the iPhone's camera
//   overbrim 5173            the dev server's port, or its address (http://localhost:5173/some/page)
//   overbrim --tunnel        also gives the page an https address through a Cloudflare quick tunnel (needs
//                            `cloudflared`). Off unless asked: the page is then public for as long as this runs.
//                            Needed for what browsers only allow over https: motion sensors, camera, service workers.
//   overbrim --host 192.168.1.20   the address the iPhone reaches this computer at, when the one chosen is wrong
//   overbrim --no-send       do not open the page by itself on a paired iPhone
//   overbrim mcp             the MCP server for an AI assistant (the same as `overbrim-mcp`)
//
// The dev server itself is not touched: a bridge (`mcp/bridge.mjs`) carries it to the local network. The same
// program is the app's dev server (reports, remote control): the QR code also offers to pair the iPhone with it, and
// a paired iPhone with the app open gets the page without reading the code.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import QRCode from 'qrcode';
import { KEY_PARAM, findDevServers, isLoopback, USUAL_PORTS } from './bridge.mjs';
import { createLocal, fromEnvironment, isProgram, serveStdio } from './overbrim-mcp.mjs';

const USAGE = `overbrim [port or address] [--tunnel] [--host <address>] [--no-send]
overbrim mcp

Shows the dev server running on this computer on your iPhone, in the Overbrim app.
  --tunnel   https address through a Cloudflare quick tunnel; the page is public while this runs
  --host     the address the iPhone reaches this computer at
  --no-send  do not open the page by itself on a paired iPhone`;

export function parse(argv) {
  const options = { tunnel: false, send: true, host: undefined, port: undefined, path: '/' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--tunnel') options.tunnel = true;
    else if (arg === '--no-send') options.send = false;
    else if (arg === '--host') options.host = argv[(index += 1)];
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (/^\d+$/.test(arg)) options.port = Number(arg);
    else if (!arg.startsWith('-')) {
      let url;
      try {
        url = new URL(arg.includes('://') ? arg : `http://${arg}`);
      } catch {
        throw new Error(`"${arg}" is not a port or an address`);
      }
      if (url.protocol !== 'http:' || !isLoopback(url.hostname)) {
        throw new Error('give the address of a dev server on this computer (http://localhost:<port>); a page that is already on the network needs no bridge');
      }
      options.port = Number(url.port) || 80;
      options.path = url.pathname + url.search;
    } else throw new Error(`unknown option ${arg}`);
  }
  if (options.host === undefined && argv.includes('--host')) throw new Error('--host needs an address');
  return options;
}

/// A Cloudflare quick tunnel to `origin`. Answers { url, stop }; `stop` ends the tunnel's process.
export function startTunnel(origin, { command = 'cloudflared', wait = 40000 } = {}) {
  return new Promise((resolve, reject) => {
    // A cloudflared set up for a named tunnel (~/.cloudflared/config.yml) would use that configuration: an empty one
    // of our own keeps this a plain quick tunnel.
    const folder = mkdtempSync(join(tmpdir(), 'overbrim-tunnel-'));
    const config = join(folder, 'config.yml');
    writeFileSync(config, '{}\n');
    const child = spawn(command, ['tunnel', '--config', config, '--no-autoupdate', '--url', origin], { stdio: ['ignore', 'pipe', 'pipe'] });
    let settled = false;
    let output = '';
    const stop = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      rmSync(folder, { recursive: true, force: true });
    };
    const fail = (message) => {
      if (settled) return;
      settled = true;
      stop();
      reject(new Error(message));
    };
    const timer = setTimeout(() => fail('the tunnel did not start in time'), wait);
    const read = (chunk) => {
      output = (output + chunk).slice(-4000);
      const match = output.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve({ url: match[0], stop, child });
      }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('error', (error) => {
      clearTimeout(timer);
      fail(error.code === 'ENOENT'
        ? '--tunnel needs the `cloudflared` program (https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)'
        : `the tunnel could not start: ${error.message}`);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      fail(`the tunnel stopped (${code ?? 'signal'}): ${output.trim().split('\n').slice(-2).join(' ')}`);
    });
  });
}

/// Everything the command does, without the terminal: answers what to show and how to stop.
export async function run(options, { local = createLocal({ ...fromEnvironment(), ...(options.host ? { host: options.host } : {}) }),
  tunnel = startTunnel } = {}) {
  const found = options.port ? [{ port: options.port }] : await findDevServers(USUAL_PORTS.filter((port) => port !== local.port));
  const [target, ...others] = found;
  if (!target) throw new Error(`no dev server found on the usual ports (${USUAL_PORTS.join(', ')}). Start it, or give its port: overbrim 5173`);

  let mode = 'none';
  try {
    mode = await local.start();
  } catch {}
  const stops = [() => local.close()];
  const stop = () => {
    while (stops.length) {
      try {
        stops.pop()();
      } catch {}
    }
  };
  try {
    const bridge = await local.expose(target.port);
    bridge.path = options.path;
    let page = bridge.url + options.path;
    let tunnelled = null;
    if (options.tunnel) {
      const connectTo = local.bind === '0.0.0.0' ? '127.0.0.1' : local.bind;
      tunnelled = await tunnel(`http://${connectTo}:${bridge.port}`);
      stops.push(tunnelled.stop);
      local.reach.set(new URL(tunnelled.url).hostname.toLowerCase(), true);
      const url = new URL(options.path, tunnelled.url);
      url.searchParams.set(KEY_PARAM, local.bridgeKey);
      page = url.href;
    }
    return {
      // With a relay of its own, one code both pairs the phone with this computer and opens the page (the app asks
      // the first time, and can open the page without pairing); otherwise the code only opens the page.
      page, link: mode === 'own' ? `${local.link}&open=${encodeURIComponent(page)}` : `overbrim://open?url=${encodeURIComponent(page)}`,
      port: target.port, others: others.map((other) => other.port),
      mode, local, tunnelled: Boolean(tunnelled), stop,
    };
  } catch (error) {
    stop();
    throw error;
  }
}

async function main(argv) {
  const options = parse(argv);
  if (options.help) return console.log(USAGE);
  const session = await run(options);
  const { local } = session;
  let stopped = false;
  const leave = (code) => {
    if (!stopped) {
      stopped = true;
      session.stop();
    }
    process.exit(code);
  };
  // The tunnel is another process: whatever ends this one must end it too, or the page would stay public.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => leave(0));
  process.on('uncaughtException', (error) => {
    console.error(error.message);
    leave(1);
  });
  process.on('exit', () => {
    if (!stopped) session.stop();
  });

  console.log(await QRCode.toString(session.link, { type: 'terminal', small: true }));
  console.log(`Read the code with the iPhone's camera: it opens in Overbrim.\n`);
  console.log(`  Dev server   http://localhost:${session.port}`);
  console.log(`  On the phone ${session.page}`);
  if (session.others.length) {
    console.log(`  Not the one? Other ports are answering too: ${session.others.join(', ')} (overbrim ${session.others[0]}).`);
  }
  if (session.tunnelled) {
    console.log('\n  The page is PUBLIC on that address for as long as this runs (anyone with the full link can open it).');
  } else {
    console.log(`\n  The iPhone must be on the same network as this computer (${local.host}; --host <address> if that is not it).`);
    console.log('  Motion sensors, camera and service workers need https: add --tunnel for that.');
  }
  if (session.mode === 'own') {
    console.log('  The first time, Overbrim asks whether to use this computer for reports and for your assistant to drive the');
    console.log('  phone (it takes the place of any dev server set before). "Only open the page" skips that.');
  }
  if (session.mode === 'none') console.log(`  Port ${local.port} is taken by another program: no reports or assistant control from here.`);
  console.log('\n  Ctrl+C to stop.');

  // A paired iPhone with the app open gets the page without reading the code: once, the first time it is there.
  if (options.send && session.mode !== 'none') {
    const timer = setInterval(async () => {
      try {
        const state = await local.status();
        if (!state.connected) return;
        clearInterval(timer);
        await local.command('open', { url: session.page });
        console.log(`\n  Opened on ${state.device || 'the iPhone'}.`);
      } catch {}
    }, 2000);
    timer.unref?.();
  }
}

if (isProgram(import.meta)) {
  const argv = process.argv.slice(2);
  if (argv[0] === 'mcp') serveStdio();
  else {
    main(argv).catch((error) => {
      console.error(`overbrim: ${error.message}`);
      process.exit(1);
    });
  }
}
