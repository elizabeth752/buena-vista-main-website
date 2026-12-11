#!/usr/bin/env node
/* Site health check: uptime, SSL, security headers, exposed paths, broken pages,
   legacy redirects and Core Web Vitals, printed as one Markdown report.

   No npm dependencies. Node 18+, run from the repo root.

     npm run health                         every check except Core Web Vitals
     npm run health -- --cwv                Core Web Vitals only (the ClickUp report)
     npm run health -- --with-cwv           every check, plus Core Web Vitals
     npm run health -- --cwv --runs 3       median of 3 Lighthouse runs per page/device
     npm run health -- --cwv --out docs/cwv-2026-12.md
     npm run health -- --base http://localhost:4399    test a local `astro preview`

   Core Web Vitals engines (--engine):
     psi          Google PageSpeed Insights API. Needs PSI_API_KEY (free). Also
                  returns real-user field data (CrUX).
     lighthouse   Lighthouse run on this machine through npx (needs Chrome or
                  Edge installed; downloads Lighthouse on first use). Lab data only.
     auto         psi when PSI_API_KEY is set, otherwise lighthouse. (default)

   Flags:  --base URL  --out FILE  --cwv  --with-cwv  --engine NAME  --runs N
           --threshold N  --pages /a/,/b/  --desktop-only  --mobile-only
   Env:    PSI_API_KEY, CHROME_PATH, CHROME_FLAGS (extra Chrome flags for Lighthouse,
           e.g. CHROME_FLAGS=--no-sandbox when running as root in a container)
   Legacy: --psi (= --with-cwv --engine psi)   --psi-only (= --cwv --engine psi)

   Exit code is 1 when any check is FAIL, so it can run in CI or on a schedule. */

import { readFileSync, writeFileSync, mkdirSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import tls from 'node:tls';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};

/* ───────────────────────── Settings: change these per site ───────────────── */

const BASE = opt('--base', 'https://buenavistarecovery.com').replace(/\/$/, '');
const HOST = new URL(BASE).host;
const IS_LOCAL = /^(localhost|127\.0\.0\.1)(:|$)/.test(HOST);
const OUT = opt('--out', null);
const UA = 'BuenaVistaSiteHealth/2.0 (+monthly review)';

/* The site canonical is the bare domain; www must 308 to it. Set to 'www' if the
   canonical ever moves to www.buenavistarecovery.com. */
const CANONICAL_STYLE = 'apex';

/* One page per template. The Core Web Vitals report runs on these. */
const KEY_PAGES = opt('--pages', null)?.split(',') ?? [
  '/',                                           // homepage
  '/medical-detox/',                             // service page
  '/residential-treatment/',                     // service page
  '/what-we-treat/alcohol-addiction/',           // condition page
  '/locations/chandler/',                        // location page
  '/insurance/',                                 // insurance page
  '/about/contact/',                             // contact + form
  '/blog/',                                      // blog index
  '/blog/common-opioid-list/',                   // blog post
];

/* Core Web Vitals pass mark: Lighthouse performance score, every page, both devices. */
const SCORE_THRESHOLD = Number(opt('--threshold', 90));

const EXPECTED_HEADERS = {
  'strict-transport-security': (v) => /max-age=(\d+)/.test(v) && Number(v.match(/max-age=(\d+)/)[1]) >= 31536000,
  'x-content-type-options': (v) => v.toLowerCase() === 'nosniff',
  'x-frame-options': (v) => /deny|sameorigin/i.test(v),
  'referrer-policy': (v) => v.length > 0,
  'permissions-policy': (v) => v.length > 0,
};
/* Nice to have: a missing one is a WARN. Any alias in the array counts. */
const RECOMMENDED_HEADERS = [['content-security-policy', 'content-security-policy-report-only']];

/* Paths that must never return content. `expect` lists the acceptable statuses. */
const PROBES = [
  { path: '/.env', expect: [404, 403] },
  { path: '/.env.local', expect: [404, 403] },
  { path: '/.git/config', expect: [404, 403] },
  { path: '/.vercel/project.json', expect: [404, 403] },
  { path: '/package.json', expect: [404, 403] },
  { path: '/vercel.json', expect: [404, 403] },
  { path: '/redirects.csv', expect: [404, 403] },
  { path: '/api/lead/', expect: [405], note: 'POST-only endpoint' },
  { path: '/api/feedback/', expect: [405], note: 'POST-only endpoint' },
  // WordPress paths last: Vercel's firewall challenges an IP soon after it asks for these
  { path: '/wp-admin/', expect: [404, 403, 410] },
  { path: '/wp-login.php', expect: [404, 403, 410] },
  { path: '/xmlrpc.php', expect: [404, 403, 405, 410] },
];

const CONCURRENCY = 1;
const DELAY_MS = 700;

/* ───────────────────────── Argument handling ─────────────────────────────── */

const LEGACY_PSI = flag('--psi') || flag('--psi-only');
const CWV_ONLY = flag('--cwv') || flag('--psi-only');
const WITH_CWV = CWV_ONLY || flag('--with-cwv') || flag('--psi');
const ENGINE = flag('--psi') || flag('--psi-only') ? 'psi' : opt('--engine', 'auto');
const RUNS = Math.max(1, Number(opt('--runs', 1)));
const DEVICES = flag('--desktop-only') ? ['desktop'] : flag('--mobile-only') ? ['mobile'] : ['mobile', 'desktop'];
void LEGACY_PSI;

/* ───────────────────────── Helpers ───────────────────────────────────────── */

const results = [];
const record = (section, status, check, detail = '') => results.push({ section, status, check, detail });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Challenged extends Error {}
let challenged = false;

/* fetch without following redirects (so redirects can be checked), timed, and
   aware of Vercel's firewall challenge (a blocked IP must not read as a broken page). */
async function get(url, init = {}) {
  const started = performance.now();
  const res = await fetch(url, { redirect: 'manual', headers: { 'user-agent': UA }, ...init });
  const ms = Math.round(performance.now() - started);
  if (res.headers.get('x-vercel-mitigated') === 'challenge') {
    challenged = true;
    throw new Challenged('Vercel firewall challenged this IP');
  }
  return { res, ms };
}

/* Run work a few at a time with a pause between, so the site is not flooded. */
async function pool(items, worker) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (i < items.length && !challenged) {
      const idx = i++;
      out[idx] = await worker(items[idx]);
      await sleep(DELAY_MS);
    }
  }));
  return out;
}

/* ───────────────────────── Checks ────────────────────────────────────────── */

async function checkUptime() {
  try {
    const { res, ms } = await get(`${BASE}/`);
    record('Uptime', res.status === 200 ? 'PASS' : 'FAIL', 'Homepage responds 200', `${res.status} in ${ms} ms`);
    record('Uptime', ms < 800 ? 'PASS' : 'WARN', 'Homepage server response under 800 ms', `${ms} ms (${res.headers.get('x-vercel-cache') ?? 'no cache header'})`);
    return res;
  } catch (e) {
    record('Uptime', 'FAIL', 'Homepage responds 200', e.message);
    return null;
  }
}

/* The non-canonical host must permanently redirect to the canonical one. */
async function checkHostRedirect() {
  if (IS_LOCAL) return;
  const bare = HOST.replace(/^www\./, '');
  const [from, to] = CANONICAL_STYLE === 'apex' ? [`www.${bare}`, bare] : [bare, `www.${bare}`];
  if (HOST !== to) return;
  const label = CANONICAL_STYLE === 'apex' ? 'www redirects to the bare domain' : 'Bare domain redirects to www';
  try {
    const { res } = await get(`https://${from}/`);
    const loc = res.headers.get('location') ?? '';
    const ok = [301, 308].includes(res.status) && loc.startsWith(`https://${to}`);
    record('Uptime', ok ? 'PASS' : 'FAIL', label, `${res.status} -> ${loc || '(none)'}`);
  } catch (e) {
    record('Uptime', 'FAIL', label, e.message);
  }
}

function checkHeaders(res) {
  if (!res || IS_LOCAL) return;
  for (const [name, valid] of Object.entries(EXPECTED_HEADERS)) {
    const v = res.headers.get(name);
    record('Headers', v && valid(v) ? 'PASS' : 'FAIL', name, v ?? 'missing');
  }
  for (const names of RECOMMENDED_HEADERS) {
    const found = names.find((n) => res.headers.get(n));
    record('Headers', found ? 'PASS' : 'WARN', `${names[0]} (recommended)`, found ? `${found} is set` : 'missing');
  }
  const hsts = res.headers.get('strict-transport-security') ?? '';
  record('Headers', /includesubdomains/i.test(hsts) ? 'PASS' : 'WARN', 'HSTS includeSubDomains (recommended)', hsts || 'missing');
  const powered = res.headers.get('x-powered-by');
  record('Headers', powered ? 'WARN' : 'PASS', 'No x-powered-by banner', powered ?? 'absent');
}

function certFor(host) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port: 443, servername: host, timeout: 10000 }, () => {
      const cert = socket.getPeerCertificate();
      const authorized = socket.authorized;
      const protocol = socket.getProtocol();
      socket.end();
      resolve({ cert, authorized, protocol });
    });
    socket.on('error', reject);
    socket.on('timeout', () => { socket.destroy(); reject(new Error('TLS timeout')); });
  });
}

async function checkTls() {
  if (IS_LOCAL) return;
  const bare = HOST.replace(/^www\./, '');
  const hosts = [...new Set([HOST, bare, `www.${bare}`])];
  for (const host of hosts) {
    try {
      const { cert, authorized, protocol } = await certFor(host);
      const days = Math.floor((new Date(cert.valid_to) - Date.now()) / 86400000);
      record('SSL', authorized ? 'PASS' : 'FAIL', `${host} certificate trusted`, `issuer ${cert.issuer?.O ?? cert.issuer?.CN ?? '?'}, ${protocol}`);
      record('SSL', days >= 30 ? 'PASS' : days >= 7 ? 'WARN' : 'FAIL', `${host} certificate valid 30+ days`, `${days} days left (expires ${cert.valid_to})`);
    } catch (e) {
      record('SSL', 'FAIL', `${host} TLS handshake`, e.message);
    }
  }
  try {
    const { res } = await get(`http://${HOST}/`);
    const loc = res.headers.get('location') ?? '';
    record('SSL', [301, 308].includes(res.status) && loc.startsWith('https://') ? 'PASS' : 'FAIL', 'HTTP redirects to HTTPS', `${res.status} -> ${loc || '(none)'}`);
  } catch (e) {
    record('SSL', 'FAIL', 'HTTP redirects to HTTPS', e.message);
  }
}

async function checkProbes() {
  if (IS_LOCAL) return;
  await pool(PROBES, async ({ path, expect, note }) => {
    try {
      let { res } = await get(`${BASE}${path}`);
      let loc = res.headers.get('location');
      // trailingSlash: true answers every slashless path with a 308 to path/; judge the path/ response
      let hop = '';
      if (res.status === 308 && loc === `${path}/`) {
        hop = `308 -> ${loc} -> `;
        ({ res } = await get(`${BASE}${loc}`));
        loc = res.headers.get('location');
      }
      const ok = expect.includes(res.status);
      record('Exposure', ok ? 'PASS' : 'FAIL', path, `${hop}${res.status}${loc ? ` -> ${loc}` : ''}${note ? ` (${note})` : ''}`);
    } catch (e) {
      record('Exposure', 'FAIL', path, e.message);
    }
  });
}

/* sitemap-index.xml lists child sitemaps; each child lists pages. A site with a
   single flat /sitemap.xml works too: the children loop is simply skipped. */
async function sitemapUrls() {
  const locs = (xml) => [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)].map((m) => m[1]);
  const local = (u) => u.replace(/^https?:\/\/[^/]+/, BASE);
  const index = await (await get(`${BASE}/sitemap-index.xml`)).res.text();
  const children = locs(index);
  const urls = [];
  for (const child of children) {
    const xml = await (await get(local(child))).res.text();
    urls.push(...locs(xml));
  }
  return { children, urls: [...new Set(urls)] };
}

async function checkSitemaps() {
  let children, urls;
  try {
    ({ children, urls } = await sitemapUrls());
  } catch (e) {
    record('Broken pages', 'FAIL', 'Sitemaps readable', e.message);
    return;
  }
  record('Broken pages', urls.length > 0 ? 'PASS' : 'FAIL', 'Sitemaps readable', `${children.length} sitemaps, ${urls.length} URLs`);
  const statuses = await pool(urls, async (u) => {
    const target = u.replace(/^https?:\/\/[^/]+/, BASE);
    try {
      const { res, ms } = await get(target, { method: 'HEAD' });
      return { u, status: res.status, ms, location: res.headers.get('location') };
    } catch (e) {
      return { u, status: 0, ms: 0, error: e.message };
    }
  });
  if (challenged) return;
  const bad = statuses.filter((s) => s.status !== 200);
  record('Broken pages', bad.length === 0 ? 'PASS' : 'FAIL', 'Every sitemap URL returns 200', `${urls.length - bad.length}/${urls.length} OK`);
  for (const b of bad) record('Broken pages', 'FAIL', b.u, `${b.status}${b.location ? ` -> ${b.location}` : ''}${b.error ? ` ${b.error}` : ''}`);
  const slow = statuses.filter((s) => s.status === 200 && s.ms > 1500);
  if (slow.length) record('Broken pages', 'WARN', 'Sitemap URLs slower than 1.5 s', slow.map((s) => `${new URL(s.u).pathname} ${s.ms}ms`).join(', '));
}

/* Samples 40 of the migration redirects in vercel.json (generated from redirects.csv). */
async function checkRedirectSample() {
  let map;
  try {
    map = JSON.parse(readFileSync('vercel.json', 'utf8'));
  } catch {
    record('Broken pages', 'WARN', 'Legacy redirect sample', 'vercel.json not found; run from the repo root');
    return;
  }
  const rows = (map.redirects ?? []).map((r) => [`${BASE}${r.source}`, r.destination]);
  if (!rows.length) return;
  const sample = [];
  const step = Math.max(1, Math.floor(rows.length / 40));
  for (let i = 0; i < rows.length && sample.length < 40; i += step) sample.push(rows[i]);
  const outcomes = await pool(sample, async ([source, destination]) => {
    try {
      const { res } = await get(source);
      const loc = res.headers.get('location') ?? '';
      const got = new URL(loc || '/', BASE);
      const want = new URL(destination, `${BASE}/`);
      const ok = [301, 308].includes(res.status) && got.host === want.host && got.pathname === want.pathname;
      return { source, destination, ok, got: `${res.status} -> ${loc || '(none)'}` };
    } catch (e) {
      return { source, destination, ok: false, got: e.message };
    }
  });
  if (challenged) return;
  const bad = outcomes.filter((o) => !o.ok);
  record('Broken pages', bad.length === 0 ? 'PASS' : 'FAIL', `Legacy WordPress redirects (sample of ${outcomes.length})`, `${outcomes.length - bad.length}/${outcomes.length} OK`);
  for (const b of bad) record('Broken pages', 'FAIL', `redirect ${b.source}`, `expected ${b.destination}, got ${b.got}`);
}

/* ───────────────────────── Core Web Vitals ───────────────────────────────── */

/* Google's "good" ranges for the lab metrics Lighthouse reports. */
const LAB = {
  fcp: { audit: 'first-contentful-paint', label: 'FCP', good: 1800, fmt: (v) => `${(v / 1000).toFixed(1)} s` },
  lcp: { audit: 'largest-contentful-paint', label: 'LCP', good: 2500, fmt: (v) => `${(v / 1000).toFixed(1)} s` },
  tbt: { audit: 'total-blocking-time', label: 'TBT', good: 200, fmt: (v) => `${Math.round(v)} ms` },
  cls: { audit: 'cumulative-layout-shift', label: 'CLS', good: 0.1, fmt: (v) => v.toFixed(3) },
  si: { audit: 'speed-index', label: 'Speed Index', good: 3400, fmt: (v) => `${(v / 1000).toFixed(1)} s` },
};

/* Real-user (CrUX) metrics returned by the PSI API. CLS arrives multiplied by 100. */
const FIELD = {
  LARGEST_CONTENTFUL_PAINT_MS: { label: 'LCP', fmt: (v) => `${(v / 1000).toFixed(1)} s` },
  INTERACTION_TO_NEXT_PAINT: { label: 'INP', fmt: (v) => `${v} ms` },
  CUMULATIVE_LAYOUT_SHIFT_SCORE: { label: 'CLS', fmt: (v) => (v / 100).toFixed(2) },
};

class NoQuota extends Error {
  constructor() { super('PageSpeed API has no anonymous quota from this network. Set PSI_API_KEY (see the SOP) or use --engine lighthouse.'); }
}

async function psiRun(path, strategy) {
  const q = new URLSearchParams({ url: `${BASE}${path}`, strategy });
  for (const c of ['performance', 'accessibility', 'best-practices', 'seo']) q.append('category', c);
  if (process.env.PSI_API_KEY) q.set('key', process.env.PSI_API_KEY);
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${q}`);
    if (res.ok) return res.json();
    const body = await res.text();
    if (res.status === 429 && (/"quota_limit_value":\s*"0"/.test(body) || /Queries per day/.test(body))) throw new NoQuota();
    if (res.status !== 429 && res.status < 500) throw new Error(`PSI ${res.status}: ${body.slice(0, 200)}`);
    await sleep(5000 * (attempt + 1));
  }
  throw new Error('PSI kept failing (rate limited? set PSI_API_KEY)');
}

function findChrome() {
  if (process.env.CHROME_PATH && existsSync(process.env.CHROME_PATH)) return process.env.CHROME_PATH;
  const pf = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
  const candidates = [
    ...pf.flatMap((p) => [`${p}\\Google\\Chrome\\Application\\chrome.exe`, `${p}\\Microsoft\\Edge\\Application\\msedge.exe`]),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ];
  return candidates.find((c) => existsSync(c)) ?? null;
}

const shellQuote = (s) => (/[\s"&|<>^]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);

/* One Lighthouse run through npx. Lighthouse is fetched on first use, so the repo
   needs no dependency for it. Retries because Chrome occasionally fails to record a trace. */
async function lighthouseRun(path, strategy) {
  const chrome = findChrome();
  if (!chrome) throw new Error('Chrome or Edge not found. Install one or set CHROME_PATH.');
  // A firewall-blocked IP makes Lighthouse report a vague load error; say what is really wrong.
  const probe = await get(`${BASE}${path}`, { method: 'HEAD' }).catch((e) => ({ error: e }));
  if (probe.error instanceof Challenged) throw new Error('Vercel firewall is blocking this IP, so Lighthouse cannot load the page. Wait ~1 hour, switch networks, or use --engine psi.');
  if (probe.res && probe.res.status >= 400) throw new Error(`Page returned ${probe.res.status}; fix the URL before testing it.`);
  const dir = mkdtempSync(join(tmpdir(), 'lh-'));
  const file = join(dir, 'report.json');
  const cmd = [
    'npx', '--yes', 'lighthouse@12', `${BASE}${path}`,
    '--output=json', `--output-path=${file}`, '--quiet',
    '--only-categories=performance,accessibility,best-practices,seo',
    `--chrome-flags=--headless=new --disable-gpu${process.env.CHROME_FLAGS ? ` ${process.env.CHROME_FLAGS}` : ''}`,
    ...(strategy === 'desktop' ? ['--preset=desktop'] : []),
  ].map(shellQuote).join(' ');
  try {
    let lastErr = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      const err = await new Promise((resolve) => {
        const p = spawn(cmd, { shell: true, env: { ...process.env, CHROME_PATH: chrome }, stdio: ['ignore', 'ignore', 'pipe'] });
        let stderr = '';
        p.stderr.on('data', (d) => { stderr += d; });
        p.on('close', () => resolve(stderr));
      });
      if (existsSync(file)) {
        const data = JSON.parse(readFileSync(file, 'utf8'));
        if (data.categories?.performance?.score != null) return { lighthouseResult: data };
      }
      lastErr = err.split('\n').filter((l) => /error|unable|NO_NAVSTART|went wrong/i.test(l) && !/npm warn/i.test(l)).join(' ').trim() || 'no result';
      await sleep(2000);
    }
    throw new Error(`Lighthouse failed: ${lastErr.slice(0, 200)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/* Reduce one API/Lighthouse result to the numbers the report needs. */
function summarize(data) {
  const lh = data.lighthouseResult;
  const score = (k) => Math.round((lh.categories[k]?.score ?? 0) * 100);
  const audits = lh.audits;
  const lab = Object.fromEntries(Object.entries(LAB).map(([k, m]) => [k, audits[m.audit]?.numericValue ?? NaN]));
  const opportunities = Object.values(audits)
    .filter((a) => a.details?.type === 'opportunity' && a.score !== null && a.score < 0.9 && (a.details.overallSavingsMs ?? 0) >= 150)
    .sort((a, b) => b.details.overallSavingsMs - a.details.overallSavingsMs)
    .slice(0, 3)
    .map((a) => `${a.title} (~${Math.round(a.details.overallSavingsMs)} ms)`);
  const field = data.loadingExperience?.metrics ?? {};
  const fieldParts = Object.entries(FIELD).map(([k, m]) => {
    const p75 = field[k]?.percentile;
    return p75 === undefined ? `${m.label} n/a` : `${m.label} ${m.fmt(p75)}`;
  });
  return {
    perf: score('performance'), a11y: score('accessibility'), bp: score('best-practices'), seo: score('seo'),
    lab, opportunities,
    fieldVerdict: data.loadingExperience?.overall_category ?? null,
    fieldParts,
    origin: data.originLoadingExperience ?? null,
  };
}

const cwvRows = [];
let cwvEngine = null;

async function checkCoreWebVitals() {
  cwvEngine = ENGINE === 'auto' ? (process.env.PSI_API_KEY ? 'psi' : 'lighthouse') : ENGINE;
  if (!['psi', 'lighthouse'].includes(cwvEngine)) {
    record('Core Web Vitals', 'FAIL', 'Engine', `Unknown --engine "${ENGINE}" (use psi, lighthouse or auto)`);
    return;
  }
  const runOne = cwvEngine === 'psi' ? psiRun : lighthouseRun;
  const jobs = KEY_PAGES.flatMap((p) => DEVICES.map((s) => [p, s]));
  let blocked = false;
  /* PSI tolerates two at a time; local Lighthouse must run one at a time or the
     scores are distorted by the machine competing with itself. */
  const lanes = cwvEngine === 'psi' ? 2 : 1;
  let i = 0;
  await Promise.all(Array.from({ length: lanes }, async () => {
    while (i < jobs.length && !blocked) {
      const [path, strategy] = jobs[i++];
      try {
        const samples = [];
        for (let r = 0; r < RUNS; r++) samples.push(summarize(await runOne(path, strategy)));
        const mid = samples.sort((a, b) => a.perf - b.perf)[Math.floor(samples.length / 2)];
        const row = { path, strategy, ...mid, runs: samples.length };
        if (samples.length > 1) {
          for (const k of Object.keys(LAB)) row.lab[k] = median(samples.map((s) => s.lab[k]));
          row.scores = samples.map((s) => s.perf).sort((a, b) => a - b);
        }
        cwvRows.push(row);
        const t = SCORE_THRESHOLD;
        record('Core Web Vitals', row.perf >= t ? 'PASS' : 'FAIL', `${path} (${strategy}) performance >= ${t}`, `${row.perf}`);
        if (row.fieldVerdict === 'SLOW') record('Core Web Vitals', 'FAIL', `${path} (${strategy}) real-user Core Web Vitals`, row.fieldParts.join(', '));
      } catch (e) {
        if (e instanceof NoQuota) {
          if (!blocked) record('Core Web Vitals', 'FAIL', 'PageSpeed API unavailable', e.message);
          blocked = true;
        } else {
          record('Core Web Vitals', 'FAIL', `${path} (${strategy})`, e.message);
        }
      }
    }
  }));
  if (blocked || cwvEngine !== 'psi') return;
  const origin = cwvRows.find((r) => r.origin?.metrics)?.origin;
  if (origin?.metrics) {
    const parts = Object.entries(FIELD).map(([k, m]) => {
      const p75 = origin.metrics[k]?.percentile;
      return p75 === undefined ? `${m.label} n/a` : `${m.label} ${m.fmt(p75)}`;
    });
    record('Core Web Vitals', origin.overall_category === 'SLOW' ? 'FAIL' : 'PASS', 'Whole-site real-user Core Web Vitals (28 days)', `${origin.overall_category}: ${parts.join(', ')}`);
  } else {
    record('Core Web Vitals', 'WARN', 'Whole-site real-user Core Web Vitals', 'No CrUX field data (not enough Chrome traffic)');
  }
}

/* ───────────────────────── Report ────────────────────────────────────────── */

function cell(row, key) {
  const m = LAB[key];
  const v = row.lab[key];
  if (Number.isNaN(v)) return 'n/a';
  return `${m.fmt(v)} ${v <= m.good ? '✓' : '✗'}`;
}

function report() {
  const icon = { PASS: 'PASS', WARN: 'WARN', FAIL: '**FAIL**' };
  const counts = results.reduce((c, r) => ({ ...c, [r.status]: (c[r.status] ?? 0) + 1 }), {});
  const where = IS_LOCAL ? `${HOST} (local build, not production)` : HOST;
  const title = CWV_ONLY ? `Core Web Vitals report: ${where}` : `Site health: ${where}`;
  const lines = [
    `# ${title}`,
    '',
    `Run ${new Date().toISOString()} | ${counts.PASS ?? 0} pass, ${counts.WARN ?? 0} warn, ${counts.FAIL ?? 0} fail`,
    '',
  ];
  if (cwvRows.length) {
    const ok = cwvRows.filter((r) => r.perf >= SCORE_THRESHOLD).length;
    const engineNote = cwvEngine === 'psi'
      ? 'Google PageSpeed Insights API (Lighthouse lab data plus real-user data where available)'
      : `Lighthouse ${RUNS > 1 ? `(median of ${RUNS} runs)` : '(single run)'}, run locally with simulated mobile/desktop throttling like PageSpeed Insights${IS_LOCAL ? '; target is a local build' : ''}`;
    lines.push(
      `**Result: ${ok}/${cwvRows.length} page/device scores are ${SCORE_THRESHOLD} or higher.**`,
      '',
      `Method: ${engineNote}. Pass mark: Performance >= ${SCORE_THRESHOLD}. Metric targets (Google "good"): LCP <= 2.5 s, FCP <= 1.8 s, TBT <= 200 ms, CLS <= 0.1, Speed Index <= 3.4 s. ✓ = within target, ✗ = over.`,
      '',
    );
  }
  const order = ['Core Web Vitals', ...new Set(results.map((r) => r.section))].filter((s, i, a) => a.indexOf(s) === i);
  for (const section of order) {
    const rows = results.filter((x) => x.section === section);
    if (!rows.length) continue;
    if (section === 'Core Web Vitals' && cwvRows.length) continue; // replaced by the detail tables below
    lines.push(`## ${section}`, '', '| Result | Check | Detail |', '| --- | --- | --- |');
    for (const r of rows) lines.push(`| ${icon[r.status]} | ${r.check} | ${String(r.detail).replace(/\|/g, '\\|')} |`);
    lines.push('');
  }
  if (cwvRows.length) {
    cwvRows.sort((a, b) => KEY_PAGES.indexOf(a.path) - KEY_PAGES.indexOf(b.path) || a.strategy.localeCompare(b.strategy));
    for (const device of DEVICES) {
      const rows = cwvRows.filter((r) => r.strategy === device);
      if (!rows.length) continue;
      lines.push(`## Core Web Vitals: ${device}`, '', '| Page | Result | Perf | LCP | FCP | TBT | CLS | Speed Index | A11y | Best pr. | SEO |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
      for (const r of rows) {
        const status = r.perf >= SCORE_THRESHOLD ? 'PASS' : '**FAIL**';
        const perf = r.scores ? `${r.perf} (${r.scores.join('/')})` : r.perf;
        lines.push(`| ${r.path} | ${status} | ${perf} | ${cell(r, 'lcp')} | ${cell(r, 'fcp')} | ${cell(r, 'tbt')} | ${cell(r, 'cls')} | ${cell(r, 'si')} | ${r.a11y} | ${r.bp} | ${r.seo} |`);
      }
      lines.push('');
    }
    const field = cwvRows.filter((r) => r.fieldVerdict);
    if (field.length) {
      lines.push('## Real-user data (CrUX, p75, last 28 days)', '', '| Page | Device | Verdict | Metrics |', '| --- | --- | --- | --- |');
      for (const r of field) lines.push(`| ${r.path} | ${r.strategy} | ${r.fieldVerdict} | ${r.fieldParts.join(', ')} |`);
      lines.push('');
    }
    const fails = results.filter((r) => r.section === 'Core Web Vitals' && r.status !== 'PASS' && !/performance >=/.test(r.check));
    if (fails.length) {
      lines.push('## Core Web Vitals: other results', '', '| Result | Check | Detail |', '| --- | --- | --- |');
      for (const r of fails) lines.push(`| ${icon[r.status]} | ${r.check} | ${String(r.detail).replace(/\|/g, '\\|')} |`);
      lines.push('');
    }
    const opps = cwvRows.filter((x) => x.opportunities.length);
    if (opps.length) {
      lines.push('## Top opportunities', '');
      for (const r of opps) lines.push(`- ${r.path} (${r.strategy}): ${r.opportunities.join('; ')}`);
      lines.push('');
    }
  }
  return { text: lines.join('\n'), failed: (counts.FAIL ?? 0) > 0 };
}

/* ───────────────────────── Main ──────────────────────────────────────────── */

if (!CWV_ONLY) {
  const home = await checkUptime();
  await Promise.all([checkHostRedirect(), checkTls()]);
  checkHeaders(home);
  await checkSitemaps();
  await checkRedirectSample();
  // Last: the firewall challenges an IP soon after it requests WordPress paths, which would cut the crawl short
  await checkProbes();
}
if (challenged) {
  for (let i = results.length - 1; i >= 0; i--) {
    if (String(results[i].detail).includes('Vercel firewall challenged')) results.splice(i, 1);
  }
  results.unshift({
    section: 'Run', status: 'WARN', check: 'Crawl incomplete: Vercel firewall challenged this IP',
    detail: 'Results below are partial. Wait ~1 hour or run from another network; see SOP "If the crawl gets blocked".',
  });
}
if (WITH_CWV) await checkCoreWebVitals();

const { text, failed } = report();
console.log(text);
if (OUT) {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, text);
  console.error(`\nWrote ${OUT}`);
}
process.exit(failed ? 1 : 0);
