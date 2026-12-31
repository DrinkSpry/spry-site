import { handleShopifyWebhook, bridgeSweep } from "./bridge.js"; // bridge (1 of 3): Shopify order webhooks for the reorder emails
// drinkspry.com: static files from the spry-site repo; www redirects to the bare domain.
// Email sign-up added 19 Nov 2026 (written and tested 18 Nov in ops/email/capture).
// POST /        the two older forms (gym-sampling, can-feedback), stored in D1 (spry-site-forms). Unchanged,
//               except that a ticked "news" box on either form also adds the person to the email list.
//               The store order form on /stores (store-order, 16 Dec 2026) is stored the same way and never joins the list.
// POST /signup  the email sign-up: stored in D1 first, then passed to Loops (contacts API).
// Hourly cron   retries every sign-up Loops has not taken yet.
// Event cards (13 Dec 2026): a sign-up that carries a venue card's code (offer_code, e.g. RENEW50) is told to Loops
//               with signupSource "event-card", so the Founder List Welcome (filtered on "site-form") skips it, and
//               gets the Loops transactional email EVENT_CODE_EMAIL with that code instead. Its status is kept in _code.
// Secret: LOOPS_API_KEY, set in the Cloudflare dashboard only. Without it sign-ups are still stored,
//         and the hourly run sends them once the key exists.
const ALLOWED = {
  // anonymous step counts from the home page (audit fix 05, 2 Dec 2026); ab = the intro test's arm, a, b or x (16 Dec 2026);
  // ref = a class for where an untagged visit came from (search, instagram, chatgpt, direct ...), never an address, and
  // lp = the path of the page, without its query string (16 Dec 2026)
  // t (23 Dec 2026): the venue tag of a tasting's table card, so close_seen, close_buy and close_mail tie to a tasting
  "funnel": ["ev", "vid", "src", "med", "camp", "ref", "lp", "vw", "ab", "t"],
  "gym-sampling": ["gym", "email", "news"],
  // t (16 Dec 2026): the venue tag a tasting's table card carries (?t=sweat-yoga), so answers tie to a tasting.
  "can-feedback": ["rid", "step", "flavor", "overall", "buy", "age", "sweet", "after", "replace", "freq", "where", "where_name", "email", "source", "news", "t", "code"], // code (23 Dec 2026): the first-box code this browser held, so a can scan ties to a venue; age (24 Dec 2026): a band, optional
  "store-order": ["store", "buyer", "email", "phone", "city", "state", "mango", "blood", "yuzu", "berry", "mixed", "day", "notes", "source"], // /stores: a store asks for cases; the team replies by email
};
// Meta pixel (17 Dec 2026, Meta ads test, HQ D-2026-430): the "Spry website" dataset in the Drink Spry business portfolio.
// The Worker adds the pixel to the head of every HTML page it serves, except for visitors Cloudflare places in Washington
// (My Health My Data Act) and browsers that send Global Privacy Control (Sec-GPC: 1). Pages call window.fbq only if it
// exists, so those visitors send Meta nothing. Checkout and order events come from the Facebook & Instagram app on Shopify.
// Microsoft Clarity (heatmaps, session recordings with typed text masked) and the ChatGPT ads pixel follow the same rule.
const META_PIXEL = "29789285440666557";
const CLARITY_ID = "zuhg4zvh6o"; // Microsoft Clarity project "Spry website" (17 Dec 2026, alejandro@drinkspry.com); "" turns it off. Same visitors as the Meta pixel.
export function trackingAllowed(req) {
  const cf = req.cf || {};
  if (cf.country === "US" && cf.regionCode === "WA") return false;
  if (req.headers.get("Sec-GPC") === "1") return false;
  // "Your privacy choices" (17 Dec 2026): the opt-out button on /legal.html#choices sets spry_optout=1 for a year.
  if (/(?:^|;\s*)spry_optout=1(?:;|$)/.test(req.headers.get("Cookie") || "")) return false;
  return true;
}
export function trackingSnippet(path) {
  const m = /^\/products\/([a-z-]+?)(?:\.html)?\/?$/.exec(path);
  const view = m ? `fbq('track','ViewContent',{content_type:'product',content_name:${JSON.stringify(m[1])},value:47.88,currency:'USD'});` : "";
  let out = "<script>!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?n.callMethod.apply(n,arguments):n.queue.push(arguments)};"
    + "if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;t.src=v;"
    + "s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');"
    + `fbq('init','${META_PIXEL}');fbq('track','PageView');${view}</script>`;
  if (CLARITY_ID) out += `<script>(function(c,l,a,r,i,t,y){c[a]=c[a]||function(){(c[a].q=c[a].q||[]).push(arguments)};t=l.createElement(r);t.async=1;t.src="https://www.clarity.ms/tag/"+i;y=l.getElementsByTagName(r)[0];y.parentNode.insertBefore(t,y)})(window,document,"clarity","script","${CLARITY_ID}");</script>`;
  return out;
}
async function page(req, env) {
  const res = await env.ASSETS.fetch(req);
  if (res.status !== 200 || !(res.headers.get("content-type") || "").includes("text/html")) return res;
  // The same visitors also lose the ChatGPT ads pixel, which pages carry inline as <script data-ad="openai"> (17 Dec 2026).
  if (!trackingAllowed(req)) return new HTMLRewriter().on("script[data-ad]", { element(el) { el.remove(); } }).transform(res);
  const snippet = trackingSnippet(new URL(req.url).pathname);
  return new HTMLRewriter().on("head", { element(el) { el.append(snippet, { html: true }); } }).transform(res);
}
// Ad landing pages (17 Dec 2026, Meta ads test): /try and /reasons answer 404 until LANDING_LIVE is true, except for a
// browser that opened one with ?preview=PREVIEW_KEY (it gets a 14-day cookie). Flip LANDING_LIVE on the founder's yes.
// 18 Dec 2026: /try is live (founder in chat: "let's launch now!", Meta test D-2026-434); /reasons stays gated.
const LANDING_LIVE = false;
const LANDING = ["/try", "/reasons"];
const LANDING_OPEN = ["/try"];
const PREVIEW_KEY = "sunday20";
async function landing(req, env, u) {
  const base = u.pathname.replace(/\.html$/, "").replace(/\/$/, "");
  if (LANDING_LIVE || LANDING_OPEN.includes(base) || !LANDING.includes(base)) return null;
  const fresh = u.searchParams.get("preview") === PREVIEW_KEY;
  if (!fresh && !/(?:^|;\s*)spry_preview=1(?:;|$)/.test(req.headers.get("cookie") || "")) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain" } });
  const res = await page(req, env);
  if (!fresh) return res;
  const out = new Response(res.body, res);
  out.headers.append("Set-Cookie", "spry_preview=1; Path=/; Max-Age=1209600; Secure; SameSite=Lax");
  return out;
}
const LOOPS = "https://app.loops.so/api/v1";
const ORIGIN = "https://drinkspry.com";
const SIGNUP = "email-signup"; // the form name sign-ups are stored under
const SIGNUP_KEYS = ["placement", "page", "consent", "offer_code", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "click_id", "landed"];
const SOURCES = { // form name -> [Loops "source", Loops "signupSource"]
  "email-signup": ["Website sign-up", "site-form"],
  "gym-sampling": ["Ask your gym form", "gym-form"],
  "can-feedback": ["Taste survey", "survey"],
};
// Venue card codes: letters then 50, as on the site (index.html OFFER.venue). VENUE_AT words the email's greeting; a
// code not listed still gets its email, with "at the tasting". Keep in step with VENUE_AT in index.html.
const VENUE_CODE = /^[A-Z]{3,14}50$/;
const VENUE_AT = { MIGHTY50: "at Mighty Pilates", RENEW50: "at Renew", RUN50: "at Run With Us", RUNWITHUS50: "at Run With Us",
  SWEAT50: "at Sweat Yoga", LOSFELIZ50: "with the Los Feliz Running Club", KLPM50: "at the open house",
  LOVESTREET50: "at Love Street", LAGREEOLOGY50: "at Lagreeology", LEGGERS50: "with the L.A. Leggers" };
const UTM = { utm_source: "utmSource", utm_medium: "utmMedium", utm_campaign: "utmCampaign", utm_content: "utmContent", utm_term: "utmTerm" };
const MIN_FILL_MS = 1500;  // a person cannot load the page and send the form faster than this
const HOURLY_CAP = 60;     // more sign-ups than this in an hour are stored but held back from Loops until a person looks
const SWEEP_ROWS = 15;     // per hourly run: 2 Loops calls and 1 database write a row, under the Workers free plan's 50 subrequests
const SWEEP_CALLS = 30;    // Loops calls the sign-up retries may make per run (a row with a code email due costs 3)

const clip = (v, n = 200) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f<>"'`]/g, "").trim().slice(0, n);
export function cleanEmail(v) {
  const e = String(v == null ? "" : v).trim().toLowerCase();
  return e.length <= 254 && /^[^\s@<>"'`,;()]+@[^\s@<>"'`,;()]+\.[a-z0-9-]{2,}$/.test(e) ? e : "";
}
const stamp = (ms) => new Date(ms).toISOString().slice(0, 19) + "Z"; // the format of submissions.created_at

// What Loops is told about a new contact. Everything goes in the one request that creates the contact,
// so a workflow's audience filter sees it (Loops docs, "Triggering workflows").
export function contactFor(form, country, f, at) {
  const [source, base] = SOURCES[form];
  const signupSource = form === SIGNUP && f.offer_code ? "event-card" : base;
  const c = { email: f.email, source, userGroup: "List", signupSource, signupAt: at };
  if (f.placement) c.signupPlacement = f.placement;
  if (country) c.signupCountry = country;
  for (const k in UTM) if (f[k]) c[UTM[k]] = f[k];
  return c;
}

async function loops(env, method, path, body) {
  const init = { method, headers: { Authorization: `Bearer ${env.LOOPS_API_KEY}`, Accept: "application/json" } };
  if (body) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  const r = await fetch(LOOPS + path, init);
  let data = null;
  try { data = await r.json(); } catch (e) {}
  return { status: r.status, data };
}

// Has this address paid for an order (the Shopify link's own table)? Then a sign-up makes them a Customer, not List, so
// they get the welcome email and never the "you haven't bought yet" ones (30 Dec 2026, HQ D-2026-548).
async function hasBought(env, email) {
  try { return !!(await env.FORMS.prepare("SELECT 1 AS ok FROM bridge_orders WHERE email = ? AND paid = 1 LIMIT 1").bind(email).first()); }
  catch (e) { return false; }   // the table does not exist yet: nobody has bought
}

// Returns the status kept on the row: ok:new, ok:existing, skip:unsubscribed, rejected:<code>, fail:<code>, or pending (no key yet).
export async function sendToLoops(env, form, country, f, at) {
  if (!env.LOOPS_API_KEY) return "pending";
  try {
    const found = await loops(env, "GET", `/contacts/find?email=${encodeURIComponent(f.email)}`);
    if (found.status !== 200 || !Array.isArray(found.data)) return `fail:${found.status}`;
    const had = found.data[0];
    const fresh = contactFor(form, country, f, at);
    const bought = await hasBought(env, f.email);
    if (bought) fresh.userGroup = "Customer";
    if (!had) {
      const made = await loops(env, "POST", "/contacts/create", fresh);
      if (made.status === 200) return "ok:new";
      if (made.status === 409) return "ok:existing"; // created a moment ago by another request
      return made.status === 400 ? "rejected:400" : `fail:${made.status}`;
    }
    // Someone Loops already knows. Never re-subscribe a person who unsubscribed, never change "source",
    // never turn a Customer back into List. Only fill in what is empty.
    if (had.subscribed === false) return "skip:unsubscribed";
    const patch = { email: f.email };
    if (!had.signupAt) { const { email, source, userGroup, ...rest } = fresh; Object.assign(patch, rest); }
    if (!had.userGroup || (bought && had.userGroup === "List")) patch.userGroup = fresh.userGroup;
    if (Object.keys(patch).length === 1) return "ok:existing";
    const put = await loops(env, "PUT", "/contacts/update", patch);
    if (put.status === 200) return "ok:existing";
    return put.status === 400 ? "rejected:400" : `fail:${put.status}`;
  } catch (e) {
    return "fail:network";
  }
}

// The venue code email. Returns the status kept in _code: ok, rejected:<code> (left for a person), fail:<code> or
// pending (no key or no email id yet; the hourly run tries again).
export async function sendCode(env, f) {
  if (!env.LOOPS_API_KEY || !env.EVENT_CODE_EMAIL) return "pending";
  try {
    const r = await loops(env, "POST", "/transactional", {
      transactionalId: env.EVENT_CODE_EMAIL,
      email: f.email,
      dataVariables: { code: f.offer_code, venue: VENUE_AT[f.offer_code] || "at the tasting" },
    });
    if (r.status === 200) return "ok";
    return r.status === 400 || r.status === 404 ? `rejected:${r.status}` : `fail:${r.status}`;
  } catch (e) {
    return "fail:network";
  }
}
const due = (s) => !s || s === "pending" || String(s).startsWith("fail:");

// Sends what this row still owes Loops: the contact (unless already in), then the venue code email (if it carries one).
async function syncRow(env, id, form, country, f, at) {
  let status = f._loops;
  if (due(status)) {
    status = await sendToLoops(env, form, country, f, at);
    await env.FORMS.prepare("UPDATE submissions SET fields = json_set(fields, '$._loops', ?) WHERE id = ?").bind(status, id).run();
  }
  if (form === SIGNUP && f.offer_code && due(f._code)) {
    const code = await sendCode(env, f);
    await env.FORMS.prepare("UPDATE submissions SET fields = json_set(fields, '$._code', ?) WHERE id = ?").bind(code, id).run();
  }
  return status;
}

async function signup(req, env, ctx) {
  const ct = req.headers.get("content-type") || "";
  if (!ct.includes("application/x-www-form-urlencoded")) return new Response("Unsupported", { status: 415 });
  const origin = req.headers.get("origin");
  if (origin && origin !== ORIGIN) return new Response("Forbidden", { status: 403 });
  const body = await req.text();
  if (body.length > 8000) return new Response("Too large", { status: 413 });
  const p = new URLSearchParams(body);
  if (p.get("bot-field")) return new Response("ok", { status: 200 }); // honeypot: accept quietly, store nothing
  const email = cleanEmail(p.get("email"));
  if (!email) return new Response("invalid", { status: 422 });

  const oc = clip(p.get("offer_code"), 20).toUpperCase();
  const ev = VENUE_CODE.test(oc) ? oc : "";
  // Already stored: same answer, nothing new written. One exception: someone on the list who now signs up from a
  // venue card, and has never had a code email, gets a new row so the code email goes out.
  const prior = await env.FORMS.prepare("SELECT json_extract(fields, '$.offer_code') AS oc FROM submissions WHERE form = ? AND json_extract(fields, '$.email') = ? LIMIT 20").bind(SIGNUP, email).all();
  const rows = prior.results || [];
  if (rows.length && (!ev || rows.some((r) => r.oc))) return new Response("ok", { status: 200 });

  const fields = { email };
  for (const k of SIGNUP_KEYS) { const v = clip(p.get(k)); if (v) fields[k] = v; }
  delete fields.offer_code;
  if (ev) fields.offer_code = ev;
  const t = parseInt(p.get("t") || "", 10);
  const hour = await env.FORMS.prepare("SELECT COUNT(*) AS n FROM submissions WHERE form = ? AND created_at > ?").bind(SIGNUP, stamp(Date.now() - 3600e3)).first();
  const cap = parseInt(env.SIGNUP_HOURLY_CAP, 10) || HOURLY_CAP;
  let hold = "";
  if (!(t >= MIN_FILL_MS)) hold = "fast";
  else if (!origin) hold = "no-origin";
  else if (hour && hour.n >= cap) hold = "cap";
  fields._loops = hold ? `held:${hold}` : "pending";
  if (ev) fields._code = hold ? "held" : "pending";

  const country = (req.cf && req.cf.country) || null;
  const row = await env.FORMS.prepare("INSERT INTO submissions (form, country, fields) VALUES (?, ?, ?)").bind(SIGNUP, country, JSON.stringify(fields)).run();
  if (!hold) {
    const job = syncRow(env, row.meta.last_row_id, SIGNUP, country, fields, stamp(Date.now()));
    if (ctx && ctx.waitUntil) ctx.waitUntil(job); else await job;
  }
  return new Response("ok", { status: 200 }); // the visitor's answer never waits on Loops
}

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    if (u.hostname === "www.drinkspry.com") {
      u.hostname = "drinkspry.com";
      return Response.redirect(u.toString(), 301);
    }
    // Wholesale (18 Dec 2026): the old rep-only /stores page now points to the public /wholesale page (orders on Faire).
    if ((req.method === "GET" || req.method === "HEAD") && /^\/stores(?:\.html)?\/?$/.test(u.pathname)) {
      u.pathname = "/wholesale";
      return Response.redirect(u.toString(), 301);
    }
    if (req.method === "POST" && u.pathname === "/hooks/shopify") return handleShopifyWebhook(req, env, ctx); // bridge (2 of 3)
    if (req.method === "POST" && u.pathname === "/signup") {
      try { return await signup(req, env, ctx); } catch (e) { return new Response("error", { status: 500 }); }
    }
    if (req.method === "POST" && u.pathname === "/") {
      const ct = req.headers.get("content-type") || "";
      if (!ct.includes("application/x-www-form-urlencoded")) return new Response("Unsupported", { status: 415 });
      const body = await req.text();
      if (body.length > 8000) return new Response("Too large", { status: 413 });
      const p = new URLSearchParams(body);
      const form = p.get("form-name") || "";
      const keys = ALLOWED[form];
      if (!keys) return new Response("Unknown form", { status: 400 });
      if (p.get("bot-field")) return new Response("ok", { status: 200 }); // honeypot: accept quietly, store nothing
      const fields = {};
      for (const k of keys) { const v = p.get(k); if (v != null && v !== "") fields[k] = String(v).slice(0, 500); }
      // A ticked "Also send me Spry news" box (news=yes) with a usable address joins the list; no tick, no list.
      const email = fields.news === "yes" ? cleanEmail(fields.email) : "";
      if (email) fields._loops = "pending";
      const country = (req.cf && req.cf.country) || null;
      const row = await env.FORMS.prepare("INSERT INTO submissions (form, country, fields) VALUES (?, ?, ?)")
        .bind(form, country, JSON.stringify(fields)).run();
      if (email) {
        const job = syncRow(env, row.meta.last_row_id, form, country, { email }, stamp(Date.now())).catch(() => {});
        if (ctx && ctx.waitUntil) ctx.waitUntil(job); else await job;
      }
      return new Response("ok", { status: 200 });
    }
    if (req.method === "GET" || req.method === "HEAD") return (await landing(req, env, u)) || page(req, env); // HTML pages get the Meta pixel (see trackingAllowed)
    return env.ASSETS.fetch(req);
  },

  // Hourly: anything stored but not yet in Loops (key added later, Loops down, rate limit) is tried again.
  // Rows marked held:, skip: or rejected: are left for a person.
  async scheduled(_event, env) {
    // bridge (3 of 3): the order link's hourly work runs first, in its own try, so a sign-up error cannot skip it. It has
    // its own share of the call budget (at most 4 rows x 3 Loops calls); sign-up retries, code emails included, use at
    // most SWEEP_CALLS (30), so a run stays at or under 42 of the free plan's 50 external calls.
    try { await bridgeSweep(env); } catch (e) {}
    if (!env.LOOPS_API_KEY) return;
    const rows = await env.FORMS.prepare(
      "SELECT id, form, country, created_at, fields FROM submissions WHERE created_at < ? AND (json_extract(fields, '$._loops') = 'pending' OR json_extract(fields, '$._loops') LIKE 'fail:%' OR json_extract(fields, '$._code') = 'pending' OR json_extract(fields, '$._code') LIKE 'fail:%') ORDER BY id LIMIT ?"
    ).bind(stamp(Date.now() - 120e3), SWEEP_ROWS).all();
    let calls = 0;
    for (const r of rows.results || []) {
      let f; try { f = JSON.parse(r.fields); } catch (e) { continue; }
      const email = cleanEmail(f.email);
      if (!email || !SOURCES[r.form]) continue;
      const cost = (due(f._loops) ? 2 : 0) + (r.form === SIGNUP && f.offer_code && due(f._code) ? 1 : 0);
      if (calls + cost > SWEEP_CALLS) break;
      calls += cost;
      await syncRow(env, r.id, r.form, r.country, { ...f, email }, r.created_at);
    }
  },
};
