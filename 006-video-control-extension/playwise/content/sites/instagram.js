// Playwise site adapter: Instagram.
// Uses only the URL, <video> elements and ARIA roles. Never Instagram's
// generated class names, which change with every deploy.
(() => {
  'use strict';
  const C = globalThis.__playwise;
  if (!C) return;

  /**
   * Which Instagram surface a video belongs to.
   * @returns {'feed'|'reels'|'post'|'stories'}
   */
  function surface(video) {
    const path = location.pathname;
    if (path.startsWith('/stories/')) return 'stories';
    // A post or reel opened from the feed is a modal dialog; the URL changes
    // to /p/… or /reel/… while the feed stays underneath it.
    const inDialog = !!video?.closest?.('[role="dialog"]');
    if (inDialog) return /^\/reels?\//.test(path) ? 'reels' : 'post';
    if (/^\/reels?\//.test(path)) return 'reels';
    if (/^\/p\//.test(path) || /^\/[^/]+\/(p|reel)\//.test(path)) return 'post';
    return 'feed';
  }

  C.registerSite({
    name: 'instagram',
    match: (host) => host === 'instagram.com' || host.endsWith('.instagram.com'),
    surface,

    /** Name of the bar surface switch in settings.bar.instagram. */
    barSurface(video) {
      return surface(video);
    },

    /** Feed videos only get a bar when mostly in view. */
    needsFocusForBar(video) {
      return surface(video) === 'feed';
    },

    /** Only play/pause, volume and the seek line, always visible. */
    minimalBar() {
      return true;
    },

    // The <video> parent is a box the size of the video; fullscreening it keeps
    // our bar visible (fullscreening the <video> itself would hide it).
    fullscreenTarget(video) {
      return video.parentElement;
    },
  });
})();
