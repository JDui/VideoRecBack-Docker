const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const player = fs.readFileSync(path.join(__dirname, '../app/static/player.js'), 'utf8');
const scheduler = player.match(/^function bindPanoramaFrames\(source, draw\) \{[\s\S]+?^\}/m);
assert.ok(scheduler, 'panorama frame scheduler is present');
const script = new vm.Script(`${scheduler[0]}\nbindPanoramaFrames(source, draw)`, {
  filename: 'panorama-frame-scheduler.js',
});

function frameQueue() {
  let nextId = 0;
  const pending = new Map();
  return {
    request(callback) {
      pending.set(++nextId, callback);
      return nextId;
    },
    cancel(id) { pending.delete(id); },
    fire(now, metadata) {
      const callbacks = [...pending.values()];
      pending.clear();
      for (const callback of callbacks) callback(now, metadata);
    },
    get count() { return pending.size; },
  };
}

function setup({ videoCallbacks = true } = {}) {
  const animationFrames = frameQueue();
  const videoFrames = frameQueue();
  const document = Object.assign(new EventTarget(), { hidden: false });
  const window = Object.assign(new EventTarget(), {
    requestAnimationFrame: animationFrames.request,
    cancelAnimationFrame: animationFrames.cancel,
  });
  const source = Object.assign(new EventTarget(), {
    paused: false,
    seeking: false,
    ended: false,
    readyState: 2,
    getVideoPlaybackQuality: () => ({ totalVideoFrames: 12 }),
  });
  if (videoCallbacks) {
    source.requestVideoFrameCallback = videoFrames.request;
    source.cancelVideoFrameCallback = videoFrames.cancel;
  }
  const draws = [];
  const redraw = script.runInNewContext({
    source, window, document,
    HTMLMediaElement: { HAVE_CURRENT_DATA: 2 },
    draw: upload => draws.push(upload),
  });
  return { source, document, draws, redraw, animationFrames, videoFrames };
}

function deliverVideoFrames({ animationFrames, videoFrames }) {
  videoFrames.fire(16, { presentedFrames: 1 });
  animationFrames.fire(16);
  videoFrames.fire(32, { presentedFrames: 2 });
  animationFrames.fire(32);
}

test('presented video frames upload even when the playback-quality counter stays fixed', () => {
  const fixture = setup();
  deliverVideoFrames(fixture);
  fixture.animationFrames.fire(40);
  fixture.videoFrames.fire(48, { presentedFrames: 3 });
  fixture.animationFrames.fire(48);
  assert.deepEqual(fixture.draws, [true, true, true]);
});

test('animation frames upload at readyState 2 when video callbacks are unavailable', () => {
  const { animationFrames, draws } = setup({ videoCallbacks: false });
  animationFrames.fire(16);
  animationFrames.fire(32);
  assert.deepEqual(draws, [true, true]);
});

test('animation frames resume uploads when video callbacks stall', () => {
  const fixture = setup();
  deliverVideoFrames(fixture);
  fixture.animationFrames.fire(48);
  assert.deepEqual(fixture.draws, [true, true]);
  fixture.animationFrames.fire(232);
  fixture.animationFrames.fire(248);
  assert.deepEqual(fixture.draws, [true, true, true, true]);
});

test('paused view changes redraw the existing frame and seeked uploads the new one', () => {
  const { source, redraw, animationFrames, videoFrames, draws } = setup();
  animationFrames.fire(16);
  source.paused = true;
  source.dispatchEvent(new Event('pause'));
  animationFrames.fire(32);
  assert.equal(videoFrames.count, 0);
  assert.equal(animationFrames.count, 0);
  draws.length = 0;

  redraw();
  redraw();
  animationFrames.fire(48);
  assert.deepEqual(draws, [false]);
  assert.equal(animationFrames.count, 0);

  source.seeking = true;
  source.dispatchEvent(new Event('seeking'));
  animationFrames.fire(64);
  assert.deepEqual(draws, [false]);
  source.seeking = false;
  source.dispatchEvent(new Event('seeked'));
  animationFrames.fire(80);
  assert.deepEqual(draws, [false, true]);
  assert.equal(animationFrames.count, 0);
});

test('hiding the document stops work and returning restarts uploads', () => {
  const { document, redraw, animationFrames, videoFrames, draws } = setup();
  animationFrames.fire(16);
  document.hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  redraw();
  assert.equal(animationFrames.count, 0);
  assert.equal(videoFrames.count, 0);
  assert.deepEqual(draws, [true]);

  document.hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(videoFrames.count, 1);
  animationFrames.fire(300);
  assert.deepEqual(draws, [true, true]);
  assert.equal(animationFrames.count, 1);
});
