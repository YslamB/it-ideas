// Playwise site adapter: Netflix.
// Setting `currentTime` directly crashes the Netflix player (error M7375),
// so seeking, frame stepping and resume are off. Speed still works.
(() => {
  'use strict';
  const C = globalThis.__playwise;
  if (!C) return;

  C.registerSite({
    name: 'netflix',
    match: (host) => host === 'netflix.com' || host.endsWith('.netflix.com'),
    canSeek: () => false,
    canFrameStep: () => false,
    supportsResume: false,
    ownsMediaSession: true,
  });
})();
