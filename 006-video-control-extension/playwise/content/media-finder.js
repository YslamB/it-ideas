// Playwise content script: finds every <video>/<audio> in this frame,
// including inside open shadow roots, and decides which one is "active".
//
// Cost on pages without media: one quick tag lookup, a few capture-phase
// media event listeners (they only fire when media exists) and, after an idle
// scan, one MutationObserver whose callback only queues nodes for a
// debounced (100 ms) check.
(() => {
  'use strict';
  const C = globalThis.__playwise;
  if (!C) return;

  const SELECTOR = 'video, audio';
  const MEDIA_EVENTS = ['loadstart', 'loadedmetadata', 'play', 'playing'];
  const DEBOUNCE_MS = 100;
  const MAX_QUEUE = 400;

  const attached = new WeakSet(); // never attach twice
  const live = new Set(); // attached and (last time we looked) connected
  const ratios = new WeakMap(); // media -> intersection ratio
  const observedRoots = new WeakSet();

  let observer = null;
  let io = null;
  let deep = false; // observe shadow roots too (once media or shadow DOM is seen)
  let queue = [];
  let overflow = false;
  let removals = false;
  let timer = 0;
  let lastWalk = 0;
  let firstMediaFired = false;
  let lastInteracted = null; // { el, at }
  let lastActive = null;

  const M = {};
  C.media = M;

  /** All media elements currently tracked in this frame. */
  M.all = () => {
    prune();
    return [...live];
  };

  M.count = () => {
    prune();
    return live.size;
  };

  M.videos = () => M.all().filter(C.isVideo);

  /** Visible fraction (0..1) of a media element, from IntersectionObserver. */
  M.ratio = (el) => ratios.get(el) ?? 0;

  M.isPlaying = (el) => !el.paused && !el.ended && el.readyState > 2;

  M.interactedAt = () => lastInteracted?.at || 0;

  function prune() {
    let changed = false;
    for (const el of live) {
      if (!el.isConnected) {
        live.delete(el);
        attached.delete(el); // allow re-attach if the site moves it back in
        io?.unobserve(el);
        changed = true;
        C.emit('media-removed', el);
      }
    }
    if (changed) C.emit('media-changed');
  }

  function attach(el) {
    if (attached.has(el)) return;
    attached.add(el);
    live.add(el);
    ensureIntersection().observe(el);
    if (!firstMediaFired) {
      firstMediaFired = true;
      deep = true;
      startObserver();
      C.emit('first-media', el);
    }
    C.emit('media-added', el);
    C.emit('media-changed');
  }

  function ensureIntersection() {
    if (!io) {
      io = new IntersectionObserver(
        (entries) => {
          for (const e of entries) ratios.set(e.target, e.isIntersecting ? e.intersectionRatio : 0);
          C.emit('visibility-changed');
        },
        { threshold: [0, 0.25, 0.5, 0.6, 0.75, 1] },
      );
      C.onTeardown(() => io.disconnect());
    }
    return io;
  }

  /** Scans a document or shadow root (and nested open shadow roots). */
  function scanRoot(root) {
    for (const el of root.querySelectorAll(SELECTOR)) attach(el);
    const start = root.nodeType === Node.DOCUMENT_NODE ? root.documentElement : root;
    if (!start) return;
    const walker = document.createTreeWalker(start, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.currentNode; node; node = walker.nextNode()) {
      if (node.shadowRoot) {
        deep = true;
        observeRoot(node.shadowRoot);
        scanRoot(node.shadowRoot);
      }
    }
  }

  function observeRoot(root) {
    if (!observer || observedRoots.has(root)) return;
    observedRoots.add(root);
    observer.observe(root, { childList: true, subtree: true });
  }

  function onMutations(records) {
    for (const r of records) {
      if (r.removedNodes.length) removals = true;
      for (const n of r.addedNodes) {
        if (n.nodeType !== Node.ELEMENT_NODE) continue;
        if (queue.length < MAX_QUEUE) queue.push(n);
        else overflow = true;
      }
    }
    clearTimeout(timer);
    timer = setTimeout(processQueue, DEBOUNCE_MS);
  }

  function processQueue() {
    const nodes = queue;
    queue = [];
    if (overflow) {
      // Big DOM burst: a native query is cheap; the shadow-root walk is not,
      // so it runs at most every 2 s.
      overflow = false;
      for (const el of document.querySelectorAll(SELECTOR)) attach(el);
      if (deep && performance.now() - lastWalk > 2000) {
        lastWalk = performance.now();
        scanRoot(document);
      }
    } else {
      for (const n of nodes) {
        if (!n.isConnected) continue;
        if (n.matches(SELECTOR)) attach(n);
        else if (n.firstElementChild) {
          for (const el of n.getElementsByTagName('video')) attach(el);
          for (const el of n.getElementsByTagName('audio')) attach(el);
        }
        if (n.shadowRoot) {
          // Reading .shadowRoot is cheap; the first one switches on deep mode.
          deep = true;
          observeRoot(n.shadowRoot);
          scanRoot(n.shadowRoot);
        } else if (deep && n.firstElementChild) {
          const walker = document.createTreeWalker(n, NodeFilter.SHOW_ELEMENT);
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (node.shadowRoot) {
              observeRoot(node.shadowRoot);
              scanRoot(node.shadowRoot);
            }
          }
        }
      }
    }
    if (removals) {
      removals = false;
      prune();
    }
  }

  function startObserver() {
    if (observer || C.dead) return;
    observer = new MutationObserver(onMutations);
    observer.observe(document.documentElement || document, { childList: true, subtree: true });
    C.onTeardown(() => {
      observer.disconnect();
      clearTimeout(timer);
    });
  }

  // A media event in the light DOM tells us about media without scanning.
  // (Media events don't bubble, but capture-phase listeners still see them.)
  function onMediaEvent(e) {
    const el = e.target;
    if (el instanceof HTMLMediaElement && !attached.has(el)) attach(el);
    if (e.type === 'play' && el instanceof HTMLMediaElement && navigator.userActivation?.isActive) {
      setInteracted(el);
    }
  }

  // ---------------------------------------------------------- active media

  function rectContains(r, x, y) {
    return r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  }

  /** The media element under a viewport point (smallest one when nested). */
  M.at = (x, y) => {
    let best = null;
    let bestArea = Infinity;
    for (const el of live) {
      if (!el.isConnected) continue;
      const r = el.getBoundingClientRect();
      if (!rectContains(r, x, y)) continue;
      const area = r.width * r.height;
      if (area < bestArea) {
        best = el;
        bestArea = area;
      }
    }
    return best;
  };

  /**
   * True when nothing unrelated covers `video` at (x, y). Overlays the site
   * puts on top of its own video (Instagram's tap layer) are allowed: they
   * share a close ancestor with the video. A modal from elsewhere is not.
   */
  M.isTopmostAt = (video, x, y) => {
    const root = video.getRootNode();
    const stack = (root.elementsFromPoint ? root : document).elementsFromPoint(x, y);
    for (const el of stack) {
      if (el === video) return true;
      if (el.tagName === 'PLAYWISE-UI') continue;
      if (el.contains(video)) return true;
      let a = video.parentElement;
      let shared = false;
      for (let i = 0; a && i < 6; i++, a = a.parentElement) {
        if (a.contains(el)) {
          shared = true;
          break;
        }
      }
      if (!shared) return false;
    }
    return false;
  };

  function setInteracted(el) {
    lastInteracted = { el, at: Date.now() };
    updateActive();
  }

  function score(el) {
    const r = el.getBoundingClientRect();
    return r.width * r.height * Math.max(M.ratio(el), 0.01);
  }

  /** The media element shortcuts and the popup act on. */
  M.active = () => {
    prune();
    const li = lastInteracted?.el;
    if (li && live.has(li) && (M.ratio(li) > 0 || M.isPlaying(li) || document.pictureInPictureElement === li)) return li;
    let best = null;
    let bestScore = 0;
    // Largest visible playing video, then largest visible video, then any playing audio.
    for (const pass of [(el) => C.isVideo(el) && M.isPlaying(el) && M.ratio(el) > 0, (el) => C.isVideo(el) && M.ratio(el) > 0, (el) => M.isPlaying(el)]) {
      for (const el of live) {
        if (!pass(el)) continue;
        const s = score(el) || 1;
        if (s > bestScore) {
          best = el;
          bestScore = s;
        }
      }
      if (best) return best;
    }
    return li && live.has(li) ? li : live.values().next().value || null;
  };

  function updateActive() {
    const now = M.active();
    if (now !== lastActive) {
      lastActive = now;
      C.emit('active-changed', now);
    }
  }

  function onPointerDown(e) {
    if (!live.size) return;
    const el = M.at(e.clientX, e.clientY);
    if (el) setInteracted(el);
  }

  // ----------------------------------------------------------- hover tracking

  let hovered = null;
  let lastPoint = null;

  const checkHover = C.rafThrottle(() => {
    if (!lastPoint || !C.active()) return;
    const { x, y } = lastPoint;
    let el = M.at(x, y);
    if (el && !M.isTopmostAt(el, x, y)) el = null;
    if (el !== hovered) {
      if (hovered) C.emit('hover-end', hovered);
      hovered = el;
    }
    if (el) C.emit('hover', el);
  });

  /** Starts emitting `hover` / `hover-end` for media under the pointer. */
  M.startHoverTracking = () => {
    if (M.hoverTracking) return;
    M.hoverTracking = true;
    C.on(
      window,
      'pointermove',
      (e) => {
        if (!live.size) return;
        lastPoint = { x: e.clientX, y: e.clientY };
        checkHover();
      },
      { capture: true, passive: true },
    );
    C.on(document, 'pointerleave', () => {
      lastPoint = null;
      if (hovered) C.emit('hover-end', hovered);
      hovered = null;
    });
  };

  // ------------------------------------------------------------------ start

  function idleScan() {
    if (C.dead) return;
    scanRoot(document);
    startObserver();
  }

  // Shadow roots attached to elements already in the page cause no DOM
  // mutation we can observe, so look again a few times after load and after
  // SPA navigation (each pass is one TreeWalker over the page, at idle time).
  const RESCAN_DELAYS = [2500, 6000, 15000];
  let rescanTimers = [];
  function scheduleRescans() {
    for (const t of rescanTimers) clearTimeout(t);
    rescanTimers = RESCAN_DELAYS.map((ms) =>
      setTimeout(() => {
        if (C.dead) return;
        const run = () => scanRoot(document);
        if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 1000 });
        else run();
      }, ms),
    );
  }
  C.onTeardown(() => rescanTimers.forEach(clearTimeout));

  M.rescan = () => scanRoot(document);

  for (const type of MEDIA_EVENTS) C.on(window, type, onMediaEvent, true);
  C.on(window, 'pointerdown', onPointerDown, { capture: true, passive: true });
  C.listen('media-changed', () => updateActive());
  C.listen('visibility-changed', C.debounce(updateActive, 150));

  // Cheap first look; the full shadow-DOM scan waits for idle time.
  if (document.getElementsByTagName('video').length || document.getElementsByTagName('audio').length) {
    for (const el of document.querySelectorAll(SELECTOR)) attach(el);
  }
  if ('requestIdleCallback' in window) requestIdleCallback(idleScan, { timeout: 2000 });
  else setTimeout(idleScan, 300);
  scheduleRescans();
  C.onUrlChange(scheduleRescans);
})();
