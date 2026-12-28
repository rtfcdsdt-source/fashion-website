// api/reels.js — Shared reels + stats/comments API for the Fashion Goals website.
// Storage: Neon Postgres over its raw HTTP /sql endpoint (no npm packages).
// Env: DATABASE_URL (or POSTGRES_URL / NEON_DATABASE_URL) + REELS_ADMIN_CODE.
// Plain GET = public shared list. POST {code,url,size} adds as owner (admin code).
// POST {url,size} with NO code = public add (owner's 2026-12-06 "turant dikhe" order):
// the video is embed-checked, de-duplicated and stored with pub=true so it shows
// to every visitor at once. DELETE {code,id} removes (admin code only).
// ?action=stats (GET) = global counts per video key.
// ?action=comments&key= (GET) = comments for a video key.
// ?action=event (POST) {key,type} = view/like/unlike/share/save/unsave counter.
// ?action=comment (POST) {key,name,text,parent_id?,token?,photo?,avatar?}
//   = post a comment/reply on a global key; photo/avatar are
//   {data,mime} base64 images stored in the photos table.
// ?action=comment-like (POST) {id,delta} = like/unlike a comment.
// ?action=pin-comment (POST) {code,id,pinned} = admin pins one
//   comment per video to the top.
// ?action=delete-comment (POST) {code|token,id} = admin, or the
//   posting phone (its device token, stored only as a sha256
//   hash), deletes a comment and its replies.
// sync 355: comment {sticker?,voice?{data,mime,dur}}; edit-comment
//   {token,id,text}; comment-react {id,reaction,delta};
//   report-comment {id}; reported-comments {code} admin list;
//   clear-report {code,id} admin dismisses a report.
// sync 358 friendship (comment box se dosti): identity is the
//   same device token (hash only). fg_users profile naam/photo
//   comment wala hi; friend-heartbeat/state/request/respond/
//   cancel/remove, friend-messages/send (dost hi chat kare),
//   friend-delete-me (apna data hatana). Online = last_seen
//   90 second ke andar.
// sync 359 typing: ?action=typing (POST) {token,kind,key?,
//   with?,on?} — kind "comment" (per video key, guest bhi
//   ginti me) ya "chat" (dost pair, sirf dost dekh sake).
//   on=true signal, on=false band, on na ho to sirf padhna.
//   Signal 7 second me purana; jawab me dusro ki ginti.
// sync 362 notification: ghanti chip par laal ginti. Khabar
//   reply / comment like / reaction / dost request / request
//   accept / dost message par banti hai, apne kaam par nahi,
//   guest ko nahi (uska account nahi). ?action=notifications
//   (POST) {token, mark_read?} = aakhri 50 khabar + unread
//   ginti; mark_read=true list khulne par ginti saaf karta hai.
// sync 373 teen cheezein (Shiva demo pasand): online dost
// list me last_seen_ago + bio; ?action=profile (POST)
// {user_id} = profile page (dost/comment/pasand video
// ginti + pasand video), profile-bio {token,name,bio} apna
// parichay; like event token/name/title/thumb ke saath aaye
// to pasand video profile me judta hai. ?action=visit
// (POST) {token} = aaj ki ginti me ek phone ek baar (IST
// din). ?action=visitors (POST) = aaj/kal/7/30 din
// ki ginti, sync 377 se sabke liye khuli, naam kabhi nahi.
// sync 378: visit ke saath sheher/rajya/desh Vercel ke
// header se likha jata hai (x-vercel-ip-city/-country-region/
// -country; desh wala sync 371 me live jaancha gaya tha).
// visitors jawab me pichhle 30 din ke sheher-desh ki ginti
// (places) aur dekhne wale ka apna sheher (you) bhi aata hai.
// Naam kabhi nahi, sirf sheher/desh aur ginti.
// sync 379: Shiva order par 11 aur ginti sirf admin code par
// (?action=visitors-admin): phone, kahan se aaye, sabse zyada
// dekhi film, samay, naye/purane, kitni der ruke, dukaan/order,
// hissa, khoj, comment/dost, roz ka graph (30 din). Ginti ke
// liye visit ke saath device/source/hour judta hai aur
// ?action=track (cat/shop/search/dwell) sirf jod-ginti rakhta
// hai — kisi ka naam ya pehchan nahi. Sabke liye khuli ginti
// aur sheher (377-378) waisi hi khuli rehti hai.
// sync 380: Shiva order par teeno jagah bhi ginti — K TV,
// Mera AI, Free AI Chat. Alag table fg_site_visits, purani
// fg_visits ko haath nahi. visit ke saath site=ktv/mera/freeai
// aaye to wahan judta hai; bina site purana raasta hi chalta
// hai. Ek phone ek din me ek baar, sheher/desh, naam kabhi
// nahi. Teeno ki ginti visitors-admin jawab me sites me jaati
// hai — Shiva ko ek hi jagah code par dikhti hai.
// Global keys: "dil" or starting with "shared-". Until env is set: 503 not_configured.

function getConnString() {
  return (
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    process.env.NEON_DATABASE_URL ||
    ""
  );
}

async function neonQuery(connString, query, params) {
  const host = new URL(connString).host;
  const resp = await fetch("https://" + host + "/sql", {
    method: "POST",
    headers: {
      "Neon-Connection-String": connString,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, params: params || [] }),
  });
  if (!resp.ok) throw new Error("db_query_failed");
  const data = await resp.json();
  return data.rows || [];
}

function readBody(req) {
  return new Promise((resolve) => {
    if (req.body) {
      if (typeof req.body === "string") {
        try { resolve(JSON.parse(req.body)); } catch (e) { resolve({}); }
      } else {
        resolve(req.body);
      }
      return;
    }
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { resolve({}); }
    });
    req.on("error", () => resolve({}));
  });
}

function send(res, status, obj) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "application/json");
  res.status(status).json(obj);
}

function isGlobalKey(key) {
  // sync 350: every catalogue video shares one server count so
  // every phone shows the same number. Personal local- videos
  // never reach the server.
  if (typeof key !== "string") return false;
  if (key === "dil") return true;
  const prefixes = ["shared-", "builtin-", "movie-", "wild-", "turkish-", "trailer-", "gym-", "music-", "cartoon-"];
  return prefixes.some((p) => key.indexOf(p) === 0);
}

function extractYouTubeId(url) {
  const m = String(url || "").match(
    /(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/
  );
  return m ? m[1] : null;
}

// A public add must really play inside the site: YouTube's oEmbed
// answers 200 only for videos that exist AND allow embedding
// (401/404 = embed off or video gone). A network hiccup is not a
// verdict — only a definitive error status rejects the add.
async function checkEmbeddable(yid) {
  try {
    const r = await fetch(
      "https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=" +
        yid +
        "&format=json"
    );
    if (r.status === 200) return true;
    if (r.status === 400 || r.status === 401 || r.status === 404) return false;
    return true;
  } catch (e) {
    return true;
  }
}

const crypto = require("crypto");
const adminAuth = require("../lib/admin-auth");
function tokenHash(token) {
  if (typeof token !== "string" || token.length < 16 || token.length > 128) return "";
  return crypto.createHash("sha256").update(token).digest("hex");
}
// sync 378: sheher/rajya/desh Vercel ke header se. Header na
// mile to khaali — andaz wala sheher kabhi nahi likha jata.
function geoFromReq(req) {
  const h = (req && req.headers) || {};
  function clean(v, max) {
    let t = String(v || "").trim();
    try { t = decodeURIComponent(t); } catch (e) { /* jaisa hai waisa */ }
    t = t.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
    return t || null;
  }
  const country = clean(h["x-vercel-ip-country"] || h["cf-ipcountry"], 2);
  return {
    city: clean(h["x-vercel-ip-city"], 60),
    region: clean(h["x-vercel-ip-country-region"], 40),
    country: country ? country.toUpperCase() : null,
  };
}
// sync 379: kaun sa phone — browser ki pehchan (user-agent) se
function deviceFromReq(req) {
  const ua = String((req && req.headers && req.headers["user-agent"]) || "");
  if (/Android/i.test(ua)) return "Android";
  if (/iPhone|iPad|iPod/i.test(ua)) return "iPhone";
  if (/Windows|Macintosh|Linux|X11|CrOS/i.test(ua)) return "Computer";
  return ua ? "Doosra" : null;
}
const FG_SOURCES = ["Google", "WhatsApp", "Instagram", "Facebook", "YouTube",
  "Telegram", "X (Twitter)", "Seedha link / pata nahi", "Doosri jagah"];
function cleanSource(v) {
  return FG_SOURCES.indexOf(v) >= 0 ? v : null;
}
function isSafePhotoUrl(url) {
  return typeof url === "string" && /^\/api\/photo\?id=\d+$/.test(url);
}
// A comment photo/avatar arrives as base64; accept only real
// jpeg/png/webp bytes (magic check) under ~525KB decoded.
function decodePhoto(photo) {
  if (!photo || typeof photo.data !== "string") return null;
  const mime = photo.mime;
  if (["image/jpeg", "image/png", "image/webp"].indexOf(mime) < 0) return null;
  if (photo.data.length < 100 || photo.data.length > 700000) return null;
  let buf;
  try { buf = Buffer.from(photo.data, "base64"); } catch (e) { return null; }
  if (!buf.length || buf.length > 550000) return null;
  const ok =
    (mime === "image/jpeg" && buf[0] === 0xff && buf[1] === 0xd8) ||
    (mime === "image/png" && buf[0] === 0x89 && buf[1] === 0x50) ||
    (mime === "image/webp" && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP");
  return ok ? { data: photo.data, mime } : null;
}
// A voice comment arrives as base64 audio; accept only real
// webm/opus (EBML), mp4/m4a (ftyp), ogg or mp3 bytes, ~300KB cap
// (30s at low bitrate stays well under this).
function decodeVoice(voice) {
  if (!voice || typeof voice.data !== "string") return null;
  const mime = String(voice.mime || "").split(";")[0].trim();
  if (["audio/webm", "audio/mp4", "audio/ogg", "audio/mpeg", "audio/x-m4a"].indexOf(mime) < 0) return null;
  if (voice.data.length < 100 || voice.data.length > 420000) return null;
  let buf;
  try { buf = Buffer.from(voice.data, "base64"); } catch (e) { return null; }
  if (!buf.length || buf.length > 310000) return null;
  const ok =
    (mime === "audio/webm" && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) ||
    ((mime === "audio/mp4" || mime === "audio/x-m4a") && buf.toString("ascii", 4, 8) === "ftyp") ||
    (mime === "audio/ogg" && buf.toString("ascii", 0, 4) === "OggS") ||
    (mime === "audio/mpeg" && ((buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) || buf.toString("ascii", 0, 3) === "ID3"));
  if (!ok) return null;
  let dur = parseInt(voice.dur, 10) || 0;
  if (dur < 0) dur = 0;
  if (dur > 30) dur = 30;
  return { data: voice.data, mime: mime === "audio/x-m4a" ? "audio/mp4" : mime, dur };
}
const STICKERS = ["😂","❤️","🔥","👍","👏","😍","🙏","🎉","😢","😮","💯","🥳","😎","🤔","😴","🥰","😡","🤣","👌","💪","🌹","⭐","🎂","🚀"];
async function storePhoto(connString, photo) {
  await neonQuery(connString,
    "CREATE TABLE IF NOT EXISTS photos (id SERIAL PRIMARY KEY, data TEXT NOT NULL, mime TEXT NOT NULL DEFAULT 'image/jpeg', created_at TIMESTAMPTZ NOT NULL DEFAULT now())", []);
  const rows = await neonQuery(connString,
    "INSERT INTO photos (data, mime) VALUES ($1,$2) RETURNING id", [photo.data, photo.mime]);
  return rows[0] ? "/api/photo?id=" + rows[0].id : "";
}


// ---- sync 358 friendship helpers ----
async function upsertUser(connString, body) {
  const hash = tokenHash(body && body.token);
  const name = body && typeof body.name === "string" ? body.name.trim().slice(0, 40) : "";
  if (!hash || !name || name === "Guest") return null;
  let avatarUrl = isSafePhotoUrl(body.avatar_url) ? body.avatar_url : null;
  if (!avatarUrl && body.avatar) {
    const av = decodePhoto(body.avatar);
    if (av) avatarUrl = await storePhoto(connString, av);
  }
  const rows = await neonQuery(connString,
    "INSERT INTO fg_users (token_hash, name, avatar_url, last_seen) VALUES ($1,$2,$3,now()) " +
    "ON CONFLICT (token_hash) DO UPDATE SET name = EXCLUDED.name, " +
    "avatar_url = COALESCE(EXCLUDED.avatar_url, fg_users.avatar_url), last_seen = now() " +
    "RETURNING id, name, avatar_url, true AS online",
    [hash, name, avatarUrl]);
  return rows[0] || null;
}
async function userByToken(connString, body) {
  const hash = tokenHash(body && body.token);
  if (!hash) return null;
  const rows = await neonQuery(connString,
    "SELECT id, name, avatar_url, true AS online FROM fg_users WHERE token_hash = $1", [hash]);
  return rows[0] || null;
}
function pubUser(r) {
  if (!r) return null;
  return { id: r.id, name: r.name, avatar_url: r.avatar_url || null, online: !!r.online,
    bio: r.bio || "", last_seen_ago: r.last_seen_ago == null ? null : Number(r.last_seen_ago) };
}
async function friendState(connString, meId) {
  const sel = "u.id, u.name, u.avatar_url, u.bio, (u.last_seen > now() - interval '90 seconds') AS online, EXTRACT(EPOCH FROM (now() - u.last_seen))::int AS last_seen_ago";
  const friends = await neonQuery(connString,
    "SELECT " + sel + ", r.id AS request_id FROM fg_friend_requests r " +
    "JOIN fg_users u ON u.id = CASE WHEN r.from_user = $1 THEN r.to_user ELSE r.from_user END " +
    "WHERE r.status = 'accepted' AND (r.from_user = $1 OR r.to_user = $1) ORDER BY u.name ASC", [meId]);
  const incoming = await neonQuery(connString,
    "SELECT " + sel + ", r.id AS request_id FROM fg_friend_requests r " +
    "JOIN fg_users u ON u.id = r.from_user WHERE r.status = 'pending' AND r.to_user = $1 ORDER BY r.id DESC", [meId]);
  const outgoing = await neonQuery(connString,
    "SELECT " + sel + ", r.id AS request_id FROM fg_friend_requests r " +
    "JOIN fg_users u ON u.id = r.to_user WHERE r.status = 'pending' AND r.from_user = $1 ORDER BY r.id DESC", [meId]);
  const map = (rows) => rows.map((r) => Object.assign(pubUser(r), { request_id: r.request_id }));
  return { friends: map(friends), incoming: map(incoming), outgoing: map(outgoing) };
}
// ---- sync 362 notification helpers ----
// Khabar banana asal kaam ko kabhi na roke: har galti chup-chaap
// nigal li jati hai. Recipient profile wala hi ho (guest ko
// khabar nahi), aur apne kaam par khabar nahi.
async function notify(connString, n) {
  try {
    if (!n || !n.user_id) return;
    if (n.actor_id && Number(n.actor_id) === Number(n.user_id)) return;
    await neonQuery(connString,
      "INSERT INTO fg_notifications (user_id, actor_id, actor_name, actor_avatar, type, video_key, comment_id, request_id, snippet) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [n.user_id, n.actor_id || null, String(n.actor_name || "Guest").slice(0, 40),
       isSafePhotoUrl(n.actor_avatar) ? n.actor_avatar : null, n.type,
       n.video_key || null, n.comment_id || null, n.request_id || null,
       n.snippet ? String(n.snippet).slice(0, 120) : null]);
    // table phule nahi: har bande ki aakhri 100 khabar hi rakho
    await neonQuery(connString,
      "DELETE FROM fg_notifications WHERE user_id = $1 AND id NOT IN " +
      "(SELECT id FROM fg_notifications WHERE user_id = $1 ORDER BY id DESC LIMIT 100)",
      [n.user_id]);
  } catch (e) { /* khabar na bane to bhi asal kaam chale */ }
}
// comment ke malik ka profile id (owner_hash se); guest comment
// ka malik profile nahi hota to null
async function commentOwnerId(connString, commentId) {
  try {
    const rows = await neonQuery(connString,
      "SELECT u.id AS uid, c.owner_hash, c.video_key FROM reel_comments c " +
      "LEFT JOIN fg_users u ON u.token_hash = c.owner_hash WHERE c.id = $1", [commentId]);
    return rows[0] || null;
  } catch (e) { return null; }
}
// like/reaction karne wale ki pehchan: naam hai to profile,
// warna Guest (actor_id null)
async function actorOf(connString, body) {
  const name = body && typeof body.name === "string" ? body.name.trim().slice(0, 40) : "";
  if (name && name !== "Guest") {
    try {
      const u = await upsertUser(connString, { token: body.token, name });
      if (u) return { id: u.id, name: u.name, avatar_url: u.avatar_url || null };
    } catch (e) { /* guest jaisa chalega */ }
  }
  return { id: null, name: "Guest", avatar_url: null };
}

async function areFriends(connString, a, b) {
  const rows = await neonQuery(connString,
    "SELECT id FROM fg_friend_requests WHERE status = 'accepted' AND " +
    "((from_user = $1 AND to_user = $2) OR (from_user = $2 AND to_user = $1))", [a, b]);
  return !!rows[0];
}

// Sync 369: admin jaanch lib/admin-auth.js se — token chalega,
// raw code par galat-koshish wali rok lagegi.
async function checkAdmin(req, res, body) {
  const auth = await adminAuth.checkAdmin(req, body);
  if (!auth.ok) {
    send(res, auth.status, { ok: false, error: auth.error, retryAfterSec: auth.retryAfterSec || undefined });
    return false;
  }
  if (auth.token) req._adminToken = auth.token;
  return true;
}

// sync 361: schema ensure sirf ek baar per warm instance.
// Pehle har request par 23 DDL query ek ke baad ek chalti
// thi, isliye comment khulne me second lagte the. Ab pehli
// (cold) request par schema banta hai, baaki seedha asal
// query chalti hai. Galti ho to agali request phir koshish
// karegi.
let schemaPromise = null;
function ensureSchema(connString) {
  if (!schemaPromise) {
    schemaPromise = (async () => {
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS shared_reels (id SERIAL PRIMARY KEY, url TEXT NOT NULL, size TEXT NOT NULL DEFAULT 'auto', created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
      []
    );
    await neonQuery(
      connString,
      "ALTER TABLE shared_reels ADD COLUMN IF NOT EXISTS pub BOOLEAN NOT NULL DEFAULT false",
      []
    );
    // 2026-12-28: apna video (Cloudinary link) + apna thumbnail
    // photo link + naam — teeno sirf link/naam, file nahi
    await neonQuery(
      connString,
      "ALTER TABLE shared_reels ADD COLUMN IF NOT EXISTS thumb TEXT",
      []
    );
    await neonQuery(
      connString,
      "ALTER TABLE shared_reels ADD COLUMN IF NOT EXISTS title TEXT",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS reel_stats (video_key TEXT PRIMARY KEY, views BIGINT NOT NULL DEFAULT 0, likes BIGINT NOT NULL DEFAULT 0, shares BIGINT NOT NULL DEFAULT 0, saves BIGINT NOT NULL DEFAULT 0)",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS reel_comments (id SERIAL PRIMARY KEY, video_key TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
      []
    );
    // sync 354 comment features: replies, likes, pin, photo,
    // avatar, owner token hash (own-delete)
    for (const col of [
      "parent_id INT",
      "likes BIGINT NOT NULL DEFAULT 0",
      "pinned BOOLEAN NOT NULL DEFAULT false",
      "photo_url TEXT",
      "avatar_url TEXT",
      "owner_hash TEXT",
      // sync 355: sticker, voice, edit mark, reactions, reports
      "sticker TEXT",
      "voice_url TEXT",
      "voice_dur INT NOT NULL DEFAULT 0",
      "edited BOOLEAN NOT NULL DEFAULT false",
      "react_love BIGINT NOT NULL DEFAULT 0",
      "react_laugh BIGINT NOT NULL DEFAULT 0",
      "react_like BIGINT NOT NULL DEFAULT 0",
      "react_wow BIGINT NOT NULL DEFAULT 0",
      "reports BIGINT NOT NULL DEFAULT 0",
    ]) {
      await neonQuery(connString,
        "ALTER TABLE reel_comments ADD COLUMN IF NOT EXISTS " + col, []);
    }

    // sync 358 friendship tables
    await neonQuery(connString,
      "CREATE TABLE IF NOT EXISTS fg_users (id SERIAL PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, avatar_url TEXT, last_seen TIMESTAMPTZ NOT NULL DEFAULT now(), created_at TIMESTAMPTZ NOT NULL DEFAULT now())", []);
    await neonQuery(connString,
      "CREATE TABLE IF NOT EXISTS fg_friend_requests (id SERIAL PRIMARY KEY, from_user INT NOT NULL, to_user INT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(from_user, to_user))", []);
    await neonQuery(connString,
      "CREATE TABLE IF NOT EXISTS fg_messages (id SERIAL PRIMARY KEY, from_user INT NOT NULL, to_user INT NOT NULL, text TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), read_at TIMESTAMPTZ)", []);
    // sync 359 typing signal: ek row per (jagah, phone); purani
    // rows typing action me hi saaf hoti hain, table phulta nahi
    await neonQuery(connString,
      "CREATE TABLE IF NOT EXISTS fg_typing (scope TEXT NOT NULL, who_hash TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (scope, who_hash))", []);

      // sync 362 notification table
      await neonQuery(connString,
        "CREATE TABLE IF NOT EXISTS fg_notifications (id SERIAL PRIMARY KEY, user_id INT NOT NULL, actor_id INT, actor_name TEXT NOT NULL DEFAULT 'Guest', actor_avatar TEXT, type TEXT NOT NULL, video_key TEXT, comment_id INT, request_id INT, snippet TEXT, is_read BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT now())", []);
      await neonQuery(connString,
        "CREATE INDEX IF NOT EXISTS fg_notifications_user_idx ON fg_notifications (user_id, id DESC)", []);
      await neonQuery(connString,
        "CREATE INDEX IF NOT EXISTS reel_comments_video_key_idx ON reel_comments (video_key)", []);
      // sync 373: profile parichay, pasand video, roz ki ginti
      await neonQuery(connString,
        "ALTER TABLE fg_users ADD COLUMN IF NOT EXISTS bio TEXT NOT NULL DEFAULT ''", []);
      await neonQuery(connString,
        "CREATE TABLE IF NOT EXISTS fg_user_likes (user_id INT NOT NULL, video_key TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', thumb TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (user_id, video_key))", []);
      await neonQuery(connString,
        "CREATE TABLE IF NOT EXISTS fg_visits (day DATE NOT NULL, visitor_hash TEXT NOT NULL, PRIMARY KEY (day, visitor_hash))", []);
      // sync 378: sheher/rajya/desh (purani rows me khaali rahega)
      await neonQuery(connString,
        "ALTER TABLE fg_visits ADD COLUMN IF NOT EXISTS city TEXT", []);
      await neonQuery(connString,
        "ALTER TABLE fg_visits ADD COLUMN IF NOT EXISTS region TEXT", []);
      await neonQuery(connString,
        "ALTER TABLE fg_visits ADD COLUMN IF NOT EXISTS country TEXT", []);
      // sync 379: phone, kahan se aaye, kis ghante aaye (purani
      // rows me khaali — page par "pata nahi" dikhega)
      await neonQuery(connString,
        "ALTER TABLE fg_visits ADD COLUMN IF NOT EXISTS device TEXT", []);
      await neonQuery(connString,
        "ALTER TABLE fg_visits ADD COLUMN IF NOT EXISTS source TEXT", []);
      await neonQuery(connString,
        "ALTER TABLE fg_visits ADD COLUMN IF NOT EXISTS hour INT", []);
      // sync 379: halki jod-ginti (hissa/dukaan/khoj/rukna) —
      // sirf din + cheez + ginti, kisi ki pehchan nahi
      await neonQuery(connString,
        "CREATE TABLE IF NOT EXISTS fg_events (day DATE NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, n BIGINT NOT NULL DEFAULT 0, PRIMARY KEY (day, kind, label))", []);
      // sync 379: sabse zyada dekhi film ka naam
      await neonQuery(connString,
        "ALTER TABLE reel_stats ADD COLUMN IF NOT EXISTS title TEXT", []);
      // sync 380: K TV / Mera AI / Free AI Chat ki ginti —
      // alag table, purani fg_visits waisi hi rehti hai
      await neonQuery(connString,
        "CREATE TABLE IF NOT EXISTS fg_site_visits (day DATE NOT NULL, site TEXT NOT NULL, visitor_hash TEXT NOT NULL, city TEXT, region TEXT, country TEXT, device TEXT, source TEXT, hour INT, PRIMARY KEY (day, site, visitor_hash))", []);
    })().catch((e) => { schemaPromise = null; throw e; });
  }
  return schemaPromise;
}

module.exports = async (req, res) => {
  const connString = getConnString();
  if (!connString) {
    send(res, 503, { ok: false, error: "not_configured" });
    return;
  }
  let action = "";
  let keyParam = "";
  try {
    const u = new URL(req.url, "http://localhost");
    action = u.searchParams.get("action") || "";
    keyParam = u.searchParams.get("key") || "";
  } catch (e) { /* keep defaults */ }

  try {
    await ensureSchema(connString);

    // ---- GET routes ----
    if (req.method === "GET" && action === "") {
      const rows = await neonQuery(
        connString,
        "SELECT id, url, size, pub, thumb, title, created_at FROM shared_reels ORDER BY id ASC",
        []
      );
      send(res, 200, { ok: true, reels: rows });
      return;
    }

    if (req.method === "GET" && action === "stats") {
      const statRows = await neonQuery(
        connString,
        "SELECT video_key, views, likes, shares, saves FROM reel_stats",
        []
      );
      const countRows = await neonQuery(
        connString,
        "SELECT video_key, COUNT(*)::int AS c FROM reel_comments GROUP BY video_key",
        []
      );
      const stats = {};
      statRows.forEach((r) => {
        stats[r.video_key] = {
          views: Number(r.views) || 0,
          likes: Number(r.likes) || 0,
          shares: Number(r.shares) || 0,
          saves: Number(r.saves) || 0,
          comments: 0,
        };
      });
      countRows.forEach((r) => {
        if (!stats[r.video_key]) {
          stats[r.video_key] = { views: 0, likes: 0, shares: 0, saves: 0, comments: 0 };
        }
        stats[r.video_key].comments = Number(r.c) || 0;
      });
      send(res, 200, { ok: true, stats });
      return;
    }

    if (req.method === "GET" && action === "comments") {
      if (!keyParam) {
        send(res, 400, { ok: false, error: "bad_key" });
        return;
      }
      const rows = await neonQuery(
        connString,
        "SELECT c.id, c.name, c.text, c.created_at, c.parent_id, c.likes, c.pinned, c.photo_url, c.avatar_url, c.sticker, c.voice_url, c.voice_dur, c.edited, c.react_love, c.react_laugh, c.react_like, c.react_wow, c.reports, u.id AS author_id, (u.last_seen > now() - interval '90 seconds') AS author_online FROM reel_comments c LEFT JOIN fg_users u ON u.token_hash = c.owner_hash WHERE c.video_key = $1 ORDER BY c.pinned DESC, c.id ASC LIMIT 500",
        [keyParam]
      );
      send(res, 200, { ok: true, comments: rows });
      return;
    }

    // ---- POST routes ----
    if (req.method === "POST" && action === "event") {
      const body = await readBody(req);
      const typeMap = {
        view: ["views", 1],
        like: ["likes", 1],
        unlike: ["likes", -1],
        share: ["shares", 1],
        save: ["saves", 1],
        unsave: ["saves", -1],
      };
      const spec = body && typeMap[body.type];
      if (!isGlobalKey(body && body.key) || !spec) {
        send(res, 400, { ok: false, error: "bad_event" });
        return;
      }
      const col = spec[0];
      const delta = spec[1];
      const insertVal = delta > 0 ? 1 : 0;
      const q =
        "INSERT INTO reel_stats (video_key, " + col + ") VALUES ($1, $2) " +
        "ON CONFLICT (video_key) DO UPDATE SET " + col +
        " = GREATEST(0, reel_stats." + col + " + $3)";
      await neonQuery(connString, q, [body.key, insertVal, delta]);
      // sync 379: film/gaane ka naam yaad rakho taaki admin
      // ginti me "sabse zyada dekhi" naam ke saath dikhe
      if (body.type === "view" && typeof body.title === "string" && body.title.trim()) {
        try {
          await neonQuery(connString,
            "UPDATE reel_stats SET title = $2 WHERE video_key = $1",
            [body.key, body.title.trim().slice(0, 140)]);
        } catch (e) { /* naam na jude to bhi ginti chale */ }
      }
      // sync 373: pasand video profile page par dikhe — naam
      // wala phone ho tabhi, guest ki pasand kahin nahi judti
      if ((body.type === "like" || body.type === "unlike") && body.token && body.name) {
        try {
          const liker = await upsertUser(connString, { token: body.token, name: body.name });
          if (liker) {
            if (body.type === "like") {
              const title = typeof body.title === "string" ? body.title.trim().slice(0, 120) : "";
              const thumb = typeof body.thumb === "string" &&
                /^https:\/\/i\.ytimg\.com\/[A-Za-z0-9_\/.\-]+$/.test(body.thumb) ? body.thumb : "";
              await neonQuery(connString,
                "INSERT INTO fg_user_likes (user_id, video_key, title, thumb) VALUES ($1,$2,$3,$4) " +
                "ON CONFLICT (user_id, video_key) DO UPDATE SET title = EXCLUDED.title, thumb = EXCLUDED.thumb, created_at = now()",
                [liker.id, body.key, title, thumb]);
            } else {
              await neonQuery(connString,
                "DELETE FROM fg_user_likes WHERE user_id = $1 AND video_key = $2", [liker.id, body.key]);
            }
          }
        } catch (e) { /* pasand na jude to bhi ginti chale */ }
      }
      send(res, 200, { ok: true });
      return;
    }

    // ---- sync 373: roz ki ginti (visit) + admin ginti ----
    if (req.method === "POST" && action === "visit") {
      const body = await readBody(req);
      const hash = tokenHash(body && body.token);
      if (!hash) { send(res, 401, { ok: false, error: "bad_token" }); return; }
      const geo = geoFromReq(req);
      // sync 380: teeno jagah ki ginti alag table me; site na
      // aaye ya galat aaye to purana Fashion Goals raasta hi hai
      const site = body && ["ktv", "mera", "freeai"].indexOf(body.site) >= 0 ? body.site : "";
      if (site) {
        await neonQuery(connString,
          "INSERT INTO fg_site_visits (day, site, visitor_hash, city, region, country, device, source, hour) " +
          "VALUES ((now() AT TIME ZONE 'Asia/Kolkata')::date, $1, $2, $3, $4, $5, $6, $7, " +
          "EXTRACT(HOUR FROM (now() AT TIME ZONE 'Asia/Kolkata'))::int) " +
          "ON CONFLICT (day, site, visitor_hash) DO UPDATE SET " +
          "city = COALESCE(fg_site_visits.city, EXCLUDED.city), " +
          "region = COALESCE(fg_site_visits.region, EXCLUDED.region), " +
          "country = COALESCE(fg_site_visits.country, EXCLUDED.country), " +
          "device = COALESCE(fg_site_visits.device, EXCLUDED.device), " +
          "source = COALESCE(fg_site_visits.source, EXCLUDED.source), " +
          "hour = COALESCE(fg_site_visits.hour, EXCLUDED.hour)",
          [site, hash, geo.city, geo.region, geo.country,
           deviceFromReq(req), cleanSource(body && body.source)]);
        await neonQuery(connString,
          "DELETE FROM fg_site_visits WHERE day < (now() AT TIME ZONE 'Asia/Kolkata')::date - 90", []);
        send(res, 200, { ok: true });
        return;
      }
      await neonQuery(connString,
        "INSERT INTO fg_visits (day, visitor_hash, city, region, country, device, source, hour) " +
        "VALUES ((now() AT TIME ZONE 'Asia/Kolkata')::date, $1, $2, $3, $4, $5, $6, " +
        "EXTRACT(HOUR FROM (now() AT TIME ZONE 'Asia/Kolkata'))::int) " +
        "ON CONFLICT (day, visitor_hash) DO UPDATE SET " +
        "city = COALESCE(fg_visits.city, EXCLUDED.city), " +
        "region = COALESCE(fg_visits.region, EXCLUDED.region), " +
        "country = COALESCE(fg_visits.country, EXCLUDED.country), " +
        "device = COALESCE(fg_visits.device, EXCLUDED.device), " +
        "source = COALESCE(fg_visits.source, EXCLUDED.source), " +
        "hour = COALESCE(fg_visits.hour, EXCLUDED.hour)",
        [hash, geo.city, geo.region, geo.country,
         deviceFromReq(req), cleanSource(body && body.source)]);
      // purani ginti saaf: 90 din se purana row kaam ka nahi
      await neonQuery(connString,
        "DELETE FROM fg_visits WHERE day < (now() AT TIME ZONE 'Asia/Kolkata')::date - 90", []);
      send(res, 200, { ok: true });
      return;
    }
    if (req.method === "POST" && action === "visitors") {
      // sync 377: Shiva order par ginti sabke liye khuli, code nahi.
      // Sirf ginti jaati hai, naam kabhi nahi. Baaki admin hisse
      // (orders/photos/add-product) code se hi khulte hain.
      await readBody(req);
      const rows = await neonQuery(connString,
        "SELECT day::text AS day, COUNT(*)::int AS c FROM fg_visits " +
        "WHERE day > (now() AT TIME ZONE 'Asia/Kolkata')::date - 30 GROUP BY day ORDER BY day ASC", []);
      const todayRows = await neonQuery(connString,
        "SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS today", []);
      const today = todayRows[0] ? todayRows[0].today : "";
      const byDay = {};
      rows.forEach((r) => { byDay[r.day] = Number(r.c) || 0; });
      const days = [];
      let last7 = 0, last30 = 0;
      for (let i = 29; i >= 0; i--) {
        const d = new Date(today + "T00:00:00Z");
        d.setUTCDate(d.getUTCDate() - i);
        const key = d.toISOString().slice(0, 10);
        const c = byDay[key] || 0;
        last30 += c;
        if (i < 7) { last7 += c; days.push({ day: key, count: c }); }
      }
      const y = new Date(today + "T00:00:00Z");
      y.setUTCDate(y.getUTCDate() - 1);
      // sync 378: pichhle 30 din kahan-kahan se aaye. Purani
      // rows (sheher likhna shuru hone se pehle ki) city khaali
      // wali kataar me aayengi — page par "pata nahi" dikhega.
      const placeRows = await neonQuery(connString,
        "SELECT city, region, country, COUNT(*)::int AS c FROM fg_visits " +
        "WHERE day > (now() AT TIME ZONE 'Asia/Kolkata')::date - 30 " +
        "GROUP BY city, region, country ORDER BY c DESC, city ASC LIMIT 30", []);
      const places = placeRows.map((r) => ({
        city: r.city || null, region: r.region || null,
        country: r.country || null, count: Number(r.c) || 0,
      }));
      send(res, 200, { ok: true, today: byDay[today] || 0,
        yesterday: byDay[y.toISOString().slice(0, 10)] || 0,
        last7, last30, days, places, you: geoFromReq(req) });
      return;
    }

    // ---- sync 379: halki jod-ginti (hissa/dukaan/khoj/rukna) ----
    if (req.method === "POST" && action === "track") {
      const body = await readBody(req);
      const kind = body && typeof body.kind === "string" ? body.kind : "";
      let label = body && typeof body.label === "string" ? body.label : "";
      let n = parseInt(body && body.n, 10) || 1;
      if (kind === "cat") {
        if (["all","movies","cartoon","wild","turkish","trailers","gym","music","games"].indexOf(label) < 0) {
          send(res, 400, { ok: false, error: "bad_track" }); return;
        }
        n = 1;
      } else if (kind === "shop") {
        label = "shop"; n = 1;
      } else if (kind === "search") {
        label = label.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 60);
        if (label.length < 2) { send(res, 400, { ok: false, error: "bad_track" }); return; }
        n = 1;
      } else if (kind === "dwell") {
        // label "sec" = kul second, "sessions" = kitni baar ruke
        if (label !== "sec" && label !== "sessions") {
          send(res, 400, { ok: false, error: "bad_track" }); return;
        }
        if (label === "sessions") n = 1;
        else n = Math.max(1, Math.min(3600, n));
      } else {
        send(res, 400, { ok: false, error: "bad_track" }); return;
      }
      await neonQuery(connString,
        "INSERT INTO fg_events (day, kind, label, n) " +
        "VALUES ((now() AT TIME ZONE 'Asia/Kolkata')::date, $1, $2, $3) " +
        "ON CONFLICT (day, kind, label) DO UPDATE SET n = fg_events.n + EXCLUDED.n",
        [kind, label, n]);
      await neonQuery(connString,
        "DELETE FROM fg_events WHERE day < (now() AT TIME ZONE 'Asia/Kolkata')::date - 90", []);
      send(res, 200, { ok: true });
      return;
    }

    // ---- sync 379: 11 ginti sirf admin code par ----
    if (req.method === "POST" && action === "visitors-admin") {
      const body = await readBody(req);
      const auth = await adminAuth.checkAdmin(req, body);
      if (!auth.ok) {
        send(res, auth.status || 401, { ok: false, error: auth.error || "bad_code",
          retryAfterSec: auth.retryAfterSec || undefined });
        return;
      }
      const W = "day > (now() AT TIME ZONE 'Asia/Kolkata')::date - 30";
      async function agg(sql, params) {
        const rows = await neonQuery(connString, sql, params || []);
        return rows.map((r) => ({ label: r.label == null ? null : String(r.label),
          count: Number(r.c) || 0 }));
      }
      const devices = await agg(
        "SELECT device AS label, COUNT(*)::int AS c FROM fg_visits WHERE " + W +
        " GROUP BY device ORDER BY c DESC");
      const sources = await agg(
        "SELECT source AS label, COUNT(*)::int AS c FROM fg_visits WHERE " + W +
        " GROUP BY source ORDER BY c DESC");
      const hours = await agg(
        "SELECT hour::text AS label, COUNT(*)::int AS c FROM fg_visits WHERE " + W +
        " AND hour IS NOT NULL GROUP BY hour ORDER BY hour ASC");
      const nrRows = await neonQuery(connString,
        "SELECT COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM fg_visits p " +
        "WHERE p.visitor_hash = v.visitor_hash AND p.day < v.day))::int AS purane, " +
        "COUNT(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM fg_visits p " +
        "WHERE p.visitor_hash = v.visitor_hash AND p.day < v.day))::int AS naye " +
        "FROM fg_visits v WHERE v." + W, []);
      const topRows = await neonQuery(connString,
        "SELECT s.video_key, s.views::int AS views, " +
        "COALESCE(NULLIF(s.title, ''), (SELECT NULLIF(l.title, '') FROM fg_user_likes l " +
        "WHERE l.video_key = s.video_key AND l.title <> '' LIMIT 1)) AS title " +
        "FROM reel_stats s WHERE s.views > 0 ORDER BY s.views DESC LIMIT 10", []);
      const cats = await agg(
        "SELECT label, SUM(n)::int AS c FROM fg_events WHERE kind = 'cat' AND " + W +
        " GROUP BY label ORDER BY c DESC");
      const searches = await agg(
        "SELECT label, SUM(n)::int AS c FROM fg_events WHERE kind = 'search' AND " + W +
        " GROUP BY label ORDER BY c DESC, label ASC LIMIT 15");
      const shopRows = await neonQuery(connString,
        "SELECT COALESCE(SUM(n),0)::int AS c FROM fg_events WHERE kind = 'shop' AND " + W, []);
      const dwellRows = await neonQuery(connString,
        "SELECT label, SUM(n)::int AS c FROM fg_events WHERE kind = 'dwell' AND " + W +
        " GROUP BY label", []);
      let dwellSec = 0, dwellSessions = 0;
      dwellRows.forEach((r) => {
        if (r.label === "sec") dwellSec = Number(r.c) || 0;
        if (r.label === "sessions") dwellSessions = Number(r.c) || 0;
      });
      let orders30 = null, ordersTotal = null;
      try {
        const oRows = await neonQuery(connString,
          "SELECT COUNT(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS c30, " +
          "COUNT(*)::int AS kul FROM orders WHERE order_id NOT LIKE 'FG-TEST%'", []);
        if (oRows[0]) { orders30 = Number(oRows[0].c30) || 0; ordersTotal = Number(oRows[0].kul) || 0; }
      } catch (e) { /* orders table na ho to pata nahi */ }
      const commentRows = await neonQuery(connString,
        "SELECT COUNT(*) FILTER (WHERE created_at > now() - interval '30 days')::int AS c30, " +
        "COUNT(*)::int AS kul FROM reel_comments", []);
      const userRows = await neonQuery(connString,
        "SELECT COUNT(*)::int AS c FROM fg_users", []);
      const friendRows = await neonQuery(connString,
        "SELECT COUNT(*)::int AS c FROM fg_friend_requests WHERE status = 'accepted'", []);
      const dayRows = await neonQuery(connString,
        "SELECT day::text AS day, COUNT(*)::int AS c FROM fg_visits WHERE " + W +
        " GROUP BY day ORDER BY day ASC", []);
      const todayRows2 = await neonQuery(connString,
        "SELECT (now() AT TIME ZONE 'Asia/Kolkata')::date::text AS today", []);
      const today2 = todayRows2[0] ? todayRows2[0].today : "";
      const byDay2 = {};
      dayRows.forEach((r) => { byDay2[r.day] = Number(r.c) || 0; });
      const days30 = [];
      for (let i = 29; i >= 0; i--) {
        const d = new Date(today2 + "T00:00:00Z");
        d.setUTCDate(d.getUTCDate() - i);
        const key = d.toISOString().slice(0, 10);
        days30.push({ day: key, count: byDay2[key] || 0 });
      }
      // sync 380: teeno jagah ki ginti (K TV/Mera AI/Free AI).
      // Fail ho jaye to bhi 11 ginti jaati hai — gadbad nahi.
      let sites = {};
      try {
        const sRows = await neonQuery(connString,
          "SELECT site, day::text AS day, COUNT(*)::int AS c FROM fg_site_visits WHERE " + W +
          " GROUP BY site, day ORDER BY site ASC, day ASC", []);
        const spRows = await neonQuery(connString,
          "SELECT site, city, region, country, COUNT(*)::int AS c FROM fg_site_visits WHERE " + W +
          " GROUP BY site, city, region, country ORDER BY c DESC, city ASC LIMIT 90", []);
        ["ktv", "mera", "freeai"].forEach((k) => {
          const byD = {};
          sRows.forEach((r) => { if (r.site === k) byD[r.day] = Number(r.c) || 0; });
          let l7 = 0, l30 = 0;
          for (let i = 29; i >= 0; i--) {
            const dd = new Date(today2 + "T00:00:00Z");
            dd.setUTCDate(dd.getUTCDate() - i);
            const c = byD[dd.toISOString().slice(0, 10)] || 0;
            l30 += c;
            if (i < 7) l7 += c;
          }
          const yy = new Date(today2 + "T00:00:00Z");
          yy.setUTCDate(yy.getUTCDate() - 1);
          sites[k] = {
            today: byD[today2] || 0,
            yesterday: byD[yy.toISOString().slice(0, 10)] || 0,
            last7: l7, last30: l30,
            places: spRows.filter((r) => r.site === k).slice(0, 10).map((r) => ({
              city: r.city || null, region: r.region || null,
              country: r.country || null, count: Number(r.c) || 0 })),
          };
        });
      } catch (e) { sites = {}; }
      // sync 386: ginti.html page ke liye — sheher/rajya/desh
      // list, abhi online dost, aaj dukaan kitni baar khuli.
      // Fail ho jaye to bhi baaki ginti jaati hai.
      let places30 = [], onlineNow = 0, shopToday = 0;
      try {
        const plRows = await neonQuery(connString,
          "SELECT city, region, country, COUNT(*)::int AS c FROM fg_visits WHERE " + W +
          " GROUP BY city, region, country ORDER BY c DESC, city ASC LIMIT 60", []);
        places30 = plRows.map((r) => ({ city: r.city || null,
          region: r.region || null, country: r.country || null,
          count: Number(r.c) || 0 }));
        const onRows = await neonQuery(connString,
          "SELECT COUNT(*)::int AS c FROM fg_users WHERE last_seen > now() - interval '90 seconds'", []);
        onlineNow = onRows[0] ? Number(onRows[0].c) || 0 : 0;
        const stRows = await neonQuery(connString,
          "SELECT COALESCE(SUM(n),0)::int AS c FROM fg_events WHERE kind = 'shop' " +
          "AND day = (now() AT TIME ZONE 'Asia/Kolkata')::date", []);
        shopToday = stRows[0] ? Number(stRows[0].c) || 0 : 0;
      } catch (e) { /* ginti page ke extra hisse khaali rahenge */ }
      send(res, 200, { ok: true, token: auth.token || undefined,
        places30, onlineNow, shopToday,
        sites,
        devices, sources, hours,
        naye: nrRows[0] ? Number(nrRows[0].naye) || 0 : 0,
        purane: nrRows[0] ? Number(nrRows[0].purane) || 0 : 0,
        top: topRows.map((r) => ({ key: r.video_key, title: r.title || null,
          views: Number(r.views) || 0 })),
        cats, searches,
        shopOpens: shopRows[0] ? Number(shopRows[0].c) || 0 : 0,
        orders30, ordersTotal,
        dwellSec, dwellSessions,
        comments30: commentRows[0] ? Number(commentRows[0].c30) || 0 : 0,
        commentsTotal: commentRows[0] ? Number(commentRows[0].kul) || 0 : 0,
        users: userRows[0] ? Number(userRows[0].c) || 0 : 0,
        friends: friendRows[0] ? Number(friendRows[0].c) || 0 : 0,
        days30 });
      return;
    }

    // ---- sync 373: profile page ----
    if (req.method === "POST" && action === "profile") {
      const body = await readBody(req);
      const uid = parseInt(body && body.user_id, 10);
      if (!uid) { send(res, 400, { ok: false, error: "bad_user" }); return; }
      const rows = await neonQuery(connString,
        "SELECT id, name, avatar_url, bio, created_at, (last_seen > now() - interval '90 seconds') AS online, " +
        "EXTRACT(EPOCH FROM (now() - last_seen))::int AS last_seen_ago FROM fg_users WHERE id = $1", [uid]);
      if (!rows[0]) { send(res, 404, { ok: false, error: "not_found" }); return; }
      const u = rows[0];
      const fr = await neonQuery(connString,
        "SELECT COUNT(*)::int AS c FROM fg_friend_requests WHERE status = 'accepted' AND (from_user = $1 OR to_user = $1)", [uid]);
      const cm = await neonQuery(connString,
        "SELECT COUNT(*)::int AS c FROM reel_comments c JOIN fg_users fu ON fu.token_hash = c.owner_hash WHERE fu.id = $1", [uid]);
      const lk = await neonQuery(connString,
        "SELECT video_key, title, thumb FROM fg_user_likes WHERE user_id = $1 ORDER BY created_at DESC LIMIT 6", [uid]);
      const lkAll = await neonQuery(connString,
        "SELECT COUNT(*)::int AS c FROM fg_user_likes WHERE user_id = $1", [uid]);
      send(res, 200, { ok: true, profile: Object.assign(pubUser(u), {
        joined: u.created_at, friends_count: fr[0] ? fr[0].c : 0,
        comments_count: cm[0] ? cm[0].c : 0, liked_count: lkAll[0] ? lkAll[0].c : 0,
        liked_videos: lk }) });
      return;
    }
    if (req.method === "POST" && action === "profile-bio") {
      const body = await readBody(req);
      const meB = await upsertUser(connString, body);
      if (!meB) { send(res, 400, { ok: false, error: "name_needed" }); return; }
      const bio = typeof body.bio === "string" ? body.bio.trim().slice(0, 120) : "";
      await neonQuery(connString, "UPDATE fg_users SET bio = $2 WHERE id = $1", [meB.id, bio]);
      send(res, 200, { ok: true, bio });
      return;
    }

    if (req.method === "POST" && action === "comment") {
      const body = await readBody(req);
      const name = body && typeof body.name === "string" ? body.name.trim() : "";
      const text = body && typeof body.text === "string" ? body.text.trim() : "";
      const photo = body && body.photo ? decodePhoto(body.photo) : null;
      if (body && body.photo && !photo) {
        send(res, 400, { ok: false, error: "bad_photo" });
        return;
      }
      const voice = body && body.voice ? decodeVoice(body.voice) : null;
      if (body && body.voice && !voice) {
        send(res, 400, { ok: false, error: "bad_voice" });
        return;
      }
      const sticker = body && STICKERS.indexOf(body.sticker) >= 0 ? body.sticker : null;
      if (!isGlobalKey(body && body.key) || name.length < 1 || name.length > 40 ||
          text.length > 300 || (text.length < 1 && !photo && !voice && !sticker)) {
        send(res, 400, { ok: false, error: "bad_comment" });
        return;
      }
      let parentId = parseInt(body.parent_id, 10) || null;
      if (parentId) {
        const prows = await neonQuery(connString,
          "SELECT id, parent_id, owner_hash FROM reel_comments WHERE id = $1 AND video_key = $2",
          [parentId, body.key]);
        if (!prows[0]) parentId = null;
        else if (prows[0].parent_id) parentId = prows[0].parent_id; // one level
      }
      let photoUrl = null;
      if (photo) photoUrl = await storePhoto(connString, photo);
      let voiceUrl = null;
      if (voice) voiceUrl = await storePhoto(connString, voice);
      let avatarUrl = isSafePhotoUrl(body.avatar_url) ? body.avatar_url : null;
      if (!avatarUrl && body.avatar) {
        const av = decodePhoto(body.avatar);
        if (av) avatarUrl = await storePhoto(connString, av);
      }
      // sync 358: comment wala naam/photo hi dosti profile hai
      let author = null;
      try { author = await upsertUser(connString, { token: body.token, name, avatar_url: avatarUrl }); } catch (e) { author = null; }
      const rows = await neonQuery(
        connString,
        "INSERT INTO reel_comments (video_key, name, text, parent_id, photo_url, avatar_url, owner_hash, sticker, voice_url, voice_dur) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, name, text, created_at, parent_id, likes, pinned, photo_url, avatar_url, sticker, voice_url, voice_dur, edited, react_love, react_laugh, react_like, react_wow, reports",
        [body.key, name, text, parentId, photoUrl, avatarUrl, tokenHash(body.token) || null, sticker, voiceUrl, voice ? voice.dur : 0]
      );
      const comment = rows[0] || null;
      if (comment && author) { comment.author_id = author.id; comment.author_online = true; }
      // sync 362: reply ki khabar asal comment wale ko
      if (comment && parentId) {
        const own = await commentOwnerId(connString, parentId);
        if (own && own.uid && own.owner_hash !== tokenHash(body.token)) {
          await notify(connString, { user_id: own.uid, actor_id: author ? author.id : null,
            actor_name: name, actor_avatar: avatarUrl, type: "reply",
            video_key: body.key, comment_id: comment.id, snippet: text });
        }
      }
      send(res, 200, { ok: true, comment });
      return;
    }

    if (req.method === "POST" && action === "comment-like") {
      const body = await readBody(req);
      const id = parseInt(body && body.id, 10);
      const delta = body && body.delta === -1 ? -1 : body && body.delta === 1 ? 1 : 0;
      if (!id || !delta) {
        send(res, 400, { ok: false, error: "bad_like" });
        return;
      }
      const rows = await neonQuery(connString,
        "UPDATE reel_comments SET likes = GREATEST(0, likes + $2) WHERE id = $1 RETURNING id, likes",
        [id, delta]);
      if (!rows[0]) {
        send(res, 404, { ok: false, error: "not_found" });
        return;
      }
      if (delta === 1) {
        const own = await commentOwnerId(connString, id);
        if (own && own.uid && own.owner_hash !== tokenHash(body.token)) {
          const actor = await actorOf(connString, body);
          await notify(connString, { user_id: own.uid, actor_id: actor.id,
            actor_name: actor.name, actor_avatar: actor.avatar_url, type: "like",
            video_key: own.video_key, comment_id: id });
        }
      }
      send(res, 200, { ok: true, id: rows[0].id, likes: Number(rows[0].likes) || 0 });
      return;
    }

    if (req.method === "POST" && action === "edit-comment") {
      const body = await readBody(req);
      const id = parseInt(body && body.id, 10);
      const text = body && typeof body.text === "string" ? body.text.trim() : "";
      if (!id || text.length < 1 || text.length > 300) {
        send(res, 400, { ok: false, error: "bad_edit" });
        return;
      }
      const hash = tokenHash(body.token);
      if (!hash) {
        send(res, 401, { ok: false, error: "bad_code" });
        return;
      }
      const rows = await neonQuery(connString,
        "UPDATE reel_comments SET text = $2, edited = true WHERE id = $1 AND owner_hash = $3 RETURNING id, text, edited",
        [id, text, hash]);
      if (!rows[0]) {
        send(res, 403, { ok: false, error: "not_owner" });
        return;
      }
      send(res, 200, { ok: true, comment: rows[0] });
      return;
    }

    if (req.method === "POST" && action === "comment-react") {
      const body = await readBody(req);
      const id = parseInt(body && body.id, 10);
      const colMap = { love: "react_love", laugh: "react_laugh", like: "react_like", wow: "react_wow" };
      const col = body && colMap[body.reaction];
      const delta = body && body.delta === -1 ? -1 : body && body.delta === 1 ? 1 : 0;
      if (!id || !col || !delta) {
        send(res, 400, { ok: false, error: "bad_reaction" });
        return;
      }
      const rows = await neonQuery(connString,
        "UPDATE reel_comments SET " + col + " = GREATEST(0, " + col + " + $2) WHERE id = $1 RETURNING id, react_love, react_laugh, react_like, react_wow",
        [id, delta]);
      if (!rows[0]) {
        send(res, 404, { ok: false, error: "not_found" });
        return;
      }
      if (delta === 1) {
        const own = await commentOwnerId(connString, id);
        if (own && own.uid && own.owner_hash !== tokenHash(body.token)) {
          const actor = await actorOf(connString, body);
          await notify(connString, { user_id: own.uid, actor_id: actor.id,
            actor_name: actor.name, actor_avatar: actor.avatar_url, type: "reaction",
            video_key: own.video_key, comment_id: id, snippet: body.reaction });
        }
      }
      send(res, 200, { ok: true, comment: rows[0] });
      return;
    }

    if (req.method === "POST" && action === "report-comment") {
      const body = await readBody(req);
      const id = parseInt(body && body.id, 10);
      if (!id) {
        send(res, 400, { ok: false, error: "bad_id" });
        return;
      }
      const rows = await neonQuery(connString,
        "UPDATE reel_comments SET reports = reports + 1 WHERE id = $1 RETURNING id, reports",
        [id]);
      if (!rows[0]) {
        send(res, 404, { ok: false, error: "not_found" });
        return;
      }
      send(res, 200, { ok: true, id: rows[0].id, reports: Number(rows[0].reports) || 0 });
      return;
    }

    if (req.method === "POST" && action === "reported-comments") {
      const body = await readBody(req);
      if (!(await checkAdmin(req, res, body))) return;
      const rows = await neonQuery(connString,
        "SELECT id, video_key, name, text, created_at, reports FROM reel_comments WHERE reports > 0 ORDER BY reports DESC, id DESC LIMIT 200",
        []);
      send(res, 200, { ok: true, comments: rows });
      return;
    }

    if (req.method === "POST" && action === "clear-report") {
      const body = await readBody(req);
      if (!(await checkAdmin(req, res, body))) return;
      const id = parseInt(body.id, 10);
      if (!id) {
        send(res, 400, { ok: false, error: "bad_id" });
        return;
      }
      await neonQuery(connString,
        "UPDATE reel_comments SET reports = 0 WHERE id = $1", [id]);
      send(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && action === "pin-comment") {
      const body = await readBody(req);
      if (!(await checkAdmin(req, res, body))) return;
      const id = parseInt(body.id, 10);
      if (!id) {
        send(res, 400, { ok: false, error: "bad_id" });
        return;
      }
      const rows = await neonQuery(connString,
        "SELECT video_key FROM reel_comments WHERE id = $1", [id]);
      if (!rows[0]) {
        send(res, 404, { ok: false, error: "not_found" });
        return;
      }
      if (body.pinned) {
        await neonQuery(connString,
          "UPDATE reel_comments SET pinned = false WHERE video_key = $1", [rows[0].video_key]);
        await neonQuery(connString,
          "UPDATE reel_comments SET pinned = true WHERE id = $1", [id]);
      } else {
        await neonQuery(connString,
          "UPDATE reel_comments SET pinned = false WHERE id = $1", [id]);
      }
      send(res, 200, { ok: true, pinned: !!body.pinned });
      return;
    }

    if (req.method === "POST" && action === "delete-comment") {
      const body = await readBody(req);
      const id = parseInt(body && body.id, 10);
      if (!id) {
        send(res, 400, { ok: false, error: "bad_id" });
        return;
      }
      let isAdmin = false;
      if (body && typeof body.code === "string" && body.code) {
        const auth = await adminAuth.checkAdmin(req, body);
        isAdmin = auth.ok;
        if (!auth.ok && auth.status === 429) {
          send(res, 429, { ok: false, error: auth.error, retryAfterSec: auth.retryAfterSec || undefined });
          return;
        }
      }
      if (!isAdmin) {
        // own comment: the posting phone's device token must
        // match the stored hash
        const hash = tokenHash(body.token);
        if (!hash) {
          send(res, 401, { ok: false, error: "bad_code" });
          return;
        }
        const rows = await neonQuery(connString,
          "SELECT owner_hash FROM reel_comments WHERE id = $1", [id]);
        if (!rows[0] || !rows[0].owner_hash || rows[0].owner_hash !== hash) {
          send(res, 403, { ok: false, error: "not_owner" });
          return;
        }
      }
      await neonQuery(connString,
        "DELETE FROM reel_comments WHERE id = $1 OR parent_id = $1", [id]);
      send(res, 200, { ok: true });
      return;
    }


    // ---- sync 362 notifications (ghanti wali khabar) ----
    if (req.method === "POST" && action === "notifications") {
      const body = await readBody(req);
      const meN = await userByToken(connString, body);
      if (!meN) { send(res, 200, { ok: true, notifications: [], unread: 0 }); return; }
      const rows = await neonQuery(connString,
        "SELECT id, actor_id, actor_name, actor_avatar, type, video_key, comment_id, request_id, snippet, is_read, created_at FROM fg_notifications WHERE user_id = $1 ORDER BY id DESC LIMIT 50",
        [meN.id]);
      const unread = rows.filter((r) => !r.is_read).length;
      if (body.mark_read) {
        await neonQuery(connString,
          "UPDATE fg_notifications SET is_read = true WHERE user_id = $1 AND is_read = false", [meN.id]);
        send(res, 200, { ok: true, notifications: rows, unread: 0 });
        return;
      }
      send(res, 200, { ok: true, notifications: rows, unread });
      return;
    }

    // ---- sync 359 typing (teen dot wali patti) ----
    if (req.method === "POST" && action === "typing") {
      const body = await readBody(req);
      const hash = tokenHash(body && body.token);
      if (!hash) { send(res, 401, { ok: false, error: "bad_token" }); return; }
      let scope = "";
      if (body.kind === "comment") {
        if (!isGlobalKey(body.key)) { send(res, 400, { ok: false, error: "bad_key" }); return; }
        scope = "c:" + body.key;
      } else if (body.kind === "chat") {
        const meT = await userByToken(connString, body);
        const other = parseInt(body.with, 10);
        if (!meT || !other || !(await areFriends(connString, meT.id, other))) {
          send(res, 403, { ok: false, error: "not_friends" }); return;
        }
        scope = "f:" + Math.min(meT.id, other) + ":" + Math.max(meT.id, other);
      } else {
        send(res, 400, { ok: false, error: "bad_kind" }); return;
      }
      // purani rows saaf: 30 second se purana signal kisi kaam ka nahi
      await neonQuery(connString,
        "DELETE FROM fg_typing WHERE updated_at < now() - interval '30 seconds'", []);
      if (body.on === true) {
        // har keystroke par likhai na ho: 2 second se taaza row
        // waisi hi rehne do (client waise bhi 3s me ek bhejta hai)
        await neonQuery(connString,
          "INSERT INTO fg_typing (scope, who_hash, updated_at) VALUES ($1,$2,now()) " +
          "ON CONFLICT (scope, who_hash) DO UPDATE SET updated_at = now() " +
          "WHERE fg_typing.updated_at < now() - interval '2 seconds'",
          [scope, hash]);
      } else if (body.on === false) {
        await neonQuery(connString,
          "DELETE FROM fg_typing WHERE scope = $1 AND who_hash = $2", [scope, hash]);
      }
      const rows = await neonQuery(connString,
        "SELECT COUNT(*)::int AS c FROM fg_typing WHERE scope = $1 AND who_hash <> $2 " +
        "AND updated_at > now() - interval '7 seconds'", [scope, hash]);
      send(res, 200, { ok: true, typing: rows[0] ? rows[0].c : 0 });
      return;
    }

    // ---- sync 358 friendship actions ----
    if (req.method === "POST" && action.indexOf("friend-") === 0) {
      const body = await readBody(req);
      if (action === "friend-delete-me") {
        const me0 = await userByToken(connString, body);
        if (!me0) { send(res, 200, { ok: true, deleted: false }); return; }
        try { await neonQuery(connString, "DELETE FROM fg_notifications WHERE user_id = $1 OR actor_id = $1", [me0.id]); } catch (e) {}
        await neonQuery(connString, "DELETE FROM fg_messages WHERE from_user = $1 OR to_user = $1", [me0.id]);
        await neonQuery(connString, "DELETE FROM fg_friend_requests WHERE from_user = $1 OR to_user = $1", [me0.id]);
        await neonQuery(connString, "DELETE FROM fg_users WHERE id = $1", [me0.id]);
        send(res, 200, { ok: true, deleted: true });
        return;
      }
      // heartbeat/state/request register-or-refresh the profile;
      // the rest only need the token to identify the phone
      let me = null;
      if (action === "friend-heartbeat" || action === "friend-state" || action === "friend-request") {
        me = await upsertUser(connString, body);
        if (!me) { send(res, 400, { ok: false, error: "name_needed" }); return; }
      } else {
        me = await userByToken(connString, body);
        if (!me) { send(res, 401, { ok: false, error: "not_registered" }); return; }
        await neonQuery(connString, "UPDATE fg_users SET last_seen = now() WHERE id = $1", [me.id]);
      }
      if (action === "friend-heartbeat") {
        const inc = await neonQuery(connString,
          "SELECT COUNT(*)::int AS c FROM fg_friend_requests WHERE status = 'pending' AND to_user = $1", [me.id]);
        let notifCount = 0;
        try {
          const nc = await neonQuery(connString,
            "SELECT COUNT(*)::int AS c FROM fg_notifications WHERE user_id = $1 AND is_read = false", [me.id]);
          notifCount = nc[0] ? nc[0].c : 0;
        } catch (e) { notifCount = 0; }
        send(res, 200, { ok: true, me: pubUser(me), incoming_count: inc[0] ? inc[0].c : 0, notif_count: notifCount });
        return;
      }
      if (action === "friend-state") {
        send(res, 200, Object.assign({ ok: true, me: pubUser(me) }, await friendState(connString, me.id)));
        return;
      }
      if (action === "friend-request") {
        const to = parseInt(body.to, 10);
        if (!to || to === me.id) { send(res, 400, { ok: false, error: "bad_user" }); return; }
        const target = await neonQuery(connString, "SELECT id FROM fg_users WHERE id = $1", [to]);
        if (!target[0]) { send(res, 404, { ok: false, error: "not_found" }); return; }
        const pair = await neonQuery(connString,
          "SELECT id, from_user, status FROM fg_friend_requests WHERE (from_user = $1 AND to_user = $2) OR (from_user = $2 AND to_user = $1)",
          [me.id, to]);
        if (pair[0] && pair[0].status === "accepted") {
          send(res, 200, Object.assign({ ok: true, already: "friends" }, await friendState(connString, me.id)));
          return;
        }
        if (pair[0] && pair[0].from_user === to) {
          // saamne wale ne pehle bheja tha — ye accept hi hai
          await neonQuery(connString, "UPDATE fg_friend_requests SET status = 'accepted' WHERE id = $1", [pair[0].id]);
          await notify(connString, { user_id: to, actor_id: me.id, actor_name: me.name,
            actor_avatar: me.avatar_url, type: "friend_accept", request_id: pair[0].id });
          send(res, 200, Object.assign({ ok: true, accepted: true }, await friendState(connString, me.id)));
          return;
        }
        if (pair[0]) {
          send(res, 200, Object.assign({ ok: true, already: "sent" }, await friendState(connString, me.id)));
          return;
        }
        const pend = await neonQuery(connString,
          "SELECT COUNT(*)::int AS c FROM fg_friend_requests WHERE status = 'pending' AND from_user = $1", [me.id]);
        if (pend[0] && pend[0].c >= 20) { send(res, 429, { ok: false, error: "too_many_requests" }); return; }
        const ins = await neonQuery(connString,
          "INSERT INTO fg_friend_requests (from_user, to_user) VALUES ($1,$2) RETURNING id", [me.id, to]);
        await notify(connString, { user_id: to, actor_id: me.id, actor_name: me.name,
          actor_avatar: me.avatar_url, type: "friend_request",
          request_id: ins[0] ? ins[0].id : null });
        send(res, 200, Object.assign({ ok: true, sent: true }, await friendState(connString, me.id)));
        return;
      }
      if (action === "friend-respond") {
        const rid = parseInt(body.request_id, 10);
        if (!rid) { send(res, 400, { ok: false, error: "bad_id" }); return; }
        if (body.accept) {
          const rows = await neonQuery(connString,
            "UPDATE fg_friend_requests SET status = 'accepted' WHERE id = $1 AND to_user = $2 AND status = 'pending' RETURNING id, from_user",
            [rid, me.id]);
          if (!rows[0]) { send(res, 404, { ok: false, error: "not_found" }); return; }
          await notify(connString, { user_id: rows[0].from_user, actor_id: me.id,
            actor_name: me.name, actor_avatar: me.avatar_url, type: "friend_accept",
            request_id: rid });
        } else {
          await neonQuery(connString,
            "DELETE FROM fg_friend_requests WHERE id = $1 AND to_user = $2 AND status = 'pending'", [rid, me.id]);
        }
        send(res, 200, Object.assign({ ok: true }, await friendState(connString, me.id)));
        return;
      }
      if (action === "friend-cancel") {
        const rid = parseInt(body.request_id, 10);
        if (!rid) { send(res, 400, { ok: false, error: "bad_id" }); return; }
        await neonQuery(connString,
          "DELETE FROM fg_friend_requests WHERE id = $1 AND from_user = $2 AND status = 'pending'", [rid, me.id]);
        send(res, 200, Object.assign({ ok: true }, await friendState(connString, me.id)));
        return;
      }
      if (action === "friend-remove") {
        const other = parseInt(body.user_id, 10);
        if (!other) { send(res, 400, { ok: false, error: "bad_user" }); return; }
        await neonQuery(connString,
          "DELETE FROM fg_friend_requests WHERE status = 'accepted' AND ((from_user = $1 AND to_user = $2) OR (from_user = $2 AND to_user = $1))",
          [me.id, other]);
        send(res, 200, Object.assign({ ok: true }, await friendState(connString, me.id)));
        return;
      }
      if (action === "friend-messages") {
        const other = parseInt(body.with, 10);
        if (!other || !(await areFriends(connString, me.id, other))) {
          send(res, 403, { ok: false, error: "not_friends" }); return;
        }
        await neonQuery(connString,
          "UPDATE fg_messages SET read_at = now() WHERE from_user = $1 AND to_user = $2 AND read_at IS NULL",
          [other, me.id]);
        const rows = await neonQuery(connString,
          "SELECT id, from_user, to_user, text, created_at FROM fg_messages WHERE (from_user = $1 AND to_user = $2) OR (from_user = $2 AND to_user = $1) ORDER BY id DESC LIMIT 200",
          [me.id, other]);
        send(res, 200, { ok: true, messages: rows.reverse() });
        return;
      }
      if (action === "friend-send") {
        const to = parseInt(body.to, 10);
        const text = typeof body.text === "string" ? body.text.trim() : "";
        if (!to || text.length < 1 || text.length > 500) {
          send(res, 400, { ok: false, error: "bad_message" }); return;
        }
        if (!(await areFriends(connString, me.id, to))) {
          send(res, 403, { ok: false, error: "not_friends" }); return;
        }
        const recent = await neonQuery(connString,
          "SELECT COUNT(*)::int AS c FROM fg_messages WHERE from_user = $1 AND created_at > now() - interval '1 minute'", [me.id]);
        if (recent[0] && recent[0].c >= 30) { send(res, 429, { ok: false, error: "too_fast" }); return; }
        const rows = await neonQuery(connString,
          "INSERT INTO fg_messages (from_user, to_user, text) VALUES ($1,$2,$3) RETURNING id, from_user, to_user, text, created_at",
          [me.id, to, text]);
        await notify(connString, { user_id: to, actor_id: me.id, actor_name: me.name,
          actor_avatar: me.avatar_url, type: "message", snippet: text });
        send(res, 200, { ok: true, message: rows[0] || null });
        return;
      }
      send(res, 400, { ok: false, error: "bad_action" });
      return;
    }

    if (req.method === "POST" && action === "") {
      const body = await readBody(req);
      const url = typeof body.url === "string" ? body.url.trim() : "";
      const allowed = ["auto", "wide", "tall", "portrait", "square"];
      const size = allowed.indexOf(body.size) >= 0 ? body.size : "auto";
      // apna video: sirf Shiva ke apne Cloudinary ki video link
      const isOwnVideo =
        /^https:\/\/res\.cloudinary\.com\/xf1nw9oh\/video\/upload\/[A-Za-z0-9_\/.\-]+\.(mp4|webm|mov|m4v)$/i.test(url);
      // apna thumbnail: sirf apni photo link (/api/photo?id=)
      // ya video se bani auto photo — bahar ki photo link nahi
      let thumb = typeof body.thumb === "string" ? body.thumb.trim() : "";
      if (thumb && thumb !== "none" && !(
        /^\/api\/photo\?id=\d+$/.test(thumb) ||
        /^https:\/\/res\.cloudinary\.com\/xf1nw9oh\/video\/upload\/so_0,f_jpg\/[A-Za-z0-9_\/.\-]+\.jpg$/i.test(thumb)
      )) thumb = "";
      // Panel upload setting (Shiva, 2026-12-28): jo rasta
      // band hai wo server par bhi band rahe. Setting na mile
      // to purana kaam chalta rahe (sab on).
      const upRows = await neonQuery(connString,
        "SELECT skey, sval FROM shop_settings WHERE skey IN ('vid_upload_youtube','vid_upload_instagram','vid_upload_own','vid_upload_own_thumb','vid_upload_auto_thumb')",
        []).catch(function () { return []; });
      const upSet = {};
      upRows.forEach(function (r) { upSet[r.skey] = r.sval; });
      const isYoutube = url.indexOf("youtube.com") >= 0 || url.indexOf("youtu.be") >= 0;
      const isInstagram = url.indexOf("instagram.com") >= 0;
      if ((isOwnVideo && upSet.vid_upload_own === "0") ||
          (isYoutube && upSet.vid_upload_youtube === "0") ||
          (isInstagram && upSet.vid_upload_instagram === "0")) {
        send(res, 403, { ok: false, error: "upload_off", message: "This upload option is off." });
        return;
      }
      if (thumb && thumb !== "none" && upSet.vid_upload_own_thumb === "0") thumb = "";
      if (!thumb && upSet.vid_upload_auto_thumb === "0") thumb = "none";
      if (thumb === "none" && upSet.vid_upload_auto_thumb !== "0") thumb = "";
      const title = typeof body.title === "string"
        ? body.title.trim().slice(0, 180) : "";
      if (
        !url ||
        (!isOwnVideo &&
          url.indexOf("youtube.com") < 0 &&
          url.indexOf("youtu.be") < 0 &&
          url.indexOf("instagram.com") < 0)
      ) {
        send(res, 400, { ok: false, error: "bad_url" });
        return;
      }
      const hasCode =
        body && typeof body.code === "string" && body.code.length > 0;
      // apna video sirf malik (Secret Code) dal sakta hai —
      // Cloudinary usi ka hai, koi aur usme file na bhare
      if (isOwnVideo && !hasCode) {
        send(res, 401, { ok: false, error: "code_needed" });
        return;
      }
      if (hasCode) {
        // owner add — exactly as before, just marked pub=false
        if (!(await checkAdmin(req, res, body))) return;
        const rows = await neonQuery(
          connString,
          "INSERT INTO shared_reels (url, size, pub, thumb, title) VALUES ($1, $2, false, $3, $4) RETURNING id, url, size, pub, thumb, title, created_at",
          [url, size, thumb || null, title || null]
        );
        send(res, 200, { ok: true, reel: rows[0] || null, token: req._adminToken || undefined });
        return;
      }
      // public add (no code): anyone may add, it shows to everyone
      // at once — but the video must really embed, must not already
      // be on the list, and the public list has a generous cap.
      const yid = extractYouTubeId(url);
      if (yid && !(await checkEmbeddable(yid))) {
        send(res, 400, { ok: false, error: "not_embeddable" });
        return;
      }
      const existing = await neonQuery(
        connString,
        "SELECT id, url, size, pub, thumb, title, created_at FROM shared_reels ORDER BY id ASC",
        []
      );
      const dup = existing.find(
        (r) => r.url === url || (yid && extractYouTubeId(r.url) === yid)
      );
      if (dup) {
        send(res, 200, { ok: true, reel: dup, dup: true });
        return;
      }
      const pubCount = existing.filter((r) => r.pub).length;
      if (pubCount >= 5000) {
        send(res, 429, { ok: false, error: "list_full" });
        return;
      }
      const rows = await neonQuery(
        connString,
        "INSERT INTO shared_reels (url, size, pub, thumb, title) VALUES ($1, $2, true, $3, $4) RETURNING id, url, size, pub, thumb, title, created_at",
        [url, size, thumb || null, title || null]
      );
      send(res, 200, { ok: true, reel: rows[0] || null });
      return;
    }

    // ---- DELETE route (existing: remove a shared reel) ----
    if (req.method === "DELETE") {
      const body = await readBody(req);
      if (!(await checkAdmin(req, res, body))) return;
      const id = parseInt(body.id, 10);
      if (!id) {
        send(res, 400, { ok: false, error: "bad_id" });
        return;
      }
      await neonQuery(connString, "DELETE FROM shared_reels WHERE id = $1", [id]);
      send(res, 200, { ok: true });
      return;
    }

    send(res, 405, { ok: false, error: "method_not_allowed" });
  } catch (err) {
    send(res, 500, { ok: false, error: "server_error" });
  }
};
