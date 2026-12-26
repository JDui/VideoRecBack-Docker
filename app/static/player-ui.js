(() => {
  const on = (target, type, listener, options) => target.addEventListener(type, listener, options);
  const shell = document.querySelector('.player-shell');
  const video = shell?.querySelector('video');
  if (!video) return;
  const stage = shell.querySelector('.player-stage');
  const playback = shell.querySelector('[data-playback-settings]');
  const trigger = shell.querySelector('[data-playback-toggle]');
  const menus = [...shell.querySelectorAll('.player-toolbar-actions > details')];
  const next = shell.querySelector('[data-random-next]');
  const more = shell.querySelector('[data-player-settings-menu]');
  const activePointers = new Set();
  let hideTimer;
  const canHide = () => !video.paused && !video.ended && !document.hidden &&
    !activePointers.size && !shell.matches('.is-scrubbing, .is-transcoding') &&
    !shell.querySelector('details[open]:not(.file-download), :focus-visible:not(input[type="range"])');

  // Only the two overlays fade. The video and panorama keep the same dimensions.
  const reveal = () => {
    window.clearTimeout(hideTimer);
    shell.classList.remove('controls-hidden');
    if (!video.paused) hideTimer = window.setTimeout(() => {
      if (canHide()) shell.classList.add('controls-hidden');
    }, 2600);
  };
  // Seeks also dispatch playing/seeked, and switching streams may queue a pause.
  // Only a real pause, an error or explicit interaction should wake the controls.
  for (const type of ['playing', 'seeked']) on(video, type, () => {
    if (!shell.classList.contains('controls-hidden')) reveal();
  });
  on(video, 'pause', () => { if (!shell.classList.contains('is-playing')) reveal(); });
  for (const type of ['ended', 'error']) on(video, type, reveal);
  on(document, 'visibilitychange', reveal);
  on(shell, 'focusin', reveal);
  on(shell, 'focusout', reveal);
  on(shell, 'pointermove', event => {
    if (event.pointerType === 'mouse' && !activePointers.size) reveal();
  }, { passive: true });
  let touchStart, lastTap;
  on(shell, 'pointerdown', event => {
    touchStart = event.pointerType === 'touch' && event.isPrimary && stage.contains(event.target)
      ? { x: event.clientX, y: event.clientY, time: Date.now(), hidden: shell.classList.contains('controls-hidden') } : null;
    if (!touchStart || event.target.closest('button')) lastTap = null;
    activePointers.add(event.pointerId);
    window.clearTimeout(hideTimer);
  }, { passive: true });
  const release = event => {
    if (!activePointers.delete(event.pointerId)) return;
    // A tap on hidden controls is handled by the click below, before playback toggles.
    if (!shell.classList.contains('controls-hidden')) reveal();
  };
  on(window, 'pointerup', release, true);
  on(window, 'pointercancel', release, true);
  on(window, 'blur', () => { activePointers.clear(); reveal(); });
  on(document, 'keydown', event => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') return;
    if (event.key === 'Escape' && playback.open) {
      event.preventDefault();
      event.stopPropagation();
      playback.open = false;
      trigger.focus({ preventScroll: true });
    }
    reveal();
  }, true);
  on(shell, 'click', event => {
    const onPicture = stage.contains(event.target) && !event.target.closest('button');
    const tap = touchStart;
    touchStart = null;
    if (onPicture && (tap || event.pointerType === 'touch' || event.sourceCapabilities?.firesTouchEvents)) {
      event.preventDefault();
      const now = Date.now();
      const x = event.clientX, y = event.clientY;
      if (!tap || now - tap.time >= 450 || Math.hypot(x - tap.x, y - tap.y) > 10) {
        lastTap = null;
        return;
      }
      const doubleTap = lastTap && now - lastTap.time <= 340 && Math.hypot(x - lastTap.x, y - lastTap.y) < 44;
      const closing = playback.open || menus.some(menu => menu.open);
      lastTap = doubleTap || closing ? null : { x, y, time: now };
      if (doubleTap) {
        shell.querySelector('[data-flat-play]').click();
        return;
      }
      if (!closing && !tap.hidden && canHide()) {
        shell.classList.add('controls-hidden');
        return;
      }
    }
    if (onPicture && (shell.classList.contains('controls-hidden') || playback.open || menus.some(menu => menu.open))) {
      event.preventDefault();
    }
    if (!playback.contains(event.target) && !trigger.contains(event.target)) playback.open = false;
    if (event.target.closest('[data-download-quality]') && more) more.open = false;
    reveal();
  }, true);
  on(stage, 'dblclick', event => {
    if (event.sourceCapabilities?.firesTouchEvents || event.pointerType === 'touch' || window.matchMedia('(pointer: coarse)').matches) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
  for (const panel of [...menus, playback]) {
    on(panel, 'toggle', () => {
      if (panel.open) {
        if (panel === playback) menus.forEach(menu => { menu.open = false; });
        else playback.open = false;
      } else if (panel === more) {
        const download = more.querySelector('.file-download');
        if (download) download.open = false;
      }
      reveal();
    });
  }
  if (next) {
    // VRB navigates between full documents. Consume the handoff once, only
    // for this exact destination, so a fresh /random visit starts a new run.
    const key = 'videorecback-random-switch';
    let history = [];
    try {
      const pending = JSON.parse(sessionStorage.getItem(key));
      sessionStorage.removeItem(key);
      if (pending?.url === location.href && Array.isArray(pending.items)) history = pending.items;
    } catch {}
    const changeVideo = (url, items) => {
      next.setAttribute('aria-busy', 'true');
      try { sessionStorage.setItem(key, JSON.stringify({ url, items })); } catch {}
      window.VideoRecBackNavigate(url, { replace: true });
    };
    const advance = () => changeVideo(next.href, [
      ...history.slice(-99), { id: shell.dataset.videoId, at: window.VideoRecBackRandomPlayer.position() },
    ]);
    const previous = () => {
      const item = history.at(-1);
      if (!item) { window.VideoRecBackRandomPlayer.feedback('已经是本轮第一个视频'); return; }
      const url = new URL(next.href);
      url.searchParams.set('previous', item.id);
      url.searchParams.set('at', item.at);
      changeVideo(url.href, history.slice(0, -1));
    };
    on(document, 'keydown', event => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      const back = event.code === 'Backquote' || event.key === '`' || event.key === '~';
      if (!back && (event.key !== 'Tab' || event.shiftKey)) return;
      if (shell.querySelector('details[open]') ||
          event.target.closest?.('textarea, select, [contenteditable], input:not([type=range])')) return;
      event.preventDefault();
      if (event.repeat || next.hasAttribute('aria-busy')) return;
      if (back) previous();
      else advance();
    });
    on(next, 'click', event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      if (!next.hasAttribute('aria-busy')) advance();
    });
  }
  on(window, 'pagehide', () => window.clearTimeout(hideTimer));
  on(window, 'pageshow', reveal);
  reveal();
})();
