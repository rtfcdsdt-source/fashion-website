// lib/admin-auth.js — Admin code ki suraksha (sync 369, 2026-12-15).
//
// Pehle: code browser ke localStorage me save rehta tha, kuch jagah
// link (GET ?code=) me bhi jata tha, aur galat code baar-baar
// guess karne par koi rok nahi thi.
// Ab:
//  - Code sirf POST body me aata hai, kabhi link me nahi.
//  - Sahi code par server ek session token deta hai (7 din chalta
//    hai). Phone par code ki jagah wahi token save rehta hai aur
//    Authorization header / body me jata hai.
//  - Galat code 5 baar (15 minute ke andar, ek hi IP se) dalne par
//    us IP ke liye 15 minute ki rok lag jati hai. Ginti Neon ki
//    admin_attempts table me rehti hai, isliye har api function
//    par ek hi rok lagti hai — ek jagah se guess karke dusri
//    jagah se aage nahi badh sakte.
//  - Token ki mohar (HMAC) admin code se banti hai: code badalte
//    hi purane saare token apne aap bekaar ho jate hain.
// Is file me koi secret nahi hai; code sirf Vercel env
// (REELS_ADMIN_CODE) me rehta hai.

const crypto = require("crypto");

const TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 din
const MAX_FAILS = 5; // ek IP se itni galat koshish par rok
const GLOBAL_MAX_FAILS = 30; // saari IP mila kar itni galat par rok
const GLOBAL_LOCK_MS = 5 * 60 * 1000; // sabke liye rok ki muddat
const WINDOW_MS = 15 * 60 * 1000; // ginti ki khidki
const LOCK_MS = 15 * 60 * 1000; // rok ki muddat

function adminCode() {
  return process.env.REELS_ADMIN_CODE || "";
}

function connString() {
  return (
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    process.env.NEON_DATABASE_URL ||
    ""
  );
}

async function neonQuery(cs, query, params) {
  const host = new URL(cs).host;
  const resp = await fetch("https://" + host + "/sql", {
    method: "POST",
    headers: {
      "Neon-Connection-String": cs,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, params: params || [] }),
  });
  if (!resp.ok) throw new Error("db_query_failed");
  const data = await resp.json();
  return data.rows || [];
}

function sha256(s) {
  return crypto.createHash("sha256").update(String(s)).digest();
}

// Code ka milan time-safe tareeke se (dono ko hash karke).
function codeMatches(given) {
  const code = adminCode();
  if (!code || typeof given !== "string" || !given) return false;
  try {
    return crypto.timingSafeEqual(sha256(given), sha256(code));
  } catch (e) {
    return false;
  }
}

function tokenKey() {
  return sha256("fg-admin-token:" + adminCode());
}

function issueToken() {
  const exp = Date.now() + TOKEN_TTL_MS;
  const payload = "v1." + exp;
  const sig = crypto
    .createHmac("sha256", tokenKey())
    .update(payload)
    .digest("base64url");
  return payload + "." + sig;
}

function tokenValid(token) {
  if (!adminCode() || typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const exp = parseInt(parts[1], 10);
  if (!exp || exp < Date.now()) return false;
  const expected = crypto
    .createHmac("sha256", tokenKey())
    .update("v1." + parts[1])
    .digest("base64url");
  try {
    return crypto.timingSafeEqual(
      Buffer.from(expected),
      Buffer.from(parts[2])
    );
  } catch (e) {
    return false;
  }
}

function bearerToken(req) {
  try {
    const auth =
      (req && req.headers && (req.headers.authorization || req.headers.Authorization)) || "";
    if (typeof auth === "string" && auth.toLowerCase().indexOf("bearer ") === 0) {
      return auth.slice(7).trim();
    }
  } catch (e) { /* khaali */ }
  return "";
}

function ipHash(req) {
  let ip = "";
  try {
    const h = (req && req.headers) || {};
    const fwd = h["x-forwarded-for"] || h["X-Forwarded-For"] || "";
    ip = String(fwd).split(",")[0].trim();
    if (!ip) ip = String(h["x-real-ip"] || "").trim();
  } catch (e) { ip = ""; }
  if (!ip) ip = "unknown";
  return crypto.createHash("sha256").update("fg-ip:" + ip).digest("hex");
}

// DB na mile to isi instance ki yaad me ginti (kamzor, par khaali
// se behtar). Aam haal me Neon table hi chalti hai.
const memAttempts = new Map();

let attemptsTableReady = null;
function ensureAttemptsTable(cs) {
  if (!attemptsTableReady) {
    attemptsTableReady = neonQuery(
      cs,
      "CREATE TABLE IF NOT EXISTS admin_attempts (ip TEXT PRIMARY KEY, fails INT NOT NULL DEFAULT 0, window_start TIMESTAMPTZ NOT NULL DEFAULT now(), locked_until TIMESTAMPTZ)",
      []
    ).catch((e) => { attemptsTableReady = null; throw e; });
  }
  return attemptsTableReady;
}

async function lockedForMs(req) {
  const key = ipHash(req);
  const cs = connString();
  if (cs) {
    try {
      await ensureAttemptsTable(cs);
      const rows = await neonQuery(
        cs,
        "SELECT locked_until FROM admin_attempts WHERE ip = $1 OR ip = 'global'",
        [key]
      );
      let wait = 0;
      rows.forEach((row) => {
        if (row && row.locked_until) {
          const until = new Date(row.locked_until).getTime();
          if (until > Date.now()) wait = Math.max(wait, until - Date.now());
        }
      });
      return wait;
    } catch (e) { /* neeche memory wali ginti */ }
  }
  const rec = memAttempts.get(key);
  if (rec && rec.lockedUntil > Date.now()) return rec.lockedUntil - Date.now();
  return 0;
}

async function bumpAttempt(cs, key, maxFails, lockMs) {
  const rows = await neonQuery(
    cs,
    "INSERT INTO admin_attempts (ip, fails, window_start) VALUES ($1, 1, now()) " +
      "ON CONFLICT (ip) DO UPDATE SET " +
      "fails = CASE WHEN admin_attempts.window_start < now() - interval '15 minutes' THEN 1 ELSE admin_attempts.fails + 1 END, " +
      "window_start = CASE WHEN admin_attempts.window_start < now() - interval '15 minutes' THEN now() ELSE admin_attempts.window_start END " +
      "RETURNING fails",
    [key]
  );
  const fails = rows[0] ? rows[0].fails : 1;
  if (fails >= maxFails) {
    await neonQuery(
      cs,
      "UPDATE admin_attempts SET locked_until = now() + ($2 || ' milliseconds')::interval, fails = 0, window_start = now() WHERE ip = $1",
      [key, String(lockMs)]
    );
    return lockMs;
  }
  return 0;
}

async function recordFail(req) {
  const key = ipHash(req);
  const cs = connString();
  if (cs) {
    try {
      const ipLock = await bumpAttempt(cs, key, MAX_FAILS, LOCK_MS);
      // IP badal-badal kar guess karne par bhi rok: saari galat
      // koshish ek jagah bhi ginti hain.
      const globalLock = await bumpAttempt(cs, "global", GLOBAL_MAX_FAILS, GLOBAL_LOCK_MS);
      return Math.max(ipLock, globalLock);
    } catch (e) { /* neeche memory wali ginti */ }
  }
  const now = Date.now();
  let rec = memAttempts.get(key);
  if (!rec || now - rec.windowStart > WINDOW_MS) {
    rec = { fails: 0, windowStart: now, lockedUntil: 0 };
  }
  rec.fails += 1;
  if (rec.fails >= MAX_FAILS) {
    rec.lockedUntil = now + LOCK_MS;
    rec.fails = 0;
    rec.windowStart = now;
    memAttempts.set(key, rec);
    return LOCK_MS;
  }
  memAttempts.set(key, rec);
  return 0;
}

async function clearFails(req) {
  const key = ipHash(req);
  memAttempts.delete(key);
  const cs = connString();
  if (cs) {
    try {
      await neonQuery(cs, "DELETE FROM admin_attempts WHERE ip = $1", [key]);
    } catch (e) { /* koi baat nahi */ }
  }
}

// Admin jaanch. body POST ka body hai (GET par null bhejo).
// Return: { ok:true, token? } ya { ok:false, status, error, retryAfterSec? }
//  - Token (Authorization header ya body.adminToken ya body.code me
//    token) sahi ho to ok.
//  - Raw code sirf POST body se mana jata hai aur usi par rok
//    wali ginti lagti hai. Sahi code par naya token bhi milta hai.
async function checkAdmin(req, body) {
  if (!adminCode()) {
    return { ok: false, status: 503, error: "not_configured" };
  }
  const headerTok = bearerToken(req);
  if (headerTok && tokenValid(headerTok)) return { ok: true };
  const bodyTok =
    body && typeof body.adminToken === "string" ? body.adminToken.trim() : "";
  if (bodyTok && tokenValid(bodyTok)) return { ok: true };
  const given = body && typeof body.code === "string" ? body.code.trim() : "";
  if (given && given.indexOf("v1.") === 0) {
    // body.code me token aaya hai (purane client aise bhejte hain)
    if (tokenValid(given)) return { ok: true };
    return { ok: false, status: 401, error: "bad_code" };
  }
  if (!given) {
    return { ok: false, status: 401, error: "bad_code" };
  }
  const locked = await lockedForMs(req);
  if (locked > 0) {
    return {
      ok: false,
      status: 429,
      error: "too_many_attempts",
      retryAfterSec: Math.ceil(locked / 1000),
    };
  }
  if (codeMatches(given)) {
    await clearFails(req);
    return { ok: true, token: issueToken() };
  }
  const lockMs = await recordFail(req);
  if (lockMs > 0) {
    return {
      ok: false,
      status: 429,
      error: "too_many_attempts",
      retryAfterSec: Math.ceil(lockMs / 1000),
    };
  }
  return { ok: false, status: 401, error: "bad_code" };
}

module.exports = { checkAdmin, issueToken, tokenValid };
