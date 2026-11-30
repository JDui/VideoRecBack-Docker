const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../app/static/inline-player.js'), 'utf8');

class Element {
  constructor() {
    this.listeners = new Map();
    this.children = [];
    this.style = { setProperty() {} };
    const classes = new Set();
    this.classList = { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) };
  }
  addEventListener(name, listener) { this.listeners.set(name, [...(this.listeners.get(name) || []), listener]); }
  emit(name, event = {}) { for (const listener of this.listeners.get(name) || []) listener(event); }
  replaceChildren(...children) { this.children = children; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  getBoundingClientRect() { return { width: 500, height: 400 }; }
  dispatchEvent(event) { this.emit(event.type, event); }
  getAttribute() { return '/video/1/play?embed=1'; }
}

function fixture() {
  const document = new Element();
  const window = new Element();
  const shell = new Element();
  const page = new Element();
  const body = new Element();
  document.body = body;
  document.documentElement = new Element();
  shell.parentElement = page;
  page.parentElement = body;
  const pane = new Element();
  const frame = new Element();
  const playerDocument = new Element();
  const slots = new Map(['[data-inline-media-actions]', '[data-inline-player-metadata]', '[data-inline-player-notices]'].map(name => [name, new Element()]));
  pane.querySelector = selector => slots.get(selector) || null;
  shell.querySelector = selector => selector === '[data-player-frame]' ? frame : ['[data-inline-player]', '.preview-pane'].includes(selector) ? pane : null;
  document.querySelectorAll = selector => selector === '.app-shell, .home-player-shell' ? [shell] : [];
  shell.classList.add('player-open');
  frame.closest = () => pane;
  pane.closest = () => shell;
  pane.parentElement = shell;
  window.scrollX = 7; window.scrollY = 33;
  window.scrollTo = (x, y) => { window.scrollX = x; window.scrollY = y; };
  const controller = new AbortController();
  frame.contentDocument = playerDocument;
  const mutations = [];
  class MutationObserver { constructor(callback) { mutations.push(callback); } observe() {} }
  class ResizeObserver { observe() {} }
  window.VideoRecBackPage = { register: callback => callback({
    on: (target, name, listener) => target.addEventListener(name, listener), signal: controller.signal,
    fetch() {}, setTimeout() {}, ResizeObserver, MutationObserver,
  }) };
  vm.runInNewContext(source, {
    document, window, MutationObserver, ResizeObserver, URL, CustomEvent,
    innerWidth: 1440, innerHeight: 900,
    matchMedia: () => Object.assign(new Element(), { matches: true }),
    getComputedStyle: () => ({ getPropertyValue: () => 'linear' }),
  });
  const events = [];
  const keys = { down: event => events.push(['down', event]), up: event => events.push(['up', event]), cancel: () => events.push(['cancel']) };
  assert.equal(window.VideoRecBackPlayer.mountHeader(frame, playerDocument, keys), true);
  return { window, document, shell, pane, page, frame, playerDocument, events, keys, mutations, controller };
}

test('split-player header forwards left and right modifiers and release unchanged', () => {
  const f = fixture();
  for (const key of ['ArrowLeft', 'ArrowRight', ' ']) {
    for (const modifiers of [{ ctrlKey: true }, { shiftKey: true }, {}]) {
      const event = { key, ...modifiers, target: new Element() };
      f.document.emit('keydown', event); f.document.emit('keyup', event);
      assert.deepEqual(f.events.splice(0), [['down', event], ['up', event]]);
    }
  }
});

test('closed or replaced split-player documents do not receive new key presses', () => {
  const f = fixture();
  f.shell.classList.remove('player-open'); f.document.emit('keydown', { key: 'ArrowLeft', ctrlKey: true });
  assert.equal(f.events.length, 0);
  f.shell.classList.add('player-open'); f.frame.contentDocument = new Element();
  f.document.emit('keydown', { key: 'ArrowLeft', ctrlKey: true }); f.document.emit('keyup', { key: ' ' });
  assert.equal(f.events.length, 0);
});

test('blur, hidden page and replacing the source release held shortcuts', () => {
  const f = fixture();
  f.window.emit('blur');
  f.document.hidden = true; f.document.emit('visibilitychange');
  f.window.emit('pagehide');
  f.mutations[0]();
  assert.deepEqual(f.events, [['cancel'], ['cancel'], ['cancel'], ['cancel']]);
  f.document.emit('keydown', { key: 'ArrowLeft', shiftKey: true });
  assert.equal(f.events.length, 4);
});


test('iframe fallback expands the parent pane without moving or reloading the iframe', () => {
  const f = fixture();
  const exits = [];
  const api = f.window.VideoRecBackPlayer;
  assert.equal(api.setViewportFullscreen(f.frame, f.playerDocument, true, reason => exits.push(reason)), true);
  assert.equal(f.pane.classList.contains('is-viewport-fullscreen'), true);
  assert.equal(f.document.body.classList.contains('has-inline-viewport-fullscreen'), true);
  assert.equal(f.document.documentElement.classList.contains('has-inline-viewport-fullscreen'), true);
  assert.equal(f.shell.classList.contains('inline-viewport-host'), true);
  assert.equal(f.page.classList.contains('inline-viewport-host'), true);
  assert.equal(f.frame.contentDocument, f.playerDocument);
  assert.equal(f.pane.parentElement, f.shell);
  f.window.scrollY = 0;
  api.setViewportFullscreen(f.frame, f.playerDocument, false);
  assert.equal(f.pane.classList.contains('is-viewport-fullscreen'), false);
  assert.equal(f.document.body.classList.contains('has-inline-viewport-fullscreen'), false);
  assert.equal(f.shell.classList.contains('inline-viewport-host'), false);
  assert.equal(f.page.classList.contains('inline-viewport-host'), false);
  assert.equal(f.window.scrollY, 33);
  assert.equal(f.shell.classList.contains('player-open'), true);
  assert.deepEqual(exits, []);
});

test('parent Escape delegates exit to the active embedded player', () => {
  const f = fixture();
  const api = f.window.VideoRecBackPlayer;
  const exits = [];
  api.setViewportFullscreen(f.frame, f.playerDocument, true, reason => {
    exits.push(reason); api.setViewportFullscreen(f.frame, f.playerDocument, false);
  });
  let prevented = false;
  f.document.emit('keydown', { key: 'Escape', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.deepEqual(exits, ['user']);
  assert.equal(f.document.body.classList.contains('has-inline-viewport-fullscreen'), false);
});

for (const action of ['source', 'close', 'pagehide', 'popstate']) {
  test(`${action} restores the parent pane and clears the embedded fullscreen state`, async () => {
    const f = fixture();
    const exits = [];
    const api = f.window.VideoRecBackPlayer;
    api.setViewportFullscreen(f.frame, f.playerDocument, true, reason => exits.push(reason));
    if (action === 'source') f.mutations[0]();
    else if (action === 'close') await api.transition(f.shell, () => f.shell.classList.remove('player-open'), true);
    else f.window.emit(action);
    assert.deepEqual(exits, ['reset']);
    assert.equal(f.pane.classList.contains('is-viewport-fullscreen'), false);
    assert.equal(f.document.body.classList.contains('has-inline-viewport-fullscreen'), false);
    assert.equal(f.document.documentElement.classList.contains('has-inline-viewport-fullscreen'), false);
    assert.equal(f.frame.contentDocument, f.playerDocument);
    assert.equal(f.window.scrollY, 33);
  });
}

test('a stale iframe document cannot expand the parent pane', () => {
  const f = fixture();
  assert.equal(f.window.VideoRecBackPlayer.setViewportFullscreen(f.frame, new Element(), true), false);
  assert.equal(f.pane.classList.contains('is-viewport-fullscreen'), false);
});
