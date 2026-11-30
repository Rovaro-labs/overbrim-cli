// The assistant's tools against a made-up app: what they send, and how little they answer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTools } from '../server/tools.mjs';
import { decodePng, encodePng } from '../server/image.mjs';

// A 390 × 844 point page drawn at any width: dark, with a light square that can move.
const screen = { squareX: 100 };
const png = (width) => {
  const height = Math.round(width * 844 / 390);
  const per = width / 390;
  const data = Buffer.alloc(width * height * 3, 20);
  for (let y = Math.round(200 * per); y < Math.round(260 * per); y += 1) {
    for (let x = Math.round(screen.squareX * per); x < Math.round((screen.squareX + 60) * per); x += 1) data.fill(230, (y * width + x) * 3, (y * width + x) * 3 + 3);
  }
  return encodePng({ width, height, data }).toString('base64');
};

async function withTools(run, answers = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'overbrim-tools-'));
  const sent = [];
  const command = async (type, fields = {}) => {
    sent.push({ type, ...fields });
    if (answers[type]) return { ok: true, id: String(sent.length), ...(await answers[type](fields)) };
    if (type === 'status') {
      return { ok: true, id: '1', url: 'https://game.example/', title: 'Game', viewport: { width: 390, height: 844, scale: 3 }, fps: 60,
        nativeTouches: true, device: 'iPhone17,1', performance: { seconds: 12 }, screenSize: 'full' };
    }
    if (type === 'screenshot') return { ok: true, id: '1', screenshot: fields.format === 'png' ? png(fields.width) : 'anBlZw==' };
    if (type === 'eval') return { ok: true, id: '1', value: 'true' };
    return { ok: true, id: String(sent.length) };
  };
  const tools = createTools({ command, status: async () => ({ connected: answers.connected !== false }), dir, howToPair: 'Pair it.' });
  const call = (name, args = {}) => tools.find((tool) => tool.name === name).run(args);
  const words = async (name, args) => (await call(name, args)).content[0].text;
  try {
    await run({ call, words, sent, tools, dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('there are few tools and their definitions stay small', () =>
  withTools(async ({ tools }) => {
    assert.deepEqual(tools.map((tool) => tool.name),
      ['status', 'owner', 'page', 'evaluate', 'wait', 'screenshot', 'touch', 'input', 'time', 'game', 'inspect', 'capture', 'sequence']);
    const size = JSON.stringify(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))).length;
    assert.ok(size < 8000, `the definitions take ${size} characters`);
  }));

test('status is brief unless the detail is asked for, and answers are one line without ok or id', () =>
  withTools(async ({ words }) => {
    assert.equal(await words('status'), '{"connected":true,"url":"https://game.example/","title":"Game","page":[390,844],"fps":60,"nativeTouches":true}');
    const full = JSON.parse(await words('status', { detail: true }));
    assert.equal(full.device, 'iPhone17,1');
    assert.ok(!('ok' in full) && !('id' in full));
    assert.equal(await words('owner', { say: 'Trying the jump' }), 'ok');
  }));

test('without the app, status says how to pair', () =>
  withTools(async ({ words }) => {
    assert.equal(await words('status'), '{"connected":false,"howToPair":"Pair it."}');
  }, { connected: false }));

test('grouped tools send the app the same commands as before', () =>
  withTools(async ({ call, words, sent }) => {
    await call('owner', { done: '' });
    assert.deepEqual(sent.pop(), { type: 'notice', text: '', done: true });
    await call('owner', { ask: 'Sound on?', options: ['Yes', 'No'] });
    assert.deepEqual(sent.pop(), { type: 'ask', question: 'Sound on?', options: ['Yes', 'No'], input: false, seconds: 120 });
    await call('page', { open: 'https://a.example', orientation: 'landscape' });
    assert.deepEqual(sent.splice(-2), [{ type: 'orientation', value: 'landscape' }, { type: 'open', url: 'https://a.example' }]);
    await call('page', { no_cache: true });
    assert.deepEqual(sent.pop(), { type: 'reload', noCache: true });
    await call('page', { close: true });
    assert.deepEqual(sent.pop(), { type: 'close' });
    await call('page', { offline: true });
    assert.deepEqual(sent.splice(-2)[0], { type: 'offline', on: true });
    await call('touch', { touch: [10, 20] });
    assert.deepEqual(sent.pop(), { type: 'touch', paths: [[[10, 20]]], duration: 0.08 });
    await call('touch', { drag: [[[10, 20], [30, 40]], [[50, 60], [70, 80]]], duration_ms: 500 });
    assert.deepEqual(sent.pop(), { type: 'touch', paths: [[[10, 20], [30, 40]], [[50, 60], [70, 80]]], duration: 0.5 });
    await call('screenshot', { frames: 6 });
    assert.deepEqual(sent.pop(), { type: 'burst', count: 6, interval: 0.2, width: 800 });

    assert.match(await words('capture', { video_seconds: 2 }).catch((error) => error.message), /./);
    assert.equal(sent.pop().seconds, 2);

    for (const [name, args, message] of [
      ['owner', {}, /one of: say, done, ask/], ['owner', { say: 'a', done: 'b' }, /only one of/], ['page', {}, /at least one/],
      ['touch', {}, /one of: tap, touch, drag, record, replay/], ['touch', { tap: [1] }, /\[x, y\]/], ['input', {}, /one of: key, gamepad, tilt/],
      ['capture', {}, /one of/], ['wait', {}, /one of: js, text, selector, ms/], ['wait', { js: 'let a = 1;' }, /expression/],
      ['screenshot', { crop: [1, 2, 3] }, /crop/], ['inspect', { what: 'nothing' }, /what/],
    ]) await assert.rejects(call(name, args), message, `${name} ${JSON.stringify(args)}`);
  }, { record: () => ({ video: 'bXA0' }) }));

test('long logs are cut to their end and long results are cut short', () => {
  const lines = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join('\n');
  return withTools(async ({ words }) => {
    const console = await words('inspect', { what: 'console' });
    assert.equal(console.split('\n').length, 31);
    assert.match(console, /^\(70 earlier lines left out/);
    assert.ok(console.endsWith('line 100'));
    assert.equal((await words('inspect', { what: 'requests', last: 0 })).split('\n').length, 100);
    assert.equal((await words('inspect', { what: 'console', clear: true })).split('\n').length, 100);
    assert.equal(await words('inspect', { what: 'performance', last: 2 }), '{"fps":58}\n(98 earlier lines left out: `last` 0 for all)\nline 99\nline 100');
    assert.equal(await words('inspect', { what: 'elements' }), 'page 390x844\nbutton 195,420 120x44 "Start" #start covered');
    const cut = await words('evaluate', { code: 'return "x".repeat(9000)' });
    assert.ok(cut.length < 8100 && /1000 more characters/.test(cut));
    assert.equal((await words('evaluate', { code: 'return "x".repeat(9000)', max_chars: 0 })).length, 9000);
  }, {
    console: () => ({ text: lines }), network: () => ({ text: lines }), performance: () => ({ text: lines, summary: { fps: 58 } }),
    eval: ({ code }) => ({
      value: JSON.stringify(code.includes('repeat') ? 'x'.repeat(9000)
        : { viewport: { width: 390, height: 844 }, elements: [{ tag: 'button', x: 195, y: 420, width: 120, height: 44, text: 'Start', id: 'start', covered: true }] }),
    }),
  });
});

test('a screenshot is 400 pixels wide, and a crop is cut out of a PNG on the server', () =>
  withTools(async ({ call, sent }) => {
    const whole = await call('screenshot');
    assert.deepEqual(whole.content, [{ type: 'image', data: 'anBlZw==', mimeType: 'image/jpeg' }]);
    assert.deepEqual(sent.pop(), { type: 'screenshot', width: 400, grid: false });

    const piece = await call('screenshot', { crop: [90, 190, 80, 80] });
    assert.equal(piece.content[0].mimeType, 'image/png');
    assert.deepEqual(sent.pop(), { type: 'screenshot', width: 1170, grid: false, format: 'png' });   // capped at the phone's own pixels
    const image = decodePng(Buffer.from(piece.content[0].data, 'base64'));
    assert.deepEqual([image.width, image.height], [240, 240]);
    const at = (x, y) => image.data[(y * 240 + x) * 3];
    assert.deepEqual([at(15, 15), at(60, 60), at(200, 100), at(220, 220)], [20, 230, 230, 20]);

    const small = decodePng(Buffer.from((await call('screenshot', { crop: [0, 0, 390, 422], width: 100 })).content[0].data, 'base64'));
    assert.deepEqual([small.width, small.height], [100, 108]);
    assert.equal(sent.pop().width, 100);
  }));

test('a screenshot that has not changed is answered in words', () =>
  withTools(async ({ call, words, sent }) => {
    screen.squareX = 100;
    const first = await call('screenshot', { if_changed: true });
    assert.equal(first.content.length, 1);
    assert.equal(first.content[0].type, 'image');
    assert.deepEqual(sent.splice(-2), [{ type: 'screenshot', width: 200, format: 'png' }, { type: 'screenshot', width: 400, grid: false }]);
    assert.equal(await words('screenshot', { if_changed: true }), 'unchanged');
    assert.equal(sent.pop().format, 'png');

    screen.squareX = 102;   // a nudge of two points is a change
    const moved = await call('screenshot', { if_changed: true });
    assert.match(moved.content[0].text, /^changed 0\.\d %, within \[\d+,\d+,\d+,\d+\]$/);
    assert.equal(moved.content[1].type, 'image');
    assert.equal(await words('screenshot', { if_changed: true }), 'unchanged');

    screen.squareX = 250;
    assert.match(await words('screenshot', { if_changed: true, tolerance: 5 }), /^unchanged \(\d\.\d\d % of the pixels differ\)$/);
    // Not sent, so still compared with the last one that was.
    const far = await call('screenshot', { if_changed: true });
    assert.match(far.content[0].text, /^changed \d\.\d %, within \[101,201,209,59\]$/);

    // Another area or size is another picture; one sent without comparing forgets the last.
    assert.equal((await call('screenshot', { if_changed: true, crop: [0, 0, 200, 100] })).content[0].type, 'image');
    assert.equal(await words('screenshot', { if_changed: true, crop: [0, 0, 200, 100] }), 'unchanged');
    screen.squareX = 100;
    assert.equal(await words('screenshot', { if_changed: true, crop: [0, 0, 200, 100] }), 'unchanged');
    await call('screenshot');
    assert.equal((await call('screenshot', { if_changed: true, crop: [0, 0, 200, 100] })).content[0].type, 'image');
  }));

test('a PNG that cannot be read falls back to the plain picture', () =>
  withTools(async ({ call }) => {
    const shot = await call('screenshot', { if_changed: true });
    assert.deepEqual(shot.content, [{ type: 'image', data: 'anBlZw==', mimeType: 'image/jpeg' }]);
  }, { screenshot: () => ({ screenshot: 'anBlZw==' }) }));

test('wait asks again while the page is loading and gives up with the reason', () => {
  let asked = 0;
  return withTools(async ({ call, words, sent }) => {
    assert.match(await words('wait', { text: 'Score' }), /^ok \d+ ms$/);
    assert.equal(asked, 3);
    assert.ok(sent.pop().code.includes('"Score"'));
    assert.deepEqual(JSON.parse(await words('wait', { js: 'window.game && game.state' })), { level: 2 });
    asked = -1000;
    await assert.rejects(call('wait', { selector: '#end', timeout_seconds: 0.5 }), /still not there after 0\.5 s: selector "#end" \(no page\)/);
    const before = Date.now();
    assert.equal(await words('wait', { ms: 120 }), 'ok');
    assert.ok(Date.now() - before >= 110);
  }, {
    eval: () => {
      asked += 1;
      if (asked < 2) throw new Error('no page');
      if (asked === 2) return { value: JSON.stringify({ pending: true, error: null }) };
      return { value: JSON.stringify({ value: asked === 3 ? true : { level: 2 } }) };
    },
  });
});

test('without native touches a finger and a drag are page events', () =>
  withTools(async ({ words, sent }) => {
    assert.equal(await words('touch', { drag: [[[10, 20], [30, 40]], [[50, 60], [70, 80]]], duration_ms: 500 }), 'canvas#stage');
    const drag = sent.pop();
    assert.equal(drag.type, 'eval');
    assert.ok(drag.code.includes('const paths = [[[10,20],[30,40]],[[50,60],[70,80]]];') && drag.code.includes('const length = 500;'));
    assert.equal(await words('touch', { touch: [10, 20], hold_ms: 300 }), 'canvas#stage');
    const hold = sent.pop();
    assert.ok(hold.code.includes('const paths = [[[10,20]]];') && hold.code.includes('const length = 300;'));
    // Asked once: the answer is kept for a while.
    assert.equal(sent.filter((command) => command.type === 'status').length, 1);
    assert.equal(sent.some((command) => command.type === 'touch'), false);
  }, { status: () => ({ nativeTouches: false, viewport: { width: 390, height: 844 } }), eval: () => ({ value: '"canvas#stage"' }) }));

test('a sequence answers the last step, the steps kept, and stops where one fails', () =>
  withTools(async ({ call, sent }) => {
    const last = await call('sequence', { steps: [
      { tool: 'touch', args: { touch: [10, 20] } }, { tool: 'wait', args: { ms: 10 } }, { tool: 'screenshot' },
    ] });
    assert.deepEqual(last.content, [{ type: 'image', data: 'anBlZw==', mimeType: 'image/jpeg' }]);
    // The first finger of a session asks the app whether it has real ones.
    assert.deepEqual(sent.map((command) => command.type), ['status', 'touch', 'screenshot']);

    const kept = await call('sequence', { steps: [
      { tool: 'status', keep: true }, { tool: 'owner', args: { say: 'hello' } }, { tool: 'evaluate', args: { code: 'return true' } },
    ] });
    assert.deepEqual(kept.content.map((part) => part.text), ['[1 status]', '{"connected":true,"url":"https://game.example/","title":"Game","page":[390,844],"fps":60,"nativeTouches":true}', '[3 evaluate]', 'true']);

    sent.length = 0;
    const failed = await call('sequence', { steps: [
      { tool: 'evaluate', args: { code: 'return true' }, keep: true }, { tool: 'touch', args: {} }, { tool: 'screenshot' },
    ] });
    assert.equal(failed.isError, true);
    assert.deepEqual(failed.content.map((part) => part.text), ['[1 evaluate]', 'true', 'step 2 of 3 (touch) failed: give one of: tap, touch, drag, record, replay; the rest did not run']);
    assert.deepEqual(sent.map((command) => command.type), ['eval']);

    await assert.rejects(call('sequence', { steps: [{ tool: 'sequence', args: { steps: [] } }] }), /step 1: no tool called sequence/);
    await assert.rejects(call('sequence', { steps: [{ tool: 'open_page' }] }), /no tool called open_page \(there are: status, owner/);
    await assert.rejects(call('sequence', { steps: [] }), /steps/);
  }));

test('a command right after a long one is asked again while the relay catches up', () => {
  let refusals = -1;
  return withTools(async ({ words, call }) => {
    await assert.rejects(call('owner', { say: 'first' }), /not connected/);   // nothing answered before: no waiting
    refusals = 0;
    assert.equal(await words('owner', { done: '' }), 'ok');
    refusals = 2;
    assert.equal(await words('owner', { say: 'again' }), 'ok');
    assert.equal(refusals, 0);
  }, {
    notice: () => {
      if (refusals > 0 || refusals === -1) { refusals -= refusals > 0 ? 1 : 0; throw new Error('the app is not connected'); }
      return {};
    },
  });
});

test('store screenshots of a page held sideways are asked for in landscape', () => withTools(async ({ call, sent }) => {
  await call('capture', { store: 'game', devices: ['iphone-6.9'] });
  const sizes = sent.filter((step) => step.type === 'viewport' && step.width);
  assert.deepEqual(sizes.map((step) => [step.width, step.height]), [[956, 440]]);
  assert.equal(sent.find((step) => step.type === 'screenshot').width, 2868);
}, {
  status: async () => ({ exactSizes: true, screen: { width: 874, height: 402 }, screenSize: 'full', viewport: { width: 874, height: 402, scale: 3 } }),
}));

test('store screenshots of an upright page stay portrait', () => withTools(async ({ call, sent }) => {
  await call('capture', { store: 'game', devices: ['iphone-6.9'] });
  const sizes = sent.filter((step) => step.type === 'viewport' && step.width);
  assert.deepEqual(sizes.map((step) => [step.width, step.height]), [[440, 956]]);
}, {
  status: async () => ({ exactSizes: true, screen: { width: 402, height: 874 }, screenSize: 'full', viewport: { width: 402, height: 874, scale: 3 } }),
}));

test('an older app held sideways gets portrait points, which it turns itself, and a landscape picture width', () => withTools(async ({ call, sent }) => {
  await call('capture', { store: 'game', devices: ['iphone-6.9'] });
  const sizes = sent.filter((step) => step.type === 'viewport' && step.width);
  assert.deepEqual(sizes.map((step) => [step.width, step.height]), [[440, 956]]);
  assert.equal(sent.find((step) => step.type === 'screenshot').width, 2868);
}, {
  status: async () => ({ screenSize: 'full', viewport: { width: 874, height: 402, scale: 3 } }),
}));

test('store screenshots put back the exact size or the preset that was set before', () => withTools(async ({ call, sent }) => {
  await call('capture', { store: 'game', devices: ['iphone-6.9'] });
  const last = sent.filter((step) => step.type === 'viewport').at(-1);
  assert.deepEqual([last.width, last.height], [390, 844]);
}, {
  status: async () => ({ exactSizes: true, exactSize: [390, 844], screen: { width: 402, height: 874 }, screenSize: 'full' }),
}).then(() => withTools(async ({ call, sent }) => {
  await call('capture', { store: 'game', devices: ['iphone-6.9'] });
  assert.equal(sent.filter((step) => step.type === 'viewport').at(-1).value, 'iphone-se');
}, {
  status: async () => ({ exactSizes: true, screen: { width: 402, height: 874 }, screenSize: 'iphone-se' }),
})));
