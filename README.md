# AI Market Research

> **No API keys configured.** This repo is a portfolio placeholder right now — if it's deployed live somewhere, the demo won't actually do anything until keys are added. Anyone investigating it needs to clone the repo and plug in their own `ANTHROPIC_KEY` (and optionally `JINA_API_KEY` / `NEWSAPI_KEY`) to run it for real — see "Run it yourself" below.

Point it at a market or a company and it runs a fixed, three-section research
workflow — market signals, competitive landscape, competitor deep dives —
narrating its progress and returning a structured dashboard of sourced cards,
not a wall of prose.

This is an extracted, standalone slice of a larger marketing-ops product's
research workflow. See "What's intentionally not here" below for what got
trimmed.

## What this demonstrates

**A fixed report structure, not a free-roaming research agent.** The system
prompt in [`api/research.js`](api/research.js) pins exactly three sections, in
order, each with a specific tool sequence — the model doesn't get to decide
how to structure the report or which sources to check. This makes runs
comparable and keeps a research call from wandering into an open-ended
rabbit hole.

**The dashboard is the deliverable, not the chat reply.** Rather than having
the model narrate findings in prose, `create_dashboard` accumulates sources
into structured cards (metric, list, keyvalue, sparkline, or company-grid
detail types) that the front end renders directly — every card must cite at
least one source, enforced in the tool handler, not just asked for in the
prompt.

**Company-lens mode without special-casing the pipeline.** Asking to
"research the market for [Company]" runs the exact same three-section report
as a plain market query — it doesn't shrink to a single-company profile.
Instead the prompt tells the model to mark that company `focus: true` in the
competitor list and `highlight: true` on cards about it, so the UI can
visually distinguish it while still covering the full competitive landscape.

**Graceful degradation per data source.** `news_search` requires a NewsAPI
key; without one it returns a clean "not configured" error instead of
crashing the run, and the model is instructed to note the report is thinner
rather than fail the whole request. `google_trends` needs no key at all (an
unofficial scraper) but self-rate-limits — the handler detects Google's
CAPTCHA/HTML fallback page and reports it as a rate-limit rather than
crashing on unparseable JSON.

## Try it

The live demo runs a full multi-step agentic loop per request (up to ~9 tool
calls and several Claude turns), so it's rate-limited tighter than the other
two demos in this portfolio — see [`lib/ratelimit.js`](lib/ratelimit.js). A
run takes 30–90 seconds. Try something like:

> research the project management software market

or a company-lens run:

> analyse Notion

## Run it yourself

```bash
git clone https://github.com/Mankucic/ai-market-research
cd ai-market-research
cp .env.example .env   # fill in ANTHROPIC_KEY at minimum
npm install
npm i -g vercel         # if you don't already have it
vercel dev
```

- `ANTHROPIC_KEY` — required.
- `JINA_API_KEY` — optional (free tier at [jina.ai](https://jina.ai)), raises
  the scrape rate limit.
- `NEWSAPI_KEY` — optional (free tier at [newsapi.org](https://newsapi.org)),
  without it the report just runs without a news section.

## Structure

```
api/research.js   Agentic tool-use loop, the fixed 3-section system prompt,
                   and all tool handlers (dashboard accumulator, trends,
                   news, scrape, company profiles)
lib/helpers.js     Small shared utilities (domain parsing, Jina headers,
                   social-link extraction, trends timeframe parsing)
lib/ratelimit.js   In-memory per-IP + global rate limiting for the public demo
index.html         Topic input + rendered dashboard (cards, sparklines,
                   company grids, sourced links)
```

## What's intentionally not here

The original workflow has a fourth section ("Voice of customer", built on
Reddit search via Apify) and two additional tools (`meta_ad_library`,
`youtube_brand_research`) that this demo drops entirely to keep setup to a
single required key. The original also persists dashboards to a GitHub-backed
store shared across sessions (`research/{slug}.json`, with an index file) so
a dashboard can be revisited or updated later — this demo assembles the
dashboard in-memory for the lifetime of one request and returns it directly;
nothing is saved. No user accounts, no multi-tenant org handling, no other
tools from the original assistant (social posting, ad platforms, contact
discovery, price research, etc.).
