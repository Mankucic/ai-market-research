// lib/helpers.js — small shared utilities used by the research tools.

export function domainFromUrl(u) {
  try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return null; }
}

// Headers for Jina Reader (r.jina.ai) calls. Attaches a Bearer key when
// JINA_API_KEY is present (raises the rate limit / reliability); otherwise
// falls back to keyless — the Reader endpoint still works without a key at
// roughly 20 requests/min.
export function jinaReaderHeaders() {
  const h = { Accept: 'text/plain', 'X-Return-Format': 'markdown' };
  const key = process.env.JINA_API_KEY?.trim();
  if (key) h.Authorization = `Bearer ${key}`;
  return h;
}

// Pull the first profile link per social network out of a page's markdown.
// Ignores share/intent links (e.g. facebook.com/sharer, x.com/intent/tweet).
export function extractSocials(text) {
  const urls = String(text || '').match(/https?:\/\/[^\s"')<>\]]+/g) || [];
  const isShare = (u) => /\/(?:share|sharer|intent|dialog|tweet|home)\b|share_channel|[?&]url=|sharer\.php|share\.php/i.test(u);
  const defs = [
    { network: 'instagram', host: /(?:^|\.)instagram\.com$/i },
    { network: 'tiktok', host: /(?:^|\.)tiktok\.com$/i },
    { network: 'twitter', host: /(?:^|\.)(?:x|twitter)\.com$/i },
    { network: 'linkedin', host: /(?:^|\.)linkedin\.com$/i, path: /\/company\//i },
    { network: 'facebook', host: /(?:^|\.)facebook\.com$/i },
    { network: 'youtube', host: /(?:^|\.)youtube\.com$/i }
  ];
  const found = {};
  for (const raw of urls) {
    const u = raw.replace(/[).,]+$/, '');
    if (isShare(u)) continue;
    let parsed; try { parsed = new URL(u); } catch { continue; }
    for (const d of defs) {
      if (found[d.network]) continue;
      if (!d.host.test(parsed.hostname)) continue;
      if (d.path && !d.path.test(parsed.pathname)) continue;
      found[d.network] = u;
    }
  }
  return Object.entries(found).map(([network, url]) => ({ network, url }));
}

// Translate a pytrends-style timeframe (e.g. "today 12-m", "now 7-d") into a
// startTime Date, since google-trends-api takes a Date, not a timeframe string.
export function timeframeToStartTime(tf) {
  const now = new Date();
  const start = new Date(now);
  const m = String(tf || '').match(/(\d+)-([dwmyH])/);
  if (!m) { start.setMonth(start.getMonth() - 12); return start; } // default: today 12-m
  const n = parseInt(m[1], 10);
  switch (m[2]) {
    case 'd': start.setDate(start.getDate() - n); break;
    case 'w': start.setDate(start.getDate() - n * 7); break;
    case 'm': start.setMonth(start.getMonth() - n); break;
    case 'y': start.setFullYear(start.getFullYear() - n); break;
    case 'H': start.setHours(start.getHours() - n); break;
    default: start.setMonth(start.getMonth() - 12);
  }
  return start;
}
