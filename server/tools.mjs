// What an assistant can do with the Overbrim app, as tools: used by the MCP server (`mcp/overbrim-mcp.mjs`) and by
// the command line (`remote.mjs tool <name> '<json>'`). `command(type, fields, timeout)` sends one command to the
// app and gives its answer; `status()` says whether the app is there; `dir` keeps videos, recordings, store
// screenshots and the last picture compared. Everything here is paid for in the assistant's tokens: few tools,
// short descriptions, answers in one line, pictures no larger than needed.
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crop, decodePng, difference, encodePng, imageSize, shrink } from './image.mjs';
import * as scripts from './page-scripts.mjs';

export { imageSize };

const text = (value) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }] });
const picture = (data, mimeType = 'image/jpeg') => ({ content: [{ type: 'image', data, mimeType }] });
const done = () => text('ok');
const object = (properties = {}, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const string = { type: 'string' }, number = { type: 'number' }, boolean = { type: 'boolean' };
const oneOf = (...values) => ({ type: 'string', enum: values });
const point = { type: 'array', items: number };
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');
const safeName = (name) => String(name || '').replace(/[^\w-]/g, '').slice(0, 60);
const clamp = (value, fallback, low, high) => Math.min(Math.max(Number(value) || fallback, low), high);
const given = (value) => value !== undefined && value !== null;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const round = (value) => Math.round(value * 10) / 10;
const xy = (value, name) => {
  if (!Array.isArray(value) || value.length < 2 || !value.slice(0, 2).every((n) => Number.isFinite(Number(n)))) throw new Error(`\`${name}\` must be [x, y]`);
  return [Number(value[0]), Number(value[1])];
};
// Exactly one of the named arguments, for tools that do several things.
const only = (args, names) => {
  const found = names.filter((name) => given(args[name]));
  if (found.length !== 1) throw new Error(`give ${found.length ? 'only ' : ''}one of: ${names.join(', ')}`);
  return found[0];
};
// The end of a long text, saying what was left out.
const tail = (words, last) => {
  const lines = String(words || '').split('\n');
  if (!last || lines.length <= last) return lines.join('\n');
  return `(${lines.length - last} earlier lines left out: \`last\` 0 for all)\n${lines.slice(-last).join('\n')}`;
};
const clip = (words, max) => (max && words.length > max ? `${words.slice(0, max)}… (${words.length - max} more characters: raise \`max_chars\`)` : words);

// Screenshot sizes App Store Connect asked for when this was written (portrait): the page is laid out at the
// device's size in points and pictured at its pixels. Check them against App Store Connect before uploading.
export const storeSizes = {
  'iphone-6.9': { points: [440, 956], pixels: [1320, 2868] },
  'iphone-6.5': { points: [428, 926], pixels: [1284, 2778] },
  'ipad-13': { points: [1032, 1376], pixels: [2064, 2752] },
};

export function createTools({ command: send, status, dir, howToPair = 'Open Overbrim on the iPhone with «Remote control» on.' }) {
  // The app's answer without the relay's own fields (`ok`, `id`).
  // After a command that took long (a question, a recording) an older relay says "not connected" until the app's
  // next poll: asked again for a moment, when the app was answering just before.
  let answered = false;
  const command = async (type, fields = {}, timeout = 30000) => {
    try {
      for (let tries = 0; ; tries += 1) {
        try {
          const { ok, id, ...reply } = await send(type, fields, timeout);
          answered = true;
          return reply;
        } catch (error) {
          if (!answered || tries >= 8 || !/not connected/i.test(error.message)) throw error;
          await pause(300);
        }
      }
    } catch (error) {
      if (/unknown command/.test(error.message)) throw new Error(`The installed build of Overbrim is too old for this (${type}): it needs a newer one.`);
      throw error;
    }
  };
  const evaluate = async (code, timeout) => JSON.parse((await command('eval', { code }, timeout)).value);
  // Fingers on the page: real ones where the build has them (never an App Store build), page events elsewhere.
  // Which it is, is asked of the app and kept for a minute.
  let native = { at: 0, has: false };
  const fingers = async (paths, milliseconds) => {
    const duration = clamp(milliseconds, 0, 30, 20000);
    if (Date.now() - native.at > 60000) native = { at: Date.now(), has: Boolean((await command('status')).nativeTouches) };
    if (native.has) return (await command('touch', { paths, duration: duration / 1000 }, duration + 30000), 'ok');
    return evaluate(scripts.dragScript(paths, duration), duration + 30000);
  };
  const folder = (name) => {
    const path = join(dir, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const initScript = (name, code) => command('initScript', { name, code });

  // The last picture sent by a `screenshot` with `if_changed`, made small: kept in a file because every call from
  // the command line is a new process.
  const lastFile = () => join(folder('cache'), 'last-screenshot.json');
  const readLast = () => {
    try {
      const { key, width, height, data } = JSON.parse(readFileSync(lastFile(), 'utf8'));
      return { key, width, height, data: Buffer.from(data, 'base64') };
    } catch {
      return null;
    }
  };
  const writeLast = (key, image) => writeFileSync(lastFile(), JSON.stringify({ key, width: image.width, height: image.height, data: image.data.toString('base64') }));
  const forgetLast = () => rmSync(join(dir, 'cache', 'last-screenshot.json'), { force: true });
  const SIGNATURE = 200;

  const tools = [
    {
      name: 'status',
      description: "Call first. Is the iPhone app connected (if not, how to pair), and its page: url, title, size in points, fps, nativeTouches. `detail`: everything (device, display, performance).",
      inputSchema: object({ detail: boolean }),
      run: async ({ detail = false }) => {
        const state = await status();
        if (!state.connected) return text({ connected: false, howToPair });
        const app = await command('status');
        if (detail) return text({ ...state, ...app });
        return text({
          connected: true,
          ...(app.page === false ? { page: null } : { url: app.url, title: app.title, page: app.viewport && [round(app.viewport.width), round(app.viewport.height)] }),
          ...(given(app.fps) ? { fps: app.fps } : {}),
          nativeTouches: Boolean(app.nativeTouches),
        });
      },
    },
    {
      name: 'owner',
      description: "Message the owner on the phone. Bracket every task: `say` what you start, `done` with the result. `ask`: a question only a person holding the phone can answer, with `options` (max 4 buttons) and/or a text `input`; answers {answer,text}, {skipped} or {timedOut} after `seconds` (120, max 540).",
      inputSchema: object({
        say: string, done: string, ask: string,
        options: { type: 'array', items: string },
        input: boolean,
        seconds: number,
      }),
      run: async (args) => {
        const what = only(args, ['say', 'done', 'ask']);
        if (what !== 'ask') return (await command('notice', { text: String(args[what]), ...(what === 'done' ? { done: true } : {}) }), done());
        const wait = clamp(args.seconds, 120, 5, 540);
        return text(await command('ask', {
          question: String(args.ask), options: (args.options || []).slice(0, 4).map(String), input: Boolean(args.input), seconds: wait,
        }, wait * 1000 + 15000));
      },
    },
    {
      name: 'page',
      description: "Give only what should change. `open` an http(s) url (LAN dev servers work); `reload` (`no_cache`: drop caches and service workers first); `close`. `auto_reload`: reload when the site's HTML changes (true = check every 5 s, or seconds; false = stop). `offline`: block all requests. screen_size: full, small (SE), standard, large (Pro Max). user_agent and reduce_motion reopen the page.",
      inputSchema: object({
        open: string, reload: boolean, no_cache: boolean, close: boolean,
        auto_reload: { type: ['boolean', 'number'] },
        offline: boolean,
        screen_size: oneOf('full', 'small', 'standard', 'large'),
        user_agent: oneOf('automatic', 'iphone', 'ipad', 'desktop'),
        orientation: oneOf('automatic', 'phone', 'portrait', 'landscape'),
        appearance: oneOf('automatic', 'light', 'dark'),
        reduce_motion: boolean,
      }),
      run: async (args) => {
        const names = ['open', 'reload', 'no_cache', 'close', 'auto_reload', 'offline', 'screen_size', 'user_agent', 'orientation', 'appearance', 'reduce_motion'];
        if (!names.some((name) => given(args[name]))) throw new Error(`give at least one of: ${names.join(', ')}`);
        if (args.screen_size) await command('viewport', { value: args.screen_size });
        if (args.user_agent) await command('userAgent', { value: args.user_agent });
        if (args.orientation) await command('orientation', { value: args.orientation });
        if (args.appearance) await command('appearance', { value: args.appearance });
        if (typeof args.reduce_motion === 'boolean') await command('reduceMotion', { on: args.reduce_motion });
        if (given(args.open)) await command('open', { url: String(args.open) });
        else if (args.reload || args.no_cache) await command('reload', { noCache: Boolean(args.no_cache) });
        else if (args.close) await command('close');
        if (given(args.offline)) {
          await command('offline', { on: Boolean(args.offline) });
          await evaluate(scripts.onlineScript(!args.offline));
        }
        if (given(args.auto_reload)) {
          const seconds = args.auto_reload === true ? 5 : Number(args.auto_reload) || 0;
          await initScript('auto-reload', seconds ? scripts.autoReloadShim(seconds) : '');
          if (seconds) await evaluate(`${scripts.autoReloadShim(seconds)}; return true`);
          else await evaluate('(window.__overbrimNative || window).clearInterval.call(window, window.__overbrimAutoReload); window.__overbrimAutoReload = null; return true');
        }
        return done();
      },
    },
    {
      name: 'evaluate',
      description: "Run JavaScript in the page: `code` is an async function body; `return` JSON-serialisable data, as little as needed. `await sleep(ms)` is real time even with the clock paused. `timeout_seconds` 30; result cut at `max_chars` 8000 (0 = no cut).",
      inputSchema: object({
        code: string,
        timeout_seconds: number, max_chars: number,
      }, ['code']),
      run: async ({ code, timeout_seconds: seconds = 30, max_chars: max = 8000 }) => {
        const value = await evaluate(`${scripts.prelude}\nreturn await (async () => {\n${code}\n})();`, clamp(seconds, 30, 3, 300) * 1000);
        return text(clip(typeof value === 'string' ? value : JSON.stringify(value), Number(max) || 0));
      },
    },
    {
      name: 'wait',
      description: "Wait inside the page (no polling) until `js` (an expression) is truthy (answers its value), `text` is visible or `selector` is shown; `gone`: the opposite. Survives loads and reloads. `ms` alone: plain pause. Error after `timeout_seconds` (10, max 300).",
      inputSchema: object({ js: string, text: string, selector: string, gone: boolean, ms: number, timeout_seconds: number }),
      run: async (args) => {
        const what = only(args, ['js', 'text', 'selector', 'ms']);
        if (what === 'ms') return (await pause(clamp(args.ms, 0, 0, 60000)), done());
        if (what === 'js') {
          try {
            new Function(`return (async () => (${args.js}\n))`);
          } catch (error) {
            throw new Error(`\`js\` must be an expression: ${error.message}`);
          }
        }
        const limit = clamp(args.timeout_seconds, 10, 0.1, 300) * 1000;
        const start = Date.now();
        let problem = null;
        for (;;) {
          const left = limit - (Date.now() - start);
          // Short stretches, asked again: a page that loads or reloads meanwhile loses the script, not the wait.
          // On the iPhone a script lost to a reload is only answered when its time is up, so the time is short.
          const stretch = Math.max(Math.min(left, 2500), 50);
          try {
            const result = await evaluate(scripts.waitScript({ [what]: String(args[what]), gone: Boolean(args.gone), ms: stretch }), stretch + 2500);
            if (!result.pending) return text(result.value === true ? `ok ${Date.now() - start} ms` : result.value);
            problem = result.error;
          } catch (error) {
            problem = error.message;
            await pause(Math.max(Math.min(300, limit - (Date.now() - start)), 0));
          }
          if (Date.now() - start >= limit) {
            throw new Error(`still not ${args.gone ? 'gone' : 'there'} after ${limit / 1000} s: ${what} ${JSON.stringify(args[what])}${problem ? ` (${problem})` : ''}`);
          }
        }
      },
    },
    {
      name: 'screenshot',
      description: "Picture of the page, `width` px (400; the phone has ~1200). `grid`: lines every 50 points with coordinates, to aim touches. `crop` [x,y,w,h] in page points: just that area, sharper and cheaper. `if_changed`: answer \"unchanged\" instead of the picture when it equals the last one sent with it (`tolerance`: % of pixels that may differ, 0). `frames`: 2–20 pictures `interval_ms` (200) apart in one numbered sheet, to see motion.",
      inputSchema: object({
        width: number, grid: boolean, crop: point, if_changed: boolean, tolerance: number, frames: number, interval_ms: number,
      }),
      run: async ({ width, grid = false, crop: area, if_changed: compare = false, tolerance = 0, frames, interval_ms: interval }) => {
        if (given(frames)) {
          if (area || compare) throw new Error('`frames` cannot be cropped or compared yet');
          const count = clamp(Math.round(frames), 6, 2, 20);
          const gap = clamp(interval, 200, 30, 2000);
          const sheet = clamp(width, Math.max(Math.min(count, 5) * 160, 320), 300, 2400);
          forgetLast();
          return picture((await command('burst', { count, interval: gap / 1000, width: sheet }, count * (gap + 500) + 20000)).screenshot);
        }
        const out = clamp(width, 400, 50, 2400);
        let view = null;
        const page = async () => {
          if (!view) {
            const { viewport = {} } = await command('status');
            view = { width: Number(viewport.width) || 390, scale: Number(viewport.scale) || 3 };
          }
          return view;
        };
        let rect = null;
        if (given(area)) {
          if (!Array.isArray(area) || area.length !== 4 || !area.every((n) => Number.isFinite(Number(n))) || area[2] <= 0 || area[3] <= 0) {
            throw new Error('`crop` must be [x, y, width, height] in page points');
          }
          rect = area.map(Number);
        }
        if (!rect && !compare) {
          forgetLast();
          return picture((await command('screenshot', { width: out, grid })).screenshot);
        }

        // Cropping and comparing work on pixels, which only PNG gives without a decoder for JPEG.
        let piece = null;      // the picture to send, when it is made here
        let signature = null;  // the same, small, to compare
        let perPoint = 0;      // signature pixels per page point
        try {
          if (rect) {
            const { width: points, scale } = await page();
            const ask = Math.min(Math.ceil(out * points / rect[2]), Math.round(points * scale));
            const whole = decodePng(Buffer.from((await command('screenshot', { width: ask, grid, format: 'png' })).screenshot, 'base64'));
            const per = whole.width / points;
            piece = shrink(crop(whole, rect[0] * per, rect[1] * per, rect[2] * per, rect[3] * per), out);
            signature = shrink(piece, SIGNATURE);
            perPoint = signature.width / rect[2];
          } else {
            signature = decodePng(Buffer.from((await command('screenshot', { width: SIGNATURE, format: 'png' })).screenshot, 'base64'));
          }
        } catch (error) {
          if (rect) throw error;
          // A PNG this cannot read: send the picture as always rather than nothing.
          forgetLast();
          return picture((await command('screenshot', { width: out, grid })).screenshot);
        }
        const content = [];
        if (compare) {
          const key = JSON.stringify([rect, out, grid]);
          const last = readLast();
          const change = last && last.key === key ? difference(last, signature) : null;
          if (change && change.fraction * 100 <= Math.max(Number(tolerance) || 0, 0)) {
            return text(change.fraction ? `unchanged (${(change.fraction * 100).toFixed(2)} % of the pixels differ)` : 'unchanged');
          }
          writeLast(key, signature);
          if (change) {
            if (!perPoint) perPoint = signature.width / (await page()).width;
            const [x, y, w, h] = change.box.map((n) => Math.round(n / perPoint));
            content.push({ type: 'text', text: `changed ${(change.fraction * 100).toFixed(1)} %, within [${x + (rect ? Math.round(rect[0]) : 0)},${y + (rect ? Math.round(rect[1]) : 0)},${w},${h}]` });
          }
        } else forgetLast();
        const image = piece
          ? picture(encodePng(piece).toString('base64'), 'image/png')
          : picture((await command('screenshot', { width: out, grid })).screenshot);
        return { content: [...content, ...image.content] };
      },
    },
    {
      name: 'touch',
      description: "Page points. One of: `tap` [x,y]. `touch` [x,y]: a finger held `hold_ms` (80). `drag`: fingers together, one [[x,y],…] path each (1 = swipe, 2 = pinch), over `duration_ms` (400). All are page events (pointer, touch, mouse), which a page that checks isTrusted ignores; a build with nativeTouches uses real fingers for touch and drag. `record` start|stop (+ `name`): save the owner's own touches. `replay` a name at `speed` (same page and size first; \"\" lists them).",
      inputSchema: object({
        tap: point, touch: point, hold_ms: number,
        drag: { type: 'array', items: { type: 'array', items: point } }, duration_ms: number,
        record: oneOf('start', 'stop'), name: string,
        replay: string, speed: number,
      }),
      run: async (args) => {
        const what = only(args, ['tap', 'touch', 'drag', 'record', 'replay']);
        if (what === 'tap') return text(await evaluate(scripts.tapScript(...xy(args.tap, 'tap'))));
        if (what === 'touch') return text(await fingers([[xy(args.touch, 'touch')]], args.hold_ms || 80));
        if (what === 'drag') {
          if (!Array.isArray(args.drag) || !args.drag.length || !args.drag.every((path) => Array.isArray(path) && path.length)) throw new Error('`drag` must be a list of paths, each a list of [x, y]');
          return text(await fingers(args.drag.map((path) => path.map((p) => xy(p, 'drag'))), args.duration_ms || 400));
        }
        if (what === 'record') {
          if (args.record === 'start') return (await evaluate(scripts.startRecordingScript), done());
          if (args.record !== 'stop') throw new Error('`record` must be "start" or "stop"');
          const recording = await evaluate(scripts.stopRecordingScript);
          if (!recording) throw new Error('nothing is being recorded: `record` "start" first (a reload loses it)');
          if (!recording.fingers.length) throw new Error('no touch was recorded');
          const name = safeName(args.name) || stamp();
          writeFileSync(join(folder('recordings'), `${name}.json`), JSON.stringify(recording) + '\n');
          return text({ name, touches: recording.fingers.length, seconds: recording.duration });
        }
        const recordings = folder('recordings');
        if (!args.replay) return text(readdirSync(recordings).filter((file) => file.endsWith('.json')).map((file) => file.slice(0, -5)).join('\n') || '(none yet)');
        let recording;
        try {
          recording = JSON.parse(readFileSync(join(recordings, `${safeName(args.replay)}.json`), 'utf8'));
        } catch {
          throw new Error(`no recording called ${safeName(args.replay)}`);
        }
        const rate = clamp(args.speed, 1, 0.1, 10);
        const timeline = recording.fingers.map((finger) => finger.map(([time, x, y]) => [time / rate, x, y]));
        const length = recording.duration / rate;
        const app = await command('status');
        const notes = [];
        if (app.viewport && (Math.round(app.viewport.width) !== recording.viewport.width || Math.round(app.viewport.height) !== recording.viewport.height)) {
          notes.push(`the page is ${Math.round(app.viewport.width)}x${Math.round(app.viewport.height)}, the recording was made at ${recording.viewport.width}x${recording.viewport.height}`);
        }
        if (app.nativeTouches) await command('touch', { timeline }, length * 1000 + 30000);
        else {
          await evaluate(scripts.replayScript(timeline), length * 1000 + 30000);
          notes.push('synthetic events: no native touches in this build');
        }
        return text(`played ${recording.fingers.length} touches in ${round(length)} s${notes.length ? ` (${notes.join('; ')})` : ''}`);
      },
    },
    {
      name: 'input',
      description: "One of: `key` as KeyboardEvent.key (\"ArrowLeft\", \" \", \"a\"), `action` press (held `hold_ms`, 60) | down | up. `gamepad` {pressed: [buttons: 0 A, 1 B, 12–15 d-pad], axes: [lx,ly,rx,ry] in -1..1, disconnect}: virtual standard controller, stays as set. `tilt` {beta (front-back, 90 = upright), gamma (left-right), alpha, off}: the phone held at an angle until off.",
      inputSchema: object({
        key: string, action: oneOf('press', 'down', 'up'), hold_ms: number,
        gamepad: { type: 'object' }, tilt: { type: 'object' },
      }),
      run: async (args) => {
        const what = only(args, ['key', 'gamepad', 'tilt']);
        if (what === 'key') {
          const hold = clamp(args.hold_ms, 60, 0, 10000);
          return (await evaluate(scripts.keyScript({ key: args.key, action: args.action || 'press', hold }), hold + 30000), done());
        }
        if (typeof args[what] !== 'object') throw new Error(`\`${what}\` must be an object`);
        if (what === 'gamepad') return (await evaluate(scripts.gamepadScript(args.gamepad)), done());
        const tilted = await evaluate(scripts.tiltScript(args.tilt));
        return text(tilted === 'off' ? 'off' : `ok (${tilted.sent})`);
      },
    },
    {
      name: 'time',
      description: "The page's clock, to play or watch a fast game calmly: `speed` (0.25 = slow motion), `paused`, `step` N frames of 1/60 s while paused. Covers requestAnimationFrame, timers, Date, performance.now, CSS animations; not audio or video. `off` when done and before measuring performance. A game holding its own requestAnimationFrame reference obeys after a reload.",
      inputSchema: object({ speed: number, paused: boolean, step: number, off: boolean }),
      run: async ({ speed, paused, step, off }) => {
        if (off) {
          await initScript('time', '');
          return text(await evaluate('return window.__overbrimTime ? window.__overbrimTime.set({ speed: 1, paused: false }) : { speed: 1, paused: false }'));
        }
        await initScript('time', scripts.timeShim);
        const options = JSON.stringify({ ...(typeof speed === 'number' ? { speed } : {}), ...(typeof paused === 'boolean' ? { paused } : {}) });
        const count = clamp(Math.round(step), 0, 0, 600);
        return text(await evaluate(`${scripts.timeShim}
          const state = window.__overbrimTime.set(${options});
          return ${count} ? await window.__overbrimTime.step(${count}) : state;`, count * 40 + 30000));
      },
    },
    {
      name: 'game',
      description: "Game bridge (`window.overbrimGame`), far better than reading a picture of a canvas. No arguments: about, actions, state. `action` (+ `args`): run one; answers its result and the new state. Cut at `max_chars` 8000 (0 = no cut).",
      inputSchema: object({ action: string, args: { type: 'array' }, max_chars: number }),
      run: async ({ action, args = [], max_chars: max = 8000 }) => {
        if (given(action)) return text(clip(JSON.stringify(await evaluate(scripts.gameActionScript(action, args))), Number(max) || 0));
        const game = await evaluate(scripts.gameStateScript);
        if (!game.bridge) return text('No game bridge here. A game adds one with: window.overbrimGame = { about: "…", state: () => ({ … }), actions: { start() { … } } }');
        const { bridge, ...rest } = game;
        return text(clip(JSON.stringify(rest), Number(max) || 0));
      },
    },
    {
      name: 'inspect',
      description: "Read the page as text. `what`: elements (touchable things in HTML: tag, centre x,y, size, text, #id; a canvas game shows only the canvas), console (messages, uncaught errors), requests (failed or status ≥ 400), performance (summary + a line a second: fps, slow frames, heat, memory). `last` lines (30; 0 = all). `clear` empties the log after reading it whole.",
      inputSchema: object({ what: oneOf('elements', 'console', 'requests', 'performance'), last: number, clear: boolean }, ['what']),
      run: async ({ what, last = 30, clear = false }) => {
        // What is cleared is given whole: it cannot be asked for again.
        const keep = clear ? 0 : Math.max(Math.round(Number(last)) || 0, 0);
        if (what === 'console') return text(tail((await command('console', { clear })).text, keep) || '(empty)');
        if (what === 'requests') return text(tail((await command('network', { clear })).text, keep) || '(none)');
        if (what === 'performance') {
          const reply = await command('performance', { clear });
          return text(`${JSON.stringify(reply.summary)}\n${tail(reply.text, keep)}`.trim());
        }
        if (what !== 'elements') throw new Error('`what` must be elements, console, requests or performance');
        const { viewport, elements } = await evaluate(scripts.elementsScript);
        const lines = elements.map((e) => [
          e.tag + (e.role ? `[${e.role}]` : ''), `${e.x},${e.y}`, `${e.width}x${e.height}`,
          ...(e.text ? [JSON.stringify(e.text)] : []), ...(e.id ? [`#${e.id}`] : []), ...(e.disabled ? ['disabled'] : []), ...(e.covered ? ['covered'] : []),
        ].join(' '));
        return text([`page ${viewport.width}x${viewport.height}`, ...(keep ? lines.slice(0, Math.max(keep, 30)) : lines),
          ...(keep && lines.length > Math.max(keep, 30) ? [`(${lines.length - Math.max(keep, 30)} more: \`last\` 0 for all)`] : [])].join('\n'));
      },
    },
    {
      name: 'capture',
      description: "Files saved on this computer. One of: `video_seconds` (1–30): MP4 of the screen (iOS may ask the owner; to see motion yourself use screenshot `frames`). `store`: a name for the current screen, pictured at the App Store sizes in `devices` (iphone-6.9 and iphone-6.5 by default; ipad-13), portrait, or landscape when the page is held sideways. `reports`: folders of the bug reports the owner sent, newest first.",
      inputSchema: object({ video_seconds: number, store: string, devices: { type: 'array', items: string }, reports: boolean }),
      run: async (args) => {
        const what = only(args, ['video_seconds', 'store', 'reports']);
        if (what === 'video_seconds') {
          const length = clamp(args.video_seconds, 5, 1, 30);
          const reply = await command('record', { seconds: length }, length * 1000 + 60000);
          const file = join(folder('videos'), `${stamp()}.mp4`);
          writeFileSync(file, Buffer.from(reply.video, 'base64'));
          return text(file);
        }
        if (what === 'reports') {
          let folders = [];
          try {
            folders = readdirSync(join(dir, 'reports'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => join(dir, 'reports', entry.name));
          } catch {}
          return text(folders.sort().reverse().slice(0, 10).join('\n') || '(none yet)');
        }
        const devices = args.devices && args.devices.length ? args.devices : ['iphone-6.9', 'iphone-6.5'];
        for (const device of devices) if (!storeSizes[device]) throw new Error(`unknown device ${device}: ${Object.keys(storeSizes).join(', ')}`);
        const store = folder('store');
        const app = await command('status');
        const before = app.screenSize || 'full';
        // Store sizes are portrait; a page held sideways gets landscape screenshots. An app that keeps exact sizes
        // (`exactSizes`) takes them turned; an older one turns portrait sizes itself, so it gets them as they are
        // and only the picture's width is turned.
        const box = app.screen || app.viewport || {};
        const sideways = Number(box.width) > Number(box.height);
        const swap = ([a, b]) => [b, a];
        const turnPoints = sideways && app.exactSizes;
        const saved = [];
        try {
          for (const device of devices) {
            const { points, pixels } = storeSizes[device];
            const size = { points: turnPoints ? swap(points) : points, pixels: sideways ? swap(pixels) : pixels };
            await command('viewport', { width: size.points[0], height: size.points[1] });
            await evaluate(`${scripts.prelude} await sleep(800); return true`);
            const data = Buffer.from((await command('screenshot', { width: size.pixels[0], quality: 0.95 })).screenshot, 'base64');
            const file = join(store, `${safeName(args.store) || 'screen'}-${device}.jpg`);
            writeFileSync(file, data);
            const actual = imageSize(data);
            const right = actual && actual.width === size.pixels[0] && actual.height === size.pixels[1];
            saved.push(`${file} ${actual ? `${actual.width}x${actual.height}` : 'unknown size'}${right ? '' : ` (expected ${size.pixels[0]}x${size.pixels[1]})`}`);
          }
        } finally {
          const exact = Array.isArray(app.exactSize) ? app.exactSize : null;
          await command('viewport', exact ? { width: exact[0], height: exact[1] } : { value: before }).catch(() => {});
        }
        return text(saved.join('\n'));
      },
    },
  ];

  tools.push({
    name: 'sequence',
    description: "Run `steps` [{tool, args}] in order in one call, e.g. tap, wait, screenshot. Answers only the last step's result, plus steps with `keep: true`. Stops at the first failure and says which step and why.",
    inputSchema: object({
      steps: { type: 'array', items: object({ tool: string, args: { type: 'object' }, keep: boolean }, ['tool']) },
    }, ['steps']),
    run: async ({ steps }) => {
      if (!Array.isArray(steps) || !steps.length) throw new Error('`steps` must be a list of { tool, args }');
      if (steps.length > 40) throw new Error('40 steps at most');
      const plan = steps.map((step, index) => {
        const tool = step && step.tool !== 'sequence' && tools.find((candidate) => candidate.name === step.tool);
        if (!tool) throw new Error(`step ${index + 1}: no tool called ${step && step.tool} (there are: ${tools.filter((t) => t.name !== 'sequence').map((t) => t.name).join(', ')})`);
        return { tool, args: step.args || {}, keep: Boolean(step.keep) || index === steps.length - 1 };
      });
      const several = plan.filter((step) => step.keep).length > 1;
      const content = [];
      for (const [index, step] of plan.entries()) {
        let result;
        try {
          result = await step.tool.run(step.args);
        } catch (error) {
          content.push({ type: 'text', text: `step ${index + 1} of ${plan.length} (${step.tool.name}) failed: ${error.message}${index + 1 < plan.length ? '; the rest did not run' : ''}` });
          return { content, isError: true };
        }
        if (!step.keep) continue;
        if (several) content.push({ type: 'text', text: `[${index + 1} ${step.tool.name}]` });
        content.push(...result.content);
      }
      return { content };
    },
  });
  return tools;
}
