import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createLimiter, requestJson, parseRetryAfter, TasklaneError } from '../tasklane/providers/common.js';
import { mockFetch } from './helpers.mjs';

/**
 * A fake clock: sleep() advances time without really waiting and records
 * each wait. It yields first, so work already scheduled sees the old time.
 */
function fakeClock(start = 1_000_000) {
  let time = start;
  const waits = [];
  return {
    now: () => time,
    sleep: async (ms) => {
      waits.push(ms);
      await new Promise((resolve) => setImmediate(resolve));
      time += ms;
    },
    waits,
  };
}

const classify = (res) => new TasklaneError('badInput', `status ${res.status}`);

test('parseRetryAfter reads seconds and HTTP dates', () => {
  assert.equal(parseRetryAfter('2'), 2000);
  assert.equal(parseRetryAfter('Thu, 03 Dec 2026 12:00:10 GMT', Date.parse('Thu, 03 Dec 2026 12:00:00 GMT')), 10_000);
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter('soon'), null);
});

test('a 429 pauses the queue for Retry-After, then the request is retried', async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ concurrency: 1, now: clock.now, sleep: clock.sleep });
  const fetch = mockFetch([{ url: 'https://api.example/x', reply: [{ status: 429, headers: { 'retry-after': '3' } }, { body: { ok: true } }] }]);
  try {
    const started = clock.now();
    const body = await requestJson({ url: 'https://api.example/x', label: 'Test', limiter, classify });
    assert.deepEqual(body, { ok: true });
    assert.equal(fetch.calls.length, 2);
    assert.ok(clock.now() - started >= 3000, 'waited at least Retry-After before retrying');
  } finally {
    fetch.restore();
  }
});

test('the pause after a 429 holds every queued request, not just the one that got it', async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ concurrency: 1, now: clock.now, sleep: clock.sleep });
  const times = [];
  const fetch = mockFetch([
    { url: /\/first$/, reply: [{ status: 429, headers: { 'retry-after': '5' } }, { body: {} }] },
    { url: /\/second$/, reply: () => (times.push(clock.now()), { body: {} }) },
  ]);
  try {
    const t0 = clock.now();
    // Both queued at once: "second" never got a 429 but still waits for the pause.
    await Promise.all([
      requestJson({ url: 'https://api.example/first', label: 'Test', limiter, classify }),
      requestJson({ url: 'https://api.example/second', label: 'Test', limiter, classify }),
    ]);
    assert.equal(times.length, 1);
    assert.ok(times[0] - t0 >= 5000, `second started ${times[0] - t0} ms after the 429`);
  } finally {
    fetch.restore();
  }
});

test('a long Retry-After becomes a back-off: RATE_LIMITED with retryAt, no waiting inside the worker', async () => {
  const clock = fakeClock(Date.parse('2026-12-04T10:00:00Z'));
  const limiter = createLimiter({ now: clock.now, sleep: clock.sleep });
  const fetch = mockFetch([{ url: '/x', reply: { status: 429, headers: { 'retry-after': '120' } } }]);
  try {
    await assert.rejects(requestJson({ url: 'https://api.example/x', label: 'Notion', limiter, classify }), (err) => {
      return err.kind === 'rateLimited' && err.retryAt === '2026-12-04T10:02:00.000Z' && /Notion is rate-limiting/.test(err.message);
    });
    assert.equal(fetch.calls.length, 1);
    assert.deepEqual(clock.waits, []);
  } finally {
    fetch.restore();
  }
});

test('min interval spaces out request starts (Notion: about 3 per second)', async () => {
  const clock = fakeClock();
  const limiter = createLimiter({ concurrency: 3, minIntervalMs: 340, now: clock.now, sleep: clock.sleep });
  const starts = [];
  await Promise.all([1, 2, 3, 4].map(() => limiter.run(async () => starts.push(clock.now()))));
  const gaps = starts.slice(1).map((t, i) => t - starts[i]);
  assert.deepEqual(gaps, [340, 340, 340]);
});

test('concurrency is capped', async () => {
  const limiter = createLimiter({ concurrency: 2 });
  let active = 0;
  let peak = 0;
  await Promise.all(
    Array.from({ length: 6 }, () =>
      limiter.run(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
      }),
    ),
  );
  assert.equal(peak, 2);
});

test('other errors go to the provider classifier; network failures say what to do', async () => {
  const limiter = createLimiter();
  let fetch = mockFetch([{ url: '/x', reply: { status: 401, body: {} } }]);
  try {
    await assert.rejects(requestJson({ url: 'https://api.example/x', label: 'Jira', limiter, classify }), /status 401/);
  } finally {
    fetch.restore();
  }
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };
  try {
    await assert.rejects(requestJson({ url: 'https://api.example/x', label: 'Jira', limiter, classify }), (err) => {
      return err.kind === 'network' && err.message === "Can't reach Jira. Check your internet connection.";
    });
  } finally {
    globalThis.fetch = original;
  }
});
