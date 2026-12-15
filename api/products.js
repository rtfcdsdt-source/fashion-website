// api/products.js — User-added products for the Fashion Goals shop (Add Product).
// Storage: Neon Postgres over its raw HTTP /sql endpoint (no npm packages).
// Env: DATABASE_URL (or POSTGRES_URL / NEON_DATABASE_URL) + REELS_ADMIN_CODE.
// POST /api/products {code, name, price, photo} = add a product (admin only).
// GET /api/products = list all user products (public — the shop fetches this).
// POST /api/products?action=delete {code, id} = delete a product (admin only).

const { checkAdmin } = require("../lib/admin-auth");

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


// ---- Photo URL check for Add Product (security fix 2026-12-12) ----
// The old check only asked for an http(s) prefix, so a URL like
// https://x" onerror="alert(1) could break out of the <img src="...">
// attribute on the shop page. Now: http(s) only, a real dotted host,
// no quotes/spaces/angle brackets/backslashes, no event-handler
// payloads, and either an image extension or a known image-serving
// path/host. Legit URLs keep working: Meesho/Amazon image URLs
// (extensions), own /api/photo?id= links (no extension), and image
// CDNs that serve without an extension.
const PHOTO_HOSTS_NO_EXT = [
  "images.unsplash.com",
  "images.pexels.com",
  "cdn.pixabay.com",
  "i.imgur.com",
  "m.media-amazon.com",
  "images-na.ssl-images-amazon.com",
];
function isSafePhotoUrl(u) {
  if (typeof u !== "string") return false;
  if (/["'\s<>\\]/.test(u)) return false;
  if (/on\w+\s*=/i.test(u)) return false;
  const m = u.match(/^https?:\/\/([^\/:?#]+)(?::\d+)?(\/[^?#]*)?(\?[^#]*)?(#.*)?$/i);
  if (!m) return false;
  const host = m[1].toLowerCase();
  if (host.indexOf(".") === -1) return false;
  const path = (m[2] || "/").toLowerCase();
  if (/\.(jpe?g|png|webp|gif|avif|bmp|svg)$/.test(path)) return true;
  if (path === "/api/photo") return true;
  if (PHOTO_HOSTS_NO_EXT.indexOf(host) !== -1) return true;
  const parts = host.split(".");
  if (parts.length > 2 && parts.slice(-2).join(".") === "googleusercontent.com") return true;
  return false;
}

// ---- Language songs (Music categories, sync 280) ----
// Songs for the Music view's language categories live in the
// lang_songs table (NOT in the site file), so the lists can
// grow to lakhs without the page growing. GET is public and
// paginated; the seed action is a one-time bootstrap that
// only works while that language is still empty; later
// additions go through songs-add with the admin code.
const LANGS = ["english", "bhojpuri", "bengali", "tamil", "telugu", "nepali"];
const YTID_RE = /^[A-Za-z0-9_-]{11}$/;

// Growth batches live in a JSON file committed next to this
// function (grow-batches.json): { "<batchId>": { lang, songs } }.
// The songs-grow action below can only insert exactly those
// committed songs, and only once per batch — there is no way
// to push arbitrary songs through it.
let GROW_BATCHES = {};
try {
  GROW_BATCHES = require("./grow-batches.json") || {};
} catch (e) {
  GROW_BATCHES = {};
}

async function insertLangSongs(connString, lang, list) {
  const clean = [];
  (list || []).slice(0, 5000).forEach(function (s) {
    if (!s || !YTID_RE.test(s.id || "")) return;
    const title = String(s.title || "").slice(0, 300);
    if (!title) return;
    clean.push({ id: s.id, title: title, artist: String(s.artist || "").slice(0, 200) });
  });
  let added = 0;
  for (let i = 0; i < clean.length; i += 50) {
    const chunk = clean.slice(i, i + 50);
    const values = [];
    const params = [];
    chunk.forEach(function (s, j) {
      const b = j * 4;
      values.push("($" + (b + 1) + ",$" + (b + 2) + ",$" + (b + 3) + ",$" + (b + 4) + ")");
      params.push(lang, s.id, s.title, s.artist);
    });
    await neonQuery(
      connString,
      "INSERT INTO lang_songs (lang, ytid, title, artist) VALUES " + values.join(",") +
        " ON CONFLICT (lang, ytid) DO NOTHING",
      params
    );
    added += chunk.length;
  }
  return added;
}

// ---- HD Movies (sync 318) ----
// The hdplay4u movie catalog: har movie ke paas playdrive
// embed code hai jo website ke andar player chalata hai.
// List hd_movies table me rehti hai (site file me nahi);
// additions committed batches (hd-batches.json) se aate
// hain, har batch sirf ek baar lagta hai (hd_log).
let HD_BATCHES = {};
try {
  HD_BATCHES = require("./hd-batches.json") || {};
} catch (e) {
  HD_BATCHES = {};
}

async function insertHdMovies(connString, list) {
  const clean = [];
  (list || []).slice(0, 5000).forEach(function (s) {
    if (!s || !/^tt\d+$/.test(s.id || "")) return;
    const title = String(s.title || "").slice(0, 300);
    const code = String(s.code || "");
    if (!title || !/^[A-Za-z0-9_-]+$/.test(code)) return;
    clean.push({ id: s.id, title: title, poster: String(s.poster || "").slice(0, 300), code: code });
  });
  let added = 0;
  for (let i = 0; i < clean.length; i += 50) {
    const chunk = clean.slice(i, i + 50);
    const values = [];
    const params = [];
    chunk.forEach(function (s, j) {
      const b = j * 4;
      values.push("($" + (b + 1) + ",$" + (b + 2) + ",$" + (b + 3) + ",$" + (b + 4) + ")");
      params.push(s.id, s.title, s.poster, s.code);
    });
    await neonQuery(
      connString,
      "INSERT INTO hd_movies (imdb, title, poster, code) VALUES " + values.join(",") +
        " ON CONFLICT (imdb) DO NOTHING",
      params
    );
    added += chunk.length;
  }
  return added;
}

async function insertHdSeries(connString, list) {
  const clean = [];
  (list || []).slice(0, 5000).forEach(function (s) {
    if (!s || !/^tt\d+$/.test(s.id || "")) return;
    const title = String(s.title || "").slice(0, 300);
    if (!title) return;
    clean.push({ id: s.id, title: title, year: String(s.year || "").slice(0, 10), poster: String(s.poster || "").slice(0, 300) });
  });
  let added = 0;
  for (let i = 0; i < clean.length; i += 50) {
    const chunk = clean.slice(i, i + 50);
    const values = [];
    const params = [];
    chunk.forEach(function (s, j) {
      const b = j * 4;
      values.push("($" + (b + 1) + ",$" + (b + 2) + ",$" + (b + 3) + ",$" + (b + 4) + ")");
      params.push(s.id, s.title, s.year, s.poster);
    });
    await neonQuery(
      connString,
      "INSERT INTO hd_series (imdb, title, year, poster) VALUES " + values.join(",") +
        " ON CONFLICT (imdb) DO NOTHING",
      params
    );
    added += chunk.length;
  }
  return added;
}

// ---- Wild Explore videos (sync 287) ----
// The Wild Explore library moved out of the site file into
// the wild_videos table, so the page file stays light. GET
// returns the whole library grouped by channel code; growth
// goes through committed batches in wild-batches.json,
// applied once each via wild_grow_log (same pattern as the
// language songs above).
const WILD_CHANS = ["NG", "DI", "AP", "BE"];
let WILD_BATCHES = {};
try {
  WILD_BATCHES = require("./wild-batches.json") || {};
} catch (e) {
  WILD_BATCHES = {};
}

async function insertWildVideos(connString, list) {
  const clean = [];
  (list || []).slice(0, 5000).forEach(function (s) {
    if (!s || WILD_CHANS.indexOf(s.c) === -1 || !YTID_RE.test(s.id || "")) return;
    const title = String(s.t || "").slice(0, 300);
    if (!title) return;
    clean.push({ c: s.c, id: s.id, title: title });
  });
  let added = 0;
  for (let i = 0; i < clean.length; i += 50) {
    const chunk = clean.slice(i, i + 50);
    const values = [];
    const params = [];
    chunk.forEach(function (s, j) {
      const b = j * 3;
      values.push("($" + (b + 1) + ",$" + (b + 2) + ",$" + (b + 3) + ")");
      params.push(s.c, s.id, s.title);
    });
    await neonQuery(
      connString,
      "INSERT INTO wild_videos (chan, ytid, title) VALUES " + values.join(",") +
        " ON CONFLICT (chan, ytid) DO NOTHING",
      params
    );
    added += chunk.length;
  }
  return added;
}

// ---- Turkish Drama videos (sync 326) ----
// Shiva ka order (2026-12-07): Wild Explore jaisi hi ek aur
// category — Turkish dramas, SIRF Urdu dubbed ya Hindi dubbed,
// koi teesri bhasha nahi. Poore episodes hi chune gaye hain
// (20 min se 3 ghante), har ek oEmbed se embed-check kiya hua.
// GET poori library channel code ke hisaab se deta hai; growth
// turkish-batches.json ke committed batches se, turkish_grow_log
// se har batch sirf ek baar lagta hai (wild wala hi pattern).
const TURKISH_CHANS = ["TU", "U1", "T1", "HU", "TH"];
let TURKISH_BATCHES = {};
try {
  TURKISH_BATCHES = require("./turkish-batches.json") || {};
} catch (e) {
  TURKISH_BATCHES = {};
}

async function insertTurkishVideos(connString, list) {
  const clean = [];
  (list || []).slice(0, 5000).forEach(function (s) {
    if (!s || TURKISH_CHANS.indexOf(s.c) === -1 || !YTID_RE.test(s.id || "")) return;
    const title = String(s.t || "").slice(0, 300);
    if (!title) return;
    clean.push({ c: s.c, id: s.id, title: title });
  });
  let added = 0;
  for (let i = 0; i < clean.length; i += 50) {
    const chunk = clean.slice(i, i + 50);
    const values = [];
    const params = [];
    chunk.forEach(function (s, j) {
      const b = j * 3;
      values.push("($" + (b + 1) + ",$" + (b + 2) + ",$" + (b + 3) + ")");
      params.push(s.c, s.id, s.title);
    });
    await neonQuery(
      connString,
      "INSERT INTO turkish_videos (chan, ytid, title) VALUES " + values.join(",") +
        " ON CONFLICT (chan, ytid) DO NOTHING",
      params
    );
    added += chunk.length;
  }
  return added;
}

// ---- Cartoon episodes (sync 288) ----
// Same migration as Wild Explore: the 1,166 episodes live in
// the cartoon_videos table now, grouped by show code, in
// episode order. GET returns the whole library; growth goes
// through committed batches in cartoon-batches.json, applied
// once each via cartoon_grow_log.
const CARTOON_CODES = ["CB", "SB", "MR", "KB", "MP", "SH", "RU", "GB", "PP", "OG", "LS", "HB", "KS", "PM", "HG", "R21", "CHB", "BD"];
let CARTOON_BATCHES = {};
try {
  CARTOON_BATCHES = require("./cartoon-batches.json") || {};
} catch (e) {
  CARTOON_BATCHES = {};
}

async function insertCartoonVideos(connString, list) {
  const clean = [];
  (list || []).slice(0, 5000).forEach(function (s) {
    if (!s || CARTOON_CODES.indexOf(s.s) === -1 || !YTID_RE.test(s.id || "")) return;
    const title = String(s.t || "").slice(0, 300);
    if (!title) return;
    clean.push({ s: s.s, id: s.id, title: title });
  });
  let added = 0;
  for (let i = 0; i < clean.length; i += 50) {
    const chunk = clean.slice(i, i + 50);
    const values = [];
    const params = [];
    chunk.forEach(function (s, j) {
      const b = j * 3;
      values.push("($" + (b + 1) + ",$" + (b + 2) + ",$" + (b + 3) + ")");
      params.push(s.s, s.id, s.title);
    });
    await neonQuery(
      connString,
      "INSERT INTO cartoon_videos (show_code, ytid, title) VALUES " + values.join(",") +
        " ON CONFLICT (show_code, ytid) DO NOTHING",
      params
    );
    added += chunk.length;
  }
  return added;
}

// ---- Movies (sync 289) ----
// Same migration as Wild/Cartoon: the 2,847 films live in the
// movie_videos table now, grouped by genre code. Movie cards
// never carried titles in the file (ids only), so the table
// holds just (genre, ytid). GET returns the whole library;
// growth goes through committed batches in movie-batches.json,
// applied once each via movie_grow_log.
const MOVIE_CODES = ["H", "A", "C", "R", "T", "D", "S", "F"];
let MOVIE_BATCHES = {};
try {
  MOVIE_BATCHES = require("./movie-batches.json") || {};
} catch (e) {
  MOVIE_BATCHES = {};
}

async function insertMovieVideos(connString, list) {
  const clean = [];
  (list || []).slice(0, 5000).forEach(function (s) {
    if (!s || MOVIE_CODES.indexOf(s.g) === -1 || !YTID_RE.test(s.id || "")) return;
    clean.push({ g: s.g, id: s.id });
  });
  let added = 0;
  for (let i = 0; i < clean.length; i += 50) {
    const chunk = clean.slice(i, i + 50);
    const values = [];
    const params = [];
    chunk.forEach(function (s, j) {
      const b = j * 2;
      values.push("($" + (b + 1) + ",$" + (b + 2) + ")");
      params.push(s.g, s.id);
    });
    await neonQuery(
      connString,
      "INSERT INTO movie_videos (genre_code, ytid) VALUES " + values.join(",") +
        " ON CONFLICT (genre_code, ytid) DO NOTHING",
      params
    );
    added += chunk.length;
  }
  return added;
}

// ---- Gym (sync 290) ----
// Same migration: the 28,190 gym videos (10,233 tall reels +
// 17,957 wide) live in the gym_videos table, split by fit.
// GET returns both id lists; growth goes through committed
// batches in gym-batches.json, applied once each via
// gym_grow_log.
const GYM_FITS = ["tall", "wide"];
let GYM_BATCHES = {};
try {
  GYM_BATCHES = require("./gym-batches.json") || {};
} catch (e) {
  GYM_BATCHES = {};
}

async function insertGymVideos(connString, list) {
  const clean = [];
  (list || []).slice(0, 12000).forEach(function (s) {
    if (!s || GYM_FITS.indexOf(s.f) === -1 || !YTID_RE.test(s.id || "")) return;
    clean.push({ f: s.f, id: s.id });
  });
  let added = 0;
  for (let i = 0; i < clean.length; i += 50) {
    const chunk = clean.slice(i, i + 50);
    const values = [];
    const params = [];
    chunk.forEach(function (s, j) {
      const b = j * 2;
      values.push("($" + (b + 1) + ",$" + (b + 2) + ")");
      params.push(s.f, s.id);
    });
    await neonQuery(
      connString,
      "INSERT INTO gym_videos (fit, ytid) VALUES " + values.join(",") +
        " ON CONFLICT (fit, ytid) DO NOTHING",
      params
    );
    added += chunk.length;
  }
  return added;
}

// ---- Trailers (sync 291) ----
// Same migration: the 11,801 trailers (4,184 tall reels +
// 7,617 wide) live in the trailer_videos table, split by fit.
// GET returns both id lists; growth goes through committed
// batches in trailer-batches.json, applied once each via
// trailer_grow_log.
let TRAILER_BATCHES = {};
try {
  TRAILER_BATCHES = require("./trailer-batches.json") || {};
} catch (e) {
  TRAILER_BATCHES = {};
}

async function insertTrailerVideos(connString, list) {
  const clean = [];
  (list || []).slice(0, 12000).forEach(function (s) {
    if (!s || GYM_FITS.indexOf(s.f) === -1 || !YTID_RE.test(s.id || "")) return;
    clean.push({ f: s.f, id: s.id });
  });
  let added = 0;
  for (let i = 0; i < clean.length; i += 50) {
    const chunk = clean.slice(i, i + 50);
    const values = [];
    const params = [];
    chunk.forEach(function (s, j) {
      const b = j * 2;
      values.push("($" + (b + 1) + ",$" + (b + 2) + ")");
      params.push(s.f, s.id);
    });
    await neonQuery(
      connString,
      "INSERT INTO trailer_videos (fit, ytid) VALUES " + values.join(",") +
        " ON CONFLICT (fit, ytid) DO NOTHING",
      params
    );
    added += chunk.length;
  }
  return added;
}

// ---- All feed built-ins (sync 292) ----
// Same migration: the 2,375 built-in feed videos (714 + 663
// tall dance Shorts, 88 + 93 T-Series songs, 817 NCS tracks)
// live in the feed_videos table, split by pool. GET returns
// every pool; growth goes through committed batches in
// feed-batches.json, applied once each via feed_grow_log.
const FEED_POOLS = ["tall2", "tall", "tsd", "tsr", "ncs"];
let FEED_BATCHES = {};
try {
  FEED_BATCHES = require("./feed-batches.json") || {};
} catch (e) {
  FEED_BATCHES = {};
}

// Quality-prune batches (2026-12-13): committed lists of low-quality
// song ids to remove from lang_songs + the feed ncs pool, applied
// once each via quality_prune_log. Only committed ids can be removed.
let PRUNE_BATCHES = {};
try {
  PRUNE_BATCHES = require("./prune-batches.json") || {};
} catch (e) {
  PRUNE_BATCHES = {};
}

async function deleteByIds(connString, sqlHead, headParams, ids) {
  const clean = (ids || []).filter(function (id) { return YTID_RE.test(id || ""); });
  let removed = 0;
  for (let i = 0; i < clean.length; i += 50) {
    const chunk = clean.slice(i, i + 50);
    const marks = chunk.map(function (_, j) {
      return "$" + (headParams.length + j + 1);
    });
    const rows = await neonQuery(
      connString,
      sqlHead + " (" + marks.join(",") + ") RETURNING ytid",
      headParams.concat(chunk)
    );
    removed += rows.length;
  }
  return removed;
}

async function insertFeedVideos(connString, list) {
  const clean = [];
  (list || []).slice(0, 12000).forEach(function (s) {
    if (!s || FEED_POOLS.indexOf(s.p) === -1 || !YTID_RE.test(s.id || "")) return;
    clean.push({ p: s.p, id: s.id });
  });
  let added = 0;
  for (let i = 0; i < clean.length; i += 50) {
    const chunk = clean.slice(i, i + 50);
    const values = [];
    const params = [];
    chunk.forEach(function (s, j) {
      const b = j * 2;
      values.push("($" + (b + 1) + ",$" + (b + 2) + ")");
      params.push(s.p, s.id);
    });
    await neonQuery(
      connString,
      "INSERT INTO feed_videos (pool, ytid) VALUES " + values.join(",") +
        " ON CONFLICT (pool, ytid) DO NOTHING",
      params
    );
    added += chunk.length;
  }
  return added;
}

// ---- Hindi songs (sync 293) ----
// Same migration: the 674 built-in Hindi songs (the Music
// section's Hindi list, with titles and artist credits) live
// in the hindi_songs table. Order matters — the first 190
// are the tall reels, the rest wide — so GET returns them in
// insertion order and the client re-derives the fit. Growth
// goes through committed batches in hindi-batches.json,
// applied once each via hindi_grow_log.
let HINDI_BATCHES = {};
try {
  HINDI_BATCHES = require("./hindi-batches.json") || {};
} catch (e) {
  HINDI_BATCHES = {};
}

async function insertHindiSongs(connString, list) {
  const clean = [];
  (list || []).slice(0, 5000).forEach(function (s) {
    if (!s || !YTID_RE.test(s.id || "") || typeof s.t !== "string" || !s.t.trim()) return;
    clean.push({
      id: s.id,
      t: s.t.slice(0, 300),
      a: typeof s.a === "string" ? s.a.slice(0, 200) : "",
    });
  });
  let added = 0;
  for (let i = 0; i < clean.length; i += 50) {
    const chunk = clean.slice(i, i + 50);
    const values = [];
    const params = [];
    chunk.forEach(function (s, j) {
      const b = j * 3;
      values.push("($" + (b + 1) + ",$" + (b + 2) + ",$" + (b + 3) + ")");
      params.push(s.id, s.t, s.a);
    });
    await neonQuery(
      connString,
      "INSERT INTO hindi_songs (ytid, title, artist) VALUES " + values.join(",") +
        " ON CONFLICT (ytid) DO NOTHING",
      params
    );
    added += chunk.length;
  }
  return added;
}

// ---- Featured photos (sync 295) ----
// The 6 featured shop items (ITEMS) and their gallery
// photos (GALLERY) were base64-embedded in the page —
// ~774 KB of the file. Their bytes live in
// featured_photos (served as real images by /api/photo
// ?feat=<key>), their text in featured_items /
// featured_gallery. GET returns the page's exact ITEMS
// / GALLERY shape, with img fields as /api/photo URLs.
let FEATURED_BATCHES = {};
try {
  FEATURED_BATCHES = require("./featured-batches.json") || {};
} catch (e) {
  FEATURED_BATCHES = {};
}

async function insertFeatured(connString, batch) {
  const photos = batch.photos || {};
  const items = batch.items || [];
  const gallery = batch.gallery || {};
  let addedPhotos = 0;
  const keys = Object.keys(photos);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const uri = String(photos[k] || "");
    const m = uri.match(/^data:(image\/[a-z]+);base64,(.*)$/s);
    if (!m) continue;
    await neonQuery(
      connString,
      "INSERT INTO featured_photos (pkey, data, mime) VALUES ($1,$2,$3) ON CONFLICT (pkey) DO NOTHING",
      [k, m[2], m[1]]
    );
    addedPhotos++;
  }
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    await neonQuery(
      connString,
      "INSERT INTO featured_items (item_id, title, price, board, cat, img_key, alt, note, descr, seq) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (item_id) DO NOTHING",
      [String(it.id || ""), String(it.title || "").slice(0, 300), Number(it.price) || 0,
       String(it.board || "").slice(0, 40), String(it.cat || "").slice(0, 40),
       String(it.img || "").slice(0, 80), String(it.alt || "").slice(0, 300),
       String(it.note || "").slice(0, 300), String(it.desc || "").slice(0, 1000),
       Number(it.seq) || i]
    );
  }
  let addedGal = 0;
  const gids = Object.keys(gallery);
  for (let g = 0; g < gids.length; g++) {
    const arr = gallery[gids[g]] || [];
    for (let j = 0; j < arr.length; j++) {
      await neonQuery(
        connString,
        "INSERT INTO featured_gallery (item_id, seq, photo_key) VALUES ($1,$2,$3) ON CONFLICT (item_id, seq) DO NOTHING",
        [gids[g], j, String(arr[j]).slice(0, 80)]
      );
      addedGal++;
    }
  }
  return { photos: addedPhotos, gallery: addedGal };
}

// Same migration: the 215 Meesho hoodies that were baked
// into the site file live in the shop_products table now.
// GET returns them in the exact row shape the page has
// always used ([id, name, price, image, [colours]]), so the
// shop renders unchanged. Growth goes through committed
// batches in shop-batches.json, applied once each via
// shop_grow_log.
let SHOP_BATCHES = {};
try {
  SHOP_BATCHES = require("./shop-batches.json") || {};
} catch (e) {
  SHOP_BATCHES = {};
}

async function insertShopProducts(connString, list) {
  const clean = [];
  (list || []).slice(0, 5000).forEach(function (p) {
    if (!Array.isArray(p) || p.length < 4) return;
    const id = String(p[0] || "").trim();
    const name = String(p[1] || "").trim();
    const price = Number(p[2]);
    const img = String(p[3] || "").trim();
    if (!id || !name || !(price > 0) || !img) return;
    const colors = Array.isArray(p[4]) ? p[4].map(function (c) { return String(c).slice(0, 60); }) : [];
    clean.push({ id: id, name: name.slice(0, 300), price: price, img: img.slice(0, 500), colors: colors });
  });
  let added = 0;
  for (let i = 0; i < clean.length; i += 50) {
    const chunk = clean.slice(i, i + 50);
    const values = [];
    const params = [];
    chunk.forEach(function (s, j) {
      const b = j * 5;
      values.push("($" + (b + 1) + ",$" + (b + 2) + ",$" + (b + 3) + ",$" + (b + 4) + ",$" + (b + 5) + ")");
      params.push(s.id, s.name, s.price, s.img, JSON.stringify(s.colors));
    });
    await neonQuery(
      connString,
      "INSERT INTO shop_products (pid, name, price, img, colors) VALUES " + values.join(",") +
        " ON CONFLICT (pid) DO NOTHING",
      params
    );
    added += chunk.length;
  }
  return added;
}

module.exports = async (req, res) => {
  let action = "";
  try {
    const u = new URL(req.url, "http://localhost");
    action = u.searchParams.get("action") || "";
  } catch (e) { /* keep default */ }

  // ---- Geo (sync 371): dukaan sirf Bharat me, bahar sab kuch
  // dukaan ke alava. Desh Vercel ke header se; pata na lage to
  // Bharat wala haal (dukaan dikhegi), taaki asli graahak ko
  // nuksaan na ho. Database ki zaroorat nahi, isliye sabse pehle.
  if (req.method === "GET" && action === "geo") {
    const h = req.headers || {};
    const country = String(h["x-vercel-ip-country"] || h["cf-ipcountry"] || "").toUpperCase();
    send(res, 200, { ok: true, country: country, india: country === "" || country === "IN" });
    return;
  }

  const connString = getConnString();
  if (!connString) {
    send(res, 503, { ok: false, error: "not_configured" });
    return;
  }

  try {
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS user_products (id SERIAL PRIMARY KEY, name TEXT NOT NULL, price INT NOT NULL, photo TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS lang_songs (seq SERIAL PRIMARY KEY, lang TEXT NOT NULL, ytid TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL DEFAULT '', UNIQUE (lang, ytid))",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS wild_videos (seq SERIAL PRIMARY KEY, chan TEXT NOT NULL, ytid TEXT NOT NULL, title TEXT NOT NULL, UNIQUE (chan, ytid))",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS cartoon_videos (seq SERIAL PRIMARY KEY, show_code TEXT NOT NULL, ytid TEXT NOT NULL, title TEXT NOT NULL, UNIQUE (show_code, ytid))",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS movie_videos (seq SERIAL PRIMARY KEY, genre_code TEXT NOT NULL, ytid TEXT NOT NULL, UNIQUE (genre_code, ytid))",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS gym_videos (seq SERIAL PRIMARY KEY, fit TEXT NOT NULL, ytid TEXT NOT NULL, UNIQUE (fit, ytid))",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS trailer_videos (seq SERIAL PRIMARY KEY, fit TEXT NOT NULL, ytid TEXT NOT NULL, UNIQUE (fit, ytid))",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS feed_videos (seq SERIAL PRIMARY KEY, pool TEXT NOT NULL, ytid TEXT NOT NULL, UNIQUE (pool, ytid))",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS hindi_songs (seq SERIAL PRIMARY KEY, ytid TEXT NOT NULL UNIQUE, title TEXT NOT NULL, artist TEXT NOT NULL DEFAULT '')",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS shop_products (seq SERIAL PRIMARY KEY, pid TEXT NOT NULL UNIQUE, name TEXT NOT NULL, price INT NOT NULL, img TEXT NOT NULL, colors TEXT NOT NULL DEFAULT '[]')",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS featured_photos (pkey TEXT PRIMARY KEY, data TEXT NOT NULL, mime TEXT NOT NULL DEFAULT 'image/jpeg')",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS featured_items (item_id TEXT PRIMARY KEY, title TEXT NOT NULL, price INT NOT NULL DEFAULT 0, board TEXT NOT NULL DEFAULT '', cat TEXT NOT NULL DEFAULT '', img_key TEXT NOT NULL DEFAULT '', alt TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '', descr TEXT NOT NULL DEFAULT '', seq INT NOT NULL DEFAULT 0)",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS featured_gallery (item_id TEXT NOT NULL, seq INT NOT NULL, photo_key TEXT NOT NULL, PRIMARY KEY (item_id, seq))",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS hd_movies (seq SERIAL PRIMARY KEY, imdb TEXT NOT NULL UNIQUE, title TEXT NOT NULL, poster TEXT NOT NULL DEFAULT '', code TEXT NOT NULL)",
      []
    );
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS hd_series (seq SERIAL PRIMARY KEY, imdb TEXT NOT NULL UNIQUE, title TEXT NOT NULL, year TEXT NOT NULL DEFAULT '', poster TEXT NOT NULL DEFAULT '')",
      []
    );

    // ---- Language songs: list (public, paginated) ----
    if (req.method === "GET" && action === "songs") {
      const u2 = new URL(req.url, "http://localhost");
      const lang = (u2.searchParams.get("lang") || "").toLowerCase();
      if (LANGS.indexOf(lang) === -1) {
        send(res, 400, { ok: false, error: "bad_lang" });
        return;
      }
      let offset = parseInt(u2.searchParams.get("offset") || "0", 10);
      if (!(offset >= 0)) offset = 0;
      let limit = parseInt(u2.searchParams.get("limit") || "120", 10);
      if (!(limit >= 1)) limit = 120;
      if (limit > 200) limit = 200;
      const countRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM lang_songs WHERE lang = $1",
        [lang]
      );
      const total = countRows.length ? countRows[0].n : 0;
      const rows = await neonQuery(
        connString,
        "SELECT ytid, title, artist FROM lang_songs WHERE lang = $1 ORDER BY seq ASC LIMIT $2 OFFSET $3",
        [lang, limit, offset]
      );
      send(res, 200, {
        ok: true,
        total: total,
        songs: rows.map(function (r) {
          return { id: r.ytid, title: r.title, artist: r.artist };
        }),
      });
      return;
    }

    // ---- ALL-MIX (sync 323): the whole site's YouTube videos as
    // one seeded river for the All section. Every table contributes
    // its ids; the seed fixes the shuffle for one visit so pages
    // never repeat, and a fresh seed reshuffles on the next visit.
    // HD movies/series are NOT here — their player is a different
    // one (playdrive), they keep their own HD Movies section. ----
    if (req.method === "GET" && action === "allmix") {
      const u2 = new URL(req.url, "http://localhost");
      let seed = parseInt(u2.searchParams.get("seed") || "1", 10);
      if (!(seed >= 0)) seed = 1;
      let offset = parseInt(u2.searchParams.get("offset") || "0", 10);
      if (!(offset >= 0)) offset = 0;
      let limit = parseInt(u2.searchParams.get("limit") || "150", 10);
      if (!(limit >= 1)) limit = 150;
      if (limit > 200) limit = 200;
      const UNION =
        "SELECT ytid, '' AS title, CASE WHEN pool = 'tsd' THEN 'wide' ELSE 'tall' END AS fit, 'feed' AS kind FROM feed_videos " +
        "UNION ALL SELECT ytid, '', 'wide', 'movie' FROM movie_videos " +
        "UNION ALL SELECT ytid, title, 'wide', 'cartoon' FROM cartoon_videos " +
        "UNION ALL SELECT ytid, title, 'wide', 'wild' FROM wild_videos " +
        "UNION ALL SELECT ytid, '', fit, 'gym' FROM gym_videos " +
        "UNION ALL SELECT ytid, '', fit, 'trailer' FROM trailer_videos " +
        "UNION ALL SELECT ytid, title, CASE WHEN seq <= (SELECT MIN(seq) + 189 FROM hindi_songs) THEN 'tall' ELSE 'wide' END, 'hindi' FROM hindi_songs " +
        "UNION ALL SELECT ytid, title, 'wide', 'lang' FROM lang_songs";
      const countRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM (SELECT ytid FROM (" + UNION + ") u GROUP BY ytid) g",
        []
      );
      const total = countRows.length ? countRows[0].n : 0;
      const rows = await neonQuery(
        connString,
        "SELECT ytid, MAX(title) AS title, MAX(fit) AS fit, MAX(kind) AS kind FROM (" + UNION + ") u GROUP BY ytid ORDER BY md5($1 || ':' || ytid) LIMIT $2 OFFSET $3",
        [String(seed), limit, offset]
      );
      send(res, 200, {
        ok: true,
        total: total,
        items: rows.map(function (r) {
          return { id: r.ytid, t: r.title, f: r.fit, k: r.kind };
        }),
      });
      return;
    }

    // ---- Language songs: apply a committed growth batch (once per batch) ----
    if (action === "songs-grow") {
      const u3 = new URL(req.url, "http://localhost");
      let batchId = u3.searchParams.get("batch") || "";
      if (req.method === "POST") {
        const body = await readBody(req);
        if (body && typeof body.batch === "string") batchId = body.batch;
      }
      const batch = GROW_BATCHES[batchId];
      if (!batch || LANGS.indexOf(batch.lang) === -1 || !Array.isArray(batch.songs)) {
        send(res, 404, { ok: false, error: "unknown_batch" });
        return;
      }
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS lang_grow_log (batch TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
        []
      );
      const done = await neonQuery(
        connString,
        "SELECT batch FROM lang_grow_log WHERE batch = $1",
        [batchId]
      );
      if (done.length) {
        send(res, 200, { ok: true, already: true, batch: batchId });
        return;
      }
      const added = await insertLangSongs(connString, batch.lang, batch.songs);
      await neonQuery(
        connString,
        "INSERT INTO lang_grow_log (batch) VALUES ($1) ON CONFLICT (batch) DO NOTHING",
        [batchId]
      );
      const countRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM lang_songs WHERE lang = $1",
        [batch.lang]
      );
      send(res, 200, {
        ok: true,
        batch: batchId,
        lang: batch.lang,
        added: added,
        total: countRows.length ? countRows[0].n : 0,
      });
      return;
    }

    // ---- HD Movies: poori list (public) ----
    if (req.method === "GET" && action === "hd") {
      const rows = await neonQuery(
        connString,
        "SELECT imdb, title, poster, code FROM hd_movies ORDER BY seq",
        []
      );
      const srows = await neonQuery(
        connString,
        "SELECT imdb, title, year, poster FROM hd_series ORDER BY title",
        []
      );
      send(res, 200, {
        ok: true,
        total: rows.length,
        movies: rows.map(function (r) {
          return { id: r.imdb, title: r.title, poster: r.poster, code: r.code };
        }),
        series: srows.map(function (r) {
          return { id: r.imdb, title: r.title, year: r.year, poster: r.poster };
        }),
      });
      return;
    }

    // ---- HD Movies: committed batch apply (sirf ek baar) ----
    if (action === "hd-grow") {
      const u4 = new URL(req.url, "http://localhost");
      let batchId = u4.searchParams.get("batch") || "";
      if (req.method === "POST") {
        const body = await readBody(req);
        if (body && typeof body.batch === "string") batchId = body.batch;
      }
      const batch = HD_BATCHES[batchId];
      if (!batch || (!Array.isArray(batch.movies) && !Array.isArray(batch.series))) {
        send(res, 404, { ok: false, error: "unknown_batch" });
        return;
      }
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS hd_log (batch TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
        []
      );
      const done = await neonQuery(
        connString,
        "SELECT batch FROM hd_log WHERE batch = $1",
        [batchId]
      );
      if (done.length) {
        send(res, 200, { ok: true, already: true, batch: batchId });
        return;
      }
      let added = 0;
      if (Array.isArray(batch.movies)) added += await insertHdMovies(connString, batch.movies);
      if (Array.isArray(batch.series)) added += await insertHdSeries(connString, batch.series);
      await neonQuery(
        connString,
        "INSERT INTO hd_log (batch) VALUES ($1) ON CONFLICT (batch) DO NOTHING",
        [batchId]
      );
      const countRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM hd_movies",
        []
      );
      const sCountRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM hd_series",
        []
      );
      send(res, 200, {
        ok: true,
        batch: batchId,
        added: added,
        total: countRows.length ? countRows[0].n : 0,
        seriesTotal: sCountRows.length ? sCountRows[0].n : 0,
      });
      return;
    }

    // ---- Wild Explore: whole library (public) ----
    // ---- SAB LIBRARIES EK SAATH (sync 300): reels view ki
    // saari libraries ek hi call me — 7 alag calls ki jagah
    // ek, taaki sab data ek saath aaye aur feed ek hi baar
    // bane. Har section ka shape uske apne GET jaisa hi hai.
    // Sync 301: do packet — part=core (All + Hindi gaane,
    // chhota ~84 KB, sabse pehle) aur part=rest (baaki
    // categories); part na ho to sab kuch ek saath. Saari
    // queries ab EK SAATH (parallel) chalti hain, ek ke
    // baad ek nahi — server ka samay bhi kam lagta hai.
    if (req.method === "GET" && action === "all") {
      const part = new URL(req.url, "http://localhost").searchParams.get("part") || "";
      // Sync 303: phone-save version check — sirf saat
      // tables ki ginti se bana chhota sa stamp. Client
      // pehle yehi poochhta hai (kuch hi bytes); stamp
      // waisa ka waisa ho to phone me save data hi chal
      // jata hai, poora data dobara nahi aata. Koi bhi
      // library badle (judna/ghatna) to stamp badal jata
      // hai aur client naya data le aata hai.
      if (part === "ver") {
        const vc = await Promise.all([
          neonQuery(connString, "SELECT COUNT(*)::int AS n FROM wild_videos", []),
          neonQuery(connString, "SELECT COUNT(*)::int AS n FROM cartoon_videos", []),
          neonQuery(connString, "SELECT COUNT(*)::int AS n FROM movie_videos", []),
          neonQuery(connString, "SELECT COUNT(*)::int AS n FROM gym_videos", []),
          neonQuery(connString, "SELECT COUNT(*)::int AS n FROM trailer_videos", []),
          neonQuery(connString, "SELECT COUNT(*)::int AS n FROM feed_videos", []),
          neonQuery(connString, "SELECT COUNT(*)::int AS n FROM hindi_songs", []),
        ]);
        send(res, 200, {
          ok: true,
          ver: "v1-" + vc.map(function (r) { return r.length ? r[0].n : 0; }).join("."),
        });
        return;
      }
      const wantCore = part === "" || part === "core";
      const wantRest = part === "" || part === "rest";
      const none = Promise.resolve(null);
      const qr = await Promise.all([
        wantRest ? neonQuery(connString, "SELECT chan, ytid, title FROM wild_videos ORDER BY seq ASC", []) : none,
        wantRest ? neonQuery(connString, "SELECT show_code, ytid, title FROM cartoon_videos ORDER BY seq ASC", []) : none,
        wantRest ? neonQuery(connString, "SELECT genre_code, ytid FROM movie_videos ORDER BY seq ASC", []) : none,
        wantRest ? neonQuery(connString, "SELECT fit, ytid FROM gym_videos ORDER BY seq ASC", []) : none,
        wantRest ? neonQuery(connString, "SELECT fit, ytid FROM trailer_videos ORDER BY seq ASC", []) : none,
        wantCore ? neonQuery(connString, "SELECT pool, ytid FROM feed_videos ORDER BY seq ASC", []) : none,
        wantCore ? neonQuery(connString, "SELECT ytid, title, artist FROM hindi_songs ORDER BY seq ASC", []) : none,
      ]);
      const bundle = { ok: true };
      if (qr[0]) {
        const channels = {};
        WILD_CHANS.forEach(function (c) { channels[c] = []; });
        qr[0].forEach(function (r) {
          if (channels[r.chan]) channels[r.chan].push({ id: r.ytid, title: r.title });
        });
        bundle.wild = { ok: true, total: qr[0].length, channels: channels };
      }
      if (qr[1]) {
        const shows = {};
        CARTOON_CODES.forEach(function (c) { shows[c] = []; });
        qr[1].forEach(function (r) {
          if (shows[r.show_code]) shows[r.show_code].push({ id: r.ytid, title: r.title });
        });
        bundle.cartoon = { ok: true, total: qr[1].length, shows: shows };
      }
      if (qr[2]) {
        const genres = {};
        MOVIE_CODES.forEach(function (c) { genres[c] = []; });
        qr[2].forEach(function (r) {
          if (genres[r.genre_code]) genres[r.genre_code].push(r.ytid);
        });
        bundle.movies = { ok: true, total: qr[2].length, genres: genres };
      }
      if (qr[3]) {
        const gymOut = { tall: [], wide: [] };
        qr[3].forEach(function (r) {
          if (gymOut[r.fit]) gymOut[r.fit].push(r.ytid);
        });
        bundle.gym = { ok: true, total: qr[3].length, tall: gymOut.tall, wide: gymOut.wide };
      }
      if (qr[4]) {
        const trailerOut = { tall: [], wide: [] };
        qr[4].forEach(function (r) {
          if (trailerOut[r.fit]) trailerOut[r.fit].push(r.ytid);
        });
        bundle.trailers = { ok: true, total: qr[4].length, tall: trailerOut.tall, wide: trailerOut.wide };
      }
      if (qr[5]) {
        const feedOut = { tall2: [], tall: [], tsd: [], tsr: [], ncs: [] };
        qr[5].forEach(function (r) {
          if (feedOut[r.pool]) feedOut[r.pool].push(r.ytid);
        });
        bundle.feed = { ok: true, total: qr[5].length, pools: feedOut };
      }
      if (qr[6]) {
        bundle.hindi = {
          ok: true,
          total: qr[6].length,
          songs: qr[6].map(function (r) {
            return { id: r.ytid, title: r.title, artist: r.artist };
          }),
        };
      }
      send(res, 200, bundle);
      return;
    }

    if (req.method === "GET" && action === "wild") {
      const rows = await neonQuery(
        connString,
        "SELECT chan, ytid, title FROM wild_videos ORDER BY seq ASC",
        []
      );
      const channels = {};
      WILD_CHANS.forEach(function (c) { channels[c] = []; });
      rows.forEach(function (r) {
        if (channels[r.chan]) channels[r.chan].push({ id: r.ytid, title: r.title });
      });
      send(res, 200, { ok: true, total: rows.length, channels: channels });
      return;
    }

    // ---- Wild Explore: apply a committed batch (once per batch) ----
    if (action === "wild-grow") {
      const u4 = new URL(req.url, "http://localhost");
      let batchId = u4.searchParams.get("batch") || "";
      if (req.method === "POST") {
        const body = await readBody(req);
        if (body && typeof body.batch === "string") batchId = body.batch;
      }
      const batch = WILD_BATCHES[batchId];
      if (!Array.isArray(batch)) {
        send(res, 404, { ok: false, error: "unknown_batch" });
        return;
      }
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS wild_grow_log (batch TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
        []
      );
      const done = await neonQuery(
        connString,
        "SELECT batch FROM wild_grow_log WHERE batch = $1",
        [batchId]
      );
      if (done.length) {
        send(res, 200, { ok: true, already: true, batch: batchId });
        return;
      }
      const added = await insertWildVideos(connString, batch);
      await neonQuery(
        connString,
        "INSERT INTO wild_grow_log (batch) VALUES ($1) ON CONFLICT (batch) DO NOTHING",
        [batchId]
      );
      const countRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM wild_videos",
        []
      );
      send(res, 200, {
        ok: true,
        batch: batchId,
        added: added,
        total: countRows.length ? countRows[0].n : 0,
      });
      return;
    }

    // ---- Turkish Drama: whole library (public) ----
    if (req.method === "GET" && action === "turkish") {
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS turkish_videos (seq SERIAL PRIMARY KEY, chan TEXT NOT NULL, ytid TEXT NOT NULL, title TEXT NOT NULL, UNIQUE (chan, ytid))",
        []
      );
      const rows = await neonQuery(
        connString,
        "SELECT chan, ytid, title FROM turkish_videos ORDER BY seq ASC",
        []
      );
      const channels = {};
      TURKISH_CHANS.forEach(function (c) { channels[c] = []; });
      rows.forEach(function (r) {
        if (channels[r.chan]) channels[r.chan].push({ id: r.ytid, title: r.title });
      });
      send(res, 200, { ok: true, total: rows.length, channels: channels });
      return;
    }

    // ---- Turkish Drama: apply a committed batch (once per batch) ----
    if (action === "turkish-grow") {
      const u5 = new URL(req.url, "http://localhost");
      let batchId = u5.searchParams.get("batch") || "";
      if (req.method === "POST") {
        const body = await readBody(req);
        if (body && typeof body.batch === "string") batchId = body.batch;
      }
      const batch = TURKISH_BATCHES[batchId];
      if (!Array.isArray(batch)) {
        send(res, 404, { ok: false, error: "unknown_batch" });
        return;
      }
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS turkish_videos (seq SERIAL PRIMARY KEY, chan TEXT NOT NULL, ytid TEXT NOT NULL, title TEXT NOT NULL, UNIQUE (chan, ytid))",
        []
      );
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS turkish_grow_log (batch TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
        []
      );
      const done = await neonQuery(
        connString,
        "SELECT batch FROM turkish_grow_log WHERE batch = $1",
        [batchId]
      );
      if (done.length) {
        send(res, 200, { ok: true, already: true, batch: batchId });
        return;
      }
      const added = await insertTurkishVideos(connString, batch);
      await neonQuery(
        connString,
        "INSERT INTO turkish_grow_log (batch) VALUES ($1) ON CONFLICT (batch) DO NOTHING",
        [batchId]
      );
      const countRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM turkish_videos",
        []
      );
      send(res, 200, {
        ok: true,
        batch: batchId,
        added: added,
        total: countRows.length ? countRows[0].n : 0,
      });
      return;
    }

    // ---- Cartoons: whole library (public) ----
    if (req.method === "GET" && action === "cartoon") {
      const rows = await neonQuery(
        connString,
        "SELECT show_code, ytid, title FROM cartoon_videos ORDER BY seq ASC",
        []
      );
      const shows = {};
      CARTOON_CODES.forEach(function (c) { shows[c] = []; });
      rows.forEach(function (r) {
        if (shows[r.show_code]) shows[r.show_code].push({ id: r.ytid, title: r.title });
      });
      send(res, 200, { ok: true, total: rows.length, shows: shows });
      return;
    }

    // ---- Cartoons: apply a committed batch (once per batch) ----
    if (action === "cartoon-grow") {
      const u5 = new URL(req.url, "http://localhost");
      let batchId = u5.searchParams.get("batch") || "";
      if (req.method === "POST") {
        const body = await readBody(req);
        if (body && typeof body.batch === "string") batchId = body.batch;
      }
      const batch = CARTOON_BATCHES[batchId];
      if (!Array.isArray(batch)) {
        send(res, 404, { ok: false, error: "unknown_batch" });
        return;
      }
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS cartoon_grow_log (batch TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
        []
      );
      const done = await neonQuery(
        connString,
        "SELECT batch FROM cartoon_grow_log WHERE batch = $1",
        [batchId]
      );
      if (done.length) {
        send(res, 200, { ok: true, already: true, batch: batchId });
        return;
      }
      const added = await insertCartoonVideos(connString, batch);
      await neonQuery(
        connString,
        "INSERT INTO cartoon_grow_log (batch) VALUES ($1) ON CONFLICT (batch) DO NOTHING",
        [batchId]
      );
      const countRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM cartoon_videos",
        []
      );
      send(res, 200, {
        ok: true,
        batch: batchId,
        added: added,
        total: countRows.length ? countRows[0].n : 0,
      });
      return;
    }

    // ---- Movies: whole library (public) ----
    if (req.method === "GET" && action === "movies") {
      const rows = await neonQuery(
        connString,
        "SELECT genre_code, ytid FROM movie_videos ORDER BY seq ASC",
        []
      );
      const genres = {};
      MOVIE_CODES.forEach(function (c) { genres[c] = []; });
      rows.forEach(function (r) {
        if (genres[r.genre_code]) genres[r.genre_code].push(r.ytid);
      });
      send(res, 200, { ok: true, total: rows.length, genres: genres });
      return;
    }

    // ---- Movies: apply a committed batch (once per batch) ----
    if (action === "movies-grow") {
      const u6 = new URL(req.url, "http://localhost");
      let batchId = u6.searchParams.get("batch") || "";
      if (req.method === "POST") {
        const body = await readBody(req);
        if (body && typeof body.batch === "string") batchId = body.batch;
      }
      const batch = MOVIE_BATCHES[batchId];
      if (!Array.isArray(batch)) {
        send(res, 404, { ok: false, error: "unknown_batch" });
        return;
      }
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS movie_grow_log (batch TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
        []
      );
      const done = await neonQuery(
        connString,
        "SELECT batch FROM movie_grow_log WHERE batch = $1",
        [batchId]
      );
      if (done.length) {
        send(res, 200, { ok: true, already: true, batch: batchId });
        return;
      }
      const added = await insertMovieVideos(connString, batch);
      await neonQuery(
        connString,
        "INSERT INTO movie_grow_log (batch) VALUES ($1) ON CONFLICT (batch) DO NOTHING",
        [batchId]
      );
      const countRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM movie_videos",
        []
      );
      send(res, 200, {
        ok: true,
        batch: batchId,
        added: added,
        total: countRows.length ? countRows[0].n : 0,
      });
      return;
    }

    // ---- Gym: whole library (public) ----
    if (req.method === "GET" && action === "gym") {
      const rows = await neonQuery(
        connString,
        "SELECT fit, ytid FROM gym_videos ORDER BY seq ASC",
        []
      );
      const out = { tall: [], wide: [] };
      rows.forEach(function (r) {
        if (out[r.fit]) out[r.fit].push(r.ytid);
      });
      send(res, 200, { ok: true, total: rows.length, tall: out.tall, wide: out.wide });
      return;
    }

    // ---- Gym: apply a committed batch (once per batch) ----
    if (action === "gym-grow") {
      const u7 = new URL(req.url, "http://localhost");
      let batchId = u7.searchParams.get("batch") || "";
      if (req.method === "POST") {
        const body = await readBody(req);
        if (body && typeof body.batch === "string") batchId = body.batch;
      }
      const batch = GYM_BATCHES[batchId];
      if (!Array.isArray(batch)) {
        send(res, 404, { ok: false, error: "unknown_batch" });
        return;
      }
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS gym_grow_log (batch TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
        []
      );
      const done = await neonQuery(
        connString,
        "SELECT batch FROM gym_grow_log WHERE batch = $1",
        [batchId]
      );
      if (done.length) {
        send(res, 200, { ok: true, already: true, batch: batchId });
        return;
      }
      const added = await insertGymVideos(connString, batch);
      await neonQuery(
        connString,
        "INSERT INTO gym_grow_log (batch) VALUES ($1) ON CONFLICT (batch) DO NOTHING",
        [batchId]
      );
      const countRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM gym_videos",
        []
      );
      send(res, 200, {
        ok: true,
        batch: batchId,
        added: added,
        total: countRows.length ? countRows[0].n : 0,
      });
      return;
    }

    // ---- Trailers: whole library (public) ----
    if (req.method === "GET" && action === "trailers") {
      const rows = await neonQuery(
        connString,
        "SELECT fit, ytid FROM trailer_videos ORDER BY seq ASC",
        []
      );
      const out = { tall: [], wide: [] };
      rows.forEach(function (r) {
        if (out[r.fit]) out[r.fit].push(r.ytid);
      });
      send(res, 200, { ok: true, total: rows.length, tall: out.tall, wide: out.wide });
      return;
    }

    // ---- Trailers: apply a committed batch (once per batch) ----
    if (action === "trailers-grow") {
      const u8 = new URL(req.url, "http://localhost");
      let batchId = u8.searchParams.get("batch") || "";
      if (req.method === "POST") {
        const body = await readBody(req);
        if (body && typeof body.batch === "string") batchId = body.batch;
      }
      const batch = TRAILER_BATCHES[batchId];
      if (!Array.isArray(batch)) {
        send(res, 404, { ok: false, error: "unknown_batch" });
        return;
      }
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS trailer_grow_log (batch TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
        []
      );
      const done = await neonQuery(
        connString,
        "SELECT batch FROM trailer_grow_log WHERE batch = $1",
        [batchId]
      );
      if (done.length) {
        send(res, 200, { ok: true, already: true, batch: batchId });
        return;
      }
      const added = await insertTrailerVideos(connString, batch);
      await neonQuery(
        connString,
        "INSERT INTO trailer_grow_log (batch) VALUES ($1) ON CONFLICT (batch) DO NOTHING",
        [batchId]
      );
      const countRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM trailer_videos",
        []
      );
      send(res, 200, {
        ok: true,
        batch: batchId,
        added: added,
        total: countRows.length ? countRows[0].n : 0,
      });
      return;
    }

    // ---- All feed built-ins: whole library (public) ----
    if (req.method === "GET" && action === "feed") {
      const rows = await neonQuery(
        connString,
        "SELECT pool, ytid FROM feed_videos ORDER BY seq ASC",
        []
      );
      const out = { tall2: [], tall: [], tsd: [], tsr: [], ncs: [] };
      rows.forEach(function (r) {
        if (out[r.pool]) out[r.pool].push(r.ytid);
      });
      send(res, 200, { ok: true, total: rows.length, pools: out });
      return;
    }

    // ---- All feed built-ins: apply a committed batch (once per batch) ----
    if (action === "feed-grow") {
      const u9 = new URL(req.url, "http://localhost");
      let batchId = u9.searchParams.get("batch") || "";
      if (req.method === "POST") {
        const body = await readBody(req);
        if (body && typeof body.batch === "string") batchId = body.batch;
      }
      const batch = FEED_BATCHES[batchId];
      if (!Array.isArray(batch)) {
        send(res, 404, { ok: false, error: "unknown_batch" });
        return;
      }
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS feed_grow_log (batch TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
        []
      );
      const done = await neonQuery(
        connString,
        "SELECT batch FROM feed_grow_log WHERE batch = $1",
        [batchId]
      );
      if (done.length) {
        send(res, 200, { ok: true, already: true, batch: batchId });
        return;
      }
      const added = await insertFeedVideos(connString, batch);
      await neonQuery(
        connString,
        "INSERT INTO feed_grow_log (batch) VALUES ($1) ON CONFLICT (batch) DO NOTHING",
        [batchId]
      );
      const countRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM feed_videos",
        []
      );
      send(res, 200, {
        ok: true,
        batch: batchId,
        added: added,
        total: countRows.length ? countRows[0].n : 0,
      });
      return;
    }

    // ---- Quality prune: apply a committed removal batch (once) ----
    if (action === "quality-prune") {
      const uq = new URL(req.url, "http://localhost");
      let batchId = uq.searchParams.get("batch") || "";
      if (req.method === "POST") {
        const body = await readBody(req);
        if (body && typeof body.batch === "string") batchId = body.batch;
      }
      const batch = PRUNE_BATCHES[batchId];
      if (!batch || typeof batch !== "object") {
        send(res, 404, { ok: false, error: "unknown_batch" });
        return;
      }
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS quality_prune_log (batch TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
        []
      );
      const doneQ = await neonQuery(
        connString,
        "SELECT batch FROM quality_prune_log WHERE batch = $1",
        [batchId]
      );
      if (doneQ.length) {
        send(res, 200, { ok: true, already: true, batch: batchId });
        return;
      }
      const removed = {};
      for (const lang of LANGS) {
        if (Array.isArray(batch[lang]) && batch[lang].length) {
          removed[lang] = await deleteByIds(
            connString,
            "DELETE FROM lang_songs WHERE lang = $1 AND ytid IN",
            [lang],
            batch[lang]
          );
        }
      }
      if (Array.isArray(batch.feed_ncs) && batch.feed_ncs.length) {
        removed.feed_ncs = await deleteByIds(
          connString,
          "DELETE FROM feed_videos WHERE pool = $1 AND ytid IN",
          ["ncs"],
          batch.feed_ncs
        );
      }
      await neonQuery(
        connString,
        "INSERT INTO quality_prune_log (batch) VALUES ($1) ON CONFLICT (batch) DO NOTHING",
        [batchId]
      );
      send(res, 200, { ok: true, batch: batchId, removed: removed });
      return;
    }

    // ---- Hindi songs: whole list (public) ----
    if (req.method === "GET" && action === "hindi") {
      const rows = await neonQuery(
        connString,
        "SELECT ytid, title, artist FROM hindi_songs ORDER BY seq ASC",
        []
      );
      send(res, 200, {
        ok: true,
        total: rows.length,
        songs: rows.map(function (r) {
          return { id: r.ytid, title: r.title, artist: r.artist };
        }),
      });
      return;
    }

    // ---- Hindi songs: apply a committed batch (once per batch) ----
    if (action === "hindi-grow") {
      const u10 = new URL(req.url, "http://localhost");
      let batchId = u10.searchParams.get("batch") || "";
      if (req.method === "POST") {
        const body = await readBody(req);
        if (body && typeof body.batch === "string") batchId = body.batch;
      }
      const batch = HINDI_BATCHES[batchId];
      if (!Array.isArray(batch)) {
        send(res, 404, { ok: false, error: "unknown_batch" });
        return;
      }
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS hindi_grow_log (batch TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
        []
      );
      const done = await neonQuery(
        connString,
        "SELECT batch FROM hindi_grow_log WHERE batch = $1",
        [batchId]
      );
      if (done.length) {
        send(res, 200, { ok: true, already: true, batch: batchId });
        return;
      }
      const added = await insertHindiSongs(connString, batch);
      await neonQuery(
        connString,
        "INSERT INTO hindi_grow_log (batch) VALUES ($1) ON CONFLICT (batch) DO NOTHING",
        [batchId]
      );
      const countRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM hindi_songs",
        []
      );
      send(res, 200, {
        ok: true,
        batch: batchId,
        added: added,
        total: countRows.length ? countRows[0].n : 0,
      });
      return;
    }

    // ---- Shop catalogue: whole list (public) ----
    if (req.method === "GET" && action === "shop") {
      const rows = await neonQuery(
        connString,
        "SELECT pid, name, price, img, colors FROM shop_products ORDER BY seq ASC",
        []
      );
      send(res, 200, {
        ok: true,
        total: rows.length,
        products: rows.map(function (r) {
          let colors = [];
          try { colors = JSON.parse(r.colors || "[]"); } catch (e) { colors = []; }
          return [r.pid, r.name, r.price, r.img, colors];
        }),
      });
      return;
    }

    // ---- Shop catalogue: apply a committed batch (once per batch) ----
    if (action === "shop-grow") {
      const u11 = new URL(req.url, "http://localhost");
      let batchId = u11.searchParams.get("batch") || "";
      if (req.method === "POST") {
        const body = await readBody(req);
        if (body && typeof body.batch === "string") batchId = body.batch;
      }
      const batch = SHOP_BATCHES[batchId];
      if (!Array.isArray(batch)) {
        send(res, 404, { ok: false, error: "unknown_batch" });
        return;
      }
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS shop_grow_log (batch TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
        []
      );
      const done = await neonQuery(
        connString,
        "SELECT batch FROM shop_grow_log WHERE batch = $1",
        [batchId]
      );
      if (done.length) {
        send(res, 200, { ok: true, already: true, batch: batchId });
        return;
      }
      const added = await insertShopProducts(connString, batch);
      await neonQuery(
        connString,
        "INSERT INTO shop_grow_log (batch) VALUES ($1) ON CONFLICT (batch) DO NOTHING",
        [batchId]
      );
      const countRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM shop_products",
        []
      );
      send(res, 200, {
        ok: true,
        batch: batchId,
        added: added,
        total: countRows.length ? countRows[0].n : 0,
      });
      return;
    }

    // ---- Featured photos: whole set (public) ----
    if (req.method === "GET" && action === "featured") {
      const items = await neonQuery(
        connString,
        "SELECT item_id, title, price, board, cat, img_key, alt, note, descr FROM featured_items ORDER BY seq ASC",
        []
      );
      const gal = await neonQuery(
        connString,
        "SELECT item_id, photo_key FROM featured_gallery ORDER BY item_id ASC, seq ASC",
        []
      );
      const gallery = {};
      gal.forEach(function (r) {
        if (!gallery[r.item_id]) gallery[r.item_id] = [];
        gallery[r.item_id].push("/api/photo?feat=" + encodeURIComponent(r.photo_key));
      });
      send(res, 200, {
        ok: true,
        total: items.length,
        items: items.map(function (r) {
          return {
            id: r.item_id, title: r.title, price: r.price, board: r.board, cat: r.cat,
            img: "/api/photo?feat=" + encodeURIComponent(r.img_key),
            alt: r.alt, note: r.note, desc: r.descr,
          };
        }),
        gallery: gallery,
      });
      return;
    }

    // ---- Featured photos: apply a committed batch (once per batch) ----
    if (action === "featured-grow") {
      const u12 = new URL(req.url, "http://localhost");
      let batchId = u12.searchParams.get("batch") || "";
      if (req.method === "POST") {
        const body = await readBody(req);
        if (body && typeof body.batch === "string") batchId = body.batch;
      }
      const batch = FEATURED_BATCHES[batchId];
      if (!batch || typeof batch !== "object") {
        send(res, 404, { ok: false, error: "unknown_batch" });
        return;
      }
      await neonQuery(
        connString,
        "CREATE TABLE IF NOT EXISTS featured_grow_log (batch TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
        []
      );
      const done = await neonQuery(
        connString,
        "SELECT batch FROM featured_grow_log WHERE batch = $1",
        [batchId]
      );
      if (done.length) {
        send(res, 200, { ok: true, already: true, batch: batchId });
        return;
      }
      const added = await insertFeatured(connString, batch);
      await neonQuery(
        connString,
        "INSERT INTO featured_grow_log (batch) VALUES ($1) ON CONFLICT (batch) DO NOTHING",
        [batchId]
      );
      send(res, 200, { ok: true, batch: batchId, added: added });
      return;
    }

    // ---- Language songs: one-time bootstrap seed (only while the language is empty) ----
    if (req.method === "POST" && action === "songs-seed") {
      const body = await readBody(req);
      const lang = typeof body.lang === "string" ? body.lang.toLowerCase() : "";
      if (LANGS.indexOf(lang) === -1) {
        send(res, 400, { ok: false, error: "bad_lang" });
        return;
      }
      const countRows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS n FROM lang_songs WHERE lang = $1",
        [lang]
      );
      if (countRows.length && countRows[0].n > 0) {
        send(res, 409, { ok: false, error: "already_seeded" });
        return;
      }
      const added = await insertLangSongs(connString, lang, body.songs);
      send(res, 200, { ok: true, added: added });
      return;
    }

    // ---- Language songs: add more (admin only) ----
    if (req.method === "POST" && action === "songs-add") {
      const body = await readBody(req);
      const auth = await checkAdmin(req, body);
      if (!auth.ok) {
        send(res, auth.status, { ok: false, error: auth.error, retryAfterSec: auth.retryAfterSec || undefined });
        return;
      }
      const lang = typeof body.lang === "string" ? body.lang.toLowerCase() : "";
      if (LANGS.indexOf(lang) === -1) {
        send(res, 400, { ok: false, error: "bad_lang" });
        return;
      }
      const added = await insertLangSongs(connString, lang, body.songs);
      send(res, 200, { ok: true, added: added });
      return;
    }

    // ---- Add a product (admin only) ----
    if (req.method === "POST" && action === "") {
      const body = await readBody(req);
      const auth = await checkAdmin(req, body);
      if (!auth.ok) {
        send(res, auth.status, { ok: false, error: auth.error, retryAfterSec: auth.retryAfterSec || undefined });
        return;
      }
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const photo = typeof body.photo === "string" ? body.photo.trim() : "";
      const price = parseInt(body.price, 10);
      if (!name || !photo || !price || price <= 0) {
        send(res, 400, { ok: false, error: "bad_product" });
        return;
      }
      if (!isSafePhotoUrl(photo)) {
        send(res, 400, { ok: false, error: "bad_photo_link" });
        return;
      }
      if (name.length > 200 || photo.length > 2000) {
        send(res, 400, { ok: false, error: "bad_product" });
        return;
      }
      const rows = await neonQuery(
        connString,
        "INSERT INTO user_products (name, price, photo) VALUES ($1,$2,$3) RETURNING id, name, price, photo, created_at",
        [name, price, photo]
      );
      const p = rows[0];
      send(res, 200, {
        ok: true,
        product: { id: "u-" + p.id, name: p.name, price: p.price, photo: p.photo, created_at: p.created_at },
      });
      return;
    }

    // ---- List all user products (public) ----
    if (req.method === "GET" && action === "") {
      const rows = await neonQuery(
        connString,
        "SELECT id, name, price, photo, created_at FROM user_products ORDER BY id DESC",
        []
      );
      const products = rows.map(function (r) {
        return { id: "u-" + r.id, name: r.name, price: r.price, photo: r.photo, created_at: r.created_at };
      });
      send(res, 200, { ok: true, products: products });
      return;
    }

    // ---- Delete a product (admin only) ----
    if (req.method === "POST" && action === "delete") {
      const body = await readBody(req);
      const auth = await checkAdmin(req, body);
      if (!auth.ok) {
        send(res, auth.status, { ok: false, error: auth.error, retryAfterSec: auth.retryAfterSec || undefined });
        return;
      }
      const id = parseInt(body.id, 10);
      if (!id) {
        send(res, 400, { ok: false, error: "bad_id" });
        return;
      }
      await neonQuery(connString, "DELETE FROM user_products WHERE id = $1", [id]);
      send(res, 200, { ok: true });
      return;
    }

    send(res, 405, { ok: false, error: "method_not_allowed" });
  } catch (err) {
    send(res, 500, { ok: false, error: "server_error" });
  }
};
