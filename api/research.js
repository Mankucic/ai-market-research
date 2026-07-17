// api/research.js
// Agentic market-research + competitor-analysis dashboard. Given a topic or
// company, runs a fixed three-section research workflow (market signals,
// competitive landscape, competitor deep dives), narrating progress as it
// goes, and returns a structured dashboard the front end renders as cards.
//
// Extracted from a larger marketing-ops product's research workflow — see
// README.md for what's trimmed. The original assembles dashboards into a
// persistent GitHub-backed store shared across sessions; this standalone
// demo keeps everything in-memory for the lifetime of a single request and
// returns the finished dashboard directly in the response.
import googleTrends from 'google-trends-api';
import { domainFromUrl, jinaReaderHeaders, extractSocials, timeframeToStartTime } from '../lib/helpers.js';
import { checkRateLimit, clientIp } from '../lib/ratelimit.js';

export const config = { maxDuration: 180 };

const SYSTEM_PROMPT = `You are a market-research assistant. When the user asks to research a market, topic, or company (e.g. "research the skincare market", "analyse Notion", "run a market analysis on X"), immediately produce a structured research dashboard. Do NOT ask which parts to run, do NOT ask to name competitors, do NOT ask permission, do NOT plan out loud — just run the full report. The dashboard is the deliverable; never paste the report into chat.

NARRATE PROGRESS: before each step, output one short line in plain language saying what you're doing — e.g. "Looking at the latest news…", "Checking search trends…", "Scanning competitor sites…", "Profiling the top companies…". A few words each, so the user sees it working.

Build the report as three sections. Call create_dashboard ONCE per section as soon as that section's research is done (same slug every time; sections merge by id). NEVER write "Tier" or "Section N" on the dashboard — use the labels below. Slug = kebab-case of the subject, e.g. "skincare-market". Run the sections in order, not all at once.

SECTION 1 — label "Market signals" (id "market-signals", columns 3):
google_trends (geo AU unless the user specifies another country, "today 12-m") + news_search (sort publishedAt, limit 10) + scrape_url on an industry/overview page. Metric cards for market size, trend direction, recent moves, tailwinds/headwinds. Use a sparkline detail for the trends line. Then create_dashboard.

SECTION 2 — label "Competitive landscape" (id "competitive-landscape", columns 2):
scrape_url competitor/category pages + news_search. Identify the top 5 companies by coverage/prominence (note in the card body this ranking is editorial, not market-share data). Call get_company_profiles ONCE with all 5, then emit one "Top companies" card, detail type "companies", expandSpan 3. Add a messaging-angles card. Then create_dashboard.

SECTION 3 — label "Competitor deep dives" (id "competitor-deep-dives", columns 2):
For each top competitor: scrape_url (home/pricing/about) + news_search. One card per competitor with a keyvalue or list detail (positioning, pricing, features, recent news). Then create_dashboard.

To finish inside the time budget: batch the tool calls within a section into one step where you can (e.g. all of a section's scrapes/searches together) rather than one at a time.

COMPANY LENS: If the request is framed around ONE specific company (e.g. "research the market for [Company]", "analyse [Company]"), still produce the SAME full three-section report — do not narrow it to just that company. But make that company visually distinct: put it among the top 5, set "focus": true on its entry in the "companies" card, and set "highlight": true on any card that is primarily about that company (e.g. its deep-dive card). Cover the wider market and the other competitors around it as normal.

DASHBOARD RULES:
- Every card MUST include sources from the { url, domain } fields on tool results (news/scrape/trends all return them). No source → leave the claim off.
- Keep each create_dashboard payload compact — a few cards per section.

FINAL MESSAGE — after the last create_dashboard call returns, reply EXACTLY:
Done! Dashboard ready: **[Title]**
Then one or two sentences of headline findings, max.

RULES: never show raw API output (always synthesise); if a source returns no data, say so rather than skipping silently.`;

const TOOLS = [
  {
    name: 'create_dashboard',
    description: 'Append a section to the research dashboard for this run. Call once per research section with that section\'s cards. Re-running a section id replaces it (idempotent). Every card must carry at least one source.',
    input_schema: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'kebab-case identifier for the dashboard, e.g. "skincare-market"' },
        title: { type: 'string', description: 'Human dashboard title, e.g. "Skincare Market — Overview"' },
        section: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Stable section id, e.g. "market-signals" — re-using it replaces the section' },
            label: { type: 'string', description: 'User-facing section heading, e.g. "Market signals". Never say "Tier".' },
            columns: { type: 'number', description: 'Grid columns: 3 for metric sections, 2 for theme/company sections. Default 3.' },
            cards: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  label: { type: 'string' },
                  value: { type: 'string' },
                  body: { type: ['string', 'null'] },
                  detail: { type: ['object', 'null'], description: 'type is one of text|list|keyvalue|sparkline|companies with matching fields.' },
                  expandSpan: { type: 'number' },
                  highlight: { type: 'boolean' },
                  sources: { type: 'array', description: 'REQUIRED, >=1. Each { url, domain }.', items: { type: 'object', properties: { url: { type: 'string' }, domain: { type: 'string' } } } }
                },
                required: ['label', 'value', 'sources']
              }
            }
          },
          required: ['id', 'label', 'cards']
        }
      },
      required: ['slug', 'title', 'section']
    }
  },
  {
    name: 'get_company_profiles',
    description: 'For the competitive landscape: fetch each company homepage and extract its social profile links (Instagram, TikTok, X/Twitter, LinkedIn, Facebook, YouTube). Returns per-company { name, url, domain, socials }.',
    input_schema: {
      type: 'object',
      properties: {
        companies: { type: 'array', description: 'Up to 5 companies.', items: { type: 'object', properties: { name: { type: 'string' }, url: { type: 'string' } }, required: ['name', 'url'] } }
      },
      required: ['companies']
    }
  },
  {
    name: 'scrape_url',
    description: 'Scrape a URL to clean markdown',
    input_schema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] }
  },
  {
    name: 'google_trends',
    description: 'Get Google search trend data for a keyword or brand — interest over time, related queries, rising topics',
    input_schema: {
      type: 'object',
      properties: {
        keyword: { type: 'string' },
        geo: { type: 'string', description: 'Two-letter country code, default AU' },
        timeframe: { type: 'string', description: 'pytrends-style window, e.g. "today 12-m", "now 7-d". Default "today 12-m"' }
      },
      required: ['keyword']
    }
  },
  {
    name: 'news_search',
    description: 'Search recent news articles about any brand, topic or keyword',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        language: { type: 'string', description: 'Two-letter language code, default en' },
        sort_by: { type: 'string', enum: ['relevancy', 'popularity', 'publishedAt'], description: 'Default publishedAt' },
        limit: { type: 'number', description: 'Number of articles, default 10' }
      },
      required: ['query']
    }
  }
];

async function executeTool(toolName, input, ctx) {
  if (toolName === 'create_dashboard') {
    const { slug, title, section } = input;
    if (!title || !section || !section.id || !Array.isArray(section.cards)) {
      return JSON.stringify({ success: false, error: 'title and section { id, label, cards: [] } are required' });
    }
    if (section.cards.some(c => !Array.isArray(c.sources) || c.sources.length === 0)) {
      return JSON.stringify({ success: false, error: 'Every card must include at least one source { url, domain }' });
    }
    const cleanSlug = String(slug || '').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'research';
    if (!ctx.dashboard) ctx.dashboard = { slug: cleanSlug, title, createdAt: new Date().toISOString(), sections: [] };
    ctx.dashboard.title = title;
    const si = ctx.dashboard.sections.findIndex(s => s.id === section.id);
    if (si >= 0) ctx.dashboard.sections[si] = section; else ctx.dashboard.sections.push(section);
    return JSON.stringify({ success: true, slug: cleanSlug, section_id: section.id });
  }

  if (toolName === 'get_company_profiles') {
    try {
      const companies = (input.companies || []).slice(0, 5);
      if (companies.length === 0) return JSON.stringify({ success: false, error: 'No companies provided' });
      const results = await Promise.allSettled(companies.map(async (c) => {
        const r = await fetch(`https://r.jina.ai/${c.url}`, { headers: jinaReaderHeaders() });
        const md = await r.text();
        return { name: c.name, url: c.url, domain: domainFromUrl(c.url), socials: extractSocials(md) };
      }));
      const profiles = results.map((res, i) => res.status === 'fulfilled'
        ? res.value
        : { name: companies[i].name, url: companies[i].url, domain: domainFromUrl(companies[i].url), socials: [] });
      return JSON.stringify({ success: true, companies: profiles });
    } catch (e) { return JSON.stringify({ success: false, error: e.message }); }
  }

  if (toolName === 'scrape_url') {
    try {
      const r = await fetch(`https://r.jina.ai/${input.url}`, { headers: jinaReaderHeaders() });
      const text = await r.text();
      return JSON.stringify({ success: true, url: input.url, domain: domainFromUrl(input.url), content: text.slice(0, 6000) });
    } catch (e) { return JSON.stringify({ success: false, error: e.message }); }
  }

  if (toolName === 'google_trends') {
    try {
      const keyword = input.keyword;
      const geo = input.geo || 'AU';
      const timeframe = input.timeframe || 'today 12-m';
      const opts = { keyword, geo, startTime: timeframeToStartTime(timeframe) };

      const fetchTrend = async (method) => {
        const raw = await googleTrends[method](opts);
        const trimmed = (raw || '').trim();
        if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
          const err = new Error('rate_limited');
          err.code = 'RATE_LIMITED';
          throw err;
        }
        return JSON.parse(trimmed);
      };

      const results = await Promise.allSettled([
        fetchTrend('interestOverTime'),
        fetchTrend('relatedQueries'),
        fetchTrend('relatedTopics')
      ]);

      const isRateLimit = (r) => r.status === 'rejected' &&
        (r.reason?.code === 'RATE_LIMITED' || /429|rate limit/i.test(r.reason?.message || ''));
      if (results.every(r => r.status === 'rejected') && results.some(isRateLimit)) {
        return JSON.stringify({ success: false, error: 'Google Trends is rate limiting requests right now (a few queries/min per IP, shared across everyone hitting this demo). Try again shortly.' });
      }

      const [iot, rq, rt] = results.map(r => r.status === 'fulfilled' ? r.value : null);
      const interestOverTime = (iot?.default?.timelineData || []).map(p => ({ date: p.formattedTime, value: p.value?.[0] ?? null }));
      const rqList = rq?.default?.rankedList || [];
      const relatedQueries = {
        top: (rqList[0]?.rankedKeyword || []).map(k => ({ query: k.query, value: k.value })),
        rising: (rqList[1]?.rankedKeyword || []).map(k => ({ query: k.query, value: k.value }))
      };
      const rtList = rt?.default?.rankedList || [];
      const relatedTopics = {
        top: (rtList[0]?.rankedKeyword || []).map(k => ({ topic: k.topic?.title, type: k.topic?.type, value: k.value })),
        rising: (rtList[1]?.rankedKeyword || []).map(k => ({ topic: k.topic?.title, type: k.topic?.type, value: k.value }))
      };

      const source = { url: `https://trends.google.com/trends/explore?q=${encodeURIComponent(keyword)}&geo=${geo}`, domain: 'trends.google.com' };
      return JSON.stringify({ success: true, keyword, geo, timeframe, source, interestOverTime, relatedQueries, relatedTopics });
    } catch (e) { return JSON.stringify({ success: false, error: e.message }); }
  }

  if (toolName === 'news_search') {
    try {
      const newsApiKey = process.env.NEWSAPI_KEY;
      if (!newsApiKey) return JSON.stringify({ success: false, error: 'NewsAPI not configured (NEWSAPI_KEY) — this section will be thinner without it.' });
      const params = new URLSearchParams({
        q: input.query,
        language: input.language || 'en',
        sortBy: input.sort_by || 'publishedAt',
        pageSize: String(input.limit || 10)
      });
      const r = await fetch(`https://newsapi.org/v2/everything?${params.toString()}`, { headers: { 'X-Api-Key': newsApiKey } });
      const d = await r.json();
      if (d.status !== 'ok') return JSON.stringify({ success: false, error: d.message || 'NewsAPI error' });
      const articles = (d.articles || []).map(a => ({ title: a.title, source: a.source?.name, published_at: a.publishedAt, description: a.description, url: a.url, domain: domainFromUrl(a.url) }));
      return JSON.stringify({ success: true, query: input.query, count: articles.length, articles });
    } catch (e) { return JSON.stringify({ success: false, error: e.message }); }
  }

  return JSON.stringify({ error: 'Unknown tool: ' + toolName });
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const ip = clientIp(req);
  const { allowed, reason } = checkRateLimit(ip);
  if (!allowed) return res.status(429).json({ error: reason });

  const anthropicKey = process.env.ANTHROPIC_KEY;
  if (!anthropicKey) return res.status(500).json({ error: 'ANTHROPIC_KEY not configured' });

  const { topic } = req.body || {};
  if (!topic || !String(topic).trim()) return res.status(400).json({ error: 'topic is required' });

  const ctx = { dashboard: null };
  let currentMessages = [{ role: 'user', content: `Research: ${topic}` }];
  let progress = [];
  let finalText = '';
  let iterations = 0;
  const MAX_ITERATIONS = 10;

  try {
    while (iterations < MAX_ITERATIONS) {
      iterations++;
      const response = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': anthropicKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model: 'claude-sonnet-5', max_tokens: 2048, system: SYSTEM_PROMPT, tools: TOOLS, messages: currentMessages })
      });
      const data = await response.json();
      if (data.error) return res.status(500).json({ error: data.error.message });

      const textBlocks = data.content.filter(b => b.type === 'text');
      if (textBlocks.length > 0) {
        const text = textBlocks.map(b => b.text).join('\n');
        finalText = text;
        progress.push(text);
      }

      if (data.stop_reason === 'end_turn') {
        return res.status(200).json({ text: finalText, progress, dashboard: ctx.dashboard });
      }

      if (data.stop_reason === 'tool_use') {
        const toolUseBlocks = data.content.filter(b => b.type === 'tool_use');
        currentMessages.push({ role: 'assistant', content: data.content });

        const executed = await Promise.all(toolUseBlocks.map(async (toolUse) => {
          let result;
          try { result = await executeTool(toolUse.name, toolUse.input, ctx); }
          catch (e) { result = JSON.stringify({ success: false, error: e.message }); }
          return { toolUse, result };
        }));

        const toolResults = executed.map(({ toolUse, result }) => ({ type: 'tool_result', tool_use_id: toolUse.id, content: result }));
        currentMessages.push({ role: 'user', content: toolResults });
        continue;
      }

      break;
    }

    return res.status(200).json({ text: finalText, progress, dashboard: ctx.dashboard });
  } catch (err) {
    return res.status(500).json({ error: 'Server error: ' + err.message });
  }
}
