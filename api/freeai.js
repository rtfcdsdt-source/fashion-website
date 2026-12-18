// api/freeai.js — Free AI Chat ka EK HI server endpoint.
// Vercel Hobby plan mein max 12 Serverless Functions hote hain — isliye Free AI Chat
// ke aath kaam (live search + permanent chat + permanent memory + video samajh + photo samajh
// + Instagram token exchange + YouTube search + music dhun) ek hi file mein hain.
// Route ?fn= se:
//   POST /api/freeai?fn=search {q} → {ok, results: [{title, snippet, link}]} (Serper Google Search)
//   GET  /api/freeai?fn=chat&code=... → chat load karo (admin/owner)
//   POST /api/freeai?fn=chat {code, messages} → chat save karo (admin/owner)
//   POST /api/freeai?fn=chat&action=clear {code} → chat delete karo (admin/owner)
//   GET  /api/freeai?fn=memory&code=... → yaadein load karo (admin/owner)
//   POST /api/freeai?fn=memory {code, memories} → yaadein save karo (admin/owner)
//   POST /api/freeai?fn=memory&action=clear {code} → yaadein delete karo (admin/owner).
//   Chat/memory ka DUSRA raasta (har user ke liye): Google login ka access token
//   bhejo — POST body mein {gtoken, ...} ya GET par "Authorization: Bearer <token>"
//   header. Server token ko Google tokeninfo se jaanchta hai; sahi token par chat
//   us user ki apni key "user:<google-sub>" par save/load hoti hai (har device par
//   wahi chat). Galat/expire token par 401 — shared "main" chat par fallback NAHI.
//   POST /api/freeai?fn=video {video: {mimeType, data}} → {ok, text} (Gemini video samajh, no admin code)
//   POST /api/freeai?fn=photo {image: {mimeType, data}, question?} → {ok, text} (Gemini photo samajh, no admin code)
//   POST /api/freeai?fn=ig-exchange {code, redirect_uri} → {ok, access_token, user_id, expires_in} (Instagram Login token, no admin code)
//   POST /api/freeai?fn=youtube {q} → {ok, results: [{videoId, title, channel, link}]} (YouTube search, no admin code)
//   POST /api/freeai?fn=music {prompt} → {ok, audio: "data:audio/wav;base64,...", duration: 10} (MusicGen dhun, no admin code)
//   POST /api/freeai?fn=tts {text} → {ok, audio: "data:audio/flac;base64,...", mime: "audio/flac"} (MMS-TTS Hindi awaaz, no admin code)
//   POST /api/freeai?fn=answer {messages} → {ok, text, via} (jawab ka backup: Groq → Gemini → OpenRouter, no admin code)
//   GET  /api/freeai?fn=ktv-feed → K TV apni likhi khabar post (machine, neeche dekho)
// Env: SERPER_API_KEY (search) + DATABASE_URL (ya POSTGRES_URL / NEON_DATABASE_URL) + REELS_ADMIN_CODE + GEMINI_API_KEY (video + photo + jawab backup) + IG_APP_ID + IG_APP_SECRET (Instagram exchange) + YOUTUBE_API_KEY (YouTube search) + HF_API_TOKEN (MusicGen dhun + Awaaz banao TTS — Hugging Face ka free token) + GROQ_API_KEY (jawab backup, optional) + OPENROUTER_API_KEY (jawab backup, optional).
// Storage: Neon Postgres over its raw HTTP /sql endpoint (no npm packages).
// Chat limit: max 100 messages, har message max 4000 chars, total max ~200,000 chars.
// Memory limit: max 30 yaadein, har yaad max 500 chars, total max ~50,000 chars.
// NOTE: Mera AI (meraai-chat.js / meraai-memory.js) jaisa hi bunyadi dhancha hai.
// Chat/memory ki pehchan ke do raaste hain: (1) Google login — har user ki chat
// uski apni key "user:<sub>" par (neeche resolveStoreKey dekho); (2) owner ka
// admin code — purani fixed key ("main") par, bilkul pehle jaisa.
// Search mein koi admin code nahi chahiye (Mera AI ki live search ki tarah public feature);
// chat/memory bina Google token ya admin code ke padh/save nahi ho sakte.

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

const { checkAdmin } = require("../lib/admin-auth");

function cleanMessages(messages) {
  if (!Array.isArray(messages)) return null;
  const out = [];
  for (const m of messages) {
    if (!m || typeof m.text !== "string") continue;
    const role = m.role === "assistant" ? "assistant" : "user";
    const text = m.text.slice(0, 4000);
    if (!text.trim()) continue;
    out.push({ role: role, text: text });
  }
  return out.slice(-100);
}

function cleanMemories(memories) {
  if (!Array.isArray(memories)) return null;
  const out = [];
  for (const m of memories) {
    if (typeof m !== "string") continue;
    const text = m.trim().slice(0, 500);
    if (!text) continue;
    out.push(text);
  }
  return out.slice(0, 30);
}

const KEY = "main";

// ---- Google login wali pehchan (chat/memory ka per-user save, batch 5) ----
// Client Google Identity Services se access token laata hai (scope: sirf
// openid email profile). Server us token ko Google ke tokeninfo se jaanchta
// hai — token isi site ke OAuth client ke liye bana ho (audience/issued_to
// ka milan) aur expire na hua ho, tabhi uske Google sub ko pehchan mana jata
// hai aur chat "user:<sub>" key par save hoti hai. Client ID public hai
// (page ke GIS config mein bhi wahi dikhta hai) — secret nahi hai.
const GOOGLE_CLIENT_ID = "463015858598-mhp99at2ecutc0b81r24afica9c06p04.apps.googleusercontent.com";

async function verifyGoogleToken(token) {
  if (!token || typeof token !== "string") return null;
  try {
    const r = await fetch("https://oauth2.googleapis.com/tokeninfo?access_token=" + encodeURIComponent(token.trim()), { signal: AbortSignal.timeout(5000) });
    if (!r || !r.ok) return null;
    const j = await r.json().catch(function () { return null; });
    if (!j || typeof j !== "object") return null;
    const aud = typeof j.audience === "string" ? j.audience : (typeof j.issued_to === "string" ? j.issued_to : "");
    if (aud !== GOOGLE_CLIENT_ID) return null;
    const expIn = parseInt(j.expires_in, 10);
    if (!isNaN(expIn) && expIn <= 0) return null;
    const sub = (typeof j.user_id === "string" && j.user_id) ? j.user_id : (typeof j.sub === "string" ? j.sub : "");
    if (!sub) return null;
    return { sub: sub, email: typeof j.email === "string" ? j.email : "" };
  } catch (e) { return null; }
}

function googleTokenFromReq(req, body) {
  let tok = "";
  try {
    const auth = (req && req.headers && (req.headers.authorization || req.headers.Authorization)) || "";
    if (typeof auth === "string" && auth.toLowerCase().indexOf("bearer ") === 0) tok = auth.slice(7).trim();
  } catch (e) { tok = ""; }
  if (!tok && body && typeof body.gtoken === "string") tok = body.gtoken.trim();
  return tok;
}

// Chat/Memory ke liye storage key tay karo:
//  - Google token diya gaya ho → use jaancho; sahi ho to "user:<sub>",
//    galat/expire ho to 401 (shared "main" chat par KABHI chup-chaap fallback nahi).
//  - Token na ho → purana owner raasta: admin code sahi ho to "main", warna 401.
// Key mile to wahi return hoti hai; 401 bhej diya ho to null.
async function resolveStoreKey(req, res, body, codeParam) {
  const gtok = googleTokenFromReq(req, body);
  if (gtok) {
    const who = await verifyGoogleToken(gtok);
    if (!who) {
      send(res, 401, { ok: false, error: "Google login ki jaanch nahi ho payi — token galat hai ya expire ho gaya hai. Dobara Google se login karo." });
      return null;
    }
    return "user:" + who.sub;
  }
  const auth = await checkAdmin(req, req.method === "GET" ? null : body);
  const codeOk = auth.ok;
  if (!codeOk) {
    send(res, 401, { ok: false, error: "Admin code galat hai ya diya hi nahi gaya." });
    return null;
  }
  return KEY;
}

// ---- Live search (Serper.dev; key na ho ya fail ho → khaali results, chat kabhi nahi rukta) ----
async function handleSearch(req, res) {
  if (req.method !== "POST") {
    send(res, 405, { ok: false, error: "Sirf POST chalega." });
    return;
  }
  const body = await readBody(req);
  const q = typeof (body && body.q) === "string" ? body.q.trim().slice(0, 200) : "";
  if (!q) {
    send(res, 400, { ok: false, error: "Kya dhoondhna hai, wo likho." });
    return;
  }
  const key = process.env.SERPER_API_KEY;
  if (!key || !String(key).trim()) {
    send(res, 200, { ok: true, results: [], note: "Live search band hai — server par search ki chaabi (SERPER_API_KEY) set nahi hai." });
    return;
  }
  try {
    const r = await fetch("https://google.serper.dev/search", {
      method: "POST",
      headers: { "X-API-KEY": String(key).trim(), "Content-Type": "application/json" },
      body: JSON.stringify({ q: q, gl: "in", hl: "en", num: 5 }),
      signal: AbortSignal.timeout(3000)
    });
    if (!r || !r.ok) {
      send(res, 200, { ok: true, results: [], note: "Search service ne mana kiya" + (r ? " (HTTP " + r.status + ")" : "") + " — is baar live results nahi mile." });
      return;
    }
    let d = null;
    try { d = await r.json(); } catch (e) { d = null; }
    if (!d || typeof d !== "object") {
      send(res, 200, { ok: true, results: [], note: "Search se kharab jawab aaya — is baar live results nahi mile." });
      return;
    }
    const out = [];
    if (d.answerBox) {
      const ab = d.answerBox;
      const aText = ab.answer || ab.snippet || ab.title || "";
      if (aText) out.push({ title: "Seedha jawab", snippet: String(aText).slice(0, 220) });
    }
    const org = Array.isArray(d.organic) ? d.organic : [];
    for (let i = 0; i < org.length && out.length < 5; i++) {
      const o = org[i] || {};
      if (!o.title) continue;
      out.push({ title: String(o.title).slice(0, 120), snippet: String(o.snippet || "").slice(0, 220), link: String(o.link || "") });
    }
    send(res, 200, { ok: true, results: out });
  } catch (e) {
    const note = (e && e.name === "TimeoutError")
      ? "Search mein samay khatm ho gaya (timeout) — is baar live results nahi mile."
      : "Search se jod nahi paya (network) — is baar live results nahi mile.";
    send(res, 200, { ok: true, results: [], note: note });
  }
}

// ---- Permanent chat (table freeai_chats) ----
// Pehchan: Google token → key "user:<sub>"; warna admin code → key "main" (owner).
async function handleChat(req, res, action, codeParam) {
  const connString = getConnString();
  if (!connString) {
    send(res, 503, { ok: false, error: "Server par database set nahi hai — ye suvidha abhi band hai." });
    return;
  }
  const body = req.method === "POST" ? await readBody(req) : null;
  const storeKey = await resolveStoreKey(req, res, body, codeParam);
  if (!storeKey) return; // 401 jawab resolveStoreKey ne bhej diya hai
  try {
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS freeai_chats (key TEXT PRIMARY KEY, messages TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())",
      []
    );

    if (req.method === "GET" && action === "") {
      const rows = await neonQuery(
        connString,
        "SELECT messages FROM freeai_chats WHERE key = $1",
        [storeKey]
      );
      let messages = [];
      if (rows[0] && typeof rows[0].messages === "string") {
        try {
          const parsed = JSON.parse(rows[0].messages);
          if (Array.isArray(parsed)) messages = parsed;
        } catch (e) { messages = []; }
      }
      send(res, 200, { ok: true, messages: messages });
      return;
    }

    if (req.method === "POST" && action === "") {
      const cleaned = cleanMessages(body && body.messages);
      if (cleaned === null) {
        send(res, 400, { ok: false, error: "Messages sahi roop mein nahi aaye." });
        return;
      }
      const json = JSON.stringify(cleaned);
      if (json.length > 200000) {
        send(res, 400, { ok: false, error: "Data bahut bada hai — seema se zyada hai." });
        return;
      }
      await neonQuery(
        connString,
        "INSERT INTO freeai_chats (key, messages, updated_at) VALUES ($1,$2,now()) ON CONFLICT (key) DO UPDATE SET messages = EXCLUDED.messages, updated_at = now()",
        [storeKey, json]
      );
      send(res, 200, { ok: true, count: cleaned.length });
      return;
    }

    if (req.method === "POST" && action === "clear") {
      await neonQuery(
        connString,
        "DELETE FROM freeai_chats WHERE key = $1",
        [storeKey]
      );
      send(res, 200, { ok: true });
      return;
    }

    send(res, 405, { ok: false, error: "Ye tareeka (method) nahi chalta — GET ya POST bhejo." });
  } catch (err) {
    send(res, 500, { ok: false, error: "Database se jod nahi paya — chat save/load nahi ho paya. Dobara try karo." });
  }
}

// ---- Permanent memory (table freeai_memory) ----
// Pehchan chat wali hi hai (resolveStoreKey): Google token → "user:<sub>",
// warna admin code → "main". Dono handler ek hi storage/key pattern par hain,
// isliye per-user keying yahan bhi waisa hi lagaya gaya hai (batch 5).
async function handleMemory(req, res, action, codeParam) {
  const connString = getConnString();
  if (!connString) {
    send(res, 503, { ok: false, error: "Server par database set nahi hai — ye suvidha abhi band hai." });
    return;
  }
  const body = req.method === "POST" ? await readBody(req) : null;
  const storeKey = await resolveStoreKey(req, res, body, codeParam);
  if (!storeKey) return; // 401 jawab resolveStoreKey ne bhej diya hai
  try {
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS freeai_memory (key TEXT PRIMARY KEY, memories TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())",
      []
    );

    if (req.method === "GET" && action === "") {
      const rows = await neonQuery(
        connString,
        "SELECT memories FROM freeai_memory WHERE key = $1",
        [storeKey]
      );
      let memories = [];
      if (rows[0] && typeof rows[0].memories === "string") {
        try {
          const parsed = JSON.parse(rows[0].memories);
          if (Array.isArray(parsed)) memories = parsed;
        } catch (e) { memories = []; }
      }
      send(res, 200, { ok: true, memories: memories });
      return;
    }

    if (req.method === "POST" && action === "") {
      const cleaned = cleanMemories(body && body.memories);
      if (cleaned === null) {
        send(res, 400, { ok: false, error: "Yaadein sahi roop mein nahi aayi." });
        return;
      }
      const json = JSON.stringify(cleaned);
      if (json.length > 50000) {
        send(res, 400, { ok: false, error: "Data bahut bada hai — seema se zyada hai." });
        return;
      }
      await neonQuery(
        connString,
        "INSERT INTO freeai_memory (key, memories, updated_at) VALUES ($1,$2,now()) ON CONFLICT (key) DO UPDATE SET memories = EXCLUDED.memories, updated_at = now()",
        [storeKey, json]
      );
      send(res, 200, { ok: true, count: cleaned.length });
      return;
    }

    if (req.method === "POST" && action === "clear") {
      await neonQuery(
        connString,
        "DELETE FROM freeai_memory WHERE key = $1",
        [storeKey]
      );
      send(res, 200, { ok: true });
      return;
    }

    send(res, 405, { ok: false, error: "Ye tareeka (method) nahi chalta — GET ya POST bhejo." });
  } catch (err) {
    send(res, 500, { ok: false, error: "Database se jod nahi paya — yaadein save/load nahi ho payin. Dobara try karo." });
  }
}

// POST /api/freeai?fn=video {video: {mimeType, data}} → {ok, text} (Gemini video samajh).
// Key sirf server-side GEMINI_API_KEY se aati hai — page mein kabhi nahi hoti.
// Video file kahin save ya log nahi hoti; sirf is ek call mein Gemini ko jaati hai.
// Limit: MP4/WebM/MOV, base64 max ~3.5MB (~2.6MB binary). Video Gemini ko nahi
// bheja ja sakta to backup chain bhi nahi chalti (backup sirf text samajhte hain).
const VIDEO_MIMES = { "video/mp4": 1, "video/webm": 1, "video/quicktime": 1 };
const VIDEO_MODEL = "gemini-3.5-flash";
const VIDEO_MAX_B64 = 3500000;

// Gemini fetch, EK retry ke saath — pehli koshish timeout/network par fail ho
// to ek baar aur try (flaw 18). Har koshish 4.5s ki hai taaki do koshish mil
// kar bhi Vercel Hobby ki ~10s function deewar ke andar rahen; purani ek hi
// 9s wali koshish mein retry ki koi jagah hi nahi bachi thi. HTTP jawab mil
// jaye (kisi bhi status ka) to wahi asal jawab hai — us par retry nahi hota,
// uski wajah handler mein status ke saath naam se aati hai.
async function fetchGeminiRetry(url, payload) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": (process.env.GEMINI_API_KEY || "").trim() }, body: JSON.stringify(payload), signal: AbortSignal.timeout(25000) });
    } catch (e) { /* timeout / network — dusri koshish, phir null */ }
  }
  return null;
}

async function handleVideo(req, res) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return send(res, 405, { ok: false, error: "Sirf POST chalega." }); }
  const key = process.env.GEMINI_API_KEY || "";
  if (!key.trim()) return send(res, 503, { ok: false, error: "Video samajh abhi set nahi hua hai — server par AI ki chaabi (GEMINI_API_KEY) set nahi hai." });
  const body = await readBody(req);
  const v = body && body.video;
  if (!v || typeof v !== "object" || typeof v.mimeType !== "string" || typeof v.data !== "string") {
    return send(res, 400, { ok: false, error: "Video sahi tareeke se nahi bheji gayi." });
  }
  const mime = v.mimeType.trim().toLowerCase();
  let data = v.data.trim();
  const prefix = data.match(/^data:[a-z0-9]+\/[a-z0-9.+-]+;base64,/i);
  if (prefix) data = data.slice(prefix[0].length);
  if (!VIDEO_MIMES[mime]) return send(res, 400, { ok: false, error: "Ye video format nahi chalta. MP4 / WebM / MOV bhejo." });
  if (!data || !/^[A-Za-z0-9+/=_-]+$/.test(data)) return send(res, 400, { ok: false, error: "Video ka data kharab hai. Dobara bhejkar try karo." });
  if (data.length > VIDEO_MAX_B64) return send(res, 400, { ok: false, error: "Video bahut badi hai. Chhoti video bhejkar try karo." });
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" + VIDEO_MODEL + ":generateContent?key=" + encodeURIComponent(key.trim());
  const payload = {
    systemInstruction: { parts: [{ text: "Tum ek video samajhne wale helper ho. Jawab HINGLISH mein, chhota aur seedha do. Jo dikhe aur sunai de, wahi batao — andaza mat lagao." }] },
    contents: [{ role: "user", parts: [
      { text: "Is video ko dekh kar aur sun kar Hinglish mein batao:\n1) Video mein kya ho raha hai — scenes kya-kya hain\n2) Koi bol raha hai to kya bol raha hai\n3) Video kis baare mein lagta hai\nJo dikhe/sunai na de, use ghado mat — imaandaari se bolo ki pata nahi chal raha." },
      { inlineData: { mimeType: mime, data: data } }
    ] }],
    generationConfig: { temperature: 0.7, maxOutputTokens: 1024 }
  };
  const upstream = await fetchGeminiRetry(url, payload);
  if (!upstream) return send(res, 504, { ok: false, error: "Gemini se samay par jawab nahi aaya — do koshishon mein bhi samay khatm ho gaya (timeout). Dobara try karo." });
  if (upstream.status === 429) return send(res, 429, { ok: false, error: "Free limit poori ho gayi hai. Thodi der ruk kar dobara try karo." });
  if (!upstream.ok) {
    if (upstream.status === 400 || upstream.status === 403) return send(res, 502, { ok: false, error: "AI ki chaabi ya setting mein gadbad hai (HTTP " + upstream.status + ")." });
    return send(res, 502, { ok: false, error: "Upar wali service (Gemini) ne mana kiya — HTTP " + upstream.status + ". Thodi der baad dobara try karo." });
  }
  let parsed = null;
  try { parsed = await upstream.json(); } catch (e) { parsed = null; }
  let text = "";
  try {
    const parts = parsed && parsed.candidates && parsed.candidates[0] && parsed.candidates[0].content && parsed.candidates[0].content.parts;
    if (Array.isArray(parts)) text = parts.map(function (p) { return p && typeof p.text === "string" ? p.text : ""; }).join("").trim();
  } catch (e) { text = ""; }
  if (!text) return send(res, 502, { ok: false, error: "Gemini ne khali jawab diya. Dobara try karo." });
  return send(res, 200, { ok: true, text: text });
}

// POST /api/freeai?fn=photo {image: {mimeType, data}, question?} → {ok, text} (Gemini photo samajh).
// Key sirf server-side GEMINI_API_KEY se aati hai — page mein kabhi nahi hoti.
// Photo kahin save ya log nahi hoti; sirf is ek call mein Gemini ko jaati hai.
// Limit: JPEG/PNG/WebP/GIF, base64 max ~3.5MB (~2.6MB binary). Photo Gemini ko nahi
// bheja ja sakta to backup chain bhi nahi chalti (backup sirf text samajhte hain).
const PHOTO_MIMES = { "image/jpeg": 1, "image/png": 1, "image/webp": 1, "image/gif": 1 };
const PHOTO_MODEL = "gemini-3.5-flash";
const PHOTO_MAX_B64 = 3500000;

async function handlePhoto(req, res) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return send(res, 405, { ok: false, error: "Sirf POST chalega." }); }
  const key = process.env.GEMINI_API_KEY || "";
  if (!key.trim()) return send(res, 503, { ok: false, error: "Photo samajh abhi set nahi hua hai — server par AI ki chaabi (GEMINI_API_KEY) set nahi hai." });
  const body = await readBody(req);
  const v = body && body.image;
  if (!v || typeof v !== "object" || typeof v.mimeType !== "string" || typeof v.data !== "string") {
    return send(res, 400, { ok: false, error: "Photo sahi tareeke se nahi bheji gayi." });
  }
  const mime = v.mimeType.trim().toLowerCase();
  let data = v.data.trim();
  const prefix = data.match(/^data:[a-z0-9]+\/[a-z0-9.+-]+;base64,/i);
  if (prefix) data = data.slice(prefix[0].length);
  if (!PHOTO_MIMES[mime]) return send(res, 400, { ok: false, error: "Ye photo format nahi chalta. JPEG / PNG / WebP / GIF bhejo." });
  if (!data || !/^[A-Za-z0-9+/=_-]+$/.test(data)) return send(res, 400, { ok: false, error: "Photo ka data kharab hai. Dobara bhejkar try karo." });
  if (data.length > PHOTO_MAX_B64) return send(res, 400, { ok: false, error: "Photo bahut badi hai. Chhoti photo bhejkar try karo." });
  const question = (body && typeof body.question === "string") ? body.question.trim().slice(0, 500) : "";
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" + PHOTO_MODEL + ":generateContent?key=" + encodeURIComponent(key.trim());
  const payload = {
    systemInstruction: { parts: [{ text: "Tum ek photo samajhne wale helper ho. Jawab HINGLISH mein, chhota aur seedha do. Photo mein jo dikhe, wahi batao — andaza mat lagao, kuch ghado mat." }] },
    contents: [{ role: "user", parts: [
      { text: question ? ("Is photo ko dekh kar is sawal ka jawab Hinglish mein do: " + question + "\nPhoto mein jo dikhe usi se jawab do — jo na dikhe, use ghado mat, imaandaari se bolo ki pata nahi chal raha.") : "Is photo mein kya-kya dikh raha hai, Hinglish mein batao:\n1) Photo mein kya hai — cheezein, log, jagah\n2) Photo mein likha hua text ho to woh bhi padh kar batao\n3) Photo kis baare mein lagta hai\nJo na dikhe, use ghado mat — imaandaari se bolo ki pata nahi chal raha." },
      { inlineData: { mimeType: mime, data: data } }
    ] }],
    generationConfig: { temperature: 0.7, maxOutputTokens: 1024 }
  };
  const upstream = await fetchGeminiRetry(url, payload);
  if (!upstream) return send(res, 504, { ok: false, error: "Gemini se samay par jawab nahi aaya — do koshishon mein bhi samay khatm ho gaya (timeout). Dobara try karo." });
  if (upstream.status === 429) return send(res, 429, { ok: false, error: "Free limit poori ho gayi hai. Thodi der ruk kar dobara try karo." });
  if (!upstream.ok) {
    if (upstream.status === 400 || upstream.status === 403) return send(res, 502, { ok: false, error: "AI ki chaabi ya setting mein gadbad hai (HTTP " + upstream.status + ")." });
    return send(res, 502, { ok: false, error: "Upar wali service (Gemini) ne mana kiya — HTTP " + upstream.status + ". Thodi der baad dobara try karo." });
  }
  let parsed = null;
  try { parsed = await upstream.json(); } catch (e) { parsed = null; }
  let text = "";
  try {
    const parts = parsed && parsed.candidates && parsed.candidates[0] && parsed.candidates[0].content && parsed.candidates[0].content.parts;
    if (Array.isArray(parts)) text = parts.map(function (p) { return p && typeof p.text === "string" ? p.text : ""; }).join("").trim();
  } catch (e) { text = ""; }
  if (!text) return send(res, 502, { ok: false, error: "Gemini ne khali jawab diya. Dobara try karo." });
  return send(res, 200, { ok: true, text: text });
}


async function handleIgPost(req,res){
 if(req.method!=="POST") return send(res,405,{ok:false,error:"Sirf POST chalega."});
 const tok=(process.env.IG_TOKEN||"").trim(); const uid=(process.env.IG_USER_ID||"17841448556883140").trim();
 if(!tok) return send(res,503,{ok:false,error:"Instagram chaabi set nahi hai."});
 const body=await readBody(req); const img=body&&body.image_url; const cap=(body&&body.caption)||"Fashion Goals";
 if(!img) return send(res,400,{ok:false,error:"Photo link nahi mila."});
 try{
  const r=await fetch("https://graph.facebook.com/v21.0/"+uid+"/media",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({image_url:img,caption:cap,access_token:tok}),signal:AbortSignal.timeout(20000)});
  const j=await r.json().catch(()=>null);
  if(!j||!j.id) return send(res,502,{ok:false,error:(j&&j.error&&j.error.message)||"Instagram ne photo nahi li."});
  for(let i=0;i<10;i++){ await new Promise(r=>setTimeout(r,3000));
   const sr=await fetch("https://graph.facebook.com/v21.0/"+j.id+"?fields=status_code&access_token="+encodeURIComponent(tok),{signal:AbortSignal.timeout(10000)});
   const sj=await sr.json().catch(()=>null);
   if(sj&&sj.status_code==="FINISHED") break;
   if(sj&&sj.status_code==="ERROR") return send(res,502,{ok:false,error:"Instagram ne photo reject kar di."});
  }
  const pr=await fetch("https://graph.facebook.com/v21.0/"+uid+"/media_publish",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({creation_id:j.id,access_token:tok}),signal:AbortSignal.timeout(20000)});
  const pj=await pr.json().catch(()=>null);
  if(!pj||!pj.id) return send(res,502,{ok:false,error:(pj&&pj.error&&pj.error.message)||"Publish nahi hua."});
  return send(res,200,{ok:true,id:pj.id});
 }catch(e){ return send(res,504,{ok:false,error:"Instagram se jod nahi paya."}); }
}

// POST /api/freeai?fn=ig-exchange {code, redirect_uri} → {ok, access_token, user_id, expires_in}.
// Instagram Login: OAuth code → short token (api.instagram.com) → 60-day long token (graph.instagram.com).
// App secret server par hi rehta hai, page mein kabhi nahi jata. No admin code (per-user flow).
async function handleIgExchange(req, res) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return send(res, 405, { ok: false, error: "Sirf POST chalega." }); }
  const appId = (process.env.IG_APP_ID || "").trim();
  const appSecret = (process.env.IG_APP_SECRET || "").trim();
  if (!appId || !appSecret) return send(res, 503, { ok: false, error: "Instagram abhi set nahi hua hai — Meta app ka App ID aur Secret Vercel mein daalna baki hai." });
  const body = await readBody(req);
  const code = (body && typeof body.code === "string") ? body.code.trim() : "";
  const redirectUri = (body && typeof body.redirect_uri === "string") ? body.redirect_uri.trim().slice(0, 500) : "";
  if (!code || !redirectUri) return send(res, 400, { ok: false, error: "Login code nahi mila. Dobara Instagram jodo dabao." });
  let shortTok = null, userId = "";
  try {
    const r1 = await fetch("https://api.instagram.com/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: appId, client_secret: appSecret, grant_type: "authorization_code", redirect_uri: redirectUri, code: code }),
      signal: AbortSignal.timeout(9000)
    });
    const j1 = await r1.json().catch(function () { return null; });
    if (!r1.ok || !j1 || !j1.access_token) return send(res, 502, { ok: false, error: "Instagram se token nahi mila — code galat ya expire ho gaya. Dobara jodo dabao." });
    shortTok = j1.access_token; userId = String(j1.user_id || "");
  } catch (e) {
    if (e && e.name === "TimeoutError") return send(res, 504, { ok: false, error: "Instagram se samay par jod nahi paya — samay khatm ho gaya (timeout). Dobara try karo." });
    return send(res, 504, { ok: false, error: "Instagram se jod nahi paya (network). Thodi der baad dobara try karo." });
  }
  try {
    const url2 = "https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=" + encodeURIComponent(appSecret) + "&access_token=" + encodeURIComponent(shortTok);
    const r2 = await fetch(url2, { signal: AbortSignal.timeout(9000) });
    const j2 = await r2.json().catch(function () { return null; });
    if (!r2.ok || !j2 || !j2.access_token) return send(res, 200, { ok: true, access_token: shortTok, user_id: userId, expires_in: 3600, short_lived: true });
    return send(res, 200, { ok: true, access_token: j2.access_token, user_id: userId, expires_in: (j2.expires_in || 5184000), short_lived: false });
  } catch (e) {
    return send(res, 200, { ok: true, access_token: shortTok, user_id: userId, expires_in: 3600, short_lived: true });
  }
}

// ---- YouTube search (YouTube Data API v3; key na ho → 503, chat kabhi nahi rukta) ----
async function handleYoutube(req, res) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return send(res, 405, { ok: false, error: "Sirf POST chalega." }); }
  const key = (process.env.YOUTUBE_API_KEY || "").trim();
  if (!key) return send(res, 503, { ok: false, error: "YouTube search abhi set nahi hua hai — YouTube Data API ki key Vercel mein daalni baki hai." });
  const body = await readBody(req);
  const q = typeof (body && body.q) === "string" ? body.q.trim().slice(0, 200) : "";
  if (!q) return send(res, 400, { ok: false, error: "Kya dhoondhna hai, wo likho." });
  try {
    const url = "https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&maxResults=5&q=" + encodeURIComponent(q) + "&key=" + encodeURIComponent(key);
    const r = await fetch(url, { signal: AbortSignal.timeout(9000) });
    const j = await r.json().catch(function () { return null; });
    if (!j) return send(res, 502, { ok: false, error: "YouTube se kharab jawab aaya — dobara try karo." });
    if (!r.ok) {
      const reasons = (j.error && Array.isArray(j.error.errors)) ? j.error.errors : [];
      const quota = r.status === 429 || reasons.some(function (x) { return x && (x.reason === "quotaExceeded" || x.reason === "dailyLimitExceeded"); });
      if (quota) return send(res, 429, { ok: false, error: "YouTube ka kota khatm ho gaya hai — thodi der ya kal dobara try karo." });
      return send(res, 502, { ok: false, error: "Upar wali service (YouTube) ne mana kiya — HTTP " + r.status + ". Dobara try karo." });
    }
    if (!Array.isArray(j.items)) return send(res, 502, { ok: false, error: "YouTube se kharab jawab aaya — dobara try karo." });
    const results = j.items.map(function (it) {
      var id = it && it.id && it.id.videoId ? String(it.id.videoId) : "";
      var sn = (it && it.snippet) || {};
      return { videoId: id, title: String(sn.title || ""), channel: String(sn.channelTitle || ""), link: id ? "https://www.youtube.com/watch?v=" + id : "" };
    }).filter(function (x) { return !!x.videoId; });
    return send(res, 200, { ok: true, results: results });
  } catch (e) {
    if (e && e.name === "TimeoutError") return send(res, 504, { ok: false, error: "YouTube se samay par jod nahi paya — samay khatm ho gaya (timeout). Dobara try karo." });
    return send(res, 504, { ok: false, error: "YouTube se jod nahi paya (network) — thodi der baad dobara try karo." });
  }
}

// MusicGen (Hugging Face) — 10 second ki bina-lyrics dhun banao.
// POST /api/freeai?fn=music {prompt} → {ok, audio: "data:audio/wav;base64,...", duration: 10}
// Free tier: token-based (HF_API_TOKEN, bina card), ~100 dhun/roz, max 30s;
// yahan 10s mangte hain taaki Vercel ki 10s wall mein jawab aa jaye (garam model ~5-10s).
// Model musicgen-small (300M) — dhun hi banata hai, gaata nahi (no vocals/lyrics).
async function handleMusic(req, res) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return send(res, 405, { ok: false, error: "Sirf POST chalega." }); }
  const key = (process.env.HF_API_TOKEN || "").trim();
  if (!key) return send(res, 503, { ok: false, error: "no_token" });
  const body = await readBody(req);
  const prompt = typeof (body && body.prompt) === "string" ? body.prompt.trim().slice(0, 200) : "";
  if (!prompt) return send(res, 400, { ok: false, error: "Kis mood ki dhun chahiye, wo likho." });
  try {
    const r = await fetch("https://router.huggingface.co/hf-inference/models/facebook/musicgen-small", {
      method: "POST",
      headers: { "Authorization": "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ inputs: prompt, parameters: { max_new_tokens: 500 } }),
      signal: AbortSignal.timeout(9000),
    });
    if (r.status === 401 || r.status === 403) return send(res, 401, { ok: false, error: "bad_token" });
    if (r.status === 429) return send(res, 429, { ok: false, error: "limit" });
    if (r.status === 503) {
      let est = 20;
      try { const j = await r.clone().json(); if (j && j.estimated_time) est = Math.ceil(Number(j.estimated_time) || 20); } catch (e) {}
      return send(res, 503, { ok: false, error: "loading", retry_after: Math.min(Math.max(est, 5), 60) });
    }
    if (!r.ok) return send(res, 502, { ok: false, error: "MusicGen ne mana kiya (HTTP " + r.status + ") — thodi der baad dobara try karo." });
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length) return send(res, 502, { ok: false, error: "MusicGen se khaali jawab mila — dobara try karo." });
    if (buf.length > 4000000) return send(res, 502, { ok: false, error: "Dhun bahut badi ban gayi — chhoti prompt se dobara try karo." });
    return send(res, 200, { ok: true, audio: "data:audio/wav;base64," + buf.toString("base64"), duration: 10 });
  } catch (e) {
    if (e && e.name === "TimeoutError") return send(res, 504, { ok: false, error: "MusicGen se samay par jod nahi paya — samay khatm ho gaya (timeout). Dobara try karo." });
    return send(res, 504, { ok: false, error: "MusicGen se jod nahi paya (network) — thodi der baad dobara try karo." });
  }
}

// Awaaz banao (Hugging Face MMS-TTS Hindi) — likha hua text Hindi awaaz mein.
// POST /api/freeai?fn=tts {text} → {ok, audio: "data:audio/flac;base64,...", mime: "audio/flac"}
// Model facebook/mms-tts-hin (VITS) — MusicGen wali hi chaabi (HF_API_TOKEN).
// Text seema 500 akshar (client bhi rokta hai). Model thanda (cold) ho to HF
// 503 deta hai — thoda ruk kar EK retry, phir saaf Hindi wajah. Dhun ki tarah
// jawab data-URL audio mein aata hai taaki client seedha player + download
// dono mein use kar sake. Har koshish 4s ki hai — do koshish + intezaar mil
// kar bhi Vercel Hobby ki ~10s function deewar ke andar rahe.
async function handleTts(req, res) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return send(res, 405, { ok: false, error: "Sirf POST chalega." }); }
  const key = (process.env.HF_API_TOKEN || "").trim();
  if (!key) return send(res, 503, { ok: false, error: "Awaaz banao abhi set nahi hua hai — server par Hugging Face ki chaabi (HF_API_TOKEN) set nahi hai." });
  const body = await readBody(req);
  const text = typeof (body && body.text) === "string" ? body.text.trim() : "";
  if (!text) return send(res, 400, { ok: false, error: "Jo bulwana hai, wo text likho." });
  if (text.length > 500) return send(res, 400, { ok: false, error: "Text bahut lamba hai — ek baar mein 500 akshar se zyada nahi chalega. Chhota karke bhejo." });
  const url = "https://router.huggingface.co/hf-inference/models/facebook/mms-tts-hin";
  function callHf() {
    return fetch(url, {
      method: "POST",
      headers: { "Authorization": "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ inputs: text }),
      signal: AbortSignal.timeout(4000)
    });
  }
  let r = null;
  try {
    r = await callHf();
    if (r && r.status === 503) {
      await new Promise(function (resolve) { setTimeout(resolve, 1500); });
      r = await callHf();
    }
  } catch (e) {
    if (e && e.name === "TimeoutError") return send(res, 504, { ok: false, error: "Awaaz wali service se samay par jod nahi paya — samay khatm ho gaya (timeout). Dobara try karo." });
    return send(res, 504, { ok: false, error: "Awaaz wali service se jod nahi paya (network) — thodi der baad dobara try karo." });
  }
  if (!r) return send(res, 504, { ok: false, error: "Awaaz wali service se jod nahi paya — dobara try karo." });
  if (r.status === 503) return send(res, 503, { ok: false, error: "Awaaz wala model abhi taiyaar ho raha hai — 1 minute baad dobara try karo." });
  if (r.status === 401 || r.status === 403) return send(res, 401, { ok: false, error: "Hugging Face ki chaabi (HF_API_TOKEN) galat lagti hai — server par sahi token daalna hoga." });
  if (r.status === 429) return send(res, 429, { ok: false, error: "Awaaz banane ki free limit abhi poori ho gayi hai — thodi der baad dobara try karo." });
  if (!r.ok) return send(res, 502, { ok: false, error: "Awaaz wali service ne mana kiya (HTTP " + r.status + ") — thodi der baad dobara try karo." });
  const ctype = (r.headers && typeof r.headers.get === "function") ? (r.headers.get("content-type") || "") : "";
  if (ctype.indexOf("application/json") !== -1) return send(res, 502, { ok: false, error: "Awaaz wali service se ajeeb jawab aaya — dobara try karo." });
  const buf = Buffer.from(await r.arrayBuffer());
  if (!buf.length) return send(res, 502, { ok: false, error: "Awaaz wali service se khaali jawab mila — dobara try karo." });
  if (buf.length > 4000000) return send(res, 502, { ok: false, error: "Awaaz bahut badi ban gayi — chhota text bhejkar dobara try karo." });
  return send(res, 200, { ok: true, audio: "data:audio/flac;base64," + buf.toString("base64"), mime: "audio/flac" });
}

// Jawab ka backup — Pollinations band/slow ho to client yahan aata hai.
// Chain: Groq (chaabi ho tabhi) → Gemini → OpenRouter. Har koshish ki chhoti
// seema hai aur kul samay Vercel Hobby ki ~10s deewar ke andar rakha hai.
// POST /api/freeai?fn=answer {messages:[{role,content}]} → {ok, text, via}
async function handleAnswer(req, res) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return send(res, 405, { ok: false, error: "Sirf POST chalega." }); }
  const body = await readBody(req);
  let msgs = (body && Array.isArray(body.messages)) ? body.messages : [];
  msgs = msgs.filter(function (m) { return m && typeof m.content === "string" && m.content.trim(); }).slice(-24)
    .map(function (m) { return { role: (m.role === "assistant" || m.role === "system") ? m.role : "user", content: String(m.content).slice(0, 8000) }; });
  if (!msgs.length) return send(res, 400, { ok: false, error: "Sawal nahi mila." });
  const t0 = Date.now();
  const tries = [];

  // 1) Groq — sabse tez (chaabi Vercel mein GROQ_API_KEY ho tabhi)
  const gkey = (process.env.GROQ_API_KEY || "").trim();
  if (gkey) {
    try {
      const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "Authorization": "Bearer " + gkey, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "openai/gpt-oss-20b", messages: msgs, temperature: 0.7, max_tokens: 4096 }),
        signal: AbortSignal.timeout(3500)
      });
      if (r.ok) {
        const j = await r.json().catch(function () { return null; });
        const ch = j && j.choices && j.choices[0];
        const msg = ch && ch.message;
        const t = msg && (msg.content || msg.reasoning || "");
        if (!t) ktvLastWriteError = (ktvLastWriteError ? ktvLastWriteError + "," : "") +
          "openrouter-khaali-" + ((ch && ch.finish_reason) || "?");
        if (typeof t === "string" && t.trim()) return send(res, 200, { ok: true, text: t.trim(), via: "groq" });
        tries.push("groq:empty");
      } else tries.push("groq:http-" + r.status);
    } catch (e) { tries.push("groq:timeout"); }
  } else tries.push("groq:no-key");

  // 2) Gemini — wahi chaabi jo photo/video mein lagti hai
  const gemKey = (process.env.GEMINI_API_KEY || "").trim();
  if (gemKey && (Date.now() - t0) < 6000) {
    try {
      const sys = msgs.filter(function (m) { return m.role === "system"; }).map(function (m) { return m.content; }).join("\n\n");
      const contents = msgs.filter(function (m) { return m.role !== "system"; }).map(function (m) { return { role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }; });
      const payload = { contents: contents, generationConfig: { maxOutputTokens: 512, temperature: 0.7, thinkingConfig: { thinkingLevel: "minimal" } } };
      if (sys) payload.systemInstruction = { parts: [{ text: sys }] };
      const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": gemKey },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(25000)
      });
      if (r.ok) {
        const j = await r.json().catch(function () { return null; });
        const parts = j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts;
        const t = Array.isArray(parts) ? parts.map(function (p) { return (p && p.text) || ""; }).join("") : "";
        if (typeof t === "string" && t.trim()) return send(res, 200, { ok: true, text: t.trim(), via: "gemini" });
        tries.push("gemini:empty");
      } else tries.push("gemini:http-" + r.status);
    } catch (e) { tries.push("gemini:timeout"); }
  } else tries.push(gemKey ? "gemini:no-time" : "gemini:no-key");

  // 3) OpenRouter — free Nemotron model
  const okey = (process.env.OPENROUTER_API_KEY || "").trim();
  if (okey && (Date.now() - t0) < 7000) {
    try {
      const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": "Bearer " + okey, "HTTP-Referer": "https://free-ai-chat-silk.vercel.app/", "X-Title": "Free AI Chat" },
        body: JSON.stringify({ model: orModel, messages: msgs, temperature: 0.7, max_tokens: 1024 }),
        signal: AbortSignal.timeout(2500)
      });
      if (r.ok) {
        const j = await r.json().catch(function () { return null; });
        const ch = j && j.choices && j.choices[0];
        const msg = ch && ch.message;
        const t = msg && (msg.content || msg.reasoning || "");
        if (!t) ktvLastWriteError = (ktvLastWriteError ? ktvLastWriteError + "," : "") +
          "openrouter-khaali-" + ((ch && ch.finish_reason) || "?");
        if (typeof t === "string" && t.trim()) return send(res, 200, { ok: true, text: t.trim(), via: "openrouter" });
        tries.push("openrouter:empty");
      } else tries.push("openrouter:http-" + r.status);
    } catch (e) { tries.push("openrouter:timeout"); }
  } else tries.push(okey ? "openrouter:no-time" : "openrouter:no-key");

  return send(res, 502, { ok: false, error: "Backup AI se bhi jawab nahi aaya — thodi der baad dobara try karo.", tries: tries });
}


// ---- K TV apni likhi khabar machine (Shiva order 2026-12-17) ----
// Uske shabd: khabar duniya me jo ho raha hai uski ho, lekin
// likhi hamari apni ho, dusron ki copy na ho. Roz subah se raat
// tak har ghante nayi post.
// Tareeka: ye machine bharosemand khabar source (RSS) padhti hai,
// phir AI se APNE shabdon me post likhwati hai aur database me
// rakhti hai. K TV Feed wahi post dikhati hai. Post purani ho
// (55 minute se zyada) aur subah 6 se raat 11 ke beech ka samay
// ho to nayi post khud ban jati hai — Shiva ko tap nahi karna.
// Machine atak jaye to purani apni post hi dikhti hai, dusron ki
// copy wali post kabhi wapas nahi aati.
// GET /api/freeai?fn=ktv-feed            -> post list (nayi upar)
// GET /api/freeai?fn=ktv-feed&slug=...   -> ek post
// GET /api/freeai?fn=ktv-feed&sitemap=1  -> slug + taarikh list
const KTV_GN = "https://news.google.com/rss";
const KTV_GN_Q = "?hl=hi&gl=IN&ceid=IN:hi";
const KTV_SOURCES = [
  { name: "BBC Hindi", cat: "TAZA KHABAR", url: "https://feeds.bbci.co.uk/hindi/rss.xml" },
  { name: "Dainik Bhaskar", cat: "BHARAT", url: "https://www.bhaskar.com/rss-v1--category-1061.xml" },
  { name: "Aaj Tak", cat: "TAZA KHABAR", url: "https://www.aajtak.in/rssfeeds?id=home" },
  { name: "Amar Ujala", cat: "TAZA KHABAR", url: "https://www.amarujala.com/rss/breaking-news.xml" },
  { name: "", cat: "TAKNEEK / LAUNCH", url: KTV_GN + "/headlines/section/topic/TECHNOLOGY" + KTV_GN_Q },
  { name: "", cat: "DUNIYA", url: KTV_GN + "/headlines/section/topic/WORLD" + KTV_GN_Q },
  { name: "", cat: "CRICKET / KHEL", url: KTV_GN + "/headlines/section/topic/SPORTS" + KTV_GN_Q },
  { name: "", cat: "FILM", url: KTV_GN + "/headlines/section/topic/ENTERTAINMENT" + KTV_GN_Q },
  { name: "", cat: "PAISA", url: KTV_GN + "/headlines/section/topic/BUSINESS" + KTV_GN_Q },
  { name: "", cat: "MAUSAM", url: KTV_GN + "/search?q=" + encodeURIComponent("मौसम when:1d") + "&hl=hi&gl=IN&ceid=IN:hi" },
];
function ktvDecode(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(Number(n)); })
    .replace(/&#x([0-9a-fA-F]+);/g, function (_, n) { return String.fromCharCode(parseInt(n, 16)); })
    .replace(/&amp;/g, "&");
}
function ktvStrip(s) { return ktvDecode(s).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim(); }
function ktvTag(block, tag) {
  const m = block.match(new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "i"));
  return m ? m[1] : "";
}
// Photo jitni badi mile wahi lagao (Shiva, 2026-12-17): Google
// badi saaf photo pasand karta hai. Jahan photo ka bada roop pakka
// milta hai wahi lo; chhoti hi mile to wahi, galat photo kabhi nahi.
function ktvBigImage(u) {
  u = ktvDecode(String(u || "")).trim();
  if (u.indexOf("//") === 0) u = "https:" + u;
  if (!/^https?:\/\//i.test(u) || /\.(svg|gif)(\?|$)/i.test(u)) return "";
  if (/logo|favicon|placeholder|default[-_]?image/i.test(u)) return "";
  // NDTV ki photo bahar khulti nahi (403) — use asli photo mat mano,
  // apni sangrah photo lagegi (ktvApniPhoto)
  if (/ndtvimg\.com/i.test(u)) return "";
  // BBC: chhoti thumbnail ki jagah 976 chaudi wali
  u = u.replace(/ichef\.bbci\.co\.uk\/ace\/(?:ws|standard)\/\d+\//, "ichef.bbci.co.uk/ace/ws/976/");
  // Bhaskar: thumb wala kata roop hatao, asal badi photo lo
  u = u.replace(/images\.bhaskarassets\.com\/thumb\/\d+x\d+\//, "images.bhaskarassets.com/");
  // Chaudaai wale nishan (w=, width=) chhote hon to bada karo,
  // lekin dastakhat wale link ko mat chhuo, wo toot jayega
  if (!/[?&](sig|signature|token|expires|key)=/i.test(u)) {
    u = u.replace(/([?&](?:w|width)=)(\d+)/gi, function (_, p, n) {
      return p + Math.max(Number(n), 1600);
    });
  }
  return u;
}
function ktvImage(block) {
  // Saari uplabdh photo dekho, sabse chaudi wali chuno
  const cands = [];
  const tagRe = /<(?:media:content|media:thumbnail|enclosure)\b[^>]*>/gi;
  let m;
  while ((m = tagRe.exec(block))) {
    const url = (m[0].match(/\burl=["']([^"']+)["']/i) || [])[1];
    if (!url) continue;
    const w = Number((m[0].match(/\bwidth=["'](\d+)["']/i) || [])[1] || 0);
    cands.push({ url: url, w: w });
  }
  const dec = ktvDecode(block);
  const imgRe = /<img\b[^>]*>/gi;
  while ((m = imgRe.exec(dec))) {
    const srcset = (m[0].match(/\bsrcset=["']([^"']+)["']/i) || [])[1];
    if (srcset) {
      srcset.split(",").forEach(function (part) {
        const bits = part.trim().split(/\s+/);
        const w = bits[1] && /^\d+w$/.test(bits[1]) ? Number(bits[1].slice(0, -1)) : 0;
        if (bits[0]) cands.push({ url: bits[0], w: w });
      });
    }
    const src = (m[0].match(/\bsrc=["']([^"']+)["']/i) || [])[1];
    if (src) cands.push({ url: src, w: Number((m[0].match(/\bwidth=["'](\d+)["']/i) || [])[1] || 0) });
  }
  let best = "", bestW = -1;
  for (const c of cands) {
    const u = ktvBigImage(c.url);
    if (!u) continue;
    // Chaudaai na likhi ho to bhi chalegi, lekin likhi hui badi
    // chaudaai wali ko pehle rakho
    const w = c.w || 1;
    if (w > bestW) { bestW = w; best = u; }
  }
  return best;
}
function ktvParseFeed(xml, src) {
  const items = [];
  const blocks = String(xml || "").split(/<item[\s>]/i).slice(1);
  for (const raw of blocks.slice(0, 14)) {
    const block = raw.split(/<\/item>/i)[0];
    let title = ktvStrip(ktvTag(block, "title"));
    const link = ktvStrip(ktvTag(block, "link"));
    const time = Date.parse(ktvStrip(ktvTag(block, "pubDate")) || ktvStrip(ktvTag(block, "dc:date")));
    if (!title || !link || !time) continue;
    let source = src.name;
    const srcTag = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i);
    if (srcTag) source = ktvStrip(srcTag[1]) || source;
    if (source && title.length > source.length + 3 &&
        title.slice(-(source.length + 3)).toLowerCase() === (" - " + source).toLowerCase()) {
      title = title.slice(0, -(source.length + 3)).trim();
    }
    let summary = ktvStrip(ktvTag(block, "description"));
    if (/news\.google\.com/.test(block) && summary.indexOf(title.slice(0, 25)) !== -1) summary = "";
    if (summary === title) summary = "";
    if (summary.indexOf(title) === 0) summary = summary.slice(title.length).replace(/^[\s:–—-]+/, "").trim();
    if (summary.length < 30) summary = "";
    items.push({ title: title, summary: summary.slice(0, 600), image: ktvImage(block),
      link: link, source: source || "Khabar", cat: src.cat, time: time });
  }
  return items;
}
async function ktvFetchSource(src) {
  try {
    const r = await fetch(src.url, {
      signal: AbortSignal.timeout(3500),
      headers: { "user-agent": "Mozilla/5.0 (compatible; KTVFeed/1.0; +https://k-tv-phi.vercel.app)",
        "accept": "application/rss+xml, application/xml, text/xml, */*" },
    });
    if (!r.ok) return [];
    return ktvParseFeed(await r.text(), src);
  } catch (e) { return []; }
}
// Khabar ke asal page se usi khabar ki photo (og:image) laao.
// RSS me photo na ho (Aaj Tak, Amar Ujala, Google News) to ye
// raasta hai. Photo na mile ya site roke to khaali — galat photo
// kabhi nahi, rang wala card hi rahega.
async function ktvFetchOgImage(link) {
  try {
    if (!/^https?:\/\//i.test(link || "")) return "";
    const r = await fetch(link, {
      signal: AbortSignal.timeout(25000), redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Mobile Safari/537.36",
        "accept": "text/html,application/xhtml+xml" },
    });
    if (!r.ok) return "";
    const html = (await r.text()).slice(0, 400000);
    // Page par jitni badi-photo wale nishan hon sab dekho, sabse
    // chaudi wali chuno (og:image:width saath likha hota hai)
    const metas = html.match(/<meta\b[^>]*>/gi) || [];
    const cands = [];
    let pendingW = 0;
    for (const tag of metas) {
      const prop = ((tag.match(/\b(?:property|name)=["']([^"']+)["']/i) || [])[1] || "").toLowerCase();
      const content = (tag.match(/\bcontent=["']([^"']+)["']/i) || [])[1] || "";
      if (!content) continue;
      if (prop === "og:image" || prop === "og:image:url" || prop === "twitter:image") {
        cands.push({ url: content, w: pendingW });
        pendingW = 0;
      } else if (prop === "og:image:width") {
        const w = Number(content) || 0;
        if (cands.length && !cands[cands.length - 1].w) cands[cands.length - 1].w = w;
        else pendingW = w;
      }
    }
    let best = "", bestW = -1;
    for (const c of cands) {
      let u = ktvDecode(c.url).trim();
      try { u = new URL(u, r.url || link).href; } catch (e) { continue; }
      u = ktvBigImage(u);
      if (!u) continue;
      const w = c.w || 1;
      if (w > bestW) { bestW = w; best = u; }
    }
    return best;
  } catch (e) { return ""; }
}
// Purani post jinme photo nahi hai, unme asal khabar ke page se
// photo bhar do. Ek baar me kuch hi, aur 10 minute me ek baar hi
// koshish — Feed slow na ho. Photo mil jaye to hamesha ke liye
// database me reh jati hai.
let ktvLastPhotoTry = 0;
async function ktvBackfillImages(conn) {
  const now = Date.now();
  if (now - ktvLastPhotoTry < 10 * 60000) return;
  ktvLastPhotoTry = now;
  try {
    const rows = await neonQuery(conn,
      "SELECT id, source_link FROM ktv_feed_posts WHERE image IS NULL OR image='' ORDER BY created_at DESC LIMIT 6", []);
    if (!rows.length) return;
    await Promise.all(rows.map(async function (r) {
      const img = await ktvFetchOgImage(r.source_link);
      if (img) {
        try {
          await neonQuery(conn, "UPDATE ktv_feed_posts SET image=$1 WHERE id=$2", [img, r.id]);
        } catch (e) { /* agli baar phir koshish hogi */ }
      }
    }));
  } catch (e) { /* photo na bhare to Feed phir bhi chale */ }
}
function ktvNorm(s) {
  return String(s || "").toLowerCase().replace(/[^\p{L}\p{N} ]/gu, " ").replace(/\s+/g, " ").trim();
}
function ktvSlug(title) {
  const base = ktvNorm(title).replace(/ /g, "-").slice(0, 60).replace(/-+$/, "") || "khabar";
  return base + "-" + Date.now().toString(36);
}
function ktvIstHour(t) {
  const h = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", hour: "numeric", hour12: false })
    .format(new Date(t));
  return Number(h) % 24;
}
async function ktvEnsureTable(conn) {
  await neonQuery(conn,
    "CREATE TABLE IF NOT EXISTS ktv_feed_posts (" +
    "id SERIAL PRIMARY KEY, slug TEXT UNIQUE NOT NULL, cat TEXT, title TEXT, summary TEXT, " +
    "body TEXT, image TEXT, source TEXT, source_link TEXT UNIQUE, source_title TEXT, " +
    "source_time BIGINT, created_at BIGINT)", []);
  await neonQuery(conn,
    "CREATE TABLE IF NOT EXISTS ktv_feed_state (id INT PRIMARY KEY, last_attempt BIGINT)", []);
}
async function ktvAskAi(prompt) {
  // Pehle OpenRouter (muft model), phir Gemini. Ek atak jaye to dusra.
  const okey = (process.env.OPENROUTER_API_KEY || "").trim();
  const orModels = ["z-ai/glm-5.3:free", "nvidia/nemotron-3.5-lightning:free"];
  for (const orModel of (okey ? orModels : [])) {
    try {
      const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { "Authorization": "Bearer " + okey, "Content-Type": "application/json",
          "HTTP-Referer": "https://k-tv-phi.vercel.app/", "X-Title": "K TV Feed" },
        body: JSON.stringify({ model: orModel,
          messages: [{ role: "user", content: prompt }], temperature: 0.6, max_tokens: 4000, reasoning: { exclude: true } }),
        signal: AbortSignal.timeout(16000) });
      if (r.ok) {
        const j = await r.json().catch(function () { return null; });
        const ch = j && j.choices && j.choices[0];
        const msg = ch && ch.message;
        const t = msg && (msg.content || msg.reasoning || "");
        if (!t) ktvLastWriteError = (ktvLastWriteError ? ktvLastWriteError + "," : "") +
          "openrouter-khaali-" + ((ch && ch.finish_reason) || "?");
        if (typeof t === "string" && t.trim()) return t;
      }
      ktvLastWriteError = (ktvLastWriteError ? ktvLastWriteError + "," : "") + "openrouter-http-" + r.status;
    } catch (e) { ktvLastWriteError = (ktvLastWriteError ? ktvLastWriteError + "," : "") + "openrouter-timeout"; }
  }
  const key = (process.env.GEMINI_API_KEY || "").trim();
  if (key) {
    try {
      const r = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=" + encodeURIComponent(key),
        { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }],
            generationConfig: { temperature: 0.6, maxOutputTokens: 750, responseMimeType: "application/json" } }),
          signal: AbortSignal.timeout(12000) });
      if (r.ok) {
        const j = await r.json().catch(function () { return null; });
        const parts = j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts;
        const t = Array.isArray(parts) ? parts.map(function (x) { return (x && x.text) || ""; }).join("") : "";
        if (t.trim()) return t;
      }
      ktvLastWriteError = (ktvLastWriteError ? ktvLastWriteError + "," : "") + "gemini-http-" + r.status;
    } catch (e) { ktvLastWriteError = (ktvLastWriteError ? ktvLastWriteError + "," : "") + "gemini-timeout"; }
  }
  return "";
}
async function ktvWritePost(item) {
  const prompt =
    "Tum K TV ke khabar likhne wale ho. Neeche ek taza khabar ki jaankari di hai jo " +
    item.source + " se mili hai. Isi khabar ko APNE shabdon me, asaan Roman Hindi me likho.\n" +
    "Sakht niyam:\n" +
    "1. Heading aur har line apne shabdon me ho, di gayi heading ya line copy mat karo.\n" +
    "2. Sirf wahi tathya likho jo neeche diye hain. Naya naam, ginti, daam, taarikh ya wajah mat jodo.\n" +
    "3. Ginti ya daam pakka na lage to 'lagbhag' ya 'abhi pakka nahi' jaisa sach likho.\n" +
    "4. Jaankari kam ho to post chhoti rakho aur sach likho ki abhi itni hi jaankari mili hai.\n" +
    "5. Kisi party ya paksh ki tarafdari mat karo, khabar seedhi rakho.\n" +
    "Jawab sirf JSON me do: {\"title\":\"apni heading, 12 shabd se zyada nahi\", " +
    "\"summary\":\"2-3 line ki baat\", \"body\":[\"pehla paragraph\",\"dusra paragraph\",\"teesra paragraph\"]}\n\n" +
    "Khabar ki heading: " + item.title + "\n" +
    "Khabar ki jaankari: " + (item.summary || "(sirf heading mili hai)") + "\n" +
    "Vishay: " + item.cat;
  try {
    const text = await ktvAskAi(prompt);
    if (!text) return null;
    const clean = text.replace(/<think>[\s\S]*?<\/think>/gi, "");
    const start = clean.lastIndexOf('{"title"');
    const jsonText = clean.slice(start === -1 ? clean.indexOf("{") : start, clean.lastIndexOf("}") + 1);
    const out = JSON.parse(jsonText);
    const title = String(out.title || "").trim().slice(0, 160);
    const summary = String(out.summary || "").trim().slice(0, 420);
    const body = (Array.isArray(out.body) ? out.body : [])
      .map(function (x) { return String(x || "").trim().slice(0, 900); })
      .filter(function (x) { return x.length > 20; }).slice(0, 4);
    if (title.length < 12 || summary.length < 30 || !body.length) { ktvLastWriteError = "chhota-jawab"; return null; }
    if (ktvNorm(title) === ktvNorm(item.title)) { ktvLastWriteError = "copy-heading"; return null; }
    return { title: title, summary: summary, body: body.join("\n\n") };
  } catch (e) { ktvLastWriteError = "likhai-fail"; return null; }
}
let ktvLastWriteError = "";
async function ktvGenerate(conn, force) {
  const now = Date.now();
  const state = await neonQuery(conn, "SELECT last_attempt FROM ktv_feed_state WHERE id=1", []);
  const lastAttempt = state.length ? Number(state[0].last_attempt || 0) : 0;
  if (!force && now - lastAttempt < 10 * 60000) return { ok: false, reason: "thodi-der-ruko" };
  if (force && now - lastAttempt < 45000) return { ok: false, reason: "thodi-der-ruko" };
  await neonQuery(conn,
    "INSERT INTO ktv_feed_state (id, last_attempt) VALUES (1, $1) " +
    "ON CONFLICT (id) DO UPDATE SET last_attempt=$1", [now]);
  const recent = await neonQuery(conn,
    "SELECT cat, source_link, source_title FROM ktv_feed_posts ORDER BY created_at DESC LIMIT 300", []);
  const usedLinks = new Set(recent.map(function (r) { return r.source_link; }));
  const usedTitles = recent.map(function (r) { return ktvNorm(r.source_title).slice(0, 60); });
  const lastCats = recent.slice(0, 2).map(function (r) { return r.cat; });
  const results = await Promise.all(KTV_SOURCES.map(ktvFetchSource));
  let all = [];
  results.forEach(function (items) { all = all.concat(items); });
  const seen = new Set();
  all = all.filter(function (it) {
    if (it.time > now + 3600000 || it.time < now - 36 * 3600000) return false;
    if (usedLinks.has(it.link)) return false;
    const k = ktvNorm(it.title).slice(0, 60);
    if (!k || seen.has(k) || usedTitles.indexOf(k) !== -1) return false;
    seen.add(k);
    return true;
  });
  // Achhi khabar pehle: jaankari wali, photo wali, tazi, aur vishay ghumta rahe
  all.sort(function (a, b) {
    function score(it) {
      let s = 0;
      if (it.summary) s += 40;
      if (it.image) s += 35;
      if (lastCats.indexOf(it.cat) === -1) s += 18;
      s += Math.max(0, 24 - (now - it.time) / 3600000);
      return s;
    }
    return score(b) - score(a);
  });
  for (const item of all.slice(0, 2)) {
    if (!item.image) item.image = await ktvFetchOgImage(item.link);
    const written = await ktvWritePost(item);
    if (!written) continue;
    try {
      await neonQuery(conn,
        "INSERT INTO ktv_feed_posts (slug, cat, title, summary, body, image, source, source_link, source_title, source_time, created_at) " +
        "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [ktvSlug(written.title), item.cat, written.title, written.summary, written.body,
         item.image || "", item.source, item.link, item.title, item.time, Date.now()]);
      return { ok: true, candidates: all.length };
    } catch (e) { /* wahi khabar pehle se hai, agli dekho */ }
  }
  return { ok: false, reason: ktvLastWriteError || "koi-khabar-nahi", candidates: all.length };
}
// Apni banayi photo ka sangrah (Shiva order 2026-12-17): har ghante
// nayi photo banana machine ke bas me nahi, isliye vishay ke hisaab
// se taiyaar photo K TV site par rakhi hain. Niyam: pehle khabar ki
// asli badi photo; wo na mile ya photo wali site rok de (NDTV ki
// photo 403 deti hai) to vishay se milti apni photo. Galat photo
// kabhi nahi — Ramayana wali sirf Ramayana khabar par.
function ktvApniPhoto(cat, title) {
  const t = String(title || "").toLowerCase();
  const c = String(cat || "").toUpperCase();
  const base = "https://k-tv-phi.vercel.app/feed-photos/";
  if (/ramayana|ramayan/.test(t)) return base + "ramayana.jpg";
  if (/phone|mobile|smartphone|vivo|samsung|iphone|oneplus|realme|redmi|oppo|pixel/.test(t) ||
      c.indexOf("TAKNEEK") !== -1 || c.indexOf("COMPANY") !== -1) return base + "phone.jpg";
  if (c.indexOf("CRICKET") !== -1 || c.indexOf("KHEL") !== -1) return base + "cricket.jpg";
  return base + "bharat.jpg";
}
function ktvPostOut(r) {
  let image = ktvBigImage(r.image || "");
  if (!image || /ndtvimg\.com/i.test(image)) image = ktvApniPhoto(r.cat, r.title);
  return { id: r.id, slug: r.slug, cat: r.cat, title: r.title, summary: r.summary,
    body: r.body, image: image, source: r.source, link: r.source_link,
    time: Number(r.created_at), sourceTime: Number(r.source_time || 0) };
}

// Shuruaat ki apni likhi post (demo wali, 17 Dec 2026) — table
// khaali ho tabhi judti hain, taaki Feed pehle din se bhari dikhe
// aur AI atak jaye to bhi apni post dikhti rahe.
const KTV_SEED = [{"cat":"COMPANY · LAUNCH","title":"vivo ka naya phone aaj aa raha hai, camera aur battery par sabse zyada zor","summary":"vivo aaj dopahar 12 baje apna V80 FE phone India me utaarega. Isme ZEISS ke do 50 megapixel camera aur 7,000mAh ki badi battery di gayi hai. Daam abhi pakka nahi, lekin khabar hai ki shuruaat lagbhag 53 hazaar rupaye se ho sakti hai.","body":"Phone pasand karne walon ke liye aaj ka din khaas hai. vivo apna naya V80 FE aaj, 17 December ko dopahar 12 baje India me launch kar raha hai. Ye phone V80 wale bade model se thoda sasta rakha jayega, lekin company ne isme kuch cheezein bade phone jaisi hi di hain.\n\nSabse badi baat iska camera hai. Peeche ZEISS ke do camera hain, dono 50 megapixel ke — ek aam photo ke liye aur dusra chaudi photo ke liye. Aage selfie ke liye bhi 50 megapixel ka camera bataya gaya hai. Battery 7,000mAh ki hai, jo aam phone se kaafi badi hai, aur 90W ki tez charging bhi milegi, matlab phone jaldi bhar jayega.\n\nPhone ke andar MediaTek ka Dimensity 7400 Turbo processor hoga aur ye Android 17 par chalega. Screen 6.59 inch ki badi aur tez refresh wali batayi ja rahi hai. Phone Flipkart par milega aur teen rangon me aayega — laal, hara aur kaala.\n\nDaam ko lekar abhi company ne kuch pakka nahi kaha hai. Bahar aayi khabron ke hisaab se 8GB RAM wala model lagbhag 52,999 rupaye se shuru ho sakta hai. Asli daam aaj dopahar ke launch me hi saaf hoga, isliye kharidne ki soch rahe ho to dopahar tak rukna sahi rahega.","source":"Gadgets 360","link":"https://www.gadgets360.com/mobiles/news/vivo-v80-fe-price-in-india-storage-variants-leak-launch-12471140","agoHours":1},{"cat":"BHARAT","title":"Bharat aur Europe ke beech bada vyapaar samjhota ho gaya, kapde-joote walon ko fayda","summary":"Bharat ne Europe ke 27 deshon ke sangh ke saath bada vyapaar samjhota kar liya hai. Isse Bharat ka saaman Europe me sasta padega, khaaskar kapda, joota, zevar aur haath ki bani cheezein. Samjhota agle saal se lagu hone ki ummeed hai.","body":"Bharat aur Europe ke beech saalon se chal rahi baat-cheet aakhir rang laayi. Brussels me Bharat ne European Union, matlab Europe ke 27 deshon ke sangh, ke saath mukt vyapaar samjhote par dastakhat kar diye. Pradhan Mantri Narendra Modi khud wahan maujood the. Ye samjhota takreeban 2 arab logon ke bazaar ko jodta hai, isliye ise bahut bada mana ja raha hai.\n\nSeedhi baat ye hai ki ab Bharat se Europe jaane wale saaman par tax bahut kam ya khatm ho jayega. Kapda, taiyaar poshaak, joota-chappal, chamde ka saaman, zevar aur haath ki bani cheezon par ye fayda sabse zyada milega. Jab tax ghatega to Bharat ka saaman Europe me sasta padega aur wahan ke dukaan-daar zyada order de sakte hain. Isse yahan ki chhoti factoryon aur kaarigaron ko kaam milne ki ummeed hai.\n\nDusri taraf Europe se aane wali kuch cheezein, jaise badi gaadiyaan, machinein aur kuch khaane-peene ka saaman, Bharat me bhi sasti ho sakti hain, kyunki Bharat bhi un par tax kam karega.\n\nEk baat dhyaan rakhna — samjhota ho gaya hai, lekin lagu hone me abhi kuch mahine lagenge. Dono taraf ki manzoori ke baad ye agle saal ke beech tak shuru ho sakta hai. Fayda tabhi dikhega jab saaman asal me bina tax ke jaane lagega.","source":"Dainik Jagran","link":"https://www.jagran.com/world/other-india-and-european-union-fta-updates-signed-in-the-presence-of-pm-modi-and-antnio-costa-40471244.html","agoHours":3},{"cat":"DUNIYA","title":"Syria me UN ke shaanti sainik mare, Bharat ne kaha — jaanch ho aur zimmedaar pakde jayein","summary":"Syria ke dakshin hisse me UN ke thikaane par gola girne se Nepal ke shaanti sainikon ki jaan gayi aur kai ghayal hue. Israel ne kaha ki ye galti se hua. Bharat ne is par sakht narazgi jatayi aur poori jaanch ki maang ki.","body":"Duniya me shaanti banaye rakhne gaye sainikon par hi hamla ho gaya. Syria ke dakshin hisse me Sanyukt Rashtra, matlab UN, ke ek thikaane par top ka gola aa gira. Isme Nepal ke shaanti sainikon ki jaan chali gayi aur kai sainik ghayal ho gaye. Ye sainik wahan ladne nahi, Israel aur Syria ke beech shaanti par nazar rakhne ke liye tainaat the.\n\nIsrael ki fauj ne maana hai ki gola unhi ki taraf se chala tha, lekin unka kehna hai ki ye jaan-boojh kar nahi hua, galti se UN ke thikaane par ja gira. Unhone is par afsos jataya aur jaanch ki baat kahi hai.\n\nBharat ne is ghatna par sakht narazgi dikhayi hai. Videsh Mantralaya ne mare gaye sainikon ko shraddhanjali di, ghayalon ke jaldi theek hone ki kamna ki, aur kaha ki iski turant aur poori jaanch honi chahiye taaki zimmedaar logon ko saza mile. Bharat ka kehna hai ki UN ke sainikon aur unke thikaanon ki suraksha har haal me honi chahiye.\n\nNepal ne bhi is hamle ko galat bataya hai. Ab sabki nazar jaanch par hai — ki gola galti se gira ya laparwahi hui, aur aage aisi ghatna rokne ke liye kya kadam uthaye jayenge.","source":"Outlook India","link":"https://www.outlookindia.com/international/india-condemns-attack-un-peacekeepers-syria-nepalese-blue-helmets-undof","agoHours":5},{"cat":"CRICKET","title":"Rohit ke 179 run, Bharat ne Sri Lanka ko hara kar series barabar ki","summary":"Bengaluru me Bharat ne Sri Lanka ko 96 run se hara diya. Rohit Sharma ne 122 gendon me 179 run thoke, jisme 11 chhakke the. Is jeet ke saath series 1-1 se barabar ho gayi, aakhri match 19 December ko Ahmedabad me hoga.","body":"Pehla match haarne ke baad Bharatiya team ne Bengaluru me zor-daar wapsi ki. Dusre one-day match me Bharat ne Sri Lanka ko 96 run se hara diya aur teen match ki series 1-1 se barabar kar li. Ab series ka faisla aakhri match me hoga.\n\nMatch ke sabse bade hero Rohit Sharma rahe. Unhone 122 gendon me 179 run bana diye — 16 chauke aur 11 chhakke. Unki is toofani paari ke dum par Bharat ne 50 over me 8 wicket par 397 run ka bada score khada kiya. Itna bada peeche ka score dekh kar Sri Lanka ki team shuru se dabav me rahi.\n\nJawaab me Sri Lanka ki team 301 run par all-out ho gayi. Mohammed Siraj ne 3 wicket liye. Is jeet ke saath ek record bhi bana — Bharat kisi ek team ke khilaf 100 one-day match jeetne wali duniya ki pehli team ban gayi. Sri Lanka ke khilaf ye Bharat ki 100vi jeet thi.\n\nAb sabki nazar 19 December ko Ahmedabad me hone wale aakhri match par hai. Jo team wo match jeetegi, series usi ki hogi. Rohit jis form me hain, Bharat ke fans ko poori ummeed hai.","source":"Aaj Tak","link":"https://www.aajtak.in/sports/cricket/story/india-vs-sri-lanka-2nd-odi-live-cricket-score-ind-sl-match-bengaluru-tspoa-aksp-dskc-2723116-2026-12-16","agoHours":7},{"cat":"FILM","title":"'Ramayana: Part 1' aaj se phone aur TV par, Bhojpuri me bhi milegi","summary":"Ranbir Kapoor ki badi film 'Ramayana: Part 1' aaj 17 December se JioHotstar par aa gayi hai. Film saat bhashaon me hai, Bhojpuri bhi shaamil hai, aur isme kuch naye scene bhi jode gaye hain jo cinema me nahi dikhe the.","body":"Jo log cinema jaakar 'Ramayana: Part 1' nahi dekh paaye, unke liye khushkhabri hai. Ye film aaj, 17 December se JioHotstar par aa gayi hai. Ab ise ghar baithe phone ya TV par dekha ja sakta hai. Ek khaas baat ye hai ki ye JioHotstar ki pehli aisi film hai jo kiraye par lekar dekhni hogi, matlab sirf subscription se nahi chalegi, alag se paise dene honge.\n\nFilm saat bhashaon me rakhi gayi hai — Hindi, Tamil, Telugu, Kannada, Malayalam, English aur Bhojpuri. Bhojpuri me itni badi film milna khaas baat hai. Saath me isme kuch naye scene bhi jode gaye hain, jo cinema wale version me nahi the. Matlab jinhone film cinema me dekhi thi, unke liye bhi kuch naya hoga.\n\nFilm me Ranbir Kapoor Bhagwan Ram ke kirdaar me hain, Sai Pallavi Maa Sita bani hain, Yash Ravan ke roop me hain aur Sunny Deol Hanuman ji ke kirdaar me dikhe hain. Nirdeshak Nitesh Tiwari hain.\n\nCinema me is film ne duniya bhar me 1,900 crore rupaye se zyada kamaaye the. Ab dekhna ye hai ki ghar par dekhne walon ko ye kaisi lagti hai, khaaskar naye sceneon ke saath.","source":"NDTV India","link":"https://ndtv.in/bollywood/ranbir-kapoor-ramayana-unique-record-on-jiohotstar-ott-release-on-december-17-2026-in-7-languages-with-extended-edition-12473854","agoHours":2},{"cat":"MAUSAM","title":"Delhi me thand badhi, UP ke 21 jilon me kohre ki chetaavni","summary":"Delhi me paara 6.7 degree tak gir gaya, ye is season ki sabse thandi subah rahi. Uttar Pradesh ke 21 jilon me ghane kohre aur kadake ki thand ki chetaavni di gayi hai. Subah nikalne walon ko garam kapde aur savdhaani dono chahiye.","body":"December ke beech me thand ne apna asal rang dikhana shuru kar diya hai. Delhi me sabse kam taapmaan 6.7 degree tak gir gaya, jo is season ki ab tak ki sabse thandi subah rahi. Kuch ilaakon me paara 6.1 degree tak bhi gaya. Subah ke samay kai jagah kohra aur dhundh bhi dikhi.\n\nUttar Pradesh me haal aur bhi sakht hai. Mausam vibhaag ne 21 jilon me ghane kohre aur kadake ki thand ki chetaavni di hai. Kuch jilon me thand ki wajah se school bhi band karne pade. Kohre me sadak par dikhai kam deta hai, isliye subah gaadi chalane walon ko dheere aur savdhaani se chalna chahiye.\n\nDelhi me thand ke saath hawa bhi kharab hai. Hawa ki quality kharab wali shreni me hai, isliye subah-shaam bahar zyada der rehna theek nahi, khaaskar buzurgon aur saans ki takleef walon ke liye.\n\nAane wale kuch dinon me subah kohra aur thand bani rehne ki ummeed hai. Din me dhoop niklegi, lekin subah aur raat ki thithuran kam nahi hogi. Garam kapde nikaal lo, thand ab rukne wali nahi hai.","source":"ABP Live","link":"https://news.abplive.com/news/india/delhi-ncr-weather-up-weather-cold-wave-orange-alert-in-21-districts-fog-winter-news-1880334/amp","agoHours":4}];
async function ktvSeed(conn) {
  const rows = await neonQuery(conn, "SELECT COUNT(*) AS n FROM ktv_feed_posts", []);
  if (rows.length && Number(rows[0].n) > 0) return;
  const now = Date.now();
  for (const p of KTV_SEED) {
    const t = now - p.agoHours * 3600000;
    try {
      await neonQuery(conn,
        "INSERT INTO ktv_feed_posts (slug, cat, title, summary, body, image, source, source_link, source_title, source_time, created_at) " +
        "VALUES ($1,$2,$3,$4,$5,'',$6,$7,$8,$9,$10) ON CONFLICT (source_link) DO NOTHING",
        [ktvSlug(p.title), p.cat, p.title, p.summary, p.body, p.source, p.link, p.title, t, t]);
    } catch (e) { /* ek post na jude to baaki judein */ }
  }
}
// Shiva order 2026-12-17: ye khabar haath se Feed me daali gayi hai.
const KTV_MANUAL = {"cat": "TAKNEEK / LAUNCH", "title": "Meta ka Muse AI Bharat me aa gaya, WhatsApp par kaam karega", "summary": "Meta ne apna Muse AI agent Bharat me launch kar diya hai. Ye sirf jawab nahi deta, kharidari, safar ki booking aur email bhejne jaise kaam bhi kar sakta hai. Bharat me ye muft bhi hai aur paisa wale plan bhi hain.", "body": "Bharat ke phone chalane walon ke liye ek badi khabar hai. Facebook aur WhatsApp banane wali company Meta ne apna Muse AI agent Bharat me launch kar diya hai. Agent ka matlab hai aisa AI jo sirf sawaal ka jawab nahi deta, balki aapke kehne par kaam bhi karta hai.\n\nMuse se kharidari karwayi ja sakti hai, safar ki booking ho sakti hai aur email bhi bheja ja sakta hai. Ye app ke saath-saath WhatsApp par bhi chalega. Bharat me WhatsApp ke 50 crore se zyada log hain, isliye Meta ke liye ye sabse bada bazaar hai.\n\nDaam ki baat karein to Bharat me Muse muft bhi milega. Iske alava do paisa wale plan rakhe gaye hain — ek lagbhag 1,599 rupaye mahina aur dusra lagbhag 8,999 rupaye mahina. Muft wale me aam kaam ho jayenge, paisa wale me zyada suvidha milegi.\n\nEk baat aur hai. Kuch din pehle Meta ne dusri companyon ke AI agent ko WhatsApp se hata diya tha, jis par kuch deshon me sawaal uth rahe hain. Ab dekhna ye hai ki Bharat ke log Muse ko kitna apnaate hain, khaaskar jab ye seedha WhatsApp par milega.", "source": "Reuters", "link": "https://www.reuters.com/world/india/meta-launches-muse-ai-agent-india-days-after-booting-rival-agents-off-whatsapp-2026-12-16/"};
async function ktvManual(conn) {
  try {
    const rows = await neonQuery(conn, "SELECT id FROM ktv_feed_posts WHERE source_link=$1 LIMIT 1", [KTV_MANUAL.link]);
    if (rows.length) return;
    const now = Date.now();
    await neonQuery(conn,
      "INSERT INTO ktv_feed_posts (slug, cat, title, summary, body, image, source, source_link, source_title, source_time, created_at) " +
      "VALUES ($1,$2,$3,$4,$5,'',$6,$7,$8,$9,$10) ON CONFLICT (source_link) DO NOTHING",
      [ktvSlug(KTV_MANUAL.title), KTV_MANUAL.cat, KTV_MANUAL.title, KTV_MANUAL.summary, KTV_MANUAL.body, KTV_MANUAL.source, KTV_MANUAL.link, KTV_MANUAL.title, now, now]);
  } catch (e) { /* post na jude to Feed phir bhi chale */ }
}
async function handleKtvFeed(req, res) {
  if (req.method !== "GET") { res.setHeader("Allow", "GET"); return send(res, 405, { ok: false, error: "Sirf GET chalega." }); }
  const conn = getConnString();
  if (!conn) return send(res, 503, { ok: false, error: "Database set nahi hai." });
  const u = new URL(req.url, "http://localhost");
  const slug = u.searchParams.get("slug") || "";
  const force = u.searchParams.get("gen") === "1";
  try {
    await ktvEnsureTable(conn);
    await ktvSeed(conn);
    await ktvManual(conn);
    await ktvBackfillImages(conn);
    if (slug) {
      const rows = await neonQuery(conn, "SELECT * FROM ktv_feed_posts WHERE slug=$1 LIMIT 1", [slug]);
      if (!rows.length) return send(res, 404, { ok: false, error: "Post nahi mili." });
      return send(res, 200, { ok: true, post: ktvPostOut(rows[0]) });
    }
    if (u.searchParams.get("sitemap") === "1") {
      const rows = await neonQuery(conn,
        "SELECT slug, created_at FROM ktv_feed_posts ORDER BY created_at DESC LIMIT 500", []);
      return send(res, 200, { ok: true, posts: rows.map(function (r) {
        return { slug: r.slug, time: Number(r.created_at) }; }) });
    }
    const now = Date.now();
    const latest = await neonQuery(conn,
      "SELECT created_at FROM ktv_feed_posts ORDER BY created_at DESC LIMIT 1", []);
    const lastTime = latest.length ? Number(latest[0].created_at || 0) : 0;
    const hour = ktvIstHour(now);
    let genInfo = { ok: false, reason: "samay-nahi" };
    // Shiva 2026-12-17: Feed loading me bahut der lagti thi. Wajah ye thi ki
    // khabar purani hote hi pehle khulne wale ko nayi post banne tak rukna
    // padta tha (lagbhag ek minute). Ab aam khulne par post turant milti hai;
    // nayi post sirf machine wale ghante ke kaam se banti hai (gen=1).
    if (force && hour >= 6 && hour <= 23) {
      genInfo = await ktvGenerate(conn, force);
    }
    const rows = await neonQuery(conn,
      "SELECT * FROM ktv_feed_posts ORDER BY created_at DESC LIMIT 60", []);
    res.setHeader("Cache-Control", "public, s-maxage=120, stale-while-revalidate=600");
    return send(res, 200, { ok: true, generated: genInfo.ok, genReason: genInfo.reason || "", candidates: genInfo.candidates || 0, updatedAt: now,
      items: rows.map(ktvPostOut) });
  } catch (e) {
    return send(res, 502, { ok: false, error: "Feed machine abhi jawab nahi de rahi." });
  }
}

module.exports = async (req, res) => {
  // CORS: the standalone Free AI Chat app (own Vercel project / origin) calls
  // this endpoint cross-origin. No cookies are used (the admin code / Google
  // token travels in the POST body or the Authorization header), so a
  // permissive origin is safe here.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") { res.status(200).end(); return; }
    let fn = "";
  let action = "";
  let codeParam = "";
  try {
    const u = new URL(req.url, "http://localhost");
    fn = u.searchParams.get("fn") || "";
    action = u.searchParams.get("action") || "";
    codeParam = ""; // code ab link me nahi (sync 369)
  } catch (e) { /* keep defaults */ }

  if (fn === "search") return handleSearch(req, res);
  if (fn === "chat") return handleChat(req, res, action, codeParam);
  if (fn === "memory") return handleMemory(req, res, action, codeParam);
  if (fn === "video") return handleVideo(req, res);
  if (fn === "photo") return handlePhoto(req, res);
  if (fn === "ig-exchange") return handleIgExchange(req, res);
  if (fn === "ig-post") return handleIgPost(req, res);
  if (fn === "youtube") return handleYoutube(req, res);
  if (fn === "music") return handleMusic(req, res);
  if (fn === "tts") return handleTts(req, res);
  if (fn === "answer") return handleAnswer(req, res);
  if (fn === "ktv-feed") return handleKtvFeed(req, res);
  send(res, 400, { ok: false, error: "Ye kaam (fn) pehchana nahi gaya." });
};

// Groq chaabi live test 1797585136
