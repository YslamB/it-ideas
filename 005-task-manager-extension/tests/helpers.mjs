// Test helpers: recorded JSON fixtures and a fetch mock. No real API calls.

import { readFileSync } from 'node:fs';

/** Loads tests/fixtures/<name>.json (a fresh copy each time). */
export function fixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
}

/**
 * Replaces globalThis.fetch with a router over `routes` and records calls.
 *
 *   mockFetch([
 *     { method: 'POST', url: /\/search\/jql$/, reply: [{ body: page1 }, { body: page2 }] },
 *     { url: '/rest/api/3/myself', reply: { status: 401, body: {} } },
 *   ])
 *
 * `url` is a substring or a RegExp. `reply` is one response, a list used in
 * order (the last one repeats), or a function of the request.
 * @returns {{ calls: Array<{ method: string, url: string, headers: object, body: any }>, restore: () => void }}
 */
export function mockFetch(routes) {
  const original = globalThis.fetch;
  const calls = [];
  const used = new Map();
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const call = { method, url: String(url), headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const route = routes.find(
      (r) => (r.method ?? 'GET') === method && (r.url instanceof RegExp ? r.url.test(call.url) : call.url.includes(r.url)),
    );
    if (!route) throw new Error(`Unexpected request: ${method} ${call.url}`);
    let reply = route.reply;
    if (typeof reply === 'function') reply = reply(call);
    if (Array.isArray(reply)) {
      const n = used.get(route) ?? 0;
      used.set(route, n + 1);
      reply = reply[Math.min(n, reply.length - 1)];
    }
    const { status = 200, body = {}, headers = {} } = reply;
    return new Response(body === null ? null : JSON.stringify(body), { status, headers });
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

/** A Response-like object for classifyError tests. */
export function response(status, headers = {}) {
  return { status, ok: status >= 200 && status < 300, headers: new Headers(headers) };
}
