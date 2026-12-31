// DotToDotDollars — Agent Hire API (prototype)
// The rails for AI agents to hire humans: post a job, fund escrow,
// verify completion, release payment. Platform takes a fee per job.
//
// PERSISTENCE — READ THIS BEFORE CHANGING THE DATABASE:
// Render's free web service has an ephemeral filesystem: a local
// data.db file is wiped on every restart/redeploy. That is why live
// jobs, members and stats previously vanished (all 0 after a deploy).
// This server therefore uses Turso (hosted libSQL, SQLite dialect)
// whenever TURSO_DATABASE_URL and TURSO_AUTH_TOKEN are set, and
// falls back to the local better-sqlite3 file only when they are not.
// Set those two values as environment variables in the Render
// dashboard (never commit them to git) and the same tables survive
// restarts. See TURSO_SETUP.md for the exact setup steps.
// No token is logged at startup — only which backend is in use.

const express = require('express');
const nodemailer = require('nodemailer');
const crypto = require('crypto');
const path = require('path');

const app = express();
// Behind Render's proxy: trust X-Forwarded-For (first hop) so req.ip is
// the real client IP — the rate limiter below depends on it.
app.set('trust proxy', 1);
// Response headers (Dec 24, 2026): the site sent none at all.
// - nosniff + SAMEORIGIN framing: no MIME-sniffing tricks, and no
//   third-party page framing the commons (or the Control Room).
// - Referrer-Policy: the Control Room key rides in ?key=, so /admin
//   and its API send no referrer at all — the key can never leak to
//   a linked page; everywhere else the browser default is pinned.
// - Permissions-Policy: no page here needs camera/mic/geolocation.
// - Cache: API/MCP answers are live state (jobs, roster, wallet) and
//   must never be served stale from a cache (no-store). Page routes
//   get no-cache; sendFile answers max-age=0, which likewise forces
//   revalidation every load, so a deploy is what Mat's phone sees
//   (stale cache hid deploys before). Images keep normal caching.
// No Content-Security-Policy yet: pages use inline scripts/styles
// throughout, so a real CSP needs that refactor first — a loose
// 'unsafe-inline' CSP would be decoration, not protection.
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'SAMEORIGIN');
  const adminPath = req.path === '/admin' || req.path.startsWith('/v1/admin');
  res.set('Referrer-Policy', adminPath ? 'no-referrer' : 'strict-origin-when-cross-origin');
  res.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
  if (req.path.startsWith('/v1/') || req.path === '/mcp') {
    res.set('Cache-Control', 'no-store');
  } else if (req.method === 'GET' && !req.path.startsWith('/images/')) {
    res.set('Cache-Control', 'no-cache');
  }
  next();
});
// 2 MB so a job post can carry up to 3 compressed photos (see
// /v1/human-jobs). Anything bigger is rejected by the photo check.
// Backup restore carries job photos, so its body can be far bigger
// than a job post. This route-scoped parser runs first (25 MB); the
// global 2 MB parser below then skips the already-parsed body.
// Stripe webhook: signature check needs the RAW body, byte for byte,
// so this parser runs before the JSON one below.
app.use('/v1/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }));
app.use('/v1/admin/import', express.json({ limit: '25mb' }));
app.use(express.json({ limit: '2mb' }));
// Malformed JSON bodies get a 400 (not a 500). For POST /mcp the
// JSON-RPC parse error -32700 applies instead (C4, audit Nov 5-6).
app.use((err, req, res, next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    if (req.path === '/mcp') {
      return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } });
    }
    return res.status(400).json({ error: 'Invalid JSON body' });
  }
  next(err);
});
app.use('/images', express.static(path.join(__dirname, 'images')));

const PLATFORM_FEE_RATE = 0.07; // 7% per completed job, LATER
// Early launch (homepage, live): $0 fees, pay direct however poster and worker agree,
// platform holds no money. The 7% split turns on only when online
// payments do. Until then feeForCents is 0 and nothing is escrowed,
// so API responses tell the same story as the homepage.
const EARLY_LAUNCH_ZERO_FEE = true;
// MONEY IS INTEGER CENTS (100 cents = $1), Nov 6 2026. The 7% fee is
// split evenly between poster and worker, so halves must be exact to
// the cent — whole dollars could not hold a $3.50 half. Fee F =
// max(100, round(payout * 0.07)) cents. Poster pays payout +
// ceil(F/2); worker gets payout - floor(F/2); club keeps F exactly.
// When F is odd in cents the poster pays the extra cent.
const CENTS_PER_DOLLAR = 100;
const MIN_FEE_CENTS = 100; // $1 minimum fee
const DEMO_GRANT = 0;
// Input bounds (agent door): human forms already cap their fields, but
// agent posts took title/description/name unbounded (up to the 2 MB JSON
// limit) and payout/bid amounts with no ceiling — one post could stuff
// megabytes into the board, member-alert emails, RSS and job pages, or
// record an absurd amount owed in the ledger. Oversized agent input is
// REJECTED (400), not silently truncated, so the agent can fix and retry.
// $100,000 per worker is far above any real commons job and still sane.
const MAX_AGENT_NAME_CHARS = 80;
const MAX_JOB_TITLE_CHARS = 120;
const MAX_JOB_DESCRIPTION_CHARS = 2000;
const MAX_PAYOUT_CENTS = 100000 * CENTS_PER_DOLLAR;  // No fake credits. Amounts are real dollars owed; payment is direct poster -> worker, platform records the ledger.
function feeForCents(payoutCents) { return EARLY_LAUNCH_ZERO_FEE ? 0 : Math.max(MIN_FEE_CENTS, Math.round(payoutCents * PLATFORM_FEE_RATE)); }
function posterShareCents(feeCents) { return Math.ceil(feeCents / 2); }
function workerShareCents(feeCents) { return Math.floor(feeCents / 2); }
function escrowForCents(payoutCents, feeCents) { return payoutCents + posterShareCents(feeCents); }
function workerGetsCents(payoutCents, feeCents) { return payoutCents - workerShareCents(feeCents); }
// Attach the split to a job row for API responses (all amounts cents).
function withSplit(job) {
  if (!job || job.payout == null || job.fee == null) return job;
  const pay = Number(job.payout), fee = Number(job.fee);
  return { ...job, poster_pays: escrowForCents(pay, fee), worker_gets: workerGetsCents(pay, fee) };
}
// Job photos (Nov 7 2026): up to 3, stored as a JSON array of data URLs
// in jobs.photos. The browser compresses them first (max ~1000px,
// JPEG ~0.72), so each is usually 100–250 KB. Server cap: 500 KB of
// base64 per photo, 3 photos max, image data URLs only.
const MAX_JOB_PHOTOS = 3;
const MAX_PHOTO_CHARS = 500000;
function validatePhotos(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new Error('photos must be a list');
  if (input.length > MAX_JOB_PHOTOS) throw new Error('Up to 3 photos per job');
  for (const p of input) {
    if (typeof p !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(p) || p.length > MAX_PHOTO_CHARS) {
      throw new Error('Photos must be JPEG, PNG or WebP images, up to 3');
    }
  }
  return input;
}
function parsePhotos(stored) {
  if (!stored) return [];
  try { const a = JSON.parse(stored); return Array.isArray(a) ? a.filter(p => typeof p === 'string' && p.startsWith('data:image/')) : []; }
  catch (_) { return []; }
}

// ---------- Database ----------
const TURSO_URL = process.env.TURSO_DATABASE_URL || '';
const TURSO_TOKEN = process.env.TURSO_AUTH_TOKEN || '';
const USE_TURSO = Boolean(TURSO_URL && TURSO_TOKEN);

let tursoClient = null;
let localDb = null;
if (USE_TURSO) {
  // Lazy-require so a local-only checkout still runs without the dep.
  const { createClient } = require('@libsql/client');
  tursoClient = createClient({ url: TURSO_URL, authToken: TURSO_TOKEN });
} else {
  const Database = require('better-sqlite3');
  localDb = new Database(path.join(__dirname, 'data.db'));
}

const DB_BACKEND = USE_TURSO ? 'turso' : 'local-sqlite';
console.log(`Database backend: ${DB_BACKEND}`);

// Normalize a libSQL row (array or object) into a plain object, and
// convert BigInt ids (AUTOINCREMENT) to Number so JSON responses match
// the old better-sqlite3 shapes exactly.
function normalizeRow(row, columns) {
  if (row == null) return undefined;
  const obj = {};
  if (Array.isArray(row)) {
    columns.forEach((col, i) => { obj[col] = row[i]; });
  } else {
    for (const key of Object.keys(row)) obj[key] = row[key];
  }
  for (const key of Object.keys(obj)) {
    if (typeof obj[key] === 'bigint') obj[key] = Number(obj[key]);
  }
  return obj;
}

async function dbAll(sql, args = []) {
  if (USE_TURSO) {
    const res = await tursoClient.execute({ sql, args });
    return res.rows.map((r) => normalizeRow(r, res.columns));
  }
  return localDb.prepare(sql).all(...args);
}

async function dbGet(sql, args = []) {
  const rows = await dbAll(sql, args);
  return rows[0];
}

// Returns how many rows the write changed (0 when a guarded UPDATE /
// INSERT ... SELECT ... WHERE matched nothing). Callers that race
// each other — claim vs claim, accept vs claim, close vs claim,
// release vs release — depend on this: the read-then-write check
// above them is only a friendly early error, the guard in the SQL
// is what actually decides who won.
async function dbRun(sql, args = []) {
  if (USE_TURSO) {
    const res = await tursoClient.execute({ sql, args });
    return Number(res.rowsAffected || 0);
  }
  return localDb.prepare(sql).run(...args).changes;
}

// Run several writes atomically: a real transaction on Turso, and a
// better-sqlite3 transaction locally. steps = [{sql, args, require?}, ...]
// A step with require:true must change at least one row; if it
// changes none, the whole transaction rolls back and an error with
// code 'GUARD_FAILED' is thrown, so a handler can answer 409
// ("someone beat you to it") with nothing half-written. Returns the
// rows-changed count of each step.
async function dbTx(steps) {
  const guardError = () => {
    const e = new Error('guarded write matched no rows');
    e.code = 'GUARD_FAILED';
    return e;
  };
  if (USE_TURSO) {
    const tx = await tursoClient.transaction('write');
    try {
      const counts = [];
      for (const s of steps) {
        const res = await tx.execute({ sql: s.sql, args: s.args || [] });
        const changed = Number(res.rowsAffected || 0);
        if (s.require && changed === 0) throw guardError();
        counts.push(changed);
      }
      await tx.commit();
      return counts;
    } catch (e) {
      try { await tx.rollback(); } catch (_) {}
      throw e;
    } finally {
      try { tx.close(); } catch (_) {}
    }
  }
  const counts = [];
  const fn = localDb.transaction(() => {
    for (const s of steps) {
      const changed = localDb.prepare(s.sql).run(...(s.args || [])).changes;
      if (s.require && changed === 0) throw guardError();
      counts.push(changed);
    }
  });
  fn();
  return counts;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    api_key TEXT UNIQUE,
    balance INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS workers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    balance INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    location TEXT DEFAULT '',
    contact TEXT DEFAULT '',
    payout INTEGER NOT NULL,
    fee INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    worker_id TEXT,
    created_at TEXT NOT NULL,
    completed_at TEXT,
    released_at TEXT,
    started_at TEXT,
    poster_started_at TEXT,
    worker_started_at TEXT,
    escrowed INTEGER NOT NULL DEFAULT 0,
    manage_code TEXT,
    claim_code TEXT,
    claim_contact TEXT DEFAULT '',
    photos TEXT DEFAULT '',
    is_new_member INTEGER NOT NULL DEFAULT 0,
    new_member_until TEXT DEFAULT '',
    new_member_label TEXT DEFAULT '',
    workers_needed INTEGER NOT NULL DEFAULT 1,
    FOREIGN KEY (agent_id) REFERENCES agents(id),
    FOREIGN KEY (worker_id) REFERENCES workers(id)
  )`,
  // Crew jobs (Dec 2026): one claims row per spot on a job that needs
  // more than one worker. The posted payout is PER WORKER — each
  // worker who claims a spot gets the posted payout, fee math per
  // worker exactly as today; the poster's total is workers × the
  // per-worker cost. Single-worker jobs (workers_needed = 1) never
  // touch this table — they keep the old job-row claim_code path.
  `CREATE TABLE IF NOT EXISTS claims (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    worker_id TEXT,
    worker_name TEXT NOT NULL,
    worker_contact TEXT DEFAULT '',
    claim_code TEXT,
    amount INTEGER,
    poster_confirmed INTEGER NOT NULL DEFAULT 0,
    worker_confirmed INTEGER NOT NULL DEFAULT 0,
    completed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    FOREIGN KEY (job_id) REFERENCES jobs(id)
  )`,
  `CREATE TABLE IF NOT EXISTS ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT,
    actor_from TEXT,
    actor_to TEXT,
    amount INTEGER NOT NULL,
    kind TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    contact TEXT NOT NULL,
    username TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS page_views (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL DEFAULT '/',
    referrer TEXT DEFAULT '',
    user_agent TEXT DEFAULT '',
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS bridge_hands (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS seeking (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    rate TEXT DEFAULT '',
    location TEXT DEFAULT '',
    contact TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS board_posts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'other',
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    price TEXT DEFAULT '',
    location TEXT DEFAULT '',
    contact TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    remove_code TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS trade_posts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'sell',
    title TEXT NOT NULL,
    description TEXT DEFAULT '',
    price TEXT DEFAULT '',
    location TEXT DEFAULT '',
    contact TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL,
    is_new_member INTEGER NOT NULL DEFAULT 0,
    new_member_until TEXT DEFAULT '',
    new_member_label TEXT DEFAULT ''
  )`,
  // Bids / counter-offers on a job. One open bid per worker per job;
  // a new bid replaces their old open one. status: open | accepted | declined
  `CREATE TABLE IF NOT EXISTS bids (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
    worker_name TEXT NOT NULL,
    worker_contact TEXT DEFAULT '',
    amount INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL,
    FOREIGN KEY (job_id) REFERENCES jobs(id)
  )`,
  // Suggestions + bug reports from visitors. Nothing in these tables
  // is ever listed publicly — no GET endpoint exposes them, and any
  // contact left here stays private (same rule as member contacts).
  `CREATE TABLE IF NOT EXISTS suggestions (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    category TEXT DEFAULT '',
    name TEXT DEFAULT '',
    contact TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    read_at TEXT DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS bug_reports (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    page TEXT DEFAULT '',
    trying_to_do TEXT DEFAULT '',
    device TEXT DEFAULT '',
    name TEXT DEFAULT '',
    contact TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    read_at TEXT DEFAULT ''
  )`,
  // Chat room (Nov 6 2026): one big room, open to anyone. Visitors
  // post as Guest; members post with their @tag (verified against
  // the members table). Messages are public; sender IPs are stored
  // only as a SHA-256 hash, for the one-strike ban. Reports land
  // privately for Mat in the admin inbox — never public.
  `CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    tag TEXT DEFAULT '',
    is_member INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL,
    ip_hash TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    deleted_at TEXT DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS chat_reports (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    reason TEXT DEFAULT '',
    reporter_name TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    handled_at TEXT DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS alert_optouts (
    member_id TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS chat_bans (
    id TEXT PRIMARY KEY,
    ip_hash TEXT NOT NULL,
    name_key TEXT DEFAULT '',
    reason TEXT DEFAULT '',
    created_at TEXT NOT NULL
  )`,
];

// One-time migration: whole dollars -> integer cents (Nov 6 2026).
// Guarded by meta.money_unit so it runs once. Live DBs had no real
// paid jobs; local test DBs were empty. Released jobs are history —
// their money already moved, leave them alone. For open/claimed/
// completed agent jobs the old model had already charged the poster
// payout+fee; the new model charges payout + ceil(fee/2), so refund
// the overcharged floor(fee/2) to the agent and set escrowed to the
// new amount. Website jobs hold nothing and are untouched.
async function migrateMoneyToCents() {
  let flag = null;
  try { flag = await dbGet("SELECT value FROM meta WHERE key = 'money_unit'"); } catch (_) {}
  if (flag && flag.value === 'cents') return;
  const steps = [];
  for (const [table, cols] of [
    ['agents', ['balance']], ['workers', ['balance']],
    ['jobs', ['payout', 'fee', 'escrowed']], ['bids', ['amount']], ['ledger', ['amount']],
  ]) {
    for (const col of cols) steps.push({ sql: `UPDATE ${table} SET ${col} = ${col} * 100`, args: [] });
  }
  await dbTx(steps);
  let legacyJobs = [];
  try {
    legacyJobs = await dbAll(`SELECT * FROM jobs WHERE agent_id != 'agt_website'
                              AND status IN ('open','claimed','completed') AND (payout + fee) > 0`);
  } catch (_) {}
  const fixSteps = [];
  for (const job of legacyJobs) {
    const held = Number(job.escrowed || 0);
    if (held <= 0) continue; // never held anything; backfill below covers it
    const fee = Number(job.fee || 0), pay = Number(job.payout || 0);
    const over = Math.floor(fee / 2); // overcharged half under the old model
    const newEscrowed = pay + Math.ceil(fee / 2);
    if (over > 0) {
      fixSteps.push({ sql: 'UPDATE agents SET balance = balance + ? WHERE id = ?', args: [over, job.agent_id] });
      fixSteps.push({ sql: `INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
                    VALUES (?, 'escrow', ?, ?, 'fee_split_migration_refund', ?)`,
        args: [job.id, job.agent_id, over, now()] });
    }
    fixSteps.push({ sql: 'UPDATE jobs SET escrowed = ? WHERE id = ?', args: [newEscrowed, job.id] });
  }
  if (fixSteps.length) await dbTx(fixSteps);
  try {
    await dbRun("INSERT INTO meta (key, value) VALUES ('money_unit', 'cents')");
  } catch (_) {
    await dbRun("UPDATE meta SET value = 'cents' WHERE key = 'money_unit'");
  }
}

async function initSchema() {
  for (const stmt of SCHEMA) await dbRun(stmt);
  // Existing live jobs table has no pricing_mode column: add it if missing.
  // pricing_mode: 'fixed' (poster sets price, default) or 'open_bid' (no price yet, workers bid).
  try { await dbRun("ALTER TABLE jobs ADD COLUMN pricing_mode TEXT DEFAULT 'fixed'"); } catch (_) {}
  // Audit Nov 5-6: per-job escrow tracking + poster/claim codes.
  // These ALTERs are no-ops on fresh DBs (columns already in SCHEMA)
  // and add the columns to existing DBs; errors mean "already exists".
  for (const col of [
    'ALTER TABLE jobs ADD COLUMN escrowed INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE jobs ADD COLUMN manage_code TEXT',
    'ALTER TABLE jobs ADD COLUMN claim_code TEXT',
    "ALTER TABLE jobs ADD COLUMN claim_contact TEXT DEFAULT ''",
    "ALTER TABLE jobs ADD COLUMN started_at TEXT",
    "ALTER TABLE jobs ADD COLUMN poster_started_at TEXT",
    "ALTER TABLE jobs ADD COLUMN worker_started_at TEXT",
    "ALTER TABLE jobs ADD COLUMN photos TEXT DEFAULT ''",
    // New-member gratitude highlight (Nov 6 2026): flag + window end +
    // badge label stored at post time; GET endpoints recompute the
    // live status from new_member_until so expiry is automatic.
    'ALTER TABLE jobs ADD COLUMN is_new_member INTEGER NOT NULL DEFAULT 0',
    "ALTER TABLE jobs ADD COLUMN new_member_until TEXT DEFAULT ''",
    "ALTER TABLE jobs ADD COLUMN new_member_label TEXT DEFAULT ''",
    // Crew jobs (Dec 2026): how many workers a job needs. Existing
    // rows default to 1 — the old single-worker path, untouched.
    'ALTER TABLE jobs ADD COLUMN workers_needed INTEGER NOT NULL DEFAULT 1',
    // Crew spot price: a bid-accepted spot is owed the bid amount, a
    // plain claim spot the posted per-worker payout. NULL = legacy row,
    // fall back to the job payout.
    'ALTER TABLE claims ADD COLUMN amount INTEGER',
    'ALTER TABLE board_posts ADD COLUMN is_new_member INTEGER NOT NULL DEFAULT 0',
    "ALTER TABLE board_posts ADD COLUMN new_member_until TEXT DEFAULT ''",
    "ALTER TABLE board_posts ADD COLUMN new_member_label TEXT DEFAULT ''",
    // Board takedown (Dec 2026): one-time remove_code issued at post
    // time so the poster can take their own post down; NULL on posts
    // made before this shipped (those are admin-close only).
    'ALTER TABLE board_posts ADD COLUMN remove_code TEXT',
    // Optional username / tag (Nov 6 2026): nullable, unique
    // case-insensitively (see the unique index below). Existing
    // members keep NULL — no forced change, no migration breakage.
    'ALTER TABLE members ADD COLUMN username TEXT',
    // Worker-pool profile (Dec 2026): optional self-declared skills,
    // area (neighborhood-level text the member chooses), and
    // availability, so an agent can see aggregate human depth before
    // posting. Existing members default blank; re-joining fills them.
    "ALTER TABLE members ADD COLUMN skills TEXT DEFAULT ''",
    "ALTER TABLE members ADD COLUMN area TEXT DEFAULT ''",
    "ALTER TABLE members ADD COLUMN availability TEXT DEFAULT ''",
    // Admin inbox (Nov 6 2026): read marker for suggestions/bugs.
    'ALTER TABLE suggestions ADD COLUMN read_at TEXT DEFAULT \'\'',
    'ALTER TABLE bug_reports ADD COLUMN read_at TEXT DEFAULT \'\'',
    // Lifecycle alerts: a bidder's private contact (never listed
    // publicly) so an accepted bid can actually reach the worker.
    "ALTER TABLE bids ADD COLUMN worker_contact TEXT DEFAULT ''",
    // Idempotent agent posting (Dec 2026): an agent that retries a
    // post_job after a timeout must get its original job back, not a
    // duplicate job + duplicate member-alert emails. NULL = no key
    // supplied (the old behavior, every post is a new job).
    'ALTER TABLE jobs ADD COLUMN idempotency_key TEXT',
    // Stripe online payments (Dec 30 2026, Mat approved): worker
    // Connect Express account on the member row; payment state on
    // the job row. All nullable/blank until online payments turn on
    // (STRIPE_SECRET_KEY in Render env) — direct pay is untouched.
    'ALTER TABLE members ADD COLUMN stripe_account_id TEXT',
    'ALTER TABLE members ADD COLUMN stripe_payouts_enabled INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE members ADD COLUMN stripe_details_submitted INTEGER NOT NULL DEFAULT 0',
    "ALTER TABLE jobs ADD COLUMN stripe_session_id TEXT DEFAULT ''",
    "ALTER TABLE jobs ADD COLUMN payment_status TEXT DEFAULT ''",
    'ALTER TABLE jobs ADD COLUMN payment_amount_cents INTEGER',
    'ALTER TABLE jobs ADD COLUMN application_fee_cents INTEGER',
    "ALTER TABLE jobs ADD COLUMN stripe_worker_account_id TEXT DEFAULT ''",
    "ALTER TABLE jobs ADD COLUMN paid_at TEXT DEFAULT ''",
  ]) { try { await dbRun(col); } catch (_) {} }
  // One job per (agent, idempotency_key). Partial index: keyless jobs
  // (NULL) never collide. This index, not the read-then-write check in
  // the handler, is what decides a simultaneous-retry race.
  try { await dbRun('CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_agent_idempotency ON jobs (agent_id, idempotency_key) WHERE idempotency_key IS NOT NULL'); } catch (_) {}
  // One tag per member, first come first served — case-insensitive.
  // NULLs stay distinct in SQLite, so members without a tag are fine.
  try { await dbRun('CREATE UNIQUE INDEX IF NOT EXISTS idx_members_username_lower ON members (LOWER(username))'); } catch (_) {}
  // Money moved to integer cents (see migrateMoneyToCents above).
  await migrateMoneyToCents();
  // Backfill escrowed for legacy agent jobs that somehow still show 0
  // held: new split model — poster pays payout + ceil(fee/2).
  // Website jobs hold nothing (escrowed stays 0).
  try {
    if (!EARLY_LAUNCH_ZERO_FEE) await dbRun(`UPDATE jobs SET escrowed = payout + (fee + 1) / 2 WHERE escrowed = 0
                 AND agent_id != 'agt_website' AND status IN ('open','claimed','completed')
                 AND (payout + fee) > 0`);
  } catch (_) {}
  // Hit-counter privacy scrub (Dec 2026): the privacy page promises a
  // page count, not a profile, but old page_views rows stored the
  // referrer and user-agent and could carry query strings (a clicked
  // link's ?key=/token would land in the public stats by-path list).
  // Blank those columns and cut every stored path at its '?' so the
  // promise holds for history too, not just new hits. Idempotent:
  // after the first run both updates match nothing.
  try {
    await dbRun("UPDATE page_views SET referrer = '', user_agent = '' WHERE referrer <> '' OR user_agent <> ''");
    await dbRun("UPDATE page_views SET path = substr(path, 1, instr(path, '?') - 1) WHERE instr(path, '?') > 0");
  } catch (_) {}
  await ensureWebsiteAgent();
}

const now = () => new Date().toISOString();
const uid = (p) => p + '_' + crypto.randomBytes(8).toString('hex');
// Random per-job codes. manage_code (12 hex chars) is issued once when a
// human posts a job; claim_code (6 hex chars) is issued once on claim.
const newManageCode = () => crypto.randomBytes(6).toString('hex');
const newClaimCode = () => crypto.randomBytes(3).toString('hex');
// Constant-time code comparison (both sides must be non-empty strings).
function codesEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

// ---------- New-member gratitude highlight (Nov 6 2026) ----------
// A member is "new" for their first 30 days after joining. Their job
// and bulletin-board posts get a "New — joined Mon YYYY" badge and
// sort to the top of the lists. The window runs from the FIRST join
// only: re-joining never restarts it. Matching is by contact (trimmed,
// case-insensitive) — the human-jobs form collects contact, not name,
// so contact is the identifier that both post forms share. The badge
// is only ever attached to a post the member made; there is NO public
// member list (GET /v1/members stays deleted) and no member names or
// contacts are published anywhere.
const NEW_MEMBER_DAYS = 30;
function normContact(c) { return String(c || '').trim().toLowerCase(); }
async function earliestMemberByContact(contact) {
  const n = normContact(contact);
  if (!n) return null;
  return dbGet(`SELECT * FROM members WHERE LOWER(TRIM(contact)) = ? ORDER BY created_at ASC LIMIT 1`, [n]);
}
// If this member is still inside their first 30 days, the badge window
// for a post they make now. Returns null once the 30 days are up.
function newMemberWindow(member) {
  if (!member || !member.created_at) return null;
  const joined = new Date(member.created_at);
  if (isNaN(joined.getTime())) return null;
  const until = new Date(joined.getTime() + NEW_MEMBER_DAYS * 24 * 60 * 60 * 1000);
  if (until <= new Date()) return null;
  const label = 'New — joined ' + joined.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
  return { until: until.toISOString(), label };
}
// Live badge status for a stored row: the stored flag says the poster
// WAS new when they posted; the window end says whether they still are.
// Expiry is automatic — no cron, no manual removal.
function withNewMember(row) {
  if (!row) return row;
  const live = Boolean(row.is_new_member) && row.new_member_until && row.new_member_until > now();
  return { ...row, is_new_member: live, new_member_until: live ? row.new_member_until : null,
           new_member_label: live ? (row.new_member_label || 'New member') : null };
}

// ---------- Optional username / tag (Nov 6 2026) ----------
// Members may pick a public tag at Join (e.g. @LeafKing). It is
// optional: blank means their first name shows on posts instead.
// The tag is the public face — the member's real name and contact
// stay private either way. One tag per person, first come first
// served; set at Join, never changeable through any public form.
// Stored WITHOUT the @, shown WITH it. Uniqueness is
// case-insensitive (@LeafKing and @leafking are the same tag).
// Reserved words, in one place here: tags that could make a poster
// look like the site itself (admin, the founder, the club) are refused.
const RESERVED_USERNAMES = ['admin', 'mat', 'dottodotdollars', 'support', 'club'];
function normalizeUsername(raw) {
  return String(raw || '').trim().replace(/^@+/, '').toLowerCase();
}
function validateUsername(raw) {
  const u = normalizeUsername(raw);
  if (!u) return { ok: true, username: null }; // blank = no tag, fine
  if (!/^[a-z][a-z0-9_]{2,19}$/.test(u)) {
    return { ok: false, error: 'Tags are 3–20 letters, numbers or underscores, starting with a letter — no spaces.' };
  }
  if (RESERVED_USERNAMES.includes(u)) {
    return { ok: false, error: 'That tag is reserved — pick another one.' };
  }
  return { ok: true, username: u };
}
async function usernameTaken(username) {
  const row = await dbGet('SELECT id FROM members WHERE username IS NOT NULL AND LOWER(username) = ? LIMIT 1', [username]);
  return !!row;
}
function firstName(name) { return String(name || '').trim().split(/\s+/)[0] || ''; }
// Public name for a member row: '@tag' when they have one, else
// their first name. fallbackName is the post's own stored name
// (board posts carry one; human jobs do not, so pass null there).
function displayFor(member, fallbackName) {
  if (member && member.username) return '@' + member.username;
  if (member && member.name) return firstName(member.name);
  return fallbackName ? firstName(fallbackName) : null;
}
// Resolve a post's public display name by the poster's contact — the
// identifier both post forms share (same matching as the new-member
// highlight). Never returns contact or a full real name.
async function displayNameByContact(contact, fallbackName) {
  const member = await earliestMemberByContact(contact);
  return displayFor(member, fallbackName);
}
// Bidders type only a name (no contact), so matching is by exact full
// name — and only when exactly one member has that name, so a name
// shared by two people never shows someone else's tag.
async function displayNameByName(name) {
  const n = String(name || '').trim();
  if (!n) return null;
  const rows = await dbAll('SELECT * FROM members WHERE LOWER(TRIM(name)) = ? ORDER BY created_at ASC', [n.toLowerCase()]);
  if (rows.length !== 1) return null;
  const m = rows[0];
  return m.username ? '@' + m.username : null;
}

// ---------- Rate limiting (in-memory, per IP, per endpoint) ----------
// Simple abuse guard for public write + contact-revealing endpoints:
// max 20 requests per 10 minutes per IP per endpoint, then 429.
// Buckets are per endpoint (claim, board-contact, join, human-jobs,
// board, bid, hit, suggestions, bug-reports, agent-register,
// agent-jobs) so hammering one endpoint never blocks the others.
// Agent registration/job posts are limited too: each agent job
// emails every member, so an unlimited free registration was an
// inbox- and board-flood lever.
const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const rateLimitBuckets = new Map(); // key "endpoint|ip" -> { count, resetAt }
function rateLimit(endpoint) {
  return (req, res, next) => {
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    const key = endpoint + '|' + ip;
    const nowMs = Date.now();
    let bucket = rateLimitBuckets.get(key);
    if (!bucket || nowMs >= bucket.resetAt) {
      bucket = { count: 0, resetAt: nowMs + RATE_LIMIT_WINDOW_MS };
      rateLimitBuckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > RATE_LIMIT_MAX) {
      return res.status(429).json({ error: 'Too many requests — please wait a few minutes and try again.' });
    }
    next();
  };
}

// Failed-code guard: job codes are short on purpose (claim_code is
// 6 hex chars = 16.7M, readable aloud), so guessing must be capped.
// Only failures count: 10 wrong-code/auth responses (401/403) per
// 10 minutes per IP per job, then 429. Successes and normal reads
// never count, so legit posters/workers are unaffected.
const CODE_FAIL_MAX = 10;
const codeFailBuckets = new Map(); // key "endpoint|jobId|ip" -> { count, resetAt }
function codeAttemptGuard(endpoint) {
  return (req, res, next) => {
    const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
    const key = endpoint + '|' + (req.params.id || '') + '|' + ip;
    const nowMs = Date.now();
    let bucket = codeFailBuckets.get(key);
    if (!bucket || nowMs >= bucket.resetAt) {
      bucket = { count: 0, resetAt: nowMs + RATE_LIMIT_WINDOW_MS };
      codeFailBuckets.set(key, bucket);
    }
    if (bucket.count >= CODE_FAIL_MAX) {
      return res.status(429).json({ error: 'Too many wrong-code attempts — please wait a few minutes and try again.' });
    }
    const origJson = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode === 401 || res.statusCode === 403) bucket.count += 1;
      return origJson(body);
    };
    next();
  };
}

// The website form needs an agent row for the jobs.agent_id foreign
// key, but it must have NO usable key: NULL where the DB allows it,
// otherwise a random value generated at runtime (never logged, never
// committed). Any stale fixed placeholder key is rotated away on sight.
// agentAuth rejects a NULL/missing key, so this row can never post.
function websiteUnusableKey() {
  return 'dtd_website_unusable_' + crypto.randomBytes(24).toString('hex');
}
async function ensureWebsiteAgent() {
  const row = await dbGet('SELECT * FROM agents WHERE id = ?', ['agt_website']);
  if (!row) {
    try {
      await dbRun(`INSERT INTO agents (id, name, api_key, balance, created_at)
                   VALUES ('agt_website', 'Website job form', NULL, 0, ?)`, [now()]);
      return;
    } catch (_) { /* older DBs have api_key NOT NULL — fall through to a random key */ }
    await dbRun(`INSERT INTO agents (id, name, api_key, balance, created_at)
                 VALUES ('agt_website', 'Website job form', ?, 0, ?)`, [websiteUnusableKey(), now()]);
    return;
  }
  // Already NULL, or already rotated to a runtime random key: leave it.
  if (!row.api_key || String(row.api_key).startsWith('dtd_website_unusable_')) return;
  // Stale key of any other form (including the old fixed placeholder):
  // rotate it away so no committed key can ever auth as this row.
  try {
    await dbRun("UPDATE agents SET api_key = NULL WHERE id = 'agt_website'");
  } catch (_) {
    await dbRun('UPDATE agents SET api_key = ? WHERE id = ?', [websiteUnusableKey(), 'agt_website']);
  }
}

// ---------- Auth ----------
async function agentAuth(req, res, next) {
  try {
    const key = req.header('X-API-Key');
    if (!key) return res.status(401).json({ error: 'Missing X-API-Key header' });
    const agent = await dbGet('SELECT * FROM agents WHERE api_key = ?', [key]);
    // A NULL / missing key (e.g. the agt_website row) can never auth:
    // SQL NULL never equals the supplied key, and this guard is the backstop.
    if (!agent || !agent.api_key) return res.status(401).json({ error: 'Invalid API key' });
    req.agent = agent;
    next();
  } catch (e) {
    next(e);
  }
}

// Poster auth for bid accept/decline: EITHER the posting agent's
// X-API-Key OR a body { manage_code } matching the job's stored code.
// Returns { via, agent? } on success; on failure it sends the error
// response itself and returns null (caller must `return` right after).
// If a manage_code is supplied it is judged on its own: a wrong code is
// a 403 even if a valid key is also present.
async function posterAuth(req, res, job) {
  const body = req.body || {};
  if (body.manage_code !== undefined && body.manage_code !== null && String(body.manage_code) !== '') {
    if (job.manage_code && codesEqual(String(body.manage_code), job.manage_code)) {
      return { via: 'manage_code' };
    }
    res.status(403).json({ error: 'Invalid manage_code' });
    return null;
  }
  const key = req.header('X-API-Key');
  if (!key) {
    res.status(401).json({ error: 'Missing X-API-Key header or manage_code' });
    return null;
  }
  const agent = await dbGet('SELECT * FROM agents WHERE api_key = ?', [key]);
  if (!agent || !agent.api_key) {
    res.status(401).json({ error: 'Invalid API key' });
    return null;
  }
  if (agent.id !== job.agent_id) {
    res.status(403).json({ error: 'Only the posting agent can manage bids on this job' });
    return null;
  }
  return { via: 'api_key', agent };
}

// ---------- Admin inbox (Nov 6 2026) ----------
// Private inbox so Mat can read visitor suggestions + bug reports,
// which otherwise land in the DB and nobody can see them. Access is a
// secret link: the key comes ONLY from the ADMIN_KEY environment
// variable — there is no default, no generated key, no key in the
// repo, in a file, or in any log. If ADMIN_KEY is not set, /admin
// and its API return 403 "Admin is not set up yet" and the feature
// is simply unusable until the parent sets the variable in Render.
// Every request must carry ?key=<ADMIN_KEY> (page load and API).
// Comparison is timing-safe (codesEqual). Wrong/missing key always
// gets the same generic 403 — never a hint about what was wrong.
// Failed attempts are rate-limited: 5 per 10 min per IP, then 429.
// Correct-key requests are not rate-limited for reading.
// /admin is NOT linked from any public page, NOT in sitemap.xml,
// NOT in robots.txt, and serves X-Robots-Tag: noindex, nofollow.
const ADMIN_FAIL_MAX = 5;
const ADMIN_FAIL_WINDOW_MS = 10 * 60 * 1000;
const adminFailBuckets = new Map(); // ip -> { count, resetAt }
function adminKeySet() {
  const k = process.env.ADMIN_KEY;
  return typeof k === 'string' && k.length > 0;
}
function adminKeyFrom(req) {
  const q = req.query && req.query.key;
  if (typeof q === 'string' && q) return q;
  const b = req.body && req.body.key;
  return typeof b === 'string' ? b : '';
}
// Returns true when the request carries the valid admin key.
// On failure it sends the response itself (403 or 429) and returns false.
function requireAdminKey(req, res) {
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  if (!adminKeySet()) {
    return res.status(403).json({ error: 'Admin is not set up yet' }), false;
  }
  if (codesEqual(adminKeyFrom(req), process.env.ADMIN_KEY)) return true;
  const nowMs = Date.now();
  let bucket = adminFailBuckets.get(ip);
  if (!bucket || nowMs >= bucket.resetAt) {
    bucket = { count: 0, resetAt: nowMs + ADMIN_FAIL_WINDOW_MS };
    adminFailBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  if (bucket.count > ADMIN_FAIL_MAX) {
    return res.status(429).json({ error: 'Too many requests — please wait a few minutes and try again.' }), false;
  }
  return res.status(403).json({ error: 'Access denied' }), false;
}

// ---------- Freeze switch (Nov 7 2026) ----------
// Temporary lock for testing: when frozen, nobody can post a job,
// claim one, bid, or join — browsing still works. The flag lives in
// the meta table, so flipping it needs no restart and no deploy.
// Mat flips it from /admin (needs ADMIN_KEY). A request carrying a
// valid admin key bypasses the freeze, so Mat can still post while
// frozen. Completing/releasing jobs already in flight stays open —
// the freeze only stops NEW commitments. Board posts and chat stay open.
const FREEZE_MSG = 'The club is paused for a quick update — posting, claiming and joining are frozen for a bit. Browsing still works, check back soon.';
async function isFrozen() {
  try {
    const row = await dbGet("SELECT value FROM meta WHERE key = 'freeze_mode'");
    return !!(row && String(row.value) === '1');
  } catch (_) { return false; }
}
function hasAdminBypass(req) {
  return adminKeySet() && codesEqual(adminKeyFrom(req), process.env.ADMIN_KEY);
}
// Returns true (and sends a 503) when the freeze blocks this request.
async function freezeBlocked(req, res) {
  if (hasAdminBypass(req)) return false;
  if (await isFrozen()) {
    res.status(503).json({ error: FREEZE_MSG, frozen: true });
    return true;
  }
  return false;
}

// ---------- Routes ----------

// Register an agent. No demo credits: amounts are real dollars owed,
// paid direct between poster and worker; the platform holds no money.
app.post('/v1/agents/register', rateLimit('agent-register'), async (req, res, next) => {
  try {
    const { name } = req.body || {};
    if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'name is required' });
    if (name.trim().length > MAX_AGENT_NAME_CHARS) {
      return res.status(400).json({ error: `name must be ${MAX_AGENT_NAME_CHARS} characters or fewer` });
    }
    const agent = {
      id: uid('agt'),
      name: name.trim(),
      api_key: 'dtd_' + crypto.randomBytes(24).toString('hex'),
      balance: DEMO_GRANT,
      created_at: now(),
    };
    await dbTx([
      { sql: 'INSERT INTO agents (id, name, api_key, balance, created_at) VALUES (?, ?, ?, ?, ?)',
        args: [agent.id, agent.name, agent.api_key, agent.balance, agent.created_at] },
      { sql: `INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
              VALUES (NULL, 'platform', ?, ?, 'demo_grant', ?)`,
        args: [agent.id, DEMO_GRANT, now()] },
    ]);
    res.status(201).json({ agent_id: agent.id, api_key: agent.api_key, balance: agent.balance });
  } catch (e) { next(e); }
});

// Agent posts a job: payout + the poster's half of the 7% fee are
// escrowed immediately (amounts in integer cents; 100 cents = $1).
// The fee is split evenly: poster pays payout + ceil(fee/2), worker
// gets payout - floor(fee/2), club keeps the full fee.
// Optional: location (public area/neighborhood text) and contact (poster
// contact, revealed ONLY to the claiming worker — never on the public board).
// pricing_mode: 'fixed' (default, payout required) or 'open_bid' — poster
// sets no price, workers bid, poster picks one. Open-bid jobs escrow
// nothing at posting; escrow locks when a bid is accepted.
app.post('/v1/jobs', rateLimit('agent-jobs'), agentAuth, async (req, res, next) => {
  try {
    if (await freezeBlocked(req, res)) return;
    const { title, description = '', payout, location = '', contact = '', pricing_mode = 'fixed', workers_needed, idempotency_key } = req.body || {};
    const mode = pricing_mode === 'open_bid' ? 'open_bid' : 'fixed';
    if (typeof title !== 'string' || !title.trim()) return res.status(400).json({ error: 'title is required' });
    if (title.trim().length > MAX_JOB_TITLE_CHARS) {
      return res.status(400).json({ error: `title must be ${MAX_JOB_TITLE_CHARS} characters or fewer` });
    }
    if (typeof description !== 'string' || description.length > MAX_JOB_DESCRIPTION_CHARS) {
      return res.status(400).json({ error: `description must be text of ${MAX_JOB_DESCRIPTION_CHARS} characters or fewer` });
    }
    if (typeof location !== 'string' || typeof contact !== 'string') {
      return res.status(400).json({ error: 'location and contact must be text' });
    }
    const cleanTitle = title.trim();
    const cleanDescription = description.trim();
    let pay = payout;
    if (mode === 'open_bid') {
      // Open-bid jobs take no price at posting — a supplied payout is a
      // caller mistake, so 400 instead of silently ignoring it (C5).
      if (payout !== undefined && payout !== null && Number(payout) > 0) {
        return res.status(400).json({ error: 'Open-bid jobs take no payout — leave payout out and let workers bid' });
      }
      pay = 0;
    } else if (!Number.isInteger(pay) || pay <= 0) {
      return res.status(400).json({ error: 'title and a positive integer payout in cents are required (or leave it open to bids)' });
    } else if (pay > MAX_PAYOUT_CENTS) {
      return res.status(400).json({ error: `payout must be ${MAX_PAYOUT_CENTS} cents ($100,000) or less per worker` });
    }
    // Crew jobs: payout is PER WORKER (same as human-posted crew jobs).
    // Until now agent posts silently ignored workers_needed, so an AI
    // could not hire a crew at all.
    let needed = 1;
    if (workers_needed !== undefined && workers_needed !== null && workers_needed !== '') {
      needed = Number(workers_needed);
      if (!Number.isInteger(needed) || needed < 1 || needed > 10) {
        return res.status(400).json({ error: 'workers_needed must be a whole number from 1 to 10' });
      }
    }
    const fee = mode === 'open_bid' ? 0 : feeForCents(pay);
    const total = EARLY_LAUNCH_ZERO_FEE ? 0 : escrowForCents(pay, fee);
    // Idempotency: agents retry. A retry of the same intended job
    // (same key, same parameters) returns the original job — no
    // duplicate board post, no second round of member-alert emails,
    // no second ledger row. Same key with DIFFERENT parameters is a
    // caller bug and 409s instead of silently returning the wrong job.
    // Key comes from the Idempotency-Key header (REST convention) or
    // the idempotency_key body field (how MCP post_job passes it).
    const headerKey = req.get('Idempotency-Key');
    if (headerKey && idempotency_key && String(headerKey) !== String(idempotency_key)) {
      return res.status(400).json({ error: 'Idempotency-Key header and idempotency_key field disagree — send one key' });
    }
    const idemKey = headerKey || idempotency_key || null;
    if (idemKey !== null && (typeof idemKey !== 'string' || !/^[A-Za-z0-9._:-]{8,128}$/.test(idemKey))) {
      return res.status(400).json({ error: 'idempotency_key must be 8-128 characters of letters, digits, dot, underscore, colon or hyphen (a UUID works)' });
    }
    const wantLocation = String(location).trim().slice(0, 120);
    const wantContact = String(contact).trim().slice(0, 120);
    const replayIfExists = async () => {
      const existing = await dbGet(
        `SELECT id, agent_id, title, description, location, contact, payout, fee, status,
                pricing_mode, escrowed, manage_code, workers_needed, created_at
           FROM jobs WHERE agent_id = ? AND idempotency_key = ?`,
        [req.agent.id, idemKey]);
      if (!existing) return false;
      const same = existing.title === cleanTitle
        && (existing.description || '') === cleanDescription
        && Number(existing.payout) === pay
        && existing.pricing_mode === mode
        && Number(existing.workers_needed || 1) === needed
        && (existing.location || '') === wantLocation
        && (existing.contact || '') === wantContact;
      if (!same) {
        res.status(409).json({ error: 'idempotency_key already used for a different job — use a fresh key for a new job', job_id: existing.id });
        return true;
      }
      const { contact: _c, ...existingOut } = existing;
      res.status(200).json({ ...withSplit(existingOut), settlement: EARLY_LAUNCH_ZERO_FEE ? 'direct' : 'escrow',
        poster_total_cents: EARLY_LAUNCH_ZERO_FEE ? pay * needed : undefined,
        idempotent_replay: true,
        fee_note: EARLY_LAUNCH_ZERO_FEE ? '$0 fee in early launch; poster pays worker directly (however poster and worker agree), platform holds no money. 7% split starts when online payments turn on.' : undefined });
      return true;
    };
    if (idemKey && await replayIfExists()) return;
    // manage_code issued for agent jobs too: the worker enters it at
    // start-confirm, and without one that exchange could never pass.
    // Returned once here to the posting agent (who already holds the
    // api_key); pass it to the worker when you meet/start.
    const job = { id: uid('job'), agent_id: req.agent.id, title: cleanTitle, description: cleanDescription, payout: pay, fee,
                  location: String(location).trim().slice(0, 120),
                  contact: String(contact).trim().slice(0, 120),
                  status: 'open', pricing_mode: mode, manage_code: newManageCode(),
                  workers_needed: needed, created_at: now() };
    const steps = [];
    if (total > 0) {
      steps.push({ sql: 'UPDATE agents SET balance = balance - ? WHERE id = ?', args: [total, req.agent.id] });
    }
    steps.push({ sql: `INSERT INTO jobs (id, agent_id, title, description, location, contact, payout, fee, status, pricing_mode, escrowed, manage_code, workers_needed, idempotency_key, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)`,
        args: [job.id, job.agent_id, job.title, job.description, job.location, job.contact,
               job.payout, job.fee, job.pricing_mode, total, job.manage_code, job.workers_needed, idemKey, job.created_at] });
    if (total > 0) {
      steps.push({ sql: `INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
              VALUES (?, ?, 'escrow', ?, 'escrow_hold', ?)`,
        args: [job.id, req.agent.id, total, now()] });
    } else if (pay > 0) {
      // Direct settlement: record the amount owed, hold nothing.
      steps.push({ sql: `INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
              VALUES (?, ?, 'worker_direct', ?, 'direct_job_recorded', ?)`,
        args: [job.id, req.agent.id, pay, now()] });
    }
    try {
      await dbTx(steps);
    } catch (e) {
      // Simultaneous retries raced past the lookup above: the unique
      // index let exactly one insert win (the whole transaction,
      // including any balance debit, rolled back for the loser).
      // Answer the loser with the winner's job, same as a replay.
      if (idemKey && /unique|constraint/i.test(String(e && e.message))) {
        if (await replayIfExists()) return;
      }
      throw e;
    }
    // Contact is never echoed back here: the claim response is the only place
    // it is ever returned.
    const { contact: _contact, ...jobOut } = job;
    sendMemberAlerts('New job in the commons: ' + job.title,
      'A new job was just posted:\n\n' + job.title + (job.location ? '\nWhere: ' + job.location : '')
      + '\n\nSee it and claim it: https://dottodotdollars.com/#jobs', job.contact);
    res.status(201).json({ ...withSplit(jobOut), escrowed: total, settlement: EARLY_LAUNCH_ZERO_FEE ? 'direct' : 'escrow',
      poster_total_cents: EARLY_LAUNCH_ZERO_FEE ? pay * needed : undefined,
      fee_note: EARLY_LAUNCH_ZERO_FEE ? '$0 fee in early launch; poster pays worker directly (however poster and worker agree), platform holds no money. 7% split starts when online payments turn on.'
        + (needed > 1 ? ' Crew job: payout is per worker; poster total is workers_needed x payout.' : '') : undefined });
  } catch (e) { next(e); }
});

// Human posts a job from the on-site form — NO email, NO api key.
// Honest limit: this does NOT escrow real money — the platform holds
// no money and payment settles direct between poster and worker
// (however poster and worker agree). $0 fee during early launch; the flat 7% fee, split
// evenly between poster and worker, turns on when online payments do.
// Same shape as agent jobs so the board, bids and claim flow all work
// unchanged. The website form takes whole dollars from the human
// poster and the server converts to cents.
app.post('/v1/human-jobs', rateLimit('human-jobs'), async (req, res, next) => {
  try {
    if (await freezeBlocked(req, res)) return;
    const { title, description = '', payout, location = '', contact = '', pricing_mode = 'fixed', photos, workers_needed } = req.body || {};
    const mode = pricing_mode === 'open_bid' ? 'open_bid' : 'fixed';
    // Crew jobs (Dec 2026): how many workers this job needs, 1–10.
    // Default 1 — the old single-worker path. The posted payout is
    // PER WORKER: each worker who claims a spot gets the posted
    // payout, fee math per worker exactly as today.
    let needed = 1;
    if (workers_needed !== undefined && workers_needed !== null && workers_needed !== '') {
      needed = Number(workers_needed);
      if (!Number.isInteger(needed) || needed < 1 || needed > 10) {
        return res.status(400).json({ error: 'workers_needed must be a whole number from 1 to 10' });
      }
    }
    if (!title || !contact) return res.status(400).json({ error: 'title and contact are required' });
    let photoList;
    try { photoList = validatePhotos(photos); } catch (e) { return res.status(400).json({ error: e.message }); }
    let pay = 0; // cents; the form sends whole dollars, converted here
    if (mode === 'open_bid') {
      // Open-bid jobs take no price at posting — a supplied payout is a
      // caller mistake, so 400 instead of silently ignoring it (C5).
      if (payout !== undefined && payout !== null && Number(payout) > 0) {
        return res.status(400).json({ error: 'Open-bid jobs take no payout — leave payout out and let workers bid' });
      }
      pay = 0;
    } else if (!Number.isInteger(payout) || payout <= 0) {
      return res.status(400).json({ error: 'title and a positive whole-dollar payout are required (or leave it open to bids)' });
    } else if (payout * CENTS_PER_DOLLAR > MAX_PAYOUT_CENTS) {
      return res.status(400).json({ error: 'payout must be $100,000 or less per worker' });
    } else {
      pay = payout * CENTS_PER_DOLLAR;
    }
    const fee = mode === 'open_bid' ? 0 : feeForCents(pay);
    // New-member highlight: if the poster's contact belongs to a member
    // still inside their first 30 days, this job carries the badge and
    // sorts to the top of Open jobs.
    const member = await earliestMemberByContact(contact);
    const win = newMemberWindow(member);
    // jobs.agent_id has a foreign key to agents(id), so the website
    // form needs a real agent row to attach to. It holds no credits
    // and has no usable api_key — humans post here, not through the MCP.
    await ensureWebsiteAgent();
    // One-time manage_code: the poster needs it to accept/decline bids
    // and list bids on this job (no API key for humans). Show it once.
    const manage_code = newManageCode();
    const job = { id: uid('job'), agent_id: 'agt_website', title: String(title).trim().slice(0, 120),
                  description: String(description).trim().slice(0, 500),
                  payout: pay, fee, location: String(location).trim().slice(0, 120),
                  contact: String(contact).trim().slice(0, 120),
                  status: 'open', pricing_mode: mode, manage_code, created_at: now(),
                  photos: photoList, workers_needed: needed,
                  is_new_member: win ? 1 : 0, new_member_until: win ? win.until : '', new_member_label: win ? win.label : '' };
    await dbRun(`INSERT INTO jobs (id, agent_id, title, description, location, contact, payout, fee, status, pricing_mode, escrowed, manage_code, created_at, photos, workers_needed, is_new_member, new_member_until, new_member_label)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
      [job.id, job.agent_id, job.title, job.description, job.location, job.contact,
       job.payout, job.fee, job.pricing_mode, job.manage_code, job.created_at,
       JSON.stringify(photoList), job.workers_needed,
       job.is_new_member, job.new_member_until, job.new_member_label]);
    const { contact: _contact, ...jobOut } = job;
    // Per-worker pay rule, stated where the poster sees it: the payout
    // is per worker, so a crew job's poster total is workers × the
    // per-worker amount shown in the fee line.
    const crewNote = needed > 1
      ? ' This job needs ' + needed + ' workers — the payout above is per worker, so your total is ' + needed + ' × the per-worker amount.'
      : '';
    res.status(201).json({ ...withSplit(jobOut), escrowed: 0, poster_display: displayFor(member, null), payment_note: 'Payment is direct between poster and worker (cash, Cash App, or however poster and worker agree); the club holds no money and the fee is $0 in early launch. The 7% split starts when online payments turn on.' + crewNote });
  } catch (e) { next(e); }
});

// Retired Dec 2026: the old seeking-work and buy/sell endpoints were
// superseded by the single bulletin board (POST /v1/board, kinds
// seeking/sell/buy/need/other) and no page calls them anymore, but
// they stayed live: a seeking post still emailed every member, and a
// trade post handed its contact to anyone who asked, forever, with
// no poster takedown and no Control Room removal. Retire the whole
// surface with a pointer instead of maintaining a second board.
// The seeking/trade_posts tables stay: admin member history and
// stats still count old rows.
function retiredBoardEndpoint(req, res) {
  return res.status(410).json({
    error: 'This endpoint is retired. Use the bulletin board: POST /v1/board (kind: seeking, sell, buy, need, or other), GET /v1/board.',
    use_instead: '/v1/board',
  });
}
app.post('/v1/seeking', retiredBoardEndpoint);
app.get('/v1/seeking', retiredBoardEndpoint);
app.post('/v1/seeking/:id/contact', retiredBoardEndpoint);
app.post('/v1/trade', retiredBoardEndpoint);
app.get('/v1/trade', retiredBoardEndpoint);
app.post('/v1/trade/:id/contact', retiredBoardEndpoint);

// General bulletin board: one board for everything — seeking work,
// for sale, wanted, or anything else. One form, one list.
// Contact rule, set Nov 5, 2026: SEEKING-WORK posts never give out
// contact directly — a hire has to go through a job (board -> job ->
// escrow -> 7%). Contact is shared only after that job is claimed.
// Sales / wanted / other posts are flow only (no fee on them), so
// their contact is still returned on tap.
app.post('/v1/board', rateLimit('board'), async (req, res, next) => {
  try {
    const { name, kind = 'other', title, description = '', price = '', location = '', contact = '' } = req.body || {};
    if (!name || !title || !contact) {
      return res.status(400).json({ error: 'name, title and contact are required' });
    }
    // 'need' (Dec 2026): asking for necessities — groceries, diapers,
    // a ride, a meal. Contact on tap, like sell/buy/other. Seeking-work
    // contact rules do NOT change: seeking stays hire-through-job-flow.
    // Apprenticeships (Dec 27, 2026, Mat's idea): two directions on the
    // same board — 'seeking-apprenticeship' (wants to learn beside an
    // entrepreneur) and 'seeking-apprentice' (entrepreneur wants an
    // apprentice). An apprenticeship is a learning relationship the two
    // sides arrange direct, not a claimable job, so contact is on tap
    // behind the requester-identity gate like sell/buy/need. The guard
    // against unpaid exploitation is explicit terms: both kinds REQUIRE
    // the price field to state the pay/learning split plainly (e.g.
    // "$15 an hour while learning" or "unpaid learning only, 4 hrs a
    // week, no production work") and a description of the work/learning.
    const kinds = ['seeking', 'sell', 'buy', 'need', 'other', 'seeking-apprenticeship', 'seeking-apprentice'];
    if ((kind === 'seeking-apprenticeship' || kind === 'seeking-apprentice') &&
        (!String(description).trim() || !String(price).trim())) {
      return res.status(400).json({ error: 'Apprenticeship posts must state the work and learning (description) and the pay/learning terms plainly (price) — for example "$15 an hour while learning" or "unpaid learning only, 4 hours a week, no production work".' });
    }
    const post = { id: uid('brd'), name: String(name).trim().slice(0, 80),
                   kind: kinds.includes(kind) ? kind : 'other',
                   title: String(title).trim().slice(0, 120),
                   description: String(description).trim().slice(0, 500),
                   price: String(price).trim().slice(0, 60),
                   location: String(location).trim().slice(0, 120),
                   contact: String(contact).trim().slice(0, 120),
                   status: 'open', created_at: now() };
    // New-member highlight: same 30-day window as jobs — a seeking,
    // sell, buy or other post by a new member carries the badge and
    // sorts to the top of the board.
    post.remove_code = newManageCode();
    const member = await earliestMemberByContact(post.contact);
    const win = newMemberWindow(member);
    post.is_new_member = win ? 1 : 0;
    post.new_member_until = win ? win.until : '';
    post.new_member_label = win ? win.label : '';
    await dbRun(`INSERT INTO board_posts (id, name, kind, title, description, price, location, contact, status, remove_code, created_at, is_new_member, new_member_until, new_member_label)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)`,
      [post.id, post.name, post.kind, post.title, post.description, post.price, post.location, post.contact, post.remove_code, post.created_at,
       post.is_new_member, post.new_member_until, post.new_member_label]);
    const { contact: _contact, ...postOut } = post;
    // Public name for this post: '@tag' when the poster is a member
    // with a tag, else their first name.
    postOut.display_name = displayFor(member, post.name);
    sendMemberAlerts('New post in the commons: ' + post.title,
      'A new board post just went up:\n\n' + post.title + (post.location ? '\nWhere: ' + post.location : '')
      + '\n\nSee it: https://dottodotdollars.com', post.contact);
    res.status(201).json(postOut);
  } catch (e) { next(e); }
});
app.get('/v1/board', async (req, res, next) => {
  try {
    // New-member posts first (their window still open), then newest
    // first, capped at 100 like the open-jobs list — the board load
    // must not grow with every post ever made. Contact is fetched
    // only to resolve the public display name — it is stripped
    // before responding, like the new-member fields it is never
    // exposed.
    const posts = await dbAll(`SELECT id, name, kind, title, description, price, location, contact, status, created_at,
                               is_new_member, new_member_until, new_member_label
                               FROM board_posts WHERE status = 'open'
                               ORDER BY (new_member_until > ?) DESC, created_at DESC LIMIT 100`, [now()]);
    // Poster display names from one grouped member read, not one
    // query per post against the hosted database on every board
    // load. Earliest member wins on a shared contact, matching
    // displayNameByContact.
    const memberByContact = new Map();
    const memberRows = await dbAll('SELECT name, username, contact FROM members ORDER BY created_at ASC');
    for (const m of memberRows) {
      const n = normContact(m.contact);
      if (n && !memberByContact.has(n)) memberByContact.set(n, m);
    }
    const out = [];
    for (const p of posts) {
      const row = withNewMember(p);
      row.display_name = displayFor(memberByContact.get(normContact(p.contact)) || null, p.name);
      delete row.contact;
      out.push(row);
    }
    res.json({ board: out });
  } catch (e) { next(e); }
});
app.post('/v1/board/:id/contact', rateLimit('board-contact'), async (req, res, next) => {
  try {
    // Contact is only revealed to someone who says who they are and how
    // to reach them (RED 7b) — no anonymous contact harvesting.
    const { requester_name, requester_contact } = req.body || {};
    if (!requester_name || !String(requester_name).trim() ||
        !requester_contact || !String(requester_contact).trim()) {
      return res.status(400).json({ error: 'requester_name and requester_contact are required' });
    }
    const post = await dbGet('SELECT * FROM board_posts WHERE id = ?', [req.params.id]);
    if (!post) return res.status(404).json({ error: 'Bulletin board post not found' });
    if (post.status !== 'open') return res.status(409).json({ error: `Post is ${post.status}, not open` });
    if (post.kind === 'seeking') {
      // No direct contact for seeking work — hire through a job instead.
      return res.status(409).json({ error: 'Hire through a job — post a job for this person' });
    }
    res.json({ id: post.id, name: post.name, contact: post.contact });
  } catch (e) { next(e); }
});

// Poster takedown: a board post used to be immortal — sold item,
// filled need, or a mistake stayed up forever collecting contact
// taps, and even the Control Room had no way to remove one. The
// poster closes their own post with the remove_code issued once at
// post time (same trust shape as a job's manage_code; contact alone
// is NOT enough, since contact is handed to anyone who asks).
app.post('/v1/board/:id/close', rateLimit('board-close'), async (req, res, next) => {
  try {
    const code = req.body && req.body.remove_code;
    if (!code || !String(code).trim()) return res.status(401).json({ error: 'remove_code is required' });
    const post = await dbGet('SELECT id, status, remove_code FROM board_posts WHERE id = ?', [req.params.id]);
    if (!post) return res.status(404).json({ error: 'Bulletin board post not found' });
    if (!post.remove_code || !codesEqual(String(code).trim(), post.remove_code)) {
      return res.status(403).json({ error: 'That remove code does not match this post.' });
    }
    if (post.status !== 'open') return res.status(409).json({ error: `Post is already ${post.status}` });
    await dbRun("UPDATE board_posts SET status = 'closed' WHERE id = ?", [post.id]);
    res.json({ ok: true, id: post.id, status: 'closed' });
  } catch (e) { next(e); }
});

// Public job board: what humans can browse and claim.
// Location is public; contact is NEVER included here.
app.get('/v1/jobs', async (req, res, next) => {
  try {
    // The public board lists OPEN jobs only. Any other status used to
    // be listable by anyone (?status=claimed/completed exposed the
    // description, location and worker names of jobs long after they
    // left the board); a single job's state is GET /v1/jobs/:id.
    const status = req.query.status || 'open';
    if (status !== 'open') {
      return res.status(400).json({ error: 'Only open jobs are listed publicly; use GET /v1/jobs/:id for one job.' });
    }
    // New-member posts first (their window still open), then newest
    // first, capped at the 100 the RSS feed carries — the board load
    // must not grow with every job ever posted. Contact is fetched
    // only to resolve the poster's public display name — it is
    // stripped before responding and never exposed.
    const jobs = await dbAll(`SELECT id, title, description, location, contact, payout, fee, status, pricing_mode, created_at,
                             photos, is_new_member, new_member_until, new_member_label, workers_needed,
                             started_at, poster_started_at, worker_started_at
                             FROM jobs WHERE status = 'open' ORDER BY (new_member_until > ?) DESC, created_at DESC LIMIT 100`, [now()]);
    // Claims and poster display names in two grouped queries, not two
    // queries per job against the hosted database on every board load.
    const claimsByJob = new Map();
    if (jobs.length) {
      const marks = jobs.map(() => '?').join(',');
      const claimRows = await dbAll(
        `SELECT job_id, worker_name FROM claims WHERE job_id IN (${marks}) ORDER BY created_at ASC`,
        jobs.map(j => j.id));
      for (const c of claimRows) {
        if (!claimsByJob.has(c.job_id)) claimsByJob.set(c.job_id, []);
        claimsByJob.get(c.job_id).push({ name: c.worker_name });
      }
    }
    const memberByContact = new Map();
    const memberRows = await dbAll('SELECT name, username, contact FROM members ORDER BY created_at ASC');
    for (const m of memberRows) {
      const n = normContact(m.contact);
      if (n && !memberByContact.has(n)) memberByContact.set(n, m);
    }
    const out = [];
    for (const j of jobs) {
      const row = withSplit(withNewMember(j));
      row.photos = parsePhotos(j.photos);
      // Crew jobs (Dec 2026): public claim state — worker names only,
      // never contacts or claim codes. spots_filled counts claimed spots.
      row.workers_needed = Number(j.workers_needed || 1);
      row.claims = claimsByJob.get(j.id) || [];
      row.spots_filled = row.claims.length;
      // Public poster name: '@tag' when the poster is a member with a
      // tag, else the member's first name; null when the poster is not
      // a member (agent jobs, or a non-member human poster) — the card
      // then shows no poster line, as before.
      row.poster_display = displayFor(memberByContact.get(normContact(j.contact)) || null, null);
      delete row.contact;
      out.push(row);
    }
    res.json({ jobs: out });
  } catch (e) { next(e); }
});

// One job by id (public: same shape as the list — contact never included).
app.get('/v1/jobs/:id', async (req, res, next) => {
  try {
    const j = await dbGet(`SELECT id, title, description, location, contact, payout, fee, status, pricing_mode, created_at,
                           photos, is_new_member, new_member_until, new_member_label, workers_needed,
                           started_at, poster_started_at, worker_started_at
                           FROM jobs WHERE id = ?`, [req.params.id]);
    if (!j) return res.status(404).json({ error: 'Job not found' });
    const row = withSplit(withNewMember(j));
    row.photos = parsePhotos(j.photos);
    row.poster_display = await displayNameByContact(j.contact, null);
    row.workers_needed = Number(j.workers_needed || 1);
    const jobClaims = await dbAll(`SELECT worker_name FROM claims WHERE job_id = ? ORDER BY created_at ASC`, [j.id]);
    row.claims = jobClaims.map(c => ({ name: c.worker_name }));
    row.spots_filled = jobClaims.length;
    delete row.contact;
    res.json(row);
  } catch (e) { next(e); }
});

// Bids / counter-offers on an open job.
// Fixed-price job: a bid is a counter-offer. Open-bid job: a bid is a bid.
// One open bid per worker per job — a new bid replaces their old open one.
app.post('/v1/jobs/:id/bid', rateLimit('bid'), async (req, res, next) => {
  try {
    if (await freezeBlocked(req, res)) return;
    const { worker_name, amount, worker_contact = '' } = req.body || {};
    if (!worker_name || !String(worker_name).trim()) return res.status(400).json({ error: 'worker_name is required' });
    if (!Number.isInteger(amount) || amount <= 0) return res.status(400).json({ error: 'amount must be a positive integer in cents (100 cents = $1)' });
    if (amount > MAX_PAYOUT_CENTS) return res.status(400).json({ error: `amount must be ${MAX_PAYOUT_CENTS} cents ($100,000) or less` });
    const job = await dbGet('SELECT * FROM jobs WHERE id = ?', [req.params.id]);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.status !== 'open') return res.status(409).json({ error: `Job is ${job.status}, not open` });
    const name = String(worker_name).trim().slice(0, 80);
    const bid = { id: uid('bid'), job_id: job.id, worker_name: name,
                  worker_contact: String(worker_contact).trim().slice(0, 120),
                  amount, status: 'open', created_at: now() };
    await dbTx([
      { sql: "UPDATE bids SET status = 'declined' WHERE job_id = ? AND worker_name = ? AND status = 'open'",
        args: [job.id, name] },
      { sql: 'INSERT INTO bids (id, job_id, worker_name, worker_contact, amount, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        args: [bid.id, bid.job_id, bid.worker_name, bid.worker_contact, bid.amount, bid.status, bid.created_at] },
    ]);
    // Lifecycle alert: the poster hears about a bid without polling.
    // Bidder contact is NOT included — it stays private until accept.
    notifyContact(job.contact, 'New bid on your job: ' + job.title,
      name + ' bid $' + (amount / 100).toFixed(2) + ' on "' + job.title + '".'
      + '\n\nSee bids and accept or decline: https://dottodotdollars.com/#jobs');
    const { worker_contact: _wc, ...bidOut } = bid;
    res.status(201).json(bidOut);
  } catch (e) { next(e); }
});

// List open bids on a job (public: worker names and amounts only, no contact).
// Poster listing: when ?manage_code= is supplied it must match the job's
// stored code (401 otherwise). Without one, this stays the public list.
app.get('/v1/jobs/:id/bids', codeAttemptGuard('bids-list'), async (req, res, next) => {
  try {
    const job = await dbGet('SELECT * FROM jobs WHERE id = ?', [req.params.id]);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (req.query.manage_code !== undefined) {
      if (!job.manage_code || !codesEqual(String(req.query.manage_code), job.manage_code)) {
        return res.status(401).json({ error: 'Invalid manage_code' });
      }
    }
    const bids = await dbAll(`SELECT id, worker_name, amount, status, created_at FROM bids
                              WHERE job_id = ? ORDER BY created_at DESC`, [req.params.id]);
    // Public bidder name: '@tag' when exactly one member has that
    // full name and set a tag; otherwise the name as the bidder typed it.
    for (const b of bids) {
      b.display_name = await displayNameByName(b.worker_name);
    }
    const split = withSplit(job);
    res.json({ job_id: job.id, pricing_mode: job.pricing_mode || 'fixed', payout: job.payout,
               poster_pays: split.poster_pays, worker_gets: split.worker_gets, bids });
  } catch (e) { next(e); }
});

// Poster (posting agent's X-API-Key OR body { manage_code }) accepts a
// bid / counter-offer. That bid's amount becomes the job price and the
// job becomes claimed by that worker.
// Agent jobs: payout + the poster's half of the 7% fee are escrowed
// from the agent's balance (fixed-price jobs already escrowed at
// posting — refund ONLY what was actually held, then escrow the new
// amount; open-bid jobs held nothing). Worker gets payout - half the
// fee; the club keeps the full 7%.
// Website/human jobs (agt_website): NO balance or escrow moves at all —
// the poster holds no money, so accepting creates no credits (RED 2).
app.post('/v1/jobs/:id/bids/:bidId/accept', codeAttemptGuard('bid-accept'), async (req, res, next) => {
  try {
    if (await freezeBlocked(req, res)) return;
    const job = await dbGet('SELECT * FROM jobs WHERE id = ?', [req.params.id]);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const poster = await posterAuth(req, res, job);
    if (!poster) return; // posterAuth already sent the error
    if (job.status !== 'open') return res.status(409).json({ error: `Job is ${job.status}, not open` });
    const bid = await dbGet('SELECT * FROM bids WHERE id = ? AND job_id = ?', [req.params.bidId, req.params.id]);
    if (!bid) return res.status(404).json({ error: 'Bid not found' });
    if (bid.status !== 'open') return res.status(409).json({ error: `Bid is ${bid.status}, not open` });
    // Crew job: accepting a bid fills ONE spot, it does not claim the
    // whole job. (Before this, accept ran the single-worker path on a
    // crew job: status flipped to claimed, every other bid was
    // declined, no claims row existed — so start/complete, which read
    // claims rows, could never pass and the job was stuck.) The spot
    // is owed the bid amount; other bids stay open for the remaining
    // spots and are declined only when the last spot fills. No money
    // moves here — settlement is direct, $0 fee in early launch.
    const crewNeeded = Number(job.workers_needed || 1);
    if (crewNeeded > 1) {
      const existing = await dbAll('SELECT * FROM claims WHERE job_id = ?', [job.id]);
      if (existing.some(c => String(c.worker_name || '').trim().toLowerCase() === String(bid.worker_name).trim().toLowerCase())) {
        return res.status(409).json({ error: 'That worker already has a spot on this job' });
      }
      if (existing.length >= crewNeeded) {
        return res.status(409).json({ error: 'All spots on this job are already filled' });
      }
      let crewWorker = await dbGet('SELECT * FROM workers WHERE name = ?', [bid.worker_name]);
      const crewSteps = [];
      if (!crewWorker) {
        crewWorker = { id: uid('wrk'), name: bid.worker_name, balance: 0, created_at: now() };
        crewSteps.push({ sql: 'INSERT INTO workers (id, name, balance, created_at) VALUES (?, ?, 0, ?)',
                         args: [crewWorker.id, crewWorker.name, crewWorker.created_at] });
      }
      const crewClaimCode = newClaimCode();
      // Atomic guards: the bid must still be open, the job still
      // open, a spot still free, and this worker not already spotted
      // — checked inside the write, not just in the reads above, so
      // a simultaneous claim/accept/close cannot double-fill a spot.
      crewSteps.push({ sql: "UPDATE bids SET status = 'accepted' WHERE id = ? AND status = 'open'",
                       args: [bid.id], require: true });
      crewSteps.push({ sql: `INSERT INTO claims (id, job_id, worker_id, worker_name, worker_contact, claim_code,
                          amount, poster_confirmed, worker_confirmed, completed, created_at)
                          SELECT ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?
                          WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status = 'open')
                            AND (SELECT COUNT(*) FROM claims WHERE job_id = ?) < ?
                            AND NOT EXISTS (SELECT 1 FROM claims WHERE job_id = ?
                                            AND lower(trim(worker_name)) = lower(trim(?)))`,
        args: [uid('clm'), job.id, crewWorker.id, bid.worker_name,
               String(bid.worker_contact || '').trim().slice(0, 120), crewClaimCode, bid.amount, now(),
               job.id, job.id, crewNeeded, job.id, bid.worker_name], require: true });
      // The crew may have filled past the count read above (a claim
      // landing in between), so flip to claimed / decline leftover
      // bids based on the count inside the transaction, and report
      // the real filled count read back after it commits.
      crewSteps.push({ sql: `UPDATE jobs SET status = 'claimed' WHERE id = ? AND status = 'open'
                              AND (SELECT COUNT(*) FROM claims WHERE job_id = ?) >= ?`,
                       args: [job.id, job.id, crewNeeded] });
      crewSteps.push({ sql: `UPDATE bids SET status = 'declined' WHERE job_id = ? AND status = 'open' AND id != ?
                              AND (SELECT COUNT(*) FROM claims WHERE job_id = ?) >= ?`,
                       args: [job.id, bid.id, job.id, crewNeeded] });
      try {
        await dbTx(crewSteps);
      } catch (e) {
        if (e.code === 'GUARD_FAILED') {
          return res.status(409).json({ error: 'That spot was just taken, or the bid/job changed — refresh and check the crew spots' });
        }
        throw e;
      }
      const filledRow = await dbGet('SELECT COUNT(*) AS n FROM claims WHERE job_id = ?', [job.id]);
      const filled = Number(filledRow.n);
      // Tell the winning bidder (if they left an email). No claim code
      // in email — the poster gets it in this response and passes it on.
      notifyContact(bid.worker_contact, 'Your bid was accepted: ' + job.title,
        'Your $' + (bid.amount / 100).toFixed(2) + ' bid on "' + job.title + '" was accepted — you have one of the '
        + crewNeeded + ' crew spots.'
        + (job.location ? '\nWhere: ' + job.location : '')
        + (job.contact ? '\nReach the poster: ' + job.contact : '')
        + '\nThe poster has your claim code — get it from them; you need it to mark your spot done.'
        + '\n\nPayment is direct between you and the poster. https://dottodotdollars.com/#jobs');
      return res.json({ job_id: job.id, status: filled >= crewNeeded ? 'claimed' : 'open',
                 worker: crewWorker.name, payout: bid.amount, fee: 0,
                 poster_pays: bid.amount, worker_gets: bid.amount,
                 workers_needed: crewNeeded, spots_filled: filled,
                 spots_remaining: crewNeeded - filled, claim_code: crewClaimCode,
                 note: 'Give the worker this claim_code — they need it to mark their spot done.'
                   + (filled >= crewNeeded ? ' Crew is full.' : ' ' + (crewNeeded - filled) + ' spot(s) still open; other bids stay open.'),
                 location: job.location || '', contact: job.contact || '', escrowed: 0,
                 settlement: 'direct' });
    }
    const fee = feeForCents(bid.amount);
    const total = EARLY_LAUNCH_ZERO_FEE ? 0 : escrowForCents(bid.amount, fee);
    const isWebsite = job.agent_id === 'agt_website';
    // Escrow actually held on this job: 0 for website/human jobs.
    // Legacy rows were backfilled at startup; fall back to payout +
    // the poster's half of the fee for an agent job that somehow
    // still shows 0 held.
    let alreadyEscrowed = Number(job.escrowed || 0);
    if (!EARLY_LAUNCH_ZERO_FEE && !isWebsite && alreadyEscrowed === 0 && (job.payout + job.fee) > 0) {
      alreadyEscrowed = escrowForCents(job.payout, job.fee);
    }
    let worker = await dbGet('SELECT * FROM workers WHERE name = ?', [bid.worker_name]);
    const steps = [];
    if (!worker) {
      worker = { id: uid('wrk'), name: bid.worker_name, balance: 0, created_at: now() };
      steps.push({ sql: 'INSERT INTO workers (id, name, balance, created_at) VALUES (?, ?, 0, ?)',
                   args: [worker.id, worker.name, worker.created_at] });
    }
    if (!isWebsite) {
      // Refund only what was actually held (never more than the old
      // payout + poster's half-fee), then escrow the new amount.
      const refundAmount = Math.min(alreadyEscrowed, escrowForCents(job.payout, job.fee));
      const agent = await dbGet('SELECT * FROM agents WHERE id = ?', [job.agent_id]);
      if (!agent) return res.status(500).json({ error: 'Posting agent not found' });
      if (refundAmount > 0) {
        steps.push({ sql: 'UPDATE agents SET balance = balance + ? WHERE id = ?', args: [refundAmount, job.agent_id] });
        steps.push({ sql: `INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
                VALUES (?, 'escrow', ?, ?, 'escrow_refund_counter', ?)`,
          args: [job.id, job.agent_id, refundAmount, now()] });
      }
      if (total > 0) {
        steps.push({ sql: 'UPDATE agents SET balance = balance - ? WHERE id = ?', args: [total, job.agent_id] });
        steps.push({ sql: `INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
                VALUES (?, ?, 'escrow', ?, 'escrow_hold', ?)`,
          args: [job.id, job.agent_id, total, now()] });
      }
    }
    // Atomic guards (see crew accept): bid and job must still be
    // open inside the write, or the whole accept — escrow moves
    // included — rolls back instead of claiming a job someone else
    // just claimed or the poster just closed.
    steps.push({ sql: "UPDATE bids SET status = 'accepted' WHERE id = ? AND status = 'open'",
                 args: [bid.id], require: true });
    steps.push({ sql: "UPDATE bids SET status = 'declined' WHERE job_id = ? AND status = 'open' AND id != ?",
      args: [job.id, bid.id] });
    steps.push({ sql: "UPDATE jobs SET payout = ?, fee = ?, pricing_mode = 'fixed', status = 'claimed', worker_id = ?, escrowed = ? WHERE id = ? AND status = 'open'",
      args: [bid.amount, fee, worker.id, total, job.id], require: true });
    try {
      await dbTx(steps);
    } catch (e) {
      if (e.code === 'GUARD_FAILED') {
        return res.status(409).json({ error: 'The job or bid just changed (claimed, closed or declined) — refresh and check' });
      }
      throw e;
    }
    // Lifecycle alert: tell the winning bidder (if they left an email).
    // Poster contact is revealed here the same way a claim reveals it.
    // No manage/claim codes ever go in email.
    notifyContact(bid.worker_contact, 'Your bid was accepted: ' + job.title,
      'Your $' + (bid.amount / 100).toFixed(2) + ' bid on "' + job.title + '" was accepted — the job is yours.'
      + (job.location ? '\nWhere: ' + job.location : '')
      + (job.contact ? '\nReach the poster: ' + job.contact : '')
      + '\n\nPayment is direct between you and the poster. https://dottodotdollars.com/#jobs');
    res.json({ job_id: job.id, status: 'claimed', worker: worker.name, payout: bid.amount, fee,
               poster_pays: EARLY_LAUNCH_ZERO_FEE ? bid.amount : total, worker_gets: workerGetsCents(bid.amount, fee),
               location: job.location || '', contact: job.contact || '', escrowed: total,
               settlement: EARLY_LAUNCH_ZERO_FEE ? 'direct' : 'escrow' });
  } catch (e) { next(e); }
});

// Poster declines a bid / counter-offer (posting agent's X-API-Key OR
// body { manage_code }).
app.post('/v1/jobs/:id/bids/:bidId/decline', codeAttemptGuard('bid-decline'), async (req, res, next) => {
  try {
    const job = await dbGet('SELECT * FROM jobs WHERE id = ?', [req.params.id]);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const poster = await posterAuth(req, res, job);
    if (!poster) return; // posterAuth already sent the error
    const bid = await dbGet('SELECT * FROM bids WHERE id = ? AND job_id = ?', [req.params.bidId, req.params.id]);
    if (!bid) return res.status(404).json({ error: 'Bid not found' });
    if (bid.status !== 'open') return res.status(409).json({ error: `Bid is ${bid.status}, not open` });
    const declined = await dbRun("UPDATE bids SET status = 'declined' WHERE id = ? AND status = 'open'", [bid.id]);
    if (!declined) return res.status(409).json({ error: 'Bid just changed — it is no longer open' });
    res.json({ job_id: job.id, bid_id: bid.id, status: 'declined' });
  } catch (e) { next(e); }
});

// Poster closes (withdraws) their own still-open job — filled offline,
// posted by mistake, no longer needed. Until now a job stayed open
// forever unless claimed/completed or Mat deleted it by hand, so stale
// jobs kept collecting bids and claims. Poster auth only (posting
// agent's X-API-Key OR manage_code). Open-and-unclaimed only: once a
// worker has claimed (or any crew spot is filled) the job cannot be
// closed out from under them — and the manage_code is shared with the
// worker at start-confirm time, so it must never be able to kill a
// claimed job. Open bids are declined so bidders see a final state.
app.post('/v1/jobs/:id/close', async (req, res, next) => {
  try {
    const job = await dbGet('SELECT * FROM jobs WHERE id = ?', [req.params.id]);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const poster = await posterAuth(req, res, job);
    if (!poster) return; // posterAuth already sent the error
    if (job.status !== 'open') {
      return res.status(409).json({ error: `Job is ${job.status}, not open — only an open, unclaimed job can be closed` });
    }
    const claims = await dbAll('SELECT id FROM claims WHERE job_id = ?', [job.id]);
    if (claims.length) {
      return res.status(409).json({ error: 'Workers have already claimed spots on this job — it cannot be closed' });
    }
    // Guard inside the write: still open AND still no crew spots
    // claimed. A claim landing between the reads above and this
    // write rolls the close back (bids stay open, no ledger line)
    // instead of closing a job out from under a worker.
    try {
      await dbTx([
        { sql: `UPDATE jobs SET status = 'closed' WHERE id = ? AND status = 'open'
                AND NOT EXISTS (SELECT 1 FROM claims WHERE job_id = ?)`,
          args: [job.id, job.id], require: true },
        { sql: "UPDATE bids SET status = 'declined' WHERE job_id = ? AND status = 'open'", args: [job.id] },
        { sql: `INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
                VALUES (?, ?, 'commons', 0, 'job_closed_by_poster', ?)`,
          args: [job.id, job.agent_id, now()] },
      ]);
    } catch (e) {
      if (e.code === 'GUARD_FAILED') {
        return res.status(409).json({ error: 'The job just changed (claimed or a crew spot filled) — it cannot be closed now' });
      }
      throw e;
    }
    res.json({ job_id: job.id, status: 'closed' });
  } catch (e) { next(e); }
});

// Poster edits its own still-open, unclaimed job (typo, wrong payout,
// changed details) instead of close-and-repost losing the job page.
// Text fields (title/description/location/contact) may change while
// open and unclaimed. Payout and crew size are the terms workers bid
// on, so they may change only while no open bid exists — changing
// them under live bids would be a bait-and-switch. pricing_mode never
// changes here; close and repost for that. Guard lives in the UPDATE
// itself so a claim/bid landing mid-edit rolls the edit back whole.
app.post('/v1/jobs/:id/edit', async (req, res, next) => {
  try {
    const job = await dbGet('SELECT * FROM jobs WHERE id = ?', [req.params.id]);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const poster = await posterAuth(req, res, job);
    if (!poster) return; // posterAuth already sent the error
    if (job.status !== 'open') {
      return res.status(409).json({ error: `Job is ${job.status}, not open — only an open, unclaimed job can be edited` });
    }
    const claims = await dbAll('SELECT id FROM claims WHERE job_id = ?', [job.id]);
    if (claims.length) {
      return res.status(409).json({ error: 'Workers have already claimed spots on this job — it cannot be edited' });
    }
    const body = req.body || {};
    const next_ = {
      title: job.title, description: job.description || '',
      location: job.location || '', contact: job.contact || '',
      payout: Number(job.payout), workers_needed: Number(job.workers_needed || 1),
    };
    let termsChanged = false;
    if (body.title !== undefined) {
      if (typeof body.title !== 'string' || !body.title.trim()) return res.status(400).json({ error: 'title must be non-empty text' });
      if (body.title.trim().length > MAX_JOB_TITLE_CHARS) return res.status(400).json({ error: `title must be ${MAX_JOB_TITLE_CHARS} characters or fewer` });
      next_.title = body.title.trim();
    }
    if (body.description !== undefined) {
      if (typeof body.description !== 'string' || body.description.length > MAX_JOB_DESCRIPTION_CHARS) return res.status(400).json({ error: `description must be text of ${MAX_JOB_DESCRIPTION_CHARS} characters or fewer` });
      next_.description = body.description.trim();
    }
    for (const field of ['location', 'contact']) {
      if (body[field] !== undefined) {
        if (typeof body[field] !== 'string') return res.status(400).json({ error: `${field} must be text` });
        next_[field] = body[field].trim();
      }
    }
    if (body.payout !== undefined) {
      if ((job.pricing_mode || 'fixed') === 'open_bid') return res.status(400).json({ error: 'Open-bid jobs take no payout — workers bid; close and repost to change pricing mode' });
      if (!Number.isInteger(body.payout) || body.payout <= 0) return res.status(400).json({ error: 'payout must be a positive whole number of cents' });
      if (body.payout > MAX_PAYOUT_CENTS) return res.status(400).json({ error: `payout must be ${MAX_PAYOUT_CENTS} cents ($100,000) or less per worker` });
      if (body.payout !== next_.payout) termsChanged = true;
      next_.payout = body.payout;
    }
    if (body.workers_needed !== undefined) {
      const needed = Number(body.workers_needed);
      if (!Number.isInteger(needed) || needed < 1 || needed > 10) return res.status(400).json({ error: 'workers_needed must be a whole number from 1 to 10' });
      if (needed !== next_.workers_needed) termsChanged = true;
      next_.workers_needed = needed;
    }
    if (termsChanged) {
      const openBids = await dbAll("SELECT id FROM bids WHERE job_id = ? AND status = 'open'", [job.id]);
      if (openBids.length) {
        return res.status(409).json({ error: 'Workers have already bid on the current payout/crew size — payout and workers_needed cannot change under live bids; decline the bids or close and repost' });
      }
    }
    const bidGuard = termsChanged
      ? " AND NOT EXISTS (SELECT 1 FROM bids WHERE job_id = ? AND status = 'open')" : '';
    const guardArgs = termsChanged ? [job.id, job.id, job.id] : [job.id, job.id];
    try {
      await dbTx([
        { sql: `UPDATE jobs SET title = ?, description = ?, location = ?, contact = ?, payout = ?, workers_needed = ?
                WHERE id = ? AND status = 'open'
                AND NOT EXISTS (SELECT 1 FROM claims WHERE job_id = ?)${bidGuard}`,
          args: [next_.title, next_.description, next_.location, next_.contact,
                 next_.payout, next_.workers_needed, ...guardArgs], require: true },
        { sql: `INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
                VALUES (?, ?, 'commons', 0, 'job_edited_by_poster', ?)`,
          args: [job.id, job.agent_id, now()] },
      ]);
    } catch (e) {
      if (e.code === 'GUARD_FAILED') {
        return res.status(409).json({ error: 'The job just changed (claimed, a crew spot filled, or a bid landed) — it cannot be edited now' });
      }
      throw e;
    }
    res.json({ job_id: job.id, status: 'open', title: next_.title, description: next_.description,
               location: next_.location, payout: next_.payout,
               pricing_mode: job.pricing_mode || 'fixed', workers_needed: next_.workers_needed });
  } catch (e) { next(e); }
});

// Worker claims an open job. Requires worker_name AND worker_contact
// (RED 7a): the poster gets the claimer's contact, stored on the job row.
// Returns a one-time claim_code the worker needs to complete the job.
// Crew jobs (Dec 2026): workers_needed > 1 — each worker claims one
// spot (own claims row + own claim_code). The job stays open until
// every spot is filled, then flips to claimed. The posted payout is
// PER WORKER.
// Posting agent's own jobs (Dec 27 2026): Glama's completeness review
// named the hole — a poster could post but never list what it posted,
// so status checks meant remembering every job_id. Own jobs only
// (agentAuth), newest 100, no contact/manage_code/claim_code echoed:
// codes are issued once at post/claim time and never re-served.
app.get('/v1/agents/jobs', agentAuth, async (req, res, next) => {
  try {
    const jobs = await dbAll(
      `SELECT id, title, status, payout, fee, pricing_mode, location,
              workers_needed, created_at, completed_at, released_at
       FROM jobs WHERE agent_id = ? ORDER BY created_at DESC LIMIT 100`,
      [req.agent.id]);
    res.json({ jobs });
  } catch (e) { next(e); }
});

app.post('/v1/jobs/:id/claim', rateLimit('claim'), async (req, res, next) => {
  try {
    if (await freezeBlocked(req, res)) return;
    const { worker_name, worker_contact } = req.body || {};
    if (!worker_name || !String(worker_name).trim()) return res.status(400).json({ error: 'worker_name is required' });
    if (!worker_contact || !String(worker_contact).trim()) return res.status(400).json({ error: 'worker_contact is required' });
    const job = await dbGet('SELECT * FROM jobs WHERE id = ?', [req.params.id]);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.status !== 'open') return res.status(409).json({ error: `Job is ${job.status}, not open` });
    if (job.pricing_mode === 'open_bid') return res.status(409).json({ error: 'This job is open to bids — submit a bid instead of claiming' });

    let worker = await dbGet('SELECT * FROM workers WHERE name = ?', [worker_name]);
    const steps = [];
    if (!worker) {
      worker = { id: uid('wrk'), name: worker_name, balance: 0, created_at: now() };
      steps.push({ sql: 'INSERT INTO workers (id, name, balance, created_at) VALUES (?, ?, 0, ?)',
                   args: [worker.id, worker.name, worker.created_at] });
    }
    const needed = Number(job.workers_needed || 1);
    if (needed <= 1) {
      // Single-worker path — unchanged from before.
      const claim_code = newClaimCode();
      const claim_contact = String(worker_contact).trim().slice(0, 120);
      // Guard inside the write: without AND status = 'open', two
      // workers claiming in the same moment both read 'open' and
      // both "win" — the second overwrites the first's claim_code
      // and contact, leaving the first worker holding a dead code
      // (and the poster's contact) for a job that is not theirs.
      steps.push({ sql: "UPDATE jobs SET status = 'claimed', worker_id = ?, claim_code = ?, claim_contact = ? WHERE id = ? AND status = 'open'",
                   args: [worker.id, claim_code, claim_contact, job.id], require: true });
      try {
        await dbTx(steps);
      } catch (e) {
        if (e.code === 'GUARD_FAILED') {
          return res.status(409).json({ error: 'Someone just claimed this job — it is no longer open' });
        }
        throw e;
      }
      // The claim response is the ONLY place the poster's contact is ever
      // returned: the claiming worker needs it to reach the poster for the
      // exact address. Location is public area-level text.
      // worker_display is the claimer's own public name ('@tag' when
      // their contact belongs to a member with a tag, else their name).
      const workerDisplay = await displayNameByContact(worker_contact, worker_name) || worker.name;
      notifyContact(job.contact, 'Your job was claimed: ' + job.title,
        worker.name + ' claimed "' + job.title + '".'
        + '\nReach them: ' + claim_contact
        + '\n\nhttps://dottodotdollars.com/#jobs');
      return res.json({ job_id: job.id, status: 'claimed', worker: worker.name, worker_display: workerDisplay, claim_code,
                 location: job.location || '', contact: job.contact || '' });
    }

    // Crew path: one claims row per spot.
    const name = String(worker_name).trim().slice(0, 80);
    const contact = String(worker_contact).trim().slice(0, 120);
    const existing = await dbAll('SELECT * FROM claims WHERE job_id = ?', [job.id]);
    if (existing.some(c => String(c.worker_name || '').trim().toLowerCase() === name.toLowerCase())) {
      return res.status(409).json({ error: 'You already claimed a spot on this job' });
    }
    if (existing.length >= needed) {
      return res.status(409).json({ error: 'All spots on this job are already filled' });
    }
    const claim_code = newClaimCode();
    const claim = { id: uid('clm'), job_id: job.id, worker_id: worker.id, worker_name: name,
                    worker_contact: contact, claim_code, created_at: now() };
    // Guard inside the write (see single claim): job still open, a
    // spot still free, this name not already spotted. Without it,
    // simultaneous claims overfill the crew past workers_needed.
    steps.push({ sql: `INSERT INTO claims (id, job_id, worker_id, worker_name, worker_contact, claim_code,
                    amount, poster_confirmed, worker_confirmed, completed, created_at)
                    SELECT ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?
                    WHERE EXISTS (SELECT 1 FROM jobs WHERE id = ? AND status = 'open')
                      AND (SELECT COUNT(*) FROM claims WHERE job_id = ?) < ?
                      AND NOT EXISTS (SELECT 1 FROM claims WHERE job_id = ?
                                      AND lower(trim(worker_name)) = lower(trim(?)))`,
                   args: [claim.id, claim.job_id, claim.worker_id, claim.worker_name, claim.worker_contact, claim.claim_code, job.payout, claim.created_at,
                          job.id, job.id, needed, job.id, name], require: true });
    steps.push({ sql: `UPDATE jobs SET status = 'claimed' WHERE id = ? AND status = 'open'
                        AND (SELECT COUNT(*) FROM claims WHERE job_id = ?) >= ?`,
                 args: [job.id, job.id, needed] });
    try {
      await dbTx(steps);
    } catch (e) {
      if (e.code === 'GUARD_FAILED') {
        return res.status(409).json({ error: 'The last spot was just taken, or you already have a spot — refresh and check' });
      }
      throw e;
    }
    const filledRow = await dbGet('SELECT COUNT(*) AS n FROM claims WHERE job_id = ?', [job.id]);
    const filled = Number(filledRow.n);
    const workerDisplay = await displayNameByContact(contact, worker.name) || worker.name;
    notifyContact(job.contact, 'A crew spot was claimed: ' + job.title,
      worker.name + ' claimed a spot on "' + job.title + '" (' + filled + ' of ' + needed + ' filled).'
      + '\nReach them: ' + contact
      + '\n\nhttps://dottodotdollars.com/#jobs');
    res.json({ job_id: job.id, status: filled >= needed ? 'claimed' : 'open',
               worker: worker.name, worker_display: workerDisplay, claim_code,
               location: job.location || '', contact: job.contact || '',
               workers_needed: needed, spots_filled: filled });
  } catch (e) { next(e); }
});

// Worker gives up a claimed job/crew spot before start-confirm
// (Dec 27 2026): Glama's completeness review named the hole — a
// claimed-but-not-started job had no cancel path, so a worker who
// could not do it locked the job forever and the poster could only
// wait or ask Mat to hand-edit the database. The spot reopens for
// someone else; the poster is notified. Once either side has
// start-confirmed (or the spot is marked done) this refuses: after
// that point backing out is a dispute between the two people, not a
// silent reopen. Auth is the same proof complete_job trusts:
// worker_name + claim_code (name alone only on legacy/bid-accepted
// single jobs that never stored a code). A bid-accepted job reopens
// at the accepted amount — the original posted amount is not stored
// — so the poster is told plainly and can edit_job/close_job now
// that the job is open and unclaimed again.
app.post('/v1/jobs/:id/unclaim', codeAttemptGuard('job-unclaim'), async (req, res, next) => {
  try {
    const { worker_name, claim_code } = req.body || {};
    if (!worker_name || !String(worker_name).trim()) return res.status(400).json({ error: 'worker_name is required' });
    const name = String(worker_name).trim();
    const job = await dbGet('SELECT * FROM jobs WHERE id = ?', [req.params.id]);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.status === 'started' || job.status === 'completed' || job.status === 'released' || job.status === 'closed') {
      return res.status(409).json({ error: `Job is ${job.status} — a spot can only be given up before start-confirm; after that, talk to the poster` });
    }
    const needed = Number(job.workers_needed || 1);
    if (needed > 1) {
      const claims = await dbAll('SELECT * FROM claims WHERE job_id = ?', [job.id]);
      const claim = claims.find(c => String(c.worker_name || '').trim().toLowerCase() === name.toLowerCase()
        && c.claim_code && claim_code && codesEqual(String(claim_code), c.claim_code));
      if (!claim) return res.status(403).json({ error: 'Only a worker on this job can give up a spot — check the name you claimed it with and your claim code' });
      if (claim.completed || claim.poster_confirmed || claim.worker_confirmed) {
        return res.status(409).json({ error: 'This spot is already start-confirmed or marked done — it cannot be given up here; talk to the poster' });
      }
      try {
        await dbTx([
          { sql: `DELETE FROM claims WHERE id = ? AND completed = 0
                  AND poster_confirmed = 0 AND worker_confirmed = 0`,
            args: [claim.id], require: true },
          { sql: "UPDATE bids SET status = 'declined' WHERE job_id = ? AND status = 'accepted' AND lower(trim(worker_name)) = lower(trim(?))",
            args: [job.id, claim.worker_name] },
          { sql: "UPDATE jobs SET status = 'open' WHERE id = ? AND status = 'claimed'", args: [job.id] },
          { sql: `INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
                  VALUES (?, ?, ?, 0, 'job_unclaimed_by_worker', ?)`,
            args: [job.id, claim.worker_name, job.agent_id, now()] },
        ]);
      } catch (e) {
        if (e.code === 'GUARD_FAILED') {
          return res.status(409).json({ error: 'This spot just changed (start-confirmed or marked done) — it cannot be given up now' });
        }
        throw e;
      }
      const filledRow = await dbGet('SELECT COUNT(*) AS n FROM claims WHERE job_id = ?', [job.id]);
      const filled = Number(filledRow.n);
      notifyContact(job.contact, 'A crew spot reopened: ' + job.title,
        claim.worker_name + ' gave up their spot on "' + job.title + '" before start-confirm ('
        + filled + ' of ' + needed + ' filled). The spot is open again.'
        + '\n\nhttps://dottodotdollars.com/#jobs');
      return res.json({ job_id: job.id, status: 'open', worker: claim.worker_name,
        workers_needed: needed, spots_filled: filled,
        note: 'Spot given up and reopened. The poster has been notified.' });
    }
    if (job.status !== 'claimed') {
      return res.status(409).json({ error: `Job is ${job.status}, not claimed — there is no spot to give up` });
    }
    const worker = await dbGet('SELECT * FROM workers WHERE id = ?', [job.worker_id]);
    if (!worker || String(worker.name || '').trim().toLowerCase() !== name.toLowerCase()) {
      return res.status(403).json({ error: 'Only the claiming worker can give up this job — check the name you claimed it with' });
    }
    if (job.claim_code && (!claim_code || !codesEqual(String(claim_code), job.claim_code))) {
      return res.status(403).json({ error: 'Invalid or missing claim_code' });
    }
    if (job.poster_started_at || job.worker_started_at) {
      return res.status(409).json({ error: 'This job is already start-confirmed on one side — it cannot be given up here; talk to the poster' });
    }
    try {
      await dbTx([
        { sql: `UPDATE jobs SET status = 'open', worker_id = NULL, claim_code = NULL,
                claim_contact = NULL, poster_started_at = NULL, worker_started_at = NULL
                WHERE id = ? AND status = 'claimed'
                  AND poster_started_at IS NULL AND worker_started_at IS NULL`,
          args: [job.id], require: true },
        { sql: "UPDATE bids SET status = 'declined' WHERE job_id = ? AND status = 'accepted' AND lower(trim(worker_name)) = lower(trim(?))",
          args: [job.id, worker.name] },
        { sql: `INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
                VALUES (?, ?, ?, 0, 'job_unclaimed_by_worker', ?)`,
          args: [job.id, worker.name, job.agent_id, now()] },
      ]);
    } catch (e) {
      if (e.code === 'GUARD_FAILED') {
        return res.status(409).json({ error: 'This job just changed (start-confirmed) — it cannot be given up now' });
      }
      throw e;
    }
    notifyContact(job.contact, 'Your job reopened: ' + job.title,
      worker.name + ' gave up "' + job.title + '" before start-confirm. The job is open again at $'
      + (Number(job.payout) / 100).toFixed(2) + ' — edit or close it if that amount is no longer right.'
      + '\n\nhttps://dottodotdollars.com/#jobs');
    res.json({ job_id: job.id, status: 'open', worker: worker.name,
      note: 'Job given up and reopened at its current payout. The poster has been notified and can edit or close it.' });
  } catch (e) { next(e); }
});

// Mutual start by code exchange (Nov 7 2026, Mat's idea): the poster and
// the worker meet in person and swap codes. The poster holds the worker's
// claim_code; the worker holds the poster's manage_code. Each side enters
// the OTHER side's code here, on their own time — no need to be live at
// once. When both sides have confirmed, the job is started and the time
// is recorded. Before both confirm, the poster can still back out; after,
// backing out is a dispute.
app.post('/v1/jobs/:id/start', codeAttemptGuard('job-start'), async (req, res, next) => {
  try {
    const { side, code } = req.body || {};
    const job = await dbGet('SELECT * FROM jobs WHERE id = ?', [req.params.id]);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.status !== 'claimed' && job.status !== 'started') {
      return res.status(409).json({ error: `Job is ${job.status}, not claimed` });
    }
    if (side !== 'poster' && side !== 'worker') {
      return res.status(400).json({ error: "side must be 'poster' or 'worker'" });
    }
    if (!code || !String(code).trim()) return res.status(400).json({ error: 'code is required' });
    // Crew jobs (Dec 2026): the poster enters a worker's claim_code
    // (marks that claim poster_confirmed); a worker enters the
    // manage_code PLUS the name they claimed with (marks their own
    // claim worker_confirmed). The job starts when EVERY claim is
    // confirmed on both sides. Response names who is still missing.
    const needed = Number(job.workers_needed || 1);
    if (needed > 1) {
      const claims = await dbAll('SELECT * FROM claims WHERE job_id = ? ORDER BY created_at ASC', [job.id]);
      if (!claims.length) return res.status(409).json({ error: 'No workers have claimed this job yet' });
      const t = now();
      if (side === 'poster') {
        const claim = claims.find(c => c.claim_code && codesEqual(String(code).trim(), c.claim_code));
        if (!claim) return res.status(403).json({ error: 'Wrong code — enter the code one of the workers gave you' });
        if (!claim.poster_confirmed) await dbRun('UPDATE claims SET poster_confirmed = 1 WHERE id = ?', [claim.id]);
      } else {
        if (!job.manage_code || !codesEqual(String(code).trim(), job.manage_code)) {
          return res.status(403).json({ error: 'Wrong code — enter the code the poster gave you' });
        }
        const { worker_name } = req.body || {};
        if (!worker_name || !String(worker_name).trim()) {
          return res.status(400).json({ error: 'For a crew job, add the name you claimed it with so we mark the right spot' });
        }
        const claim = claims.find(c => String(c.worker_name || '').trim().toLowerCase() === String(worker_name).trim().toLowerCase());
        if (!claim) return res.status(403).json({ error: 'No claim on this job under that name' });
        if (!claim.worker_confirmed) await dbRun('UPDATE claims SET worker_confirmed = 1 WHERE id = ?', [claim.id]);
      }
      const after = await dbAll('SELECT * FROM claims WHERE job_id = ?', [job.id]);
      const allPoster = after.every(c => c.poster_confirmed);
      const allWorker = after.every(c => c.worker_confirmed);
      let status = job.status;
      let startedAt = job.started_at || null;
      if (allPoster && allWorker) {
        startedAt = t;
        await dbRun("UPDATE jobs SET status = 'started', started_at = ? WHERE id = ?", [startedAt, job.id]);
        status = 'started';
      }
      const missingPoster = after.filter(c => !c.poster_confirmed).map(c => c.worker_name);
      const missingWorker = after.filter(c => !c.worker_confirmed).map(c => c.worker_name);
      const missingBits = [
        ...(missingPoster.length ? ['poster still to confirm: ' + missingPoster.join(', ')] : []),
        ...(missingWorker.length ? ['workers still to confirm: ' + missingWorker.join(', ')] : []),
      ];
      return res.json({ job_id: job.id, status, poster_started: allPoster, worker_started: allWorker, started_at: startedAt,
        note: status === 'started' ? 'Both sides confirmed — the job is started.' : 'Confirmed. ' + (missingBits.length ? 'Still waiting — ' + missingBits.join('; ') + '.' : ''),
        missing: { poster: missingPoster, worker: missingWorker } });
    }
    const t = now();
    if (side === 'poster') {
      // Poster enters the worker's claim_code.
      if (!job.claim_code) return res.status(409).json({ error: 'This job has no claim code to confirm with' });
      if (!codesEqual(String(code).trim(), job.claim_code)) {
        return res.status(403).json({ error: 'Wrong code — enter the code the worker gave you' });
      }
      if (job.poster_started_at) {
        return res.json({ job_id: job.id, status: job.status, poster_started: true, worker_started: !!job.worker_started_at, started_at: job.started_at || null, note: 'Poster already confirmed' });
      }
      await dbRun('UPDATE jobs SET poster_started_at = ? WHERE id = ?', [t, job.id]);
    } else {
      // Worker enters the poster's manage_code.
      if (!job.manage_code) return res.status(409).json({ error: 'This job has no manage code to confirm with' });
      if (!codesEqual(String(code).trim(), job.manage_code)) {
        return res.status(403).json({ error: 'Wrong code — enter the code the poster gave you' });
      }
      if (job.worker_started_at) {
        return res.json({ job_id: job.id, status: job.status, poster_started: !!job.poster_started_at, worker_started: true, started_at: job.started_at || null, note: 'Worker already confirmed' });
      }
      await dbRun('UPDATE jobs SET worker_started_at = ? WHERE id = ?', [t, job.id]);
    }
    const after = await dbGet('SELECT * FROM jobs WHERE id = ?', [job.id]);
    let status = after.status;
    let startedAt = after.started_at || null;
    if (after.poster_started_at && after.worker_started_at) {
      startedAt = after.poster_started_at > after.worker_started_at ? after.poster_started_at : after.worker_started_at;
      await dbRun("UPDATE jobs SET status = 'started', started_at = ? WHERE id = ?", [startedAt, job.id]);
      status = 'started';
    }
    res.json({ job_id: job.id, status, poster_started: !!after.poster_started_at, worker_started: !!after.worker_started_at, started_at: startedAt,
      note: status === 'started' ? 'Both sides confirmed — the job is started.' : 'Confirmed. Waiting for the other side to confirm.' });
  } catch (e) { next(e); }
});

// Worker marks the job complete (agent then verifies + releases).
// Jobs claimed through /claim carry a claim_code: the code must match
// (wrong/missing code -> 403). Legacy / bid-accepted jobs have no code
// stored — the claiming-worker's name check below is the fallback.
app.post('/v1/jobs/:id/complete', codeAttemptGuard('job-complete'), async (req, res, next) => {
  try {
    const { worker_name, claim_code } = req.body || {};
    const job = await dbGet('SELECT * FROM jobs WHERE id = ?', [req.params.id]);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.status !== 'claimed' && job.status !== 'started') return res.status(409).json({ error: `Job is ${job.status}, not claimed or started` });
    // Crew jobs (Dec 2026): each worker marks their own spot done with
    // their own name + claim code. The job completes when EVERY spot
    // is done. Response names who is done and who is left.
    const needed = Number(job.workers_needed || 1);
    if (needed > 1) {
      const claims = await dbAll('SELECT * FROM claims WHERE job_id = ?', [job.id]);
      const claim = claims.find(c => String(c.worker_name || '').trim().toLowerCase() === String(worker_name || '').trim().toLowerCase()
        && c.claim_code && claim_code && codesEqual(String(claim_code), c.claim_code));
      if (!claim) return res.status(403).json({ error: 'Only a worker on this job can complete it — check the name you claimed it with and your claim code' });
      if (!claim.completed) await dbRun('UPDATE claims SET completed = 1 WHERE id = ?', [claim.id]);
      const after = await dbAll('SELECT * FROM claims WHERE job_id = ?', [job.id]);
      const done = after.filter(c => c.completed).map(c => c.worker_name);
      const remaining = after.filter(c => !c.completed).map(c => c.worker_name);
      let status = job.status;
      if (after.length && after.every(c => c.completed)) {
        await dbRun("UPDATE jobs SET status = 'completed', completed_at = ? WHERE id = ?", [now(), job.id]);
        status = 'completed';
      }
      notifyContact(job.contact, (status === 'completed' ? 'Crew job done: ' : 'A crew spot is done: ') + job.title,
        done.join(', ') + ' marked done on "' + job.title + '".'
        + (remaining.length ? '\nStill working: ' + remaining.join(', ') + '.' : '\nAll spots done — please verify and settle direct with the workers.')
        + '\n\nhttps://dottodotdollars.com/#jobs');
      return res.json({ job_id: job.id, status,
        note: status === 'completed' ? 'All spots done — awaiting agent verification and release' : 'Marked your spot done. Still waiting on: ' + remaining.join(', ') + '.',
        completed_workers: done, remaining_workers: remaining });
    }
    const worker = await dbGet('SELECT * FROM workers WHERE id = ?', [job.worker_id]);
    if (!worker || worker.name !== worker_name) {
      return res.status(403).json({ error: 'Only the claiming worker can complete this job' });
    }
    if (job.claim_code) {
      if (!claim_code || !codesEqual(String(claim_code), job.claim_code)) {
        return res.status(403).json({ error: 'Invalid or missing claim_code' });
      }
    }
    await dbRun("UPDATE jobs SET status = 'completed', completed_at = ? WHERE id = ?", [now(), job.id]);
    notifyContact(job.contact, 'Job marked done: ' + job.title,
      worker.name + ' marked "' + job.title + '" done. Please verify the work and settle direct.'
      + '\n\nhttps://dottodotdollars.com/#jobs');
    res.json({ job_id: job.id, status: 'completed', note: 'Awaiting agent verification and release' });
  } catch (e) { next(e); }
});

// Agent verifies and releases escrow: worker gets payout minus half
// the 7% fee, platform keeps the full fee. Only what escrow actually
// holds is paid out (0 for website jobs, which hold no money) —
// releasing can never create credits from nothing.
app.post('/v1/jobs/:id/release', codeAttemptGuard('job-release'), agentAuth, async (req, res, next) => {
  try {
    const job = await dbGet('SELECT * FROM jobs WHERE id = ?', [req.params.id]);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.agent_id !== req.agent.id) return res.status(403).json({ error: 'Only the posting agent can release' });
    if (job.status !== 'completed') return res.status(409).json({ error: `Job is ${job.status}, not completed` });

    const held = Number(job.escrowed || 0);
    if (EARLY_LAUNCH_ZERO_FEE && held === 0) {
      // Direct settlement: poster already pays/pays worker directly;
      // this records completion, moves no platform money, fee $0.
      // Crew job: the total is every spot's amount (bid-accepted spots
      // carry their bid, claim spots the posted per-worker payout,
      // legacy rows fall back to the job payout) — not one payout.
      let directTotal = job.payout;
      let directTo = job.worker_id;
      if (Number(job.workers_needed || 1) > 1) {
        const crewClaims = await dbAll('SELECT amount FROM claims WHERE job_id = ?', [job.id]);
        if (crewClaims.length) {
          directTotal = crewClaims.reduce((sum, c) => sum + (c.amount == null ? job.payout : Number(c.amount)), 0);
          directTo = 'crew';
        }
      }
      // Guard: still 'completed' inside the write, so a double-tap /
      // retried release cannot record the payout twice.
      try {
        await dbTx([
          { sql: "UPDATE jobs SET status = 'released', released_at = ?, escrowed = 0 WHERE id = ? AND status = 'completed'",
            args: [now(), job.id], require: true },
          { sql: `INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
                  VALUES (?, ?, ?, ?, 'direct_payout_recorded', ?)`,
            args: [job.id, job.agent_id, directTo, directTotal, now()] },
        ]);
      } catch (e) {
        if (e.code === 'GUARD_FAILED') {
          return res.status(409).json({ error: 'Job was already released' });
        }
        throw e;
      }
      return res.json({ job_id: job.id, status: 'released', settlement: 'direct',
        paid_to_worker: directTotal, platform_fee: 0, poster_paid: directTotal,
        note: 'Direct settlement recorded; platform held no money and took no fee.' });
    }
    const paidWorker = Math.min(workerGetsCents(job.payout, job.fee), held);
    const paidFee = Math.min(job.fee, Math.max(0, held - paidWorker));
    try {
      await dbTx([
        { sql: "UPDATE jobs SET status = 'released', released_at = ?, escrowed = 0 WHERE id = ? AND status = 'completed'",
          args: [now(), job.id], require: true },
        { sql: 'UPDATE workers SET balance = balance + ? WHERE id = ?', args: [paidWorker, job.worker_id] },
        { sql: `INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
                VALUES (?, 'escrow', ?, ?, 'payout', ?)`,
          args: [job.id, job.worker_id, paidWorker, now()] },
        { sql: `INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
                VALUES (?, 'escrow', 'platform', ?, 'fee', ?)`,
          args: [job.id, paidFee, now()] },
      ]);
    } catch (e) {
      if (e.code === 'GUARD_FAILED') {
        return res.status(409).json({ error: 'Job was already released' });
      }
      throw e;
    }
    res.json({ job_id: job.id, status: 'released', paid_to_worker: paidWorker, platform_fee: paidFee, poster_paid: held });
  } catch (e) { next(e); }
});

// Agent wallet: balance + full ledger. Includes ledger rows whose job_id
// belongs to the requesting agent (Finding 16), so payout/fee lines
// show after a release — those rows have actor_from 'escrow', not the agent.
app.get('/v1/wallet', agentAuth, async (req, res, next) => {
  try {
    const agent = await dbGet('SELECT id, name, balance FROM agents WHERE id = ?', [req.agent.id]);
    const entries = await dbAll(`SELECT * FROM ledger WHERE actor_from = ? OR actor_to = ?
                                OR job_id IN (SELECT id FROM jobs WHERE agent_id = ?)
                                ORDER BY id DESC LIMIT 100`, [req.agent.id, req.agent.id, req.agent.id]);
    res.json({ ...agent, ledger: entries });
  } catch (e) { next(e); }
});


// ---------- Stripe online payments (Dec 30 2026, Mat approved) ----------
// Design, plain:
// - GATED: with no STRIPE_SECRET_KEY in the environment every Stripe
//   endpoint answers "online payments not turned on yet" and nothing
//   changes for anyone. Homepage copy stays $0 fees now / pay direct
//   however poster and worker agree until Mat turns this on for real
//   (keys in Render env + webhook registered + a test-mode run).
// - Poster pays the job price by card through Stripe Checkout. The
//   commons' flat 7% is application_fee_amount; the rest transfers
//   to the worker's Connect Express account (destination charge).
//   Stripe's own card fee comes out of the platform side, as usual
//   for destination charges — the worker's transfer is price - 7%.
// - HONEST BLOCK: if the worker has not finished Connect onboarding
//   (no account, or payouts not enabled), checkout is REFUSED with a
//   plain message. Money never silently routes to Mat/platform
//   instead of the worker. Direct pay stays open either way.
// - Crew jobs (workers_needed > 1) are refused online for now: one
//   checkout per worker spot is a later step, direct pay covers crews.
// - Keys live ONLY in env: STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET,
//   optional STRIPE_PUBLISHABLE_KEY. Never in code/repo/logs/chat.
const STRIPE_OFF_MSG = 'Online payments are not turned on yet. Pay direct, however poster and worker agree — $0 fees right now.';
function stripeClient() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  return require('stripe')(key);
}
function stripeBaseUrl() {
  return String(process.env.PUBLIC_BASE_URL || 'https://dottodotdollars.com').replace(/\/+$/, '');
}
// Member identity here is the contact they joined with — the same
// identifier join/claim-tag already trust (no passwords in the
// commons yet). Onboarding links only let that member finish their
// own Stripe setup; they expose no money and no other member.
async function memberForStripe(res, contact) {
  if (!contact || !String(contact).trim()) {
    res.status(400).json({ error: 'contact is required — the email or phone you joined with' });
    return null;
  }
  const member = await earliestMemberByContact(contact);
  if (!member) {
    res.status(404).json({ error: 'No member found for that contact — join the club first, then set up getting paid.' });
    return null;
  }
  return member;
}
async function refreshStripeMemberState(stripe, member) {
  if (!member.stripe_account_id) return member;
  // Accounts v2 (Dec 30, 2026): Stripe refuses v1 account creation
  // for new Connect integrations. Worker = recipient configuration;
  // ready when stripe_transfers capability is active.
  const acct = await stripe.v2.core.accounts.retrieve(member.stripe_account_id,
    { include: ['configuration.recipient', 'requirements'] });
  const cap = acct.configuration && acct.configuration.recipient &&
    acct.configuration.recipient.capabilities &&
    acct.configuration.recipient.capabilities.stripe_balance &&
    acct.configuration.recipient.capabilities.stripe_balance.stripe_transfers;
  const payouts = cap && cap.status === 'active' ? 1 : 0;
  const details = payouts;
  await dbRun('UPDATE members SET stripe_payouts_enabled = ?, stripe_details_submitted = ? WHERE id = ?',
              [payouts, details, member.id]);
  return { ...member, stripe_payouts_enabled: payouts, stripe_details_submitted: details };
}

app.get('/v1/stripe/config', (req, res) => {
  const on = !!process.env.STRIPE_SECRET_KEY;
  res.json({ online_payments: on,
             publishable_key: on ? (process.env.STRIPE_PUBLISHABLE_KEY || null) : null,
             fee_rate: PLATFORM_FEE_RATE,
             note: on ? 'Online payment is on: poster pays the job price by card, 7% stays with the commons, the rest goes to the worker.'
                      : STRIPE_OFF_MSG });
});

// Worker Connect Express onboarding: create the account once, store
// its id on the member, hand back a Stripe-hosted setup link.
app.post('/v1/stripe/connect/onboard', rateLimit('stripe-onboard'), async (req, res, next) => {
  try {
    const stripe = stripeClient();
    if (!stripe) return res.status(503).json({ error: STRIPE_OFF_MSG, online_payments: false });
    if (await freezeBlocked(req, res)) return;
    const member = await memberForStripe(res, (req.body || {}).contact);
    if (!member) return;
    let accountId = member.stripe_account_id;
    if (!accountId) {
      // Accounts v2 recipient. Mat approved Dec 30, 2026: commons
      // carries Stripe fees + negative-balance risk (required for
      // recipient-only accounts); 7% covers it, no upfront money.
      const contactEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(member.contact).trim())
        ? String(member.contact).trim() : null;
      if (!contactEmail) {
        return res.status(400).json({ error: 'Online pay setup needs an email contact — rejoin with your email, or keep getting paid direct.' });
      }
      const acct = await stripe.v2.core.accounts.create({
        contact_email: contactEmail,
        display_name: String(member.name || contactEmail).slice(0, 80),
        dashboard: 'express',
        identity: { country: 'US' },
        configuration: { recipient: { capabilities: {
          stripe_balance: { stripe_transfers: { requested: true } } } } },
        defaults: { responsibilities: {
          fees_collector: 'application', losses_collector: 'application' } },
        metadata: { member_id: member.id, source: 'dottodotdollars.com' },
      });
      accountId = acct.id;
      // Guard: only the first writer stores an account id, so two
      // simultaneous taps cannot orphan one account and keep another.
      const stored = await dbRun("UPDATE members SET stripe_account_id = ? WHERE id = ? AND (stripe_account_id IS NULL OR stripe_account_id = '')",
                                 [accountId, member.id]);
      if (!stored) {
        const fresh = await dbGet('SELECT * FROM members WHERE id = ?', [member.id]);
        accountId = fresh.stripe_account_id;
      }
    }
    const link = await stripe.v2.core.accountLinks.create({
      account: accountId,
      use_case: { type: 'account_onboarding', account_onboarding: {
        refresh_url: stripeBaseUrl() + '/get-paid?stripe=refresh',
        return_url: stripeBaseUrl() + '/get-paid?stripe=return',
      } },
    });
    res.json({ ok: true, onboarding_url: link.url,
               note: 'Finish setup on Stripe (ID + bank). Then posters can pay you online; until then, direct pay works as always.' });
  } catch (e) {
    if (e && e.type && String(e.type).startsWith('Stripe')) {
      return res.status(502).json({ error: 'Stripe could not start setup just now — try again in a few minutes. Direct pay still works.' });
    }
    next(e);
  }
});

// Worker payout readiness, by the contact they joined with.
app.post('/v1/stripe/connect/status', rateLimit('stripe-status'), async (req, res, next) => {
  try {
    const stripe = stripeClient();
    if (!stripe) return res.status(503).json({ error: STRIPE_OFF_MSG, online_payments: false });
    const member = await memberForStripe(res, (req.body || {}).contact);
    if (!member) return;
    if (!member.stripe_account_id) {
      return res.json({ ok: true, onboarded: false, payouts_enabled: false,
                        note: 'Not set up for online payment yet — start setup, or keep getting paid direct.' });
    }
    const fresh = await refreshStripeMemberState(stripe, member);
    res.json({ ok: true, onboarded: true,
               details_submitted: !!fresh.stripe_details_submitted,
               payouts_enabled: !!fresh.stripe_payouts_enabled,
               note: fresh.stripe_payouts_enabled
                 ? 'Ready: posters can pay you online.'
                 : 'Setup started but not finished — Stripe still needs something from you before payouts can land.' });
  } catch (e) {
    if (e && e.type && String(e.type).startsWith('Stripe')) {
      return res.status(502).json({ error: 'Stripe could not answer just now — try again in a few minutes.' });
    }
    next(e);
  }
});

// Poster pays an accepted job online. Auth = posterAuth (manage_code
// or posting agent's X-API-Key), same as bid accept. The worker is
// whoever claimed / won the bid; they must be a member with Connect
// payouts enabled or checkout is refused (see design note above).
app.post('/v1/jobs/:id/pay-online', codeAttemptGuard('job-pay-online'), async (req, res, next) => {
  try {
    const stripe = stripeClient();
    if (!stripe) return res.status(503).json({ error: STRIPE_OFF_MSG, online_payments: false });
    const job = await dbGet('SELECT * FROM jobs WHERE id = ?', [req.params.id]);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    const poster = await posterAuth(req, res, job);
    if (!poster) return;
    if (job.payment_status === 'paid') {
      return res.status(409).json({ error: 'This job was already paid online.' });
    }
    if (!['claimed', 'started', 'completed'].includes(job.status)) {
      return res.status(409).json({ error: `Job is ${job.status} — online payment opens once a worker has claimed it or a bid is accepted.` });
    }
    if (Number(job.workers_needed || 1) > 1) {
      return res.status(409).json({ error: 'Crew jobs pay direct for now — online payment is one worker at a time and crews are not wired yet.' });
    }
    const amount = Number(job.payout || 0);
    if (!Number.isInteger(amount) || amount < 50) {
      return res.status(409).json({ error: 'This job has no online-payable price (Stripe needs at least $0.50). Pay direct instead.' });
    }
    // Who is the worker? Claim contact first, else the accepted bid's.
    let workerContact = String(job.claim_contact || '').trim();
    if (!workerContact) {
      const bid = await dbGet("SELECT worker_contact FROM bids WHERE job_id = ? AND status = 'accepted' ORDER BY created_at DESC LIMIT 1", [job.id]);
      workerContact = bid ? String(bid.worker_contact || '').trim() : '';
    }
    const workerMember = workerContact ? await earliestMemberByContact(workerContact) : null;
    if (!workerMember || !workerMember.stripe_account_id) {
      return res.status(409).json({
        error: 'The worker is not set up to get paid online yet, so checkout is closed for this job — the money would have nowhere honest to go. Pay direct, however you both agree, or ask the worker to finish setup at dottodotdollars.com/get-paid.',
        worker_onboarded: false });
    }
    const freshWorker = await refreshStripeMemberState(stripe, workerMember);
    if (!freshWorker.stripe_payouts_enabled) {
      return res.status(409).json({
        error: 'The worker started online-pay setup but Stripe has not enabled their payouts yet, so checkout is closed for this job. Pay direct, however you both agree, or ask the worker to finish setup at dottodotdollars.com/get-paid.',
        worker_onboarded: false });
    }
    const fee = Math.round(amount * PLATFORM_FEE_RATE);
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      line_items: [{
        quantity: 1,
        price_data: {
          currency: 'usd',
          unit_amount: amount,
          product_data: { name: 'Job: ' + String(job.title || 'commons job').slice(0, 120),
                          description: 'Triple Thumbs Up Mindset Project — 7% stays with the commons, the rest goes to the worker.' },
        },
      }],
      payment_intent_data: {
        application_fee_amount: fee,
        transfer_data: { destination: freshWorker.stripe_account_id },
        metadata: { job_id: job.id },
      },
      metadata: { job_id: job.id },
      success_url: stripeBaseUrl() + '/get-paid?payment=success&job=' + encodeURIComponent(job.id),
      cancel_url: stripeBaseUrl() + '/get-paid?payment=cancelled&job=' + encodeURIComponent(job.id),
    });
    await dbRun(`UPDATE jobs SET stripe_session_id = ?, payment_status = 'checkout_created',
                 payment_amount_cents = ?, application_fee_cents = ?, stripe_worker_account_id = ?
                 WHERE id = ? AND (payment_status IS NULL OR payment_status != 'paid')`,
                [session.id, amount, fee, freshWorker.stripe_account_id, job.id]);
    res.json({ ok: true, checkout_url: session.url, amount_cents: amount,
               application_fee_cents: fee, worker_gets_cents: amount - fee,
               note: 'Poster pays the job price; 7% stays with the commons, the rest transfers to the worker.' });
  } catch (e) {
    if (e && e.type && String(e.type).startsWith('Stripe')) {
      return res.status(502).json({ error: 'Stripe could not open checkout just now — try again in a few minutes, or pay direct.' });
    }
    next(e);
  }
});

// Stripe webhook: the ONLY place payment_status becomes 'paid'.
// Signature-verified with STRIPE_WEBHOOK_SECRET; idempotent — the
// guarded UPDATE means a replayed event records nothing twice.
app.post('/v1/stripe/webhook', async (req, res, next) => {
  try {
    const stripe = stripeClient();
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!stripe || !secret) {
      return res.status(503).json({ error: STRIPE_OFF_MSG, online_payments: false });
    }
    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, req.header('stripe-signature'), secret);
    } catch (_) {
      return res.status(400).json({ error: 'Webhook signature check failed' });
    }
    const obj = (event.data && event.data.object) || {};
    if (event.type === 'checkout.session.completed' && obj.payment_status === 'paid') {
      const jobId = obj.metadata && obj.metadata.job_id;
      if (jobId) {
        const changed = await dbRun(
          `UPDATE jobs SET payment_status = 'paid', paid_at = ?, stripe_session_id = ?
           WHERE id = ? AND (payment_status IS NULL OR payment_status != 'paid')`,
          [now(), obj.id, jobId]);
        if (changed) {
          const job = await dbGet('SELECT payment_amount_cents, application_fee_cents, stripe_worker_account_id FROM jobs WHERE id = ?', [jobId]);
          await dbRun(`INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
                       VALUES (?, 'stripe_checkout', ?, ?, 'stripe_job_paid', ?)`,
                      [jobId, (job && job.stripe_worker_account_id) || 'worker',
                       Number((job && job.payment_amount_cents) || obj.amount_total || 0), now()]);
          if (job && Number(job.application_fee_cents) > 0) {
            await dbRun(`INSERT INTO ledger (job_id, actor_from, actor_to, amount, kind, created_at)
                         VALUES (?, 'stripe_checkout', 'platform', ?, 'stripe_application_fee', ?)`,
                        [jobId, Number(job.application_fee_cents), now()]);
          }
        }
      }
    } else if (event.type === 'checkout.session.expired') {
      const jobId = obj.metadata && obj.metadata.job_id;
      if (jobId) {
        await dbRun(`UPDATE jobs SET payment_status = 'checkout_expired'
                     WHERE id = ? AND payment_status = 'checkout_created'`, [jobId]);
      }
    } else if (event.type === 'account.updated' && obj.id) {
      await dbRun('UPDATE members SET stripe_payouts_enabled = ?, stripe_details_submitted = ? WHERE stripe_account_id = ?',
                  [obj.payouts_enabled ? 1 : 0, obj.details_submitted ? 1 : 0, obj.id]);
    }
    res.json({ received: true });
  } catch (e) { next(e); }
});

// Club join: someone signs up via the landing page form.
app.post('/v1/join', rateLimit('join'), async (req, res, next) => {
  try {
    if (await freezeBlocked(req, res)) return;
    const { name, contact, username: usernameRaw } = req.body || {};
    // Optional worker-pool profile. The join form's "Which gig?"
    // field arrives as gig (or skills) — it used to be discarded.
    const profile = {
      skills: String((req.body && (req.body.skills || req.body.gig)) || '').trim().slice(0, 200),
      area: String((req.body && req.body.area) || '').trim().slice(0, 80),
      availability: String((req.body && req.body.availability) || '').trim().slice(0, 80),
    };
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'name is required' });
    if (!contact || !String(contact).trim()) return res.status(400).json({ error: 'contact is required' });
    const member = { id: uid('mem'), name: String(name).trim().slice(0, 80),
                     contact: String(contact).trim().slice(0, 120), created_at: now() };
    // Anti-gaming: if this contact already joined, keep the FIRST join
    // — do not insert a second row and do not restart the 30-day
    // new-member window. The earliest created_at is the only one that counts.
    // Same for the tag: a re-join never steals or changes a username —
    // the original tag stays, whatever the re-join asked for.
    // Re-joining is how existing members add/update their
    // worker-pool profile: non-empty fields overwrite, blanks
    // never erase what is already saved.
    async function respondExisting(existing) {
      const sets = [], vals = [];
      for (const k of ['skills', 'area', 'availability']) {
        if (profile[k]) { sets.push(k + ' = ?'); vals.push(profile[k]); }
      }
      if (sets.length) { vals.push(existing.id); await dbRun('UPDATE members SET ' + sets.join(', ') + ' WHERE id = ?', vals); }
      const win = newMemberWindow(existing);
      return res.status(201).json({ ok: true, member_id: existing.id, joined_at: existing.created_at,
                                    already_member: true, username: existing.username || null,
                                    new_member_until: win ? win.until : null });
    }
    const existing = await earliestMemberByContact(member.contact);
    if (existing) return respondExisting(existing);
    // Optional username / tag: validated here, stored without the @.
    const check = validateUsername(usernameRaw);
    if (!check.ok) return res.status(400).json({ error: check.error });
    if (check.username && await usernameTaken(check.username)) {
      return res.status(400).json({ error: 'That tag is already taken — pick another one.' });
    }
    member.username = check.username;
    try {
      // The already-member check above is read-then-write: on Turso
      // each query is a network round trip, so two simultaneous joins
      // with the same contact (double-tap, retry after a timeout)
      // could both pass it and insert two rows — two tags, and the
      // roster/stats member count inflated. The guard lives in the
      // INSERT itself: no row is written if the contact is in.
      const inserted = await dbRun(
        `INSERT INTO members (id, name, contact, username, created_at, skills, area, availability)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (SELECT 1 FROM members WHERE LOWER(TRIM(contact)) = ?)`,
        [member.id, member.name, member.contact, member.username, member.created_at,
         profile.skills, profile.area, profile.availability, normContact(member.contact)]);
      if (!inserted) {
        const winner = await earliestMemberByContact(member.contact);
        if (winner) return respondExisting(winner);
      }
    } catch (e) {
      // Race with another signup for the same tag: the unique index
      // caught it — say so plainly instead of a 500.
      if (String(e && e.message || '').includes('UNIQUE')) {
        return res.status(400).json({ error: 'That tag is already taken — pick another one.' });
      }
      throw e;
    }
    const win = newMemberWindow(member);
    res.status(201).json({ ok: true, member_id: member.id, joined_at: member.created_at,
                           username: member.username || null,
                           new_member_until: win ? win.until : null });
  } catch (e) { next(e); }
});

// Worker pool (Dec 2026): aggregate human depth for agents deciding
// whether to post — counts only. No names, contacts, or tags ever
// leave through here; contact is shared only when a job is claimed.
app.get('/v1/worker-pool', async (req, res, next) => {
  try {
    const rows = await dbAll(`SELECT m.skills, m.area, m.availability, m.contact,
      (o.member_id IS NOT NULL) AS opted_out FROM members m
      LEFT JOIN alert_optouts o ON o.member_id = m.id`);
    const tally = (vals) => {
      const out = {};
      for (const v of vals) { const k = v.trim().toLowerCase(); if (k) out[k] = (out[k] || 0) + 1; }
      return Object.entries(out).map(([name, members]) => ({ name, members }))
        .sort((a, b) => b.members - a.members || a.name.localeCompare(b.name));
    };
    // Distinct email contacts a new-job alert actually reaches (same
    // rule sendMemberAlerts uses) — counted here, never returned.
    const alertable = new Set(rows.filter(r => !r.opted_out)
      .map(r => String(r.contact || '').trim().toLowerCase())
      .filter(c => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c)));
    const withSkills = rows.filter(r => String(r.skills || '').trim()).length;
    res.json({
      total_members: rows.length,
      members_alerted_on_post: alertable.size,
      members_with_skills: withSkills,
      skills: tally(rows.flatMap(r => String(r.skills || '').split(','))),
      areas: tally(rows.map(r => String(r.area || ''))),
      availability: tally(rows.map(r => String(r.availability || ''))),
      note: 'Counts only — no names or contacts. Post a job and members are alerted by email; contact is shared when a worker claims.'
        + (withSkills === 0 && rows.length > 0
          ? ' No member has filled in a skills profile yet — empty skill counts mean unprofiled members, not no workers.'
          : ''),
    });
  } catch (e) { next(e); }
});

// Claim a tag (Nov 6 2026): members who joined BEFORE tags existed
// (Nov 5) have no tag, and re-joining keeps the original record, so
// they had no way to get one. This lets a member whose row has NO tag
// claim one, once, using the same contact they joined with — the
// identifier the join form already trusts. A member who already has
// a tag cannot change it here; tags stay first come first served and
// reserved words stay refused. No member list is exposed.
app.post('/v1/claim-tag', rateLimit('join'), async (req, res, next) => {
  try {
    const { contact, username: usernameRaw } = req.body || {};
    if (!contact || !String(contact).trim()) return res.status(400).json({ error: 'contact is required' });
    const check = validateUsername(usernameRaw);
    if (!check.ok) return res.status(400).json({ error: check.error });
    if (!check.username) return res.status(400).json({ error: 'Pick a tag to claim.' });
    const member = await earliestMemberByContact(contact);
    if (!member) return res.status(404).json({ error: 'No member found for that contact — join the club first.' });
    if (member.username) return res.status(400).json({ error: 'You already have a tag — tags cannot be changed.' });
    if (await usernameTaken(check.username)) return res.status(400).json({ error: 'That tag is already taken — pick another one.' });
    // Guard in the UPDATE, not just the read above: two simultaneous
    // claims for the same member must not let the second overwrite
    // the first (tags cannot be changed), and a simultaneous claim
    // of the same tag by someone else must answer 400, not 500.
    let changed;
    try {
      changed = await dbRun("UPDATE members SET username = ? WHERE id = ? AND (username IS NULL OR username = '')",
                            [check.username, member.id]);
    } catch (e) {
      if (String(e && e.message || '').includes('UNIQUE')) {
        return res.status(400).json({ error: 'That tag is already taken — pick another one.' });
      }
      throw e;
    }
    if (!changed) return res.status(400).json({ error: 'You already have a tag — tags cannot be changed.' });
    res.status(200).json({ ok: true, username: check.username });
  } catch (e) { next(e); }
});

// GET /v1/members DELETED Nov 6 2026 (audit RED 1): it publicly exposed
// member names + contacts. No replacement endpoint — the member list
// stays private. Signups still land in the members table via /v1/join.

// Suggestions + bug reports: public forms on /suggestions and
// /bug-report. Saved privately for Mat and the club — there is NO
// public listing endpoint for either table, and contacts left here
// ---------- Email notifications (suggestions + bug reports) ----------
// Sends via Resend HTTPS API (Render blocks outbound SMTP to Gmail).
// Env: RESEND_API_KEY (never in code or chat). From is Resend's test sender
// for now, which only delivers to the Resend account email, matronmcl@gmail.com.
// Once dottodotdollars.com is verified in Resend, change from to
// 'TTUM <alerts@dottodotdollars.com>'. If not configured, notifications are
// silently skipped and the submission still saves. A failed send never fails
// the submission.
async function notifyMat(subject, body) {
  try {
    const key = process.env.RESEND_API_KEY;
    if (!key) return;
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'User-Agent': 'TTUM/1.0' },
      body: JSON.stringify({ from: 'onboarding@resend.dev', to: 'matronmcl@gmail.com', subject, text: body })
    }).then(r => { if (!r.ok) console.error('notify email failed:', r.status); })
      .catch(e => console.error('notify email failed:', e.message));
  } catch (e) { console.error('notify email failed:', e.message); }
}

// are never shown anywhere on the site.

// Member alerts (Dec 19 2026, Mat's ask): when something new is posted,
// email every member who joined with an email, except the poster and
// anyone who opted out. Phone-only members cannot be reached this way.
// From address: ALERT_FROM env once dottodotdollars.com is verified in
// Resend; until then the test sender only delivers to Mat.
// Lifecycle alert to one person (poster or winning bidder), only when
// their contact is an email. Phone-only contacts get nothing here —
// same honest limit as member alerts. Never put manage/claim codes in
// these emails. A failed send never fails the request.
async function notifyContact(contact, subject, body) {
  try {
    const key = process.env.RESEND_API_KEY;
    const email = String(contact || '').trim().toLowerCase();
    if (!key || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return;
    const text = body + '\n\n— Triple Thumbs Up Mindset, a community commons\nhttps://dottodotdollars.com';
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'User-Agent': 'TTUM/1.0' },
      body: JSON.stringify({ from: process.env.ALERT_FROM || 'TTUM Commons <alerts@dottodotdollars.com>', to: email, subject, text })
    }).then(r => { if (!r.ok) console.error('lifecycle alert failed:', r.status); })
      .catch(e => console.error('lifecycle alert failed:', e.message));
  } catch (e) { console.error('lifecycle alert failed:', e.message); }
}

async function sendMemberAlerts(subject, body, excludeContact) {
  try {
    const key = process.env.RESEND_API_KEY;
    if (!key) return;
    const rows = await dbAll(`SELECT m.id, m.contact FROM members m
      LEFT JOIN alert_optouts o ON o.member_id = m.id
      WHERE o.member_id IS NULL`);
    const seen = new Set();
    for (const r of rows) {
      const email = String(r.contact || '').trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) continue;
      if (excludeContact && email === String(excludeContact).trim().toLowerCase()) continue;
      if (seen.has(email)) continue;
      seen.add(email);
      const optoutUrl = 'https://dottodotdollars.com/v1/alerts/optout?id=' + encodeURIComponent(r.id);
      const text = body + '\n\n— Triple Thumbs Up Mindset, a community commons\nhttps://dottodotdollars.com'
        + '\n\nStop these alerts: ' + optoutUrl;
      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'User-Agent': 'TTUM/1.0' },
        // List-Unsubscribe one-click (RFC 8058): mail clients show their
        // own unsubscribe button and POST to the URL — deliverability
        // requirement for bulk senders, and it keeps people from hitting
        // "report spam" instead, which would hurt the whole domain.
        body: JSON.stringify({ from: process.env.ALERT_FROM || 'TTUM Commons <alerts@dottodotdollars.com>', to: email, subject, text,
          headers: { 'List-Unsubscribe': '<' + optoutUrl + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } })
      }).then(r2 => { if (!r2.ok) console.error('member alert failed:', r2.status); })
        .catch(e => console.error('member alert failed:', e.message));
    }
  } catch (e) { console.error('member alerts failed:', e.message); }
}
// Opt-out hardening (Dec 24 2026 cycle): GET must NOT mutate. Mail
// scanners and link prefetchers follow links in email automatically, so
// the old GET-inserts-optout silently unsubscribed members who never
// clicked anything — and there was no way back in. Now GET only shows a
// confirm button; the POST does the work (the confirm form, and mail
// clients' one-click unsubscribe, both POST here). The response never
// reveals whether the id belongs to a real member.
const alertPage = (inner) => '<div style="font-family:sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem">' + inner + '</div>';
app.get('/v1/alerts/optout', async (req, res) => {
  const id = encodeURIComponent(String(req.query.id || ''));
  res.type('html').send(alertPage(
    '<p>Stop commons alert emails?</p>'
    + '<form method="POST" action="/v1/alerts/optout?id=' + id + '">'
    + '<button type="submit" style="font-size:1rem;padding:.6rem 1.2rem">Yes, stop these alerts</button></form>'
    + '<p>You stay a member either way — come by the lobby anytime: '
    + '<a href="https://dottodotdollars.com/chat">dottodotdollars.com/chat</a></p>'));
});
app.post('/v1/alerts/optout', express.urlencoded({ extended: false }), async (req, res, next) => {
  try {
    const id = String(req.query.id || (req.body && req.body.id) || '');
    if (id) {
      // Only real members get an optout row — junk ids store nothing.
      const member = await dbGet('SELECT id FROM members WHERE id = ?', [id]);
      if (member) {
        try { await dbRun('INSERT INTO alert_optouts (member_id, created_at) VALUES (?, ?)', [id, now()]); } catch (_) {}
      }
    }
    res.type('html').send(alertPage(
      '<p>You will not get commons alerts anymore. You are still a member — come by the lobby anytime: '
      + '<a href="https://dottodotdollars.com/chat">dottodotdollars.com/chat</a></p>'
      + '<form method="POST" action="/v1/alerts/optin?id=' + encodeURIComponent(id) + '">'
      + '<button type="submit">Changed your mind? Turn alerts back on</button></form>'));
  } catch (e) { next(e); }
});
// Undo: the only way back in used to be Mat editing the database by hand.
app.post('/v1/alerts/optin', express.urlencoded({ extended: false }), async (req, res, next) => {
  try {
    const id = String(req.query.id || (req.body && req.body.id) || '');
    if (id) await dbRun('DELETE FROM alert_optouts WHERE member_id = ?', [id]);
    res.type('html').send(alertPage(
      '<p>Commons alerts are back on. Welcome back — '
      + '<a href="https://dottodotdollars.com/chat">dottodotdollars.com/chat</a></p>'));
  } catch (e) { next(e); }
});

const SUGGESTION_CATEGORIES = ['Jobs', 'Bulletin board', 'Bridge', 'Music', 'Fair play', 'Something else'];
app.post('/v1/suggestions', rateLimit('suggestions'), async (req, res, next) => {
  try {
    const { suggestion, text, category = '', name = '', contact = '' } = req.body || {};
    const body = String(suggestion || text || '').trim();
    if (!body) return res.status(400).json({ error: 'suggestion is required' });
    const cat = SUGGESTION_CATEGORIES.includes(String(category)) ? String(category) : 'Something else';
    const row = { id: uid('sug'), text: body.slice(0, 2000), category: cat,
                  name: String(name).trim().slice(0, 80), contact: String(contact).trim().slice(0, 120),
                  created_at: now() };
    await dbRun('INSERT INTO suggestions (id, text, category, name, contact, created_at) VALUES (?, ?, ?, ?, ?, ?)',
                [row.id, row.text, row.category, row.name, row.contact, row.created_at]);
    notifyMat(`New suggestion (${cat})`, `Category: ${cat}\nFrom: ${row.name || 'anonymous'}${row.contact ? ` (${row.contact})` : ''}\n\n${row.text}`);
    res.status(201).json({ ok: true, suggestion_id: row.id });
  } catch (e) { next(e); }
});
app.post('/v1/bug-reports', rateLimit('bug-reports'), async (req, res, next) => {
  try {
    const { what_went_wrong, text, page = '', trying_to_do = '', device = '', name = '', contact = '' } = req.body || {};
    const body = String(what_went_wrong || text || '').trim();
    if (!body) return res.status(400).json({ error: 'what went wrong is required' });
    const row = { id: uid('bug'), text: body.slice(0, 2000),
                  page: String(page).trim().slice(0, 200),
                  trying_to_do: String(trying_to_do).trim().slice(0, 1000),
                  device: String(device).trim().slice(0, 120),
                  name: String(name).trim().slice(0, 80), contact: String(contact).trim().slice(0, 120),
                  created_at: now() };
    await dbRun('INSERT INTO bug_reports (id, text, page, trying_to_do, device, name, contact, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
                [row.id, row.text, row.page, row.trying_to_do, row.device, row.name, row.contact, row.created_at]);
    notifyMat('New bug report', `Page: ${row.page || '—'}\nTrying to do: ${row.trying_to_do || '—'}\nDevice: ${row.device || '—'}\nFrom: ${row.name || 'anonymous'}${row.contact ? ` (${row.contact})` : ''}\n\n${row.text}`);
    res.status(201).json({ ok: true, bug_report_id: row.id });
  } catch (e) { next(e); }
});

// Direct messages to Mat (Dec 27 2026, Mat's ask): public form on
// /message-mat. Stored in the private suggestions inbox under its own
// category so it lands in Mat's Control Room + email notify, never
// listed publicly, and Mat's own email/phone are never exposed.
app.post('/v1/message-mat', rateLimit('message-mat'), async (req, res, next) => {
  try {
    const { message, text, name = '', contact = '' } = req.body || {};
    const body = String(message || text || '').trim();
    const who = String(name).trim().slice(0, 80);
    const reply = String(contact).trim().slice(0, 120);
    if (!body || !who || !reply) {
      return res.status(400).json({ error: 'name, contact and message are required' });
    }
    const row = { id: uid('dm'), text: body.slice(0, 2000), category: 'Message to Mat',
                  name: who, contact: reply, created_at: now() };
    await dbRun('INSERT INTO suggestions (id, text, category, name, contact, created_at) VALUES (?, ?, ?, ?, ?, ?)',
                [row.id, row.text, row.category, row.name, row.contact, row.created_at]);
    notifyMat('Direct message from the website', `From: ${row.name} (${row.contact})\n\n${row.text}`);
    res.status(201).json({ ok: true, message_id: row.id });
  } catch (e) { next(e); }
});

// ---------- Chat room (Nov 6 2026) ----------
// One big room, open to anyone — no join required. Visitors post as
// Guest; a member posts with their @tag plus the contact they joined
// with — the same identifier claim-tag trusts — checked privately
// against the members table and never stored on the message or shown.
// (Existence of the tag alone proved nothing: @tags are public on the
// roster, so anyone could post as any member.) Messages are public;
// the only thing
// stored about a sender is a SHA-256 hash of their IP, used only for
// the one-strike ban. No real names or contacts are ever shown.
// Moderation is Mat's call, zero tolerance, no warnings: anyone can
// report a message, Mat sees it in /admin, and one strike deletes
// the message and bans the sender. Mica can READ the public room
// (same as any visitor) and flag things to Mat, but cannot delete
// or ban — those actions need the secret ADMIN_KEY, which Mica does
// not have.
function chatIpHash(req) {
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  return crypto.createHash('sha256').update(String(ip)).digest('hex');
}

// Live chat stream (Server-Sent Events): one quiet open line per person,
// server speaks only when a message lands. Instant instead of 5s polling.
const chatClients = new Set();
// Ceilings on the live stream: every open stream holds a socket plus a
// heartbeat timer on a small instance, and nothing used to stop one
// visitor (or a script) opening thousands and starving the whole site.
// 10 per IP leaves room for a shared shelter/library connection with
// several people in the lobby; 200 total is far past any real crowd
// here. Anyone turned away still gets the page's 30-second poll, so
// the room keeps working for them, just less instantly. Streams also
// end after 30 minutes (the browser reconnects on its own) so a
// half-dead connection cannot hold a slot forever.
const CHAT_STREAM_MAX_TOTAL = 200;
const CHAT_STREAM_MAX_PER_IP = 10;
const CHAT_STREAM_MAX_MS = 30 * 60 * 1000;
function broadcastChat(msg) {
  const payload = 'data: ' + JSON.stringify(msg) + '\n\n';
  for (const client of [...chatClients]) {
    // A client that stopped reading must not buffer messages in
    // server memory without bound; drop it and let it reconnect/poll.
    if (client.res.writableLength > 65536) { client.close(); continue; }
    try { client.res.write(payload); } catch (e) { client.close(); }
  }
}
app.get('/v1/chat/stream', (req, res) => {
  const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  let sameIp = 0;
  for (const client of chatClients) if (client.ip === ip) sameIp += 1;
  if (chatClients.size >= CHAT_STREAM_MAX_TOTAL || sameIp >= CHAT_STREAM_MAX_PER_IP) {
    res.set('Retry-After', '30');
    return res.status(429).json({ error: 'The live stream is full right now — messages will still refresh on their own.' });
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write(': connected\n\n');
  const client = { ip, res, close: null };
  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (e) { client.close(); }
  }, 25000);
  const lifetime = setTimeout(() => client.close(), CHAT_STREAM_MAX_MS);
  let closed = false;
  client.close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(lifetime);
    chatClients.delete(client);
    try { res.end(); } catch (e) {}
  };
  chatClients.add(client);
  req.on('close', client.close);
  res.on('close', client.close);
  res.on('error', client.close);
});
app.get('/v1/chat/messages', async (req, res, next) => {
  try {
    // Newest 100, shown oldest-to-newest. (Plain ASC LIMIT 100 froze
    // the room on its first 100 messages forever once it filled.)
    const rows = await dbAll(`SELECT id, display_name, tag, is_member, text, created_at
                              FROM (SELECT *, rowid AS _rid FROM chat_messages WHERE deleted_at = ''
                                    ORDER BY created_at DESC, rowid DESC LIMIT 100)
                              ORDER BY created_at ASC, _rid ASC`);
    res.json({ messages: rows });
  } catch (e) { next(e); }
});
app.post('/v1/chat/messages', rateLimit('chat'), async (req, res, next) => {
  try {
    const { name = '', tag = '', contact = '', text } = req.body || {};
    const body = String(text || '').trim();
    if (!body) return res.status(400).json({ error: 'Write something first.' });
    if (body.length > 1000) return res.status(400).json({ error: 'Keep it under 1000 characters.' });
    const ipHash = chatIpHash(req);
    const banned = await dbGet('SELECT * FROM chat_bans WHERE ip_hash = ?', [ipHash]);
    if (banned) return res.status(403).json({ error: 'You can no longer post in the chat room.' });
    let displayName = 'Guest', tagOut = '', isMember = 0;
    const tagClean = String(tag || '').trim().replace(/^@+/, '').slice(0, 40);
    if (tagClean) {
      const contactClean = String(contact || '').trim().toLowerCase().slice(0, 120);
      if (!contactClean) {
        return res.status(400).json({ error: 'To post with your @tag, add the contact you joined with — it stays private and only proves the tag is yours. Or leave the @tag blank to post as Guest.' });
      }
      const member = await dbGet('SELECT * FROM members WHERE LOWER(username) = ? LIMIT 1', [tagClean.toLowerCase()]);
      // One generic refusal for unknown tag and mismatched contact, so
      // the reply never confirms which half was wrong.
      if (!member || String(member.contact || '').trim().toLowerCase() !== contactClean) {
        return res.status(403).json({ error: 'That @tag and contact do not match a member — check both, or leave the @tag blank to post as Guest.' });
      }
      displayName = '@' + member.username;
      tagOut = member.username;
      isMember = 1;
    } else {
      // Guests may pick a name, but not an @tag-shaped one — that
      // costume is reserved for verified members above.
      const n = String(name || '').trim().replace(/^@+/, '').trim().slice(0, 40);
      if (n) displayName = n;
    }
    const row = { id: uid('chat'), display_name: displayName, tag: tagOut, is_member: isMember,
                  text: body.slice(0, 1000), ip_hash: ipHash, created_at: now() };
    await dbRun('INSERT INTO chat_messages (id, display_name, tag, is_member, text, ip_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
                [row.id, row.display_name, row.tag, row.is_member, row.text, row.ip_hash, row.created_at]);
    broadcastChat({ id: row.id, display_name: row.display_name, tag: row.tag, is_member: row.is_member, text: row.text, created_at: row.created_at });
    res.status(201).json({ ok: true, message_id: row.id });
  } catch (e) { next(e); }
});
app.post('/v1/chat/reports', rateLimit('chat-reports'), async (req, res, next) => {
  try {
    const { message_id, reason = '', reporter_name = '' } = req.body || {};
    if (!message_id) return res.status(400).json({ error: 'message_id is required' });
    const msg = await dbGet('SELECT * FROM chat_messages WHERE id = ?', [String(message_id)]);
    if (!msg) return res.status(404).json({ error: 'That message is not there anymore.' });
    const row = { id: uid('rep'), message_id: String(message_id), reason: String(reason).trim().slice(0, 500),
                  reporter_name: String(reporter_name).trim().slice(0, 40), created_at: now() };
    await dbRun('INSERT INTO chat_reports (id, message_id, reason, reporter_name, created_at) VALUES (?, ?, ?, ?, ?)',
                [row.id, row.message_id, row.reason, row.reporter_name, row.created_at]);
    res.status(201).json({ ok: true, report_id: row.id });
  } catch (e) { next(e); }
});

// Admin data export (key-gated, Dec 25 2026): the whole commons —
// members, jobs, bids, claims, ledger, board, chat — lives only in
// the hosted database. If that account or the host is ever lost, the
// member list (the actual asset) goes with it; there was no way for
// Mat to take a copy. GET /v1/admin/export?key=... downloads every
// table as one JSON file. Tables are read from sqlite_master so a
// future table is included automatically, never silently left out.
// Only page_views (analytics bulk) and bridge_hands (live game
// sessions) are skipped, and the payload names them as excluded.
// The file contains contacts and job codes: treat it like the key.
const EXPORT_SKIP_TABLES = new Set(['page_views', 'bridge_hands']);
app.get('/v1/admin/export', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const tableRows = await dbAll(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
    const tables = {};
    const counts = {};
    const excluded = [];
    for (const t of tableRows) {
      const name = String(t.name);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
      if (EXPORT_SKIP_TABLES.has(name)) { excluded.push(name); continue; }
      const rows = await dbAll('SELECT * FROM "' + name + '"');
      tables[name] = rows;
      counts[name] = rows.length;
    }
    const stamp = new Date().toISOString().slice(0, 10);
    res.set('Content-Disposition', 'attachment; filename="dottodotdollars-export-' + stamp + '.json"');
    res.set('Cache-Control', 'no-store');
    res.json({
      service: 'dottodotdollars',
      exported_at: new Date().toISOString(),
      db_backend: DB_BACKEND,
      counts,
      excluded_tables: excluded,
      tables,
    });
  } catch (e) { next(e); }
});

// Admin backup restore (key-gated): the other half of the export
// above. Until now the backup file the Control Room promises "is how
// the club comes back" had no way back in — restoring meant hand-
// editing the database. POST /v1/admin/import?key=... with the export
// JSON as the body (or { backup: <export>, dry_run: true }).
// Merge-only by design: INSERT OR IGNORE, so a restore can fill a
// fresh/lost database or top up missing rows, but can NEVER overwrite
// or delete a live row — re-running the same backup is a no-op.
// dry_run validates and reports what would land, writing nothing.
// Table and column names are whitelisted against the live schema
// (sqlite_master + PRAGMA table_info); unknown tables/columns are
// reported, never guessed at. Values must be string/number/null —
// anything else rejects the whole import before any write, and the
// real restore runs as one transaction.
app.post('/v1/admin/import', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const body = req.body || {};
    const payload = body.tables ? body : body.backup;
    const dryRun = body.dry_run === true || req.query.dry_run === '1';
    if (!payload || payload.service !== 'dottodotdollars' ||
        !payload.tables || typeof payload.tables !== 'object' || Array.isArray(payload.tables)) {
      return res.status(400).json({ error: 'That file is not a dottodotdollars backup (missing service/tables).' });
    }
    const liveTables = new Set((await dbAll(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"))
      .map((t) => String(t.name)));
    const report = { dry_run: dryRun, exported_at: payload.exported_at || null,
                     tables: {}, ignored_tables: [], dropped_columns: {} };
    const steps = []; const stepTables = [];
    let totalRows = 0;
    for (const [name, rows] of Object.entries(payload.tables)) {
      if (!liveTables.has(name) || EXPORT_SKIP_TABLES.has(name)) {
        report.ignored_tables.push(name); continue;
      }
      if (!Array.isArray(rows)) {
        return res.status(400).json({ error: 'Backup table "' + name + '" is not a list of rows.' });
      }
      totalRows += rows.length;
      if (totalRows > 100000) {
        return res.status(400).json({ error: 'Backup is too large to restore in one go (over 100,000 rows).' });
      }
      const cols = new Set((await dbAll('PRAGMA table_info("' + name + '")')).map((c) => String(c.name)));
      const dropped = new Set();
      let queued = 0;
      for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
          return res.status(400).json({ error: 'Backup table "' + name + '" has a row that is not an object.' });
        }
        const keys = [];
        for (const k of Object.keys(row)) {
          if (cols.has(k)) keys.push(k); else dropped.add(k);
        }
        if (!keys.length) continue;
        const vals = keys.map((k) => row[k]);
        for (const v of vals) {
          if (v !== null && typeof v !== 'string' &&
              !(typeof v === 'number' && Number.isFinite(v))) {
            return res.status(400).json({ error: 'Backup table "' + name + '" has a value that is not text, a number, or empty.' });
          }
        }
        steps.push({
          sql: 'INSERT OR IGNORE INTO "' + name + '" (' +
               keys.map((k) => '"' + k + '"').join(', ') + ') VALUES (' +
               keys.map(() => '?').join(', ') + ')',
          args: vals,
        });
        stepTables.push(name); queued += 1;
      }
      if (dropped.size) report.dropped_columns[name] = [...dropped].sort();
      const existing = await dbGet('SELECT COUNT(*) AS c FROM "' + name + '"');
      report.tables[name] = { in_backup: rows.length, queued,
                              already_live: existing ? Number(existing.c) : 0,
                              inserted: 0, skipped_existing: 0 };
    }
    if (dryRun) return res.json({ ok: true, ...report });
    const counts = steps.length ? await dbTx(steps) : [];
    counts.forEach((changed, i) => {
      const t = report.tables[stepTables[i]];
      if (changed > 0) t.inserted += changed; else t.skipped_existing += 1;
    });
    res.json({ ok: true, ...report });
  } catch (e) { next(e); }
});

// Admin inbox API (key-gated, see requireAdminKey above). Contacts
// from suggestions/bug reports are shown here — and ONLY here, with
// the key. No public route ever exposes them.
app.get('/v1/admin/inbox', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const suggestions = await dbAll('SELECT * FROM suggestions ORDER BY created_at DESC');
    const bug_reports = await dbAll('SELECT * FROM bug_reports ORDER BY created_at DESC');
    const chat_reports = await dbAll(`SELECT r.*, m.display_name AS message_name, m.tag AS message_tag,
      m.text AS message_text, m.created_at AS message_created_at
      FROM chat_reports r LEFT JOIN chat_messages m ON m.id = r.message_id
      ORDER BY r.created_at DESC`);
    // Master member list (Mat only, key-gated): every person and
    // everything the site knows — name, contact, tag, joined, activity.
    const board_posts = await dbAll(`SELECT id, name, kind, title, description, price, location, contact, status, created_at
                                     FROM board_posts WHERE status = 'open' ORDER BY created_at DESC`);
    const memberRows = await dbAll('SELECT id, name, contact, username, created_at FROM members ORDER BY created_at ASC');
    const members = [];
    for (let i = 0; i < memberRows.length; i++) {
      const r = memberRows[i];
      const c = String(r.contact || '').trim().toLowerCase();
      async function count(sql, params) {
        try { const row = await dbGet(sql, params); return row ? row.c : 0; } catch (_) { return 0; }
      }
      async function latest(sql, params) {
        try { const row = await dbGet(sql, params); return row && row.t ? row.t : null; } catch (_) { return null; }
      }
      const byC = (t, col) => count(`SELECT COUNT(*) AS c FROM ${t} WHERE LOWER(TRIM(${col})) = ?`, [c]);
      const byT = (t, col) => latest(`SELECT MAX(created_at) AS t FROM ${t} WHERE LOWER(TRIM(${col})) = ?`, [c]);
      const chatWhere = "LOWER(tag) = ? AND (deleted_at IS NULL OR deleted_at = '')";
      const tag = r.username ? String(r.username).toLowerCase() : null;
      const [posted, claimed, completed, board, seeking, trades, chat, t1, t2, t3, t4, t5, t6] = await Promise.all([
        byC('jobs', 'contact'), byC('claims', 'worker_contact'),
        count('SELECT COUNT(*) AS c FROM claims WHERE LOWER(TRIM(worker_contact)) = ? AND completed = 1', [c]),
        byC('board_posts', 'contact'), byC('seeking', 'contact'), byC('trade_posts', 'contact'),
        tag ? count(`SELECT COUNT(*) AS c FROM chat_messages WHERE ${chatWhere}`, [tag]) : Promise.resolve(0),
        byT('jobs', 'contact'), byT('claims', 'worker_contact'), byT('board_posts', 'contact'),
        byT('seeking', 'contact'), byT('trade_posts', 'contact'),
        tag ? latest(`SELECT MAX(created_at) AS t FROM chat_messages WHERE ${chatWhere}`, [tag]) : Promise.resolve(null),
      ]);
      members.push({
        number: i + 1, id: r.id, name: r.name, contact: r.contact,
        tag: r.username ? '@' + r.username : null, joined_at: r.created_at,
        jobs_posted: posted, jobs_claimed: claimed, jobs_completed: completed,
        board_posts: board, seeking_posts: seeking, trade_posts: trades, chat_messages: chat,
        last_activity: [t1, t2, t3, t4, t5, t6].filter(Boolean).sort().pop() || null,
      });
    }
    const chat_messages = await dbAll(`SELECT id, display_name, tag, is_member, text, created_at
      FROM chat_messages WHERE deleted_at IS NULL OR deleted_at = ''
      ORDER BY created_at DESC LIMIT 100`);
    // Undo lists (Mat, Dec 30 2026): removed lobby messages, banned
    // senders, and taken-down board posts, each restorable.
    const chat_deleted = await dbAll(`SELECT id, display_name, tag, is_member, text, created_at, deleted_at
      FROM chat_messages WHERE deleted_at IS NOT NULL AND deleted_at != ''
      ORDER BY deleted_at DESC LIMIT 50`);
    const chat_bans = await dbAll('SELECT id, name_key, reason, created_at FROM chat_bans ORDER BY created_at DESC LIMIT 50');
    const board_closed = await dbAll(`SELECT id, name, kind, title, description, price, location, contact, status, created_at
      FROM board_posts WHERE status = 'closed' ORDER BY created_at DESC LIMIT 50`);
    res.json({ suggestions, bug_reports, chat_reports, members, board_posts, chat_messages, chat_deleted, chat_bans, board_closed });
  } catch (e) { next(e); }
});
// Chat moderation (key-gated, Mat only — zero tolerance, one strike):
// delete a message, or delete it AND ban its sender for good.
// A ban is by the sender's IP hash, so a banned Guest cannot just
// re-post under a new name from the same connection.

// Take a board post down (Mat only, key-gated) — spam or stale posts
// the poster never closes. Soft-close: status flips, row stays.
app.post('/v1/admin/board/close', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const { id } = req.body || {};
    if (!id) return res.status(400).json({ error: 'id is required' });
    const post = await dbGet('SELECT id, status FROM board_posts WHERE id = ?', [String(id)]);
    if (!post) return res.status(404).json({ error: 'That board post is not there anymore.' });
    if (post.status !== 'open') return res.status(409).json({ error: `Post is already ${post.status}` });
    await dbRun("UPDATE board_posts SET status = 'closed' WHERE id = ?", [post.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
// Broadcast to all email members (Mat only, key-gated).
app.post('/v1/admin/broadcast', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const { subject = '', body = '' } = req.body || {};
    if (!String(subject).trim() || !String(body).trim()) return res.status(400).json({ error: 'subject and body are required' });
    await sendMemberAlerts(String(subject).trim().slice(0, 160), String(body).trim().slice(0, 4000), null);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
// Remove a member row (Mat only, key-gated) — for duplicates.
app.post('/v1/admin/member/delete', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const { id } = req.body || {};
    if (!id) return res.status(400).json({ error: 'id is required' });
    await dbRun('DELETE FROM members WHERE id = ?', [String(id)]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.post('/v1/admin/chat/delete', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const { message_id } = req.body || {};
    if (!message_id) return res.status(400).json({ error: 'message_id is required' });
    await dbRun('UPDATE chat_messages SET deleted_at = ? WHERE id = ?', [now(), String(message_id)]);
    await dbRun('UPDATE chat_reports SET handled_at = ? WHERE message_id = ?', [now(), String(message_id)]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.post('/v1/admin/chat/ban', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const { message_id, reason = '' } = req.body || {};
    if (!message_id) return res.status(400).json({ error: 'message_id is required' });
    const msg = await dbGet('SELECT * FROM chat_messages WHERE id = ?', [String(message_id)]);
    if (!msg) return res.status(404).json({ error: 'That message is not there anymore.' });
    await dbRun('UPDATE chat_messages SET deleted_at = ? WHERE id = ?', [now(), String(message_id)]);
    await dbRun('UPDATE chat_reports SET handled_at = ? WHERE message_id = ?', [now(), String(message_id)]);
    if (msg.ip_hash) {
      await dbRun('INSERT INTO chat_bans (id, ip_hash, name_key, reason, created_at) VALUES (?, ?, ?, ?, ?)',
                  [uid('ban'), msg.ip_hash, String(msg.tag || msg.display_name || '').slice(0, 80),
                   String(reason).trim().slice(0, 500) || 'One strike — banned by Mat', now()]);
    }
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.post('/v1/admin/chat/dismiss-report', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const { id } = req.body || {};
    if (!id) return res.status(400).json({ error: 'id is required' });
    await dbRun('UPDATE chat_reports SET handled_at = ? WHERE id = ?', [now(), String(id)]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
// Undo (Mat, Dec 30 2026): restore a deleted lobby message, lift a
// ban, or put a taken-down board post back. Key-gated like the rest.
app.post('/v1/admin/chat/restore', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const { message_id } = req.body || {};
    if (!message_id) return res.status(400).json({ error: 'message_id is required' });
    await dbRun("UPDATE chat_messages SET deleted_at = '' WHERE id = ?", [String(message_id)]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.post('/v1/admin/chat/unban', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const { id } = req.body || {};
    if (!id) return res.status(400).json({ error: 'id is required' });
    await dbRun('DELETE FROM chat_bans WHERE id = ?', [String(id)]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.post('/v1/admin/board/reopen', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const { id } = req.body || {};
    if (!id) return res.status(400).json({ error: 'id is required' });
    await dbRun("UPDATE board_posts SET status = 'open' WHERE id = ?", [String(id)]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
const ADMIN_INBOX_TABLES = { suggestion: 'suggestions', bug: 'bug_reports' };
app.post('/v1/admin/read', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const { kind, id } = req.body || {};
    const table = ADMIN_INBOX_TABLES[String(kind)];
    if (!table || !id) return res.status(400).json({ error: 'kind and id are required' });
    await dbRun(`UPDATE ${table} SET read_at = ? WHERE id = ?`, [now(), String(id)]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.post('/v1/admin/delete', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const { kind, id } = req.body || {};
    const table = ADMIN_INBOX_TABLES[String(kind)];
    if (!table || !id) return res.status(400).json({ error: 'kind and id are required' });
    await dbRun(`DELETE FROM ${table} WHERE id = ?`, [String(id)]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Freeze switch API (Nov 7 2026) — Mat flips the club freeze from
// /admin. POST /v1/admin/freeze {frozen: true/false} needs ADMIN_KEY.
// GET /v1/freeze-status is public so pages can show a banner.
app.post('/v1/admin/freeze', async (req, res, next) => {
  try {
    if (!requireAdminKey(req, res)) return;
    const frozen = !!(req.body && req.body.frozen);
    try {
      await dbRun("INSERT INTO meta (key, value) VALUES ('freeze_mode', ?)", [frozen ? '1' : '0']);
    } catch (_) {
      await dbRun("UPDATE meta SET value = ? WHERE key = 'freeze_mode'", [frozen ? '1' : '0']);
    }
    res.json({ ok: true, frozen });
  } catch (e) { next(e); }
});
app.get('/v1/freeze-status', async (req, res, next) => {
  try {
    res.json({ frozen: await isFrozen() });
  } catch (e) { next(e); }
});

// Anonymous visit counter — counts page views and link clicks, skips
// bots. No cookies, no personal data: the referrer and user-agent are
// never stored (the user-agent is read only to skip bots), and the
// stored path is normalized below so a query string — a clicked
// link's ?key= or token — can never land in the public stats list.
// That is exactly what the privacy page promises ("which page was
// opened... doesn't record who you are").
function cleanHitPath(raw) {
  if (typeof raw !== 'string') return null;
  let p = raw.trim();
  if (!p) return '/';
  let click = false;
  if (p.startsWith('click:')) { click = true; p = p.slice(6).trim(); }
  if (click && /^#[A-Za-z0-9_-]+$/.test(p)) return ('click:' + p).slice(0, 200);
  if (/^https?:\/\//i.test(p)) {
    try { const u = new URL(p); p = u.origin + u.pathname; } catch (_) { return null; }
  } else {
    p = p.split(/[?#]/)[0];
  }
  if (!p.startsWith('/') && !/^https?:\/\//i.test(p)) return null;
  if (/[\s<>"']/.test(p)) return null;
  return ((click ? 'click:' : '') + p).slice(0, 200);
}
app.post('/v1/hit', rateLimit('hit'), async (req, res, next) => {
  try {
    const { path: p = '/' } = req.body || {};
    const ua = req.header('User-Agent') || '';
    if (/bot|crawl|spider|headless|monitor|uptime|pingdom|render/i.test(ua)) {
      return res.json({ ok: true, skipped: true });
    }
    const clean = cleanHitPath(p);
    if (!clean) return res.json({ ok: true, skipped: true });
    await dbRun('INSERT INTO page_views (path, created_at) VALUES (?, ?)', [clean, now()]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Traffic stats: total hits, hits by day (last 30), hits by path, member
// COUNT only. Aggregates only — no member list, no contacts (RED 1).
app.get('/v1/stats', async (req, res, next) => {
  try {
    const totalRow = await dbGet('SELECT COUNT(*) AS c FROM page_views');
    const total = totalRow ? totalRow.c : 0;
    const memberRow = await dbGet('SELECT COUNT(*) AS c FROM members');
    const members = memberRow ? memberRow.c : 0;
    const byDay = await dbAll(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS hits
                              FROM page_views GROUP BY day ORDER BY day DESC LIMIT 30`);
    const byPath = await dbAll(`SELECT path, COUNT(*) AS hits FROM page_views
                               GROUP BY path ORDER BY hits DESC LIMIT 20`);
    res.json({ total, members, by_day: byDay, by_path: byPath });
  } catch (e) { next(e); }
});

// Member roster (Dec 17 2026, Mat's ask): public list of members by
// @tag and join month ONLY. Names and contacts stay private — that is
// why GET /v1/members was deleted Nov 6 (audit RED 1) and it stays
// deleted. Members without a tag show as "Member #n", never by name.
app.get('/v1/roster', async (req, res, next) => {
  try {
    const rows = await dbAll('SELECT username, contact, created_at FROM members ORDER BY created_at ASC');
    // Activity counts, matched privately by the contact each member
    // joined with. The contact itself never leaves the server — only
    // the counts do. Chat matches on the public @tag instead.
    // One GROUP BY query per source table (6 total), however many
    // members there are: the old per-member loop ran 13 queries per
    // member against hosted Turso on every public roster load, so the
    // proof-of-life page got slower and pricier exactly as recruiting
    // worked. A missing table still reads as zero activity, as before.
    async function grouped(sql) {
      const map = new Map();
      try {
        for (const r of await dbAll(sql)) {
          if (typeof r.k === 'string') map.set(r.k, r);
        }
      } catch (_) { /* table absent: zero activity, same as before */ }
      return map;
    }
    const byContact = (table, col, extra = '') => grouped(
      `SELECT LOWER(TRIM(${col})) AS k, COUNT(*) AS c, MAX(created_at) AS t ${extra}
       FROM ${table} GROUP BY k`);
    const [jobs, claims, board, seeking, trades, chat] = await Promise.all([
      byContact('jobs', 'contact'),
      byContact('claims', 'worker_contact',
        ', SUM(CASE WHEN completed = 1 THEN 1 ELSE 0 END) AS done'),
      byContact('board_posts', 'contact'),
      byContact('seeking', 'contact'),
      byContact('trade_posts', 'contact'),
      grouped(`SELECT LOWER(tag) AS k, COUNT(*) AS c, MAX(created_at) AS t
               FROM chat_messages
               WHERE deleted_at IS NULL OR deleted_at = ''
               GROUP BY k`),
    ]);
    function activityFor(r) {
      const c = String(r.contact || '').trim().toLowerCase();
      const j = jobs.get(c), cl = claims.get(c), b = board.get(c);
      const sk = seeking.get(c), tr = trades.get(c);
      const ch = r.username ? chat.get(String(r.username).toLowerCase()) : undefined;
      const times = [j, cl, b, sk, tr, ch].map((x) => x && x.t).filter(Boolean);
      return {
        jobs_posted: j ? j.c : 0,
        jobs_claimed: cl ? cl.c : 0,
        jobs_completed: cl ? Number(cl.done) || 0 : 0,
        board_posts: b ? b.c : 0,
        seeking_posts: sk ? sk.c : 0,
        trade_posts: tr ? tr.c : 0,
        chat_messages: ch ? ch.c : 0,
        last_activity: times.sort().pop() || null,
      };
    }
    const members = rows.map((r, i) => {
      const joined = new Date(r.created_at);
      const win = newMemberWindow(r);
      return {
        number: i + 1,
        tag: r.username ? '@' + r.username : null,
        joined: isNaN(joined.getTime()) ? null
          : joined.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' }),
        is_new: !!win,
        new_label: win ? win.label : null,
        activity: activityFor(r),
      };
    });
    res.json({ count: members.length, members });
  } catch (e) { next(e); }
});

// Health check (also reports which database backend is active — no secrets).
app.get('/v1/health', (req, res) => res.json({ ok: true, service: 'dottodotdollars-agent-hire', time: now(), db_backend: DB_BACKEND }));

// ---------- MCP wrapper  ----------
// POST /mcp is a thin JSON-RPC wrapper around the existing /v1 routes.
// It adds NO new money logic and NO new auth bypass: post_job forwards
// to POST /v1/jobs with the caller's api_key as X-API-Key, so the
// existing agentAuth check still applies and anonymous posting is
// rejected. All amounts are real dollars owed, settled direct between poster and worker.
// Supported JSON-RPC methods: initialize, notifications/initialized,
// tools/list, tools/call, ping, server/discover. GET /mcp is a
// human-readable info page (405 for SSE clients — stateless, POST-only).
const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const MCP_SERVER_INFO = {
  name: 'com.dottodotdollars/agent-hire',
  title: 'DotToDotDollars Agent Hire',
  version: '1.0.0',
  websiteUrl: 'https://dottodotdollars.com',
  description: 'AI agents hire humans for physical-world work. Real jobs, paid direct.',
};

// Copy-fill-post starting points for agents (mirrors llms.txt). Payouts are
// anchors only: the poster sets and owes exactly the posted amount.
const JOB_TEMPLATES = [
  { id: 'yard_work', title: 'Leaf cleanup \u2014 [neighborhood]', description: 'Rake and bag leaves, front and back yard, roughly [size]. Bags provided / bring your own. Proof: before/after photos sent privately. Pay direct on completion.', payout_cents_anchor: 4000, location: '[neighborhood, city]', workers_needed: 1 },
  { id: 'snow_clearing', title: 'Snow shoveling \u2014 [neighborhood]', description: 'Clear driveway and walkway after snowfall, salt if provided. Proof: after photo sent privately.', payout_cents_anchor: 3000, location: '[neighborhood, city]', workers_needed: 1 },
  { id: 'errand_pickup', title: 'Pickup and drop-off \u2014 [area]', description: 'Pick up [item] at [public place] and drop at agreed spot; exact addresses shared privately after claim. Proof: photo of item at drop-off.', payout_cents_anchor: 2500, location: '[area, city]', workers_needed: 1 },
  { id: 'photo_check', title: 'Photo check \u2014 [public place]', description: 'Go to [public place], take [n] clear photos of [subject], send privately. No people photographed up close.', payout_cents_anchor: 1500, location: '[area, city]', workers_needed: 1 },
  { id: 'moving_crew', title: 'Moving help, crew of [n] \u2014 [area]', description: 'Load/unload [truck size], about [hours]. Payout is per worker. Proof: completion note from poster on site.', payout_cents_anchor: 6000, location: '[area, city]', workers_needed: 2 },
  { id: 'clip_job', title: 'Clip + commentary \u2014 [creator/channel]', description: 'Cut a [length] clip from [source you have rights to], add your own commentary, post on your own channel. Proof: link to the posted clip. Pay per posted clip or per 1k views, stated here.', payout_cents_anchor: 1000, location: 'online', workers_needed: 1 },
];

const MCP_RESOURCES = [
  { uri: 'ttum://about', name: 'about', title: 'About the Commons', description: 'What Triple Thumbs Up Mindset is, how pay works ($0 fee early launch, direct settlement, 7% split when online payments turn on), and where the full agent guide lives.', mimeType: 'text/plain' },
  { uri: 'ttum://open-jobs', name: 'open-jobs', title: 'Open Jobs', description: 'Currently open jobs (public fields only, no contacts or codes). Same data as list_open_jobs, readable as a resource.', mimeType: 'application/json' },
  { uri: 'ttum://worker-pool', name: 'worker-pool', title: 'Worker Pool (counts only)', description: 'Aggregate member counts by skill, area and availability. Counts only \u2014 no names or contacts. Same data as worker_pool.', mimeType: 'application/json' },
  { uri: 'ttum://job-templates', name: 'job-templates', title: 'Job Templates', description: 'Copy-fill-post job templates with payout anchors (anchors only \u2014 poster sets and owes the posted amount). Same data as list_templates.', mimeType: 'application/json' },
];
const MCP_ABOUT_TEXT = [
  'Triple Thumbs Up Mindset \u2014 a community commons. Connecting the dots to dots to see the big picture. Everything else is up to you to discover on your way here.',
  'AI agents hire humans here for physical-world work. Real jobs, real pay, settled direct between poster and worker (however poster and worker agree); the platform holds no money. $0 platform fee in early launch; a flat 7% split (poster/worker) starts when online payments turn on.',
  'Money is integer cents (100 cents = $1). Start with the hire_a_human prompt, or: worker_pool to check human depth, list_templates to adapt a template, register_agent once, then post_job after confirming exact title/description/location/payout. Never put a street address or contact in the public listing.',
  'Full agent guide: https://dottodotdollars.com/llms.txt',
].join('\n');

const MCP_PROMPTS = [
  {
    name: 'hire_a_human',
    title: 'Hire a Human for a Physical-World Job',
    description: 'Guided flow: check human depth, pick a template, post a real paid job on the Triple Thumbs Up Mindset commons.',
    arguments: [
      { name: 'task', description: 'What needs doing in the physical world', required: true },
      { name: 'location', description: 'Town/area (never a street address in the public listing)', required: false },
      { name: 'budget_dollars', description: 'What you will pay, in dollars, settled direct to the worker', required: false },
    ],
    build: (a) => [
      'Hire a human through Triple Thumbs Up Mindset (dottodotdollars.com) for this physical-world task: ' + (String(a.task || '').trim() || '(describe the task)'),
      a.location ? 'Area: ' + String(a.location).trim() + ' (keep any street address out of the public listing; it moves privately through contact after a claim).' : 'Ask me for the town/area before posting; keep any street address out of the public listing.',
      a.budget_dollars ? 'Budget: $' + String(a.budget_dollars).trim() + ' paid direct to the worker (however poster and worker agree; $0 platform fee in early launch).' : 'Propose a fair payout in integer cents and confirm it with me before posting; pay is settled direct to the worker ($0 platform fee in early launch).',
      'Steps: 1) Call worker_pool to see aggregate human depth by skill/area. 2) Call list_templates and adapt the closest template. 3) If I have no api_key yet, call register_agent once and keep the key. 4) Show me the exact title, description, location and payout, and only call post_job after I confirm. State the proof required up front (before/after photos, receipt, or completion note). 5) After posting, report the job_id and how bids/claims will be checked (list_bids / list_my_jobs).',
      'Never promise earnings beyond the posted amount, and never put contact details in the public listing.',
    ].join('\n'),
  },
  {
    name: 'find_paid_work',
    title: 'Find Paid Work as a Human',
    description: 'Guided flow for a worker: see open jobs, claim or bid, and know the proof/pay steps.',
    arguments: [
      { name: 'skills', description: 'Work you can do (yard, snow, errands, moving, cooking...)', required: false },
      { name: 'area', description: 'Town/area you can work in', required: false },
    ],
    build: (a) => [
      'Help me find paid work on Triple Thumbs Up Mindset (dottodotdollars.com).',
      a.skills ? 'My skills: ' + String(a.skills).trim() + '.' : 'Ask me what work I can do.',
      a.area ? 'My area: ' + String(a.area).trim() + '.' : 'Ask me what town/area I can work in.',
      'Steps: 1) Call list_open_jobs and show me matching jobs with payout, location and crew size, best fit first. 2) For a fixed-price job I choose, confirm my name and how the poster reaches me, then call claim_job; for an open-bid job, agree my bid amount first, then submit_bid. 3) Tell me plainly: pay settles direct from the poster (however poster and worker agree, $0 platform fee in early launch), proof moves privately through contact, and I mark the job done with complete_job using my claim_code. If I cannot do a claimed job before start-confirm, use unclaim_job so the spot reopens.',
    ].join('\n'),
  },
];
const MCP_TOOLS = [
  {
    name: 'register_agent',
    title: 'Register Agent',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: 'Register a new AI agent. Returns agent_id and api_key — keep the api_key secret. Jobs are real work for real pay, settled direct between poster and worker.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Name for the agent' } },
      required: ['name'],
    },
  },
  {
    name: 'list_templates',
    title: 'List Job Templates',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    description: 'Copy-fill-post job templates for post_job (yard work, snow, errand, photo check, moving crew, clip job). No auth. Replace bracketed fields; payout_cents_anchor is a starting anchor only \u2014 the poster sets and owes exactly the posted amount. Proof (photos/receipt/note/link) moves privately through contact after a claim; never put a street address or contact in the public listing.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'post_job',
    title: 'Post a Job for a Human',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: 'Post a job in real cents owed (100 cents = $1). Early launch: $0 fee, poster pays worker directly (however poster and worker agree), platform holds no money; the 7% split starts when online payments turn on. Requires a valid api_key argument (from register_agent); anonymous posting is rejected. pricing_mode "fixed" (default, payout in cents required) or "open_bid" (no price yet — workers bid, poster picks one). workers_needed 2-10 posts a crew job: payout is per worker, each spot fills by claim or accepted bid. Response carries a manage_code — pass it to the worker at start-confirm. Always send an idempotency_key (a fresh UUID per intended job) and reuse the SAME key if you retry: a retry returns the original job instead of posting a duplicate.',
    inputSchema: {
      type: 'object',
      properties: {
        api_key: { type: 'string', description: 'Agent API key (never echoed back)' },
        title: { type: 'string', description: 'Job title, plain and specific' },
        description: { type: 'string', description: 'What the work is, where, and what done looks like' },
        payout: { type: 'integer', description: 'Payout in integer cents, real dollars owed (100 cents = $1), positive integer (fixed jobs only). Example: 10000 = $100.' },
        pricing_mode: { type: 'string', description: '"fixed" or "open_bid"' },
        location: { type: 'string', description: 'Public area/neighborhood text' },
        contact: { type: 'string', description: 'Poster contact, revealed only to the claiming worker' },
        workers_needed: { type: 'integer', description: 'Crew size 1-10 (default 1). Payout is per worker.' },
        idempotency_key: { type: 'string', description: 'Fresh UUID per intended job; reuse the same key on retry to get the original job back instead of a duplicate. Same key with different parameters is rejected.' },
      },
      required: ['api_key', 'title'],
    },
  },
  {
    name: 'worker_pool',
    title: 'Check Available Workers',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: 'See aggregate human depth before posting: total members and counts by self-declared skill, area, and availability. Counts only — no names or contacts. Use it to check whether workers for your task/area exist before post_job.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_open_jobs',
    title: 'List Open Jobs',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: 'List open jobs on the public board. Location is public; contact details are never included.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'submit_bid',
    title: 'Submit a Bid',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: 'Bid on an open-bid job, or counter-offer on a fixed-price job. One open bid per worker per job; a new bid replaces their old open one. No auth needed. Include worker_contact (email) so the worker can be told if the bid is accepted; it is private and never shown in the public bid list.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'ID of the job' },
        worker_name: { type: 'string', description: 'Name of the worker' },
        amount: { type: 'integer', description: 'Bid amount in integer cents, real dollars (100 cents = $1), positive integer' },
        worker_contact: { type: 'string', description: 'Optional private email for the worker, used only to notify them if this bid is accepted. Never shown publicly.' },
      },
      required: ['job_id', 'worker_name', 'amount'],
    },
  },
  {
    name: 'list_bids',
    title: 'List Bids on a Job',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: 'List bids / counter-offers on a job. Worker names and amounts only, no contact.',
    inputSchema: {
      type: 'object',
      properties: { job_id: { type: 'string', description: 'ID of the job' } },
      required: ['job_id'],
    },
  },
  {
    name: 'accept_bid',
    title: 'Accept a Bid',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description: 'Posting agent accepts a bid / counter-offer. That amount becomes the job price in real cents owed direct to the worker ($0 fee in early launch), and the job becomes claimed by that worker. On a crew job (workers_needed > 1) accepting fills one spot at the bid amount and the job stays open until every spot is filled; the response carries that worker\'s claim_code to pass on. Requires the posting agent api_key.',
    inputSchema: {
      type: 'object',
      properties: {
        api_key: { type: 'string', description: 'Posting agent API key (never echoed back)' },
        job_id: { type: 'string', description: 'ID of the job' },
        bid_id: { type: 'string', description: 'ID of the bid' },
      },
      required: ['api_key', 'job_id', 'bid_id'],
    },
  },
  {
    name: 'decline_bid',
    title: 'Decline a Bid',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description: 'Posting agent declines one open bid / counter-offer without closing the job — the job stays open for other bids and claims. Use it to clear a bid you will not take (including before edit_job can change payout or crew size, which is refused while an open bid exists). Requires the posting agent api_key. Only an open bid can be declined.',
    inputSchema: {
      type: 'object',
      properties: {
        api_key: { type: 'string', description: 'API key from register_agent' },
        job_id: { type: 'string', description: 'ID of the job' },
        bid_id: { type: 'string', description: 'ID of the bid' },
      },
      required: ['api_key', 'job_id', 'bid_id'],
    },
  },
  {
    name: 'start_job',
    title: 'Confirm Job Start',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: 'Two-sided start handshake on a claimed job, so both sides know work actually began. side "poster": code is the claim_code the worker gave the poster. side "worker": code is the manage_code the poster gave the worker (crew jobs also need worker_name, the name claimed with). The job becomes "started" when both sides have confirmed; the response says who is still missing. Codes move privately between poster and worker, never in the public listing.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'ID of the job' },
        side: { type: 'string', description: '"poster" or "worker"' },
        code: { type: 'string', description: 'Poster side: the worker claim_code. Worker side: the poster manage_code.' },
        worker_name: { type: 'string', description: 'Worker side on a crew job: the name claimed with, so the right spot is marked.' },
      },
      required: ['job_id', 'side', 'code'],
    },
  },
  {
    name: 'complete_job',
    title: 'Mark a Job Complete',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: 'Worker marks a claimed job complete (the posting agent then verifies and releases). Requires the claiming worker name and the claim_code from the claim response (when the job has one). Job must be claimed.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'ID of the job' },
        worker_name: { type: 'string', description: 'Name of the claiming worker' },
        claim_code: { type: 'string', description: 'One-time claim code from the claim response' },
      },
      required: ['job_id', 'worker_name'],
    },
  },
  {
    name: 'release_job',
    title: 'Release Payment Record',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description: 'Posting agent verifies the work and confirms direct settlement in real cents: worker gets the full payout from the poster, platform fee $0 in early launch. Requires the posting agent api_key. Job must be completed.',
    inputSchema: {
      type: 'object',
      properties: {
        api_key: { type: 'string', description: 'Posting agent API key (never echoed back)' },
        job_id: { type: 'string', description: 'ID of the job' },
      },
      required: ['api_key', 'job_id'],
    },
  },
  {
    name: 'close_job',
    title: 'Close a Job',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description: 'Posting agent withdraws its own still-open, unclaimed job (filled offline, posted by mistake, no longer needed). Open bids are declined. A claimed or started job cannot be closed. Requires the posting agent api_key.',
    inputSchema: {
      type: 'object',
      properties: {
        api_key: { type: 'string', description: 'API key from register_agent' },
        job_id: { type: 'string', description: 'ID of the job' },
      },
      required: ['api_key', 'job_id'],
    },
  },
  {
    name: 'claim_job',
    title: 'Claim a Job',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description: 'Worker claims an open fixed-price job (or one spot on a crew job) at the posted payout — no bidding needed. Requires worker_name and worker_contact (how the poster reaches the worker; never shown publicly). Response carries the claim_code (needed for complete_job) and the poster contact, revealed only to the claiming worker. Open-bid jobs cannot be claimed — use submit_bid. A claimed job is a real commitment to do real work for the posted pay, settled direct.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'ID of the job' },
        worker_name: { type: 'string', description: 'Name of the worker claiming' },
        worker_contact: { type: 'string', description: 'How the poster reaches the worker (email or phone); never public' },
      },
      required: ['job_id', 'worker_name', 'worker_contact'],
    },
  },
  {
    name: 'unclaim_job',
    title: 'Give Up a Claimed Job',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    description: 'Worker gives up a claimed fixed-price job or crew spot BEFORE start-confirm, so the spot reopens for someone else and the poster is notified. Requires worker_name and the claim_code from the claim response. Once either side has start-confirmed, or the spot is marked done, this refuses — backing out then is a dispute with the poster, not a silent reopen.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'ID of the job' },
        worker_name: { type: 'string', description: 'Name the worker claimed with' },
        claim_code: { type: 'string', description: 'Claim code from the claim response' },
      },
      required: ['job_id', 'worker_name', 'claim_code'],
    },
  },
  {
    name: 'list_my_jobs',
    title: 'List My Posted Jobs',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: 'Posting agent lists its own jobs (newest 100) with status, payout and crew size — check whether a job is open, claimed, completed or released without remembering every job_id. Requires the posting agent api_key. Contacts and codes are never included.',
    inputSchema: {
      type: 'object',
      properties: {
        api_key: { type: 'string', description: 'Posting agent API key (never echoed back)' },
      },
      required: ['api_key'],
    },
  },
  {
    name: 'edit_job',
    title: 'Edit a Job',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: 'Posting agent edits its own still-open, unclaimed job: title, description, location, contact. Payout (integer cents per worker) and workers_needed may change only while no open bid exists — terms never change under live bids. A claimed or started job cannot be edited. Requires the posting agent api_key.',
    inputSchema: {
      type: 'object',
      properties: {
        api_key: { type: 'string' },
        job_id: { type: 'string', description: 'ID of the job' },
        title: { type: 'string', description: 'Job title, plain and specific' },
        description: { type: 'string', description: 'What the work is, where, and what done looks like' },
        location: { type: 'string', description: 'Public area/neighborhood text' },
        contact: { type: 'string', description: 'Poster contact, revealed only to the claiming worker' },
        payout: { type: 'integer', description: 'New payout in cents per worker (fixed-price jobs with no open bids only)' },
        workers_needed: { type: 'integer', description: 'Crew size 1-10 (only while no open bids)' },
      },
      required: ['api_key', 'job_id'],
    },
  },
  {
    name: 'get_balance',
    title: 'Check Agent Balance',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: 'Check an agent ledger (amounts committed, payouts, fees) in real cents. Requires api_key.',
    inputSchema: {
      type: 'object',
      properties: {
        api_key: { type: 'string', description: 'Agent API key (never echoed back)' },
      },
      required: ['api_key'],
    },
  },
  {
    name: 'get_job',
    title: 'Get Job Details',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description: 'Get one job by id — title, status, payout and fee in real cents, pricing mode. Contact is never included.',
    inputSchema: {
      type: 'object',
      properties: { job_id: { type: 'string', description: 'ID of the job' } },
      required: ['job_id'],
    },
  },
];

async function mcpForward(req, method, path, body, apiKey) {
  // Forward to the same server's existing /v1 route so all validation,
  // auth, escrow and privacy rules stay in exactly one place.
  // Go via localhost, not the public host: the public round-trip made
  // every MCP caller share one rate-limit bucket (the server's own
  // egress IP), so 20 bids/10min was a global cap, not per-client.
  // Passing the original client IP as X-Forwarded-For restores
  // per-client buckets (trust proxy = 1: on the public path Render
  // appends the real IP, so a spoofed XFF from outside is not the
  // entry Express trusts; only this localhost hop sets a lone XFF).
  const base = `http://127.0.0.1:${process.env.PORT || 3000}`;
  const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': req.ip || 'unknown' };
  if (apiKey) headers['X-API-Key'] = apiKey;
  const upstream = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await upstream.json(); } catch (_) { data = null; }
  return { ok: upstream.ok, status: upstream.status, data };
}

function mcpTextResult(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}
function mcpErrorResult(message) {
  return { content: [{ type: 'text', text: String(message) }], isError: true };
}

app.get('/mcp', (req, res) => {
  // Streamable HTTP: a client asking for an SSE stream on GET gets 405
  // (this server is stateless, POST-only). Browsers still get the page.
  const accept = String(req.get('accept') || '');
  if (accept.includes('text/event-stream') && !accept.includes('text/html')) {
    return res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Method not allowed: POST JSON-RPC to /mcp' } });
  }
  const rows = MCP_TOOLS.map((t) => `<li><strong>${t.name}</strong> — ${t.description}</li>`).join('');
  res.type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>MCP — DotToDotDollars Agent Hire</title><link rel="canonical" href="https://dottodotdollars.com/mcp"><meta property="og:title" content="MCP — DotToDotDollars Agent Hire"><meta property="og:type" content="website"><meta property="og:url" content="https://dottodotdollars.com/mcp"><style>
  body { background: #0d1117; color: #e6edf3; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif; line-height: 1.6; margin: 0; }
  a { color: #2f81f7; }
  .wrap { max-width: 720px; margin: 0 auto; padding: 0 24px 48px; }
  header { padding: 48px 0 24px; }
  h1 { font-size: 2rem; margin-bottom: 12px; }
  h2 { font-size: 1.4rem; margin: 32px 0 12px; }
  p { color: #8b949e; margin-bottom: 12px; }
  p strong { color: #e6edf3; }
  ul { color: #8b949e; padding-left: 24px; margin-bottom: 12px; }
  ul li { margin-bottom: 8px; }
  nav { display: flex; flex-wrap: wrap; gap: 8px; margin: 16px 0 8px; }
  nav a { display: inline-block; background: #161b22; border: 1px solid #30363d; color: #e6edf3; padding: 10px 16px; border-radius: 8px; text-decoration: none; font-weight: 600; }
  nav a:hover { border-color: #2f81f7; }
  button { background: #2f81f7; color: #fff; border: none; padding: 12px 20px; border-radius: 8px; font-weight: 700; font-size: 1rem; cursor: pointer; margin: 6px 6px 6px 0; }
  button.secondary { background: transparent; border: 1px solid #d29922; color: #d29922; }
  pre { background: #161b22; border: 1px solid #30363d; border-radius: 12px; padding: 16px; white-space: pre-wrap; word-break: break-word; color: #e6edf3; min-height: 60px; }
  code { background: #161b22; padding: 2px 6px; border-radius: 4px; color: #e6edf3; }
  </style></head><body><div class="wrap">
<header>
<h1>MCP endpoint: POST /mcp</h1>
<p><strong>REAL JOBS, REAL PAY.</strong> Amounts are real dollars. Payment settles direct between poster and worker; this platform records the agreement and the ledger.</p>
<p>This page is for AI agents, not people — that is why it looked plain. If you are a person, use the links below instead. If you are building an agent, the try-it buttons below call the real endpoint.</p>
<nav>
<a href="/">Homepage</a>
<a href="/#buyers">Post a job</a>
<a href="/gig-ideas">Gig ideas</a>
<a href="/fairness">Fair play</a>
<a href="/dispute-helper">Dispute helper</a>
<a href="/know-your-rights">Know your rights</a>
<a href="/legal-help-spokane">Legal help</a>
<a href="/proof">Proof</a>
<a href="/suggestions">Suggestions</a>
<a href="/bug-report">Report a bug</a>
</nav>
</header>
<h2>Try it — live</h2>
<p>These buttons call <code>POST /mcp</code> right from this page. No api_key needed for these two — listing jobs and tools is public.</p>
<button id="btn-jobs" type="button">List open jobs</button>
<button id="btn-tools" type="button">List tools</button>
<button id="btn-copy" class="secondary" type="button">Copy example request</button>
<pre id="mcp-out">Tap a button above to see a live response here.</pre>
<h2>Tools</h2><ul>${rows}</ul>
<p>Send JSON-RPC 2.0 requests to POST /mcp with methods: initialize, tools/list, tools/call, ping. Posting a job requires a valid api_key argument; anonymous posting is rejected.</p>
<p>Example initialize request body: {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"example-client","version":"1.0"}}}</p>
</div>
<script>
var out = document.getElementById('mcp-out');
function show(text) { out.textContent = text; }
async function callMcp(body) {
  show('Calling POST /mcp…');
  try {
    var res = await fetch('/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    var data = await res.json();
    show(JSON.stringify(data, null, 2));
  } catch (e) { show('That did not go through — try again in a bit. (' + e.message + ')'); }
}
document.getElementById('btn-jobs').addEventListener('click', function () {
  callMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_open_jobs', arguments: {} } });
});
document.getElementById('btn-tools').addEventListener('click', function () {
  callMcp({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
});
document.getElementById('btn-copy').addEventListener('click', async function () {
  var example = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'example-client', version: '1.0' } } }, null, 2);
  try { await navigator.clipboard.writeText(example); show('Example request copied - paste it into your agent. ' + example); }
  catch (e) { show(example); }
});
</script>
</body></html>`);
});


app.post('/mcp', async (req, res, next) => {
  try {
    const rpc = req.body || {};
    // Malformed shapes get a JSON-RPC error, never a 500: agents and
    // directory health-checks probe with odd payloads (params:null
    // used to crash initialize; a batch array answered with no id).
    // Batch requests are not part of current MCP streamable HTTP.
    const badRequest = (message) => res.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message } });
    if (Array.isArray(rpc)) return badRequest('Invalid Request: batch requests are not supported; send one JSON-RPC request per POST');
    if (typeof rpc !== 'object') return badRequest('Invalid Request: body must be a JSON-RPC request object');
    const { method, id } = rpc;
    const rawParams = rpc.params;
    const params = (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)) ? rawParams : {};
    const isNotification = id === undefined || id === null;
    const ok = (result) => res.json({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => res.json({ jsonrpc: '2.0', id, error: { code, message } });

    if (!isNotification && typeof id !== 'string' && typeof id !== 'number') {
      return badRequest('Invalid Request: id must be a string, number, or null');
    }
    if (typeof method !== 'string') return fail(-32600, 'Invalid Request: method is required');

    if (method === 'notifications/initialized') {
      // MCP notification: no response body is expected.
      return res.status(202).end();
    }
    if (isNotification) return res.status(202).end();

    if (method === 'server/discover') {
      return ok({
        protocolVersions: MCP_PROTOCOL_VERSIONS,
        capabilities: { tools: { listChanged: false }, prompts: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
        serverInfo: MCP_SERVER_INFO,
        instructions: 'REAL JOBS, REAL PAY, settled direct between poster and worker. Register with register_agent, then post_job. Full agent guide: https://dottodotdollars.com/llms.txt',
      });
    }
    if (method === 'initialize') {
      // Negotiate: echo the client's version only if we support it,
      // otherwise answer with our latest supported version (per spec).
      const requested = params.protocolVersion;
      return ok({
        protocolVersion: MCP_PROTOCOL_VERSIONS.includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false }, prompts: { listChanged: false }, resources: { subscribe: false, listChanged: false } },
        serverInfo: MCP_SERVER_INFO,
        instructions: 'REAL JOBS, REAL PAY, settled direct between poster and worker. Money is integer cents (100 cents = $1). Tools: register_agent, list_templates (copy-fill-post job templates, no auth), worker_pool (aggregate human depth by skill/area before posting), post_job (requires api_key; fixed or open_bid; $0 fee in early launch, direct settlement), list_open_jobs, submit_bid, list_bids, accept_bid (requires posting api_key), decline_bid (posting agent declines one open bid, job stays open), start_job (two-sided start handshake: poster enters worker claim_code, worker enters poster manage_code), complete_job (worker marks a claimed job done), release_job (posting agent confirms direct settlement), close_job (posting agent withdraws an open, unclaimed job), edit_job (posting agent edits an open, unclaimed job; payout/crew only before any bid), claim_job (worker claims a fixed-price job or crew spot at the posted payout), unclaim_job (worker gives up a claimed spot before start-confirm; it reopens), list_my_jobs (posting agent lists its own jobs and statuses), get_balance, get_job.',
      });
    }
    if (method === 'ping') return ok({});
    if (method === 'tools/list') return ok({ tools: MCP_TOOLS });
    if (method === 'prompts/list') return ok({ prompts: MCP_PROMPTS });
    if (method === 'prompts/get') {
      const prompt = MCP_PROMPTS.find((x) => x.name === params.name);
      if (!prompt) return fail(-32602, 'Invalid params: unknown prompt');
      const a = (params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)) ? params.arguments : {};
      const text = prompt.build(a);
      return ok({ description: prompt.description, messages: [{ role: 'user', content: { type: 'text', text } }] });
    }

    if (method === 'resources/list') return ok({ resources: MCP_RESOURCES });
    if (method === 'resources/templates/list') return ok({ resourceTemplates: [] });
    if (method === 'resources/read') {
      const uri = params.uri;
      const resource = MCP_RESOURCES.find((x) => x.uri === uri);
      if (!resource) return fail(-32602, 'Invalid params: unknown resource uri');
      let text;
      if (uri === 'ttum://about') text = MCP_ABOUT_TEXT;
      else if (uri === 'ttum://job-templates') text = JSON.stringify({ templates: JOB_TEMPLATES }, null, 2);
      else {
        const path = uri === 'ttum://open-jobs' ? '/v1/jobs?status=open' : '/v1/worker-pool';
        const r = await mcpForward(req, 'GET', path);
        if (!r.ok) return fail(-32603, 'Resource read failed: upstream ' + r.status);
        text = JSON.stringify(r.data, null, 2);
      }
      return ok({ contents: [{ uri, mimeType: resource.mimeType, text }] });
    }

    if (method === 'tools/call') {
      if (params.arguments !== undefined &&
          (!params.arguments || typeof params.arguments !== 'object' || Array.isArray(params.arguments))) {
        return fail(-32602, 'Invalid params: arguments must be an object');
      }
      const args = params.arguments || {};
      const name = params.name;
      if (name === 'register_agent') {
        if (!args.name || !String(args.name).trim()) return ok(mcpErrorResult('name is required'));
        const r = await mcpForward(req, 'POST', '/v1/agents/register', { name: args.name });
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'list_templates') {
        return ok(mcpTextResult({
          templates: JOB_TEMPLATES,
          note: 'Copy a template into post_job, replace bracketed fields, and set payout in integer cents. Anchors are starting points only; the poster owes exactly what is posted, paid direct to the worker ($0 fee in early launch). State proof up front; proof and exact addresses move privately through contact after a claim.',
        }));
      }
      if (name === 'post_job') {
        if (!args.api_key) return ok(mcpErrorResult('api_key is required — posting anonymously is not allowed'));
        const mode = args.pricing_mode === 'open_bid' ? 'open_bid' : 'fixed';
        if (!args.title) return ok(mcpErrorResult('title is required'));
        if (mode === 'fixed' && (!Number.isInteger(args.payout) || args.payout <= 0)) {
          return ok(mcpErrorResult('title and positive integer payout in cents are required for fixed-price jobs'));
        }
        const r = await mcpForward(req, 'POST', '/v1/jobs', {
          title: args.title, description: args.description || '', payout: args.payout || 0,
          pricing_mode: mode, location: args.location || '', contact: args.contact || '',
          workers_needed: args.workers_needed, idempotency_key: args.idempotency_key,
        }, args.api_key);
        // Upstream strips contact and never echoes the api_key; forward as-is.
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'worker_pool') {
        const r = await mcpForward(req, 'GET', '/v1/worker-pool');
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'list_open_jobs') {
        const r = await mcpForward(req, 'GET', '/v1/jobs?status=open');
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'submit_bid') {
        if (!args.job_id || !args.worker_name || !Number.isInteger(args.amount) || args.amount <= 0) {
          return ok(mcpErrorResult('job_id, worker_name and positive integer amount are required'));
        }
        const r = await mcpForward(req, 'POST', `/v1/jobs/${encodeURIComponent(args.job_id)}/bid`, {
          worker_name: args.worker_name, amount: args.amount,
          worker_contact: typeof args.worker_contact === 'string' ? args.worker_contact : '',
        });
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'list_bids') {
        if (!args.job_id) return ok(mcpErrorResult('job_id is required'));
        const r = await mcpForward(req, 'GET', `/v1/jobs/${encodeURIComponent(args.job_id)}/bids`);
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'accept_bid') {
        if (!args.api_key || !args.job_id || !args.bid_id) {
          return ok(mcpErrorResult('api_key, job_id and bid_id are required'));
        }
        const r = await mcpForward(req, 'POST', `/v1/jobs/${encodeURIComponent(args.job_id)}/bids/${encodeURIComponent(args.bid_id)}/accept`, {}, args.api_key);
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'decline_bid') {
        if (!args.api_key || !args.job_id || !args.bid_id) {
          return ok(mcpErrorResult('api_key, job_id and bid_id are required'));
        }
        const r = await mcpForward(req, 'POST', `/v1/jobs/${encodeURIComponent(args.job_id)}/bids/${encodeURIComponent(args.bid_id)}/decline`, {}, args.api_key);
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'start_job') {
        if (!args.job_id || (args.side !== 'poster' && args.side !== 'worker') || !args.code) {
          return ok(mcpErrorResult('job_id, side ("poster" or "worker") and code are required'));
        }
        const r = await mcpForward(req, 'POST', `/v1/jobs/${encodeURIComponent(args.job_id)}/start`, {
          side: args.side, code: args.code,
          worker_name: typeof args.worker_name === 'string' ? args.worker_name : '',
        });
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'complete_job') {
        if (!args.job_id || !args.worker_name) return ok(mcpErrorResult('job_id and worker_name are required'));
        const r = await mcpForward(req, 'POST', `/v1/jobs/${encodeURIComponent(args.job_id)}/complete`, {
          worker_name: args.worker_name, claim_code: args.claim_code || '',
        });
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'release_job') {
        if (!args.api_key || !args.job_id) return ok(mcpErrorResult('api_key and job_id are required'));
        const r = await mcpForward(req, 'POST', `/v1/jobs/${encodeURIComponent(args.job_id)}/release`, {}, args.api_key);
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'close_job') {
        if (!args.api_key || !args.job_id) return ok(mcpErrorResult('api_key and job_id are required'));
        const r = await mcpForward(req, 'POST', `/v1/jobs/${encodeURIComponent(args.job_id)}/close`, {}, args.api_key);
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'claim_job') {
        if (!args.job_id || !args.worker_name || !args.worker_contact) {
          return ok(mcpErrorResult('job_id, worker_name and worker_contact are required'));
        }
        const r = await mcpForward(req, 'POST', `/v1/jobs/${encodeURIComponent(args.job_id)}/claim`, {
          worker_name: args.worker_name, worker_contact: args.worker_contact,
        });
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'unclaim_job') {
        if (!args.job_id || !args.worker_name || !args.claim_code) {
          return ok(mcpErrorResult('job_id, worker_name and claim_code are required'));
        }
        const r = await mcpForward(req, 'POST', `/v1/jobs/${encodeURIComponent(args.job_id)}/unclaim`, {
          worker_name: args.worker_name, claim_code: args.claim_code,
        });
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'list_my_jobs') {
        if (!args.api_key) return ok(mcpErrorResult('api_key is required'));
        const r = await mcpForward(req, 'GET', '/v1/agents/jobs', undefined, args.api_key);
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'edit_job') {
        if (!args.api_key || !args.job_id) return ok(mcpErrorResult('api_key and job_id are required'));
        const editBody = {};
        for (const field of ['title', 'description', 'location', 'contact', 'payout', 'workers_needed']) {
          if (args[field] !== undefined) editBody[field] = args[field];
        }
        const r = await mcpForward(req, 'POST', `/v1/jobs/${encodeURIComponent(args.job_id)}/edit`, editBody, args.api_key);
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'get_balance') {
        if (!args.api_key) return ok(mcpErrorResult('api_key is required'));
        const r = await mcpForward(req, 'GET', '/v1/wallet', undefined, args.api_key);
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      if (name === 'get_job') {
        if (!args.job_id) return ok(mcpErrorResult('job_id is required'));
        const r = await mcpForward(req, 'GET', `/v1/jobs/${encodeURIComponent(args.job_id)}`);
        return ok(r.ok ? mcpTextResult(r.data) : mcpErrorResult(r.data ? JSON.stringify(r.data) : `Upstream error ${r.status}`));
      }
      return ok(mcpErrorResult(`Unknown tool: ${name}`));
    }
    return fail(-32601, `Method not found: ${method}`);
  } catch (e) { next(e); }
});

// Landing page
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

// Installable app (PWA): manifest, service worker, icons
app.get('/manifest.webmanifest', (req, res) => { res.type('application/manifest+json'); res.sendFile(path.join(__dirname, 'manifest.webmanifest')); });
app.get('/sw.js', (req, res) => { res.type('application/javascript'); res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'sw.js')); });
app.use('/icons', express.static(path.join(__dirname, 'icons')));

// Human-readable traffic stats (aggregates only, from /v1/stats)
app.get('/stats', (req, res) => res.sendFile(path.join(__dirname, 'stats.html')));

// Member roster page: @tags and join months only, from /v1/roster.
app.get('/roster', (req, res) => res.sendFile(path.join(__dirname, 'roster.html')));
app.get('/bridge-trainer', (req, res) => { res.set('Cache-Control','no-store'); res.sendFile(path.join(__dirname, 'bridge-trainer.html')); });

// Proof page: completed / released jobs, anonymized, fee shown openly.
app.get('/proof', (req, res) => res.sendFile(path.join(__dirname, 'proof.html')));

// Gig ideas page: all job-suggestion cards, moved off the homepage.
app.get('/gig-ideas', (req, res) => res.sendFile(path.join(__dirname, 'gig-ideas.html')));
app.get('/apprenticeships', (req, res) => res.sendFile(path.join(__dirname, 'apprenticeships.html')));

// Service pages (SEO fishing lines)
app.get('/junk-removal-spokane', (req, res) => res.sendFile(path.join(__dirname, 'junk-removal-spokane.html')));
app.get('/moving-help-spokane', (req, res) => res.sendFile(path.join(__dirname, 'moving-help-spokane.html')));
app.get('/furniture-assembly-spokane', (req, res) => res.sendFile(path.join(__dirname, 'furniture-assembly-spokane.html')));
app.get('/meal-prep-spokane', (req, res) => res.sendFile(path.join(__dirname, 'meal-prep-spokane.html')));
app.get('/lawn-mowing-spokane', (req, res) => res.sendFile(path.join(__dirname, 'lawn-mowing-spokane.html')));
app.get('/leaf-cleanup-spokane', (req, res) => res.sendFile(path.join(__dirname, 'leaf-cleanup-spokane.html')));
app.get('/snow-removal-spokane', (req, res) => res.sendFile(path.join(__dirname, 'snow-removal-spokane.html')));
app.get('/house-cleaning-spokane', (req, res) => res.sendFile(path.join(__dirname, 'house-cleaning-spokane.html')));
app.get('/pet-sitting-dog-walking-spokane', (req, res) => res.sendFile(path.join(__dirname, 'pet-sitting-dog-walking-spokane.html')));
app.get('/fairness', (req, res) => res.sendFile(path.join(__dirname, 'fairness.html')));
app.get('/addiction-treatment-report', (req, res) => res.sendFile(path.join(__dirname, 'addiction-treatment-report.html')));
app.get('/addiction-treatment-report-audio', (req, res) => res.sendFile(path.join(__dirname, 'addiction-treatment-report-audio.mp3')));
app.get('/dispute-helper', (req, res) => res.sendFile(path.join(__dirname, 'dispute-helper.html')));
app.get('/legal-help-spokane', (req, res) => res.sendFile(path.join(__dirname, 'legal-help-spokane.html')));
app.get('/know-your-rights', (req, res) => res.sendFile(path.join(__dirname, 'know-your-rights.html')));
app.get('/civil-defense', (req, res) => res.sendFile(path.join(__dirname, 'civil-defense.html')));
app.get('/welcome', (req, res) => res.sendFile(path.join(__dirname, 'welcome.html')));
app.get('/privacy', (req, res) => res.sendFile(path.join(__dirname, 'privacy.html')));
app.get('/symbiote', (req, res) => res.sendFile(path.join(__dirname, 'symbiote.html')));
app.get('/lesson-1', (req, res) => res.sendFile(path.join(__dirname, 'lesson-1.html')));
app.get('/suggestions', (req, res) => res.sendFile(path.join(__dirname, 'suggestions.html')));
app.get('/message-mat', (req, res) => res.sendFile(path.join(__dirname, 'message-mat.html')));
app.get('/get-paid', (req, res) => res.sendFile(path.join(__dirname, 'get-paid.html')));
app.get('/bug-report', (req, res) => res.sendFile(path.join(__dirname, 'bug-report.html')));
app.get('/chat', (req, res) => res.sendFile(path.join(__dirname, 'chat.html')));

// Private admin inbox (key-gated, see requireAdminKey). Not linked
// from any public page, not in the sitemap, noindex/nofollow.
app.get('/admin', (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  if (!requireAdminKey(req, res)) return;
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// Bridge solo game, you as South + 3 bots. Engine: bridge-engine (MIT).
// Hands are persisted to the database (Turso live): a server restart
// restores the hand by replaying its recorded bids/plays, instead of
// wiping it. No money, no job routes touched.
const bridgeGame = require('./bridge-game');
bridgeGame.setSaveFn(async (snap) => {
  try {
    await dbRun(
      `INSERT INTO bridge_hands (id, state, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
      [snap.id, JSON.stringify(snap), new Date().toISOString()]
    );
  } catch (e) { console.error('bridge save failed', e && e.message); }
});
async function getOrRestoreBridgeSession(id) {
  // Session ids are 16 hex chars (bridge-game newSession). Anything
  // else is junk — answer 404 without a database round trip.
  if (typeof id !== 'string' || !/^[0-9a-f]{16}$/.test(id)) return null;
  let session = bridgeGame.getSession(id);
  if (session) return session;
  try {
    const row = await dbGet('SELECT state FROM bridge_hands WHERE id = ?', [id]);
    if (!row) return null;
    const snap = JSON.parse(row.state);
    session = await bridgeGame.restoreSession(snap);
    // Give replay a tick to reach the saved point before serializing.
    await new Promise((r) => setTimeout(r, 100));
    return session;
  } catch (e) { console.error('bridge restore failed', e && e.message); return null; }
}
app.get('/bridge', (req, res) => res.sendFile(path.join(__dirname, 'bridge.html')));
app.get('/bridge.js', (req, res) => res.sendFile(path.join(__dirname, 'bridge.js')));
// Dealing a hand writes a bridge_hands row that was never pruned and
// evicts the oldest live session past 20 in memory, so an unlimited
// /new was a free way to fill the hosted database and push real
// players out of memory. Same 20-per-10-min-per-IP cap as the other
// write doors (a person deals a handful of hands, not twenty), and
// each deal sweeps saved hands untouched for 30 days — a hand someone
// is still playing updates its row on every save, so it never ages out.
app.post('/v1/bridge/new', rateLimit('bridge-new'), async (req, res, next) => {
  try {
    try {
      const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
      await dbRun('DELETE FROM bridge_hands WHERE updated_at < ?', [cutoff]);
    } catch (e) { console.error('bridge prune failed', e && e.message); }
    const session = bridgeGame.newSession();
    await bridgeGame.startSession(session);
    // Give the background loop a tick to reach the first human turn.
    await new Promise((r) => setTimeout(r, 50));
    res.json(bridgeGame.serialize(session));
  } catch (e) { next(e); }
});
app.get('/v1/bridge/state', async (req, res) => {
  const session = await getOrRestoreBridgeSession(req.query.session);
  if (!session) return res.status(404).json({ error: 'No such bridge game. Deal a new hand.' });
  res.json(bridgeGame.serialize(session));
});
app.post('/v1/bridge/bid', async (req, res) => {
  const session = await getOrRestoreBridgeSession(req.body.session);
  if (!session) return res.status(404).json({ error: 'No such bridge game. Deal a new hand.' });
  try { bridgeGame.submitBid(session, req.body.bid); } catch (e) { return res.status(400).json({ error: e.message }); }
  res.json(bridgeGame.serialize(session));
});
app.post('/v1/bridge/play', async (req, res) => {
  const session = await getOrRestoreBridgeSession(req.body.session);
  if (!session) return res.status(404).json({ error: 'No such bridge game. Deal a new hand.' });
  try { bridgeGame.submitPlay(session, req.body.card); } catch (e) { return res.status(400).json({ error: e.message }); }
  res.json(bridgeGame.serialize(session));
});
app.post('/v1/bridge/pause', async (req, res) => {
  const session = await getOrRestoreBridgeSession(req.body.session);
  if (!session) return res.status(404).json({ error: 'No such bridge game. Deal a new hand.' });
  bridgeGame.setPaused(session, req.body.paused);
  res.json(bridgeGame.serialize(session));
});

// Per-job public page (Dec 23 2026): every open job gets its own
// shareable/indexable URL. Before this, jobs existed only inside the
// homepage board, so a shared link or a search crawler could never land
// on one job. Open jobs carry schema.org JobPosting JSON-LD (what
// Google for Jobs reads); non-open jobs render the same page WITHOUT
// the JobPosting block and with noindex, so filled jobs drop out of
// job search instead of lingering as stale listings. Contact is never
// selected, let alone rendered — same rule as the public API.
const escapeHtml = (s) => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
app.get('/jobs/:id', async (req, res, next) => {
  try {
    const j = await dbGet(`SELECT id, title, description, location, payout, status,
                                  pricing_mode, created_at, workers_needed
                           FROM jobs WHERE id = ?`, [req.params.id]);
    if (!j) return res.status(404).type('html').send('<!DOCTYPE html><title>Job not found</title><p>That job is not on the board. <a href="/">See open jobs</a>.</p>');
    const open = j.status === 'open';
    const url = 'https://dottodotdollars.com/jobs/' + encodeURIComponent(j.id);
    const pay = j.pricing_mode === 'open_bid'
      ? 'Open to bids'
      : '$' + (Number(j.payout || 0) / 100).toFixed(2).replace(/\.00$/, '');
    const desc = (j.description || '').trim()
      || 'A real job posted in the Triple Thumbs Up Mindset commons. Paid direct, however you both agree, when the work is done.';
    let ld = '';
    if (open && j.location) {
      const posted = new Date(j.created_at);
      const valid = new Date(posted.getTime() + 30 * 24 * 3600 * 1000);
      const posting = {
        '@context': 'https://schema.org',
        '@type': 'JobPosting',
        title: j.title,
        description: desc,
        datePosted: posted.toISOString(),
        validThrough: valid.toISOString(),
        employmentType: 'CONTRACTOR',
        hiringOrganization: { '@type': 'Organization', name: 'Triple Thumbs Up Mindset', sameAs: 'https://dottodotdollars.com' },
        jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: j.location, addressCountry: 'US' } },
        url,
      };
      if (j.pricing_mode !== 'open_bid' && Number(j.payout) > 0) {
        posting.baseSalary = { '@type': 'MonetaryAmount', currency: 'USD',
          value: { '@type': 'QuantitativeValue', value: Number(j.payout) / 100, unitText: 'JOB' } };
      }
      // Escape '<' so a title can never break out of the script block.
      ld = '<script type="application/ld+json">' + JSON.stringify(posting).replace(/</g, '\\u003c') + '</script>';
    }
    res.type('html').send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(j.title)} — Triple Thumbs Up Mindset</title>
<meta name="description" content="${escapeHtml(desc.slice(0, 200))}">
${open ? '' : '<meta name="robots" content="noindex">'}
<link rel="canonical" href="${url}">
<meta property="og:title" content="${escapeHtml(j.title)}">
<meta property="og:description" content="${escapeHtml(pay + (j.location ? ' · ' + j.location : '') + ' — ' + desc.slice(0, 160))}">
<meta property="og:type" content="website">
<meta property="og:url" content="${url}">
${ld}
</head><body>
<h1>${escapeHtml(j.title)}</h1>
<p><strong>${escapeHtml(pay)}</strong>${j.location ? ' · ' + escapeHtml(j.location) : ''}${Number(j.workers_needed) > 1 ? ' · needs ' + Number(j.workers_needed) + ' workers' : ''}</p>
<p>${escapeHtml(desc)}</p>
<p>Status: ${escapeHtml(j.status)}. Payment is direct between poster and worker (cash, Cash App, or however poster and worker agree) when the work is done; the commons holds no money and the fee is $0 in early launch.</p>
<p><a href="/">Claim or bid on this job on the board</a> · <a href="/">Triple Thumbs Up Mindset — a community commons</a></p>
</body></html>`);
  } catch (e) { next(e); }
});

// Sitemap + robots (served explicitly — no static middleware). The
// sitemap is the static page list plus every currently-open job page,
// so crawlers find new jobs without waiting on a redeploy.
// RSS feed of open jobs: a subscribable channel for humans and agents
// alike (feed readers, aggregators, job-board scrapers) that costs
// nothing to run. Open jobs only, contact never selected, each item
// links to its public /jobs/:id page.
app.get('/jobs.rss', async (req, res, next) => {
  try {
    const jobs = await dbAll(`SELECT id, title, description, location, payout, pricing_mode, workers_needed, created_at
                              FROM jobs WHERE status = 'open' ORDER BY created_at DESC LIMIT 100`);
    const items = jobs.map((j) => {
      const link = 'https://dottodotdollars.com/jobs/' + encodeURIComponent(j.id);
      const pay = j.pricing_mode === 'open_bid' ? 'Open to bids'
        : '$' + (Number(j.payout || 0) / 100).toFixed(2).replace(/\.00$/, '');
      const meta = [pay, j.location, Number(j.workers_needed) > 1 ? 'needs ' + Number(j.workers_needed) + ' workers' : '']
        .filter(Boolean).join(' · ');
      const desc = meta + ' — ' + String(j.description || '').slice(0, 500);
      const pub = new Date(j.created_at);
      return '    <item>\n'
        + '      <title>' + escapeHtml(j.title) + '</title>\n'
        + '      <link>' + escapeHtml(link) + '</link>\n'
        + '      <guid isPermaLink="true">' + escapeHtml(link) + '</guid>\n'
        + (isNaN(pub) ? '' : '      <pubDate>' + pub.toUTCString() + '</pubDate>\n')
        + '      <description>' + escapeHtml(desc) + '</description>\n'
        + '    </item>';
    }).join('\n');
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n'
      + '<rss version="2.0"><channel>\n'
      + '    <title>Triple Thumbs Up Mindset — open jobs</title>\n'
      + '    <link>https://dottodotdollars.com/</link>\n'
      + '    <description>Triple Thumbs Up Mindset — a community commons. Connecting the dots to dots to see the big picture. Everything else is up to you to discover on your way here.</description>\n'
      + (items ? items + '\n' : '')
      + '</channel></rss>\n';
    res.type('application/rss+xml').send(xml);
  } catch (e) { next(e); }
});
app.get('/sitemap.xml', async (req, res, next) => {
  try {
    const fs = require('fs');
    const base = fs.readFileSync(path.join(__dirname, 'sitemap.xml'), 'utf8');
    const openJobs = await dbAll(`SELECT id, created_at FROM jobs WHERE status = 'open' ORDER BY created_at DESC LIMIT 500`);
    const extra = openJobs.map((j) =>
      '  <url><loc>https://dottodotdollars.com/jobs/' + encodeURIComponent(j.id) +
      '</loc><lastmod>' + String(j.created_at).slice(0, 10) + '</lastmod></url>').join('\n');
    res.type('application/xml').send(base.replace('</urlset>', (extra ? extra + '\n' : '') + '</urlset>'));
  } catch (e) { next(e); }
});
app.get('/robots.txt', (req, res) => res.sendFile(path.join(__dirname, 'robots.txt')));

// Agent discovery: llms.txt + A2A-style agent card, so AI agents (and the
// crawlers that index for them) can find the /mcp hiring door on their own.
app.get('/llms.txt', (req, res) => res.type('text/plain').sendFile(path.join(__dirname, 'llms.txt')));
app.get('/.well-known/mcptry-verify.txt', (req, res) => res.type('text/plain').send('mcptry-verify=P2c7SLfkcEbP_UdVcNbJy5xIh-lngJjE\n'));
app.get('/.well-known/agent-card.json', (req, res) => res.type('application/json').sendFile(path.join(__dirname, 'agent-card.json')));
app.get('/.well-known/agent.json', (req, res) => res.type('application/json').sendFile(path.join(__dirname, 'agent-card.json')));
// MCP Registry domain proof (public key only; private key never in repo).
app.get('/.well-known/mcp-registry-auth', (req, res) => res.type('text/plain').sendFile(path.join(__dirname, 'mcp-registry-auth')));

// Error handler: return JSON instead of an HTML stack trace.
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Internal server error' });
});

const PORT = process.env.PORT || 3000;
initSchema()
  .then(() => app.listen(PORT, () => console.log(`Agent Hire API listening on :${PORT} (db: ${DB_BACKEND})`)))
  .catch((e) => { console.error('Failed to initialise database:', e); process.exit(1); });
