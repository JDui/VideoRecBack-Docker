const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const staticPath = path.join(__dirname, '../app/static');
const timelineSource = fs.readFileSync(path.join(staticPath, 'timeline.js'), 'utf8');
const densitySource = fs.readFileSync(path.join(staticPath, 'timeline-density.js'), 'utf8');
const appSource = fs.readFileSync(path.join(staticPath, 'app.js'), 'utf8');
const managedPage = timelineSource.includes('VideoRecBackPage.register');

class Element {
  constructor(dataset = {}) {
    this.dataset = dataset;
    this.attributes = new Map();
    this.listeners = new Map();
    this.selectors = new Map();
    this.children = [];
    this.hidden = false;
    this.clientHeight = 600;
    this.offsetHeight = 20;
    this.textWrites = 0;
    this.classUpdates = 0;
    this.style = { setProperty(name, value) { this[name] = value; } };
    const classes = new Set();
    this.classList = {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      contains: name => classes.has(name),
      toggle: (name, state = !classes.has(name)) => {
        this.classUpdates++;
        if (state) classes.add(name); else classes.delete(name);
        return state;
      },
    };
  }
  set textContent(value) { this.textWrites++; this.text = value; }
  get textContent() { return this.text || ''; }
  setAttribute(name, value) { this.attributes.set(name, value); }
  removeAttribute(name) { this.attributes.delete(name); }
  hasAttribute(name) { return this.attributes.has(name); }
  addEventListener(name, callback) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(callback);
  }
  emit(name, event = {}) { for (const callback of this.listeners.get(name) || []) callback(event); }
  querySelector(selector) { return this.selectors.get(selector) || null; }
  querySelectorAll(selector) { return this.selectors.get(selector) || []; }
  append(...children) { this.children.push(...children); }
  matches() { return false; }
  getBoundingClientRect() { return { top: 100, bottom: 700, left: 0, right: 320, width: 320, height: 600 }; }
}

function fixture(specifications = Array.from({ length: 12 }, () => ({}))) {
  const stats = { geometryReads: 0, cardScans: 0, paneScans: 0, initialized: new Map() };
  const document = new Element();
  const window = new Element();
  const libraryPane = new Element();
  libraryPane.scrollTop = 0;
  const timelineRoot = new Element({ batchUrl: '/timeline-batch', hasMore: '0' });
  timelineRoot.setAttribute('data-timeline-gallery', '');
  const timelineRail = new Element();
  const timelineStack = new Element();
  let stackWidth = 320;
  timelineStack.getBoundingClientRect = () => ({ top: 100, bottom: 700, left: 0, right: stackWidth, width: stackWidth, height: 600 });
  const timelineLoadSentinel = new Element();
  const previewSize = new Element();
  previewSize.value = '176';
  const position = new Element();
  const datePicker = new Element();
  const scrubber = new Element();
  scrubber.parentElement = new Element();
  const railHost = new Element();
  const marks = ['2026', '2025'].map(year => new Element({ targetAnchor: `#timeline-${year}-11` }));
  const cards = [];
  const ids = new Map();
  const initialized = id => stats.initialized.set(id, (stats.initialized.get(id) || 0) + 1);
  const appendCard = (spec = {}) => {
    const index = cards.length;
    const id = String(index + 1);
    const card = new Element({ galleryId: id, galleryDate: spec.date || '2026-11-30', galleryRatio: String(spec.ratio || 16 / 9), galleryMtime: String(100000 - index) });
    card.id = `timeline-video-${id}`;
    const link = new Element({ videoId: id, favoriteState: spec.favorite ? '1' : '0', favoriteRevision: '0' });
    link.parentElement = card;
    link.closest = selector => selector.includes('.timeline-video') ? card : null;
    const button = new Element({ favoriteState: link.dataset.favoriteState });
    const mark = new Element();
    card.selectors.set('.asset-card', link);
    card.selectors.set('.asset-card[data-video-id]', link);
    card.selectors.set('[data-gallery-year]', new Element());
    card.selectors.set('[data-gallery-favorite]', button);
    card.selectors.set('[data-favorite-mark]', mark);
    if (spec.image) card.selectors.set('.asset-thumb img.portrait-thumbnail', spec.image);
    card.link = link;
    card.button = button;
    card.mark = mark;
    // The narrow fixture has one landscape card per flex row. Browser geometry
    // is supplied independently of the script's row-search implementation.
    card.getBoundingClientRect = () => {
      stats.geometryReads++;
      const height = parseFloat(card.style.height) || 180;
      const top = 100 + index * 190 - libraryPane.scrollTop;
      return { top, bottom: top + height, left: 0, right: 320, width: 320, height };
    };
    link.getBoundingClientRect = () => card.getBoundingClientRect();
    cards.push(card);
    ids.set(card.id, card);
    return card;
  };
  specifications.forEach(appendCard);
  timelineStack.querySelectorAll = selector => {
    if (selector !== '.timeline-video') return [];
    stats.cardScans++;
    return cards;
  };
  timelineStack.contains = node => cards.some(card => node === card || node === card.link);
  libraryPane.querySelectorAll = selector => {
    if (selector !== '.asset-card[data-video-id]') return [];
    stats.paneScans++;
    return cards.map(card => card.link);
  };
  const dateData = new Element();
  dateData.textContent = JSON.stringify(['2026-11-30', '2025-11-30'].map(date => ({ date, count: cards.filter(card => card.dataset.galleryDate === date).length || 1, favorite_count: 0 })));
  timelineRoot.selectors.set('[data-gallery-date-index]', dateData);
  timelineRail.selectors.set('[data-gallery-scrubber]', scrubber);
  timelineRail.selectors.set('[data-gallery-scrub-date]', new Element());
  timelineRail.selectors.set('[data-gallery-current-tick]', new Element());
  timelineRail.selectors.set('[data-gallery-date-ticks]', new Element());
  timelineRail.selectors.set('[data-kind="year"]', marks);
  document.selectors.set('[data-gallery-position]', position);
  document.selectors.set('[data-gallery-feedback]', new Element());
  document.selectors.set('[data-gallery-date-picker]', datePicker);
  document.selectors.set('[data-timeline-rail-host]', railHost);
  document.selectors.set('[data-rail-toggle]', new Element());
  document.getElementById = id => ids.get(id) || null;
  document.createElement = () => new Element();
  document.activeElement = null;
  const frames = new Map();
  const timers = new Map();
  let nextId = 0;
  const requestAnimationFrame = callback => { frames.set(++nextId, callback); return nextId; };
  const cancelAnimationFrame = id => frames.delete(id);
  const setTimeout = callback => { timers.set(++nextId, callback); return nextId; };
  const clearTimeout = id => timers.delete(id);
  class Observer { observe() {} disconnect() {} }
  const library = {
    timelineRoot, timelineRail, timelineStack, timelineLoadSentinel, libraryPane, previewSize,
    currentPageKey: () => timelineRoot.dataset.currentPage || '',
    loadNextTimelineBatch: async () => false,
    registerRevealTargets() {},
    updateCardFavoriteDisplay(link, favorite) { link.dataset.favoriteState = favorite ? '1' : '0'; },
    syncInlineFavorite() {}, saveTimelinePosition() {}, restorePanePosition() {},
    isReloadNavigation: () => false, readTimelinePosition: () => null, restoredReturnState: null,
  };
  const dependencies = {
    on: (target, name, callback) => target.addEventListener(name, callback),
    context: { library }, signal: { aborted: false }, fetch: async () => { throw new Error('Unexpected network request'); },
    setTimeout, requestAnimationFrame, ResizeObserver: Observer, IntersectionObserver: Observer, MutationObserver: Observer,
  };
  window.innerWidth = 1280;
  window.VideoRecBackPage = { register: callback => callback(dependencies) };
  window.VideoRecBackActions = {
    reconcileFavorite(id, favorite, revision) { initialized(id); return { favorite, revision }; },
  };
  const context = vm.createContext({
    ...library, ...dependencies, window, document, Element,
    localStorage: { getItem: () => null, setItem() {} },
    location: { hash: '', origin: 'http://localhost' },
    history: { state: null, replaceState() {}, pushState() {} },
    getComputedStyle: () => ({ gap: '10px', paddingBottom: '0px', width: '36px' }),
    clearTimeout, cancelAnimationFrame, URL, AbortController,
    configureFavoriteButton(button, link) { initialized(link.dataset.videoId); button.dataset.videoId = link.dataset.videoId; },
    bindFavoriteControl(button) { button.addEventListener('click', () => {}); },
    setFavoriteButtonState(button, favorite) { button.dataset.favoriteState = favorite ? '1' : '0'; },
  });
  vm.runInContext(densitySource, context, { filename: 'timeline-density.js' });
  vm.runInContext(timelineSource, context, { filename: 'timeline.js' });
  const flushFrames = () => {
    for (let turn = 0; frames.size; turn++) {
      assert.ok(turn < 20, 'Layout must settle without an animation-frame loop');
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach(callback => callback());
    }
  };
  flushFrames();
  return { context, window, document, libraryPane, timelineRoot, timelineStack, position, datePicker, marks, cards, stats, appendCard, flushFrames,
    scrollTo(index, within = 0) {
      libraryPane.scrollTop = index * 190 + within;
      stats.geometryReads = 0;
      libraryPane.emit('scroll');
      flushFrames();
    },
    resize(width = stackWidth) { stackWidth = width; window.emit('resize'); flushFrames(); },
    capture() {
      if (!context.captureForTest) {
        // Run the production position-capture functions without initializing
        // unrelated application menus, navigation, media, or network handlers.
        const start = appSource.indexOf('const currentTimelineSection =');
        const end = appSource.indexOf('const restorePanePosition =', start);
        assert.ok(start >= 0 && end > start, 'Position-capture functions must be available');
        vm.runInContext(`${appSource.slice(start, end)}\nglobalThis.captureForTest = capturePanePosition;`, context, { filename: 'app-position-capture.js' });
      }
      return context.captureForTest();
    },
  };
}

test('large galleries locate the visible row and boundaries with bounded geometry reads', () => {
  const f = fixture(Array.from({ length: 8192 }, () => ({})));
  for (const index of [0, 4096, 8190, 8191]) {
    f.scrollTo(index);
    assert.equal(f.timelineRoot.dataset.currentPage, `timeline-video-${index + 1}`);
    assert.ok(f.stats.geometryReads <= 32, `Only a bounded number of rows should be measured, received ${f.stats.geometryReads}`);
  }
  f.scrollTo(4000, 172);
  assert.equal(f.timelineRoot.dataset.currentPage, 'timeline-video-4002', 'A row ending at the cutoff is no longer the visible anchor');
  f.scrollTo(8191, 300);
  assert.equal(f.timelineRoot.dataset.currentPage, 'timeline-video-8192', 'Overscroll keeps the final available anchor');
});

test('scrolling within one date updates the card anchor without rewriting the date or year markers', () => {
  const f = fixture();
  const writes = f.position.textWrites;
  const markerUpdates = f.marks.map(mark => mark.classUpdates);
  f.scrollTo(7);
  assert.equal(f.timelineRoot.dataset.currentPage, 'timeline-video-8');
  assert.equal(f.position.textContent, '2026-11-30');
  assert.equal(f.position.textWrites, writes);
  assert.deepEqual(f.marks.map(mark => mark.classUpdates), markerUpdates);
  assert.equal(f.datePicker.value, '2026-11-30');
});

test('resizing reflows cards without rescanning or reinitializing their favorite controls', () => {
  const f = fixture();
  const scans = f.stats.cardScans;
  const initializations = [...f.stats.initialized];
  f.resize(360);
  assert.ok(Math.abs(parseFloat(f.cards[0].style.width) - 359.98) < 0.001);
  f.resize(340);
  assert.ok(Math.abs(parseFloat(f.cards[0].style.width) - 339.98) < 0.001);
  assert.equal(f.stats.cardScans, scans);
  assert.deepEqual([...f.stats.initialized], initializations);
  assert.ok(initializations.every(([, count]) => count === 1));
});

test('appended batches initialize new cards once and expose their date and favorite state', () => {
  const f = fixture();
  const added = f.appendCard({ date: '2025-11-30', favorite: true });
  f.window.emit('videorecback:timeline-batch');
  f.flushFrames();
  f.window.emit('videorecback:timeline-batch');
  f.flushFrames();
  assert.equal(f.stats.initialized.get('13'), 1);
  assert.ok([...f.stats.initialized.values()].every(count => count === 1));
  if (managedPage) assert.equal(added.mark.hidden, false);
  else assert.equal(added.button.dataset.bound, '1');
  f.scrollTo(12);
  assert.equal(f.timelineRoot.dataset.currentPage, added.id);
  assert.equal(f.position.textContent, '2025-11-30');
  assert.equal(f.marks[1].attributes.get('aria-current'), 'date');
  assert.equal(f.marks[0].hasAttribute('aria-current'), false);
});

if (!managedPage) test('late-loading legacy portrait collages retain their actual cached image ratio', () => {
  const image = new Element();
  image.naturalWidth = 0;
  image.naturalHeight = 0;
  image.matches = selector => selector === 'img.portrait-thumbnail';
  const f = fixture([{ ratio: 9 / 16, image }]);
  const card = f.cards[0];
  const initialHeight = parseFloat(card.style.height);
  image.naturalWidth = 600;
  image.naturalHeight = 200;
  f.timelineStack.emit('load', { target: image });
  f.flushFrames();
  const renderedRatio = (parseFloat(card.style.width) + 0.02) / parseFloat(card.style.height);
  assert.ok(Math.abs(renderedRatio - 3) < 0.000001);
  assert.ok(parseFloat(card.style.height) < initialHeight);
});

test('saving a visible row reuses its anchor without scanning the entire library', () => {
  const f = fixture(Array.from({ length: 2000 }, () => ({})));
  f.scrollTo(1500, 45);
  const position = f.capture();
  assert.equal(position.videoId, '1501');
  assert.equal(position.sectionId, 'timeline-video-1501');
  assert.equal(position.videoOffset, -45);
  assert.equal(position.timelineDate, '2026-11-30');
  assert.equal(f.stats.paneScans, 0);
});

test('saving position falls back to a visible card when the tracked row is stale', () => {
  const f = fixture(Array.from({ length: 2000 }, () => ({})));
  f.scrollTo(1500, 30);
  f.timelineRoot.dataset.currentPage = 'timeline-video-1';
  const position = f.capture();
  assert.equal(position.videoId, '1501');
  assert.equal(position.videoOffset, -30);
  assert.equal(f.stats.paneScans, 1);
  assert.ok(f.stats.geometryReads < 48, 'Stale anchors should not measure every preceding card');
});
