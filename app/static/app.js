const LONG_PRESS_MS = 520;
const shell = document.querySelector(".app-shell");
const frame = document.querySelector("[data-player-frame]");
const closePlayer = document.querySelector("[data-close-player]");
const previewSize = document.querySelector("[data-preview-size]");
const libraryPane = document.querySelector(".library-pane");
const timelineRoot = document.querySelector("[data-timeline-root]");
const timelineRail = document.querySelector("[data-timeline-jump]");
const inlinePlayerTitle = document.querySelector("[data-inline-player-title]");
const inlineSettings = document.querySelector("[data-inline-settings]");
const inlineFavorite = document.querySelector("[data-inline-favorite]");
const favoriteContextMenu = window.VideoRecBackActions.createMenu("data-favorite-context-menu");
const RETURN_STATE_KEY = "videorecback-return-state";
const RETURNING_FROM_PLAYER_KEY = "videorecback-returning-from-player";
const TIMELINE_POSITION_KEY = "videorecback-timeline-position";
let restoredReturnState = null;
let pendingReturnPosition = null;
let inlinePlayerCard = null;
let inlinePlayerSource = null;

const currentTimelineSection = () => {
  return timelineRoot?.dataset.currentPage || document.querySelector("[data-timeline-point]")?.id || "";
};

const anchorElement = card => card?.closest(".timeline-video, .asset-item") || card;
const capturePanePosition = (preferredCard = null) => {
  const gallery = timelineRoot?.hasAttribute("data-timeline-gallery");
  const preferredSection = gallery && preferredCard?.closest(".timeline-video");
  const sectionId = preferredSection?.id || currentTimelineSection();
  const section = sectionId ? document.getElementById(sectionId) : null;
  const paneRect = libraryPane?.getBoundingClientRect();
  const sectionOffset = section && paneRect ? section.getBoundingClientRect().top - paneRect.top : 0;
  const visible = card => {
    if (!card || !paneRect) return false;
    const bounds = anchorElement(card).getBoundingClientRect();
    return bounds.bottom > paneRect.top && bounds.top < paneRect.bottom;
  };
  // The gallery already tracks its visible row; reuse it when saving position.
  const currentCard = gallery
    ? section?.querySelector('.asset-card[data-video-id]') : null;
  let anchor = visible(preferredCard) ? preferredCard : visible(currentCard) ? currentCard : null;
  if (!anchor && paneRect) {
    // The library uses rows in reading order. Skip rows above the pane without
    // measuring every card when the current section is stale or unavailable.
    const cards = libraryPane.querySelectorAll('.asset-card[data-video-id]');
    let low = 0;
    let high = cards.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (anchorElement(cards[middle]).getBoundingClientRect().bottom <= paneRect.top) low = middle + 1;
      else high = middle;
    }
    if (visible(cards[low])) anchor = cards[low];
  }
  return {
    scrollTop: libraryPane?.scrollTop || 0,
    sectionId,
    sectionOffset,
    videoId: anchor?.dataset.videoId,
    videoOffset: anchor ? anchorElement(anchor).getBoundingClientRect().top - paneRect.top : 0,
    ...(gallery ? { timelineDate: section?.dataset.galleryDate || "" } : {}),
  };
};

const findLibraryCard = id => /^\d+$/.test(id)
  ? libraryPane.querySelector(`.asset-card[data-video-id="${id}"]`) : null;
const restorePanePosition = (position) => {
  if (!libraryPane || !position) return;
  const sectionId = position.sectionId || position.activeSection;
  const section = sectionId ? document.getElementById(sectionId) : null;
  const anchor = findLibraryCard(position.videoId);
  if (anchor) {
    libraryPane.scrollTop += anchorElement(anchor).getBoundingClientRect().top - libraryPane.getBoundingClientRect().top - Number(position.videoOffset || 0);
  } else if (!section) {
    libraryPane.scrollTop = Number(position.scrollTop || 0);
  } else {
    const paneRect = libraryPane.getBoundingClientRect();
    const sectionRect = section.getBoundingClientRect();
    libraryPane.scrollTop += sectionRect.top - paneRect.top - Number(position.sectionOffset || 0);
  }
  window.dispatchEvent(new CustomEvent("videorecback:timeline-layout"));
};

const focusSourceCard = (videoId) => {
  if (!videoId || !libraryPane) return;
  window.VideoRecBackLoading.whenReady(() => {
    const card = findLibraryCard(videoId);
    (card || document.querySelector('#library-query'))?.focus({ preventScroll: true });
  });
};

const saveReturnState = (position, card) => {
  const state = {
    url: `${window.location.pathname}${window.location.search}`,
    hash: window.location.hash,
    scrollTop: position.scrollTop,
    view: new URLSearchParams(window.location.search).get("view") || "timeline",
    activeSection: position.sectionId,
    sectionOffset: position.sectionOffset,
    videoId: position.videoId,
    videoOffset: position.videoOffset,
    focusVideoId: card?.dataset.videoId,
    timelineDate: position.timelineDate,
    savedAt: Date.now(),
  };
  try { sessionStorage.setItem(RETURN_STATE_KEY, JSON.stringify(state)); } catch {}
  return state;
};

const readReturnState = () => {
  try {
    const state = JSON.parse(sessionStorage.getItem(RETURN_STATE_KEY) || "null");
    if (state && Date.now() - Number(state.savedAt || 0) < 24 * 60 * 60 * 1000) return state;
  } catch {}
  return null;
};

const currentPageKey = () => `${window.location.pathname}${window.location.search}`;

const readTimelinePosition = () => {
  try {
    const state = JSON.parse(sessionStorage.getItem(TIMELINE_POSITION_KEY) || "null");
    if (!state || state.url !== currentPageKey()) return null;
    if (Date.now() - Number(state.savedAt || 0) > 24 * 60 * 60 * 1000) return null;
    return state;
  } catch {
    sessionStorage.removeItem(TIMELINE_POSITION_KEY);
    return null;
  }
};

const saveTimelinePosition = (position = capturePanePosition()) => {
  if (!libraryPane || !timelineRoot) return;
  try {
    sessionStorage.setItem(
      TIMELINE_POSITION_KEY,
      JSON.stringify({
        url: currentPageKey(),
        scrollTop: position.scrollTop,
        sectionId: position.sectionId,
        sectionOffset: position.sectionOffset,
        timelineDate: position.timelineDate,
        savedAt: Date.now(),
      })
    );
  } catch {}
};

const isReloadNavigation = () => {
  const entry = performance.getEntriesByType?.("navigation")?.[0];
  return entry?.type === "reload";
};

const isBackForwardNavigation = () => {
  const entry = performance.getEntriesByType?.("navigation")?.[0];
  return entry?.type === "back_forward";
};

const consumeReturningFromPlayer = () => {
  try {
    const returning = sessionStorage.getItem(RETURNING_FROM_PLAYER_KEY) === "1";
    sessionStorage.removeItem(RETURNING_FROM_PLAYER_KEY);
    return returning;
  } catch { return false; }
};

const restoreReturnState = () => {
  if (!consumeReturningFromPlayer() && !isBackForwardNavigation()) return;
  const state = readReturnState();
  if (!state || !libraryPane) return;
  const expectedUrl = `${window.location.pathname}${window.location.search}`;
  if (state.url && state.url !== expectedUrl) return;
  if (state.hash && window.location.hash !== state.hash) {
    window.history.replaceState(null, "", `${expectedUrl}${state.hash}`);
  }
  restoredReturnState = state;
  const top = Number(state.scrollTop || 0);
  libraryPane.scrollTop = top;
  if (!timelineRoot?.hasAttribute("data-timeline-gallery")) {
    window.requestAnimationFrame(() => {
      restorePanePosition(state);
      focusSourceCard(state.focusVideoId);
    });
  }
};

restoreReturnState();

let scanRefreshPending = false;
const refreshAfterScan = () => {
  if (!scanRefreshPending || document.hidden || shell?.classList.contains("player-open")) return;
  scanRefreshPending = false;
  saveTimelinePosition();
  const url = new URL(window.location.href);
  if (url.searchParams.has("scan")) {
    url.searchParams.delete("scan");
    window.history.replaceState(window.history.state, "", url.toString());
  }
  window.location.reload();
};
window.addEventListener("videorecback:scan-complete", () => {
  scanRefreshPending = true;
  refreshAfterScan();
});
window.addEventListener("videorecback:player-closed", () => requestAnimationFrame(refreshAfterScan));
document.addEventListener("visibilitychange", refreshAfterScan);

if (previewSize) {
  try { previewSize.value = localStorage.getItem("videorecback-card-size") || previewSize.value; } catch {}
  const applySize = () => {
    document.documentElement.style.setProperty("--card-size", `${previewSize.value}px`);
  };
  applySize();
  previewSize.addEventListener("input", applySize);
  previewSize.addEventListener("change", () => {
    try { localStorage.setItem("videorecback-card-size", previewSize.value); } catch {}
  });
}

let revealObserver = null;
const allowReveal = "IntersectionObserver" in window &&
  !window.matchMedia("(prefers-reduced-motion: reduce), (pointer: coarse)").matches;

const registerRevealTargets = (root = document) => {
  if (!shell || !allowReveal) return;
  const targets = [...root.querySelectorAll(".asset-item:not(.is-visible), .folder-tile:not(.is-visible)")];
  if (!targets.length) return;
  shell.classList.add("is-reveal-ready");
  targets.forEach((target, index) => {
    target.style.setProperty("--reveal-delay", `${Math.min(index % 10, 9) * 18}ms`);
  });
  if (!revealObserver) {
    revealObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add("is-visible");
        revealObserver.unobserve(entry.target);
      }
    }, {
      root: libraryPane || null,
      rootMargin: "90px 0px",
      threshold: 0.08,
    });
  }
  for (const target of targets) revealObserver.observe(target);
};

registerRevealTargets();

const eventPoint = (event, fallbackElement = null) => {
  const touch = event?.touches?.[0] || event?.changedTouches?.[0];
  if (touch) return { x: touch.clientX, y: touch.clientY };
  if (Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)) {
    return { x: event.clientX, y: event.clientY };
  }
  const rect = fallbackElement?.getBoundingClientRect();
  return {
    x: rect ? rect.left + rect.width / 2 : window.innerWidth / 2,
    y: rect ? rect.top + rect.height / 2 : window.innerHeight / 2,
  };
};

const hideFavoriteContextMenu = () => favoriteContextMenu.hide();
const openFavoriteContextMenu = (card, eventOrPoint, origin = card) => {
  const point = Number.isFinite(eventOrPoint?.x) && Number.isFinite(eventOrPoint?.y)
    ? eventOrPoint : eventOrPoint ? eventPoint(eventOrPoint, card) : null;
  const items = [{ label: card.dataset.favoriteState === '1' ? '取消收藏' : '收藏视频', icon: 'sparkle', onSelect: () => toggleMenuFavorite(card) }];
  if (card.dataset.favoriteMenu === "1") items.push({
    label: "跳转到时间线位置", icon: "timeline",
    onSelect: () => window.VideoRecBackNavigate(card.dataset.timelineUrl || "/?view=timeline"),
  });
  items.push({ label: "视频设置", icon: "settings", onSelect: () => {
    saveReturnState(capturePanePosition(card), card);
    window.VideoRecBackNavigate.withReturn(card.dataset.settingsUrl);
  } });
  if (card.closest(".timeline-video")) {
    const state = window.VideoRecBackActions.participationFor(card);
    if (!state.exclude_random || !state.exclude_memories) items.push({
      label: "不参与随机与每日", icon: "exclude", divider: true,
      onSelect: () => window.VideoRecBackActions.setParticipation(card, true, true),
    });
    if (state.exclude_random || state.exclude_memories) items.push({
      label: "恢复参与随机与每日", icon: "restore", divider: state.exclude_random && state.exclude_memories,
      onSelect: () => window.VideoRecBackActions.setParticipation(card, false, false),
    });
  }
  favoriteContextMenu.open(origin, point, items);
};

const favoriteLabelFor = (button) => button?.querySelector("[data-favorite-label]");

const setFavoriteButtonState = (button, favorite) => {
  if (!button) return;
  button.dataset.favoriteState = favorite ? "1" : "0";
  button.classList.toggle("active", favorite);
  button.setAttribute("aria-pressed", favorite ? "true" : "false");
  button.setAttribute("aria-label", favorite ? "取消收藏" : "收藏视频");
  const label = favoriteLabelFor(button);
  if (label) label.textContent = favorite ? "已收藏" : "收藏";
};

const configureFavoriteButton = (button, card) => {
  if (!button || !card) return;
  button.hidden = false;
  button.dataset.videoId = card.dataset.videoId || "";
  setFavoriteButtonState(button, card.dataset.favoriteState === "1");
};

const setCardFavoriteState = (card, favorite) => {
  if (!card) return;
  card.dataset.favoriteState = favorite ? "1" : "0";
  if (card === inlinePlayerCard) setFavoriteButtonState(inlineFavorite, favorite);
  const date = card.parentElement?.dataset.galleryDate;
  if (date) window.dispatchEvent(new CustomEvent("videorecback:timeline-favorite", {
    detail: { videoId: card.dataset.videoId, date, favorite },
  }));
};

const bindFavoriteControl = (button, currentCard) => {
  button?.addEventListener("click", async () => {
    const card = currentCard();
    const videoId = button.dataset.videoId || card?.dataset.videoId;
    if (!videoId) return;
    const nextFavorite = button.dataset.favoriteState !== "1";
    button.disabled = true;
    try {
      const body = new URLSearchParams({ favorite: nextFavorite ? "1" : "0" });
      const response = await fetch(`/video/${encodeURIComponent(videoId)}/favorite`, {
        method: "POST",
        body,
      });
      if (!response.ok) throw new Error("Favorite request failed");
      const payload = await response.json();
      setCardFavoriteState(card, Boolean(payload.favorite));
    } catch {
      setFavoriteButtonState(button, !nextFavorite);
    } finally {
      button.disabled = false;
    }
  });
};

bindFavoriteControl(inlineFavorite, () => inlinePlayerCard);

const playerUrlForCard = (card) => {
  const url = new URL(card.href, window.location.origin);
  url.searchParams.set("embed", "1");
  return url.toString();
};

const isWideViewport = () => window.VideoRecBackPlayer.isWide();

const titleForCard = (card) => card.getAttribute("aria-label")?.replace(/^播放\s*/, "") || "";

const setPlayerTargetCard = (card) => {
  for (const activeCard of document.querySelectorAll(".asset-card.is-player-target")) {
    activeCard.classList.remove("is-player-target");
  }
  card?.classList.add("is-player-target");
};

const openInlinePlayer = (card, panePosition) => {
  if (!shell || !frame) return;
  inlinePlayerSource ??= { position: panePosition, card };
  inlinePlayerCard = card;
  const url = playerUrlForCard(card);
  const switching = frame.getAttribute("src") !== url;
  setPlayerTargetCard(card);
  if (switching) shell.classList.add("player-loading");
  window.VideoRecBackPlayer.transition(shell, () => {
    shell.classList.add("player-open");
  });
  // The shared transition reflows the timeline before restoring the selected card.
  restorePanePosition(panePosition);
  if (switching) frame.src = url;
  if (inlinePlayerTitle) inlinePlayerTitle.textContent = titleForCard(card);
  if (inlineSettings) {
    inlineSettings.href = card.dataset.settingsUrl || "#";
    inlineSettings.hidden = !card.dataset.settingsUrl;
  }
  configureFavoriteButton(inlineFavorite, card);
  window.requestAnimationFrame(() => {
    if (inlinePlayerCard === card) restorePanePosition(panePosition);
  });
};

const closeInlinePlayer = async () => {
  const source = inlinePlayerSource;
  if (await window.VideoRecBackPlayer.transition(shell, () => shell.classList.remove("player-open", "player-loading"), true) === false) return;
  inlinePlayerSource = null;
  inlinePlayerCard = null;
  setPlayerTargetCard(null);
  restorePanePosition(source?.position);
  if (frame) frame.src = "about:blank";
  if (inlinePlayerTitle) inlinePlayerTitle.textContent = "";
  if (inlineSettings) inlineSettings.hidden = true;
  if (inlineFavorite) inlineFavorite.hidden = true;
  window.requestAnimationFrame(() => {
    if (inlinePlayerSource) return;
    restorePanePosition(source?.position);
    focusSourceCard(source?.card.dataset.videoId);
    window.dispatchEvent(new CustomEvent("videorecback:player-closed"));
  });
};

const openPlayerPage = (card) => {
  window.VideoRecBackNavigate.withReturn(card.href);
};

let longPressTimer = null;
let longPressCard = null;
let longPressTriggered = false;
window.addEventListener("pagehide", () => window.clearTimeout(longPressTimer));

const toggleMenuFavorite = async (card, desired = card.dataset.favoriteState !== '1') => {
  if (card.dataset.favoritePending === '1') return;
  card.dataset.favoritePending = '1';
  try {
    const response = await fetch(`/video/${card.dataset.videoId}/favorite`, {
      method: 'POST', body: new URLSearchParams({ favorite: desired ? '1' : '0' }),
    });
    if (!response.ok) throw new Error('Favorite update failed');
    const result = await response.json();
    for (const item of document.querySelectorAll('.asset-card[data-video-id]')) {
      if (item.dataset.videoId === card.dataset.videoId) setCardFavoriteState(item, Boolean(result.favorite));
    }
    window.VideoRecBackActions.announce(result.favorite ? '已收藏' : '已取消收藏，刷新后从收藏列表移除。', {
      label: '撤销', onSelect: () => toggleMenuFavorite(card, !result.favorite),
    });
  } catch { window.VideoRecBackActions.announce('收藏未能更新，请重试。'); }
  finally { delete card.dataset.favoritePending; }
};

const eventCard = (event) => {
  const target = event.target instanceof Element ? event.target : null;
  return target?.closest("[data-settings-url]") || null;
};

const contextCard = event => eventCard(event) || (event.target instanceof Element
  ? event.target.closest('.asset-item')?.querySelector('.asset-card[data-settings-url]') : null);

document.addEventListener("contextmenu", (event) => {
  const card = contextCard(event);
  if (!card) return;
  event.preventDefault();
  openFavoriteContextMenu(card, event);
});

document.addEventListener("keydown", event => {
  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
  const card = contextCard(event);
  if (!card) return;
  event.preventDefault();
  openFavoriteContextMenu(card);
});

document.addEventListener("pointerdown", (event) => {
  // A touch that becomes a scroll never needs a playback return position.
  const card = event.pointerType === "mouse" && event.button === 0 && eventCard(event);
  pendingReturnPosition = card ? { card, position: capturePanePosition(card) } : null;
}, { passive: true });

document.addEventListener("click", (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (event.target.closest?.("[data-random-link]")) {
    saveReturnState(capturePanePosition());
    return;
  }
  const card = eventCard(event);
  if (!card) return;
  if (longPressTriggered && card === longPressCard) {
    event.preventDefault();
    longPressTriggered = false;
    return;
  }
  const panePosition = event.detail > 0 && pendingReturnPosition?.card === card
    ? pendingReturnPosition.position : capturePanePosition(card);
  pendingReturnPosition = null;
  saveReturnState(panePosition, card);
  event.preventDefault();
  if (isWideViewport() && shell && frame) openInlinePlayer(card, panePosition);
  else openPlayerPage(card);
});

document.addEventListener("touchstart", (event) => {
  window.clearTimeout(longPressTimer);
  const card = contextCard(event);
  if (!card || event.touches.length !== 1 || event.target.closest('button, input, select, textarea')) return;
  longPressCard = card;
  longPressTriggered = false;
  const point = eventPoint(event, card);
  longPressTimer = window.setTimeout(() => {
    longPressTriggered = true;
    openFavoriteContextMenu(card, point);
  }, LONG_PRESS_MS);
}, { passive: true });

for (const eventName of ["touchend", "touchmove", "touchcancel"]) {
  document.addEventListener(eventName, () => {
    if (longPressTimer) window.clearTimeout(longPressTimer);
    longPressTimer = null;
  }, { passive: true });
}

closePlayer?.addEventListener("click", closeInlinePlayer);

inlineSettings?.addEventListener("click", (event) => {
  const href = inlineSettings.getAttribute("href");
  if (!href || href === "#" || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  const source = inlinePlayerSource;
  saveReturnState(source?.position || capturePanePosition(), source?.card || inlinePlayerCard);
  window.VideoRecBackNavigate.withReturn(href);
});

if (libraryPane && shell) {
  const syncScrolledState = () => shell.classList.toggle("is-scrolled", libraryPane.scrollTop > 8);
  libraryPane.addEventListener("scroll", syncScrolledState, { passive: true });
  syncScrolledState();
}

const timelineStack = document.querySelector("[data-timeline-stack]");
const timelineLoadSentinel = document.querySelector("[data-timeline-load]");
let timelineBatchPromise = null;

const refreshTimelineCounts = (section) => {
  for (const day of section.querySelectorAll(":scope > [data-timeline-day]")) {
    const dayCount = day.querySelectorAll(".asset-item").length;
    const label = day.querySelector(".timeline-day-divider small");
    if (label) label.textContent = `${dayCount} 个视频`;
  }
  const sectionCount = section.querySelectorAll(".asset-item").length;
  const label = section.querySelector(".timeline-section-head span");
  if (label) label.textContent = `${sectionCount} 个视频`;
};

const mergeTimelineSection = (incomingSection) => {
  const existingSection = document.getElementById(incomingSection.id);
  if (!existingSection) {
    timelineStack?.append(incomingSection);
    return incomingSection;
  }
  for (const incomingDay of [...incomingSection.querySelectorAll(":scope > [data-timeline-day]")]) {
    const existingDay = document.getElementById(incomingDay.id);
    if (!existingDay) {
      existingSection.append(incomingDay);
      continue;
    }
    const existingGrid = existingDay.querySelector(".timeline-asset-grid");
    const incomingItems = incomingDay.querySelectorAll(".asset-item");
    existingGrid?.append(...incomingItems);
  }
  refreshTimelineCounts(existingSection);
  return existingSection;
};

const loadNextTimelineBatch = () => {
  if (timelineBatchPromise) return timelineBatchPromise;
  if (!timelineRoot || !timelineStack || !timelineLoadSentinel) return Promise.resolve(false);
  if (timelineRoot.hasAttribute("data-timeline-gallery") && timelineRoot.hasAttribute("aria-busy")) return Promise.resolve(false);
  if (timelineRoot.dataset.hasMore !== "1") return Promise.resolve(false);
  const nextMtime = timelineRoot.dataset.nextMtime;
  const nextId = timelineRoot.dataset.nextId;
  if (!nextMtime || !nextId) return Promise.resolve(false);
  timelineBatchPromise = (async () => {
    timelineLoadSentinel.textContent = "正在加载";
    try {
      const url = new URL(timelineRoot.dataset.batchUrl || "/timeline-batch", window.location.origin);
      url.searchParams.set("cursor_mtime", nextMtime);
      url.searchParams.set("cursor_id", nextId);
      const response = await fetch(url, { headers: { Accept: "application/json" } });
      if (!response.ok) throw new Error("Timeline batch request failed");
      const payload = await response.json();
      const container = document.createElement("div");
      container.innerHTML = payload.html || "";
      const changedSections = [];
      for (const section of [...container.querySelectorAll(":scope > [data-timeline-section]")]) {
        changedSections.push(mergeTimelineSection(section));
      }
      for (const section of changedSections) registerRevealTargets(section);
      timelineRoot.dataset.hasMore = payload.has_more ? "1" : "0";
      if (payload.next_cursor) {
        timelineRoot.dataset.nextMtime = String(payload.next_cursor.mtime);
        timelineRoot.dataset.nextId = String(payload.next_cursor.id);
      }
      timelineLoadSentinel.hidden = !payload.has_more;
      timelineLoadSentinel.textContent = payload.has_more ? "继续加载" : "";
      window.dispatchEvent(new CustomEvent("videorecback:timeline-batch"));
      return true;
    } catch {
      timelineLoadSentinel.textContent = "加载失败，滚动后重试";
      return false;
    }
  })();
  timelineBatchPromise.finally(() => {
    timelineBatchPromise = null;
  });
  return timelineBatchPromise;
};

if (timelineLoadSentinel && "IntersectionObserver" in window) {
  const timelineLoader = new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) loadNextTimelineBatch();
  }, { root: libraryPane || null, rootMargin: "800px 0px" });
  timelineLoader.observe(timelineLoadSentinel);
}

if (timelineRail && libraryPane && !timelineRoot?.hasAttribute("data-timeline-gallery")) {
  let timelineCache = {};
  try { timelineCache = JSON.parse(timelineRoot?.dataset.timelineCache || "{}"); } catch {}
  const marks = [...timelineRail.querySelectorAll(".timeline-jump-mark")];
  let sections = [...document.querySelectorAll("[data-timeline-section]")];
  let points = [...document.querySelectorAll("[data-timeline-point]")];
  let pointById = new Map(points.map((point) => [point.id, point]));
  let sectionByMonth = new Map();
  let pointOffsets = [];
  const markByPeriod = new Map(marks.map((mark) => [mark.dataset.period, mark]));
  const groupMetaByAnchor = new Map();
  for (const group of Array.isArray(timelineCache.groups) ? timelineCache.groups : []) {
    groupMetaByAnchor.set(group.anchor, group);
    for (const day of Array.isArray(group.days) ? group.days : []) {
      groupMetaByAnchor.set(day.anchor, day);
    }
  }
  let timelineJumping = false;
  let timelineJumpTimer = null;
  let timelineFrame = 0;
  let timelineSaveTimer = null;
  let currentPoint = null;
  let currentMonthSection = null;
  let currentRailMark = null;
  let scaledMonth = "";

  for (const section of sections) {
    section.tabIndex = -1;
  }
  for (const point of points) {
    point.tabIndex = -1;
  }

  const two = (value) => String(value).padStart(2, "0");
  const dayIndex = (year, month, day) => Date.UTC(Number(year), Number(month) - 1, Number(day)) / 86400000;
  const monthIndex = (year, month) => Number(year) * 12 + Number(month);
  const sectionMeta = (section) => groupMetaByAnchor.get(section.id) || {
    anchor: section.id,
    label: section.dataset.label || "",
    granularity: section.dataset.granularity || "day",
    year: Number(section.dataset.year || 0),
    month: Number(section.dataset.month || 1),
    day: Number(section.dataset.day || 1),
  };
  const matchingPoint = (predicate) => points.find((point) => predicate(sectionMeta(point)));
  const sectionForTimelineId = (rawId) => {
    const id = String(rawId || "").replace(/^#/, "");
    if (!id) return null;
    if (pointById.has(id)) return pointById.get(id);
    const dayMatch = id.match(/^timeline-(\d{4})-(\d{2})-(\d{2})$/);
    if (dayMatch) {
      const [, year, month, day] = dayMatch;
      return matchingPoint((meta) => String(meta.year) === year && two(meta.month) === month && two(meta.day) === day) ||
        matchingPoint((meta) => String(meta.year) === year && two(meta.month) === month) ||
        matchingPoint((meta) => String(meta.year) === year);
    }
    const monthMatch = id.match(/^timeline-(\d{4})-(\d{2})$/);
    if (monthMatch) {
      const [, year, month] = monthMatch;
      return matchingPoint((meta) => String(meta.year) === year && two(meta.month) === month) ||
        matchingPoint((meta) => String(meta.year) === year);
    }
    const yearMatch = id.match(/^timeline-(\d{4})$/);
    if (yearMatch) return matchingPoint((meta) => String(meta.year) === yearMatch[1]);
    return null;
  };
  const sectionForMark = (mark) => {
    const targetSection = sectionForTimelineId(mark.dataset.targetAnchor);
    if (targetSection) return targetSection;
    return sectionForTimelineId(mark.getAttribute("href") || "");
  };
  const offsetTopInPane = (section) => {
    let top = 0;
    let node = section;
    while (node && node !== libraryPane) {
      top += node.offsetTop || 0;
      node = node.offsetParent;
    }
    return top;
  };
  const topForSection = (section) => {
    return Math.max(0, offsetTopInPane(section) - 12);
  };
  const refreshTimelineCollections = () => {
    sections = [...document.querySelectorAll("[data-timeline-section]")];
    points = [...document.querySelectorAll("[data-timeline-point]")];
    pointById = new Map(points.map((point) => [point.id, point]));
    sectionByMonth = new Map(sections.map((section) => [
      `${section.dataset.year}-${String(section.dataset.month).padStart(2, "0")}`,
      section,
    ]));
    pointOffsets = points.map((point) => topForSection(point));
    for (const point of points) point.tabIndex = -1;
  };
  refreshTimelineCollections();
  const activeSection = () => {
    if (!points.length) return null;
    const anchor = libraryPane.scrollTop + Math.min(320, libraryPane.clientHeight * 0.36);
    let low = 0;
    let high = pointOffsets.length - 1;
    let match = 0;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (pointOffsets[middle] <= anchor) {
        match = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return points[match];
  };
  const jumpToSection = (section, hash, replace = false) => {
    if (!section) return;
    if (timelineJumpTimer) window.clearTimeout(timelineJumpTimer);
    timelineJumping = true;
    timelineRoot?.classList.add("is-jumping");
    libraryPane.style.scrollBehavior = "auto";
    const align = () => {
      libraryPane.scrollTop = topForSection(section);
      const paneRect = libraryPane.getBoundingClientRect();
      const sectionRect = section.getBoundingClientRect();
      const delta = sectionRect.top - paneRect.top - 12;
      if (Number.isFinite(delta) && Math.abs(delta) > 1) {
        libraryPane.scrollTop += delta;
      }
    };
    align();
    section.dataset.pageLoaded = "1";
    if (hash) {
      const method = replace ? "replaceState" : "pushState";
      window.history[method](null, "", hash);
    }
    window.requestAnimationFrame(() => {
      align();
      window.requestAnimationFrame(() => {
        align();
        updateTimelineCurrent(section);
        saveTimelinePosition();
        timelineJumpTimer = window.setTimeout(() => {
          timelineJumping = false;
          timelineRoot?.classList.remove("is-jumping");
        }, 80);
      });
    });
  };
  const jumpToSavedOffset = (top) => {
    if (!Number.isFinite(top)) return;
    if (timelineJumpTimer) window.clearTimeout(timelineJumpTimer);
    timelineJumping = true;
    timelineRoot?.classList.add("is-jumping");
    libraryPane.style.scrollBehavior = "auto";
    libraryPane.scrollTop = Math.max(0, top);
    window.requestAnimationFrame(() => {
      updateTimelineCurrent();
      timelineJumpTimer = window.setTimeout(() => {
        timelineJumping = false;
        timelineRoot?.classList.remove("is-jumping");
      }, 80);
    });
  };
  const restoreSavedTimelinePosition = () => {
    if (!restoredReturnState) return;
    if (timelineJumpTimer) window.clearTimeout(timelineJumpTimer);
    timelineJumping = true;
    timelineRoot?.classList.add("is-jumping");
    restorePanePosition(restoredReturnState);
    timelineJumpTimer = window.setTimeout(() => {
      timelineJumping = false;
      timelineRoot?.classList.remove("is-jumping");
      updateTimelineCurrent();
      saveTimelinePosition();
    }, 100);
  };
  const restoreReloadTimelinePosition = (position) => {
    if (!position) return;
    if (timelineJumpTimer) window.clearTimeout(timelineJumpTimer);
    timelineJumping = true;
    timelineRoot?.classList.add("is-jumping");
    restorePanePosition(position);
    timelineJumpTimer = window.setTimeout(() => {
      timelineJumping = false;
      timelineRoot?.classList.remove("is-jumping");
      updateTimelineCurrent();
      saveTimelinePosition();
    }, 100);
  };
  const visibleMark = (mark, meta) => {
    if (mark.dataset.kind === "year") return true;
    if (mark.dataset.kind === "month") {
      return Number(mark.dataset.year) === Number(meta.year) ||
        Math.abs(monthIndex(mark.dataset.year, mark.dataset.month) - monthIndex(meta.year, meta.month)) <= 2;
    }
    if (mark.dataset.kind === "day") {
      return Number(mark.dataset.year) === Number(meta.year) && Number(mark.dataset.month) === Number(meta.month) ||
        Math.abs(dayIndex(mark.dataset.year, mark.dataset.month, mark.dataset.day) - dayIndex(meta.year, meta.month, meta.day)) <= 3;
    }
    return false;
  };
  const applyTimelineScale = (section) => {
    if (!section) return;
    const meta = sectionMeta(section);
    const scaleKey = `${meta.year}-${two(meta.month)}`;
    if (scaleKey === scaledMonth) return;
    scaledMonth = scaleKey;
    for (const mark of marks) {
      const visible = visibleMark(mark, meta);
      mark.hidden = !visible;
      mark.classList.toggle("is-density-day", visible && mark.dataset.kind === "day");
      mark.classList.toggle("is-density-month", visible && mark.dataset.kind === "month");
      mark.classList.toggle("is-density-year", visible && mark.dataset.kind === "year");
    }
    for (const group of timelineRail.querySelectorAll(".timeline-jump-year")) {
      group.hidden = !group.querySelector(".timeline-jump-mark:not([hidden])");
    }
  };
  const currentMarkForSection = (section) => {
    const meta = sectionMeta(section);
    const dateKey = `${meta.year}-${two(meta.month)}-${two(meta.day)}`;
    const monthKey = `${meta.year}-${two(meta.month)}`;
    const yearKey = `${meta.year}`;
    const candidates = [markByPeriod.get(dateKey), markByPeriod.get(monthKey), markByPeriod.get(yearKey)];
    return candidates.find((mark) => mark && !mark.hidden) || null;
  };
  const keepMarkVisible = (mark) => {
    if (!mark) return;
    const railRect = timelineRail.getBoundingClientRect();
    const markRect = mark.getBoundingClientRect();
    if (markRect.top < railRect.top) {
      timelineRail.scrollTop -= railRect.top - markRect.top + 8;
    } else if (markRect.bottom > railRect.bottom) {
      timelineRail.scrollTop += markRect.bottom - railRect.bottom + 8;
    }
  };
  const updateTimelineCurrent = (forcedSection = null) => {
    if (!sections.length) return;
    const currentSection = forcedSection || activeSection();
    if (!currentSection) return;
    const meta = sectionMeta(currentSection);
    applyTimelineScale(currentSection);
    const mark = currentMarkForSection(currentSection);
    timelineRoot?.setAttribute("data-current-page", currentSection.id);
    const monthSection = sectionByMonth.get(`${meta.year}-${two(meta.month)}`) || null;
    if (currentMonthSection !== monthSection) currentMonthSection?.classList.remove("is-current-section");
    monthSection?.classList.add("is-current-section");
    currentMonthSection = monthSection;
    if (currentPoint !== currentSection) currentPoint?.classList.remove("is-current-point");
    currentSection.classList.add("is-current-point");
    currentPoint = currentSection;
    if (currentRailMark !== mark) currentRailMark?.classList.remove("is-current");
    mark?.classList.add("is-current");
    currentRailMark = mark;
    keepMarkVisible(mark);
  };
  const requestTimelineUpdate = () => {
    if (timelineJumping || timelineFrame) return;
    timelineFrame = window.requestAnimationFrame(() => {
      timelineFrame = 0;
      updateTimelineCurrent();
    });
  };
  const scheduleTimelinePositionSave = () => {
    if (timelineJumping) return;
    if (timelineSaveTimer) window.clearTimeout(timelineSaveTimer);
    timelineSaveTimer = window.setTimeout(() => {
      timelineSaveTimer = null;
      saveTimelinePosition();
    }, 120);
  };

  for (const mark of marks) {
    mark.addEventListener("click", async (event) => {
      const href = mark.getAttribute("href") || "";
      if (!href.startsWith("#timeline-")) return;
      event.preventDefault();
      const targetId = String(mark.dataset.targetAnchor || href).replace(/^#/, "");
      let section = document.getElementById(targetId);
      let remainingLoads = 100;
      while (!section && timelineRoot?.dataset.hasMore === "1" && remainingLoads > 0) {
        const loaded = await loadNextTimelineBatch();
        if (!loaded) break;
        section = document.getElementById(targetId);
        remainingLoads -= 1;
      }
      section ||= sectionForMark(mark);
      if (!section) return;
      jumpToSection(section, mark.dataset.targetAnchor || href);
    });
  }

  libraryPane.addEventListener("scroll", () => {
    requestTimelineUpdate();
    scheduleTimelinePositionSave();
  }, { passive: true });
  const refreshTimelineLayout = () => {
    refreshTimelineCollections();
    scaledMonth = "";
    updateTimelineCurrent();
  };
  window.addEventListener("resize", refreshTimelineLayout);
  window.addEventListener("videorecback:timeline-layout", refreshTimelineLayout);
  window.addEventListener("videorecback:timeline-batch", refreshTimelineLayout);
  window.addEventListener("hashchange", () => {
    if (restoredReturnState) return;
    const section = sectionForTimelineId(window.location.hash);
    if (section) jumpToSection(section, window.location.hash, true);
  });
  const reloadTimelinePosition = !restoredReturnState && isReloadNavigation() ? readTimelinePosition() : null;
  if (restoredReturnState) {
    restoreSavedTimelinePosition();
    window.requestAnimationFrame(() => {
      restoreSavedTimelinePosition();
      window.requestAnimationFrame(restoreSavedTimelinePosition);
    });
    window.setTimeout(restoreSavedTimelinePosition, 180);
    window.setTimeout(restoreSavedTimelinePosition, 360);
    window.setTimeout(restoreSavedTimelinePosition, 700);
    window.setTimeout(() => {
      restoredReturnState = null;
    }, 820);
  } else if (reloadTimelinePosition) {
    if (window.location.hash) window.history.replaceState(null, "", currentPageKey());
    restoreReloadTimelinePosition(reloadTimelinePosition);
    window.requestAnimationFrame(() => {
      restoreReloadTimelinePosition(reloadTimelinePosition);
      window.requestAnimationFrame(() => restoreReloadTimelinePosition(reloadTimelinePosition));
    });
    window.setTimeout(() => restoreReloadTimelinePosition(reloadTimelinePosition), 180);
    window.setTimeout(() => restoreReloadTimelinePosition(reloadTimelinePosition), 360);
    window.setTimeout(() => restoreReloadTimelinePosition(reloadTimelinePosition), 700);
  } else {
    const initialSection = sectionForTimelineId(window.location.hash);
    if (initialSection) window.requestAnimationFrame(() => jumpToSection(initialSection, window.location.hash, true));
    else updateTimelineCurrent();
  }
}
