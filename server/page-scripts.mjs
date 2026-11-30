// Scripts the remote control runs in the page through `eval`.

// Pointer, touch and mouse events at a point of the page, for games that listen to any of them.
export const tapScript = (x, y) => `
  const x = ${Number(x)}, y = ${Number(y)};
  try { webkit.messageHandlers.overbrim.postMessage({ type: 'ring', x, y }); } catch (e) {}
  const target = document.elementFromPoint(x, y) || document.body;
  const common = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, screenX: x, screenY: y };
  const pointer = { ...common, pointerId: 1, pointerType: 'touch', isPrimary: true, button: 0 };
  const touches = (type) => {
    try {
      const touch = new Touch({ identifier: 1, target, clientX: x, clientY: y, pageX: x + scrollX, pageY: y + scrollY });
      const list = type === 'touchend' ? [] : [touch];
      target.dispatchEvent(new TouchEvent(type, { ...common, touches: list, targetTouches: list, changedTouches: [touch] }));
    } catch (e) {}
  };
  target.dispatchEvent(new PointerEvent('pointerdown', { ...pointer, buttons: 1 }));
  touches('touchstart');
  target.dispatchEvent(new MouseEvent('mousedown', { ...common, buttons: 1 }));
  await new Promise((resolve) => setTimeout(resolve, 50));
  target.dispatchEvent(new PointerEvent('pointerup', pointer));
  touches('touchend');
  target.dispatchEvent(new MouseEvent('mouseup', common));
  target.dispatchEvent(new MouseEvent('click', common));
  return (target.tagName || '').toLowerCase() + (target.id ? '#' + target.id : '');
`;

// Timers that keep running when the page's clock is slowed or stopped (`timeShim`). Every script here starts with
// it, and `evaluate` gives it to the caller's code as `sleep(ms)`.
export const prelude = `
  const native = window.__overbrimNative || {
    setTimeout: window.setTimeout.bind(window),
    now: performance.now.bind(performance),
  };
  const sleep = (ms) => new Promise((resolve) => native.setTimeout(resolve, ms));
`;

// Fingers held on the page or drawn across it, as page events: what `touch` and `drag` are in a build without
// native touches, which is every build the App Store has. One path per finger, all moving together over
// `milliseconds`; a path of one point is a finger held still. Each finger sends pointer events and takes part in
// the touch events (every finger down is in `touches`, so two paths read as a pinch); the first also sends the
// mouse's, and a click when it ends where it began. Like a real finger, everything goes to what was under it
// when it came down. Pages that only trust real input (`isTrusted`), and the browser's own scrolling, do not
// follow these.
export const dragScript = (paths, milliseconds) => `
  ${prelude}
  const paths = ${JSON.stringify(paths)};
  const length = ${Number(milliseconds) || 0};
  const point = (path, part) => {
    if (path.length === 1) return path[0];
    const sizes = path.slice(1).map((to, index) => Math.hypot(to[0] - path[index][0], to[1] - path[index][1]));
    const whole = sizes.reduce((sum, size) => sum + size, 0);
    if (!whole) return path[0];
    let left = Math.min(1, Math.max(0, part)) * whole;
    for (let index = 0; index < sizes.length; index += 1) {
      if (left <= sizes[index] || index === sizes.length - 1) {
        const along = sizes[index] ? Math.min(1, left / sizes[index]) : 0;
        return [path[index][0] + (path[index + 1][0] - path[index][0]) * along, path[index][1] + (path[index + 1][1] - path[index][1]) * along];
      }
      left -= sizes[index];
    }
    return path[path.length - 1];
  };
  const fingers = paths.map((path, index) => {
    const [x, y] = path[0];
    return { id: index + 1, path, x, y, target: document.elementFromPoint(x, y) || document.body };
  });
  try { webkit.messageHandlers.overbrim.postMessage({ type: 'ring', x: fingers[0].x, y: fingers[0].y }); } catch (e) {}
  const common = (finger) => ({ bubbles: true, cancelable: true, composed: true, clientX: finger.x, clientY: finger.y, screenX: finger.x, screenY: finger.y });
  const touchOf = (finger) => new Touch({ identifier: finger.id, target: finger.target, clientX: finger.x, clientY: finger.y, pageX: finger.x + scrollX, pageY: finger.y + scrollY });
  const send = (finger, kind, down) => {
    const pointer = { ...common(finger), pointerId: finger.id, pointerType: 'touch', isPrimary: finger.id === 1, button: kind === 'move' ? -1 : 0 };
    finger.target.dispatchEvent(new PointerEvent({ start: 'pointerdown', move: 'pointermove', end: 'pointerup' }[kind], { ...pointer, buttons: kind === 'end' ? 0 : 1 }));
    try {
      const all = down.map(touchOf);
      const mine = down.filter((other) => other.target === finger.target).map(touchOf);
      finger.target.dispatchEvent(new TouchEvent('touch' + kind, { ...common(finger), touches: all, targetTouches: mine, changedTouches: [touchOf(finger)] }));
    } catch (e) {}
    if (finger.id === 1) {
      finger.target.dispatchEvent(new MouseEvent({ start: 'mousedown', move: 'mousemove', end: 'mouseup' }[kind], { ...common(finger), buttons: kind === 'end' ? 0 : 1 }));
    }
  };
  for (const finger of fingers) send(finger, 'start', fingers.slice(0, finger.id));
  const start = native.now();
  const moving = fingers.some((finger) => finger.path.length > 1);
  for (;;) {
    const part = length > 0 ? (native.now() - start) / length : 1;
    if (moving) {
      for (const finger of fingers) {
        if (finger.path.length < 2) continue;
        [finger.x, finger.y] = point(finger.path, part);
        send(finger, 'move', fingers);
      }
    }
    if (part >= 1) break;
    await sleep(Math.min(16, Math.max(1, length - (native.now() - start))));
  }
  for (const finger of fingers) send(finger, 'end', fingers.slice(finger.id));
  const first = fingers[0];
  const [x0, y0] = first.path[0];
  if (Math.hypot(first.x - x0, first.y - y0) < 10) first.target.dispatchEvent(new MouseEvent('click', common(first)));
  return (first.target.tagName || '').toLowerCase() + (first.target.id ? '#' + first.target.id : '');
`;

// The page's clock under control: performance.now, Date, requestAnimationFrame and timers follow a virtual clock
// that can run slower or faster, stop, and advance frame by frame. CSS and Web Animations follow; audio and video
// do not. Installed as a script every page starts with; installed late it still catches a game that asks for
// `requestAnimationFrame` by name each frame.
export const timeShim = `(() => {
  if (window.__overbrimTime) return;
  const native = {
    setTimeout: window.setTimeout.bind(window),
    clearTimeout: window.clearTimeout.bind(window),
    setInterval: window.setInterval.bind(window),
    clearInterval: window.clearInterval.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
    now: performance.now.bind(performance),
    Date: window.Date,
  };
  window.__overbrimNative = native;
  const FRAME = 1000 / 60;
  let speed = 1;
  let paused = false;
  let steps = 0;
  let stepped = [];
  let virtual = native.now();
  let lastReal = virtual;
  const dateOffset = native.Date.now() - virtual;
  const advance = () => {
    const real = native.now();
    if (!paused) virtual += (real - lastReal) * speed;
    lastReal = real;
    return virtual;
  };
  performance.now = () => advance();
  const dateNow = () => Math.round(advance() + dateOffset);
  // Real Date objects with the real prototype, so dates the engine makes itself are still \`instanceof Date\`.
  function VirtualDate(...args) {
    if (!new.target) return new native.Date(dateNow()).toString();
    return args.length === 0 ? new native.Date(dateNow()) : new native.Date(...args);
  }
  VirtualDate.prototype = native.Date.prototype;
  VirtualDate.now = dateNow;
  VirtualDate.parse = native.Date.parse;
  VirtualDate.UTC = native.Date.UTC;
  window.Date = VirtualDate;

  let nextId = 1e9;
  const timers = new Map();
  const schedule = (callback, delay, args, repeat) => {
    const id = nextId++;
    const wait = Math.max(Number(delay) || 0, 0);
    timers.set(id, { callback, args, due: advance() + wait, every: repeat ? Math.max(wait, 1) : 0 });
    return id;
  };
  window.setTimeout = (callback, delay, ...args) =>
    typeof callback === 'function' ? schedule(callback, delay, args, false) : native.setTimeout(callback, delay, ...args);
  window.setInterval = (callback, delay, ...args) =>
    typeof callback === 'function' ? schedule(callback, delay, args, true) : native.setInterval(callback, delay, ...args);
  window.clearTimeout = (id) => { if (!timers.delete(id)) native.clearTimeout(id); };
  window.clearInterval = (id) => { if (!timers.delete(id)) native.clearInterval(id); };
  const runTimers = () => {
    const now = virtual;
    const due = [...timers].filter(([, timer]) => timer.due <= now).sort((a, b) => a[1].due - b[1].due);
    for (const [id, timer] of due) {
      if (!timers.has(id)) continue;
      if (timer.every) timer.due = Math.max(timer.due + timer.every, now); else timers.delete(id);
      try { timer.callback(...timer.args); } catch (error) { console.error(error); }
    }
  };
  native.setInterval(() => { if (!paused) { advance(); runTimers(); } }, 4);

  let nextFrame = 1;
  let frames = new Map();
  window.requestAnimationFrame = (callback) => { const id = nextFrame++; frames.set(id, callback); return id; };
  window.cancelAnimationFrame = (id) => { frames.delete(id); };
  const runFrame = () => {
    const callbacks = [...frames.values()];
    frames = new Map();
    for (const callback of callbacks) {
      try { callback(virtual); } catch (error) { console.error(error); }
    }
  };
  const touched = new Set();
  const paceAnimations = () => {
    const rate = paused ? 0 : speed;
    if (rate === 1 && touched.size === 0) return;
    try {
      for (const animation of document.getAnimations()) {
        if (rate !== 1) touched.add(animation);
        if (touched.has(animation) && animation.playbackRate !== rate) animation.playbackRate = rate;
      }
      if (rate === 1) touched.clear();
    } catch (error) {}
  };
  let count = 0;
  const pump = () => {
    advance();
    if (!paused) {
      runFrame();
    } else if (steps > 0) {
      steps -= 1;
      virtual += FRAME;
      runTimers();
      runFrame();
      if (steps === 0) { for (const done of stepped) done(); stepped = []; }
    }
    if ((count++) % 20 === 0) paceAnimations();
    native.requestAnimationFrame(pump);
  };
  native.requestAnimationFrame(pump);

  const state = () => ({ speed, paused, now: Math.round(advance()) });
  window.__overbrimTime = {
    state,
    set(options) {
      advance();
      if (typeof options.speed === 'number' && options.speed > 0) speed = Math.min(Math.max(options.speed, 0.01), 20);
      if (typeof options.paused === 'boolean') paused = options.paused;
      paceAnimations();
      return state();
    },
    step(frameCount) {
      paused = true;
      steps += Math.min(Math.max(Math.round(frameCount) || 1, 1), 600);
      return new Promise((resolve) => stepped.push(() => resolve(state())));
    },
  };
})();`;

// Reloads the page when the site publishes a new version: the page's own HTML is fetched again every few seconds
// and a change that is still there on the next look reloads without cache (HTML that differs on every request
// never settles, so it never reloads).
export const autoReloadShim = (seconds) => `(() => {
  if (window.__overbrimAutoReload) return;
  const timer = (window.__overbrimNative || window).setInterval;
  const address = location.href.split('#')[0];
  let seen = null;
  let candidate = null;
  const look = async () => {
    if (navigator.onLine === false) return;
    try {
      const response = await fetch(address + (address.includes('?') ? '&' : '?') + '__overbrim=' + Date.now(), { cache: 'no-store' });
      if (!response.ok) return;
      const html = await response.text();
      if (seen === null) seen = html;
      else if (html === seen) candidate = null;
      else if (html === candidate) {
        try { webkit.messageHandlers.overbrim.postMessage({ type: 'reload' }); } catch (error) { location.reload(); }
      } else candidate = html;
    } catch (error) {}
  };
  window.__overbrimAutoReload = timer.call(window, look, ${Math.max(Number(seconds) || 5, 2) * 1000});
  look();
})();`;

// What can be touched on the screen, for pages made of HTML: links, buttons, fields, anything with a pointer
// cursor, and canvases, with their centre in page points.
export const elementsScript = `
  const width = innerWidth, height = innerHeight;
  const found = new Set(document.querySelectorAll(
    'a[href],button,input,select,textarea,summary,canvas,video,[role],[onclick],[tabindex]:not([tabindex="-1"])'));
  let scanned = 0;
  for (const element of document.querySelectorAll('body *')) {
    if (++scanned > 4000) break;
    if (getComputedStyle(element).cursor === 'pointer' &&
        (!element.parentElement || getComputedStyle(element.parentElement).cursor !== 'pointer')) found.add(element);
  }
  const elements = [];
  for (const element of found) {
    const box = element.getBoundingClientRect();
    if (box.width < 2 || box.height < 2 || box.right <= 0 || box.bottom <= 0 || box.left >= width || box.top >= height) continue;
    const style = getComputedStyle(element);
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue;
    const x = Math.min(Math.max(box.left + box.width / 2, 0), width - 1);
    const y = Math.min(Math.max(box.top + box.height / 2, 0), height - 1);
    const top = document.elementFromPoint(x, y);
    const label = (element.getAttribute('aria-label') || element.innerText || element.value || element.placeholder ||
      element.getAttribute('title') || element.getAttribute('alt') || '').trim().replace(/\\s+/g, ' ').slice(0, 60);
    const entry = {
      tag: element.tagName.toLowerCase(), x: Math.round(x), y: Math.round(y),
      width: Math.round(box.width), height: Math.round(box.height),
    };
    if (label) entry.text = label;
    if (element.id) entry.id = element.id;
    if (element.getAttribute('role')) entry.role = element.getAttribute('role');
    if (element.disabled) entry.disabled = true;
    if (top && top !== element && !element.contains(top) && !top.contains(element)) entry.covered = true;
    elements.push(entry);
    if (elements.length >= 150) break;
  }
  return { viewport: { width, height }, elements };
`;

// Writes down the owner's own touches (pointer events, with the browser's clock) until `stopRecordingScript`.
export const startRecordingScript = `
  if (window.__overbrimRecording) window.__overbrimRecording.stop();
  const samples = [];
  const note = (event) => samples.push([event.type, event.pointerId, event.timeStamp, event.clientX, event.clientY]);
  const types = ['pointerdown', 'pointermove', 'pointerup', 'pointercancel'];
  for (const type of types) addEventListener(type, note, { capture: true, passive: true });
  window.__overbrimRecording = {
    samples,
    stop() { for (const type of types) removeEventListener(type, note, { capture: true }); },
  };
  return true;
`;

// The recording as fingers: each a list of [seconds, x, y] from its touch down to its lift.
export const stopRecordingScript = `
  const recording = window.__overbrimRecording;
  if (!recording) return null;
  recording.stop();
  window.__overbrimRecording = null;
  const fingers = [];
  const open = new Map();
  let start = null;
  for (const [type, id, time, x, y] of recording.samples) {
    if (type === 'pointerdown') {
      if (start === null) start = time;
      const finger = [];
      open.set(id, finger);
      fingers.push(finger);
    }
    const finger = open.get(id);
    if (!finger) continue;
    const sample = [Math.round(time - start) / 1000, Math.round(x * 10) / 10, Math.round(y * 10) / 10];
    const last = finger[finger.length - 1];
    const ends = type === 'pointerup' || type === 'pointercancel';
    if (!last || ends || sample[0] - last[0] >= 0.008) finger.push(sample);
    if (ends) open.delete(id);
  }
  const duration = Math.max(0, ...fingers.map((finger) => finger[finger.length - 1][0]));
  return { url: location.href, viewport: { width: innerWidth, height: innerHeight }, duration, fingers };
`;

// Plays fingers back with synthetic pointer events, for builds without native touches. Each finger's events go to
// the element under its first point, as a real touch's do.
export const replayScript = (fingers) => `
  ${prelude}
  const fingers = ${JSON.stringify(fingers)};
  const start = native.now();
  await Promise.all(fingers.map(async (samples, index) => {
    let target = null;
    for (let step = 0; step < samples.length; step += 1) {
      const [time, x, y] = samples[step];
      const wait = time * 1000 - (native.now() - start);
      if (wait > 0) await sleep(wait);
      if (!target) target = document.elementFromPoint(x, y) || document.body;
      const last = step === samples.length - 1;
      const type = step === 0 ? 'pointerdown' : last ? 'pointerup' : 'pointermove';
      const common = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, screenX: x, screenY: y };
      target.dispatchEvent(new PointerEvent(type, {
        ...common, pointerId: index + 1, pointerType: 'touch', isPrimary: index === 0, button: 0, buttons: last ? 0 : 1,
      }));
      if (samples.length === 1) target.dispatchEvent(new PointerEvent('pointerup', { ...common, pointerId: index + 1, pointerType: 'touch' }));
      if (last && Math.hypot(x - samples[0][1], y - samples[0][2]) < 10) target.dispatchEvent(new MouseEvent('click', common));
    }
  }));
  return true;
`;

// The phone held at an angle, for games steered by tilting it: the real sensor's events are held back and
// synthetic ones are sent 60 times a second until `off`.
export const tiltScript = ({ alpha = 0, beta = 0, gamma = 0, off = false }) => `
  const timers = window.__overbrimNative || window;
  if (window.__overbrimTilt) {
    (timers.clearInterval || clearInterval).call(window, window.__overbrimTilt.timer);
    removeEventListener('deviceorientation', window.__overbrimTilt.block, true);
    removeEventListener('devicemotion', window.__overbrimTilt.block, true);
    window.__overbrimTilt = null;
  }
  if (${Boolean(off)}) return 'off';
  const block = (event) => { if (event.isTrusted) event.stopImmediatePropagation(); };
  addEventListener('deviceorientation', block, true);
  addEventListener('devicemotion', block, true);
  for (const kind of [window.DeviceOrientationEvent, window.DeviceMotionEvent]) {
    try { if (kind) kind.requestPermission = async () => 'granted'; } catch (error) {}
  }
  const alpha = ${Number(alpha) || 0}, beta = ${Number(beta) || 0}, gamma = ${Number(gamma) || 0};
  const radians = Math.PI / 180;
  const gravity = {
    x: 9.81 * Math.sin(gamma * radians) * Math.cos(beta * radians),
    y: -9.81 * Math.sin(beta * radians),
    z: -9.81 * Math.cos(beta * radians) * Math.cos(gamma * radians),
  };
  // The sensor events' own constructors where the browser has them; otherwise a plain event with the same fields.
  let made = 'sensor events';
  const make = (kind, type, fields) => {
    try {
      return new kind(type, fields);
    } catch (error) {
      made = 'plain events';
      const event = new Event(type);
      for (const [name, value] of Object.entries(fields)) Object.defineProperty(event, name, { value });
      return event;
    }
  };
  const send = () => {
    dispatchEvent(make(window.DeviceOrientationEvent, 'deviceorientation', { alpha, beta, gamma, absolute: false }));
    dispatchEvent(make(window.DeviceMotionEvent, 'devicemotion', {
      acceleration: { x: 0, y: 0, z: 0 }, accelerationIncludingGravity: gravity,
      rotationRate: { alpha: 0, beta: 0, gamma: 0 }, interval: 16,
    }));
  };
  window.__overbrimTilt = { block, timer: (timers.setInterval || setInterval).call(window, send, 16) };
  send();
  return { alpha, beta, gamma, sent: made };
`;

const keyCodes = {
  Enter: 13, Escape: 27, ' ': 32, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Backspace: 8, Tab: 9, Shift: 16,
  Control: 17, Alt: 18,
};

// A key of a keyboard: `press` is down, a short hold and up. Games that listen to keydown/keyup get it; text
// fields do not fill in from synthetic keys.
export const keyScript = ({ key, action = 'press', hold = 60 }) => {
  const name = String(key);
  const letter = /^[a-z]$/i.test(name), digit = /^[0-9]$/.test(name);
  const code = letter ? `Key${name.toUpperCase()}` : digit ? `Digit${name}` : name === ' ' ? 'Space'
    : name === 'Shift' || name === 'Control' || name === 'Alt' ? `${name}Left` : name;
  const keyCode = keyCodes[name] ?? (letter || digit ? name.toUpperCase().charCodeAt(0) : 0);
  return `
  ${prelude}
  const send = (type) => {
    const event = new KeyboardEvent(type, { key: ${JSON.stringify(name)}, code: ${JSON.stringify(code)}, bubbles: true, cancelable: true, composed: true });
    for (const field of ['keyCode', 'which']) Object.defineProperty(event, field, { get: () => ${keyCode} });
    (document.activeElement || document.body).dispatchEvent(event);
  };
  const action = ${JSON.stringify(action)};
  if (action !== 'up') send('keydown');
  if (action === 'press') await sleep(${Math.min(Math.max(Number(hold) || 60, 0), 10000)});
  if (action !== 'down') send('keyup');
  return true;
`;
};

// A virtual game controller with the standard layout (buttons 0–16, axes left x/y and right x/y).
export const gamepadScript = ({ pressed = [], axes = [0, 0, 0, 0], disconnect = false }) => `
  if (${Boolean(disconnect)}) {
    if (window.__overbrimGamepad) {
      navigator.getGamepads = window.__overbrimGamepad.original;
      const event = new Event('gamepaddisconnected');
      Object.defineProperty(event, 'gamepad', { value: window.__overbrimGamepad.pad });
      dispatchEvent(event);
      window.__overbrimGamepad = null;
    }
    return 'disconnected';
  }
  const fresh = !window.__overbrimGamepad;
  if (fresh) {
    const pad = {
      id: 'Overbrim virtual gamepad', index: 0, connected: true, mapping: 'standard', timestamp: 0,
      buttons: Array.from({ length: 17 }, () => ({ pressed: false, touched: false, value: 0 })), axes: [0, 0, 0, 0],
      vibrationActuator: null,
    };
    window.__overbrimGamepad = { pad, original: navigator.getGamepads };
    navigator.getGamepads = () => [pad];
  }
  const pad = window.__overbrimGamepad.pad;
  const pressed = new Set(${JSON.stringify(pressed.map(Number))});
  pad.buttons = pad.buttons.map((button, index) => ({ pressed: pressed.has(index), touched: pressed.has(index), value: pressed.has(index) ? 1 : 0 }));
  pad.axes = ${JSON.stringify(axes.map((value) => Math.min(Math.max(Number(value) || 0, -1), 1)))};
  pad.timestamp = performance.now();
  if (fresh) {
    const event = new Event('gamepadconnected');
    Object.defineProperty(event, 'gamepad', { value: pad });
    dispatchEvent(event);
  }
  return { pressed: [...pressed], axes: pad.axes };
`;

// The page is told the network is gone (navigator.onLine and the offline event); the app blocks the requests.
export const onlineScript = (online) => `
  try { Object.defineProperty(Navigator.prototype, 'onLine', { get: () => ${Boolean(online)}, configurable: true }); } catch (error) {}
  dispatchEvent(new Event(${online ? "'online'" : "'offline'"}));
  return navigator.onLine;
`;

// The game's own account of itself, if it offers one: see `README.md` («Game bridge»).
export const gameStateScript = `
  const game = window.overbrimGame;
  if (!game) return { bridge: false };
  return {
    bridge: true,
    about: typeof game.about === 'string' ? game.about : undefined,
    actions: Object.keys(game.actions || {}),
    state: typeof game.state === 'function' ? await game.state() : undefined,
  };
`;

export const gameActionScript = (name, args) => `
  const game = window.overbrimGame;
  if (!game) throw new Error('this page has no game bridge (window.overbrimGame)');
  const action = (game.actions || {})[${JSON.stringify(String(name))}];
  if (typeof action !== 'function') throw new Error('no such action; there are: ' + Object.keys(game.actions || {}).join(', '));
  const result = await action(...${JSON.stringify(Array.isArray(args) ? args : [])});
  return { result: result === undefined ? null : result, state: typeof game.state === 'function' ? await game.state() : undefined };
`;

// Waits inside the page, on the real timers, until a condition holds: `js` (an expression), `text` (visible in the
// page) or `selector` (an element that is shown); `gone` waits for the opposite. After `ms` it gives up for now
// with `pending` and the last error, and the server asks again: a page that reloads meanwhile loses the script.
export const waitScript = ({ js, text, selector, gone = false, ms = 10000 }) => `
  ${prelude}
  const check = async () => ${given(js) ? `(${js}\n)`
    : given(text) ? `((document.body && document.body.innerText) || '').includes(${JSON.stringify(String(text))})`
      : `(() => { const found = document.querySelector(${JSON.stringify(String(selector))}); return Boolean(found) && found.getClientRects().length > 0; })()`};
  const end = native.now() + ${Number(ms) || 0};
  let error = null;
  for (;;) {
    try {
      const value = await check();
      error = null;
      if (${gone ? '!value' : 'value'}) return { value: ${gone ? 'true' : 'value'} };
    } catch (problem) {
      error = String((problem && problem.message) || problem);
    }
    if (native.now() >= end) return { pending: true, error };
    await sleep(40);
  }
`;
const given = (value) => value !== undefined && value !== null;
