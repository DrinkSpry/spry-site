// Shopify to Loops link for drinkspry.com, for the reorder emails.
//
// It is one module for the site's existing Worker (drinkspry-site). It adds no Worker, no database, no domain and no
// new Loops key: it reuses the Worker's LOOPS_API_KEY secret and its D1 database (binding FORMS, spry-site-forms).
//
//   POST /hooks/shopify   Shopify webhooks (Settings > Notifications > Webhooks, JSON), checked against Shopify's signature
//       orders/paid, orders/updated, orders/cancelled   -> the order is stored; a counted order queues "order_placed"
//       fulfillments/create, fulfillments/update        -> shipped and delivered times; a delivered scan queues a delivery
//   hourly (the cron the Worker already has)            -> a shipped order with no delivered scan after EST_DELIVERY_DAYS
//                                                          queues a delivery marked estimated; queued rows go to Loops;
//                                                          buyer data past its keep period is deleted
//
// Who Loops hears about. Only a buyer who (1) ticked the marketing box on their latest paid order and (2) is not an advisor,
// friend, family, team or trade contact. Everyone else is stored here only, and NOTHING about them is written to Loops:
// no contact, no event, no field. One exception (30 Dec 2026, HQ D-2026-548): an unticked buyer who had already joined the
// list on this site is moved from userGroup "List" to "Customer", and nothing else, so the "you haven't bought yet" emails
// stop. Whether they joined is read from the site's own sign-ups first, so Loops never sees any other unticked address.
// Not counted at all: test, cancelled, refunded or unpaid orders; orders with no product charge (comps that paid only
// shipping); orders tagged venue-tasting, wholesale, trade, test, sample, staff or comp. A paid order
// tagged gift counts as "ordered again" (it stops the reorder asks) but never starts the emails.
//
// What reaches Loops (always one queue table, bridge_outbox, so nothing is sent twice and a Loops outage only delays things):
//   event order_placed          {orderNumber, orderCount, boxes, box, isSubscription}
//   event box_delivered         the buyer's FIRST delivered box       -> starts the first-box loop (L1, L2, L3, L5)
//   event repeat_box_delivered  any later delivered box               -> starts the box-two loop (L4)
//       both carry {orderNumber, orderCount, deliveredCount, boxes, box, deliveredOn, estimated, isSubscription}
//   contact fields   firstName, lastName, userGroup "Customer", orderCount, deliveredCount, isSubscriber, lastOrderNumber,
//                    lastOrderBoxes, lastBox, reorderUrl, firstOrderAt, lastOrderAt, lastDeliveredAt, reorderEmails
//   reorderEmails is the loops' own switch: true only for an eligible buyer. A buyer who stops being eligible (unticks on a
//   later order, is tagged a friend, has every order refunded) gets their numbers updated and reorderEmails false, and every
//   loop filter checks reorderEmails isTrue on all later steps, so anything still waiting for them stops.
//   A delivery Loops would hear of more than MAX_EVENT_AGE_DAYS late (a long outage, rows released after shadow) sends the
//   numbers only, never the event: a late event would start "three cans left?" after the box ran out.
//
// Switches (plain Worker variables, no secrets):
//   BRIDGE_MODE        "off" (default): a signed webhook is answered 200 and ignored
//                      "shadow": orders and queue rows are written, marked "shadow", and nothing is sent to Loops
//                      "on": queue rows are sent
//   EST_DELIVERY_DAYS  default 3        MAX_EVENT_AGE_DAYS  default 3        CART_DOMAIN  default spry-9197.myshopify.com
//   RETAIN_ORDER_DAYS  default 548 (18 months after a buyer's newest order)   RETAIN_LOG_DAYS  default 90
// Secrets: LOOPS_API_KEY (already set), SHOPIFY_WEBHOOK_SECRET (the signing key Shopify shows under its webhook list).
// Without SHOPIFY_WEBHOOK_SECRET every request is refused, whatever the mode.
//
// Private settings, never in this repository (it is public): who is never written to Loops. They live in one row of the
// D1 table bridge_settings (key "exclusions"), set by the team with the Cloudflare D1 connector, read on every run:
//   {"domains": [...],            email domains of the team and trade partners
//    "emailSha256": [...],        SHA-256 (hex) of lower-case addresses of the founder, advisors, family and team
//    "friendCodes": [...],        discount codes that mark a friends order
//    "countFriendCodeBuyers": false}   false (also when left out): a buyer who used a friends code is treated as a friend
//                                 and never written to Loops; true: treated like any other buyer
// Fail closed: if the row is missing, is not valid JSON, or a list is missing, empty (domains, emailSha256) or holds a bad
// value, nothing is sent to Loops and the reason is logged. Orders are still stored and queued, so nothing is lost: the
// next run after the row is fixed sends them.

const LOOPS = "https://app.loops.so/api/v1";
// The store's permanent domain (what Shopify's APIs and webhooks use, read 3 Dec 2026) and its branded myshopify domain.
// The header is only logged: the signature, made with this store's own key, is what proves the sender.
export const KNOWN_SHOPS = ["21y1pe-p0.myshopify.com", "spry-9197.myshopify.com"];
const ORDER_TAGS = ["venue-tasting", "wholesale", "trade", "test", "sample", "staff", "comp"];   // the order is not counted
const SOFT_TAGS = ["gift"];                                                                       // paid: counts as ordered again
const PERSON_TAGS = ["friend", "friends", "family", "team", "advisor", "investor", "press"];       // the person is never written to Loops
const LOOPS_FLAGS = ["isAdvisor", "isFriend", "isTrade"];                                          // set in Loops by the team
const PAID = ["paid", "partially_refunded"];
const MAX_BODY = 512 * 1024;
const MAX_TRIES = 30;          // hourly retries, then the row is marked dead for a person to look at
// Queue rows per hourly run. Each is at most 3 Loops calls; the sign-up retries use at most 15 rows x 2 = 30, so one run
// stays at or under 42 of the Workers free plan's 50 external calls. D1 calls have their own limit of 1,000.
export const SWEEP_ROWS = 4;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bridge_orders (
     order_id TEXT PRIMARY KEY, order_number TEXT, email TEXT NOT NULL, first_name TEXT, last_name TEXT,
     boxes INTEGER NOT NULL DEFAULT 0, box TEXT, cart TEXT, is_sub INTEGER NOT NULL DEFAULT 0, opted_in INTEGER NOT NULL DEFAULT 0,
     paid INTEGER NOT NULL DEFAULT 0, counted INTEGER NOT NULL DEFAULT 0, skip_reason TEXT, exclude_reason TEXT,
     discount_codes TEXT, created_at TEXT, updated_at TEXT, cancelled_at TEXT,
     shipped_at TEXT, delivered_at TEXT, delivered_estimated INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS idx_bridge_orders_email ON bridge_orders(email)`,
  `CREATE TABLE IF NOT EXISTS bridge_outbox (
     id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, order_id TEXT NOT NULL, email TEXT NOT NULL,
     status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), sent_at TEXT, UNIQUE(kind, order_id))`,
  `CREATE TABLE IF NOT EXISTS bridge_log (
     id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')), topic TEXT, note TEXT)`,
];
// The private settings table (see the top of this file). The team creates it with this same statement when it sets the row.
export const SETTINGS_TABLE = `CREATE TABLE IF NOT EXISTS bridge_settings (
     key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ','now')))`;
SCHEMA.push(SETTINGS_TABLE);
export const SETTINGS_KEY = "exclusions";
let schemaReady = false;
async function ensureSchema(db) {
  if (schemaReady) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  schemaReady = true;
}
export function resetForTests() { schemaReady = false; }

const mode = (env) => (["shadow", "on"].includes(env.BRIDGE_MODE) ? env.BRIDGE_MODE : "off");
const days = (v, d) => Math.max(1, parseInt(v, 10) || d);
const iso = (v) => { const d = new Date(v || Date.now()); return isNaN(d) ? new Date().toISOString() : d.toISOString(); };
const log = (db, topic, note) => db.prepare("INSERT INTO bridge_log (topic, note) VALUES (?, ?)").bind(topic, String(note).slice(0, 300)).run();
const listOf = (v) => String(v || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

// ---- Shopify's signature: base64 of HMAC-SHA256 over the raw body bytes, compared in constant time ----
export async function signatureOk(raw, header, secret) {
  if (!header || !secret) return false;
  const bytes = typeof raw === "string" ? new TextEncoder().encode(raw) : new Uint8Array(raw);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes));
  let bin = ""; for (const b of sig) bin += String.fromCharCode(b);
  const want = btoa(bin);
  if (want.length !== header.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ header.charCodeAt(i);
  return diff === 0;
}

export async function sha256hex(s) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(s).trim().toLowerCase())));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
// ---- the private settings: read from D1 on every run, checked strictly; anything wrong means nothing is sent ----
const HEX64 = /^[0-9a-f]{64}$/, DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/, CODE = /^[^\s,]{2,64}$/;
export async function loadSettings(db) {
  let row;
  try { row = await db.prepare("SELECT value FROM bridge_settings WHERE key = ?").bind(SETTINGS_KEY).first(); }
  catch (e) { return { ok: false, why: "settings table missing" }; }
  if (!row || row.value === null || row.value === undefined || row.value === "") return { ok: false, why: "settings missing" };
  let v; try { v = JSON.parse(row.value); } catch (e) { return { ok: false, why: "settings are not valid JSON" }; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, why: "settings are not a JSON object" };
  const list = (k, re, needOne) => {
    const a = v[k];
    if (!Array.isArray(a) || (needOne && !a.length)) return null;
    const out = a.map((x) => (typeof x === "string" ? x.trim().toLowerCase() : ""));
    return out.every((x) => re.test(x)) ? out : null;
  };
  const domains = list("domains", DOMAIN, true), hashes = list("emailSha256", HEX64, true), codes = list("friendCodes", CODE, false);
  if (!domains) return { ok: false, why: "settings: domains missing, empty or malformed" };
  if (!hashes) return { ok: false, why: "settings: emailSha256 missing, empty or malformed" };
  if (!codes) return { ok: false, why: "settings: friendCodes missing or malformed" };
  const count = v.countFriendCodeBuyers === undefined ? false : v.countFriendCodeBuyers;
  if (typeof count !== "boolean") return { ok: false, why: "settings: countFriendCodeBuyers is not true or false" };
  return { ok: true, domains, hashes, codes, countFriendCodeBuyers: count };
}

// An address on the never-write list, by its hash or its domain. Settings that are not ok match nobody here; the send
// side refuses to send at all in that case.
export async function listedAddress(s, email) {
  if (!email || !s || !s.ok) return "";
  if (s.domains.includes(email.split("@")[1] || "")) return "listed domain";
  return s.hashes.includes(await sha256hex(email)) ? "listed address" : "";
}
const codesOf = (r) => listOf(r.discount_codes);

// ---- what the link keeps from an order (pure, so the tests can read it) ----
const tagList = (t) => (Array.isArray(t) ? t : String(t || "").split(",")).map((x) => String(x).trim().toLowerCase()).filter(Boolean);

export function isSubscription(o) {
  const tags = tagList(o.tags);
  if (tags.some((t) => t.startsWith("subscription"))) return true;          // Shopify Subscriptions tags: "Subscription", "Subscription First Order", ...
  if (String(o.source_name || "").startsWith("subscription_contract")) return true; // renewals the app creates
  return (o.line_items || []).some((l) => l.selling_plan_allocation || l.selling_plan_id);
}

// The product charge after discounts, before shipping and tax (Shopify's subtotal). null when the payload has none.
function productCharge(o) {
  const v = o.subtotal_price ?? o.current_subtotal_price;
  return v === undefined || v === null || v === "" ? null : Number(v);
}

export function orderFacts(o) {
  let items = (o.line_items || []).filter((l) => l.variant_id && Number(l.quantity) > 0);
  const spry = items.filter((l) => String(l.sku || "").startsWith("SPRY-"));
  if (spry.length) items = spry;                            // anything else in the cart (none exists today) is left out of the box count
  const boxes = items.reduce((s, l) => s + Number(l.quantity), 0);
  const names = items.map((l) => String(l.variant_title || l.title || "").split(" / ")[0].trim()).filter(Boolean);
  const cust = o.customer || {};
  const consent = cust.email_marketing_consent && cust.email_marketing_consent.state;
  const tags = tagList(o.tags).concat(tagList(cust.tags));
  const codes = (o.discount_codes || []).map((d) => String((d && d.code) || d || "").trim().toLowerCase()).filter(Boolean);
  const product = productCharge(o);
  const f = {
    orderId: String(o.id), orderNumber: String(o.order_number || String(o.name || "").replace("#", "")),
    email: String(o.email || o.contact_email || cust.email || "").trim().toLowerCase(),
    firstName: String(cust.first_name || (o.shipping_address && o.shipping_address.first_name) || "").trim().slice(0, 60),
    lastName: String(cust.last_name || (o.shipping_address && o.shipping_address.last_name) || "").trim().slice(0, 60),
    boxes, box: [...new Set(names)].join(", ").slice(0, 120),
    cart: items.map((l) => `${l.variant_id}:${l.quantity}`).join(","),
    isSub: isSubscription(o),
    optedIn: o.buyer_accepts_marketing === true || consent === "subscribed",
    createdAt: iso(o.created_at), updatedAt: o.updated_at ? iso(o.updated_at) : null, cancelledAt: o.cancelled_at ? iso(o.cancelled_at) : null,
  };
  const orderTag = tags.find((t) => ORDER_TAGS.includes(t));
  f.skip = !f.email ? "no email" : o.test ? "test order" : f.cancelledAt ? "cancelled" : orderTag ? `tag ${orderTag}`
    : !PAID.includes(String(o.financial_status || "")) ? `not paid (${o.financial_status || "none"})`
    : !(Number(o.total_price) > 0) ? "nothing charged" : product !== null && !(product > 0) ? "no product charge (comp)"
    : boxes < 1 ? "no boxes" : "";
  const softTag = !f.skip && tags.find((t) => SOFT_TAGS.includes(t));
  f.paid = !f.skip;                                         // a real purchase: counts toward "ordered again"
  f.counted = f.paid && !softTag;                           // can start the emails
  f.soft = softTag ? `tag ${softTag}` : "";
  const personTag = tags.find((t) => PERSON_TAGS.includes(t));
  f.exclude = personTag ? `tag ${personTag}` : "";
  // Discount codes are kept as they are: whether one marks a friends order is decided when a row is sent, from the
  // private settings, so changing the friends codes or countFriendCodeBuyers also applies to orders already stored.
  f.codes = [...new Set(codes)].join(",").slice(0, 300);
  return f;
}

export function reorderUrl(env, cart) {
  const tags = "attributes%5Butm_source%5D=loops&attributes%5Butm_medium%5D=email&attributes%5Butm_campaign%5D=box1_reorder";
  return `https://${env.CART_DOMAIN || "spry-9197.myshopify.com"}/cart/${cart}?${tags}`;
}

// ---- queue ----
// Events are queued once per order. A "sync" (contact numbers only, no event) can be asked for again and goes back to pending.
async function enqueue(env, kind, orderId, email) {
  const status = mode(env) === "on" ? "pending" : "shadow";
  const sql = kind === "sync"
    ? "INSERT INTO bridge_outbox (kind, order_id, email, status) VALUES (?,?,?,?) ON CONFLICT(kind, order_id) DO UPDATE SET status = excluded.status, tries = 0, sent_at = NULL"
    : "INSERT INTO bridge_outbox (kind, order_id, email, status) VALUES (?,?,?,?) ON CONFLICT(kind, order_id) DO NOTHING";
  const r = await env.FORMS.prepare(sql).bind(kind, orderId, email, status).run();
  return r.meta && r.meta.changes ? status : "already queued";
}

async function onOrder(env, o, s) {
  const f = orderFacts(o);
  if (!f.orderId || f.orderId === "undefined") return "no order id";
  if (!f.exclude) f.exclude = await listedAddress(s, f.email);   // settings not ok: checked again before anything is sent
  const friends = s && s.ok && listOf(f.codes).some((c) => s.codes.includes(c));
  const db = env.FORMS;
  const had = await db.prepare("SELECT * FROM bridge_orders WHERE order_id = ?").bind(f.orderId).first();
  if (!had) {
    if (!f.email) return `skipped #${f.orderNumber}: no email`;
    const keepName = f.optedIn && !f.exclude;              // names are kept only for buyers Loops may hear about
    await db.prepare(
      "INSERT INTO bridge_orders (order_id, order_number, email, first_name, last_name, boxes, box, cart, is_sub, opted_in, paid, counted, skip_reason, exclude_reason, discount_codes, created_at, updated_at, cancelled_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(order_id) DO NOTHING"
    ).bind(f.orderId, f.orderNumber, f.email, keepName ? f.firstName : null, keepName ? f.lastName : null, f.boxes, f.box, f.cart,
      f.isSub ? 1 : 0, f.optedIn ? 1 : 0, f.paid ? 1 : 0, f.counted ? 1 : 0, f.skip || f.soft || null, f.exclude || null, f.codes || null, f.createdAt, f.updatedAt, f.cancelledAt).run();
    const who = (f.exclude ? ` excluded=${f.exclude}` : "") + (friends ? " friends-code" : "");
    if (!f.paid) return `stored, not counted #${f.orderNumber}: ${f.skip}${who}`;
    if (!f.counted) return `stored, ordered again only #${f.orderNumber}: ${f.soft} sync ${await enqueue(env, "sync", f.orderId, f.email)}${who}`;
    return `order_placed #${f.orderNumber} ${await enqueue(env, "order_placed", f.orderId, f.email)} sub=${f.isSub} optedIn=${f.optedIn}${who}`;
  }
  // Seen before. An update older than the one stored is ignored (Shopify does not promise order); consent and the first
  // details stay as first stored; a subscription mark only ever switches on; an exclusion, once found, stays.
  if (f.updatedAt && had.updated_at && f.updatedAt < had.updated_at) return `older update ignored #${had.order_number}`;
  const counted = f.counted ? 1 : 0, paid = f.paid ? 1 : 0, isSub = had.is_sub || f.isSub ? 1 : 0, exclude = had.exclude_reason || f.exclude || null;
  const newer = f.updatedAt && f.updatedAt !== had.updated_at ? f.updatedAt : had.updated_at;
  if (counted === had.counted && paid === had.paid && isSub === had.is_sub && exclude === (had.exclude_reason || null) && (f.cancelledAt || null) === (had.cancelled_at || null)) {
    if (newer !== had.updated_at) await db.prepare("UPDATE bridge_orders SET updated_at = ? WHERE order_id = ?").bind(newer, f.orderId).run();
    return `no change #${had.order_number}`;
  }
  await db.prepare("UPDATE bridge_orders SET paid = ?, counted = ?, skip_reason = ?, is_sub = ?, cancelled_at = ?, exclude_reason = ?, updated_at = ?, first_name = CASE WHEN ? IS NULL THEN first_name END, last_name = CASE WHEN ? IS NULL THEN last_name END WHERE order_id = ?")
    .bind(paid, counted, f.skip || f.soft || null, isSub, f.cancelledAt, exclude, newer, exclude, exclude, f.orderId).run();
  if (counted && !had.counted) return `order_placed #${had.order_number} ${await enqueue(env, "order_placed", f.orderId, had.email)} (now counted)`;
  return `sync #${had.order_number} ${await enqueue(env, "sync", f.orderId, had.email)} counted=${counted} paid=${paid} sub=${isSub}`;
}

async function onFulfillment(env, f) {
  const db = env.FORMS, orderId = String(f.order_id);
  const row = await db.prepare("SELECT * FROM bridge_orders WHERE order_id = ?").bind(orderId).first();
  if (!row) return `fulfillment for an order the link has not seen (${orderId})`;
  if (["cancelled", "error", "failure"].includes(String(f.status))) return `fulfillment ${f.status} #${row.order_number}`;
  if (!row.shipped_at) await db.prepare("UPDATE bridge_orders SET shipped_at = ? WHERE order_id = ?").bind(iso(f.created_at), orderId).run();
  if (f.shipment_status !== "delivered") return `shipped #${row.order_number} (${f.shipment_status || "no scan yet"})`;
  if (!row.delivered_at) await db.prepare("UPDATE bridge_orders SET delivered_at = ?, delivered_estimated = 0 WHERE order_id = ?").bind(iso(f.updated_at), orderId).run();
  if (!row.counted) return `delivered, not counted #${row.order_number}`;
  return `box_delivered #${row.order_number} ${await enqueue(env, "box_delivered", orderId, row.email)}`;
}

// ---- Loops ----
async function loops(env, method, path, body, idem) {
  const init = { method, headers: { Authorization: `Bearer ${env.LOOPS_API_KEY}`, Accept: "application/json" } };
  if (body) { init.headers["Content-Type"] = "application/json"; init.body = JSON.stringify(body); }
  if (idem) init.headers["Idempotency-Key"] = idem.slice(0, 100);
  const r = await fetch(LOOPS + path, init);
  let data = null; try { data = await r.json(); } catch (e) {}
  return { status: r.status, data };
}

// The customer's numbers, counted fresh from the stored orders each time something is sent.
async function customer(env, email, s) {
  const all = (await env.FORMS.prepare("SELECT * FROM bridge_orders WHERE email = ? ORDER BY created_at, order_id").bind(email).all()).results || [];
  const paid = all.filter((r) => r.paid), counted = all.filter((r) => r.counted);
  if (!paid.length) return null;
  const last = counted[counted.length - 1], latest = paid[paid.length - 1];
  const delivered = counted.filter((r) => r.delivered_at).sort((a, b) => (a.delivered_at < b.delivered_at ? -1 : a.delivered_at > b.delivered_at ? 1 : 0));
  const named = [...paid].reverse().find((r) => r.first_name) || {};
  const c = { userGroup: "Customer", orderCount: paid.length, deliveredCount: delivered.length, isSubscriber: counted.some((r) => r.is_sub),
    firstOrderAt: paid[0].created_at, lastOrderAt: latest.created_at };
  if (named.first_name) c.firstName = named.first_name;
  if (named.last_name) c.lastName = named.last_name;
  if (last) Object.assign(c, { lastOrderNumber: last.order_number, lastOrderBoxes: last.boxes, lastBox: last.box || "", reorderUrl: reorderUrl(env, last.cart) });
  if (delivered.length) c.lastDeliveredAt = delivered[delivered.length - 1].delivered_at;
  const friends = all.some((r) => codesOf(r).some((x) => s.codes.includes(x)));
  const exclude = all.map((r) => r.exclude_reason).find(Boolean) || (await listedAddress(s, email))
    || (friends && !s.countFriendCodeBuyers ? FRIENDS_CODE : "");
  return { props: c, optedIn: !!latest.opted_in, exclude, delivered };
}

const FRIENDS_CODE = "friends code";
const forgetNames = (db, email) => db.prepare("UPDATE bridge_orders SET first_name = NULL, last_name = NULL WHERE email = ?").bind(email).run();
const verdict = (status) => (status === 200 || status === 409 ? "sent" : status === 400 ? "rejected:400" : `fail:${status}`);

// Sends one queue row with the private settings s. Returns the status to keep on the row.
export async function sendRow(env, row, s) {
  if (!s || !s.ok) return "waiting:settings";           // fail closed: without valid settings nothing is sent
  const db = env.FORMS;
  const order = await db.prepare("SELECT * FROM bridge_orders WHERE order_id = ?").bind(row.order_id).first();
  if (!order) return "dropped:no order";
  const cust = await customer(env, row.email, s);
  const inLoops = !!(await db.prepare("SELECT 1 AS ok FROM bridge_outbox WHERE email = ? AND status LIKE 'sent%' LIMIT 1").bind(row.email).first());
  const notHere = !cust ? "no paid order" : cust.exclude ? `excluded, ${cust.exclude}` : !cust.optedIn ? "marketing box unticked" : "";
  try {
    if (!inLoops) {
      if (notHere) {                                     // nothing about this buyer is ever written to Loops
        if (cust && cust.exclude && cust.exclude !== FRIENDS_CODE) await forgetNames(db, row.email);
        if (cust && !cust.exclude && row.kind !== "box_delivered" && (await joinedHere(db, row.email))) return await offTheList(env, row.email);
        return `dropped:${notHere}`;
      }
      if (row.kind !== "order_placed") {
        // The contact is made by order_placed. Nothing else may make it.
        const open = await db.prepare("SELECT 1 AS ok FROM bridge_outbox WHERE kind = 'order_placed' AND email = ? AND (status = 'pending' OR status LIKE 'fail:%') LIMIT 1").bind(row.email).first();
        return open ? "waiting:order_placed" : "dropped:no contact";
      }
    }
    const found = await loops(env, "GET", `/contacts/find?email=${encodeURIComponent(row.email)}`);
    if (found.status !== 200 || !Array.isArray(found.data)) return `fail:${found.status}`;
    const had = found.data[0] || null;
    const flag = had && LOOPS_FLAGS.find((k) => had[k] === true);
    if (!inLoops && flag) { await forgetNames(db, row.email); return `dropped:excluded, ${flag}`; }
    const eligible = !notHere && !flag;
    const props = cust ? { ...cust.props, reorderEmails: eligible } : { orderCount: 0, deliveredCount: 0, reorderEmails: false };
    const maxAge = days(env.MAX_EVENT_AGE_DAYS, 3) * 864e5;
    const stale = row.kind === "box_delivered" && !!order.delivered_at && Date.now() - Date.parse(order.delivered_at) > maxAge;
    // Numbers only, no event: a sync row; a buyer no longer eligible; an order that no longer counts; a delivery too old to start emails.
    if (row.kind === "sync" || !eligible || !order.counted || stale) {
      if (!had) return "dropped:no contact";             // never re-create a contact someone removed in Loops
      const v = verdict((await loops(env, "PUT", "/contacts/update", { email: row.email, ...props })).status);
      return v !== "sent" ? v : stale ? "sent:numbers only, delivery too old" : row.kind === "sync" ? "sent" : "sent:numbers only";
    }
    if (!had) {
      if (row.kind !== "order_placed") return "dropped:no contact";
      // New to Loops, ticked the box, not excluded. Someone Loops already knows keeps the setting they have there.
      const made = await loops(env, "POST", "/contacts/create", { email: row.email, source: "Shopify order", subscribed: true, ...props });
      if (made.status !== 200 && made.status !== 409) return verdict(made.status);
    }
    const seq = cust.delivered.findIndex((r) => r.order_id === order.order_id) + 1;
    const eventName = row.kind === "box_delivered" ? (seq > 1 ? "repeat_box_delivered" : "box_delivered") : row.kind;
    const paidSeq = (await db.prepare("SELECT COUNT(*) AS n FROM bridge_orders WHERE email = ? AND paid = 1 AND (created_at < ? OR (created_at = ? AND order_id <= ?))").bind(row.email, order.created_at, order.created_at, order.order_id).first()).n;
    const ev = { orderNumber: order.order_number, orderCount: paidSeq || cust.props.orderCount, boxes: order.boxes, box: order.box || "", isSubscription: !!order.is_sub };
    if (row.kind === "box_delivered") Object.assign(ev, { deliveredCount: seq || cust.props.deliveredCount, deliveredOn: String(order.delivered_at || "").slice(0, 10), estimated: !!order.delivered_estimated });
    const sent = await loops(env, "POST", "/events/send", { email: row.email, eventName, eventProperties: ev, ...props }, `${row.kind}:${order.order_id}`);
    return verdict(sent.status);
  } catch (e) {
    return "fail:network";
  }
}

// An unticked buyer who joined the list on the site before buying. The status starts "moved:", never "sent", so nothing
// later treats this person as someone whose numbers Loops may hold.
async function joinedHere(db, email) {
  return !!(await db.prepare("SELECT 1 AS ok FROM submissions WHERE json_extract(fields, '$.email') = ? AND json_extract(fields, '$._loops') LIKE 'ok:%' LIMIT 1").bind(email).first());
}
async function offTheList(env, email) {
  const found = await loops(env, "GET", `/contacts/find?email=${encodeURIComponent(email)}`);
  if (found.status !== 200 || !Array.isArray(found.data)) return `fail:${found.status}`;
  const had = found.data[0];
  if (!had || had.userGroup !== "List" || LOOPS_FLAGS.some((k) => had[k] === true)) return "dropped:marketing box unticked";
  const v = verdict((await loops(env, "PUT", "/contacts/update", { email, userGroup: "Customer" })).status);
  return v === "sent" ? "moved:off the list, marketing box unticked" : v;
}

async function deliver(env, row, s) {
  let status = await sendRow(env, row, s);
  const tries = row.tries + 1;
  if (status.startsWith("fail:") && tries >= MAX_TRIES) status = "dead:" + status.slice(5);
  if (status.startsWith("waiting:")) return status;      // not an attempt: the row stays as it is
  await env.FORMS.prepare("UPDATE bridge_outbox SET status = ?, tries = ?, sent_at = CASE WHEN ? LIKE 'sent%' THEN strftime('%Y-%m-%dT%H:%M:%SZ','now') ELSE sent_at END WHERE id = ?")
    .bind(status, tries, status, row.id).run();
  return status;
}

// ---- the two entry points the Worker calls ----
export async function handleShopifyWebhook(req, env, ctx) {
  if (!env.SHOPIFY_WEBHOOK_SECRET) return new Response("not configured", { status: 503 });
  const buf = await req.arrayBuffer();                   // the exact bytes Shopify signed
  if (buf.byteLength > MAX_BODY) return new Response("too large", { status: 413 });
  if (!(await signatureOk(buf, req.headers.get("X-Shopify-Hmac-Sha256"), env.SHOPIFY_WEBHOOK_SECRET))) return new Response("bad signature", { status: 401 });
  if (mode(env) === "off") return new Response("off", { status: 200 });   // signed, so Shopify keeps the webhook; nothing is stored
  const topic = req.headers.get("X-Shopify-Topic") || "";
  const shop = String(req.headers.get("X-Shopify-Shop-Domain") || "").toLowerCase();
  await ensureSchema(env.FORMS);
  try {
    const body = JSON.parse(new TextDecoder().decode(buf));
    let note = "ignored";
    const s = await loadSettings(env.FORMS);
    if (["orders/paid", "orders/updated", "orders/cancelled", "orders/create"].includes(topic)) note = await onOrder(env, body, s);
    else if (topic === "fulfillments/create" || topic === "fulfillments/update") note = await onFulfillment(env, body);
    if (shop && !KNOWN_SHOPS.concat(listOf(env.SHOP_DOMAINS)).includes(shop)) note = `[shop ${shop.slice(0, 60)}] ` + note;
    if (!s.ok) note += ` [${s.why}: stored, nothing sent]`;
    await log(env.FORMS, topic, note);
    if (mode(env) === "on" && / pending/.test(note)) {    // try the new row now; the hourly run retries if Loops is down
      const job = flush(env, 2, s).catch(() => {});
      if (ctx && ctx.waitUntil) ctx.waitUntil(job); else await job;
    }
    return new Response("ok", { status: 200 });
  } catch (e) {
    try { await log(env.FORMS, topic, "ERROR " + String(e && e.message || e)); } catch (e2) {}
    return new Response("error", { status: 500 });        // Shopify sends a failed webhook again
  }
}

async function flush(env, limit, s) {
  if (!env.LOOPS_API_KEY || mode(env) !== "on") return 0;
  if (!s) s = await loadSettings(env.FORMS);
  if (!s.ok) { await log(env.FORMS, "settings", `${s.why}: nothing sent, queued rows wait`); return 0; }
  // countFriendCodeBuyers switched to true after the link went live: rows dropped for the friends code go back in the
  // queue, so his answer is the one line that sets it. A delivery that is now more than MAX_EVENT_AGE_DAYS old still
  // sends the numbers only.
  if (s.countFriendCodeBuyers) {
    await env.FORMS.prepare("UPDATE bridge_outbox SET status = 'pending', tries = 0 WHERE status = ?").bind(`dropped:excluded, ${FRIENDS_CODE}`).run();
  }
  const due = (await env.FORMS.prepare(
    "SELECT * FROM bridge_outbox WHERE status = 'pending' OR status LIKE 'fail:%' ORDER BY CASE kind WHEN 'order_placed' THEN 0 ELSE 1 END, id LIMIT ?"
  ).bind(limit).all()).results || [];
  for (const row of due) await deliver(env, row, s);
  return due.length;
}

// Deletes buyer data past its keep period: every order and queue row of a buyer whose newest order is older than
// RETAIN_ORDER_DAYS, and log lines older than RETAIN_LOG_DAYS. Sign-ups are not touched.
export async function purge(env, now = Date.now()) {
  const db = env.FORMS;
  const orders = new Date(now - days(env.RETAIN_ORDER_DAYS, 548) * 864e5).toISOString();
  const logs = new Date(now - days(env.RETAIN_LOG_DAYS, 90) * 864e5).toISOString();
  const old = "SELECT email FROM bridge_orders GROUP BY email HAVING MAX(created_at) < ?";
  const a = await db.prepare(`DELETE FROM bridge_outbox WHERE email IN (${old})`).bind(orders).run();
  const b = await db.prepare(`DELETE FROM bridge_orders WHERE email IN (${old})`).bind(orders).run();
  const c = await db.prepare("DELETE FROM bridge_log WHERE at < ?").bind(logs).run();
  const n = (r) => (r.meta && r.meta.changes) || 0;
  return `purged orders=${n(b)} queue=${n(a)} log=${n(c)}`;
}

// Hourly. The bridge always gets its own SWEEP_ROWS, whatever the sign-up retries are doing.
export async function bridgeSweep(env, limit = SWEEP_ROWS) {
  if (mode(env) === "off" || limit < 1) return "off";
  await ensureSchema(env.FORMS);
  const wait = days(env.EST_DELIVERY_DAYS, 3);
  const cutoff = new Date(Date.now() - wait * 864e5).toISOString();
  const late = (await env.FORMS.prepare(
    "SELECT order_id, order_number, email FROM bridge_orders WHERE counted = 1 AND shipped_at IS NOT NULL AND shipped_at <= ? AND delivered_at IS NULL ORDER BY shipped_at LIMIT 3"
  ).bind(cutoff).all()).results || [];
  for (const r of late) {
    await env.FORMS.prepare("UPDATE bridge_orders SET delivered_at = ?, delivered_estimated = 1 WHERE order_id = ? AND delivered_at IS NULL").bind(new Date().toISOString(), r.order_id).run();
    await log(env.FORMS, "sweep", `box_delivered #${r.order_number} ${await enqueue(env, "box_delivered", r.order_id, r.email)} (estimated, no delivered scan in ${wait} days)`);
  }
  const sent = await flush(env, limit);
  const gone = await purge(env);
  return `estimated=${late.length} tried=${sent} ${gone}`;
}
