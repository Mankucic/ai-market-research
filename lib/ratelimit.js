// lib/ratelimit.js
// In-memory rate limiting for a public demo endpoint. Tighter than the other
// two demos in this portfolio (ai-contact-finder, ai-price-extractor) because
// one research run drives a multi-step agentic loop — up to ~9 tool calls and
// several Claude turns per request, so it's the most expensive of the three
// to leave open to the public.
//
// Known limitation: state lives in the function instance's memory, so it
// resets on cold start and isn't shared across concurrent instances under
// load. Acceptable for a low-traffic portfolio demo; swap in a shared store
// (e.g. Upstash Redis's free tier) behind the same two functions if it ever
// needs to be bulletproof.

const PER_IP_LIMIT = 3;
const PER_IP_WINDOW_MS = 24 * 60 * 60 * 1000; // 24h
const GLOBAL_DAILY_LIMIT = 40;

const ipHits = new Map();
let globalDay = null;
let globalCount = 0;

function today() {
  return new Date().toISOString().slice(0, 10);
}

export function checkRateLimit(ip) {
  const day = today();
  if (day !== globalDay) { globalDay = day; globalCount = 0; }

  if (globalCount >= GLOBAL_DAILY_LIMIT) {
    return { allowed: false, reason: 'This demo has hit its shared daily request cap — please try again tomorrow.' };
  }

  const now = Date.now();
  const entry = ipHits.get(ip);
  if (!entry || now > entry.resetAt) {
    ipHits.set(ip, { count: 1, resetAt: now + PER_IP_WINDOW_MS });
  } else {
    if (entry.count >= PER_IP_LIMIT) {
      return { allowed: false, reason: `Rate limit reached (${PER_IP_LIMIT} research runs/24h per visitor on this demo — each run is a multi-step agentic loop, so it's capped tighter than the other demos). Clone the repo to run it with your own keys.` };
    }
    entry.count += 1;
  }

  globalCount += 1;
  return { allowed: true };
}

export function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}
