(() => {
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const active = new WeakMap();
  const overlayBackgrounds = new WeakMap();
  const playbackKeyHandlers = new WeakMap();
  let viewportFullscreen = null;
  const isWide = () => innerWidth >= 1000 && innerHeight >= 600 && innerWidth / Math.max(innerHeight, 1) > 4 / 3;
  const syncLayout = shell => {
    const overlay = shell.classList.contains('player-open') && !isWide();
    if (overlay === shell.classList.contains('player-overlay')) return;
    const pane = shell.querySelector('[data-inline-player]');
    shell.classList.toggle('player-overlay', overlay);
    document.body.classList.toggle('inline-player-overlay-open', overlay);
    document.documentElement.classList.toggle('inline-player-overlay-open', overlay);
    if (overlay) {
      const background = [];
      for (let branch = pane; branch !== document.body; branch = branch.parentElement) {
        for (const sibling of branch.parentElement.children) {
          if (sibling === branch || sibling.inert) continue;
          sibling.inert = true;
          background.push(sibling);
        }
      }
      overlayBackgrounds.set(shell, background);
      pane.setAttribute('role', 'dialog');
      pane.setAttribute('aria-modal', 'true');
      if (!pane.contains(document.activeElement)) pane.querySelector('[data-close-player]').focus({ preventScroll: true });
    } else {
      overlayBackgrounds.get(shell)?.forEach(element => { element.inert = false; });
      overlayBackgrounds.delete(shell);
      pane.removeAttribute('role');
      pane.removeAttribute('aria-modal');
    }
  };
  const releaseViewportFullscreen = (notify = true) => {
    const previous = viewportFullscreen;
    if (!previous) return;
    viewportFullscreen = null;
    previous.pane.classList.remove('is-viewport-fullscreen');
    previous.ancestors.forEach(element => element.classList.remove('inline-viewport-host'));
    document.body.classList.remove('has-inline-viewport-fullscreen');
    document.documentElement.classList.remove('has-inline-viewport-fullscreen');
    if (notify) previous.onExit?.('reset');
    window.scrollTo(previous.scrollX, previous.scrollY);
  };
  const setViewportFullscreen = (frame, playerDocument, enabled, onExit) => {
    if (!enabled) {
      if (viewportFullscreen?.frame === frame && viewportFullscreen.playerDocument === playerDocument) {
        releaseViewportFullscreen(false);
      }
      return true;
    }
    const pane = frame?.closest('[data-inline-player]');
    const shell = pane?.closest('.app-shell, .home-player-shell');
    if (!pane || !shell?.classList.contains('player-open') || frame.contentDocument !== playerDocument) return false;
    if (viewportFullscreen?.frame === frame && viewportFullscreen.playerDocument === playerDocument) return true;
    releaseViewportFullscreen();
    const ancestors = [];
    for (let element = pane.parentElement; element && element !== document.body; element = element.parentElement) {
      ancestors.push(element);
      element.classList.add('inline-viewport-host');
    }
    viewportFullscreen = { frame, playerDocument, pane, shell, ancestors, onExit, scrollX: window.scrollX, scrollY: window.scrollY };
    document.body.classList.add('has-inline-viewport-fullscreen');
    document.documentElement.classList.add('has-inline-viewport-fullscreen');
    pane.classList.add('is-viewport-fullscreen');
    return true;
  };
  const styles = getComputedStyle(document.documentElement);
  const easing = name => styles.getPropertyValue(`--ease-${name}`).trim();
  const transition = async (shell, change, closing = false) => {
    const wasOpen = shell.classList.contains('player-open');
    const wasClosing = shell.classList.contains('player-closing');
    if (closing && (!wasOpen || wasClosing)) return false;
    const pane = shell.querySelector('.preview-pane');
    const previous = active.get(shell);
    const current = previous?.playState === 'running' ? getComputedStyle(pane) : null;
    const from = current ? { opacity: current.opacity, transform: current.transform } : null;
    previous?.cancel();
    active.delete(shell);
    shell.classList.remove('player-closing');
    pane.inert = false;
    if (viewportFullscreen?.shell === shell) releaseViewportFullscreen();
    const offset = () => shell.classList.contains('player-overlay') ? 'translateY(6px)' : 'translateX(8px)';
    let exit;
    if (closing && !motion.matches) {
      shell.classList.add('player-closing');
      playbackKeyHandlers.get(pane.querySelector('[data-player-frame]'))?.keys.cancel();
      pane.inert = true;
      exit = pane.animate([from || { opacity: 1, transform: 'none' }, { opacity: 0, transform: offset() }],
        { duration: 150, easing: easing('exit'), fill: 'forwards' });
      active.set(shell, exit);
      try { await exit.finished; } catch { return false; }
      active.delete(shell);
    }
    change();
    shell.classList.remove('player-closing');
    syncLayout(shell);
    pane.inert = false;
    exit?.cancel();
    window.dispatchEvent(new CustomEvent('videorecback:timeline-layout-now'));
    if (!closing && !motion.matches && (!wasOpen || wasClosing)) {
      const enter = pane.animate([from || { opacity: 0, transform: offset() }, { opacity: 1, transform: 'none' }],
        { duration: 220, easing: easing('enter') });
      active.set(shell, enter);
      enter.finished.then(() => { if (active.get(shell) === enter) active.delete(shell); }, () => {});
    }
    return true;
  };
  motion.addEventListener('change', () => {
    if (!motion.matches) return;
    for (const shell of document.querySelectorAll('.app-shell, .home-player-shell')) {
      const animation = active.get(shell);
      if (animation?.playState === 'running') animation.finish();
    }
  });
  window.addEventListener('pagehide', () => releaseViewportFullscreen());
  window.addEventListener('popstate', () => releaseViewportFullscreen());
  // A landscape phone still needs the full player: aspect ratio alone is insufficient.
  window.VideoRecBackPlayer = {
    transition,
    setViewportFullscreen,
    isWide,
    closeFromFrame: (frame, playerDocument) => {
      const pane = frame?.closest('.player-open [data-inline-player]');
      if (!pane || frame.contentDocument !== playerDocument) return false;
      if (pane.inert) return true;
      const menu = pane.querySelector('.quality-menu[open]');
      if (menu) {
        menu.open = false;
        menu.querySelector('summary')?.focus({ preventScroll: true });
      } else {
        pane.querySelector('[data-close-player]').click();
      }
      return true;
    },
    mountHeader: (frame, playerDocument, keys) => {
      const pane = frame?.closest('[data-inline-player]');
      if (!pane || frame.contentDocument !== playerDocument) return false;
      if (keys) playbackKeyHandlers.set(frame, { playerDocument, keys });
      const menus = playerDocument.querySelectorAll('[data-quality-menu], [data-download-menu]');
      const metadata = playerDocument.querySelector('[data-player-metadata]');
      pane.querySelector('[data-inline-media-actions]').replaceChildren(...menus);
      const info = pane.querySelector('[data-inline-player-metadata]');
      info.replaceChildren(...(metadata ? [metadata] : []));
      info.title = metadata ? [...metadata.children].map(item => item.title || item.textContent.trim()).join(' · ') : '';
      pane.querySelector('[data-inline-player-notices]').replaceChildren(
        ...playerDocument.querySelectorAll('[data-download-status], [data-hdr-playback-notice], [data-download-frame]'));
      return true;
    },
  };
  for (const shell of document.querySelectorAll('.app-shell, .home-player-shell')) {
    const frame = shell.querySelector('[data-player-frame]');
    const pane = shell.querySelector('[data-inline-player]');
    if (!pane) continue;
    window.addEventListener('resize', () => syncLayout(shell), { passive: true });
    // A new target must not retain the previous video's menus or download URLs.
    if (frame) new MutationObserver(() => {
      if (viewportFullscreen?.frame === frame) releaseViewportFullscreen();
      playbackKeyHandlers.get(frame)?.keys.cancel();
      playbackKeyHandlers.delete(frame);
      pane.querySelector('[data-inline-media-actions]').replaceChildren();
      pane.querySelector('[data-inline-player-metadata]').replaceChildren();
      pane.querySelector('[data-inline-player-notices]').replaceChildren();
    }).observe(frame, { attributes: true, attributeFilter: ['src'] });
    const menus = () => [...pane.querySelectorAll('.quality-menu')];
    const playbackKeys = () => {
      const handler = playbackKeyHandlers.get(frame);
      if (handler && frame.contentDocument === handler.playerDocument) return handler.keys;
    };
    document.addEventListener('click', event => {
      for (const menu of menus()) if (!menu.contains(event.target)) menu.open = false;
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        if (viewportFullscreen?.frame === frame) {
          event.preventDefault();
          viewportFullscreen.onExit?.('user');
          return;
        }
        const menu = menus().find(item => item.open);
        if (menu) {
          menu.open = false;
          menu.querySelector('summary')?.focus({ preventScroll: true });
          event.preventDefault();
        } else if (shell.classList.contains('player-open') && pane.contains(event.target)) {
          event.preventDefault();
          pane.querySelector('[data-close-player]').click();
        }
        return;
      }
      if (shell.classList.contains('player-open') && !pane.inert) playbackKeys()?.down(event);
    });
    document.addEventListener('keyup', event => playbackKeys()?.up(event));
    window.addEventListener('blur', () => playbackKeys()?.cancel());
    window.addEventListener('pagehide', () => playbackKeys()?.cancel());
    document.addEventListener('visibilitychange', () => { if (document.hidden) playbackKeys()?.cancel(); });
    frame?.addEventListener('load', () => {
      if (frame.getAttribute('src') !== 'about:blank') shell.classList.remove('player-loading');
    });
    const resizer = shell.querySelector('[data-resizer]');
    if (!resizer) continue;
    const isHome = shell.classList.contains('home-player-shell');
    let resizing = false;
    let customWidth = false;
    const limits = () => {
      const available = Math.max(1, shell.clientWidth - 8);
      const minimum = Math.max(.25, 420 / available);
      const previousMaximum = Math.max(minimum, Math.min(.75, 1 - 300 / available));
      // Home starts beyond the previous left-pane limit by 8% of the full shell.
      const maximum = previousMaximum + (isHome ? shell.clientWidth * .08 / available : 0);
      return { available, minimum, maximum };
    };
    const defaultFraction = () => isHome ? limits().maximum : 2 / 3;
    const update = fraction => {
      const { minimum, maximum } = limits();
      const ratio = Math.max(minimum, Math.min(maximum, fraction));
      shell.style.setProperty('--player-width', `calc((100% - 8px) * ${ratio})`);
      resizer.setAttribute('aria-valuemin', String((isHome ? Math.floor : Math.ceil)(minimum * 100)));
      resizer.setAttribute('aria-valuemax', String((isHome ? Math.ceil : Math.floor)(maximum * 100)));
      resizer.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
      window.dispatchEvent(new CustomEvent('videorecback:timeline-layout-now'));
    };
    if (isHome) update(defaultFraction());
    resizer.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      resizing = true;
      shell.classList.add('is-resizing');
      resizer.setPointerCapture(event.pointerId);
    });
    resizer.addEventListener('pointermove', event => {
      if (!resizing) return;
      const rect = shell.getBoundingClientRect();
      customWidth = true;
      update((rect.right - event.clientX) / Math.max(1, rect.width - 8));
    });
    const finish = () => { resizing = false; shell.classList.remove('is-resizing'); };
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(name => resizer.addEventListener(name, finish));
    resizer.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
      event.preventDefault();
      const fraction = shell.querySelector('.preview-pane').getBoundingClientRect().width / Math.max(1, shell.clientWidth - 8);
      customWidth = event.key !== 'Home';
      update(event.key === 'Home' ? defaultFraction() : fraction + (event.key === 'ArrowLeft' ? .025 : -.025));
    });
    resizer.addEventListener('dblclick', () => { customWidth = false; update(defaultFraction()); });
    new ResizeObserver(() => {
      if (viewportFullscreen?.shell === shell || !isWide()) return;
      if (isHome && !customWidth) { update(defaultFraction()); return; }
      if (!shell.classList.contains('player-open')) return;
      const { available, minimum, maximum } = limits();
      const ratio = shell.querySelector('.preview-pane').getBoundingClientRect().width / available;
      if (isHome ? ratio < minimum || ratio > maximum : ratio * available < 420 || (1 - ratio) * available < 300) update(ratio);
    }).observe(shell);
  }
})();
