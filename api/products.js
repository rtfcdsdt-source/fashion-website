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
function isSafeMediaUrl(u) {
  if (typeof u !== "string") return false;
  if (/["'\s<>\\]/.test(u) || /on\w+\s*=/i.test(u)) return false;
  // Video sirf Shiva ke Cloudinary account se, link ke jariye.
  // Photo ka purana Neon wala rasta neeche waisa hi hai.
  if (/^https:\/\/res\.cloudinary\.com\/xf1nw9oh\/video\/upload\/[A-Za-z0-9_\-./]+(?:\.(?:mp4|webm|mov|m4v))?(?:\?[^#]*)?(?:#.*)?$/i.test(u)) {
    return true;
  }
  return isSafePhotoUrl(u);
}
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


// ---- Google SEO pages (sync 381, Shiva order par) ----
// Har film aur har dukaan-cheez ka alag server page, taaki Google par
// film/product ka naam likhne par page mile. Nayi API nahi bani —
// yahi purani products API hai. Film ke naam seo-data.json me hain
// (search index wale hi 2,847 naam), dukaan ki cheez DB se aati hai.
let TABLES_READY = false;
let tablesPromise = null;
let SEO_MOVIES = [];
try { SEO_MOVIES = (require("./seo-data.json") || {}).movies || []; } catch (e) { SEO_MOVIES = []; }
const SEO_MOVIE_MAP = {};
SEO_MOVIES.forEach(function (m) { if (m && m[0]) SEO_MOVIE_MAP[m[0]] = m[1] || ""; });
function seoEsc(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function seoPage(res, status, title, desc, canonical, img, bodyHtml, jsonLd) {
  const html = "<!doctype html><html lang=\"hi\"><head><meta charset=\"utf-8\" />" +
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />" +
    "<title>" + seoEsc(title) + "</title>" +
    "<meta name=\"description\" content=\"" + seoEsc(desc) + "\" />" +
    "<link rel=\"canonical\" href=\"" + seoEsc(canonical) + "\" />" +
    "<meta property=\"og:type\" content=\"website\" />" +
    "<meta property=\"og:site_name\" content=\"Fashion Goals\" />" +
    "<meta property=\"og:title\" content=\"" + seoEsc(title) + "\" />" +
    "<meta property=\"og:description\" content=\"" + seoEsc(desc) + "\" />" +
    "<meta property=\"og:url\" content=\"" + seoEsc(canonical) + "\" />" +
    (img ? "<meta property=\"og:image\" content=\"" + seoEsc(img) + "\" />" : "") +
    "<meta name=\"twitter:card\" content=\"summary_large_image\" />" +
    (jsonLd ? "<script type=\"application/ld+json\">" + JSON.stringify(jsonLd).replace(/</g, "\\u003c") + "</script>" : "") +
    "<style>body{margin:0;font-family:system-ui,Arial,sans-serif;background:#0b0b0b;color:#fff}" +
    ".wrap{max-width:640px;margin:0 auto;padding:20px 16px 40px}" +
    "h1{font-size:26px;line-height:1.3;margin:14px 0 8px}p{color:#cfcfcf;line-height:1.6}" +
    ".brand{font-weight:900;font-size:20px;color:#fff;text-decoration:none}.brand b{color:#ff2b2b}" +
    "img.ph{width:100%;border-radius:16px;display:block}.price{font-size:28px;font-weight:900;color:#fff}" +
    ".btn{display:block;text-align:center;background:#e7000c;color:#fff;font-weight:800;" +
    "padding:15px;border-radius:14px;text-decoration:none;margin:14px 0}" +
    ".btn2{background:#1c1c1c;border:1px solid #333}" +
    ".vid{position:relative;aspect-ratio:16/9;background:#1a1a1a;border-radius:16px;overflow:hidden}" +
    ".vid iframe{position:absolute;inset:0;width:100%;height:100%;border:0}" +
    "footer{margin-top:28px;color:#8a8a8a;font-size:14px}footer a{color:#cfcfcf}</style></head><body>" +
    "<div class=\"wrap\"><a class=\"brand\" href=\"/\">Fashion <b>Goals</b></a>" + bodyHtml +
    "<footer><a href=\"/\">Fashion Goals home</a> · <a href=\"/sawaal-jawab\">Sawaal-Jawab (FAQ)</a> · " +
    "<a href=\"/mera-ai.html\">Mera AI</a></footer>" +
    "</div></body></html>";
  res.setHeader("Cache-Control", "public, max-age=3600, s-maxage=86400, stale-while-revalidate=604800");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.status(status).send(html);
}
async function handleSeo(req, res, action, connString) {
  const u = new URL(req.url, "http://localhost");
  const base = "https://fashion-website-theta-taupe.vercel.app";
  if (action === "seo-sitemap-films") {
    let xml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n";
    SEO_MOVIES.forEach(function (m) {
      xml += "<url><loc>" + base + "/film/" + m[0] + "</loc><changefreq>monthly</changefreq><priority>0.6</priority></url>\n";
    });
    xml += "</urlset>\n";
    res.setHeader("Cache-Control", "public, max-age=3600, s-maxage=86400");
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.status(200).send(xml);
    return true;
  }
  if (action === "seo-sitemap-dukaan") {
    const shop = await neonQuery(connString, "SELECT pid FROM shop_products ORDER BY seq ASC", []);
    const feat = await neonQuery(connString, "SELECT item_id FROM featured_items ORDER BY seq ASC", []);
    let xml = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">\n";
    feat.concat(shop).forEach(function (r) {
      const id = r.item_id || r.pid;
      xml += "<url><loc>" + base + "/dukaan/" + encodeURIComponent(id) + "</loc><changefreq>weekly</changefreq><priority>0.8</priority></url>\n";
    });
    xml += "</urlset>\n";
    res.setHeader("Cache-Control", "public, max-age=3600, s-maxage=86400");
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    res.status(200).send(xml);
    return true;
  }
  if (action === "seo-film") {
    const id = u.searchParams.get("id") || "";
    const title = SEO_MOVIE_MAP[id];
    if (!YTID_RE.test(id) || !title) {
      seoPage(res, 404, "Film nahi mili — Fashion Goals", "Ye film Fashion Goals par nahi mili. Hindi film, gaane aur cartoon ke liye home page kholo.",
        base + "/", "", "<h1>Film nahi mili</h1><p>Ye film yahan nahi hai. Doosri Hindi film dekhne ke liye home page kholo.</p><a class=\"btn\" href=\"/\">Fashion Goals kholo</a>", null);
      return true;
    }
    const img = "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg";
    const desc = title + " — Hindi film Fashion Goals par dekho. Yahan 2,847 Hindi filmein, gaane, cartoon aur dukaan, sab ek hi jagah hai.";
    const body = "<h1>" + seoEsc(title) + "</h1><p>" + seoEsc(desc) + "</p>" +
      "<div class=\"vid\"><iframe src=\"https://www.youtube.com/embed/" + id + "\" title=\"" + seoEsc(title) +
      "\" loading=\"lazy\" allowfullscreen referrerpolicy=\"strict-origin-when-cross-origin\"></iframe></div>" +
      "<a class=\"btn\" href=\"/\">Aur Hindi film dekho — Fashion Goals</a>" +
      "<a class=\"btn btn2\" href=\"/sawaal-jawab\">Sawaal-Jawab</a>" +
      "<p>Film YouTube par chalti hai. Fashion Goals par film ke saath gaane, cartoon, comment, dost aur dukaan bhi hai.</p>";
    seoPage(res, 200, title + " — Hindi Film | Fashion Goals", desc, base + "/film/" + id, img, body, {
      "@context": "https://schema.org", "@type": "Movie", "name": title,
      "url": base + "/film/" + id, "image": img, "inLanguage": "hi"
    });
    return true;
  }
  if (action === "seo-product") {
    const id = (u.searchParams.get("id") || "").slice(0, 80);
    let item = null;
    const feat = await neonQuery(connString,
      "SELECT item_id, title, price, img_key, alt, descr FROM featured_items WHERE item_id = $1", [id]);
    if (feat.length) {
      item = { name: feat[0].title, price: feat[0].price, img: base + "/api/photo?feat=" + encodeURIComponent(feat[0].img_key), desc: feat[0].descr || feat[0].alt || "" };
    } else {
      const shop = await neonQuery(connString,
        "SELECT pid, name, price, img, colors FROM shop_products WHERE pid = $1", [id]);
      if (shop.length) {
        let colors = [];
        try { colors = JSON.parse(shop[0].colors || "[]"); } catch (e) { colors = []; }
        item = { name: shop[0].name, price: shop[0].price, img: shop[0].img,
          desc: shop[0].name + (colors.length ? " — rang: " + colors.join(", ") : "") + ". Fashion Goals dukaan se order karo, delivery poore India me." };
      }
    }
    if (!item) {
      seoPage(res, 404, "Cheez nahi mili — Fashion Goals Dukaan", "Ye cheez Fashion Goals dukaan me nahi mili. Hoodie, shirt aur jeans ke liye home page kholo.",
        base + "/", "", "<h1>Cheez nahi mili</h1><p>Ye cheez dukaan me nahi hai. Hoodie, shirt aur jeans dekhne ke liye home page kholo.</p><a class=\"btn\" href=\"/\">Fashion Goals kholo</a>", null);
      return true;
    }
    const price = parseInt(item.price, 10) || 0;
    const desc = item.name + " sirf ₹" + price + " me Fashion Goals par. COD aur UPI chalega, delivery 6-8 din me poore India me.";
    const body = "<h1>" + seoEsc(item.name) + "</h1>" +
      (item.img ? "<img class=\"ph\" src=\"" + seoEsc(item.img) + "\" alt=\"" + seoEsc(item.name) + "\" loading=\"lazy\" />" : "") +
      "<p class=\"price\">₹" + price + "</p><p>" + seoEsc(item.desc || desc) + "</p>" +
      "<p>Payment: COD (ghar par paisa), UPI aur online payment. Delivery 6-8 din, sirf India me. Return 3 din ke andar free hai.</p>" +
      "<a class=\"btn\" href=\"/\">Site par order karo</a>" +
      "<a class=\"btn btn2\" href=\"/\">Dukaan ki aur cheezein dekho</a>";
    seoPage(res, 200, item.name + " ₹" + price + " | Fashion Goals Dukaan", desc, base + "/dukaan/" + encodeURIComponent(id), item.img, body, {
      "@context": "https://schema.org", "@type": "Product", "name": item.name,
      "image": item.img, "description": desc,
      "offers": { "@type": "Offer", "priceCurrency": "INR", "price": String(price),
        "availability": "https://schema.org/InStock", "url": base + "/dukaan/" + encodeURIComponent(id) }
    });
    return true;
  }
  return false;
}


// Kaun sa product kitna bika: naye order items_json se,
// purane order product naam wali line se gin kar.
async function salesCounts(connString) {
  await neonQuery(connString,
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS items_json TEXT NOT NULL DEFAULT ''", []).catch(function () {});
  let rows = [];
  try {
    rows = await neonQuery(connString,
      "SELECT product, items_json FROM orders WHERE status <> 'cancelled'", []);
  } catch (e) { rows = []; }
  const byId = {}, byName = {};
  rows.forEach(function (r) {
    let done = false;
    try {
      const items = JSON.parse(r.items_json || "[]");
      if (Array.isArray(items) && items.length) {
        items.forEach(function (it) {
          const q = parseInt(it.qty, 10) || 1;
          if (it.id) byId[it.id] = (byId[it.id] || 0) + q;
          if (it.name) byName[it.name] = (byName[it.name] || 0) + q;
        });
        done = true;
      }
    } catch (e) {}
    if (!done && r.product) {
      String(r.product).split(";").forEach(function (part) {
        const mm = part.trim().match(/^(.*?) x(\d+)(?: \(.*\))?$/);
        if (mm) byName[mm[1].trim()] = (byName[mm[1].trim()] || 0) + parseInt(mm[2], 10);
        else if (part.trim()) byName[part.trim()] = (byName[part.trim()] || 0) + 1;
      });
    }
  });
  return { byId: byId, byName: byName };
}

module.exports = async (req, res) => {
  const connString = getConnString();
  if (!connString) {
    send(res, 503, { ok: false, error: "not_configured" });
    return;
  }
  let action = "";
  try {
    const u = new URL(req.url, "http://localhost");
    action = u.searchParams.get("action") || "";
  } catch (e) { /* keep default */ }

  // 25 khaas cheezein (2026-12-28): alag function nahi,
  // yahi file se — Vercel free limit ke andar rahe.
  if (action.indexOf("x-") === 0) {
    return require("../lib/shop-extra")(req, res);
  }
  // Google SEO pages: table-banane wale kaam se pehle, tez jawab.
  if (req.method === "GET" && action.indexOf("seo-") === 0) {
    try {
      if (await handleSeo(req, res, action, connString)) return;
    } catch (err) {
      send(res, 500, { ok: false, error: "server_error" });
      return;
    }
  }

  try {
    if (!TABLES_READY) {
    if (tablesPromise) {
      await tablesPromise;
    } else {
    tablesPromise = (async () => {
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS user_products (id SERIAL PRIMARY KEY, name TEXT NOT NULL, price INT NOT NULL, photo TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
      []
    );
    // Teen chhoti photo (2026-12-27): badi photo ke saath 3 extra
    // photo link JSON list me. Purane product me khaali list rahegi.
    await neonQuery(
      connString,
      "ALTER TABLE user_products ADD COLUMN IF NOT EXISTS photos TEXT NOT NULL DEFAULT '[]'",
      []
    );
    // Video thumbnail (2026-12-27): Shiva apni photo chune to
    // uska link yahan save hota hai (photo Neon par, sirf link).
    // Khaali ho to dukaan video link se apne aap photo banati hai.
    await neonQuery(
      connString,
      "ALTER TABLE user_products ADD COLUMN IF NOT EXISTS thumbnail TEXT NOT NULL DEFAULT ''",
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
    // Panel shop control (2026-12-27, Shiva): dukaan ke hisse
    // (category) aur menu ki line panel se jode/hataye ja sakte
    // hain. Product kis hisse me hai ye cat column me rehta hai;
    // khaali cat matlab sirf "All" me dikhega.
    await neonQuery(connString,
      "CREATE TABLE IF NOT EXISTS shop_categories (cid TEXT PRIMARY KEY, name TEXT NOT NULL, seq INT NOT NULL DEFAULT 0)", []);
    await neonQuery(connString,
      "CREATE TABLE IF NOT EXISTS shop_menu (id SERIAL PRIMARY KEY, mkey TEXT NOT NULL DEFAULT '', label TEXT NOT NULL, url TEXT NOT NULL DEFAULT '', kind TEXT NOT NULL DEFAULT 'link', seq INT NOT NULL DEFAULT 0)", []);
    await neonQuery(connString,
      "ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS cat TEXT NOT NULL DEFAULT 'hoodies'", []);
    await neonQuery(connString,
      "ALTER TABLE user_products ADD COLUMN IF NOT EXISTS cat TEXT NOT NULL DEFAULT ''", []);
    // Panel shop control 2 (2026-12-27): kata daam (mrp), out of
    // stock, aur panel se tay kram (sort_seq; 0 = purana kram).
    for (const t of ["featured_items", "shop_products", "user_products"]) {
      await neonQuery(connString,
        "ALTER TABLE " + t + " ADD COLUMN IF NOT EXISTS mrp INT NOT NULL DEFAULT 0", []);
      await neonQuery(connString,
        "ALTER TABLE " + t + " ADD COLUMN IF NOT EXISTS stock_out BOOLEAN NOT NULL DEFAULT FALSE", []);
      await neonQuery(connString,
        "ALTER TABLE " + t + " ADD COLUMN IF NOT EXISTS sort_seq INT NOT NULL DEFAULT 0", []);
      // Size band (2026-12-27, Shiva): jis product ko size
      // matter nahi karta, us par size jabardasti na aaye.
      await neonQuery(connString,
        "ALTER TABLE " + t + " ADD COLUMN IF NOT EXISTS no_size BOOLEAN NOT NULL DEFAULT FALSE", []);
      // Size type (2026-12-31, Shiva): jeans par kamar wala
      // 28-36, shirt/hoodie par S-XXL. Khaali = category/naam
      // se tay (jeans = waist, baki letter).
      await neonQuery(connString,
        "ALTER TABLE " + t + " ADD COLUMN IF NOT EXISTS size_type TEXT NOT NULL DEFAULT ''", []);
      // 25 khaas cheezein (2026-12-28): stock ginti + chhupana.
      await neonQuery(connString,
        "ALTER TABLE " + t + " ADD COLUMN IF NOT EXISTS stock_qty INT NOT NULL DEFAULT -1", []);
      await neonQuery(connString,
        "ALTER TABLE " + t + " ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT FALSE", []);
    }
    await neonQuery(connString,
      "CREATE TABLE IF NOT EXISTS shop_coupons (code TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'flat', value INT NOT NULL DEFAULT 0, active BOOLEAN NOT NULL DEFAULT TRUE)", []);
    // Pehli baar purane hisse + menu line bhar do. Seed sirf ek
    // baar hota hai (log table), taaki Shiva jo hataye wo wapas
    // apne aap na aa jaye.
    await neonQuery(connString,
      "CREATE TABLE IF NOT EXISTS shop_settings (skey TEXT PRIMARY KEY, sval TEXT NOT NULL DEFAULT '')", []);
    await neonQuery(connString,
      "CREATE TABLE IF NOT EXISTS shop_seed_log (seed TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())", []);
    const seeded = await neonQuery(connString,
      "SELECT seed FROM shop_seed_log WHERE seed = 'panel-shop-v1'", []);
    if (!seeded.length) {
      const defCats = [["hoodies", "Hoodies", 1], ["shirts", "Shirts", 2], ["jeans", "Jeans", 3]];
      for (const c of defCats) {
        await neonQuery(connString,
          "INSERT INTO shop_categories (cid, name, seq) VALUES ($1,$2,$3) ON CONFLICT (cid) DO NOTHING", c);
      }
      const defMenu = [
        ["pinterest", "Pinterest", "https://in.pinterest.com/Fashiongoalsshivly/", "link", 1],
        ["instagram", "Instagram", "https://www.instagram.com/wolf.7588197/", "link", 2],
        ["blog", "Fashion Blog", "https://fashiongoalsblog.blogspot.com/", "link", 3],
        ["cart", "Cart", "", "cart", 4],
        ["wishlist", "Wishlist", "", "wishlist", 5],
        ["orders", "My Orders", "", "orders", 6],
        ["address", "My Address", "", "address", 7],
      ];
      for (const m of defMenu) {
        await neonQuery(connString,
          "INSERT INTO shop_menu (mkey, label, url, kind, seq) VALUES ($1,$2,$3,$4,$5)", m);
      }
      await neonQuery(connString,
        "INSERT INTO shop_seed_log (seed) VALUES ('panel-shop-v1') ON CONFLICT (seed) DO NOTHING", []);
    }
    TABLES_READY = true;
    })();
    try { await tablesPromise; }
    catch (e) { tablesPromise = null; throw e; }
    }
    }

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
    // ----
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
        "SELECT pid, name, price, img, colors, cat, mrp, stock_out, sort_seq, no_size, size_type FROM shop_products ORDER BY seq ASC",
        []
      );
      send(res, 200, {
        ok: true,
        total: rows.length,
        products: rows.map(function (r) {
          let colors = [];
          try { colors = JSON.parse(r.colors || "[]"); } catch (e) { colors = []; }
          return [r.pid, r.name, r.price, r.img, colors, [], "", r.cat || "hoodies", r.mrp || 0, r.stock_out ? 1 : 0, r.sort_seq || 0, r.no_size ? 1 : 0, r.size_type || ""];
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
        "SELECT item_id, title, price, board, cat, img_key, alt, note, descr, mrp, stock_out, sort_seq, no_size, size_type FROM featured_items ORDER BY seq ASC",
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
            img: /^https?:\/\//.test(r.img_key || "") ? r.img_key : "/api/photo?feat=" + encodeURIComponent(r.img_key),
            alt: r.alt, note: r.note, desc: r.descr,
            mrp: r.mrp || 0, out: r.stock_out ? 1 : 0, sort: r.sort_seq || 0, nosize: r.no_size ? 1 : 0, sizeType: r.size_type || "",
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
      if (!isSafeMediaUrl(photo)) {
        send(res, 400, { ok: false, error: "bad_photo_link" });
        return;
      }
      if (name.length > 200 || photo.length > 2000) {
        send(res, 400, { ok: false, error: "bad_product" });
        return;
      }
      // Chhoti photo ke link (optional). Kul had 20 photo, badi mila kar,
      // isliye extra zyada se zyada 19.
      const extraPhotos = [];
      if (Array.isArray(body.photos)) {
        for (const u of body.photos.slice(0, 19)) {
          const t = typeof u === "string" ? u.trim() : "";
          if (!t || t === photo || extraPhotos.indexOf(t) !== -1) continue;
          if (t.length > 2000 || !isSafeMediaUrl(t)) {
            send(res, 400, { ok: false, error: "bad_photo_link" });
            return;
          }
          extraPhotos.push(t);
        }
      }
      // Thumbnail sirf photo ka link ho sakta hai (Neon wali
      // photo ya surakshit photo link), video link nahi.
      const thumbnail = typeof body.thumbnail === "string" ? body.thumbnail.trim() : "";
      if (thumbnail && (thumbnail.length > 2000 || !isSafePhotoUrl(thumbnail))) {
        send(res, 400, { ok: false, error: "bad_thumbnail_link" });
        return;
      }
      const cat = typeof body.cat === "string" ? body.cat.trim().toLowerCase().slice(0, 40) : "";
      if (cat && !/^[a-z0-9][a-z0-9-]*$/.test(cat)) {
        send(res, 400, { ok: false, error: "bad_category" });
        return;
      }
      const sizeType = ["letter", "waist", "none"].indexOf(body.sizeType) !== -1 ? body.sizeType : (cat === "jeans" ? "waist" : "letter");
      const noSize = sizeType === "none";
      const rows = await neonQuery(
        connString,
        "INSERT INTO user_products (name, price, photo, photos, thumbnail, cat, no_size, size_type) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, name, price, photo, photos, thumbnail, cat, no_size, size_type, created_at",
        [name, price, photo, JSON.stringify(extraPhotos), thumbnail, cat, noSize, sizeType]
      );
      const p = rows[0];
      send(res, 200, {
        ok: true,
        product: { id: "u-" + p.id, name: p.name, price: p.price, photo: p.photo, photos: extraPhotos, thumbnail: p.thumbnail || "", cat: p.cat || "", nosize: p.no_size ? 1 : 0, sizeType: p.size_type || "", created_at: p.created_at },
      });
      return;
    }

    // ---- List all user products (public) ----
    if (req.method === "GET" && action === "") {
      const rows = await neonQuery(
        connString,
        "SELECT id, name, price, photo, photos, thumbnail, cat, mrp, stock_out, sort_seq, no_size, size_type, created_at FROM user_products ORDER BY id DESC",
        []
      );
      const products = rows.map(function (r) {
        let extra = [];
        try { extra = JSON.parse(r.photos || "[]"); } catch (e) { extra = []; }
        if (!Array.isArray(extra)) extra = [];
        return { id: "u-" + r.id, name: r.name, price: r.price, photo: r.photo, photos: extra.slice(0, 19), thumbnail: r.thumbnail || "", cat: r.cat || "", mrp: r.mrp || 0, out: r.stock_out ? 1 : 0, sort: r.sort_seq || 0, nosize: r.no_size ? 1 : 0, sizeType: r.size_type || "", created_at: r.created_at };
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

    // ---- Panel shop control (2026-12-27, Shiva) ----
    // Dukaan ke hisse (category) aur menu ki line panel se.
    if (req.method === "GET" && action === "categories") {
      const rows = await neonQuery(connString,
        "SELECT cid, name FROM shop_categories ORDER BY seq ASC, cid ASC", []);
      send(res, 200, { ok: true, categories: rows.map(function (r) { return { id: r.cid, name: r.name }; }) });
      return;
    }
    // Halki private jaanch (Shiva, 2026-12-28): dukaan har
    // 2 second me sirf ye poochhti hai, taaki panel se
    // private-public badalte hi turant lage, der na ho.
    if (req.method === "GET" && action === "private") {
      const rows = await neonQuery(connString,
        "SELECT skey, sval FROM shop_settings WHERE skey IN ('shop_private','shop_private_epoch')", []);
      const m = {};
      rows.forEach(function (r) { m[r.skey] = r.sval; });
      if (m.shop_private === "1" && !m.shop_private_epoch) {
        m.shop_private_epoch = Date.now().toString(36) + "-" +
          Math.random().toString(36).slice(2, 10) +
          Math.random().toString(36).slice(2, 10);
        await neonQuery(connString,
          "INSERT INTO shop_settings (skey, sval) VALUES ('shop_private_epoch',$1) ON CONFLICT (skey) DO UPDATE SET sval = EXCLUDED.sval",
          [m.shop_private_epoch]).catch(function () {});
      }
      send(res, 200, {
        ok: true,
        shopPrivate: m.shop_private === "1",
        shopPrivateEpoch: m.shop_private_epoch || ""
      });
      return;
    }
    if (req.method === "GET" && action === "settings") {
      const rows = await neonQuery(connString,
        "SELECT skey, sval FROM shop_settings", []);
      const m = {};
      rows.forEach(function (r) { m[r.skey] = r.sval; });
      // Shiva, 2026-12-28 shaam: subah wali setting wapas —
      // teen chhoti photo aur Like-Comment scroll par upar
      // chipki rahen, Add to Cart aur Buy Now neeche chipke
      // rahen. Dopahar wali nayi chaabi photo_bar_scroll2 ne
      // "saath jaye" zabardasti ON kar diya tha, isliye panel
      // se "Keep photo bar on top" chalu karne par bhi asar
      // nahi dikha. Ab nayi chaabiyan photo_bar_top2 (shuruaat
      // ON) aur photo_bar_scroll3 (shuruaat OFF) hain; panel
      // se badalne par yahi chaabiyan save hongi. Dono setting
      // ek dusre ke ulta hain.
      const barScroll = m.photo_bar_scroll3 === "1";
      // Private pehle se on hai par pehchan (epoch) nahi bani
      // thi (purana haal) to abhi bana do. Shiva panel kholega
      // to uske phone par pehchan save ho jayegi; dusre phone
      // par dukaan band rahegi.
      if (m.shop_private === "1" && !m.shop_private_epoch) {
        m.shop_private_epoch = Date.now().toString(36) + "-" +
          Math.random().toString(36).slice(2, 10) +
          Math.random().toString(36).slice(2, 10);
        await neonQuery(connString,
          "INSERT INTO shop_settings (skey, sval) VALUES ('shop_private_epoch',$1) ON CONFLICT (skey) DO UPDATE SET sval = EXCLUDED.sval",
          [m.shop_private_epoch]).catch(function () {});
      }
      send(res, 200, {
        ok: true,
        logo: m.logo_url || "",
        banner: m.banner_url || "",
        searchWords: m.search_words || "",
        shopOpen: m.shop_open !== "0",
        shopPrivate: m.shop_private === "1",
        shopPrivateEpoch: m.shop_private_epoch || "",
        delivery: parseInt(m.delivery_charge, 10) || 0,
        topLine: m.top_line || "",
        sizeChart: m.size_chart_url || "",
        sizeChartText: m.size_chart_text || "",
        photoBarTop: !barScroll && m.photo_bar_top2 !== "0",
        photoBarScroll: barScroll,
        cartBottom: m.cart_bottom !== "0",
        topBarTop: m.top_bar_top === "1",
        mixProducts: m.mix_products !== "0",
        cardNamePrice: m.card_name_price === "1",
        likeComment: m.like_comment !== "0",
        showReviews: m.show_reviews !== "0",
        writeReviews: m.write_reviews !== "0",
        wishlist: m.wishlist !== "0",
        share: m.share_button !== "0",
        categoryBar: m.category_bar !== "0",
        search: m.show_search !== "0",
        topVideo: m.top_video !== "0",
        viewAll: m.view_all !== "0",
        hideOut: m.hide_out === "1",
        soldCount: m.sold_count === "1",
        cod: m.cod !== "0",
        onlinePay: m.online_pay !== "0",
        couponBox: m.coupon_box !== "0",
        orderCancel: m.order_cancel !== "0",
        reelScroll: m.reel_scroll === "1",
        cartHideScroll: m.cart_hide_scroll === "1",
        miniBar: m.mini_bar === "1",
        photoBehind: m.photo_behind === "1",
        sideSwipe: m.side_swipe === "1",
        categoryTop: m.category_top === "1",
        backTop: m.back_top === "1",
        scrollLine: m.scroll_line === "1",
        floatLike: m.float_like === "1",
        autoScroll: m.auto_scroll === "1",
        turnScroll: m.turn_scroll === "1",
        wipeScroll: m.wipe_scroll === "1",
        storyScroll: m.story_scroll === "1",
        scrubBubble: m.scrub_bubble === "1",
        peekNext: m.peek_next === "1",
        continuePlace: m.continue_place === "1",
        pullOffer: m.pull_offer === "1",
        cartStopSize: m.cart_stop_size === "1",
        // Dukaan look wali 8 cheezein (Shiva, 2026-12-28):
        // shuruaat sab OFF, dukaan jaisi hai waisi rahe.
        lookTheme: m.look_theme === "1",
        lookThemeColour: ["red","blue","green","purple","black"].indexOf(m.look_theme_colour) !== -1 ? m.look_theme_colour : "red",
        lookFestival: m.look_festival === "1",
        lookStories: m.look_stories === "1",
        lookSlider: m.look_slider === "1",
        lookDark: m.look_dark === "1",
        lookRoundCats: m.look_round_cats === "1",
        lookShopLook: m.look_shop_look === "1",
        lookWelcome: m.look_welcome === "1",
        // Video hisse ki setting (Shiva, 2026-12-28):
        // shuruaat waisi jaisi website abhi hai — sab ON.
        vidContinue: m.vid_continue !== "0",
        vidDaily: m.vid_daily !== "0",
        vidMyList: m.vid_mylist !== "0",
        vidAutoplay: m.vid_autoplay !== "0",
        vidAutoNext: m.vid_autonext !== "0",
        vidBell: m.vid_bell !== "0",
        vidSearch: m.vid_search !== "0",
        catMovies: m.cat_movies !== "0",
        catWild: m.cat_wild !== "0",
        catTurkish: m.cat_turkish !== "0",
        catTrailers: m.cat_trailers !== "0",
        catGym: m.cat_gym !== "0",
        catMusic: m.cat_music !== "0",
        catGames: m.cat_games !== "0",
        catCartoon: m.cat_cartoon !== "0",
        vidHistory: m.vid_history !== "0",
        vidRotate: m.vid_rotate !== "0",
        vidPin: m.vid_pin !== "0",
        vidSameArtist: m.vid_same_artist !== "0",
        vidAddVideo: m.vid_add_video !== "0",
        vidLike: m.vid_like !== "0",
        vidViews: m.vid_views !== "0",
        vidComments: m.vid_comments !== "0",
        vidReelCommentPanel: m.vid_reel_comment_panel !== "0",
        vidShare: m.vid_share !== "0",
        vidSave: m.vid_save !== "0",
        vidFriends: m.vid_friends !== "0",
        vidVisitors: m.vid_visitors !== "0",
        vidUploadYoutube: m.vid_upload_youtube !== "0",
        vidUploadInstagram: m.vid_upload_instagram !== "0",
        vidUploadOwn: m.vid_upload_own !== "0",
        vidUploadOwnThumb: m.vid_upload_own_thumb !== "0",
        vidUploadAutoThumb: m.vid_upload_auto_thumb !== "0"
      });
      return;
    }
    // Coupon jaanch (customer): code sahi ho to chhoot kitni.
    if (req.method === "POST" && action === "coupon-check") {
      const body = await readBody(req);
      const code = typeof body.code === "string" ? body.code.trim().toUpperCase().slice(0, 30) : "";
      const total = parseInt(body.total, 10) || 0;
      const setRows = await neonQuery(connString,
        "SELECT sval FROM shop_settings WHERE skey = 'coupon_box'", []).catch(function () { return []; });
      if (setRows.length && setRows[0].sval === "0") {
        send(res, 403, { ok: false, error: "coupon_off", message: "Coupon is not available right now." });
        return;
      }
      if (!code) { send(res, 400, { ok: false, error: "bad_coupon", message: "Write the coupon code first." }); return; }
      const rows = await neonQuery(connString,
        "SELECT code, kind, value FROM shop_coupons WHERE code = $1 AND active = TRUE", [code]);
      if (!rows.length) {
        send(res, 404, { ok: false, error: "bad_coupon", message: "This coupon code is not correct." });
        return;
      }
      const c = rows[0];
      let discount = c.kind === "percent"
        ? Math.floor(total * Math.min(100, c.value) / 100)
        : c.value;
      if (discount > total) discount = total;
      if (discount < 0) discount = 0;
      send(res, 200, { ok: true, code: c.code, kind: c.kind, value: c.value, discount: discount });
      return;
    }
    if (req.method === "GET" && action === "sales") {
      // Biki hui ginti customer ko (panel setting on ho tab
      // dukaan mangti hai). Sirf product aur ginti, customer
      // ki koi jaankari nahi.
      const counts = await salesCounts(connString);
      send(res, 200, { ok: true, byId: counts.byId, byName: counts.byName });
      return;
    }
    if (req.method === "GET" && action === "menu") {
      const rows = await neonQuery(connString,
        "SELECT id, mkey, label, url, kind FROM shop_menu ORDER BY seq ASC, id ASC", []);
      send(res, 200, { ok: true, items: rows.map(function (r) {
        return { id: r.id, key: r.mkey, label: r.label, url: r.url, kind: r.kind };
      }) });
      return;
    }
    if (req.method === "POST" && ["cat-add", "cat-delete", "menu-add", "menu-update", "menu-delete", "shop-update", "shop-delete", "logo-set", "settings-set", "coupon-add", "coupon-delete", "coupon-list", "review-list", "review-delete", "shop-order", "sales-list", "shop-delete-all"].indexOf(action) !== -1) {
      const body = await readBody(req);
      const auth = await checkAdmin(req, body);
      if (!auth.ok) {
        send(res, auth.status, { ok: false, error: auth.error, retryAfterSec: auth.retryAfterSec || undefined });
        return;
      }
      if (action === "logo-set") {
        // Logo photo Neon par, dukaan me sirf link. Khaali link
        // matlab pehle wala FG logo wapas.
        const url = typeof body.url === "string" ? body.url.trim().slice(0, 2000) : "";
        if (url && !isSafePhotoUrl(url)) { send(res, 400, { ok: false, error: "bad_logo_link" }); return; }
        await neonQuery(connString,
          "INSERT INTO shop_settings (skey, sval) VALUES ('logo_url',$1) ON CONFLICT (skey) DO UPDATE SET sval = EXCLUDED.sval",
          [url]);
        send(res, 200, { ok: true, logo: url });
        return;
      }
      if (action === "settings-set") {
        // Banner/search shabd/dukaan band/delivery/upar line/size
        // chart — jo bheja wahi badlega, baki waisa hi.
        const sets = [];
        if (typeof body.banner === "string") {
          const v = body.banner.trim().slice(0, 2000);
          if (v && !isSafePhotoUrl(v) && !/^https:\/\/res\.cloudinary\.com\/xf1nw9oh\/video\/upload\/[^\s"'<>]+$/i.test(v)) {
            send(res, 400, { ok: false, error: "bad_banner_link" }); return;
          }
          sets.push(["banner_url", v]);
        }
        if (typeof body.searchWords === "string") sets.push(["search_words", body.searchWords.trim().slice(0, 300)]);
        if (typeof body.shopOpen === "boolean") sets.push(["shop_open", body.shopOpen ? "1" : "0"]);
        if (body.delivery !== undefined) {
          const d = parseInt(body.delivery, 10);
          if (!(d >= 0) || d > 100000) { send(res, 400, { ok: false, error: "bad_delivery" }); return; }
          sets.push(["delivery_charge", String(d)]);
        }
        if (typeof body.topLine === "string") sets.push(["top_line", body.topLine.trim().slice(0, 120)]);
        if (typeof body.sizeChart === "string") {
          const v = body.sizeChart.trim().slice(0, 2000);
          if (v && !isSafePhotoUrl(v)) { send(res, 400, { ok: false, error: "bad_size_chart" }); return; }
          sets.push(["size_chart_url", v]);
        }
        if (typeof body.sizeChartText === "string") sets.push(["size_chart_text", body.sizeChartText.trim().slice(0, 2000)]);
        if (typeof body.photoBarTop === "boolean") sets.push(["photo_bar_top2", body.photoBarTop ? "1" : "0"]);
        // Panel ki 19 on-off setting (Shiva, 2026-12-28).
        const boolKeys = {
          cartBottom: "cart_bottom", topBarTop: "top_bar_top",
          mixProducts: "mix_products", cardNamePrice: "card_name_price",
          likeComment: "like_comment", showReviews: "show_reviews",
          writeReviews: "write_reviews", wishlist: "wishlist",
          share: "share_button", categoryBar: "category_bar",
          search: "show_search", topVideo: "top_video",
          viewAll: "view_all", hideOut: "hide_out",
          soldCount: "sold_count", cod: "cod",
          onlinePay: "online_pay", couponBox: "coupon_box",
          orderCancel: "order_cancel", reelScroll: "reel_scroll",
          photoBarScroll: "photo_bar_scroll3",
          cartHideScroll: "cart_hide_scroll", miniBar: "mini_bar", photoBehind: "photo_behind", sideSwipe: "side_swipe", categoryTop: "category_top", backTop: "back_top", scrollLine: "scroll_line", floatLike: "float_like",
          autoScroll: "auto_scroll", turnScroll: "turn_scroll", wipeScroll: "wipe_scroll", storyScroll: "story_scroll", scrubBubble: "scrub_bubble", peekNext: "peek_next", continuePlace: "continue_place", pullOffer: "pull_offer", cartStopSize: "cart_stop_size", shopPrivate: "shop_private",
          lookTheme: "look_theme", lookFestival: "look_festival", lookStories: "look_stories", lookSlider: "look_slider", lookDark: "look_dark", lookRoundCats: "look_round_cats", lookShopLook: "look_shop_look", lookWelcome: "look_welcome",
          vidContinue: "vid_continue", vidDaily: "vid_daily", vidMyList: "vid_mylist", vidAutoplay: "vid_autoplay", vidAutoNext: "vid_autonext", vidBell: "vid_bell", vidSearch: "vid_search", catMovies: "cat_movies", catWild: "cat_wild", catTurkish: "cat_turkish", catTrailers: "cat_trailers", catGym: "cat_gym", catMusic: "cat_music", catGames: "cat_games", catCartoon: "cat_cartoon",
          vidHistory: "vid_history", vidRotate: "vid_rotate", vidPin: "vid_pin", vidSameArtist: "vid_same_artist", vidAddVideo: "vid_add_video", vidLike: "vid_like", vidViews: "vid_views", vidComments: "vid_comments", vidReelCommentPanel: "vid_reel_comment_panel", vidShare: "vid_share", vidSave: "vid_save", vidFriends: "vid_friends", vidVisitors: "vid_visitors", vidUploadYoutube: "vid_upload_youtube", vidUploadInstagram: "vid_upload_instagram", vidUploadOwn: "vid_upload_own", vidUploadOwnThumb: "vid_upload_own_thumb", vidUploadAutoThumb: "vid_upload_auto_thumb"
        };
        Object.keys(boolKeys).forEach(function (k) {
          if (typeof body[k] === "boolean") sets.push([boolKeys[k], body[k] ? "1" : "0"]);
        });
        // Shop colour theme ka rang (Shiva, 2026-12-28).
        if (typeof body.lookThemeColour === "string") {
          if (["red","blue","green","purple","black"].indexOf(body.lookThemeColour) === -1) {
            send(res, 400, { ok: false, error: "bad_colour" }); return;
          }
          sets.push(["look_theme_colour", body.lookThemeColour]);
        }
        // COD aur online payment dono ek saath band nahi honge:
        // ek band ho aur dusra pehle se band ho to dusra khud
        // chalu ho jayega, customer order kar sakega.
        if (body.cod === false || body.onlinePay === false) {
          const cur = {};
          const curRows = await neonQuery(connString,
            "SELECT skey, sval FROM shop_settings WHERE skey IN ('cod','online_pay')", []);
          curRows.forEach(function (r) { cur[r.skey] = r.sval; });
          const nextCod = typeof body.cod === "boolean" ? body.cod : cur.cod !== "0";
          const nextOnline = typeof body.onlinePay === "boolean" ? body.onlinePay : cur.online_pay !== "0";
          if (!nextCod && !nextOnline) {
            if (body.cod === false) sets.push(["online_pay", "1"]);
            else sets.push(["cod", "1"]);
          }
        }
        // Private on karne par nayi pehchan (epoch) banti hai
        // (Shiva, 2026-12-28): dukaan sirf usi phone par khulegi
        // jahan se panel me private on kiya gaya. Dusre phone par
        // purana panel login save ho tab bhi dukaan band rahegi.
        let privateEpoch = "";
        if (body.shopPrivate === true) {
          privateEpoch = Date.now().toString(36) + "-" +
            Math.random().toString(36).slice(2, 10) +
            Math.random().toString(36).slice(2, 10);
          sets.push(["shop_private_epoch", privateEpoch]);
        }
        for (const kv of sets) {
          await neonQuery(connString,
            "INSERT INTO shop_settings (skey, sval) VALUES ($1,$2) ON CONFLICT (skey) DO UPDATE SET sval = EXCLUDED.sval", kv);
        }
        // Welcome offer (Shiva, 2026-12-28): on karne par
        // FIRST10 code asal me 10% off dega; off karne par
        // code band ho jayega.
        if (body.lookWelcome === true) {
          await neonQuery(connString,
            "INSERT INTO shop_coupons (code, kind, value, active) VALUES ('FIRST10','percent',10,TRUE) ON CONFLICT (code) DO UPDATE SET kind = 'percent', value = 10, active = TRUE", []);
        } else if (body.lookWelcome === false) {
          await neonQuery(connString,
            "UPDATE shop_coupons SET active = FALSE WHERE code = 'FIRST10'", []).catch(function () {});
        }
        send(res, 200, privateEpoch ? { ok: true, shopPrivateEpoch: privateEpoch } : { ok: true });
        return;
      }
      if (action === "coupon-list") {
        const rows = await neonQuery(connString,
          "SELECT code, kind, value FROM shop_coupons WHERE active = TRUE ORDER BY code ASC", []);
        send(res, 200, { ok: true, coupons: rows });
        return;
      }
      if (action === "coupon-add") {
        const code = typeof body.code === "string" ? body.code.trim().toUpperCase().replace(/\s+/g, "").slice(0, 30) : "";
        const kind = body.kind === "percent" ? "percent" : "flat";
        const value = parseInt(body.value, 10);
        if (!code || !value || value <= 0 || (kind === "percent" && value > 100) || value > 1000000) {
          send(res, 400, { ok: false, error: "bad_coupon" }); return;
        }
        await neonQuery(connString,
          "INSERT INTO shop_coupons (code, kind, value, active) VALUES ($1,$2,$3,TRUE) ON CONFLICT (code) DO UPDATE SET kind = EXCLUDED.kind, value = EXCLUDED.value, active = TRUE",
          [code, kind, value]);
        send(res, 200, { ok: true, coupon: { code: code, kind: kind, value: value } });
        return;
      }
      if (action === "coupon-delete") {
        const code = typeof body.code === "string" ? body.code.trim().toUpperCase().slice(0, 30) : "";
        if (!code) { send(res, 400, { ok: false, error: "bad_coupon" }); return; }
        await neonQuery(connString, "DELETE FROM shop_coupons WHERE code = $1", [code]);
        send(res, 200, { ok: true });
        return;
      }
      if (action === "review-list") {
        await neonQuery(connString,
          "CREATE TABLE IF NOT EXISTS product_reviews (id SERIAL PRIMARY KEY, product_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', stars INT NOT NULL DEFAULT 0, text TEXT NOT NULL DEFAULT '', ip_hash TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now())", []);
        const rows = await neonQuery(connString,
          "SELECT id, product_id, name, stars, text, created_at FROM product_reviews ORDER BY id DESC LIMIT 200", []);
        send(res, 200, { ok: true, reviews: rows });
        return;
      }
      if (action === "review-delete") {
        const id = parseInt(body.id, 10);
        if (!id) { send(res, 400, { ok: false, error: "bad_id" }); return; }
        await neonQuery(connString, "DELETE FROM product_reviews WHERE id = $1", [id]);
        send(res, 200, { ok: true });
        return;
      }
      if (action === "shop-order") {
        // Panel wala kram: [{kind,id}, ...] pehle se baad tak.
        const list = Array.isArray(body.order) ? body.order.slice(0, 2000) : [];
        let seq = 0;
        for (const it of list) {
          seq += 1;
          const k = it && it.kind, pid = it && typeof it.id === "string" ? it.id.trim().slice(0, 80) : "";
          if (!pid) continue;
          if (k === "user") {
            const uid = parseInt(pid.replace(/^u-/, ""), 10);
            if (uid) await neonQuery(connString, "UPDATE user_products SET sort_seq = $1 WHERE id = $2", [seq, uid]);
          } else if (k === "shop") {
            await neonQuery(connString, "UPDATE shop_products SET sort_seq = $1 WHERE pid = $2", [seq, pid.replace(/^h-/, "")]);
          } else if (k === "featured") {
            await neonQuery(connString, "UPDATE featured_items SET sort_seq = $1 WHERE item_id = $2", [seq, pid]);
          }
        }
        send(res, 200, { ok: true, count: seq });
        return;
      }
      if (action === "sales-list") {
        const counts = await salesCounts(connString);
        send(res, 200, { ok: true, byId: counts.byId, byName: counts.byName });
        return;
      }
      if (action === "shop-delete-all") {
        // Saari Meesho hoodies ek saath (Shiva, 2026-12-27).
        // Featured aur Shiva ke apne product nahi hatte.
        const rows = await neonQuery(connString,
          "DELETE FROM shop_products RETURNING pid", []);
        send(res, 200, { ok: true, deleted: rows.length });
        return;
      }
      if (action === "cat-add") {
        const name = typeof body.name === "string" ? body.name.trim().slice(0, 40) : "";
        const cid = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
        if (!name || !cid || cid === "all") { send(res, 400, { ok: false, error: "bad_category" }); return; }
        const mx = await neonQuery(connString, "SELECT COALESCE(MAX(seq),0)::int AS n FROM shop_categories", []);
        await neonQuery(connString,
          "INSERT INTO shop_categories (cid, name, seq) VALUES ($1,$2,$3) ON CONFLICT (cid) DO UPDATE SET name = EXCLUDED.name",
          [cid, name, (mx.length ? mx[0].n : 0) + 1]);
        send(res, 200, { ok: true, category: { id: cid, name: name } });
        return;
      }
      if (action === "cat-delete") {
        const cid = typeof body.id === "string" ? body.id.trim().toLowerCase().slice(0, 40) : "";
        if (!cid || cid === "all") { send(res, 400, { ok: false, error: "bad_category" }); return; }
        // Us hisse ke product "All" me rahenge, delete nahi honge.
        await neonQuery(connString, "UPDATE featured_items SET cat = '' WHERE cat = $1", [cid]);
        await neonQuery(connString, "UPDATE shop_products SET cat = '' WHERE cat = $1", [cid]);
        await neonQuery(connString, "UPDATE user_products SET cat = '' WHERE cat = $1", [cid]);
        await neonQuery(connString, "DELETE FROM shop_categories WHERE cid = $1", [cid]);
        send(res, 200, { ok: true });
        return;
      }
      if (action === "menu-add") {
        const label = typeof body.label === "string" ? body.label.trim().slice(0, 60) : "";
        const url = typeof body.url === "string" ? body.url.trim().slice(0, 500) : "";
        if (!label || !/^https?:\/\/[^\s"'<>]+$/i.test(url)) { send(res, 400, { ok: false, error: "bad_menu_item" }); return; }
        const mx = await neonQuery(connString, "SELECT COALESCE(MAX(seq),0)::int AS n FROM shop_menu", []);
        const rows = await neonQuery(connString,
          "INSERT INTO shop_menu (mkey, label, url, kind, seq) VALUES ('',$1,$2,'link',$3) RETURNING id",
          [label, url, (mx.length ? mx[0].n : 0) + 1]);
        send(res, 200, { ok: true, id: rows.length ? rows[0].id : null });
        return;
      }
      if (action === "menu-update") {
        const id = parseInt(body.id, 10);
        const label = typeof body.label === "string" ? body.label.trim().slice(0, 60) : "";
        const url = typeof body.url === "string" ? body.url.trim().slice(0, 500) : "";
        if (!id || !label) { send(res, 400, { ok: false, error: "bad_menu_item" }); return; }
        if (url && !/^https?:\/\/[^\s"'<>]+$/i.test(url)) { send(res, 400, { ok: false, error: "bad_menu_item" }); return; }
        if (url) {
          await neonQuery(connString, "UPDATE shop_menu SET label = $1, url = $2 WHERE id = $3", [label, url, id]);
        } else {
          await neonQuery(connString, "UPDATE shop_menu SET label = $1 WHERE id = $2", [label, id]);
        }
        send(res, 200, { ok: true });
        return;
      }
      if (action === "menu-delete") {
        const id = parseInt(body.id, 10);
        if (!id) { send(res, 400, { ok: false, error: "bad_id" }); return; }
        await neonQuery(connString, "DELETE FROM shop_menu WHERE id = $1", [id]);
        send(res, 200, { ok: true });
        return;
      }
      // shop-update / shop-delete: teeno tarah ke product.
      const kind = typeof body.kind === "string" ? body.kind : "";
      const pid = typeof body.id === "string" ? body.id.trim().slice(0, 80) : "";
      if (["user", "shop", "featured"].indexOf(kind) === -1 || !pid) {
        send(res, 400, { ok: false, error: "bad_product" });
        return;
      }
      if (action === "shop-delete") {
        if (kind === "user") {
          const uid = parseInt(pid.replace(/^u-/, ""), 10);
          if (!uid) { send(res, 400, { ok: false, error: "bad_id" }); return; }
          await neonQuery(connString, "DELETE FROM user_products WHERE id = $1", [uid]);
        } else if (kind === "shop") {
          await neonQuery(connString, "DELETE FROM shop_products WHERE pid = $1", [pid.replace(/^h-/, "")]);
        } else {
          await neonQuery(connString, "DELETE FROM featured_gallery WHERE item_id = $1", [pid]);
          await neonQuery(connString, "DELETE FROM featured_items WHERE item_id = $1", [pid]);
        }
        send(res, 200, { ok: true });
        return;
      }
      // shop-update: naam, daam, hissa, kata daam, out of stock,
      // aur chahe to nayi photo/video link (bina delete kiye).
      const name = typeof body.name === "string" ? body.name.trim().slice(0, 200) : "";
      const price = parseInt(body.price, 10);
      const cat = typeof body.cat === "string" ? body.cat.trim().toLowerCase().slice(0, 40) : "";
      let mrp = parseInt(body.mrp, 10) || 0;
      if (mrp < 0 || mrp > 1000000) mrp = 0;
      if (mrp && mrp <= price) mrp = 0;
      const stockOut = body.out === true || body.out === 1;
      const sizeType = ["letter", "waist", "none"].indexOf(body.sizeType) !== -1 ? body.sizeType : "";
      const noSize = sizeType ? sizeType === "none" : (body.nosize === true || body.nosize === 1);
      const photo = typeof body.photo === "string" ? body.photo.trim().slice(0, 2000) : "";
      if (!name || !price || price <= 0 || price > 1000000) { send(res, 400, { ok: false, error: "bad_product" }); return; }
      if (cat && !/^[a-z0-9][a-z0-9-]*$/.test(cat)) { send(res, 400, { ok: false, error: "bad_category" }); return; }
      if (photo && !isSafePhotoUrl(photo) && !/^https:\/\/res\.cloudinary\.com\/xf1nw9oh\/video\/upload\/[^\s"'<>]+$/i.test(photo)) {
        send(res, 400, { ok: false, error: "bad_photo_link" }); return;
      }
      let rows;
      if (kind === "user") {
        const uid = parseInt(pid.replace(/^u-/, ""), 10);
        if (!uid) { send(res, 400, { ok: false, error: "bad_id" }); return; }
        rows = photo
          ? await neonQuery(connString,
            "UPDATE user_products SET name = $1, price = $2, cat = $3, mrp = $4, stock_out = $5, no_size = $6, size_type = $7, photo = $8, thumbnail = '' WHERE id = $9 RETURNING id",
            [name, price, cat, mrp, stockOut, noSize, sizeType, photo, uid])
          : await neonQuery(connString,
            "UPDATE user_products SET name = $1, price = $2, cat = $3, mrp = $4, stock_out = $5, no_size = $6, size_type = $7 WHERE id = $8 RETURNING id",
            [name, price, cat, mrp, stockOut, noSize, sizeType, uid]);
      } else if (kind === "shop") {
        rows = photo
          ? await neonQuery(connString,
            "UPDATE shop_products SET name = $1, price = $2, cat = $3, mrp = $4, stock_out = $5, no_size = $6, size_type = $7, img = $8 WHERE pid = $9 RETURNING pid",
            [name, price, cat, mrp, stockOut, noSize, sizeType, photo, pid.replace(/^h-/, "")])
          : await neonQuery(connString,
            "UPDATE shop_products SET name = $1, price = $2, cat = $3, mrp = $4, stock_out = $5, no_size = $6, size_type = $7 WHERE pid = $8 RETURNING pid",
            [name, price, cat, mrp, stockOut, noSize, sizeType, pid.replace(/^h-/, "")]);
      } else {
        rows = photo
          ? await neonQuery(connString,
            "UPDATE featured_items SET title = $1, price = $2, cat = $3, mrp = $4, stock_out = $5, no_size = $6, size_type = $7, img_key = $8 WHERE item_id = $9 RETURNING item_id",
            [name, price, cat, mrp, stockOut, noSize, sizeType, photo, pid])
          : await neonQuery(connString,
            "UPDATE featured_items SET title = $1, price = $2, cat = $3, mrp = $4, stock_out = $5, no_size = $6, size_type = $7 WHERE item_id = $8 RETURNING item_id",
            [name, price, cat, mrp, stockOut, noSize, sizeType, pid]);
      }
      if (!rows.length) { send(res, 404, { ok: false, error: "not_found" }); return; }
      send(res, 200, { ok: true });
      return;
    }

    send(res, 405, { ok: false, error: "method_not_allowed" });
  } catch (err) {
    send(res, 500, { ok: false, error: "server_error" });
  }
};
