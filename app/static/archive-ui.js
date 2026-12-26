(() => {
  if (location.pathname !== '/random') {
    for (const link of document.querySelectorAll('[data-random-link]')) {
      const updateTarget = () => {
        const source = location.pathname + location.search + location.hash;
        link.href = source === '/' ? '/random' : '/random?' + new URLSearchParams({ return: source });
      };
      updateTarget();
      link.addEventListener('click', updateTarget);
    }
  }
  const syncMenu = menu => {
    if (!menu.matches?.('.filter-menu, .quality-menu')) return;
    const panel = menu.querySelector('.filterbar, .quality-menu-panel');
    if (panel) panel.inert = !menu.open;
  };
  document.querySelectorAll('.filter-menu, .quality-menu').forEach(syncMenu);
  document.addEventListener('toggle', event => syncMenu(event.target), true);

  const playerDisclosures = [...document.querySelectorAll('.player-disclosure')];
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || !(event.target instanceof Element) || event.target.closest('.quality-menu')) return;
    const current = event.target.closest('.player-disclosure[open]') || playerDisclosures.find(item => item.open);
    if (!current) {
      if (window.frameElement && window.parent.VideoRecBackPlayer?.closeFromFrame(window.frameElement, document)) event.preventDefault();
      return;
    }
    event.preventDefault();
    current.open = false;
    const trigger = current.matches('[data-playback-settings]') ? document.querySelector('[data-playback-toggle]') : current.querySelector('summary');
    trigger?.focus();
  });
  const filterForm = document.querySelector('[data-library-filters]');
  if (filterForm) {
    const menu = filterForm.closest('details');
    const toolbar = menu.closest('.library-topbar');
    const trigger = menu.querySelector('summary');
    const layoutFilter = () => {
      if (!menu.open) return;
      const viewport = window.visualViewport;
      const top = (viewport?.offsetTop ?? 0) + 12;
      const bottom = top + (viewport?.height ?? window.innerHeight) - 24;
      const available = Math.max(0, bottom - top);
      const containingBlock = filterForm.offsetParent?.getBoundingClientRect();
      if (!containingBlock) return;
      const preferred = toolbar.getBoundingClientRect().bottom + 8;
      const panelTop = Math.max(top, Math.min(preferred, bottom - Math.min(320, available)));
      filterForm.style.setProperty('--filter-top', `${panelTop - containingBlock.top}px`);
      filterForm.style.setProperty('--filter-height', `${bottom - panelTop}px`);
    };
    menu.addEventListener('toggle', layoutFilter);
    window.addEventListener('resize', layoutFilter, { passive: true });
    window.visualViewport?.addEventListener('resize', layoutFilter, { passive: true });
    window.visualViewport?.addEventListener('scroll', layoutFilter, { passive: true });
    new ResizeObserver(layoutFilter).observe(toolbar);
    filterForm.querySelector('[data-filter-close]').addEventListener('click', () => {
      menu.open = false;
      trigger.focus({ preventScroll: true });
    });
    const from = filterForm.elements.date_from;
    const to = filterForm.elements.date_to;
    const error = filterForm.querySelector('[data-date-error]');
    const validate = () => {
      const invalid = Boolean(from.value && to.value && from.value > to.value);
      to.setCustomValidity(invalid ? '开始日期不能晚于结束日期。' : '');
      error.hidden = !invalid;
      return !invalid;
    };
    filterForm.addEventListener('input', validate);
    filterForm.addEventListener('submit', event => { if (!validate()) { event.preventDefault(); to.reportValidity(); } });
    validate();
  }
  const search = document.querySelector('[data-library-search]');
  let composing = false;
  search?.addEventListener('compositionstart', () => { composing = true; });
  search?.addEventListener('compositionend', () => { composing = false; });
  search?.addEventListener('submit', event => { if (composing) event.preventDefault(); });
  search?.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.isComposing || event.keyCode === 229)) event.preventDefault();
  });
  const info = document.querySelector('[data-card-info]');
  if (info) {
    try { info.checked = localStorage.getItem('videorecback-card-info') !== '0'; } catch {}
    const apply = () => document.querySelector('[data-timeline-gallery]')?.classList.toggle('show-card-info', info.checked);
    apply();
    info.addEventListener('change', () => { apply(); try { localStorage.setItem('videorecback-card-info', info.checked ? '1' : '0'); } catch {} });
  }
})();
