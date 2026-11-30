import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocal, handleRpc } from '../mcp/overbrim-mcp.mjs';

const token = 'm'.repeat(40);

async function withLocal(run) {
  const dir = await mkdtemp(join(tmpdir(), 'overbrim-mcp-'));
  const local = createLocal({ port: 9124, host: '192.168.1.20', dir, token, pollHold: 300 });
  await new Promise((resolve) => local.server.listen(0, '127.0.0.1', resolve));
  try {
    await run(local, `http://127.0.0.1:${local.server.address().port}`, dir);
  } finally {
    local.server.close();
    local.server.closeAllConnections();
    await rm(dir, { recursive: true, force: true });
  }
}

const rpc = async (local, method, params) => (await handleRpc(local, { jsonrpc: '2.0', id: 1, method, params })).result;
// Each request on a connection of its own: every test starts a server on a free port, the system hands the same
// port out again, and a connection kept from the test before is then a dead one (seen as ECONNRESET on GitHub).
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', connection: 'close' };

// Plays the app once: takes the next command and answers it.
async function answerOne(base, answer) {
  const { command } = await (await fetch(`${base}/remote/poll`, { headers })).json();
  await fetch(`${base}/remote/result`, { method: 'POST', headers, body: JSON.stringify({ id: command.id, ok: true, ...answer(command) }) });
  return command;
}

test('the protocol starts and lists the tools', () =>
  withLocal(async (local) => {
    const start = await rpc(local, 'initialize', { protocolVersion: '2025-06-18' });
    assert.equal(start.serverInfo.name, 'overbrim');
    assert.equal(await handleRpc(local, { jsonrpc: '2.0', method: 'notifications/initialized' }), null);
    const { tools } = await rpc(local, 'tools/list');
    for (const name of ['status', 'page', 'evaluate', 'wait', 'screenshot', 'touch', 'capture', 'sequence']) {
      assert.ok(tools.some((tool) => tool.name === name && tool.inputSchema.type === 'object'), name);
    }
    assert.equal(tools.length, 13);
  }));

test('without the app a tool says how to pair', () =>
  withLocal(async (local) => {
    const status = await rpc(local, 'tools/call', { name: 'status', arguments: {} });
    assert.match(status.content[0].text, /^\{"connected":false,"howToPair":/);
    assert.match(status.content[0].text, /localhost:9124/);
    const open = await rpc(local, 'tools/call', { name: 'page', arguments: { open: 'https://a.example' } });
    assert.equal(open.isError, true);
    assert.match(open.content[0].text, /not connected/);
  }));

test('a tool call reaches the app and brings its answer back', () =>
  withLocal(async (local, base, dir) => {
    const app = answerOne(base, () => ({ value: JSON.stringify({ title: 'Game' }) }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const result = await rpc(local, 'tools/call', { name: 'evaluate', arguments: { code: 'return { title: document.title }' } });
    assert.deepEqual(JSON.parse(result.content[0].text), { title: 'Game' });
    assert.ok((await app).code.includes('return { title: document.title }'));

    const shot = answerOne(base, () => ({ screenshot: 'anBlZw==' }));
    const picture = await rpc(local, 'tools/call', { name: 'screenshot', arguments: {} });
    assert.deepEqual(picture.content[0], { type: 'image', data: 'anBlZw==', mimeType: 'image/jpeg' });
    assert.equal((await shot).width, 400);

    // A store build has no native touches: asked once, and the drag then goes as events in the page.
    const drag = (async () => [await answerOne(base, () => ({ nativeTouches: false })), await answerOne(base, () => ({ value: '"canvas"' }))])();
    const dragged = await rpc(local, 'tools/call', { name: 'touch', arguments: { drag: [[[10, 20], [30, 40]]], duration_ms: 500 } });
    assert.equal(dragged.content[0].text, 'canvas');
    const [asked, sent] = await drag;
    assert.equal(asked.type, 'status');
    assert.equal(sent.type, 'eval');
    assert.ok(sent.code.includes('const paths = [[[10,20],[30,40]]];'));

    const record = answerOne(base, () => ({ video: Buffer.from('mp4').toString('base64') }));
    const video = await rpc(local, 'tools/call', { name: 'capture', arguments: { video_seconds: 2 } });
    assert.match(video.content[0].text, /videos.*\.mp4$/);
    assert.equal(await readFile(video.content[0].text, 'utf8'), 'mp4');
    assert.ok((await record).seconds === 2 && dir);

    // A sequence is one call for the assistant and one command after another for the app.
    const app2 = (async () => [await answerOne(base, () => ({ value: '"canvas"' })), await answerOne(base, () => ({ value: '"Menu"' }))])();
    const chain = await rpc(local, 'tools/call', { name: 'sequence', arguments: { steps: [
      { tool: 'touch', args: { touch: [5, 6] } }, { tool: 'evaluate', args: { code: 'return document.title' } },
    ] } });
    assert.deepEqual(chain.content, [{ type: 'text', text: 'Menu' }]);
    assert.deepEqual((await app2).map((command) => command.type), ['eval', 'eval']);
    const broken = await rpc(local, 'tools/call', { name: 'sequence', arguments: { steps: [{ tool: 'touch' }, { tool: 'screenshot' }] } });
    assert.equal(broken.isError, true);
    assert.match(broken.content[0].text, /^step 1 of 2 \(touch\) failed: give one of/);
  }));

test('the pairing page carries the link for the app and the relay needs the token', () =>
  withLocal(async (local, base) => {
    const page = await (await fetch(`${base}/`, { headers: { connection: 'close' } })).text();
    assert.match(page, /<svg/);
    const link = new URL(local.link);
    assert.equal(link.searchParams.get('url'), 'http://192.168.1.20:9124/reports');
    assert.equal(link.searchParams.get('token'), token);
    assert.equal(link.searchParams.get('remote'), '1');
    assert.equal((await fetch(`${base}/remote/poll`, { headers: { connection: 'close' } })).status, 401);
  }));

test('the program speaks the protocol over standard input and output', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'overbrim-mcp-'));
  const child = spawn(process.execPath, [fileURLToPath(new URL('../mcp/overbrim-mcp.mjs', import.meta.url))], {
    env: { ...process.env, OVERBRIM_PORT: '39124', OVERBRIM_DIR: dir, HOME: dir },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  try {
    const reply = new Promise((resolve) => child.stdout.once('data', (data) => resolve(JSON.parse(String(data).split('\n')[0]))));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/list' }) + '\n');
    const { id, result } = await reply;
    assert.equal(id, 7);
    assert.equal(result.tools.length, 13);
  } finally {
    child.kill();
    await rm(dir, { recursive: true, force: true });
  }
});
