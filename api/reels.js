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
function tokenHash(token) {
  if (typeof token !== "string" || token.length < 16 || token.length > 128) return "";
  return crypto.createHash("sha256").update(token).digest("hex");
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

function checkAdmin(req, res, body) {
  const adminCode = process.env.REELS_ADMIN_CODE || "";
  if (!adminCode) {
    send(res, 503, { ok: false, error: "not_configured" });
    return false;
  }
  if (!body || body.code !== adminCode) {
    send(res, 401, { ok: false, error: "bad_code" });
    return false;
  }
  return true;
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

    // ---- GET routes ----
    if (req.method === "GET" && action === "") {
      const rows = await neonQuery(
        connString,
        "SELECT id, url, size, pub, created_at FROM shared_reels ORDER BY id ASC",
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
        "SELECT id, name, text, created_at, parent_id, likes, pinned, photo_url, avatar_url, sticker, voice_url, voice_dur, edited, react_love, react_laugh, react_like, react_wow, reports FROM reel_comments WHERE video_key = $1 ORDER BY pinned DESC, id ASC LIMIT 500",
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
      send(res, 200, { ok: true });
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
          "SELECT id, parent_id FROM reel_comments WHERE id = $1 AND video_key = $2",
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
      const rows = await neonQuery(
        connString,
        "INSERT INTO reel_comments (video_key, name, text, parent_id, photo_url, avatar_url, owner_hash, sticker, voice_url, voice_dur) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id, name, text, created_at, parent_id, likes, pinned, photo_url, avatar_url, sticker, voice_url, voice_dur, edited, react_love, react_laugh, react_like, react_wow, reports",
        [body.key, name, text, parentId, photoUrl, avatarUrl, tokenHash(body.token) || null, sticker, voiceUrl, voice ? voice.dur : 0]
      );
      send(res, 200, { ok: true, comment: rows[0] || null });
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
      if (!checkAdmin(req, res, body)) return;
      const rows = await neonQuery(connString,
        "SELECT id, video_key, name, text, created_at, reports FROM reel_comments WHERE reports > 0 ORDER BY reports DESC, id DESC LIMIT 200",
        []);
      send(res, 200, { ok: true, comments: rows });
      return;
    }

    if (req.method === "POST" && action === "clear-report") {
      const body = await readBody(req);
      if (!checkAdmin(req, res, body)) return;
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
      if (!checkAdmin(req, res, body)) return;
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
      const adminCode = process.env.REELS_ADMIN_CODE || "";
      const isAdmin = !!adminCode && body.code === adminCode;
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

    if (req.method === "POST" && action === "") {
      const body = await readBody(req);
      const url = typeof body.url === "string" ? body.url.trim() : "";
      const allowed = ["auto", "wide", "tall", "portrait", "square"];
      const size = allowed.indexOf(body.size) >= 0 ? body.size : "auto";
      if (
        !url ||
        (url.indexOf("youtube.com") < 0 &&
          url.indexOf("youtu.be") < 0 &&
          url.indexOf("instagram.com") < 0)
      ) {
        send(res, 400, { ok: false, error: "bad_url" });
        return;
      }
      const hasCode =
        body && typeof body.code === "string" && body.code.length > 0;
      if (hasCode) {
        // owner add — exactly as before, just marked pub=false
        if (!checkAdmin(req, res, body)) return;
        const rows = await neonQuery(
          connString,
          "INSERT INTO shared_reels (url, size, pub) VALUES ($1, $2, false) RETURNING id, url, size, pub, created_at",
          [url, size]
        );
        send(res, 200, { ok: true, reel: rows[0] || null });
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
        "SELECT id, url, size, pub, created_at FROM shared_reels ORDER BY id ASC",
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
        "INSERT INTO shared_reels (url, size, pub) VALUES ($1, $2, true) RETURNING id, url, size, pub, created_at",
        [url, size]
      );
      send(res, 200, { ok: true, reel: rows[0] || null });
      return;
    }

    // ---- DELETE route (existing: remove a shared reel) ----
    if (req.method === "DELETE") {
      const body = await readBody(req);
      if (!checkAdmin(req, res, body)) return;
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
