// Per-user request limit. Almost every API call costs one or more Salesforce API requests, and the
// org's daily API allowance is shared by everyone working in Salesforce, so one runaway client (a
// script, or a page stuck in a loop) must not be able to spend it. A normal page load is ~5 calls.

const WINDOW_MS = 60 * 1000;
export const PER_MINUTE = Number(process.env.RATE_LIMIT_PER_MINUTE) || 120;
export const PER_HOUR = Number(process.env.RATE_LIMIT_PER_HOUR) || 1500;

const minute = new Map(); // key → { start, n }
const hour = new Map();

function hit(map, key, windowMs, now) {
  let w = map.get(key);
  if (!w || now - w.start >= windowMs) { w = { start: now, n: 0 }; map.set(key, w); }
  w.n += 1;
  return w;
}

// → null when allowed, else the number of seconds until the caller may try again.
export function limited(key, now = Date.now()) {
  const m = hit(minute, key, WINDOW_MS, now);
  const h = hit(hour, key, 60 * WINDOW_MS, now);
  if (m.n > PER_MINUTE) return Math.ceil((m.start + WINDOW_MS - now) / 1000);
  if (h.n > PER_HOUR) return Math.ceil((h.start + 60 * WINDOW_MS - now) / 1000);
  return null;
}

// Old windows are dropped so the maps hold only people active in the last hour.
setInterval(() => {
  const now = Date.now();
  for (const [k, w] of minute) if (now - w.start >= WINDOW_MS) minute.delete(k);
  for (const [k, w] of hour) if (now - w.start >= 60 * WINDOW_MS) hour.delete(k);
}, WINDOW_MS).unref();
