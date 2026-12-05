// Playwise site adapter: YouTube (watch pages, Shorts, embeds).
// All YouTube selectors live in this file. Each lookup has fallbacks, and
// core.js catches anything that throws, so a YouTube redesign degrades to
// "no channel memory / no ad detection" instead of breaking speed control.
(() => {
  'use strict';
  const C = globalThis.__playwise;
  if (!C) return;

  const HOSTS = ['youtube.com', 'youtube-nocookie.com'];

  // Channel links, most specific first. Handles look like /@name; older
  // channels use /channel/UC… or /c/name.
  const WATCH_CHANNEL = [
    'ytd-watch-metadata ytd-channel-name a[href]',
    'ytd-watch-metadata #owner a[href^="/@"]',
    '#owner #channel-name a[href]',
    'ytd-video-owner-renderer a[href^="/@"]',
    'ytd-video-owner-renderer a[href^="/channel/"]',
  ];
  const SHORTS_CHANNEL = [
    'ytd-reel-video-renderer[is-active] ytd-channel-name a[href]',
    'ytd-reel-video-renderer[is-active] a[href^="/@"]',
    'ytd-shorts [is-active] a[href^="/@"]',
    'ytd-reel-player-overlay-renderer a[href^="/@"]',
  ];
  // Microdata on the watch page, and the embed player's title bar.
  const META_CHANNEL = ['span[itemprop="author"] link[itemprop="url"]', 'link[itemprop="url"][href*="/@"]', '.ytp-title-channel-name[href]', 'a.ytp-title-channel-logo[href]'];

  function channelFromHref(href) {
    if (!href) return null;
    let path;
    try {
      path = new URL(href, location.origin).pathname;
    } catch {
      return null;
    }
    const handle = path.match(/^\/(@[^/]+)/);
    if (handle) return decodeURIComponent(handle[1]).toLowerCase();
    const id = path.match(/^\/(channel\/[^/]+|c\/[^/]+|user\/[^/]+)/);
    return id ? id[1] : null;
  }

  function firstChannel(selectors) {
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        const ch = channelFromHref(el.getAttribute('href'));
        if (ch) return ch;
      }
    }
    return null;
  }

  function playerOf(media) {
    return media?.closest?.('.html5-video-player') || document.getElementById('movie_player');
  }

  C.registerSite({
    name: 'youtube',
    match: (host) => HOSTS.some((h) => host === h || host.endsWith(`.${h}`)),
    hasAds: true,
    ownsMediaSession: true,
    supportsResume: false, // YouTube resumes videos itself

    /** Channel handle ("@mkbhd") of the video playing in this page, or null. */
    channel() {
      const path = location.pathname;
      if (path.startsWith('/shorts/')) return firstChannel(SHORTS_CHANNEL) || firstChannel(META_CHANNEL);
      if (path.startsWith('/watch') || path.startsWith('/live/')) return firstChannel(WATCH_CHANNEL) || firstChannel(META_CHANNEL);
      if (path.startsWith('/embed/')) return firstChannel(META_CHANNEL);
      const own = path.match(/^\/(@[^/]+)/); // a channel page with a trailer
      return own ? own[1].toLowerCase() : null;
    },

    /** True while an ad plays in the player that owns `media`. */
    isAd(media) {
      const player = playerOf(media);
      if (!player) return false;
      return player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting');
    },

    isLive(media) {
      if (media.duration === Infinity) return true;
      const player = playerOf(media);
      // The live badge is shown (not disabled) only on live streams.
      const badge = player?.querySelector('.ytp-live-badge');
      return !!badge && !badge.hasAttribute('disabled') && getComputedStyle(badge).display !== 'none';
    },

    fullscreenTarget(media) {
      return playerOf(media);
    },

    onNavigate(callback) {
      C.on(window, 'yt-navigate-finish', () => callback(location.href));
    },
  });
})();
