// OpenSites — content script for search result pages (Google, Bing, Yandex,
// Yahoo, DuckDuckGo, Baidu, Brave, Ecosia, Startpage).
//
// Finds the result links, draws a status icon next to each one and asks the
// background worker whether the site opens. It never makes network requests
// itself, and every entry point is wrapped so nothing can throw into the
// search engine's page.

(() => {
  "use strict";

  // -------------------------------------------------------------------------
  // Search engines
  //
  // Each engine says where its results live and how to read them. Only
  // stable structure is used (ids, headings, link/heading nesting, a few
  // long-lived class or test-id names), never text, so any page language
  // works. Fields:
  //
  //   hostRe               hosts the engine serves results from
  //   isResultsPage        true on a web-results page (not Images, Maps…)
  //   roots                containers that hold results
  //   titleQuery           title element inside a result link   (<a><h3>)
  //   titleAroundQuery     title element around a result link   (<h2><a>)
  //   titleLinkQuery       result links that are the title themselves
  //   domainLineQuery      domain/breadcrumb line inside the result link
  //   nearDomainLineQuery  domain line elsewhere in the same result
  //   skipHosts            the engine's own hosts: never results
  //   unwrap(url)          real URL behind one of the engine's redirect links
  //   targetFallbacks      other places the result URL can be read from
  //   isOpaqueRedirect     redirect links that can't be decoded; the result's
  //                        displayed domain is used instead
  //
  // The manifest decides which hosts we get injected into; to add a domain
  // for an existing engine, extend content_scripts.matches there.
  // -------------------------------------------------------------------------

  // Google picks the vertical with `tbm` (old) or `udm` (new). We run on
  // plain web search, the "Web" filter (udm=14) and News, which all list
  // ordinary websites. Images, Maps, Shopping, Videos, Books… are skipped.
  const GOOGLE_ALLOWED_TBM = new Set(["", "nws"]);
  const GOOGLE_ALLOWED_UDM = new Set(["", "14"]);
  // Paths on Google hosts that are redirects to the real result URL.
  const GOOGLE_REDIRECT_PATHS = new Set(["/url", "/aclk", "/pagead/aclk", "/interstitial"]);
  // DuckDuckGo keeps the vertical in `ia` / `iax`.
  const DDG_NON_WEB = new Set(["images", "videos", "maps", "shopping"]);

  const GOOGLE = {
    name: "Google",
    // google.com, google.tm, google.com.tr, google.co.uk…
    hostRe: /^(?:www\.)?google\.(?:com?\.)?[a-z]{2,3}$/i,
    isResultsPage: (loc, params) =>
      loc.pathname === "/search" &&
      GOOGLE_ALLOWED_TBM.has(params.get("tbm") ?? "") &&
      GOOGLE_ALLOWED_UDM.has(params.get("udm") ?? ""),
    // Google's class names are obfuscated and change all the time, but these
    // ids have been stable for years.
    roots: ["#center_col", "#search", "#rso", "#tads", "#bottomads", "#botstuff"],
    // Organic results use <h3>, ads and some widgets use role="heading".
    titleQuery: "h3, [role='heading']",
    domainLineQuery: "cite",
    // Google itself, its caches, CDNs and ad servers. YouTube is deliberately
    // *not* here: it's blocked in many places.
    skipHosts: [
      /(?:^|\.)google\.(?:com?\.)?[a-z]{2,3}$/i,
      /(?:^|\.)(?:googleusercontent|gstatic|googleapis|googleadservices|googlesyndication|googletagmanager)\.com$/i,
      /(?:^|\.)doubleclick\.net$/i,
      /\.translate\.goog$/i,
      /^(?:g\.co|goo\.gl)$/i,
    ],
    // Result links are often Google redirects such as
    //   https://www.google.com/url?q=https://example.com/page&sa=U&ved=…
    // (or ?url=…, or /aclk?…&adurl=… for ads). Only known redirect paths are
    // unwrapped, so a search like `q=https://x.com` on /search is never
    // mistaken for a result.
    unwrap: (url) => (GOOGLE_REDIRECT_PATHS.has(url.pathname) ? firstHttpParam(url, ["q", "url", "adurl"]) : null),
    targetFallbacks: [
      // Ads often link through an empty Google click URL and keep the
      // landing page in data attributes instead.
      (anchor) => anchor.getAttribute("data-pcu")?.split(",")[0],
      (anchor) => {
        const domain = anchor.closest("[data-dtld]")?.getAttribute("data-dtld");
        return domain ? `https://${domain}/` : null;
      },
    ],
  };

  const BING = {
    name: "Bing",
    hostRe: /^(?:www\.|cn\.)?bing\.com$/i,
    isResultsPage: (loc) => loc.pathname === "/search",
    roots: ["#b_results", "#b_context", "#b_topw"],
    // <li class="b_algo"><h2><a href="…/ck/a?…">Title</a></h2> … <cite>
    titleAroundQuery: "h2",
    nearDomainLineQuery: "cite",
    skipHosts: [/(?:^|\.)bing\.(?:com|net)$/i, /(?:^|\.)bingj\.com$/i],
    // Results link through /ck/a?…&u=a1<base64url of the real URL>; ads use
    // /aclick or /aclk with the same `u` parameter.
    unwrap: (url) => (/^\/(?:ck\/a|aclick|aclk)$/.test(url.pathname) ? decodeBingTarget(url.searchParams.get("u")) : null),
  };

  const YANDEX = {
    name: "Yandex",
    // yandex.ru, yandex.com, yandex.com.tr, yandex.kz, yandex.tm…, ya.ru
    hostRe: /^(?:(?:www\.)?yandex\.(?:com?\.)?[a-z]{2,3}|ya\.ru)$/i,
    isResultsPage: (loc) => /^\/search(?:\/(?:touch|pad))?\/?$/.test(loc.pathname),
    roots: ["#search-result", ".content__left", ".main__content"],
    titleQuery: "h2",
    titleAroundQuery: "h2",
    nearDomainLineQuery: ".Organic-Path, .Path, .organic__path",
    skipHosts: [
      /(?:^|\.)yandex\.(?:com?\.)?[a-z]{2,3}$/i,
      /(?:^|\.)ya\.ru$/i,
      /(?:^|\.)(?:yandex\.net|yastatic\.net|yandexadexchange\.net)$/i,
    ],
    unwrap: (url) => (url.pathname.startsWith("/clck/") ? firstHttpParam(url, ["url", "u"]) : null),
    // Ads link through yabs.yandex.*/count/… and only show the domain.
    isOpaqueRedirect: (url) => url.hostname.startsWith("yabs.") || url.pathname.startsWith("/clck/"),
  };

  const YAHOO = {
    name: "Yahoo",
    // search.yahoo.com, uk.search.yahoo.com, fr.search.yahoo.com…
    hostRe: /^(?:[a-z]{2}\.)?search\.yahoo\.com$/i,
    // Yahoo appends matrix params to the path: /search;_ylt=…?p=…
    isResultsPage: (loc) => /^\/search(?:;|\/?$)/.test(loc.pathname),
    roots: ["#web", "#main"],
    titleQuery: "h3",
    titleAroundQuery: "h3",
    skipHosts: [/(?:^|\.)search\.yahoo\.com$/i, /(?:^|\.)yimg\.com$/i, /(?:^|\.)login\.yahoo\.com$/i],
    // Results link through r.search.yahoo.com/_ylt=…/RU=<encoded URL>/RK=…
    unwrap: (url) => {
      const encoded = url.pathname.match(/\/RU=([^/]+)/)?.[1];
      return encoded ? safeDecode(encoded) : null;
    },
  };

  const DDG_SKIP_HOSTS = [/(?:^|\.)duckduckgo\.com$/i, /(?:^|\.)duck\.com$/i];

  // The no-JS versions link through duckduckgo.com/l/?uddg=<URL>; ads go
  // through y.js and name the advertiser in `ad_domain`.
  function unwrapDuckDuckGo(url) {
    if (url.pathname === "/l/" || url.pathname === "/l") return firstHttpParam(url, ["uddg"]);
    const adDomain = url.pathname === "/y.js" ? url.searchParams.get("ad_domain") : null;
    return adDomain ? `https://${adDomain}/` : null;
  }

  const DUCKDUCKGO = {
    name: "DuckDuckGo",
    hostRe: /^(?:html\.)?duckduckgo\.com$/i,
    isResultsPage: (loc, params) => {
      if (loc.hostname.startsWith("html.")) return /^\/html\/?$/.test(loc.pathname);
      const vertical = params.get("iax") || params.get("ia") || "";
      return loc.pathname === "/" && Boolean(params.get("q")) && !DDG_NON_WEB.has(vertical) && !params.has("iaxm");
    },
    roots: ["[data-testid='mainline']", ".react-results--main", "#links"],
    titleLinkQuery: "a[data-testid='result-title-a']",
    titleAroundQuery: "h2",
    nearDomainLineQuery: "[data-testid='result-extras-url-link'], .result__url",
    skipHosts: DDG_SKIP_HOSTS,
    unwrap: unwrapDuckDuckGo,
  };

  const DUCKDUCKGO_LITE = {
    name: "DuckDuckGo Lite",
    hostRe: /^lite\.duckduckgo\.com$/i,
    isResultsPage: (loc) => /^\/lite\/?$/.test(loc.pathname),
    // Lite is a plain table without ids; result titles are a.result-link.
    roots: ["table"],
    titleLinkQuery: "a.result-link",
    skipHosts: DDG_SKIP_HOSTS,
    unwrap: unwrapDuckDuckGo,
  };

  const BAIDU = {
    name: "Baidu",
    hostRe: /^(?:www\.)?baidu\.com$/i,
    isResultsPage: (loc) => loc.pathname === "/s",
    roots: ["#content_left"],
    titleAroundQuery: "h3",
    skipHosts: [/(?:^|\.)baidu\.com$/i, /(?:^|\.)(?:bdstatic|bdimg)\.com$/i],
    // Title links are opaque /link?url=… redirects, but the result container
    // carries the real URL in its `mu` attribute.
    targetFallbacks: [(anchor) => anchor.closest("[mu]")?.getAttribute("mu")],
  };

  const BRAVE = {
    name: "Brave Search",
    hostRe: /^search\.brave\.com$/i,
    isResultsPage: (loc) => loc.pathname === "/search",
    roots: ["#results", "#mixed-main", "main"],
    // <a href="/go/v1/…"><cite>https://example.com › …</cite><div class="title">
    titleQuery: ".search-snippet-title, .title, h2, h3",
    domainLineQuery: "cite",
    skipHosts: [/(?:^|\.)search\.brave\.com$/i],
    isOpaqueRedirect: (url) => url.pathname.startsWith("/go/"),
  };

  const ECOSIA = {
    name: "Ecosia",
    hostRe: /^(?:www\.)?ecosia\.org$/i,
    isResultsPage: (loc) => loc.pathname === "/search",
    roots: ["[data-test-id='mainline']", "main"],
    titleQuery: "h2, h3",
    titleAroundQuery: "h2, h3",
    skipHosts: [/(?:^|\.)ecosia\.org$/i],
  };

  const STARTPAGE = {
    name: "Startpage",
    hostRe: /^(?:[a-z]+\.)?startpage\.com$/i,
    isResultsPage: (loc, params) =>
      /^\/(?:sp|do)\/d?search\/?$/.test(loc.pathname) && ["", "web"].includes(params.get("cat") ?? ""),
    roots: [".w-gl", "#main", "main"],
    titleQuery: "h2, h3",
    titleAroundQuery: "h2, h3",
    skipHosts: [/(?:^|\.)startpage\.com$/i],
  };

  const ENGINES = [GOOGLE, BING, YANDEX, YAHOO, DUCKDUCKGO, DUCKDUCKGO_LITE, BAIDU, BRAVE, ECOSIA, STARTPAGE];

  // -------------------------------------------------------------------------
  // Constants
  // -------------------------------------------------------------------------

  const ATTR = "data-opensites"; // set on processed <a>: "badge" | "skip"
  const BADGE_CLASS = "opensites-badge";
  const TOOLTIP_CLASS = "opensites-tooltip";
  const DARK_CLASS = "opensites-dark";
  const SVG_NS = "http://www.w3.org/2000/svg";

  const SCAN_DEBOUNCE_MS = 150;
  const STATS_DEBOUNCE_MS = 250;
  const URL_POLL_MS = 1000;
  const RESULT_BLOCK_MAX_DEPTH = 12;
  // Engines built on React/Svelte may re-render a result and drop our icon.
  // We put it back, but give up on a link after this many tries.
  const MAX_REBADGE = 5;
  // The worker may be restarting; retry a few times before giving up.
  const MESSAGE_RETRY_DELAYS_MS = [300, 1000, 3000];
  // Last-resort guard so a spinner can never spin forever, even if the
  // worker silently drops a request. Normal checks end at the user timeout.
  const RESPONSE_SAFETY_MS = 120_000;

  const STATUS_TEXT = {
    checking: "Checking…",
    ok: "Opens",
    slow: "Opens, but slowly",
    blocked: "Does not open",
    unknown: "Could not check",
  };

  // Inline SVG, 16×16. Built with createElementNS because Google pages
  // enforce Trusted Types, which rejects innerHTML.
  const ICONS = {
    checking: [
      ["circle", { cx: 8, cy: 8, r: 6, class: "opensites-track" }],
      ["path", { d: "M8 2a6 6 0 0 1 6 6", class: "opensites-arc" }],
    ],
    ok: [
      ["circle", { cx: 8, cy: 8, r: 7.25, class: "opensites-disc" }],
      ["path", { d: "M4.9 8.3l2.1 2.1 4.2-4.4", class: "opensites-mark" }],
    ],
    blocked: [
      ["circle", { cx: 8, cy: 8, r: 7.25, class: "opensites-disc" }],
      ["path", { d: "M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8", class: "opensites-mark" }],
    ],
    slow: [
      ["circle", { cx: 8, cy: 8, r: 7.25, class: "opensites-disc" }],
      ["path", { d: "M8 4.6V8l2.4 1.5", class: "opensites-mark" }],
    ],
    unknown: [
      ["circle", { cx: 8, cy: 8, r: 7.25, class: "opensites-disc" }],
      ["path", { d: "M6.2 6.3a1.9 1.9 0 1 1 2.7 1.7c-.6.3-.9.7-.9 1.3v.2", class: "opensites-mark" }],
      ["circle", { cx: 8, cy: 11.6, r: 0.95, class: "opensites-dot" }],
    ],
  };

  // -------------------------------------------------------------------------
  // Bail out early anywhere that is not a supported search host. The
  // manifest only injects us into search pages, so this is a second safety
  // net.
  // -------------------------------------------------------------------------

  const engine = ENGINES.find((e) => e.hostRe.test(location.hostname));
  if (!engine) return;

  const ANCHOR_QUERY = engine.roots.map((root) => `${root} a[href]`).join(",");
  const ROOTS_QUERY = engine.roots.join(",");
  const TITLE_LINK_QUERY = [
    ...splitSelectors(engine.titleQuery).map((title) => `a[href] ${title}`),
    ...splitSelectors(engine.titleAroundQuery).map((title) => `${title} a[href]`),
    ...splitSelectors(engine.titleLinkQuery),
  ].join(",");

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  const settings = { enabled: true };
  const originStates = new Map(); // origin → last result from the worker
  const originTargets = new Map(); // origin → { origin, domain, protocol, port }
  const pending = new Map(); // origin → token of the request in flight
  let processed = new WeakMap(); // <a> → { href, badge, attempts }
  let active = false;
  let contextGone = false;
  let lastHref = location.href;
  let scanTimer = 0;
  let statsTimer = 0;
  let lastStatsJson = "";
  let tooltip = null;
  let tooltipBadge = null;

  const observer = new MutationObserver(
    guard((mutations) => {
      if (!mutations.some((m) => !isOwnMutation(m))) return;
      checkUrlChange();
      scheduleScan();
    }),
  );

  // -------------------------------------------------------------------------
  // Page detection
  // -------------------------------------------------------------------------

  function isWebSearchPage() {
    if (!engine.hostRe.test(location.hostname)) return false;
    return engine.isResultsPage(location, new URLSearchParams(location.search));
  }

  // Search engines update results in place (instant search, tabs,
  // history.pushState) without reloading, so we re-evaluate whenever the URL
  // changes.
  function checkUrlChange() {
    if (location.href === lastHref) return;
    lastHref = location.href;
    evaluatePage();
  }

  function evaluatePage() {
    if (contextGone) return;
    if (settings.enabled && isWebSearchPage()) activate();
    else deactivate();
  }

  function activate() {
    if (!active) {
      active = true;
      observer.observe(document.body ?? document.documentElement, { childList: true, subtree: true });
    }
    scheduleScan();
  }

  function deactivate() {
    if (!active) return;
    active = false;
    observer.disconnect();
    removeAllBadges();
    pending.clear();
    originStates.clear();
    originTargets.clear();
    scheduleStats();
  }

  // -------------------------------------------------------------------------
  // Scanning
  // -------------------------------------------------------------------------

  function scheduleScan() {
    if (scanTimer) return;
    scanTimer = setTimeout(
      guard(() => {
        scanTimer = 0;
        scan();
      }),
      SCAN_DEBOUNCE_MS,
    );
  }

  function scan() {
    if (!active) return;
    updateTheme();
    for (const anchor of document.querySelectorAll(ANCHOR_QUERY)) {
      if (!needsProcessing(anchor)) continue;
      try {
        processAnchor(anchor);
      } catch {
        anchor.setAttribute(ATTR, "skip");
      }
    }
    scheduleStats();
  }

  // A processed link is looked at again when its href changed (frameworks
  // reuse nodes for new results) or when its icon was removed by a re-render.
  function needsProcessing(anchor) {
    if (!anchor.hasAttribute(ATTR)) return true;
    const seen = processed.get(anchor);
    if (!seen) return false;
    if (seen.href !== anchor.getAttribute("href")) return true;
    return Boolean(seen.badge && !seen.badge.isConnected && seen.attempts < MAX_REBADGE);
  }

  function processAnchor(anchor) {
    if (anchor.closest(`.${BADGE_CLASS}`)) return;
    const previous = processed.get(anchor);
    previous?.badge?.remove();

    const title = titleOf(anchor);
    const target = resolveTarget(anchor, { isTitle: Boolean(title) });
    let badge = null;
    if (target && title) {
      badge = attachBadge(anchor, target, slotForTitleLink(anchor, title));
    } else if (target && isExternalSitelink(anchor, target)) {
      badge = attachBadge(anchor, target, { parent: anchor, before: null, kind: "inline" });
    } else {
      anchor.setAttribute(ATTR, "skip");
    }
    const attempts = previous ? previous.attempts + 1 : 0;
    processed.set(anchor, { href: anchor.getAttribute("href"), badge, attempts });
  }

  // The result title for a link: a heading inside it, the heading it sits
  // in, or the link itself on engines that style a bare <a> as the title.
  function titleOf(anchor) {
    if (engine.titleLinkQuery && anchor.matches(engine.titleLinkQuery)) return anchor;
    const inner = engine.titleQuery ? anchor.querySelector(engine.titleQuery) : null;
    if (inner) return inner;
    return engine.titleAroundQuery ? anchor.closest(engine.titleAroundQuery) : null;
  }

  // Next to the domain line (<cite> and friends) when there is one, else
  // after the title.
  function slotForTitleLink(anchor, title) {
    const line = domainLineFor(anchor);
    if (line) return { parent: line, before: line.firstChild, kind: "cite" };
    return { parent: title, before: null, kind: "title" };
  }

  function domainLineFor(anchor) {
    const inside = engine.domainLineQuery ? anchor.querySelector(engine.domainLineQuery) : null;
    return inside ?? findNearDomainLine(anchor);
  }

  // Some engines put the domain line next to the title link rather than in
  // it (Bing, DuckDuckGo, Yandex). Walk up to the result that holds this one
  // title link and look there; stop as soon as an ancestor holds a second
  // title link, because then the line could belong to another result.
  function findNearDomainLine(anchor) {
    if (!engine.nearDomainLineQuery) return null;
    let el = anchor.parentElement;
    for (let depth = 0; el && depth < RESULT_BLOCK_MAX_DEPTH; depth += 1) {
      if (el.matches(ROOTS_QUERY) || titleLinksIn(el).size > 1) return null;
      const line = el.querySelector(engine.nearDomainLineQuery);
      if (line) return line;
      el = el.parentElement;
    }
    return null;
  }

  function titleLinksIn(el) {
    const links = new Set();
    for (const node of el.querySelectorAll(TITLE_LINK_QUERY)) {
      const link = node.closest("a[href]");
      if (link) links.add(link);
    }
    return links;
  }

  // Sitelinks without their own title: badge them only when they point to a
  // different origin than the result they belong to. Same-origin sitelinks
  // would just repeat the icon that is already on the main result.
  function isExternalSitelink(anchor, target) {
    if (!anchor.textContent.trim()) return false;
    const block = findResultBlock(anchor);
    if (!block) return false;
    const primaryOrigins = new Set();
    for (const link of titleLinksIn(block)) {
      const primary = resolveTarget(link, { isTitle: true });
      if (primary) primaryOrigins.add(primary.origin);
    }
    return primaryOrigins.size > 0 && !primaryOrigins.has(target.origin);
  }

  // The closest ancestor that contains a titled result link, as long as it
  // is not one of the big containers (that would mean "not in a result").
  function findResultBlock(anchor) {
    let el = anchor.parentElement;
    for (let depth = 0; el && depth < RESULT_BLOCK_MAX_DEPTH; depth += 1) {
      if (el.matches(ROOTS_QUERY)) return null;
      if (el.querySelector(TITLE_LINK_QUERY)) return el;
      el = el.parentElement;
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // Link → real target URL
  // -------------------------------------------------------------------------

  function resolveTarget(anchor, { isTitle = false } = {}) {
    if (!anchor) return null;
    const href = toUrl(anchor.getAttribute("href"));
    const direct = unwrapUrl(href);
    if (direct) return toTarget(direct);

    // Engine-specific places that hold the URL when the href doesn't.
    // Harmless when the attribute is not there.
    for (const read of engine.targetFallbacks ?? []) {
      const fallback = unwrapUrl(toUrl(read(anchor)));
      if (fallback) return toTarget(fallback);
    }

    // An opaque redirect on a result title: trust the domain the engine
    // shows the user. Only for titles, so engine UI links are never badged.
    if (isTitle && href && engine.isOpaqueRedirect?.(href)) {
      const shown = displayedUrl(anchor);
      if (shown) return toTarget(shown);
    }
    return null;
  }

  // The real destination of a link. Links to the engine itself are only
  // followed when they are one of its known redirects (the real URL is in
  // the query or path); anything else on the engine's host is not a result.
  function unwrapUrl(url) {
    for (let hops = 0; url && hops < 3 && isSkippedHost(url.hostname); hops += 1) {
      url = toUrl(engine.unwrap?.(url));
    }
    if (!url || (url.protocol !== "https:" && url.protocol !== "http:") || !url.hostname) return null;
    return isSkippedHost(url.hostname) ? null : url;
  }

  // "https://en.wikipedia.org › wiki › …" or "example.com/path" → https://host/
  function displayedUrl(anchor) {
    const text = domainLineFor(anchor)?.textContent.trim() ?? "";
    const match = text.match(/^(https?:\/\/)?([^\s/›»>]+)/i);
    if (!match || !match[2].includes(".")) return null;
    return unwrapUrl(toUrl(`${match[1] ?? "https://"}${match[2]}/`));
  }

  function firstHttpParam(url, names) {
    return names.map((name) => url.searchParams.get(name)).find((v) => /^https?:\/\//i.test(v ?? "")) ?? null;
  }

  // Bing's `u` parameter: "a1" + base64url(URL). Some ad links carry the
  // plain or base64 URL without the prefix.
  function decodeBingTarget(value) {
    if (!value) return null;
    if (/^https?:\/\//i.test(value)) return value;
    try {
      const base64 = (value.startsWith("a1") ? value.slice(2) : value).replace(/-/g, "+").replace(/_/g, "/");
      const binary = atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "="));
      const text = new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
      return /^https?:\/\//i.test(text) ? text : null;
    } catch {
      return null;
    }
  }

  function safeDecode(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return null;
    }
  }

  function splitSelectors(query) {
    return query ? query.split(",").map((s) => s.trim()).filter(Boolean) : [];
  }

  function toUrl(value) {
    if (!value) return null;
    try {
      // Relative hrefs ("/url?…", "//duckduckgo.com/l/?…", "#") resolve
      // against the search page; javascript: and other schemes are rejected
      // by the caller.
      return new URL(value, location.href);
    } catch {
      return null;
    }
  }

  function toTarget(url) {
    return { origin: url.origin, domain: url.hostname, protocol: url.protocol, port: url.port };
  }

  function isSkippedHost(hostname) {
    return engine.skipHosts.some((re) => re.test(hostname));
  }

  // -------------------------------------------------------------------------
  // Badges
  // -------------------------------------------------------------------------

  function attachBadge(anchor, target, slot) {
    anchor.setAttribute(ATTR, "badge");
    originTargets.set(target.origin, target);

    const badge = document.createElement("span");
    badge.className = BADGE_CLASS;
    badge.dataset.origin = target.origin;
    badge.dataset.slot = slot.kind;
    badge.setAttribute("role", "button");
    badge.setAttribute("tabindex", "0");
    badge.setAttribute("draggable", "false");
    slot.parent.insertBefore(badge, slot.before);

    const known = originStates.get(target.origin);
    renderBadge(badge, known ?? { status: "checking" });
    if (!known && !pending.has(target.origin)) requestStatus(target);
    return badge;
  }

  function badgesFor(origin) {
    return [...document.querySelectorAll(`.${BADGE_CLASS}`)].filter((b) => b.dataset.origin === origin);
  }

  function renderBadge(badge, state) {
    const status = ICONS[state.status] ? state.status : "unknown";
    if (badge.dataset.status !== status) {
      badge.dataset.status = status;
      badge.classList.remove(...Object.keys(ICONS).map((s) => `opensites-${s}`));
      badge.classList.add(`opensites-${status}`);
      badge.replaceChildren(buildIcon(status));
    }
    const host = displayHost(originTargets.get(badge.dataset.origin));
    const label = [host, STATUS_TEXT[status], state.reason].filter(Boolean).join(": ");
    badge.setAttribute("aria-label", `${label}. Click to check again.`);
    if (tooltipBadge === badge) fillTooltip(badge);
  }

  function setOriginState(origin, state) {
    if (state.status !== "checking") originStates.set(origin, state);
    for (const badge of badgesFor(origin)) renderBadge(badge, state);
    scheduleStats();
  }

  function buildIcon(status) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    for (const [tag, attrs] of ICONS[status]) {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, String(value));
      svg.append(node);
    }
    return svg;
  }

  function removeAllBadges() {
    hideTooltip();
    for (const badge of document.querySelectorAll(`.${BADGE_CLASS}`)) badge.remove();
    for (const anchor of document.querySelectorAll(`[${ATTR}]`)) anchor.removeAttribute(ATTR);
    processed = new WeakMap();
    document.documentElement.classList.remove(DARK_CLASS);
  }

  // Search engines have their own dark themes that are independent of the
  // OS setting, so look at the page's actual background colour.
  function updateTheme() {
    document.documentElement.classList.toggle(DARK_CLASS, isDarkPage());
  }

  function isDarkPage() {
    for (const el of [document.body, document.documentElement]) {
      if (!el) continue;
      const m = getComputedStyle(el).backgroundColor.match(/[\d.]+/g);
      if (!m || m.length < 3) continue;
      const [r, g, b, a = 1] = m.map(Number);
      if (a < 0.5) continue;
      return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 < 0.45;
    }
    return matchMedia("(prefers-color-scheme: dark)").matches;
  }

  // -------------------------------------------------------------------------
  // Talking to the background worker
  // -------------------------------------------------------------------------

  async function requestStatus(target, { force = false, quiet = false } = {}) {
    const { origin } = target;
    const token = {};
    pending.set(origin, token);
    if (!quiet) setOriginState(origin, { status: "checking" });
    const isCurrent = () => pending.get(origin) === token && active;

    const safety = setTimeout(() => {
      if (!isCurrent()) return;
      pending.delete(origin);
      setOriginState(origin, { status: "unknown", reason: "no answer from the extension, click to retry" });
    }, RESPONSE_SAFETY_MS);

    try {
      // Only the origin is sent: the path of the result is not needed.
      const result = await sendToWorker({ type: force ? "recheck" : "check", url: `${origin}/` });
      if (isCurrent()) setOriginState(origin, result);
    } catch {
      if (isCurrent()) {
        setOriginState(origin, { status: "unknown", reason: "the extension did not respond, click to retry" });
      }
    } finally {
      clearTimeout(safety);
      if (pending.get(origin) === token) pending.delete(origin);
    }
  }

  async function sendToWorker(message) {
    for (let attempt = 0; ; attempt += 1) {
      if (!isContextAlive()) throw new Error("extension context invalidated");
      let response;
      try {
        response = await chrome.runtime.sendMessage(message);
      } catch (err) {
        // Thrown when the worker was stopped mid-request ("message port
        // closed") or is still starting up. Both are worth a retry.
        if (!isContextAlive()) {
          shutdown();
          throw err;
        }
        if (attempt >= MESSAGE_RETRY_DELAYS_MS.length) throw err;
        await sleep(MESSAGE_RETRY_DELAYS_MS[attempt]);
        continue;
      }
      if (!response || response.error) throw new Error(response?.error ?? "empty response");
      return response;
    }
  }

  // After the extension is reloaded or updated, this old copy of the script
  // keeps running but can no longer reach the extension.
  function isContextAlive() {
    try {
      return Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  }

  function shutdown() {
    if (contextGone) return;
    contextGone = true;
    try {
      deactivate();
      removeAllBadges();
      tooltip?.remove();
    } catch {
      // Nothing else to do.
    }
  }

  function recheck(origin) {
    const target = originTargets.get(origin);
    if (target) requestStatus(target, { force: true });
  }

  function recheckAll({ force = true, quiet = false } = {}) {
    for (const target of originTargets.values()) {
      if (badgesFor(target.origin).length > 0) requestStatus(target, { force, quiet });
    }
  }

  // -------------------------------------------------------------------------
  // Stats (popup counter + toolbar badge)
  // -------------------------------------------------------------------------

  function computeStats() {
    const stats = { checked: 0, open: 0, slow: 0, blocked: 0, checking: 0, unknown: 0 };
    const seen = new Set();
    for (const badge of document.querySelectorAll(`.${BADGE_CLASS}`)) {
      const { origin, status } = badge.dataset;
      if (seen.has(origin)) continue;
      seen.add(origin);
      if (status === "ok" || status === "slow") {
        stats.checked += 1;
        stats.open += 1;
        if (status === "slow") stats.slow += 1;
      } else if (status === "blocked") {
        stats.checked += 1;
        stats.blocked += 1;
      } else if (status === "unknown") {
        stats.unknown += 1;
      } else {
        stats.checking += 1;
      }
    }
    return stats;
  }

  function scheduleStats() {
    if (statsTimer) return;
    statsTimer = setTimeout(
      guard(() => {
        statsTimer = 0;
        const stats = computeStats();
        const json = JSON.stringify(stats);
        if (json === lastStatsJson || !isContextAlive()) return;
        lastStatsJson = json;
        chrome.runtime.sendMessage({ type: "stats", stats }).catch(() => {});
      }),
      STATS_DEBOUNCE_MS,
    );
  }

  // -------------------------------------------------------------------------
  // Tooltip
  // -------------------------------------------------------------------------

  function ensureTooltip() {
    if (!tooltip || !tooltip.isConnected) {
      tooltip = document.createElement("div");
      tooltip.className = TOOLTIP_CLASS;
      tooltip.setAttribute("role", "tooltip");
      document.body.append(tooltip);
    }
    return tooltip;
  }

  function showTooltip(badge) {
    tooltipBadge = badge;
    fillTooltip(badge);
    tooltip.classList.add("opensites-visible");
  }

  function hideTooltip() {
    tooltipBadge = null;
    tooltip?.classList.remove("opensites-visible");
  }

  function fillTooltip(badge) {
    const tip = ensureTooltip();
    const { origin, status } = badge.dataset;
    const target = originTargets.get(origin);
    const state = status === "checking" ? { status } : (originStates.get(origin) ?? { status });

    const head = el("div", "opensites-tt-host", displayHost(target));
    if (target?.protocol === "http:") head.append(el("span", "opensites-tt-tag", "http"));

    const facts = [STATUS_TEXT[status] ?? STATUS_TEXT.unknown];
    if (typeof state.ms === "number" && status !== "checking") facts.push(`${state.ms} ms`);
    // For a block-page redirect the status belongs to the ISP's page, not the site.
    if (state.httpStatus && (status === "ok" || status === "slow")) facts.push(`HTTP ${state.httpStatus}`);
    const statusRow = el("div", `opensites-tt-status opensites-tt-${status}`);
    statusRow.append(el("span", "opensites-tt-dot"), el("span", "", facts.join(" · ")));

    const lines = [head, statusRow];
    if (state.reason && status !== "ok") lines.push(el("div", "opensites-tt-reason", capitalize(state.reason)));
    if (state.finalHost && status !== "blocked") {
      lines.push(el("div", "opensites-tt-muted", `Redirects to ${state.finalHost}`));
    }
    if (state.checkedAt && status !== "checking") {
      const when = `Checked ${timeAgo(state.checkedAt)}${state.cached ? " (cached)" : ""}`;
      lines.push(el("div", "opensites-tt-muted", when));
    }
    lines.push(el("div", "opensites-tt-hint", status === "checking" ? "Sending a HEAD request…" : "Click the icon to check again"));

    tip.replaceChildren(...lines);
    positionTooltip(badge);
  }

  function positionTooltip(badge) {
    const margin = 8;
    const rect = badge.getBoundingClientRect();
    const width = tooltip.offsetWidth;
    const height = tooltip.offsetHeight;
    const left = Math.min(
      Math.max(margin, rect.left + rect.width / 2 - width / 2),
      Math.max(margin, window.innerWidth - width - margin),
    );
    let top = rect.bottom + margin;
    if (top + height > window.innerHeight - margin) top = rect.top - height - margin;
    tooltip.style.left = `${Math.round(left)}px`;
    tooltip.style.top = `${Math.round(Math.max(margin, top))}px`;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  // -------------------------------------------------------------------------
  // Events (delegated and in the capture phase, so we run before the
  // engine's own link handlers and can stop them)
  // -------------------------------------------------------------------------

  function badgeFromEvent(event) {
    const node = event.target;
    return node instanceof Element ? node.closest(`.${BADGE_CLASS}`) : null;
  }

  // A click on the icon must re-check the site, never open the result.
  function swallow(event) {
    if (!badgeFromEvent(event)) return false;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();
    return true;
  }

  function onClick(event) {
    const badge = badgeFromEvent(event);
    if (!swallow(event) || event.button !== 0) return;
    recheck(badge.dataset.origin);
  }

  function onKeyDown(event) {
    const badge = badgeFromEvent(event);
    if (!badge || (event.key !== "Enter" && event.key !== " ")) return;
    swallow(event);
    recheck(badge.dataset.origin);
  }

  function onPointerOver(event) {
    const badge = badgeFromEvent(event);
    if (badge && badge !== tooltipBadge) showTooltip(badge);
  }

  function onPointerOut(event) {
    if (!tooltipBadge) return;
    const to = event.relatedTarget;
    if (!(to instanceof Node) || !tooltipBadge.contains(to)) hideTooltip();
  }

  // Keep the tooltip attached while the page scrolls under a hovered icon.
  function onScroll() {
    if (!tooltipBadge) return;
    if (tooltipBadge.isConnected && tooltipBadge.matches(":hover, :focus")) positionTooltip(tooltipBadge);
    else hideTooltip();
  }

  function onFocusIn(event) {
    const badge = badgeFromEvent(event);
    if (badge) showTooltip(badge);
  }

  function isOwnMutation(mutation) {
    const target = mutation.target;
    if (target instanceof Element && target.closest(`.${BADGE_CLASS}, .${TOOLTIP_CLASS}`)) return true;
    const nodes = [...mutation.addedNodes, ...mutation.removedNodes];
    return (
      nodes.length > 0 &&
      nodes.every((n) => n instanceof Element && (n.classList.contains(BADGE_CLASS) || n.classList.contains(TOOLTIP_CLASS)))
    );
  }

  function onStorageChanged(changes, area) {
    if (area !== "sync") return;
    if ("enabled" in changes) {
      settings.enabled = changes.enabled.newValue !== false;
      evaluatePage();
    }
    // These change how results are classified, and the worker classifies on
    // every read, so asking again (from cache, no network) is enough.
    const reclassify = ["showSlow", "slowSec", "blockPageHosts", "ttlOkMin", "ttlBlockedMin"];
    if (active && reclassify.some((key) => key in changes)) recheckAll({ force: false, quiet: true });
  }

  function onRuntimeMessage(message, _sender, sendResponse) {
    if (message?.type === "getStats") {
      sendResponse({ active, webSearch: isWebSearchPage(), enabled: settings.enabled, stats: computeStats() });
    } else if (message?.type === "recheckAll") {
      if (active) recheckAll({ force: true });
      sendResponse({ ok: true });
    }
    return false;
  }

  // Back/forward cache: the page (and this script) is restored frozen, and
  // settings may have changed meanwhile.
  async function onPageShow(event) {
    if (!event.persisted) return;
    await loadSettings();
    lastHref = location.href;
    evaluatePage();
    if (active) {
      for (const target of originTargets.values()) {
        if (originStates.get(target.origin)?.status === "unknown") requestStatus(target);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  // Wraps a callback so it can never throw into the page.
  function guard(fn) {
    return (...args) => {
      try {
        const result = fn(...args);
        if (result && typeof result.catch === "function") result.catch(() => {});
        return result;
      } catch {
        return undefined;
      }
    };
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function capitalize(text) {
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  function timeAgo(timestamp) {
    const sec = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
    if (sec < 10) return "just now";
    if (sec < 60) return `${sec} s ago`;
    const min = Math.round(sec / 60);
    return min < 60 ? `${min} min ago` : `${Math.round(min / 60)} h ago`;
  }

  // Shows internationalized domains readably: "пример.рф (xn--e1afmkfd.xn--p1ai)".
  function displayHost(target) {
    if (!target) return "";
    const ascii = target.domain;
    const unicode = ascii
      .split(".")
      .map((label) => {
        if (!label.startsWith("xn--")) return label;
        try {
          return punycodeDecode(label.slice(4));
        } catch {
          return label;
        }
      })
      .join(".");
    const port = target.port ? `:${target.port}` : "";
    return unicode === ascii ? `${ascii}${port}` : `${unicode}${port} (${ascii})`;
  }

  // RFC 3492 Punycode decoder (the browser exposes no toUnicode API).
  function punycodeDecode(input) {
    const BASE = 36;
    const T_MIN = 1;
    const T_MAX = 26;
    const SKEW = 38;
    const DAMP = 700;
    const digitOf = (code) => {
      if (code >= 48 && code <= 57) return code - 22; // 0-9 → 26-35
      if (code >= 65 && code <= 90) return code - 65; // A-Z → 0-25
      if (code >= 97 && code <= 122) return code - 97; // a-z → 0-25
      return BASE;
    };
    const adapt = (delta, points, first) => {
      let d = first ? Math.floor(delta / DAMP) : delta >> 1;
      d += Math.floor(d / points);
      let k = 0;
      while (d > ((BASE - T_MIN) * T_MAX) >> 1) {
        d = Math.floor(d / (BASE - T_MIN));
        k += BASE;
      }
      return k + Math.floor(((BASE - T_MIN + 1) * d) / (d + SKEW));
    };

    const output = [];
    const basicEnd = Math.max(0, input.lastIndexOf("-"));
    for (let j = 0; j < basicEnd; j += 1) output.push(input.charCodeAt(j));

    let n = 128;
    let bias = 72;
    let i = 0;
    for (let index = basicEnd > 0 ? basicEnd + 1 : 0; index < input.length; ) {
      const oldI = i;
      for (let w = 1, k = BASE; ; k += BASE) {
        if (index >= input.length) throw new RangeError("invalid punycode");
        const digit = digitOf(input.charCodeAt(index++));
        if (digit >= BASE) throw new RangeError("invalid punycode");
        i += digit * w;
        const t = k <= bias ? T_MIN : k >= bias + T_MAX ? T_MAX : k - bias;
        if (digit < t) break;
        w *= BASE - t;
      }
      const length = output.length + 1;
      bias = adapt(i - oldI, length, oldI === 0);
      n += Math.floor(i / length);
      i %= length;
      output.splice(i, 0, n);
      i += 1;
    }
    return String.fromCodePoint(...output);
  }

  async function loadSettings() {
    try {
      const stored = await chrome.storage.sync.get({ enabled: true });
      settings.enabled = stored.enabled !== false;
    } catch {
      // Storage unavailable: keep the default (enabled).
    }
  }

  // -------------------------------------------------------------------------
  // Start
  // -------------------------------------------------------------------------

  async function start() {
    window.addEventListener("click", guard(onClick), true);
    window.addEventListener("auxclick", guard(swallow), true);
    window.addEventListener("dblclick", guard(swallow), true);
    window.addEventListener("mousedown", guard(swallow), true);
    window.addEventListener("mouseup", guard(swallow), true);
    window.addEventListener("dragstart", guard(swallow), true);
    window.addEventListener("keydown", guard(onKeyDown), true);
    window.addEventListener("pointerover", guard(onPointerOver), true);
    window.addEventListener("pointerout", guard(onPointerOut), true);
    window.addEventListener("focusin", guard(onFocusIn), true);
    window.addEventListener("focusout", guard(hideTooltip), true);
    window.addEventListener("scroll", guard(onScroll), { capture: true, passive: true });
    window.addEventListener("popstate", guard(checkUrlChange));
    window.addEventListener("pageshow", guard(onPageShow));
    window.navigation?.addEventListener?.("navigatesuccess", guard(checkUrlChange));
    // Fallback for pushState-based updates the events above don't report.
    setInterval(guard(checkUrlChange), URL_POLL_MS);

    chrome.storage.onChanged.addListener(guard(onStorageChanged));
    chrome.runtime.onMessage.addListener(guard(onRuntimeMessage));

    await loadSettings();
    evaluatePage();
  }

  guard(start)();
})();
