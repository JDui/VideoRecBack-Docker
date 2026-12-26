const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../app/static/player.js'), 'utf8').replace(/^import [^\n]+\n/, '');
const flush = () => new Promise(resolve => setImmediate(resolve));

class Element {
  constructor(dataset = {}, matches = []) {
    this.dataset = dataset;
    this.matches = new Set(matches);
    this.listeners = new Map();
    this.attributes = new Map();
    this.hidden = false;
    this.style = { setProperty() {} };
    const classes = new Set();
    this.classList = {
      add: (...names) => names.forEach(name => classes.add(name)),
      remove: (...names) => names.forEach(name => classes.delete(name)),
      contains: name => classes.has(name),
      toggle(name, enabled = !classes.has(name)) { if (enabled) classes.add(name); else classes.delete(name); },
    };
  }
  addEventListener(name, callback, options = {}) {
    const entries = this.listeners.get(name) || [];
    entries.push({ callback, once: options.once });
    this.listeners.set(name, entries);
  }
  emit(name, event = {}) {
    event.target ||= this;
    for (const entry of [...(this.listeners.get(name) || [])]) {
      if (entry.once) this.listeners.set(name, this.listeners.get(name).filter(item => item !== entry));
      entry.callback(event);
    }
    return event;
  }
  setAttribute(name, value) { this.attributes.set(name, value); }
  removeAttribute(name) { if (name === 'src') this.src = ''; }
  closest(selector) { return selector.split(',').some(item => this.matches.has(item.trim())) ? this : null; }
}

function fixture({
  backward = 12, forward = 21, loop = '1', rate = 1.5, embedded = false,
  nativeFullscreen = 'unsupported', parentExpansion = true, randomStart,
  defaultQuality = 'original', duration = '120', rejectAudible = false,
} = {}) {
  let now = 1000;
  let timerId = 0;
  const timers = new Map();
  const instances = [];
  const storage = new Map();
  const localStorage = { getItem: key => storage.get(key) ?? loop, setItem: (key, value) => storage.set(key, value) };
  const video = new Element({ mediaBase: '/media/1' });
  Object.assign(video, {
    paused: true, ended: false, currentTime: 0, duration: 120, volume: .2,
    playbackRate: rate, defaultPlaybackRate: rate, buffered: { length: 0 }, playCalls: 0,
    seekable: { length: 0 },
    canPlayType: () => '',
    load() { this.currentTime = 0; this.ended = false; this.error = null; },
    pause() { this.paused = true; this.emit('pause'); },
    play() {
      this.playCalls++;
      if (rejectAudible && !this.muted) return Promise.reject({ name: 'NotAllowedError' });
      this.paused = false;
      return Promise.resolve();
    },
  });
  const shell = new Element({ videoType: 'flat', videoBitDepth: '8', duration, defaultQuality, randomStart, embed: embedded ? '1' : '0' });
  const stage = new Element();
  const body = new Element();
  const button = new Element();
  const loopToggle = Object.assign(new Element(), { checked: true });
  const fullscreenToggle = new Element();
  const seekControl = Object.assign(new Element({}, ['input']), { max: '10000', value: '0' });
  const seekButtons = [new Element({ seekStep: String(-backward) }), new Element({ seekStep: String(forward) })];
  const qualityButtons = ['original', 'ultra', 'low', 'high'].map(qualityOption => new Element({ qualityOption }));
  const elements = new Map([
    ['.player-shell', shell], ['.player-stage', stage], ['[data-flat-play]', button],
    ['[data-loop-toggle]', loopToggle], ['[data-fullscreen-toggle]', fullscreenToggle],
    ['[data-seek-control]', seekControl],
  ]);
  const document = new Element();
  Object.assign(document, {
    hidden: false, body, activeElement: null,
    querySelector: selector => elements.get(selector) || null,
    querySelectorAll: selector => selector === '[data-quality-option]' ? qualityButtons : selector === '[data-seek-step]' ? seekButtons : [],
    getElementById: id => id === 'videoPlayer' ? video : null,
  });
  class Hls {
    static isSupported() { return true; }
    static Events = { MEDIA_ATTACHED: 'attached', MANIFEST_PARSED: 'manifest', ERROR: 'error' };
    static ErrorTypes = { NETWORK_ERROR: 'network', MEDIA_ERROR: 'media' };
    constructor(config) { this.config = config; this.handlers = {}; instances.push(this); }
    on(name, cb) { this.handlers[name] = cb; }
    attachMedia() { this.handlers.attached(); }
    loadSource(url) { this.url = url; }
    destroy() { this.destroyed = true; }
    startLoad() {}
    recoverMediaError() {}
  }
  const history = { state: null, entries: [], pushState(state) { this.entries.push(this.state); this.state = state; }, back() { this.state = this.entries.pop(); }, replaceState(state) { this.state = state; } };
  const window = new Element();
  Object.assign(window, {
    Hls, MediaSource: { isTypeSupported: () => true },
    setTimeout(cb, delay) { timers.set(++timerId, { cb, at: now + delay }); return timerId; },
    clearTimeout: id => timers.delete(id), setInterval: () => ++timerId, clearInterval() {}, requestAnimationFrame() {},
  });
  const fullscreenRequests = [];
  let parentExit;
  if (embedded) {
    window.frameElement = { contentDocument: document };
    window.parent = { VideoRecBackPlayer: {
      mountHeader: () => false,
      setViewportFullscreen(frame, owner, enabled, onExit) {
        fullscreenRequests.push({ frame, owner, enabled });
        parentExit = onExit;
        return parentExpansion;
      },
    } };
  }
  if (nativeFullscreen === 'reject') {
    document.fullscreenEnabled = true;
    shell.requestFullscreen = () => Promise.reject(new Error('Fullscreen denied'));
  }
  const context = vm.createContext({ window, document, Element, URLSearchParams, URL, Blob, localStorage, history, Date: { now: () => now },
    navigator: { sendBeacon: () => true },
    createPlayerAudio: () => ({ resume() {}, suspend() {}, close() {}, getVolume: () => video.volume }),
    fetch: async () => ({ ok: true, json: async () => ({ hdr: false }) }),
  });
  vm.runInContext(source, context);
  const key = (name, options = {}, type = 'keydown') => document.emit(type, {
    key: name, target: body, defaultPrevented: false, repeat: false, altKey: false, metaKey: false, ctrlKey: false, shiftKey: false,
    preventDefault() { this.defaultPrevented = true; }, ...options,
  });
  return { video, document, window, shell, stage, body, loopToggle, fullscreenToggle, qualityButtons, seekButtons, instances, storage, localStorage, history, key, fullscreenRequests, parentExit: reason => parentExit(reason),
    setSeekable(ranges) {
      video.seekable = { length: ranges.length, start: index => ranges[index][0], end: index => ranges[index][1] };
    },
    click: () => button.emit('click'),
    ready(at = 60) { button.emit('click'); video.emit('loadedmetadata'); video.currentTime = at; video.emit('playing'); },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at; timers.delete(next[0]); next[1].cb(); await flush();
      }
      now = end; await flush();
    },
  };
}

for (const [key, sign, step] of [['ArrowLeft', -1, 12], ['ArrowRight', 1, 21]]) {
  for (const [name, options, factor] of [['normal', {}, 1], ['Ctrl', { ctrlKey: true }, 2.5], ['Shift', { shiftKey: true }, 1 / 3]]) {
    test(`${name} ${key} uses the configured directional step`, () => {
      const f = fixture(); f.ready();
      assert.equal(f.key(key, options).defaultPrevented, true);
      assert.equal(f.video.currentTime, 60 + sign * step * factor);
    });
  }
}

test('seeking clamps to the start/end and repeated keys remain symmetric', () => {
  const f = fixture(); f.ready(15);
  f.key('ArrowLeft', { ctrlKey: true, repeat: true }); assert.equal(f.video.currentTime, 0);
  f.video.currentTime = 100;
  f.key('ArrowRight', { ctrlKey: true, repeat: true }); assert.equal(f.video.currentTime, 120);
});

test('reserved modifiers and editable controls retain their key behavior', () => {
  const f = fixture(); f.ready();
  const options = [{ altKey: true }, { metaKey: true }, { ctrlKey: true, shiftKey: true }, { defaultPrevented: true }];
  for (const key of ['ArrowLeft', 'ArrowRight']) {
    for (const option of options) f.key(key, option);
    for (const selector of ['input', 'select', 'textarea', '[contenteditable]', '[role=slider]', '[role=separator]', '.quality-menu[open]', '[data-player-metadata]']) {
      assert.equal(f.key(key, { target: new Element({}, [selector]), ctrlKey: true }).defaultPrevented, false);
    }
  }
  assert.equal(f.video.currentTime, 60);
});

test('seek before the first play survives media loading', () => {
  const f = fixture();
  f.key('ArrowRight', { ctrlKey: true }); f.key('ArrowLeft', { shiftKey: true });
  assert.equal(f.video.playCalls, 0);
  f.click(); f.video.emit('loadedmetadata');
  assert.equal(f.video.currentTime, 48.5);
});

test('skip buttons accumulate while the original source awaits metadata', () => {
  const f = fixture();
  f.click();
  f.video.duration = NaN;
  f.seekButtons[1].emit('click');
  f.seekButtons[1].emit('click');
  f.seekButtons[0].emit('click');

  f.video.duration = 120;
  f.video.emit('loadedmetadata');
  assert.equal(f.video.currentTime, 30);
});

test('random playback retries muted and reports the actual position after a seek', async () => {
  const f = fixture({ randomStart: '0.25', rejectAudible: true, duration: '0' });
  await flush();
  assert.equal(f.video.playCalls, 2);
  assert.equal(f.video.muted, true);
  assert.equal(f.video.paused, false);
  assert.equal(f.window.VideoRecBackRandomPlayer.position(), 0.25);
  f.video.emit('loadedmetadata');
  assert.equal(f.video.currentTime, 30);
  f.key('ArrowRight');
  f.video.emit('durationchange');
  assert.equal(f.window.VideoRecBackRandomPlayer.position(), 51 / 120);
});

test('random HLS playback starts at the requested offset in the configured quality', async () => {
  const f = fixture({ randomStart: '0.75', defaultQuality: 'low' });
  await flush();
  assert.match(f.instances[0].url, /\/hls\/low\/90000\//);
  f.instances[0].handlers.manifest();
  assert.equal(f.video.playCalls, 1);
  f.video.currentTime = 6;
  assert.equal(f.window.VideoRecBackRandomPlayer.position(), 0.8);
});

test('focused seek range accumulates key repeats and a drag replaces pending seeks on release', async () => {
  const f = fixture(); f.ready(30);
  const target = f.document.querySelector('[data-seek-control]');
  f.video.seeking = true;
  for (const key of ['ArrowRight', 'ArrowRight', 'ArrowLeft']) {
    assert.ok(f.key(key, { target }).defaultPrevented);
    f.video.emit('timeupdate');
  }
  assert.equal(target.value, '5000');
  await f.advance(110);
  assert.equal(f.video.currentTime, 60);
  f.key('ArrowLeft', { target });
  target.emit('pointerdown', { pointerId: 1 });
  target.value = '7500';
  target.emit('input');
  target.emit('change');
  f.video.emit('timeupdate');
  assert.equal(target.value, '7500');
  assert.equal(f.video.currentTime, 60);
  f.window.emit('pointerup', { pointerId: 1 });
  await f.advance(150);
  assert.equal(f.video.currentTime, 90);
});

test('HLS skip buttons use the seekable range and retain the latest target while loading', async () => {
  const f = fixture();
  f.ready(60);
  f.qualityButtons[1].emit('click');
  await flush();
  f.video.duration = Infinity;
  f.video.currentTime = 0;
  f.setSeekable([[0, 24]]);
  f.instances[0].handlers.manifest();
  f.video.emit('loadedmetadata');

  f.seekButtons[1].emit('click');
  assert.equal(f.video.currentTime, 21);
  assert.equal(f.instances.length, 1);
  f.seekButtons[0].emit('click');
  assert.equal(f.video.currentTime, 9);

  f.seekButtons[1].emit('click');
  await f.advance(110);
  assert.match(f.instances[1].url, /\/hls\/ultra\/90000\//);
  assert.equal(f.instances[1].config.startPosition, 0);
  f.video.currentTime = 0;
  f.setSeekable([[0, 4]]);
  f.instances[1].handlers.manifest();
  f.seekButtons[1].emit('click');
  f.seekButtons[0].emit('click');
  f.video.emit('loadedmetadata');
  assert.equal(f.instances.length, 2);
  await f.advance(110);
  assert.equal(f.instances.length, 3);
  assert.match(f.instances[2].url, /\/hls\/ultra\/99000\//);
  assert.equal(f.instances[2].config.startPosition, 0);
});

test('HLS buffering keeps the active stream and a burst of backward seeks only starts the final stream', async () => {
  const f = fixture(); f.ready(60);
  f.qualityButtons[3].emit('click');
  await flush();
  const [active] = f.instances;
  active.handlers.manifest();
  f.video.readyState = 2;
  f.video.emit('playing');
  f.video.emit('waiting');
  f.video.emit('stalled');
  await f.advance(13000);
  assert.equal(active.destroyed, undefined);
  f.key('ArrowLeft'); f.key('ArrowLeft'); f.key('ArrowLeft');
  assert.equal(f.instances.length, 1);
  await f.advance(120);
  assert.equal(f.instances.length, 2);
  assert.match(f.instances[1].url, /\/hls\/high\/24000\//);
});

test('short Space press toggles playback once on release', async () => {
  const f = fixture();
  f.key(' '); assert.equal(f.video.playCalls, 0);
  await f.advance(100); f.key(' ', {}, 'keyup');
  assert.equal(f.video.playCalls, 1);
  f.key(' '); f.key(' ', { repeat: true }); f.key(' ', {}, 'keyup');
  assert.equal(f.video.paused, true);
  assert.equal(f.video.playbackRate, 1.5);
});

test('held Space restores the selected rate after release and a quality change', async () => {
  const f = fixture(); f.ready(); f.key(' ');
  await f.advance(450); assert.equal(f.video.playbackRate, 2.5);
  f.qualityButtons[1].emit('click'); await flush();
  assert.equal(f.video.defaultPlaybackRate, 1.5);
  f.instances[0].handlers.manifest();
  f.key(' ', {}, 'keyup'); assert.equal(f.video.playbackRate, 1.5);
});

for (const cancellation of ['blur', 'pagehide', 'visibilitychange']) {
  test(`${cancellation} cancels pending and held temporary speed without a late toggle`, async () => {
    const f = fixture();
    const cancel = () => {
      if (cancellation === 'visibilitychange') { f.document.hidden = true; f.document.emit(cancellation); }
      else f.window.emit(cancellation);
    };
    f.key(' '); cancel(); await f.advance(500); f.key(' ', {}, 'keyup');
    assert.equal(f.video.playCalls, 0);
    f.document.hidden = false; f.ready(); f.key(' '); await f.advance(450); cancel();
    assert.equal(f.video.playbackRate, 1.5);
    f.key(' ', {}, 'keyup'); assert.equal(f.video.paused, false);
  });
}

test('touch swipe seeks, while long hold restores speed without a second seek', async () => {
  const f = fixture(); f.ready();
  const touch = x => ({ identifier: 1, clientX: x, clientY: 100 });
  const event = points => ({ target: f.stage, touches: points });
  f.stage.emit('touchstart', event([touch(100)]));
  f.stage.emit('touchmove', event([touch(150)]));
  f.stage.emit('touchend', { ...event([]), changedTouches: [touch(160)], cancelable: true, preventDefault() {} });
  assert.equal(f.video.currentTime, 81);
  f.stage.emit('touchstart', event([touch(100)])); await f.advance(450);
  assert.equal(f.video.playbackRate, 2.5);
  f.stage.emit('touchend', { ...event([]), changedTouches: [touch(100)], cancelable: true, preventDefault() {} });
  assert.equal(f.video.playbackRate, 1.5);
  assert.equal(f.video.currentTime, 81);
});

test('loop choice persists and HLS looping rebuilds from logical zero', async () => {
  const f = fixture(); assert.equal(f.video.loop, true);
  f.loopToggle.checked = false; f.loopToggle.emit('change');
  assert.equal(f.video.loop, false); assert.equal([...f.storage.values()].includes('0'), true);
  f.loopToggle.checked = true; f.loopToggle.emit('change');
  f.ready(60); f.qualityButtons[1].emit('click'); await flush();
  assert.equal(f.video.loop, false);
  assert.match(f.instances[0].url, /\/hls\/ultra\/60000\//);
  f.video.ended = true; f.video.emit('ended'); await flush();
  assert.equal(f.instances.length, 2); assert.match(f.instances[1].url, /\/hls\/ultra\/0\//);
});

test('fallback fullscreen retains controls and exits on Escape', async () => {
  const f = fixture(); f.fullscreenToggle.emit('click'); await flush();
  assert.equal(f.shell.classList.contains('is-viewport-fullscreen'), true);
  assert.equal(f.fullscreenToggle.attributes.get('aria-pressed'), 'true');
  f.key('Escape');
  assert.equal(f.shell.classList.contains('is-viewport-fullscreen'), false);
  assert.equal(f.history.state, null);
});


for (const nativeFullscreen of ['unsupported', 'reject']) {
  test(`embedded ${nativeFullscreen} native fullscreen asks the parent to expand before updating state`, async () => {
    const f = fixture({ embedded: true, nativeFullscreen });
    f.ready(60);
    const playCalls = f.video.playCalls;
    f.fullscreenToggle.emit('click'); await flush();
    assert.equal(f.fullscreenRequests.length, 1);
    assert.equal(f.fullscreenRequests[0].owner, f.document);
    assert.equal(f.fullscreenRequests[0].enabled, true);
    assert.equal(f.shell.classList.contains('is-viewport-fullscreen'), true);
    assert.equal(f.fullscreenToggle.attributes.get('aria-pressed'), 'true');
    assert.equal(f.video.currentTime, 60);
    assert.equal(f.video.playCalls, playCalls);
    f.key('Escape');
    assert.equal(f.fullscreenRequests.at(-1).enabled, false);
    assert.equal(f.shell.classList.contains('is-viewport-fullscreen'), false);
    assert.equal(f.history.state, null);
  });
}

test('embedded fallback does not claim fullscreen when its parent cannot expand', async () => {
  const f = fixture({ embedded: true, parentExpansion: false });
  f.fullscreenToggle.emit('click'); await flush();
  assert.equal(f.shell.classList.contains('is-viewport-fullscreen'), false);
  assert.equal(f.history.state, null);
});

test('parent teardown clears child fullscreen without restarting or seeking the video', async () => {
  const f = fixture({ embedded: true }); f.ready(60);
  const playCalls = f.video.playCalls;
  f.fullscreenToggle.emit('click'); await flush(); f.parentExit('reset');
  assert.equal(f.shell.classList.contains('is-viewport-fullscreen'), false);
  assert.equal(f.fullscreenToggle.attributes.get('aria-pressed'), 'false');
  assert.equal(Object.values(f.history.state).includes(true), false);
  assert.equal(f.video.currentTime, 60);
  assert.equal(f.video.playCalls, playCalls);
});

test('parent Escape follows the child fullscreen exit path and releases the parent', async () => {
  const f = fixture({ embedded: true });
  f.fullscreenToggle.emit('click'); await flush(); f.parentExit('user');
  assert.equal(f.fullscreenRequests.at(-1).enabled, false);
  assert.equal(f.history.state, null);
  assert.equal(f.shell.classList.contains('is-viewport-fullscreen'), false);
});
