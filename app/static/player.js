import { createPlayerAudio } from "./player-audio.js?v=1";

let hlsScript;
const loadHls = () => {
  if (window.Hls) return Promise.resolve(window.Hls);
  hlsScript ||= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = '/static/vendor/hls.min.js';
    script.onload = () => {
      script.remove();
      if (window.Hls) resolve(window.Hls);
      else reject(new Error('无法加载 HLS 播放组件。'));
    };
    script.onerror = () => {
      script.remove();
      reject(new Error('无法加载 HLS 播放组件。'));
    };
    document.head.append(script);
  }).catch(error => { hlsScript = null; throw error; });
  return hlsScript;
};

const video = document.getElementById("videoPlayer");
const audio = video ? createPlayerAudio(video) : null;
const shell = document.querySelector(".player-shell");
const stage = document.querySelector(".player-stage");
const loopToggle = document.querySelector('[data-loop-toggle]');
const loopPreferenceKey = 'videorecback-loop-playback';
const longPressMs = 450;
const heldPlaybackRate = 2.5;
const speedHolds = new Set();
const playerControlSelector = 'button, input, select, textarea, label, a, summary, details, [data-player-center-action]';
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const mobilePlayback = window.matchMedia?.('(pointer: coarse) and (max-width: 1000px)')?.matches;
let volumeControl = null;
let volumeValue = null;
let exposureControl = null;
let exposureValue = null;
let exposure = 1;
let mediaTimeOffset = 0;
let applyQualityAt = null;
let hlsPlayer = null;
let activeHlsSession = null;
let hlsHeartbeatTimer = null;
let hlsStopTimer = null;
let transcodeBlocked = false;
let activeTranscodeInfo = null;
let transcodeInfoPromise = null;
let playbackRequested = false;
let startupTimer = null;
let startupFrame = null;
let startupGeneration = 0;
let startupPending = false;
let requestCurrentPlayback = () => {};
let requestPanoramaRender = () => {};

const syncPlaybackRate = () => {
  video.playbackRate = speedHolds.size ? heldPlaybackRate : video.defaultPlaybackRate;
};

const syncLoopPlayback = () => {
  video.loop = Boolean(loopToggle?.checked) && (video.dataset.currentQuality || 'original') === 'original';
};

const clearPlaybackStartup = () => {
  startupGeneration += 1;
  startupPending = false;
  window.clearTimeout(startupTimer);
  startupTimer = null;
  if (startupFrame !== null) video?.cancelVideoFrameCallback?.(startupFrame);
  startupFrame = null;
};

const watchPlaybackStartup = () => {
  clearPlaybackStartup();
  if (!playbackRequested) return;
  const quality = video.dataset.currentQuality || 'original';
  startupPending = true;
  const generation = startupGeneration;
  // HDR encoding can spend up to 75 seconds preparing the first HLS segment.
  const timeoutMs = quality === 'original' && isTenBitVideo ? 15000 : 90000;
  const expired = () => {
    if (generation !== startupGeneration || !playbackRequested) return;
    if (document.hidden) {
      startupTimer = window.setTimeout(expired, timeoutMs);
      return;
    }
    clearPlaybackStartup();
    if (quality === 'original' && fallbackOriginalToTranscode(getLogicalCurrentTime(), true)) return;
    blockTranscode('播放启动超时，请点击播放重试或选择其他画质。');
  };
  startupTimer = window.setTimeout(expired, timeoutMs);
  if (video.requestVideoFrameCallback) {
    startupFrame = video.requestVideoFrameCallback(() => {
      if (generation !== startupGeneration) return;
      clearPlaybackStartup();
      markPlaybackResponsive();
    });
  }
};
const hdrNotice = document.querySelector('[data-hdr-playback-notice]');
const loadTranscodeInfo = () => {
  if (!transcodeInfoPromise) {
    transcodeInfoPromise = fetch(`${video.dataset.mediaBase}/playback-info`, { cache: 'no-store' })
      .then(async response => {
        const info = await response.json();
        if (!response.ok) throw new Error(info.detail || '无法读取视频色彩信息，请重试。');
        return info;
      }).catch(error => { transcodeInfoPromise = null; throw error; });
  }
  return transcodeInfoPromise;
};
const canDecodeHdrHls = () => {
  const mime = 'video/mp4; codecs="hvc1.2.4.L120.B0"';
  const nativeHls = video.canPlayType('application/vnd.apple.mpegurl');
  const mse = window.ManagedMediaSource || window.MediaSource;
  return Boolean(mse?.isTypeSupported(mime)) || Boolean(nativeHls && video.canPlayType(mime));
};
const canUseHdrMediaSource = () => {
  const mse = window.ManagedMediaSource || window.MediaSource;
  return mse?.isTypeSupported('video/mp4; codecs="hvc1.2.4.L120.B0"');
};
const blockTranscode = message => {
  transcodeBlocked = true;
  playbackRequested = false;
  clearPlaybackStartup();
  pendingSeekTime = getLogicalCurrentTime();
  clearSeekQueue();
  video.pause();
  stopHlsHeartbeat(true);
  hlsPlayer?.destroy();
  hlsPlayer = null;
  video.removeAttribute('src');
  video.load();
  showTranscodeOverlay(message);
  transcodeOverlay?.classList.add('is-error');
  syncPlayUi();
};
const qualityLabels = {
  original: "原画",
  ultra: "超清",
  low: "高清",
  high: "流畅",
};
const videoBitDepth = Number(shell?.dataset.videoBitDepth || 8);
const isTenBitVideo = Number.isFinite(videoBitDepth) && videoBitDepth >= 10;
let totalDuration = Number(shell?.dataset.duration || 0);
const randomFraction = Number(shell?.dataset.randomStart || NaN);
const randomPage = Number.isFinite(randomFraction) && randomFraction >= 0 && randomFraction <= 1;
let randomPositionPending = randomPage;
let randomAutoplay = randomPage;
const playableStart = (time, duration) => {
  if (!Number.isFinite(duration) || duration <= 0) return Math.max(0, time);
  // Don't start a new resource at EOF, even when the chosen time rounds up.
  return clamp(time, 0, duration - Math.min(0.25, duration / 10));
};
const initialPosition = (fallback, duration) => {
  if (!randomPositionPending || !Number.isFinite(duration) || duration <= 0) return fallback;
  randomPositionPending = false;
  return playableStart(randomFraction * duration, duration);
};
const transcodeOverlay = document.querySelector("[data-transcode-overlay]");
const seekControl = document.querySelector("[data-seek-control]");
const seekTrack = document.querySelector("[data-seek-track]");
const timeValue = document.querySelector("[data-time-value]");
const flatPlayButton = document.querySelector("[data-flat-play]");
const centerAction = document.querySelector("[data-player-center-action]");
const muteToggle = document.querySelector("[data-mute-toggle]");
const fullscreenToggle = document.querySelector("[data-fullscreen-toggle]");
const playerPoster = document.querySelector("[data-player-poster]");
const favoriteToggle = document.querySelector("[data-favorite-toggle]");
const favoriteLabel = document.querySelector("[data-favorite-label]");
const RETURNING_FROM_PLAYER_KEY = "videorecback-returning-from-player";
const playerFeedback = document.querySelector("[data-player-feedback]");
const edgeProgress = document.querySelector("[data-edge-progress]");
let feedbackTimer = null;
const showPlayerFeedback = (message, seek = false) => {
  if (!playerFeedback) return;
  window.clearTimeout(feedbackTimer);
  playerFeedback.textContent = message;
  playerFeedback.classList.toggle('is-seek-feedback', seek);
  playerFeedback.classList.add("is-visible");
  feedbackTimer = window.setTimeout(() => playerFeedback.classList.remove("is-visible"), 1200);
};

const fullscreenHistoryKey = 'videorecbackViewportFullscreen';
const fullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement;
const syncFullscreen = () => {
  const fullscreen = Boolean(fullscreenElement() || shell?.classList.contains('is-viewport-fullscreen'));
  const label = fullscreen ? '退出全屏' : '全屏';
  fullscreenToggle?.setAttribute('aria-label', label);
  fullscreenToggle?.setAttribute('title', label);
  fullscreenToggle?.setAttribute('aria-pressed', String(fullscreen));
};
const setViewportFullscreen = (enabled, parentAlreadyReset = false) => {
  if (!parentAlreadyReset && shell?.dataset.embed === '1' && window.parent !== window) {
    try {
      const expanded = window.parent.VideoRecBackPlayer?.setViewportFullscreen(window.frameElement, document, enabled, reason => {
        if (reason === 'user') { void toggleFullscreen(); return; }
        setViewportFullscreen(false, true);
        if (history.state?.[fullscreenHistoryKey]) {
          const state = { ...history.state };
          delete state[fullscreenHistoryKey];
          try { history.replaceState(state, ''); } catch {}
        }
      });
      if (enabled && !expanded) return false;
    } catch { if (enabled) return false; }
  }
  shell?.classList.toggle('is-viewport-fullscreen', enabled);
  document.body.classList.toggle('is-viewport-fullscreen', enabled);
  syncFullscreen();
  return true;
};
const toggleFullscreen = async () => {
  if (!shell) return;
  if (shell.classList.contains('is-viewport-fullscreen')) {
    setViewportFullscreen(false);
    if (history.state?.[fullscreenHistoryKey]) history.back();
    return;
  }
  const exit = document.exitFullscreen || document.webkitExitFullscreen;
  if (fullscreenElement() && exit) {
    try { await exit.call(document); } catch { showPlayerFeedback('暂时无法退出全屏'); }
    return;
  }
  const request = document.fullscreenEnabled && shell.requestFullscreen ||
    document.webkitFullscreenEnabled && shell.webkitRequestFullscreen;
  if (request) {
    try { await request.call(shell); return; } catch { /* Keep the player in view with its own controls. */ }
  }
  if (!setViewportFullscreen(true)) { showPlayerFeedback('暂时无法进入全屏'); return; }
  try { history.pushState({ ...history.state, [fullscreenHistoryKey]: true }, ''); } catch {}
};

let mediaLoaded = false;
// Preserve the destination while the old resource unloads and before metadata is available.
let pendingSeekTime = 0;
let seekingWithControl = false;
let fallbackOriginalToTranscode = () => false;
let queuedSeek = null;
let seekTimer;
let inFlightPosition = null;
const clearSeekQueue = () => {
  window.clearTimeout(seekTimer);
  seekTimer = undefined;
  queuedSeek = null;
  inFlightPosition = null;
};

const hlsControlUrl = (session, action) => {
  if (!session) return "";
  return `${session.base}/hls/${encodeURIComponent(session.quality)}/${session.startMs}/${action}`;
};

const sendHlsControl = (action, session = activeHlsSession) => {
  const url = hlsControlUrl(session, action);
  if (!url) return;
  if (navigator.sendBeacon && action === "stop") {
    navigator.sendBeacon(url, new Blob([], { type: "application/octet-stream" }));
    return;
  }
  fetch(url, { method: "POST", keepalive: true }).catch(() => {});
};

const clearScheduledHlsStop = () => {
  if (!hlsStopTimer) return;
  window.clearTimeout(hlsStopTimer);
  hlsStopTimer = null;
};

const stopHlsHeartbeat = (sendStop = true) => {
  clearScheduledHlsStop();
  if (hlsHeartbeatTimer) {
    window.clearInterval(hlsHeartbeatTimer);
    hlsHeartbeatTimer = null;
  }
  if (sendStop && activeHlsSession) sendHlsControl("stop");
  activeHlsSession = null;
};

const scheduleHlsStop = (delayMs = 60000) => {
  if (!activeHlsSession) return;
  clearScheduledHlsStop();
  hlsStopTimer = window.setTimeout(() => {
    stopHlsHeartbeat(true);
  }, delayMs);
};

const startHlsHeartbeat = (quality, startAt) => {
  clearScheduledHlsStop();
  const base = video?.dataset.mediaBase || video?.getAttribute("src") || "";
  const cleanBase = base.split("#")[0];
  activeHlsSession = {
    base: cleanBase,
    quality,
    startMs: Math.round(Math.max(0, startAt) * 1000),
  };
  // Fetching the playlist already starts or touches the job.
  if (!playbackRequested) scheduleHlsStop();
  if (hlsHeartbeatTimer) window.clearInterval(hlsHeartbeatTimer);
  hlsHeartbeatTimer = window.setInterval(() => {
    if (!video || video.ended || document.hidden) return;
    sendHlsControl("heartbeat");
  }, 15000);
};

const syncVolumeUi = () => {
  if (!video || !volumeControl) return;
  const level = audio.getVolume();
  const percent = String(Math.round((video.muted ? 0 : level) * 100));
  volumeControl.value = percent;
  if (volumeValue) volumeValue.textContent = `${percent}%`;
  volumeControl.setAttribute("aria-valuetext", `${percent}%${level > 1 && !video.muted ? "，音量增强" : ""}`);
  volumeControl.closest("[data-volume-ramp]")?.style.setProperty("--volume-fill", `${Number(percent) / 1.5}%`);
  video.dataset.appliedVolume = String(level);
};

const setVideoVolume = (nextVolume) => {
  if (!video) return;
  const applied = audio.setVolume(nextVolume);
  if (nextVolume > 1 && applied <= 1) showPlayerFeedback("当前浏览器不支持音量增强，最高为 100%");
  syncVolumeUi();
};

const toggleMute = () => {
  if (!video) return;
  if (!video.muted && video.volume > 0) {
    video.dataset.previousVolume = String(audio.getVolume());
    video.muted = true;
  } else {
    const previousVolume = Number(video.dataset.previousVolume || video.dataset.appliedVolume || 0.6);
    audio.setVolume(Number.isFinite(previousVolume) && previousVolume > 0 ? previousVolume : 0.6);
  }
  syncVolumeUi();
  syncMuteUi();
};

const togglePlayback = () => {
  if (!video) return;
  randomAutoplay = false;
  if (transcodeBlocked) {
    applyQualityAt?.(video.dataset.currentQuality || 'original', getLogicalCurrentTime(), true);
    return;
  }
  void audio.resume();
  if (!mediaLoaded) {
    const quality = video.dataset.currentQuality || "original";
    applyQualityAt?.(quality, getLogicalCurrentTime(), true);
    return;
  }
  if (video.paused && !playbackRequested) {
    playbackRequested = true;
    watchPlaybackStartup();
    requestCurrentPlayback();
  } else {
    playbackRequested = false;
    clearPlaybackStartup();
    hideTranscodeOverlay();
    video.pause();
    if (activeHlsSession) scheduleHlsStop();
  }
  syncPlayUi();
};

const startSpeedHold = source => {
  speedHolds.add(source);
  syncPlaybackRate();
  showPlayerFeedback(`${heldPlaybackRate}×`);
  if (video.paused && !playbackRequested) togglePlayback();
};

const stopSpeedHold = source => {
  if (speedHolds.delete(source)) syncPlaybackRate();
};

const seekButtons = [...document.querySelectorAll("[data-seek-step]")];
const backwardSeekSeconds = Math.abs(Number(seekButtons.find((button) => Number(button.dataset.seekStep) < 0)?.dataset.seekStep || 10));
const forwardSeekSeconds = Number(seekButtons.find((button) => Number(button.dataset.seekStep) > 0)?.dataset.seekStep || 10);

const seekBy = (seconds) => {
  if (!video) return;
  const target = clamp(getLogicalCurrentTime() + seconds, 0, getSeekLimit());
  const outsideStream = video.dataset.currentQuality !== 'original' && !canSeekHls(target - mediaTimeOffset);
  // Update the UI on each step. Limit decoder work during a held key without
  // starving playback. Only an out-of-window transcode waits for the final step.
  if (pendingSeekTime === null && (outsideStream || video.seeking || queuedSeek !== null)) {
    queuedSeek = target;
    if (outsideStream || seekTimer === undefined) {
      window.clearTimeout(seekTimer);
      seekTimer = window.setTimeout(() => setLogicalCurrentTime(queuedSeek), outsideStream ? 105 : 65);
    }
    syncProgressUi();
  } else {
    setLogicalCurrentTime(target);
  }
  const secondsLabel = Number(Math.abs(seconds).toFixed(2));
  showPlayerFeedback(`${seconds > 0 ? "前进" : "后退"} ${secondsLabel} 秒`, true);
};

const seekInDirection = (direction) => seekBy(direction < 0 ? -backwardSeekSeconds : forwardSeekSeconds);
const horizontalSwipe = (dx, dy) => Math.abs(dx) >= 44 && Math.abs(dx) > Math.abs(dy) * 1.35 ? Math.sign(dx) : 0;

const bindTouchPlayback = surface => {
  let press;
  const cancelHold = () => {
    window.clearTimeout(press?.timer);
    stopSpeedHold('touch');
  };
  const cancelTouch = () => {
    cancelHold();
    press = null;
  };
  surface.addEventListener('touchstart', event => {
    cancelTouch();
    if (event.touches.length !== 1 || event.target.closest(playerControlSelector)) return;
    const start = event.touches[0];
    press = { start, boosted: false, timer: window.setTimeout(() => {
      press.boosted = true;
      startSpeedHold('touch');
    }, longPressMs) };
  }, { passive: true });
  surface.addEventListener('touchmove', event => {
    if (!press) return;
    const { start } = press;
    const point = event.touches[0];
    if (event.touches.length !== 1 || point.identifier !== start.identifier ||
      Math.hypot(point.clientX - start.clientX, point.clientY - start.clientY) > 10) cancelHold();
  }, { passive: true });
  surface.addEventListener('touchcancel', cancelTouch, { passive: true });
  surface.addEventListener('contextmenu', event => { if (press) event.preventDefault(); });
  window.addEventListener('blur', cancelTouch);
  window.addEventListener('pagehide', cancelTouch);
  document.addEventListener('visibilitychange', () => { if (document.hidden) cancelTouch(); });
  surface.addEventListener('touchend', event => {
    if (!press) return;
    const { start, boosted } = press;
    const end = [...event.changedTouches].find(touch => touch.identifier === start.identifier);
    if (!end) return;
    cancelTouch();
    const direction = shell?.dataset.videoType !== 'panorama' && !boosted &&
      horizontalSwipe(end.clientX - start.clientX, end.clientY - start.clientY);
    if ((boosted || direction) && event.cancelable) event.preventDefault();
    if (direction) seekInDirection(direction);
  }, { passive: false });
};

const changeVolumeBy = (delta) => {
  if (!video) return;
  const baseVolume = audio.getVolume();
  video.muted = false;
  setVideoVolume(baseVolume + delta);
  syncMuteUi();
};

const isEditableKeyTarget = (target) => {
  return Boolean(target?.closest?.('input, select, textarea, button, summary, a, [contenteditable], [role=slider], [role=separator], [data-player-metadata]'));
};

const isSpaceKey = event => event.key === ' ' || event.key === 'Spacebar';
let spacePressTimer;
const cancelSpacePress = () => {
  window.clearTimeout(spacePressTimer);
  spacePressTimer = undefined;
  stopSpeedHold('space');
};
const playbackKeys = {
  down(event) {
    if (event.defaultPrevented || event.altKey || event.metaKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      // A focused seek range otherwise handles one native tick (1/10000 of a
      // video) and issues a separate network seek for every repeat.
      if (seekingWithControl || (event.target !== seekControl && event.target?.closest?.('input, select, textarea, [contenteditable], [role=slider], [role=separator], .quality-menu[open], [data-player-metadata]'))) return;
      const forward = event.key === 'ArrowRight';
      if (event.ctrlKey && event.shiftKey) return;
      event.preventDefault();
      const step = forward ? forwardSeekSeconds : -backwardSeekSeconds;
      seekBy(event.shiftKey ? step / 3 : step * (event.ctrlKey ? 2.5 : 1));
    } else if (isSpaceKey(event) && !event.ctrlKey && !event.shiftKey && !isEditableKeyTarget(event.target)) {
      event.preventDefault();
      if (event.repeat || spacePressTimer !== undefined || speedHolds.has('space')) return;
      spacePressTimer = window.setTimeout(() => {
        spacePressTimer = undefined;
        startSpeedHold('space');
      }, longPressMs);
    }
  },
  up(event) {
    if (!isSpaceKey(event) || (spacePressTimer === undefined && !speedHolds.has('space'))) return;
    event.preventDefault();
    const tapped = spacePressTimer !== undefined;
    cancelSpacePress();
    if (tapped) togglePlayback();
  },
  cancel: cancelSpacePress,
};

const getLogicalDuration = () => {
  if (Number.isFinite(totalDuration) && totalDuration > 0) return totalDuration;
  if (Number.isFinite(video?.duration)) return mediaTimeOffset + video.duration;
  return Number.POSITIVE_INFINITY;
};

// A growing HLS playlist only describes the encoded portion of an unknown-length file.
const getSeekLimit = () => video.dataset.currentQuality !== 'original' && !(totalDuration > 0)
  ? Number.POSITIVE_INFINITY : getLogicalDuration();

const getLogicalCurrentTime = () => {
  if (queuedSeek !== null) return queuedSeek;
  if (pendingSeekTime !== null) return pendingSeekTime;
  if (inFlightPosition !== null && video?.seeking) return inFlightPosition;
  if (!video || !Number.isFinite(video.currentTime)) return mediaTimeOffset;
  return mediaTimeOffset + video.currentTime;
};

const timeInRanges = (ranges, time) => {
  for (let i = 0; i < (ranges?.length || 0); i++) {
    if (ranges.start(i) <= time && time < ranges.end(i)) return true;
  }
  return false;
};

const canSeekHls = time => {
  if (time < 0 || !activeHlsSession) return false;
  if (timeInRanges(video.buffered, time)) return true;
  // A growing EVENT playlist may have infinite duration on native mobile HLS.
  // Its seekable window, not that duration, says which segments are available.
  const ranges = video.seekable;
  if (ranges?.length) return timeInRanges(ranges, time);
  return video.readyState > 0 && Number.isFinite(video.duration) && time < video.duration;
};

const setLogicalCurrentTime = (time) => {
  if (!video || !Number.isFinite(time)) return;
  clearSeekQueue();
  randomPositionPending = false;
  const nextTime = clamp(time, 0, getSeekLimit());
  const currentQuality = video.dataset.currentQuality || "original";
  if (pendingSeekTime !== null) {
    pendingSeekTime = nextTime;
    syncProgressUi();
    return;
  }
  const relativeTime = nextTime - mediaTimeOffset;
  if (currentQuality !== "original" && !canSeekHls(relativeTime)) {
    if (relativeTime === 0 && video.readyState === 0) return;
    applyQualityAt?.(currentQuality, nextTime, playbackRequested || !video.paused);
    return;
  }
  video.currentTime = relativeTime;
  if (video.seeking) inFlightPosition = nextTime;
  syncProgressUi();
};

let bufferingTimer;
const clearBufferingTimer = () => {
  window.clearTimeout(bufferingTimer);
  bufferingTimer = undefined;
};
const showTranscodeOverlay = (message = "正在切换转码中...") => {
  clearBufferingTimer();
  if (!transcodeOverlay) return;
  transcodeOverlay.classList.remove('is-error');
  transcodeOverlay.textContent = message;
  transcodeOverlay.hidden = false;
  shell?.classList.add("is-transcoding");
};

const hideTranscodeOverlay = () => {
  clearBufferingTimer();
  if (transcodeOverlay) transcodeOverlay.hidden = true;
  shell?.classList.remove("is-transcoding");
};

const waitingForData = () => !startupPending && !transcodeBlocked && mediaLoaded &&
  !video.paused && !video.ended && video.readyState < 3;
const schedulePlaybackRecovery = () => {
  if (bufferingTimer !== undefined || !waitingForData()) return;
  // A normal seek can fire waiting and playing a few frames apart.
  bufferingTimer = window.setTimeout(() => {
    bufferingTimer = undefined;
    if (!waitingForData()) return;
    showTranscodeOverlay(video.dataset.currentQuality !== "original" ? "正在等待转码缓冲..." : "正在缓冲...");
  }, 300);
};

const markPlaybackResponsive = () => {
  if (transcodeBlocked) return;
  if (!startupPending) hideTranscodeOverlay();
};

const formatClock = (seconds) => {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const total = Math.floor(seconds);
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
};

const seekScale = Number(seekControl?.max) || 1000;
let lastTimeLabel;
let lastProgress;
let lastBuffer;
const paintProgress = (progress, time, duration) => {
  if (lastProgress !== progress) {
    lastProgress = progress;
    seekTrack?.style.setProperty("--seek-progress", `${progress * 100}%`);
    if (edgeProgress) edgeProgress.style.transform = `scaleX(${progress})`;
  }
  const label = `${formatClock(time)} / ${formatClock(duration)}`;
  if (label !== lastTimeLabel) {
    lastTimeLabel = label;
    seekControl?.setAttribute("aria-valuetext", label);
    if (timeValue) timeValue.textContent = label;
  }
};

const syncProgressUi = () => {
  // Native time/progress events must never move the thumb or overwrite a drag preview.
  if (seekingWithControl) return;
  const duration = getLogicalDuration();
  const time = getLogicalCurrentTime();
  const progress = Number.isFinite(duration) && duration > 0 ? clamp(time / duration, 0, 1) : 0;
  if (seekControl) {
    const value = String(Math.round(progress * seekScale));
    if (seekControl.value !== value) seekControl.value = value;
  }
  paintProgress(progress, time, duration);
  let buffered = 0;
  const ranges = video?.buffered;
  for (let index = 0; duration > 0 && index < (ranges?.length || 0); index++) {
    if (ranges.start(index) <= video.currentTime && ranges.end(index) >= video.currentTime) {
      buffered = clamp((mediaTimeOffset + ranges.end(index)) / duration, 0, 1);
      break;
    }
  }
  if (lastBuffer !== buffered) {
    lastBuffer = buffered;
    seekTrack?.style.setProperty("--seek-buffer", `${buffered * 100}%`);
  }
};

const syncPlayUi = () => {
  const paused = transcodeBlocked || (video?.paused && !playbackRequested);
  const label = paused ? "播放" : "暂停";
  if (flatPlayButton) {
    flatPlayButton.classList.toggle("is-playing", !paused);
    flatPlayButton.setAttribute("aria-label", label);
    flatPlayButton.setAttribute("title", label);
  }
  if (centerAction) {
    centerAction.setAttribute("aria-label", label);
    centerAction.tabIndex = paused ? 0 : -1;
    centerAction.classList.toggle("is-hidden", !paused);
  }
  shell?.classList.toggle("is-playing", Boolean(video && !paused && !video.ended));
  shell?.classList.toggle("is-paused", Boolean(video && (paused || video.ended)));
};

const syncMuteUi = () => {
  if (!video || !muteToggle) return;
  const muted = video.muted || video.volume === 0;
  muteToggle.classList.toggle("is-muted", muted);
  muteToggle.setAttribute("aria-pressed", String(muted));
  muteToggle.setAttribute("aria-label", muted ? "取消静音" : "静音");
  muteToggle.setAttribute("title", muted ? "取消静音" : "静音");
};

const syncExposureUi = () => {
  const percent = String(Math.round(exposure * 100));
  if (exposureControl) exposureControl.value = percent;
  if (exposureValue) exposureValue.textContent = `${percent}%`;
  if (video && shell?.dataset.videoType !== "panorama") {
    video.style.filter = exposure === 1 ? 'none' : `brightness(${exposure})`;
  }
};

const setExposure = (nextExposure) => {
  exposure = clamp(nextExposure, 0.5, 1.5);
  syncExposureUi();
  requestPanoramaRender();
};

if (video) {
  if (loopToggle) {
    try { loopToggle.checked = localStorage.getItem(loopPreferenceKey) !== '0'; } catch {}
    syncLoopPlayback();
    loopToggle.addEventListener('change', () => {
      syncLoopPlayback();
      try { localStorage.setItem(loopPreferenceKey, loopToggle.checked ? '1' : '0'); } catch {}
    });
    window.addEventListener('storage', event => {
      if (event.storageArea !== localStorage || (event.key !== loopPreferenceKey && event.key !== null)) return;
      loopToggle.checked = event.newValue !== '0';
      syncLoopPlayback();
    });
  }
  const configuredVolume = Number(shell?.dataset.defaultVolume ?? 0.2);
  video.volume = clamp(Number.isFinite(configuredVolume) ? configuredVolume : 0.2, 0, 1);
  video.dataset.appliedVolume = String(video.volume);
  volumeControl = document.querySelector("[data-volume-control]");
  volumeValue = document.querySelector("[data-volume-value]");
  if (volumeControl) {
    syncVolumeUi();
    volumeControl.addEventListener("input", () => {
      const nextVolume = Number(volumeControl.value) / 100;
      setVideoVolume(nextVolume);
    });
  }
  exposureControl = document.querySelector("[data-exposure-control]");
  exposureValue = document.querySelector("[data-exposure-value]");
  if (exposureControl) {
    setExposure(Number(exposureControl.value) / 100);
    exposureControl.addEventListener("input", () => {
      setExposure(Number(exposureControl.value) / 100);
    });
  }
  if (favoriteToggle && shell?.dataset.videoId) {
    const syncFavoriteUi = (favorite) => {
      favoriteToggle.dataset.favoriteState = favorite ? "1" : "0";
      favoriteToggle.classList.toggle("active", favorite);
      favoriteToggle.setAttribute("aria-pressed", favorite ? "true" : "false");
      favoriteToggle.setAttribute("aria-label", favorite ? "取消收藏" : "收藏视频");
      if (favoriteLabel) favoriteLabel.textContent = favorite ? "已收藏" : "收藏";
    };
    favoriteToggle.addEventListener("click", async () => {
      const nextFavorite = favoriteToggle.dataset.favoriteState !== "1";
      favoriteToggle.disabled = true;
      try {
        const body = new URLSearchParams({ favorite: nextFavorite ? "1" : "0" });
        const response = await fetch(`/video/${encodeURIComponent(shell.dataset.videoId)}/favorite`, {
          method: "POST",
          body,
          keepalive: true,
        });
        if (!response.ok) throw new Error("Favorite request failed");
        const payload = await response.json();
        syncFavoriteUi(Boolean(payload.favorite));
      } catch {
        syncFavoriteUi(!nextFavorite);
      } finally {
        favoriteToggle.disabled = false;
      }
    });
  }

  const randomToggle = document.querySelector('[data-player-random]');
  if (randomToggle && shell && window.VideoRecBackActions) {
    randomToggle.hidden = false;
    randomToggle.addEventListener('click', async () => {
      randomToggle.disabled = true;
      const result = await window.VideoRecBackActions.setParticipation(shell, shell.dataset.excludeRandom !== '1');
      if (result) randomToggle.querySelector('span').textContent = result.exclude_random ? '恢复参与随机视频' : '从随机视频中排除';
      randomToggle.disabled = false;
    });
  }

  const speedSlider = document.querySelector("[data-speed-slider]");
  const speedValue = document.querySelector("[data-speed-value]");
  const qualityButtons = [...document.querySelectorAll("[data-quality-option]")];
  const qualityValue = document.querySelector("[data-quality-value]");
  if (qualityButtons.length) {
    const qualityValues = qualityButtons.map((button) => button.dataset.qualityOption).filter((item) => item in qualityLabels);
    const defaultQuality = shell?.dataset.defaultQuality || "original";
    video.dataset.currentQuality = qualityValues.includes(defaultQuality) ? defaultQuality : (qualityValues[0] || "original");
    let qualitySwitchId = 0;
    let originalFallbackUsed = false;
    const qualityUrl = (quality, startAt = 0) => {
      const base = video.dataset.mediaBase || video.getAttribute("src") || "";
      const cleanBase = base.split("#")[0];
      if (quality === "original") return cleanBase;
      return `${cleanBase}/hls/${encodeURIComponent(quality)}/${Math.round(Math.max(0, startAt) * 1000)}/index.m3u8`;
    };
    const destroyHls = () => {
      if (!hlsPlayer) return;
      hlsPlayer.destroy();
      hlsPlayer = null;
    };
    const prepareMediaSwitch = () => {
      transcodeBlocked = false;
      activeTranscodeInfo = null;
      clearPlaybackStartup();
      stopHlsHeartbeat(true);
      destroyHls();
      video.pause();
      if (video.currentSrc || video.src) {
        video.removeAttribute("src");
        video.load();
      }
      video.preload = "auto";
    };
    const canUseNativeHls = () => {
      return Boolean(
        video.canPlayType("application/vnd.apple.mpegurl") ||
        video.canPlayType("application/x-mpegURL")
      );
    };
    const syncQualityUi = (quality = video.dataset.currentQuality || "original") => {
      for (const button of qualityButtons) {
        button.classList.toggle("active", button.dataset.qualityOption === quality);
      }
      if (qualityValue) qualityValue.textContent = qualityLabels[quality] || quality;
      return quality;
    };
    const applyQuality = (quality) => {
      syncQualityUi(quality);
      if (!mediaLoaded) {
        video.dataset.currentQuality = quality;
        syncLoopPlayback();
        return;
      }
      if (video.dataset.currentQuality === quality && !transcodeBlocked && !video.error) return;
      applyQualityAt(quality, getLogicalCurrentTime(), playbackRequested || transcodeBlocked || Boolean(video.error));
    };
    const fallbackQuality = () => {
      if (qualityValues.includes("ultra")) return "ultra";
      return qualityValues.find((item) => item !== "original") || "original";
    };

    applyQualityAt = async (quality, resumeAt, forcePlay = false) => {
      clearSeekQueue();
      const wasPaused = video.paused;
      const switchId = ++qualitySwitchId;
      const shouldPlay = forcePlay || playbackRequested || !wasPaused;
      const isCurrent = () => switchId === qualitySwitchId;
      let sourceReady = false;
      requestCurrentPlayback = (mutedRetry = false) => {
        if (!sourceReady || !isCurrent() || transcodeBlocked || !playbackRequested) return;
        syncPlaybackRate();
        video.play().then(() => {
          if (!isCurrent() || !playbackRequested || transcodeBlocked) return;
          randomAutoplay = false;
          if (mutedRetry && video.muted) showPlayerFeedback('已静音播放，点按音量按钮开启声音');
        }).catch(error => {
          if (!isCurrent() || !playbackRequested || transcodeBlocked) return;
          if (error.name === 'AbortError') return;
          if (error.name === 'NotAllowedError') {
            if (randomAutoplay && !video.muted && !mutedRetry) {
              video.muted = true;
              syncVolumeUi();
              syncMuteUi();
              requestCurrentPlayback(true);
              return;
            }
            randomAutoplay = false;
            playbackRequested = false;
            clearPlaybackStartup();
            if (activeHlsSession) scheduleHlsStop();
            if (randomPage) {
              hideTranscodeOverlay();
              showPlayerFeedback('请点按播放按钮开始播放');
            } else {
              showTranscodeOverlay('浏览器暂未允许播放，请再次点击播放。');
              transcodeOverlay?.classList.add('is-error');
            }
            syncPlayUi();
            return;
          }
          if (fallbackOriginalToTranscode(getLogicalCurrentTime(), true)) return;
          blockTranscode('视频无法启动播放，请点击播放重试或选择其他画质。');
        });
      };
      const sourceAttached = () => {
        if (!isCurrent() || transcodeBlocked || sourceReady) return;
        sourceReady = true;
        requestCurrentPlayback();
      };
      resumeAt = initialPosition(resumeAt, totalDuration);
      video.dataset.currentQuality = quality;
      syncLoopPlayback();
      mediaLoaded = true;
      shell?.classList.add("has-media");
      if (playerPoster) playerPoster.hidden = true;
      prepareMediaSwitch();
      pendingSeekTime = quality === 'original' ? resumeAt : null;
      mediaTimeOffset = quality === 'original' ? 0 : playableStart(resumeAt, totalDuration);
      playbackRequested = shouldPlay;
      watchPlaybackStartup();
      syncQualityUi(quality);
      syncPlayUi();
      syncProgressUi();
      if (hdrNotice) hdrNotice.hidden = true;
      if (quality !== 'original') {
        if (!transcodeInfoPromise) showTranscodeOverlay('正在检查转码格式…');
        try {
          // Fetch the decoder alongside metadata on browsers without native HLS.
          if (!canUseNativeHls()) void loadHls().catch(() => {});
          const info = await loadTranscodeInfo();
          if (!isCurrent() || transcodeBlocked) return;
          activeTranscodeInfo = info;
          if (Number(info.duration_seconds) > 0) {
            totalDuration = Number(info.duration_seconds);
            mediaTimeOffset = playableStart(initialPosition(resumeAt, totalDuration), totalDuration);
            syncProgressUi();
          }
          if (info.hdr && !canDecodeHdrHls()) {
            blockTranscode('当前浏览器无法解码 HDR 转码（HEVC 10bit）。请使用支持的浏览器或播放/下载原画。');
            return;
          }
          if (info.hdr && hdrNotice) {
            hdrNotice.textContent = `${info.format} 转码 · ${info.note || '保留 HDR；实际显示取决于浏览器和屏幕。'}${document.getElementById('panoramaCanvas') ? ' 全景画布尚不能保证 HDR 显示。' : ''}`;
            hdrNotice.hidden = false;
          }
        } catch (error) {
          if (isCurrent()) blockTranscode(error.message || '转码格式检查失败，请重试。');
          return;
        }
      }
      if (quality === "original") {
        if (shouldPlay) showTranscodeOverlay('正在加载原画...');
        else hideTranscodeOverlay();
        video.src = qualityUrl('original');
        sourceAttached();
        return;
      }

      showTranscodeOverlay();
      const url = qualityUrl(quality, mediaTimeOffset);
      const native = canUseNativeHls();
      const preferNative = native && (!activeTranscodeInfo?.hdr || !canUseHdrMediaSource());
      let Hls;
      if (!preferNative) {
        try {
          Hls = window.Hls || await loadHls();
        } catch (error) {
          if (!native) {
            if (isCurrent()) blockTranscode(error.message);
            return;
          }
        }
        if (!isCurrent() || transcodeBlocked) return;
      }
      // The format check and the first segment each get their own bounded wait.
      watchPlaybackStartup();
      if (native && (preferNative || !Hls?.isSupported())) {
        startHlsHeartbeat(quality, mediaTimeOffset);
        // Native HLS may open a growing EVENT playlist near its live edge.
        // Its first segment already includes the requested offset.
        if (!randomPositionPending) video.addEventListener('loadedmetadata', () => {
          if (isCurrent() && !transcodeBlocked && video.currentTime > 0 && !video.seeking) video.currentTime = 0;
        }, { once: true });
        video.src = url;
        sourceAttached();
        return;
      }
      if (Hls?.isSupported()) {
        startHlsHeartbeat(quality, mediaTimeOffset);
        hlsPlayer = new Hls({
          backBufferLength: mobilePlayback ? 15 : 90,
          fragLoadingMaxRetry: 8,
          fragLoadingRetryDelay: 650,
          levelLoadingMaxRetry: 8,
          levelLoadingRetryDelay: 650,
          // EVENT playlists grow faster than playback. Always begin at the requested offset.
          startPosition: 0,
          lowLatencyMode: false,
          manifestLoadingTimeOut: 90000,
          fragLoadingTimeOut: 30000,
          manifestLoadingMaxRetry: 8,
          manifestLoadingRetryDelay: 650,
          maxBufferLength: mobilePlayback ? 24 : 60,
          maxMaxBufferLength: mobilePlayback ? 48 : 120,
          startFragPrefetch: true,
        });
        let recoveries = 0;
        let attached = false;
        let manifestReady = false;
        hlsPlayer.on(Hls.Events.MEDIA_ATTACHED, () => {
          attached = true;
          if (manifestReady) sourceAttached();
        });
        hlsPlayer.on(Hls.Events.MANIFEST_PARSED, () => {
          manifestReady = true;
          if (attached) sourceAttached();
        });
        hlsPlayer.on(Hls.Events.ERROR, (_event, data) => {
          if (!data?.fatal || !isCurrent() || transcodeBlocked) return;
          const status = data.response?.code || data.networkDetails?.status;
          const network = data.type === Hls.ErrorTypes.NETWORK_ERROR;
          const recoverable = network || (!activeTranscodeInfo?.hdr && data.type === Hls.ErrorTypes.MEDIA_ERROR);
          if ((status >= 400 && status !== 503) || !recoverable || recoveries >= 2) {
            blockTranscode(activeTranscodeInfo?.hdr ? 'HDR 转码播放失败，请检查 HEVC 10bit 支持及服务端编码器，或使用原画。' : '转码失败，请重试或使用原画。');
            return;
          }
          recoveries += 1;
          showTranscodeOverlay("播放缓冲中，正在重试...");
          if (network) hlsPlayer?.startLoad(video.currentTime);
          else {
            watchPlaybackStartup();
            sourceReady = false;
            attached = false;
            hlsPlayer?.recoverMediaError();
          }
        });
        // Begin server-side segment preparation while the media source opens.
        hlsPlayer.loadSource(url);
        hlsPlayer.attachMedia(video);
        return;
      }
      // A browser without either native or JavaScript HLS can still play the file directly.
      applyQualityAt('original', mediaTimeOffset, playbackRequested);
    };
    fallbackOriginalToTranscode = (resumeAt = 0, forcePlay = true) => {
      const quality = fallbackQuality();
      if (!isTenBitVideo || originalFallbackUsed || video.dataset.currentQuality !== "original" || quality === "original") {
        return false;
      }
      originalFallbackUsed = true;
      showPlayerFeedback("10bit 原画未能启动，正在尝试转码播放");
      syncQualityUi(quality);
      applyQualityAt(quality, resumeAt, forcePlay);
      return true;
    };
    syncQualityUi();
    for (const button of qualityButtons) {
      button.addEventListener("click", () => {
        applyQuality(button.dataset.qualityOption);
        button.closest("details")?.removeAttribute("open");
      });
    }
  }
  if (speedSlider) {
    const speedValues = (speedSlider.dataset.speedValues || "0.25,0.5,1,1.5,2,4")
      .split(",")
      .map((item) => Number(item))
      .filter((item) => Number.isFinite(item) && item > 0);
    const applySpeed = () => {
      const index = clamp(Math.round(Number(speedSlider.value)), 0, speedValues.length - 1);
      const nextRate = speedValues[index] || 1;
      speedSlider.value = String(index);
      speedSlider.style.setProperty("--speed-index", String(index));
      speedSlider.setAttribute("aria-valuetext", `${nextRate} 倍速`);
      if (speedValue) speedValue.textContent = `${nextRate}×`;
      video.defaultPlaybackRate = nextRate;
      syncPlaybackRate();
    };
    applySpeed();
    speedSlider.addEventListener("input", applySpeed);
    speedSlider.addEventListener("change", applySpeed);
  }
  video.addEventListener("timeupdate", syncProgressUi);
  video.addEventListener("progress", syncProgressUi);
  const positionLoadedMedia = () => {
    if (transcodeBlocked || video.readyState < 1 || !Number.isFinite(video.duration) || video.duration <= 0) return;
    if (video.dataset.currentQuality === 'original') {
      totalDuration = video.duration;
      if (pendingSeekTime !== null) {
        const destination = initialPosition(pendingSeekTime, totalDuration);
        pendingSeekTime = null;
        if (destination > 0) video.currentTime = playableStart(destination, totalDuration);
      }
    } else if (randomPositionPending) {
      // Some files have no container duration even after probing. Use the first
      // finite playback window only if the server could not supply a full duration.
      video.currentTime = initialPosition(0, video.duration);
    }
  };
  video.addEventListener("durationchange", () => {
    positionLoadedMedia();
    syncProgressUi();
  });
  video.addEventListener("loadedmetadata", () => {
    if (video.videoWidth && video.videoHeight) shell?.style.setProperty("--video-aspect-ratio", String(video.videoWidth / video.videoHeight));
    positionLoadedMedia();
    syncProgressUi();
  });
  video.addEventListener("seeked", () => {
    if (!video.seeking) inFlightPosition = null;
    if (video.paused || video.readyState >= 3) markPlaybackResponsive();
    syncProgressUi();
  });
  video.addEventListener("canplay", () => {
    if (!playbackRequested) markPlaybackResponsive();
  });
  video.addEventListener("playing", () => {
    if (!playbackRequested && video.paused) return;
    if (!video.requestVideoFrameCallback) clearPlaybackStartup();
    markPlaybackResponsive();
  });
  video.addEventListener("waiting", schedulePlaybackRecovery);
  video.addEventListener("stalled", schedulePlaybackRecovery);
  video.addEventListener("error", () => {
    if (transcodeBlocked || !video.error || (!playbackRequested && video.paused)) return;
    if (activeTranscodeInfo?.hdr && video.dataset.currentQuality !== 'original') {
      blockTranscode('HDR 转码播放失败，请使用支持 HEVC 10bit 的浏览器或原画。');
      return;
    }
    if (fallbackOriginalToTranscode(getLogicalCurrentTime(), playbackRequested || !video.paused)) return;
    blockTranscode('当前画质播放失败，请点击播放重试或手动切换画质。');
  });
  video.addEventListener("play", () => {
    if (video.paused) return;
    if (transcodeBlocked) { video.pause(); return; }
    void audio.resume();
    syncPlayUi();
    clearScheduledHlsStop();
    if (video.dataset.currentQuality !== "original" && !activeHlsSession) {
      applyQualityAt?.(video.dataset.currentQuality, getLogicalCurrentTime(), true);
      return;
    }
  });
  video.addEventListener("pause", () => {
    // load()/source replacement also queues pause; it must not cancel pending startup.
    if (!startupPending && !video.error && video.paused) playbackRequested = false;
    syncPlayUi();
    if (video.dataset.currentQuality !== "original" && !playbackRequested) scheduleHlsStop(60000);
  });
  video.addEventListener("ended", () => {
    if (!video.ended) return;
    if (loopToggle?.checked && !transcodeBlocked && applyQualityAt) {
      // A seek can make the HLS source start partway through the video.
      applyQualityAt(video.dataset.currentQuality || 'original', 0, true);
      return;
    }
    playbackRequested = false;
    clearPlaybackStartup();
    syncPlayUi();
    stopHlsHeartbeat(true);
  });
  video.addEventListener("volumechange", () => {
    syncVolumeUi();
    syncMuteUi();
  });
  if (seekControl) {
    let pointer = null;
    let changed = false;
    let previewScheduled = false;
    const beginDrag = () => {
      if (seekingWithControl) return;
      clearSeekQueue();
      seekingWithControl = true;
      shell?.classList.add('is-scrubbing');
    };
    const finishDrag = commit => {
      if (!seekingWithControl) return;
      const duration = getLogicalDuration();
      const shouldSeek = commit && changed && Number.isFinite(duration) && duration > 0;
      pointer = null;
      changed = false;
      seekingWithControl = false;
      shell?.classList.remove('is-scrubbing');
      if (shouldSeek) setLogicalCurrentTime(duration * Number(seekControl.value) / seekScale);
      else syncProgressUi();
    };
    seekControl.addEventListener('pointerdown', event => {
      if (event.isPrimary === false || event.button > 0) return;
      pointer = event.pointerId;
      beginDrag();
    });
    seekControl.addEventListener('input', () => {
      beginDrag();
      changed = true;
      if (previewScheduled) return;
      previewScheduled = true;
      window.requestAnimationFrame(() => {
        previewScheduled = false;
        if (!seekingWithControl) return;
        const duration = getLogicalDuration();
        const progress = Number(seekControl.value) / seekScale;
        paintProgress(progress, duration * progress, duration);
      });
    });
    // Native controls differ in whether change precedes or follows pointerup.
    // Commit once on release, and keep change for keyboard and assistive input.
    seekControl.addEventListener('change', () => { if (pointer == null) finishDrag(true); });
    window.addEventListener('pointerup', event => { if (event.pointerId === pointer) finishDrag(true); }, true);
    window.addEventListener('pointercancel', event => { if (event.pointerId === pointer) finishDrag(false); }, true);
    window.addEventListener('blur', () => finishDrag(false));
    document.addEventListener('visibilitychange', () => { if (document.hidden) finishDrag(false); });
  }
  flatPlayButton?.addEventListener("click", togglePlayback);
  centerAction?.addEventListener("click", togglePlayback);
  if (stage) bindTouchPlayback(stage);
  stage?.addEventListener("click", (event) => {
    if (event.defaultPrevented || event.target.closest(playerControlSelector)) return;
    if (shell?.dataset.videoType === "panorama" && event.target.closest("#panoramaCanvas")) return;
    togglePlayback();
  });
  muteToggle?.addEventListener("click", toggleMute);
  for (const button of document.querySelectorAll("[data-seek-step]")) {
    button.addEventListener("click", () => seekBy(Number(button.dataset.seekStep || 0)));
  }
  fullscreenToggle?.addEventListener("click", toggleFullscreen);
  document.addEventListener('fullscreenchange', syncFullscreen);
  document.addEventListener('webkitfullscreenchange', syncFullscreen);
  window.addEventListener('popstate', event => setViewportFullscreen(Boolean(event.state?.[fullscreenHistoryKey])));
  window.addEventListener('pageshow', () => setViewportFullscreen(Boolean(history.state?.[fullscreenHistoryKey])));
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && shell?.classList.contains('is-viewport-fullscreen')) {
      event.preventDefault();
      void toggleFullscreen();
    }
  });
  document.addEventListener('keydown', playbackKeys.down);
  document.addEventListener('keyup', playbackKeys.up);
  window.addEventListener('blur', playbackKeys.cancel);
  window.addEventListener('pagehide', playbackKeys.cancel);
  document.addEventListener('visibilitychange', () => { if (document.hidden) playbackKeys.cancel(); });
  document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (isEditableKeyTarget(event.target)) return;
    if (event.key === "ArrowUp") {
      event.preventDefault();
      changeVolumeBy(0.05);
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      changeVolumeBy(-0.05);
    }
  });
  syncProgressUi();
  syncPlayUi();
  syncMuteUi();
  if (randomPage) {
    window.VideoRecBackRandomPlayer = {
      position: () => {
        const duration = getLogicalDuration();
        return randomPositionPending || !Number.isFinite(duration) || duration <= 0
          ? randomFraction : clamp(getLogicalCurrentTime() / duration, 0, 1);
      },
      feedback: showPlayerFeedback,
    };
    applyQualityAt?.(video.dataset.currentQuality || 'original', 0, true);
  }
}

const playbackSettings = document.querySelector("[data-playback-settings]");
const playbackToggle = document.querySelector("[data-playback-toggle]");
playbackToggle?.addEventListener("click", () => { playbackSettings.open = !playbackSettings.open; });
playbackSettings?.addEventListener("toggle", () => {
  playbackToggle?.setAttribute("aria-expanded", String(playbackSettings.open));
});
window.addEventListener("pagehide", event => { if (event.persisted) void audio?.suspend(); else void audio?.close(); });
window.addEventListener("pageshow", event => { if (event.persisted) void audio?.resume(); });
document.addEventListener("pointerdown", () => { void audio?.resume(); }, { passive: true });
document.addEventListener("keydown", () => { void audio?.resume(); });

if (shell?.dataset.videoType === "panorama" && video) {
  queueMicrotask(() => {
    initPanorama().catch(() => {
      // The canvas covers the entire stage. Remove it before revealing the
      // flat fallback and retain the same transport, seek and volume controls.
      document.getElementById("panoramaCanvas")?.remove();
      shell.dataset.videoType = "flat";
      stage?.classList.remove("is-panorama", "has-panorama-controls");
      video.classList.remove("hidden-video");
      video.classList.add("player");
      document.querySelector("[data-panorama-hint]")?.remove();
      syncExposureUi();
      showPlayerFeedback("全景渲染不可用，已切换为普通播放");
    });
  });
}

const playerReturnTarget = () => {
  const target = shell?.dataset.returnUrl || '/library';
  try {
    const parsed = new URL(target, window.location.origin);
    return target.startsWith('/') && parsed.origin === window.location.origin ? target : '/library';
  } catch { return '/library'; }
};
const closePlayerPage = () => {
  shell?.classList.add("is-closing");
  const target = playerReturnTarget();

  if (shell?.dataset.returnUrl) {
    try { sessionStorage.setItem(RETURNING_FROM_PLAYER_KEY, "1"); } catch {}
  }
  window.VideoRecBackNavigate(target, { replace: true });
  window.setTimeout(() => {
    try {
      video?.pause();
    } catch {}
    stopHlsHeartbeat(true);
  }, 0);
};

const playerMenus = [...document.querySelectorAll('.player-toolbar-actions > details')];
const downloadStatus = document.querySelector('[data-download-status]');
document.querySelectorAll('[data-download-quality]').forEach(link => {
  link.addEventListener('click', () => {
    if (downloadStatus) {
      downloadStatus.hidden = false;
      downloadStatus.textContent = link.dataset.downloadQuality === 'original' ?
        '已请求原画下载，请查看浏览器下载列表。' :
        `正在准备${qualityLabels[link.dataset.downloadQuality]}完整视频，准备完成后浏览器将开始下载。`;
    }
    link.closest('details').open = false;
  });
});
document.querySelector('[data-download-frame]')?.addEventListener('load', event => {
  try {
    const body = event.target.contentDocument?.body?.textContent || '';
    if (body && JSON.parse(body).detail && downloadStatus) {
      downloadStatus.hidden = false;
      downloadStatus.textContent = '下载未能开始，请重试或选择其他画质。';
    }
  } catch {}
});
for (const menu of playerMenus) {
  menu.addEventListener('toggle', () => {
    if (menu.open) for (const other of playerMenus) if (other !== menu) other.open = false;
  });
}
document.addEventListener("click", (event) => {
  for (const menu of playerMenus) if (menu.open && !menu.contains(event.target)) menu.open = false;
});
document.addEventListener("keydown", (event) => {
  const menu = playerMenus.find(item => item.open);
  if (event.key === "Escape" && menu) {
    menu.open = false;
    menu.querySelector("summary")?.focus();
  }
});

document.querySelector("[data-player-close]")?.addEventListener("click", closePlayerPage);
// Reuse the live controls, including their bound quality/download handlers.
// Keep the original embedded toolbar as a fallback when no matching parent exists.
if (shell?.dataset.embed === '1' && window.parent !== window) {
  try {
    if (window.parent.VideoRecBackPlayer?.mountHeader(window.frameElement, document, playbackKeys)) {
      document.querySelector('.player-toolbar--embed').hidden = true;
      shell.classList.add('has-parent-toolbar');
    }
  } catch { /* A standalone or cross-origin embed keeps its own controls. */ }
}
window.addEventListener("pagehide", () => {
  setViewportFullscreen(false);
  clearPlaybackStartup();
  clearSeekQueue();
  clearBufferingTimer();
  stopHlsHeartbeat(true);
});
document.addEventListener("visibilitychange", () => {
  if (video?.dataset.currentQuality === "original") return;
  if (document.hidden) {
    scheduleHlsStop(30000);
  } else {
    clearScheduledHlsStop();
    if (activeHlsSession) sendHlsControl("heartbeat");
    else if (video && mediaLoaded && !video.paused && !video.ended && !transcodeBlocked)
      applyQualityAt?.(video.dataset.currentQuality, getLogicalCurrentTime(), true);
  }
});

// Presentation callbacks identify actual frames. Playback-quality counters can
// stay unchanged for many refreshes when the video feeds a canvas.
function bindPanoramaFrames(source, draw) {
  let refresh = null;
  let callback = null;
  let lastFrameAt = -Infinity;
  let callbacksTimely = false;
  let frameReady = false;
  let viewChanged = false;
  const callbackGraceMs = 75;
  const playing = () => !document.hidden && !source.paused && !source.ended && !source.seeking;
  const schedule = () => {
    if (refresh === null && !document.hidden) refresh = window.requestAnimationFrame(render);
  };
  const watchFrame = () => {
    if (callback !== null || !source.requestVideoFrameCallback || !playing()) return;
    callback = source.requestVideoFrameCallback(now => {
      callback = null;
      callbacksTimely = now - lastFrameAt < callbackGraceMs;
      lastFrameAt = now;
      frameReady = true;
      watchFrame();
      schedule();
    });
  };
  function render(now) {
    refresh = null;
    if (document.hidden) return;
    const running = playing();
    // Some browsers throttle or omit callbacks for occluded video. Keep a
    // display clock until callbacks are reliable, including at readyState 2.
    const fallback = running && (!callbacksTimely || now - lastFrameAt >= callbackGraceMs);
    const upload = (frameReady || fallback) && !source.seeking &&
      source.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
    if (upload || viewChanged) draw(upload);
    frameReady = false;
    viewChanged = false;
    if (running) schedule();
  }
  const stop = () => {
    if (callback !== null) source.cancelVideoFrameCallback?.(callback);
    if (refresh !== null) window.cancelAnimationFrame(refresh);
    callback = refresh = null;
    callbacksTimely = frameReady = false;
    lastFrameAt = -Infinity;
  };
  const sync = () => {
    if (!playing()) stop();
    if (document.hidden || source.seeking) return;
    frameReady = true;
    watchFrame();
    schedule();
  };
  for (const event of ['loadeddata', 'playing', 'canplay', 'seeked', 'pause', 'ended']) {
    source.addEventListener(event, sync);
  }
  source.addEventListener('seeking', stop);
  source.addEventListener('emptied', stop);
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('pagehide', stop);
  window.addEventListener('pageshow', sync);
  sync();
  return () => {
    viewChanged = true;
    schedule();
  };
}

async function initPanorama() {
  const canvas = document.getElementById("panoramaCanvas");
  if (!canvas) throw new Error("Missing panorama canvas");

  const gl = canvas.getContext("webgl", { antialias: false, alpha: false, depth: false });
  if (!gl) throw new Error("WebGL is not available");

  if (!canvas.hasAttribute("tabindex")) {
    canvas.tabIndex = 0;
  }

  const program = createProgram(gl, vertexShaderSource, fragmentShaderSource);
  const uniforms = {
    yaw: gl.getUniformLocation(program, "uYaw"),
    pitch: gl.getUniformLocation(program, "uPitch"),
    fov: gl.getUniformLocation(program, "uFov"),
    aspect: gl.getUniformLocation(program, "uAspect"),
    exposure: gl.getUniformLocation(program, "uExposure"),
    texture: gl.getUniformLocation(program, "uTexture"),
  };

  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
    gl.STATIC_DRAW
  );

  const position = gl.getAttribLocation(program, "aPosition");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

  const texture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, texture);
  // Invert the vertical sampling coordinate in the shader instead of flipping
  // every full-resolution source frame on upload.
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA,
    1,
    1,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    new Uint8Array([0, 0, 0, 255])
  );

  let yaw = 0;
  let pitch = 0;
  let moved = false;
  let suppressClickUntil = 0;
  let fov = 75;
  let aspect = 16 / 9;
  const pointers = new Map();
  let lastPinchDistance = 0;
  let twoFingerGesture;
  let gestureFrame = 0;
  let primaryPointerStart = null;

  const setFov = (next) => {
    fov = clamp(next, 35, 105);
    requestPanoramaRender();
  };
  const applyViewDelta = (dx, dy, factor = 0.004) => {
    yaw += dx * factor;
    pitch = clamp(pitch - dy * factor, -1.35, 1.35);
    requestPanoramaRender();
  };
  const distanceBetweenPointers = () => {
    const points = [...pointers.values()];
    if (points.length < 2) return 0;
    return Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
  };
  const updateTwoFingerGesture = () => {
    if (!twoFingerGesture || pointers.size !== 2) return;
    const [left, right] = pointers.values();
    const distance = distanceBetweenPointers();
    const distanceDelta = distance - twoFingerGesture.distance;
    if (twoFingerGesture.pinching) {
      setFov(fov - (distance - lastPinchDistance) * 0.08);
    } else if (!twoFingerGesture.direction && Math.abs(distanceDelta) >= 18) {
      twoFingerGesture.pinching = true;
      setFov(fov - distanceDelta * 0.08);
    } else {
      const dx = (left.x + right.x) / 2 - twoFingerGesture.x;
      const dy = (left.y + right.y) / 2 - twoFingerGesture.y;
      twoFingerGesture.direction = horizontalSwipe(dx, dy);
    }
    lastPinchDistance = distance;
  };
  const resize = () => {
    const rect = canvas.parentElement.getBoundingClientRect();
    const scale = Math.min(window.devicePixelRatio || 1, mobilePlayback ? 1.5 : 2);
    const width = Math.max(1, Math.floor(rect.width * scale));
    const height = Math.max(1, Math.floor(rect.height * scale));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    aspect = rect.width / Math.max(1, rect.height);
    gl.viewport(0, 0, width, height);
    requestPanoramaRender();
  };

  const pointerDown = (event) => {
    moved = false;
    primaryPointerStart = { x: event.clientX, y: event.clientY, time: Date.now() };
    canvas.focus({ preventScroll: true });
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, type: event.pointerType });
    if (pointers.size === 2) {
      moved = true;
      lastPinchDistance = distanceBetweenPointers();
      const [left, right] = pointers.values();
      if (left.type === 'touch' && right.type === 'touch') {
        twoFingerGesture = {
          x: (left.x + right.x) / 2, y: (left.y + right.y) / 2,
          distance: lastPinchDistance, direction: 0, pinching: false,
        };
      }
    } else if (pointers.size > 2) {
      twoFingerGesture = null;
    }
    canvas.setPointerCapture(event.pointerId);
  };
  const pointerMove = (event) => {
    const previous = pointers.get(event.pointerId);
    if (!previous) return;
    event.preventDefault();
    const dx = event.clientX - previous.x;
    const dy = event.clientY - previous.y;
    const totalDx = primaryPointerStart ? event.clientX - primaryPointerStart.x : dx;
    const totalDy = primaryPointerStart ? event.clientY - primaryPointerStart.y : dy;
    if (Math.abs(dx) + Math.abs(dy) > 3 || Math.hypot(totalDx, totalDy) > 6) moved = true;
    pointers.set(event.pointerId, { ...previous, x: event.clientX, y: event.clientY });

    if (pointers.size >= 2) {
      moved = true;
      if (twoFingerGesture) {
        if (!gestureFrame) gestureFrame = window.requestAnimationFrame(() => { gestureFrame = 0; updateTwoFingerGesture(); });
        return;
      }
      const nextDistance = distanceBetweenPointers();
      if (lastPinchDistance) setFov(fov - (nextDistance - lastPinchDistance) * 0.08);
      lastPinchDistance = nextDistance;
      return;
    }

    applyViewDelta(dx, dy);
  };
  const pointerUp = (event) => {
    if (gestureFrame) {
      cancelAnimationFrame(gestureFrame);
      gestureFrame = 0;
      if (event.type === 'pointerup') updateTwoFingerGesture();
    }
    if (pointers.has(event.pointerId) && twoFingerGesture?.direction && event.type === 'pointerup') {
      seekInDirection(twoFingerGesture.direction);
    }
    twoFingerGesture = null;
    pointers.delete(event.pointerId);
    if (moved) suppressClickUntil = Date.now() + 420;
    if (!pointers.size) primaryPointerStart = null;
    lastPinchDistance = pointers.size >= 2 ? distanceBetweenPointers() : 0;
  };
  const normalizeWheel = (event) => {
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE
      ? 16
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE
        ? window.innerHeight
        : 1;
    return { dx: event.deltaX * unit, dy: event.deltaY * unit };
  };
  const isMouseWheelZoom = (event, dx, dy) => {
    if (event.ctrlKey || event.metaKey) return true;
    return Math.abs(dx) < 4 && (event.deltaMode !== WheelEvent.DOM_DELTA_PIXEL || Math.abs(dy) >= 40);
  };
  if (window.ResizeObserver) new window.ResizeObserver(resize).observe(canvas.parentElement);
  else window.addEventListener("resize", resize);
  canvas.addEventListener("pointerdown", pointerDown);
  canvas.addEventListener("pointermove", pointerMove);
  canvas.addEventListener("pointerup", pointerUp);
  canvas.addEventListener("pointercancel", pointerUp);
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    canvas.focus({ preventScroll: true });
    const { dx, dy } = normalizeWheel(event);
    if (isMouseWheelZoom(event, dx, dy)) {
      setFov(fov + dy * 0.045);
      return;
    }
    applyViewDelta(-dx, -dy, 0.003);
  }, { passive: false });
  canvas.addEventListener("dblclick", (event) => {
    event.preventDefault();
    toggleFullscreen();
  });
  canvas.addEventListener("click", (event) => {
    event.stopPropagation();
    if (event.defaultPrevented) return;
    if (moved || Date.now() < suppressClickUntil) {
      event.preventDefault();
      return;
    }
    togglePlayback();
  });
  stage?.classList.add('has-panorama-controls');

  gl.useProgram(program);
  gl.uniform1i(uniforms.texture, 0);
  requestPanoramaRender = bindPanoramaFrames(video, upload => {
    if (upload) {
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
        // The offscreen source video may not receive compositor frame callbacks.
        if (startupPending) {
          clearPlaybackStartup();
          markPlaybackResponsive();
        }
      } catch {
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          1,
          1,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          new Uint8Array([0, 0, 0, 255])
        );
      }
    }
    gl.uniform1f(uniforms.yaw, yaw);
    gl.uniform1f(uniforms.pitch, pitch);
    gl.uniform1f(uniforms.fov, fov * Math.PI / 180);
    gl.uniform1f(uniforms.aspect, aspect);
    gl.uniform1f(uniforms.exposure, exposure);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  });
  resize();
}

function createProgram(gl, vertexSource, fragmentSource) {
  const vertexShader = compileShader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragmentShader = compileShader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  const program = gl.createProgram();
  gl.attachShader(program, vertexShader);
  gl.attachShader(program, fragmentShader);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(program) || "Unable to link WebGL program");
  }
  return program;
}

function compileShader(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(shader) || "Unable to compile WebGL shader");
  }
  return shader;
}

const vertexShaderSource = `
attribute vec2 aPosition;
uniform float uYaw;
uniform float uPitch;
uniform float uFov;
uniform float uAspect;
varying vec3 vRay;

vec3 rotatePitch(vec3 direction, float angle) {
  float c = cos(angle);
  float s = sin(angle);
  return vec3(direction.x, direction.y * c - direction.z * s, direction.y * s + direction.z * c);
}

vec3 rotateYaw(vec3 direction, float angle) {
  float c = cos(angle);
  float s = sin(angle);
  return vec3(direction.x * c + direction.z * s, direction.y, -direction.x * s + direction.z * c);
}

void main() {
  // The unnormalized camera ray is linear across the screen. Rotate just
  // the four corners, then normalize the interpolated ray per pixel.
  float scale = tan(uFov * 0.5);
  vec3 ray = vec3(aPosition.x * scale * uAspect, -aPosition.y * scale, -1.0);
  vRay = rotateYaw(rotatePitch(ray, uPitch), uYaw);
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`;

const fragmentShaderSource = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform sampler2D uTexture;
uniform float uExposure;
varying vec3 vRay;
const float PI = 3.141592653589793;

void main() {
  vec3 direction = normalize(vRay);
  float lon = atan(direction.x, -direction.z);
  float lat = asin(clamp(direction.y, -1.0, 1.0));
  vec2 uv = vec2(fract(0.5 + lon / (2.0 * PI)), clamp(0.5 + lat / PI, 0.0, 1.0));
  vec4 color = texture2D(uTexture, uv);
  gl_FragColor = vec4(color.rgb * uExposure, color.a);
}
`;
