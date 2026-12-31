// api/orders.js — Orders API for the Fashion Goals website (order dashboard).
// Storage: Neon Postgres over its raw HTTP /sql endpoint (no npm packages).
// Env: DATABASE_URL (or POSTGRES_URL / NEON_DATABASE_URL) + REELS_ADMIN_CODE.
// POST /api/orders (no action) = save a new order (customer, no code needed).
// GET /api/orders?code=... = list all orders (admin code only).
// POST /api/orders?action=cancel {id:orderId} = customer cancel,
//   only while status is still "new" (before packed).
// POST /api/orders?action=status {code,id,status} = update status (admin only).
// POST /api/orders?action=delete {code,id} = delete an order (admin only).
// Status: new, packed, shipped, delivered, cancelled.
//
// Payment honesty (security fix 2026-12-12): the client-supplied payment
// label is NEVER trusted as proof of payment. "Advance" (UPI) and "COD"
// arrive unverified by design — Shiva confirms those on WhatsApp — so
// they are stored "(unverified)". Only a Razorpay claim carrying a
// signature that verifies here (same HMAC as api/razorpay-verify.js)
// stores "Razorpay (verified)"; a bad signature refuses the row.

const crypto = require("crypto");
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

// India-only delivery (Shiva, 2026-12-26): desh Vercel ke header
// se. Header na mile to khaali — tab order rokna mat, India wala
// galti se kabhi na ruke. Dukaan sabko dikhti hai, sirf order
// bahar wale ka rukta hai.
function countryFromReq(req) {
  const h = (req && req.headers) || {};
  const c = String(h["x-vercel-ip-country"] || h["cf-ipcountry"] || "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(c) ? c : "";
}
function outsideIndia(req) {
  const c = countryFromReq(req);
  return !!c && c !== "IN";
}


// ---- Server par fix daam (sync 369) ----
// Order ka daam browser se nahi liya jata. Client sirf productId
// bhejta hai; naam aur daam yahan server ki list se milte hain
// (wahi list jo Razorpay ke liye api/razorpay-order.js me hai).
// User ke jode product ("u-<n>") ka daam Neon user_products se.
const FEATURED_PRICES = {"flannel": "Red Check Flannel Shirt", "floral": "Floral Summer Shirt", "blue-jeans": "Classic Blue Jeans", "black-jeans": "Black Ripped Jeans", "light-jeans": "Light-Wash Ripped Jeans", "white-oxford": "White Oxford Shirt"};
const HOODIE_PRICES = {"h-76v4n1": ["Urban Style Men's Black Fleece Hoodie", 600], "h-IUYV52": ["Men's Solid Black Full Sleeve Hoodie", 600], "h-j0q7h7": ["Trendy Black Hoodie For Men - Warm Fleece Winter Wear", 500], "h-i17ffk": ["Men's Black Pullover Hoodie | Classic Solid Hooded Sweatshirt with Kangaroo Pock", 550], "h-ikyftq": ["Men's & Women's oversized hoodie sweatshirt | relaxed fit hooded pullover", 550], "h-IKXMDP": ["Men's hooded sweatshirt | plain full sleeve hoodie | premium cotton blend winter", 550], "h-I18GGR": ["Men's cotton hoodie sweatshirt pack of 1 | full Sleeve hooded neck Winter wear f", 500], "h-IHQJ6V": ["Regular Solid Hoodie | Men Plain Black Cotton Blend Sweatshirt", 550], "h-bda281": ["classic zipper men's hoodies and swetshirt", 550], "h-J0NWHV": ["Stylish hoodie for Men | plain solid full sleeve hooded sweatshirt", 550], "h-IDG51L": ["Streetwear Basic Hoodie | Men Women Solid Hooded Sweatshirt", 550], "h-I7KMVG": ["Relaxed Plain Hoodie | Unisex Men Women Sweatshirt", 550], "h-imqofq": ["Unisex Hoodie for Men & Women Full Sleeve Kangaroo Pocket", 550], "h-I35R11": ["Stylish Plain Hooded Sweatshirt | Men Women Basic Hoodie", 500], "h-IAOFYH": ["Natural Solid Hooded Sweatshirt | Unisex Plain Hoodie", 550], "h-IAD6X8": ["Natural Solid Hooded Sweatshirt | Unisex Plain Hoodie", 550], "h-IVUZXJ": ["Men Black Full Zip Winter Hoodie", 600], "h-bdb6x6": ["Men half zipper hoodies for men letast hoodies for boys", 550], "h-9jzpbs": ["Premium plain black hoodie for men & women", 550], "h-iv3y4m": ["Urban Men's Zip Up Hoodie – Premium Fleece Full Zip Hooded Sweatshirt, Casual Wi", 600], "h-9pmwhv": ["Men's Anime Printed Hoodie | One Piece Joy Boy Luffy Graphic Hoodie | Oversized ", 600], "h-a91vsp": ["Trendy Anime Printed Cotton Hoodie for Men | Oversized Luffy Graphic Hoodie | Wi", 600], "h-hkgrh2": ["Men Anime Itachi Uchiha Printed Hoodie for Men - Stylish Graphic Print Fleece Ho", 600], "h-itzbau": ["Unisex Black Anime Hoodie | Three Sword Samurai Back Print | Oversized Japanese ", 550], "h-IUIDHI": ["Men Black Gym Hoodie | Anime Muscular Warrior Back Print | Oversized Bodybuildin", 550], "h-gysdax": ["Men Black Printed Hooded Sweatshirt Car Design Full Sleeve Winter Hoodie", 600], "h-IL77IU": ["Black Spider Web Graphic Printed Oversized Hoodie for Men & Women", 550], "h-7ye28w": ["Trendy Mens Sweatshirts with Wolf Print", 550], "h-h6lcwt": ["Men's Oversized Graphic Printed Fleece Hoodie - Drop-Shoulder Warm Winter Sweats", 550], "h-b0yyi9": ["Classic Bear Graphic Print Premium Winter Hoodie for Men & Women", 500], "h-81oh6x": ["Trendy Batman Logo Black Hoodie for Men - Stylish Winter Wear Sweatshirt", 500], "h-62afgs": ["Men's Stylish Black Batman Printed Hoodie | Oversized Cotton Hoodie for Winter W", 600], "h-hwnxkj": ["Superhero Stylish Graphic Hoodies for Men", 600], "h-HZ1SHL": ["BLACK California EST. 1850 PoeticWork Oversized Hoodie for Men | Printed Streetw", 550], "h-7q8s5n": ["Sweatshirt For Men | Hoodies Sweatshirts for Mens", 600], "h-H9AWYT": ["Men Oversized Los Angeles Printed Hoodie | Black Hooded Sweatshirt", 600], "h-b5ohll": ["Men's Black Hoodie with Cute Bear Graphic Print", 550], "h-axeipq": ["Born to Rock Anime Hoodie | Men's Regular Fit Hoodie | Black Anime Hoodie for Me", 550], "h-hkhqd9": ["Unisex Black Dragon Printed Hoodie | Stylish Graphic Pullover Hoodie for Men & W", 550], "h-a9aaxv": ["Hoodie Black Universal Money Printed Hoodie For Mens", 600], "h-cjp0su": ["VERCETTI Oversized Hoodie for Men | Back Print Streetwear Hoodie | Winter Cotton", 550], "h-e0qe0s": ["VERCETTI Oversized Hoodie for Men | Back Print Streetwear Hoodie | Winter Cotton", 600], "h-ad0arg": ["Eternal Moon Itachi Anime Hoodie | Itachi Uchiha Anime Hoodie | Naruto Anime Hoo", 600], "h-axgrlq": ["Toji Fushiguro Behind Anime Hoodie", 600], "h-a4l16t": ["Mens Black Hoodie", 600], "h-itnmvj": ["Hoodie for Men", 600], "h-A8LU5V": ["Black Hoodie For Mens Trendy Hoodies For Winters", 600], "h-b1gppg": ["Men Black Printed Hooded Sweatshirt Performance Car Design Full Sleeve Winter Ho", 600], "h-HOT5T4": ["Men's Brooklyn Graphic Printed Oversized Hoodie Sweatshirt with Back Print Casua", 600], "h-9O44EO": ["One Piece Anime Hoodie | Luffy Gear 5 Joy Boy Graphic Print | Unisex Oversized C", 600], "h-i6i1uz": ["Hoodie for Men", 600], "h-I2S9SH": ["Hoodie for Men", 600], "h-I49ME8": ["Hoodie for Men", 600], "h-i66lfq": ["Hoodie for Men", 600], "h-9igcgf": ["Anime Printed Hoodie For Men & Boy's", 600], "h-hk5juw": ["MEN'S BLACK HOODIE", 600], "h-IZ2MUJ": ["Men's Black Anime Printed Hoodie | Itachi Uchiha Graphic Back Print Hooded Sweat", 550], "h-7biycz": ["Mens HOOD", 550], "h-ie1nwb": ["Men's Black Anime Eyes Printed Hoodie", 600], "h-biwxyn": ["Itachi Eternal Gaze Anime Hoodie", 550], "h-hjaxpp": ["Black Mens Winter Hooded Sweatshirts", 600], "h-9u2hcw": ["Mens Printed Hooded Sweatshirt", 550], "h-hgfm0l": ["MENS HOODED FOR WINTER COLLECTIONS", 550], "h-9w2j39": ["Tom & Jerry Cartoon Printed Hoodie", 600], "h-HVO2NE": ["HAWKLYN Men's Black Graphic Printed Hoodie", 600], "h-hvqkyv": ["SCOTT FINCHER Men's Black Graphic Printed Hoodie", 600], "h-hmqrwf": ["Men Black Spider Web Graphic Printed Hoodie", 600], "h-5xtylw": ["Naruto Itachi Hoodie Dropshoulder", 600], "h-76z1ws": ["Unisex Cotton Naruto Hoodie Akatsuki", 600], "h-75px9x": ["Trendy Black Love Printed Hoodie for Men & Women", 600], "h-gxdfqf": ["Black Stylish Freedom Fleece Hoodie", 600], "h-anf3wg": ["Hoodie Black Money Mens Hooded Sweatshirts", 600], "h-a7bya8": ["3D Tiger Print Hoodie", 550], "h-i465zp": ["Z Black Men's Stylish Printed Hoodie", 550], "h-9whhg2": ["New Men's Full Sleeve Black Hooded Neck Graphic Print Hoodie For Men", 550], "h-7j670m": ["Men Full Sleeve Printed Hooded Sweatshirt", 600], "h-5vgp4h": ["Naruto Itachi Hoodie Dropshoulder", 600], "h-9WHHG1": ["New Men's Full Sleeve Black Hooded Neck Graphic Print Hoodie For Men", 550], "h-APMH3C": ["KAKASHI PRINTED BLACK HOODIES", 550], "h-hgqo8m": ["Men's M Graphic Printed Oversized Hoodie with Back Print", 600], "h-5powi4": ["Naruto Itachi Hoodie Anime print for mens Oversized Dropshoulder Hoodies", 600], "h-8267qq": ["BENNY BROOKS Men Black Color Hooded Neck Hoodie -gojo hoodie", 600], "h-9gpmdx": ["Gojo Satoru Jujutsu Kaisen Hoodie When Granted Everything, You Can't Do Anything", 600], "h-9pmevu": ["One Piece Anime Hoodie | Luffy Gear 5 Joy Boy Graphic Print | Unisex Oversized C", 600], "h-a5hg6i": ["Men's Oversized Black Cotton hoodie heart desing", 550], "h-7ivwow": ["Back Printed Hooded Neck Anime Hoodies for Men | BlackHOODIE", 550], "h-9tb0v8": ["Trendy Anime Printed Black Hoodie for Men & Boys (Killua Design)", 550], "h-a5gdyi": ["TRENDY OVERSIZE HODDIES / ANIME PRINT HODDIES/ HODDIE FOR MEN / HODDIE FOR WOMEN", 550], "h-a84q03": ["Full sleeves hoodies for men, warm hoodies for boys, fleece inside sweatshirt fo", 550], "h-a9bgkh": ["Men Anime Casual Sweatshirt Hooded for Men Regular fit Jujutsu Sweatshirt Goku S", 550], "h-A8GPAH": ["Anime Printed Hoodie | Unisex Itachi Uchiha Hoodie | Oversized Winter Hoodie for", 600], "h-5klf57": ["Men's Hooded Sweatshirt", 600], "h-76v01w": ["Urban Style Men's Black Fleece Hoodie", 600], "h-776V6Q": ["Warm Fleece Pullover Hoodie In Budget-friendly comfy for Men", 500], "h-7kirpg": ["Sant fashion Men Hoodie Full Sleeve Printed Hooded Sweatshirt", 550], "h-7wv4m5": ["Trendy Black Hoodie for Men with Anime Print | Stylish Winter Wear Sweatshirt", 600], "h-9lwbng": ["men graphic printed hoodie", 600], "h-9m32e6": ["Trendy Men solid hoodie jacket", 550], "h-9sk7rm": ["Men's Regular Fit Full Sleeve Winterwear Casual Zipper Hoodie For Men", 550], "h-A850NC": ["Men Hooded Sweatshirt | Cotton Fleece Winter Wear Hoodie for Men-Stylish Winter ", 500], "h-AEA3C9": ["Mens Printed Hooded Sweatshirt, Fleece Material Full Sleeves Jumper Mens Winter ", 550], "h-AI4V9P": ["Hooded Bts Junkook Hoodies Sweatshirts Bts Army Hoodie", 600], "h-HVO2NL": ["HAWKLYN Men's Black Graphic Printed Hoodie", 600], "h-HVQKYW": ["SCOTT FINCHER Men's Black Graphic Printed Hoodie", 600], "h-HXX73E": ["MEN'S FLEECE HOODIES FOR WINTER SWEATSHIRTS HOODIE", 550], "h-I92WN4": ["Men's Solid Fleece Hoodie | Pullover Hooded Sweatshirt", 550], "h-ibietf": ["Winter Hooded Sweatshirts For Mens", 600], "h-icd322": ["Premium Fleece Pullover Hoodie for Men - Regular Fit, Warm & Cozy Sweatshirt", 600], "h-IE0EUF": ["VOSIMO MEN'S ZIPPER HOODIE SWEATSHIRT", 550], "h-IGFJAE": ["Men's Black Printed Hoodie - Victory Stay Hungry", 600], "h-IIKIUL": ["Men's Vintage Graphic Hoodie", 500], "h-IUDJJR": ["Men black hoodie for winters", 600], "h-iyuo65": ["Men's Black Hoodie for Winter | Stylish Casual Sweatshirt for Men", 500], "h-gukke6": ["Trendy Men solid hoodie jacket", 550], "h-C92IZZ": ["Mens hooded Sweatshirt", 550], "h-4XIE8T": ["Mens Printed Hooded Sweatshirt by Hip Hop Fashion", 500], "h-C0PXH9": ["Mens Hooded Sweatshirt", 550], "h-IQ7J89": ["Men,s Black and White Full Sleeve Zipper Hoodie (pack of 1 )", 500], "h-IW6TY6": ["MEN S HOODIE", 500], "h-9wzxca": ["Mens Designer Hoodies | designer Hoodies Pullover Hoodie | Cool Sweatshirts | ho", 550], "h-9X061Y": ["Mens Designer Hoodies | designer Hoodies Pullover Hoodie | Cool Sweatshirts | ho", 550], "h-a6yxw0": ["Men's hoodie", 550], "h-9LZHYV": ["Classic Men's Maroon Fleece Hoodie | Full Sleeve Solid Hooded Sweatshirt for Win", 550], "h-IHLSHJ": ["Regular Solid Maroon Hoodie | Men Plain Cotton Blend Sweatshirt | Full Sleeve Re", 550], "h-IA8DJ2": ["Men's Full Sleeve Solid Hooded Fleece Hoodie Stylish & Casual Wear", 500], "h-ad82vf": ["Myali Fancy Wine Printed Men's Hoodie Sweatshirt in Fleece fabric for winter wea", 600], "h-7rboq8": ["Trending funky classy wine and white hoodie for mens los engles hoodie", 550], "h-5ol5ej": ["Mens Designer Hoodies | designer Hoodies Pullover Hoodie | Cool Sweatshirts | ho", 500], "h-APVDD2": ["Hoodie T-Shirt for Men | Warm Winter Wear Sweatshirt | Soft Stylish Casual Hoodi", 550], "h-hv3y0k": ["Men's Maroon New York Printed Hoodie | Oversized Graphic Streetwear Sweatshirt |", 550], "h-HV3C19": ["Men's Brown Car Graphic Hoodie | Oversized Automotive Printed Hoodie | Racing Ca", 550], "h-IDQD8Q": ["Daily Solid Hoodie | Unisex Plain Cotton Blend Sweatshirt | Full Sleeve Regular ", 550], "h-I4T0II": ["VOSIMO MEN'S ZIPPER HOODIE SWEATSHIRT", 550], "h-hxygvt": ["MEN'S FLEECE HOODIES FOR WINTER SWEATSHIRTS HOODIE", 600], "h-ITNHZY": ["Unisex Hoodie For Winter", 600], "h-7lkcur": ["Men's stylish maroon and white losengles hoodie", 550], "h-66862": ["Men Top Wear Active Printed Woolen Hoodie Jacket", 600], "h-icxeq0": ["Casual Solid Hoodie | Men & Women Basic Hooded Sweatshirt | Soft Cotton Blend | ", 550], "h-66p6de": ["Affordable hoodie sweatshirt best comphy stylish design with unique imported and", 550], "h-67vwfv": ["Budget-Friendly hoodie sweatshirt with unique and stretchable fabric for Men and", 550], "h-68nv4e": ["Classic Affordable Winter Trendy Sweatshirts & Hoodies Budget-friendly comfy for", 600], "h-IGZU7C": ["ComfortFit Solid Hoodie | Unisex Plain Hooded Sweatshirt | Soft Cotton Blend | F", 550], "h-I18GGN": ["Men's cotton hoodie sweatshirt pack of 1 | full Sleeve hooded neck Winter wear f", 500], "h-5y6bxs": ["STYLISH MENS Winter Fleece Pullover Men's Hooded Sweater", 550], "h-IFBZ0N": ["Men's Printed Hoodie | Heart Graphic Print Hooded Sweatshirt | Full Sleeve Winte", 600], "h-62q35p": ["Classic Sweatshirt Hoody full sleevs with unique imported and stretchable fabric", 600], "h-I9CB6D": ["VOSIMO MEN'S HOODIE SWEATSHIRT", 550], "h-IKR2TG": ["Men's wine Fleece Hoodie with Graphic Print on Back, Small Front Print, Full Sle", 600], "h-H7XS1L": ["Style Leader Mens Winter Freedom Hoodie For Men", 550], "h-7tita4": ["Trendy Quality Hoodie Budget-friendly comfort wear for Men", 550], "h-igh97h": ["Sky Blue & Casual Winter Hoodie for Men", 600], "h-hlrgb0": ["Sky Blue Papa Love Graphic Hoodie for Men & Women | Premium Heart Print Pullover", 600], "h-HW3L0B": ["Men's Sky Blue Hoodie", 550], "h-ayfk83": ["Hoodie Sky Blue Freedom Mens Casual Hooded Sweatshirts", 600], "h-IHQJ6Q": ["Regular Solid Hoodie | Men Plain Blue Cotton Blend Sweatshirt | Full Sleeve Regu", 550], "h-2kuurh": ["Men's Hoodie ll Sweatshirt ll Winter Wear ll Hoodie for Mens", 550], "h-9YPGHI": ["Vigilante Men's Fullsleeve Hooded Navy Blue Cotton Sweatshirt", 550], "h-7MS6DE": ["Men's Cotton Hoodie Sweatshirt Blue pack of 1 | Full Sleeve Hooded Neck Winter W", 550], "h-I17IXK": ["hoodie for men,sky blue hoodies for men", 600], "h-I17IXN": ["hoodie for men,sky blue hoodies for men", 550], "h-5z70hy": ["stylish mens plan hoodie", 550], "h-a91vsn": ["Trendy Anime Printed Cotton Hoodie for Men | Oversized Luffy Graphic Hoodie | Wi", 600], "h-9w27nv": ["Unisex Naruto Kakashi Hatake Printed Hoodie | Anime Oversized Hoodie for Men & W", 600], "h-9piiq6": ["Stylish Men Printed Hoodie | Oversized Winter Hoodie for Men | Trendy Graphic Ho", 550], "h-9XCAL6": ["Stylish Men Printed Hoodie | Oversized Winter Hoodie for Men", 600], "h-B0YJT3": ["KEESOR Men's Sweatshirt", 550], "h-74AWS9": ["Men's hoodie sweatshirt best comfy design", 500], "h-ITNUE5": ["hoodie for men", 600], "h-awwz1r": ["Hoodie Sky Blue Freedom Mens And Girls Hooded Sweatshirts", 600], "h-A75ZJZ": ["Sweatshirt and Hoodie for men | Cozy Sweatshirt for Men | Winter Hoodie | Winter", 550], "h-61l5ck": ["hoods/ hood/ hoodie/ hoodies/ men hood/ men hood/ hood for men/ hood for men/ ho", 550], "h-9wzxcc": ["Mens Designer Hoodies | designer Hoodies Pullover Hoodie | Cool Sweatshirts | ho", 550], "h-68jrzm": ["Men Woolen Solid Hoodie Sweatshirt", 600], "h-a49u5l": ["Men Hood TShirts | Full Sleeve Hoodie For Men | Solid Mens Hood Neck Sweatshirt ", 550], "h-66860": ["Men Top Wear Active Printed Woolen Hoodie Jacket", 600], "h-9mv915": ["STYLISH TRIANGLE PRINTED MEN hoodie jacket", 600], "h-5z70i0": ["stylish mens plan hoodie", 550], "h-a49u5j": ["Men Hood TShirts | Full Sleeve Hoodie For Men | Solid Mens Hood Neck Sweatshirt ", 550], "h-I1L94U": ["Men's Fleece Hoodie Sweatshirt | Warm & Cozy Winter Hooded Pullover | Casual Ful", 550], "h-9me90l": ["STYLISH TRIANGLE PRINTED MEN hoodie jacket", 600], "h-I0X61N": ["Men's Fleece Hoodie Sweatshirt | Warm Winter Hooded Sweatshirt | Casual Pullover", 550], "h-apvbc2": ["Hoodie T-Shirt for Men | Warm Winter Wear Sweatshirt | Soft Stylish Casual Hoodi", 550], "h-9me6be": ["STYLISH TRIANGLE PRINTED MEN hoodie jacket", 600], "h-I0X61O": ["Men's Fleece Hoodie Sweatshirt | Warm Winter Hooded Sweatshirt | Casual Pullover", 550], "h-ay48fr": ["Men's Warm Hoodie T-Shirt | Soft Winter Casual Sweatshirt", 500], "h-I1L94Y": ["Men's Fleece Hoodie Sweatshirt | Warm & Cozy Winter Hooded Pullover | Casual Ful", 550], "h-apvbc4": ["Hoodie T-Shirt for Men | Warm Winter Wear Sweatshirt | Soft Stylish Casual Hoodi", 550], "h-it2rrm": ["Men's Pista Green Coffee Printed Hooded Sweatshirt", 600], "h-5v57gr": ["STYLISH MENS HOODIE SWEATSHIRT COTTON FLEECE", 550], "h-ipfe0z": ["Men's Warm Hoodie T-Shirt | Soft Winter Casual Sweatshirt", 550], "h-5v2z63": ["STYLISH MENS HOODIE SWEATSHIRT", 550], "h-1MJ46Z": ["Men's Front Cut Full Sleeves Hoodies Tshirts with Mask Yellow", 600], "h-7ge2fc": ["Trendy Classic Women's and Men's Hoodie Latest Trends Best Quality", 500], "h-hsi2ek": ["BEING WANTED Trendy Grahpic Printed Men's Hooded Sweatshirt", 600], "h-68q2aw": ["Trendy Quality Hoodie Budget-friendly comfort wear for Men", 550], "h-7b4j4y": ["Men's Pure Cotton Fleece Winter Hoodie—Warm & Stylish Sweatshirt", 500], "h-5mal7s": ["Men's Affordable Winter Printed Hoodie,Pullover Jacket And Sweatshirt", 500], "h-IDS8NQ": ["Daily Solid Hoodie | Unisex Plain Cotton Blend Sweatshirt | Full Sleeve Regular ", 550], "h-9RR3NA": ["Trendy Elegant Men Sweatshirts", 550], "h-IVUZ7O": ["Men Textured Pink Zipper Sweatshirt", 600], "h-9ra24v": ["Unisex Anime Print Hoodie for Men & Women | Oversized Casual Sweatshirt with Sty", 600], "h-9w27ns": ["Unisex Naruto Kakashi Hatake Printed Hoodie | Anime Oversized Hoodie for Men & W", 600], "h-7ax8o7": ["Hoodie Sweatshirt Men Boy casual stylish latest White Black Pink Lavender Beige ", 550], "h-gzz5iq": ["Men's Premium Lavender Anime Itachi Printed Hooded Sweatshirt | Heavy Fleece Fab", 550], "h-9rr3n9": ["Trendy Hoodie for Men with Anime Print | Stylish Winter Wear Sweatshirt", 600], "h-9sa2tk": ["fleece winter hoodie, full sleeve hoodie, hoodie with kangaru pocket, warm hoodi", 550], "h-a3fxig": ["LIGHT PURPLE HOODIE 202 2 COLOUR", 550], "h-hxmatr": ["Men Plain Casual Hoodie Dusty Rose / Mauve Hoodie", 550], "h-a6agir": ["Trendy Unisex Los Angeles California Printed Hoodie for Men & Women | Soft Fleec", 500], "h-5y6bxx": ["STYLISH MENS HOODIE SWEATSHIRT", 600], "h-hemzm6": ["Men's Lavender Anime Printed Hoodie | Stylish Graphic Pullover Hooded Sweatshirt", 600], "h-HKGUUN": ["Men's Itachi Anime Printed Sweatshirt Hoodie", 600], "h-ISSSSL": ["Men's Lavender Anime Printed Oversized Hoodie, Korean Streetwear Style Winter Sw", 550], "h-7DTFH2": ["Men's Sweatshirts Hoodi Anime Design", 600], "h-HK5CX9": ["MEN'S STYLISH HOODIE", 550]};
// Size jaanch (2026-12-31, Shiva): jeans par sirf kamar wala
// 28-36, shirt/hoodie par S-XXL, No size par khaali. Galat
// size aaye to usi type ka beech wala size lag jaye.
function validSize(sp, size) {
  if (!sp || sp.nosize || sp.sizeType === "none") return "";
  let t = sp.sizeType;
  if (t !== "waist" && t !== "letter") {
    t = (String(sp.cat || "").toLowerCase() === "jeans" || /\bjeans?\b/i.test(sp.name || "")) ? "waist" : "letter";
  }
  const list = t === "waist" ? ["28", "30", "32", "34", "36"] : ["S", "M", "L", "XL", "XXL"];
  const s = String(size || "").trim().toUpperCase();
  return list.indexOf(s) !== -1 ? s : (t === "waist" ? "32" : "M");
}
async function serverPrice(connString, productId) {
  if (!productId || typeof productId !== "string") return null;
  // Panel shop control (2026-12-27): naam/daam pehle Neon se,
  // taaki panel se badla daam order me bhi lage aur panel se
  // hataya product order na ho. DB band ho tabhi purani list.
  if (FEATURED_PRICES[productId] || productId.indexOf("h-") === 0) {
    try {
      if (FEATURED_PRICES[productId]) {
        const rows = await neonQuery(connString, "SELECT title, price, stock_out, hidden, stock_qty, cat, no_size, size_type FROM featured_items WHERE item_id = $1", [productId]);
        if (rows[0]) return { name: rows[0].title, price: parseInt(rows[0].price, 10), out: !!rows[0].stock_out || !!rows[0].hidden || rows[0].stock_qty === 0, cat: rows[0].cat, nosize: !!rows[0].no_size, sizeType: rows[0].size_type || "" };
        return null;
      }
      const rows = await neonQuery(connString, "SELECT name, price, stock_out, hidden, stock_qty, cat, no_size, size_type FROM shop_products WHERE pid = $1", [productId.slice(2)]);
      if (rows[0]) return { name: rows[0].name, price: parseInt(rows[0].price, 10), out: !!rows[0].stock_out || !!rows[0].hidden || rows[0].stock_qty === 0, cat: rows[0].cat, nosize: !!rows[0].no_size, sizeType: rows[0].size_type || "" };
      return null;
    } catch (e) {
      if (FEATURED_PRICES[productId]) return { name: FEATURED_PRICES[productId], price: 700 };
      if (HOODIE_PRICES[productId]) return { name: HOODIE_PRICES[productId][0], price: HOODIE_PRICES[productId][1] };
      return null;
    }
  }
  if (productId.indexOf("u-") === 0) {
    const uid = parseInt(productId.slice(2), 10);
    if (!uid) return null;
    try {
      const rows = await neonQuery(connString, "SELECT name, price, stock_out, hidden, stock_qty, cat, no_size, size_type FROM user_products WHERE id = $1", [uid]);
      if (rows[0]) return { name: rows[0].name, price: parseInt(rows[0].price, 10), out: !!rows[0].stock_out || !!rows[0].hidden || rows[0].stock_qty === 0, cat: rows[0].cat, nosize: !!rows[0].no_size, sizeType: rows[0].size_type || "" };
    } catch (e) { return null; }
  }
  return null;
}

// Order ki photo (2026-12-27): panel ke order me wahi photo
// dikhe jo customer ne kharidi. Order ke items_json me product
// ki id save hoti hai, usi id se photo ka link milta hai.
// Video wale product par thumbnail photo: Shiva ki chuni
// thumbnail ho to wahi, nahi to Cloudinary video link me
// so_0,f_jpg lagakar video ki pehli photo (sirf link, direct
// photo data nahi). Purane order me id na ho to naam se milan.
function mediaPoster(url, thumbnail) {
  if (thumbnail) return String(thumbnail);
  const u = String(url || "");
  if (u.indexOf("res.cloudinary.com/xf1nw9oh/video/upload/") !== -1) {
    return u.replace("/video/upload/", "/video/upload/so_0,f_jpg/")
      .replace(/\.(mp4|webm|mov|m4v)(\?|#|$)/i, ".jpg$2");
  }
  return u;
}
function cleanOrderName(product) {
  return String(product || "").split(";")[0].trim()
    .replace(/\s*\[(Coupon|Delivery)[^\]]*\]\s*$/i, "")
    .replace(/\s+x\d+\s*(\(Size[^)]*\))?\s*$/i, "").trim();
}
async function addOrderPhotos(connString, rows) {
  const userIds = [], shopPids = [], featIds = [], names = [];
  rows.forEach(function (r) {
    let items = [];
    try { items = JSON.parse(r.items_json || "[]"); } catch (e) { items = []; }
    const id = items && items[0] && items[0].id ? String(items[0].id) : "";
    r._pid = id;
    if (id.indexOf("u-") === 0) {
      const n = parseInt(id.slice(2), 10);
      if (n && userIds.indexOf(n) === -1) userIds.push(n);
    } else if (id.indexOf("h-") === 0) {
      if (shopPids.indexOf(id.slice(2)) === -1) shopPids.push(id.slice(2));
    } else if (id) {
      if (featIds.indexOf(id) === -1) featIds.push(id);
    } else {
      const nm = cleanOrderName(r.product).toLowerCase();
      if (nm && names.indexOf(nm) === -1) names.push(nm);
    }
  });
  const byId = {}, byName = {};
  async function inQuery(sql, vals) {
    if (!vals.length) return [];
    const ph = vals.map(function (_, i) { return "$" + (i + 1); }).join(",");
    try { return await neonQuery(connString, sql.replace("?", ph), vals); }
    catch (e) { return []; }
  }
  // Shiva ke apne product pehle, taaki naam milan me wahi jeete.
  // Saari photo jaanch saath-saath (2026-12-27): ek-ek karke
  // karne se 5 second wala order check dheere hota tha aur
  // status dabane wali request ke saath takrata tha.
  async function userQuery(where, vals) {
    let rows = await inQuery(
      "SELECT id, name, photo, thumbnail FROM user_products WHERE " + where, vals);
    if (!rows.length && vals.length) {
      rows = await inQuery(
        "SELECT id, name, photo, '' AS thumbnail FROM user_products WHERE " + where, vals);
    }
    return rows;
  }
  const [urows, unames, frows, fnames, srows, snames] = await Promise.all([
    userQuery("id IN (?)", userIds),
    userQuery("lower(name) IN (?)", names),
    inQuery("SELECT item_id, title, img_key FROM featured_items WHERE item_id IN (?)", featIds),
    inQuery("SELECT item_id, title, img_key FROM featured_items WHERE lower(title) IN (?)", names),
    inQuery("SELECT pid, name, img FROM shop_products WHERE pid IN (?)", shopPids),
    inQuery("SELECT pid, name, img FROM shop_products WHERE lower(name) IN (?)", names),
  ]);
  urows.forEach(function (p) { byId["u-" + p.id] = mediaPoster(p.photo, p.thumbnail); });
  unames.forEach(function (p) {
    const k = String(p.name || "").toLowerCase();
    if (k && !byName[k]) byName[k] = mediaPoster(p.photo, p.thumbnail);
  });
  frows.forEach(function (p) {
    byId[p.item_id] = mediaPoster(
      /^https?:\/\//.test(p.img_key || "") ? p.img_key
        : "/api/photo?feat=" + encodeURIComponent(p.img_key || ""));
  });
  fnames.forEach(function (p) {
    const k = String(p.title || "").toLowerCase();
    if (k && !byName[k]) {
      byName[k] = mediaPoster(
        /^https?:\/\//.test(p.img_key || "") ? p.img_key
          : "/api/photo?feat=" + encodeURIComponent(p.img_key || ""));
    }
  });
  srows.forEach(function (p) { byId["h-" + p.pid] = mediaPoster(p.img); });
  snames.forEach(function (p) {
    const k = String(p.name || "").toLowerCase();
    if (k && !byName[k]) byName[k] = mediaPoster(p.img);
  });
  rows.forEach(function (r) {
    r.photo = (r._pid && byId[r._pid]) ||
      byName[cleanOrderName(r.product).toLowerCase()] || "";
    delete r._pid;
    delete r.items_json;
  });
  return rows;
}

// Panel shop control (2026-12-27): dukaan band, delivery charge,
// coupon chhoot — sab panel se, server par jaanch kar.
async function shopSettings(connString) {
  const out = { open: true, delivery: 0, cod: true, onlinePay: true,
    couponBox: true, orderCancel: true, writeReviews: true,
    freeAbove: 0, saleOn: false, salePct: 0, saleEnds: "" };
  try {
    const rows = await neonQuery(connString,
      "SELECT skey, sval FROM shop_settings WHERE skey IN ('shop_open','delivery_charge','cod','online_pay','coupon_box','order_cancel','write_reviews','x_free_above','x_sale_on','x_sale_pct','x_sale_ends','x_schedule_on','x_open_time','x_close_time')", []);
    rows.forEach(function (r) {
      if (r.skey === "shop_open") out.open = r.sval !== "0";
      if (r.skey === "delivery_charge") out.delivery = parseInt(r.sval, 10) || 0;
      if (r.skey === "cod") out.cod = r.sval !== "0";
      if (r.skey === "online_pay") out.onlinePay = r.sval !== "0";
      if (r.skey === "coupon_box") out.couponBox = r.sval !== "0";
      if (r.skey === "order_cancel") out.orderCancel = r.sval !== "0";
      if (r.skey === "write_reviews") out.writeReviews = r.sval !== "0";
      if (r.skey === "x_free_above") out.freeAbove = parseInt(r.sval, 10) || 0;
      if (r.skey === "x_sale_on") out.saleOn = r.sval === "1";
      if (r.skey === "x_sale_pct") out.salePct = Math.min(90, parseInt(r.sval, 10) || 0);
      if (r.skey === "x_sale_ends") out.saleEnds = r.sval;
      if (r.skey === "x_schedule_on") out._sched = r.sval === "1";
      if (r.skey === "x_open_time") out._openT = r.sval;
      if (r.skey === "x_close_time") out._closeT = r.sval;
    });
    // Samay par dukaan band-chalu (panel, Shiva 2026-12-28):
    // India ke samay se. Band samay me order rukega.
    if (out._sched && /^\d{2}:\d{2}$/.test(out._openT || "") && /^\d{2}:\d{2}$/.test(out._closeT || "")) {
      const nowIst = new Date(Date.now() + 5.5 * 3600 * 1000);
      const cur = String(nowIst.getUTCHours()).padStart(2, "0") + ":" + String(nowIst.getUTCMinutes()).padStart(2, "0");
      const inTime = out._openT <= out._closeT
        ? (cur >= out._openT && cur < out._closeT)
        : (cur >= out._openT || cur < out._closeT);
      if (!inTime) out.open = false;
    }
    // Sale ka samay khatam to sale band.
    if (out.saleOn && out.saleEnds && Date.parse(out.saleEnds) && Date.now() > Date.parse(out.saleEnds)) out.saleOn = false;
    // Dono payment ek saath band kabhi nahi.
    if (!out.cod && !out.onlinePay) out.onlinePay = true;
  } catch (e) { /* table na ho to dukaan chalu, delivery muft */ }
  return out;
}
async function couponDiscount(connString, code, itemsTotal) {
  const c = typeof code === "string" ? code.trim().toUpperCase().slice(0, 30) : "";
  if (!c) return { discount: 0 };
  try {
    const rows = await neonQuery(connString,
      "SELECT kind, value FROM shop_coupons WHERE code = $1 AND active = TRUE", [c]);
    if (!rows.length) return { error: "bad_coupon", message: "This coupon code is not correct." };
    let d = rows[0].kind === "percent"
      ? Math.floor(itemsTotal * Math.min(100, rows[0].value) / 100)
      : rows[0].value;
    if (d > itemsTotal) d = itemsTotal;
    return { discount: Math.max(0, d), code: c };
  } catch (e) { return { discount: 0 }; }
}

// Verify a Razorpay payment claim exactly like api/razorpay-verify.js:
// HMAC-SHA256(order_id + "|" + payment_id) with the server secret.
function verifyRazorpayPayment(orderId, paymentId, signature) {
  const secret = process.env.RAZORPAY_KEY_SECRET || "";
  if (!secret || !orderId || !paymentId || !signature) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(orderId + "|" + paymentId)
    .digest("hex");
  try {
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
  } catch (e) {
    return false;
  }
}


// ---- Badi chook theek (2026-12-26, Shiva ke order par) ----
// 1) Razorpay proof dobara nahi chalega: payment ID save hoti hai,
//    ek payment ID ek hi order par, aur Razorpay se rakam bhi
//    jaanchi jati hai ki kata paisa order ke kul ke barabar hai.
// 2) Galat naam/mobile/pincode/address server par hi rukta hai.
// 3) Ek order ID ek hi baar: dobara wahi ID aaye to pehle wala
//    jawab milta hai, naya order nahi banta.
// 4) Ek hi mobile/IP se bahut tez bahut order aaye to halki rok
//    (sirf order banane par, aam website dekhne par nahi).
// 5) Review server par save hota hai, sabko dikhta hai.
// 6) action=alert: naye order ki ginti (naam/mobile kabhi nahi),
//    taaki Muse ki jaanch Shiva ko khabar de sake.

function clientIp(req) {
  const h = (req && req.headers) || {};
  const fwd = h["x-forwarded-for"] || h["X-Forwarded-For"] || "";
  const ip = String(fwd).split(",")[0].trim() || (req && req.socket && req.socket.remoteAddress) || "";
  if (!ip) return "";
  return crypto.createHash("sha256").update("fg-ip:" + ip).digest("hex").slice(0, 32);
}

function cleanMobile(raw) {
  let m = String(raw || "").replace(/\D/g, "");
  if (m.length === 12 && m.indexOf("91") === 0) m = m.slice(2);
  if (m.length === 11 && m.indexOf("0") === 0) m = m.slice(1);
  return m;
}

// Address ke hisse: cart house/street/village/city bhejta hai;
// purana rasta ek judi hui line bhejta hai, use bhi jaancho.
function addressParts(body, address) {
  const part = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");
  let parts = {
    house: part(body.house), street: part(body.street),
    village: part(body.village), city: part(body.city),
  };
  if (!parts.house && !parts.street && !parts.village && !parts.city && address) {
    const m = address.match(/House No\.\s*(.*?),\s*Street:\s*(.*?),\s*Village:\s*(.*?),\s*City:\s*(.*)$/i);
    if (m) parts = { house: m[1].trim(), street: m[2].trim(), village: m[3].trim(), city: m[4].trim() };
  }
  return parts;
}

function validateCustomer(body) {
  const name = typeof body.name === "string" ? body.name.replace(/\s+/g, " ").trim() : "";
  const mobile = cleanMobile(body.mobile);
  const pincode = String(body.pincode || "").replace(/\D/g, "");
  const address = typeof body.address === "string" ? body.address.replace(/\s+/g, " ").trim() : "";
  const parts = addressParts(body, address);
  if (name.length < 2 || name.length > 60) {
    return { error: "bad_name", message: "Please enter your full name." };
  }
  if (!/^[6-9]\d{9}$/.test(mobile)) {
    return { error: "bad_mobile", message: "Please enter a correct 10-digit mobile number." };
  }
  if (!/^[1-9]\d{5}$/.test(pincode)) {
    return { error: "bad_pincode", message: "Please enter a correct 6-digit pincode." };
  }
  if (!parts.house || !parts.street || !parts.village || !parts.city) {
    return { error: "bad_address", message: "Please fill your house number, street, village and city." };
  }
  const fullAddress = address || ("House No. " + parts.house + ", Street: " + parts.street + ", Village: " + parts.village + ", City: " + parts.city);
  return { name, mobile, pincode, address: fullAddress.slice(0, 500) };
}

// Razorpay se asal payment jaancho: paisa kata hai (captured),
// rakam order ke kul ke barabar hai, aur yahi Razorpay order hai.
async function fetchRazorpayPayment(paymentId) {
  const keyId = process.env.RAZORPAY_KEY_ID || "";
  const secret = process.env.RAZORPAY_KEY_SECRET || "";
  if (!keyId || !secret) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch("https://api.razorpay.com/v1/payments/" + encodeURIComponent(paymentId), {
      headers: { Authorization: "Basic " + Buffer.from(keyId + ":" + secret).toString("base64") },
      signal: ctrl.signal,
    });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const BAD_WORDS = ["fuck", "bitch", "bastard", "chutiya", "madarchod", "bhenchod", "behenchod", "gandu", "randi", "harami", "kutta", "saala", "sala kutta"];
function reviewProblem(name, stars, text) {
  if (!name || name.length < 2 || name.length > 40) return "Please enter your name.";
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) return "Please pick stars for your review.";
  if (!text || text.length < 3) return "Please write a few words about the product.";
  if (text.length > 500) return "Please keep your review under 500 letters.";
  if (/https?:\/\/|www\./i.test(text) || /https?:\/\/|www\./i.test(name)) return "Links are not allowed in reviews.";
  const low = (" " + name + " " + text + " ").toLowerCase();
  for (const w of BAD_WORDS) {
    if (low.indexOf(w) >= 0) return "Please write your review in clean words.";
  }
  return "";
}

// Table/index ki jaanch har request par mat karo (Shiva,
// 2026-12-27): pehle har status dabane par 10 database round-trip
// sirf "table hai ya nahi" me lagte the, isliye dusre phone par
// Delivered dabane par bahut late lagta tha. Ab garam server par
// ye jaanch ek hi baar hoti hai; fail ho to agle request par
// dobara koshish hoti hai.
let ordersSchemaReady = null;
function ensureOrdersSchema(connString) {
  if (!ordersSchemaReady) {
    ordersSchemaReady = (async () => {
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS orders (id SERIAL PRIMARY KEY, order_id TEXT NOT NULL, product TEXT NOT NULL, price INT NOT NULL DEFAULT 0, size TEXT NOT NULL DEFAULT '', colour TEXT NOT NULL DEFAULT '', customer_name TEXT NOT NULL DEFAULT '', mobile TEXT NOT NULL DEFAULT '', pincode TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '', payment TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'new', created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
      []
    );

    await neonQuery(connString, "ALTER TABLE orders ADD COLUMN IF NOT EXISTS status_updated_at TIMESTAMPTZ", []);
    await neonQuery(connString, "ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_payment_id TEXT", []);
    await neonQuery(connString, "ALTER TABLE orders ADD COLUMN IF NOT EXISTS razorpay_order_id TEXT", []);
    await neonQuery(connString, "ALTER TABLE orders ADD COLUMN IF NOT EXISTS ip_hash TEXT", []);
    await neonQuery(connString, "ALTER TABLE orders ADD COLUMN IF NOT EXISTS items_json TEXT NOT NULL DEFAULT ''", []);
    // Ek payment ID ek hi order par. Purane duplicate order_id
    // hone par order_id wala index nahi banega — tab bhi neeche
    // code pehle jaanch karke dobara order rokta hai.
    try {
      await neonQuery(connString, "CREATE UNIQUE INDEX IF NOT EXISTS orders_payment_uidx ON orders (razorpay_payment_id) WHERE razorpay_payment_id IS NOT NULL AND razorpay_payment_id <> ''", []);
    } catch (e) { /* index na bane to bhi code wali jaanch hai */ }
    try {
      await neonQuery(connString, "CREATE UNIQUE INDEX IF NOT EXISTS orders_order_id_uidx ON orders (order_id)", []);
    } catch (e) { /* purane duplicate hain; code wali jaanch hai */ }
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS product_reviews (id SERIAL PRIMARY KEY, product_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', stars INT NOT NULL DEFAULT 0, text TEXT NOT NULL DEFAULT '', ip_hash TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
      []
    );
    // Like (Shiva, 2026-12-27): ek phone (voter id) se ek hi
    // like per product — unique bandish server par hai.
    await neonQuery(
      connString,
      "CREATE TABLE IF NOT EXISTS product_likes (id SERIAL PRIMARY KEY, product_id TEXT NOT NULL, voter TEXT NOT NULL, ip_hash TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (product_id, voter))",
      []
    );

    })().catch((e) => { ordersSchemaReady = null; throw e; });
  }
  return ordersSchemaReady;
}

module.exports = async (req, res) => {
  // CORS: Free AI Chat ka alag app (dusra origin) admin-login yahin
  // se karta hai. Token header/body me jata hai, cookie nahi.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") { res.status(200).end(); return; }
  let action = "";
  let productIdParam = "";
  let voterParam = "";
  try {
    const u = new URL(req.url, "http://localhost");
    action = u.searchParams.get("action") || "";
    productIdParam = u.searchParams.get("productId") || "";
    voterParam = u.searchParams.get("voter") || "";
  } catch (e) { /* keep defaults */ }
  // Desh jaanch (public, halki): cart me COD/Pay dabane par page
  // yahi poochhta hai. Database ko haath nahi lagta. Desh pata
  // na chale to country khaali — page order aage badhne deta hai.
  if (req.method === "GET" && action === "geo") {
    send(res, 200, { ok: true, country: countryFromReq(req) || null });
    return;
  }
  // Bahar ke desh se order server par bhi ruke, database se
  // pehle (page wala dabba pehle hi rok deta hai, ye peeche ki
  // suraksha hai). Desh pata na chale to order aage badhega.
  if (req.method === "POST" && action === "" && outsideIndia(req)) {
    send(res, 403, { ok: false, error: "india_only", message: "Delivery is available in India only." });
    return;
  }
  const connString = getConnString();
  if (!connString) {
    send(res, 503, { ok: false, error: "not_configured" });
    return;
  }

  try {
    await ensureOrdersSchema(connString);

    // ---- Naye order ki khabar (public, sirf ginti) ----
    // Naam/mobile/address/order id kabhi nahi jata. Muse ki
    // half-hourly jaanch is ginti ko dekh kar Shiva ko chat me
    // khabar deti hai, dashboard band ho tab bhi.
    if (req.method === "GET" && action === "alert") {
      const rows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS new_count, MAX(created_at) AS latest_at FROM orders WHERE status = 'new'",
        []
      );
      send(res, 200, { ok: true, newCount: rows[0] ? rows[0].new_count : 0, latestAt: rows[0] ? rows[0].latest_at : null });
      return;
    }

    // ---- Reviews: server par, sabko dikhe ----
    if (req.method === "GET" && action === "reviews") {
      const pid = productIdParam.trim().slice(0, 80);
      if (!pid) { send(res, 400, { ok: false, error: "bad_product" }); return; }
      const rows = await neonQuery(
        connString,
        "SELECT name, stars, text, created_at FROM product_reviews WHERE product_id = $1 ORDER BY id DESC LIMIT 50",
        [pid]
      );
      const agg = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS cnt, COALESCE(AVG(stars),0)::float AS avg FROM product_reviews WHERE product_id = $1",
        [pid]
      );
      send(res, 200, {
        ok: true,
        count: agg[0] ? agg[0].cnt : 0,
        average: agg[0] ? Math.round(agg[0].avg * 10) / 10 : 0,
        reviews: rows.map((r) => ({ name: r.name, stars: r.stars, text: r.text, date: r.created_at })),
      });
      return;
    }
    if (req.method === "POST" && action === "review") {
      const revCfg = await shopSettings(connString);
      if (!revCfg.writeReviews) {
        send(res, 403, { ok: false, error: "reviews_off", message: "Reviews are closed right now." });
        return;
      }
      const body = await readBody(req);
      const pid = typeof body.productId === "string" ? body.productId.trim().slice(0, 80) : "";
      const rName = typeof body.name === "string" ? body.name.replace(/\s+/g, " ").trim() : "";
      const rStars = parseInt(body.stars, 10);
      const rText = typeof body.text === "string" ? body.text.replace(/\s+/g, " ").trim() : "";
      const sp = pid ? await serverPrice(connString, pid) : null;
      if (!sp) { send(res, 400, { ok: false, error: "bad_product", message: "This product was not found." }); return; }
      const problem = reviewProblem(rName, rStars, rText);
      if (problem) { send(res, 400, { ok: false, error: "bad_review", message: problem }); return; }
      const ipHash = clientIp(req);
      if (ipHash) {
        const recent = await neonQuery(
          connString,
          "SELECT COUNT(*)::int AS cnt FROM product_reviews WHERE ip_hash = $1 AND created_at > now() - interval '1 hour'",
          [ipHash]
        );
        if (recent[0] && recent[0].cnt >= 5) {
          send(res, 429, { ok: false, error: "too_many_reviews", message: "Too many reviews. Please try again after some time." });
          return;
        }
      }
      const rows = await neonQuery(
        connString,
        "INSERT INTO product_reviews (product_id, name, stars, text, ip_hash) VALUES ($1,$2,$3,$4,$5) RETURNING name, stars, text, created_at",
        [pid, rName, rStars, rText, ipHash]
      );
      const r = rows[0] || {};
      send(res, 200, { ok: true, review: { name: r.name, stars: r.stars, text: r.text, date: r.created_at } });
      return;
    }

    // ---- Like: ginti server par, sabko dikhe ----
    if (req.method === "GET" && action === "likes") {
      const pid = productIdParam.trim().slice(0, 80);
      const voter = voterParam.trim().slice(0, 64);
      if (!pid) { send(res, 400, { ok: false, error: "bad_product" }); return; }
      const rows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS cnt, COALESCE(BOOL_OR(voter = $2), false) AS liked FROM product_likes WHERE product_id = $1",
        [pid, voter]
      );
      send(res, 200, { ok: true, count: rows[0] ? rows[0].cnt : 0, liked: !!(rows[0] && rows[0].liked) });
      return;
    }
    if (req.method === "POST" && action === "like") {
      const body = await readBody(req);
      const pid = typeof body.productId === "string" ? body.productId.trim().slice(0, 80) : "";
      const voter = typeof body.voter === "string" ? body.voter.trim().slice(0, 64) : "";
      const liked = body.liked === true;
      if (!/^[A-Za-z0-9-]{8,64}$/.test(voter)) { send(res, 400, { ok: false, error: "bad_voter" }); return; }
      const sp = pid ? await serverPrice(connString, pid) : null;
      if (!sp) { send(res, 400, { ok: false, error: "bad_product", message: "This product was not found." }); return; }
      const ipHash = clientIp(req);
      if (liked && ipHash) {
        const recent = await neonQuery(
          connString,
          "SELECT COUNT(*)::int AS cnt FROM product_likes WHERE ip_hash = $1 AND created_at > now() - interval '1 hour'",
          [ipHash]
        );
        if (recent[0] && recent[0].cnt >= 30) {
          send(res, 429, { ok: false, error: "too_many_likes", message: "Too many likes. Please try again after some time." });
          return;
        }
      }
      if (liked) {
        await neonQuery(
          connString,
          "INSERT INTO product_likes (product_id, voter, ip_hash) VALUES ($1,$2,$3) ON CONFLICT (product_id, voter) DO NOTHING",
          [pid, voter, ipHash]
        );
      } else {
        await neonQuery(
          connString,
          "DELETE FROM product_likes WHERE product_id = $1 AND voter = $2",
          [pid, voter]
        );
      }
      const rows = await neonQuery(
        connString,
        "SELECT COUNT(*)::int AS cnt, COALESCE(BOOL_OR(voter = $2), false) AS liked FROM product_likes WHERE product_id = $1",
        [pid, voter]
      );
      send(res, 200, { ok: true, count: rows[0] ? rows[0].cnt : 0, liked: !!(rows[0] && rows[0].liked) });
      return;
    }

    // ---- Customer tracking (public): sirf diye gaye order id ka
    // status milta hai, naam/mobile/address kabhi nahi. Order id
    // graahak ke apne phone (Mere Orders) se aata hai. ----
    if (req.method === "POST" && action === "track") {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim().slice(0, 80)).slice(0, 50)
        : [];
      if (!ids.length) { send(res, 200, { ok: true, orders: [] }); return; }
      const rows = await neonQuery(
        connString,
        "SELECT order_id, status, status_updated_at, created_at FROM orders WHERE order_id = ANY($1)",
        [ids]
      );
      send(res, 200, { ok: true, orders: rows });
      return;
    }

    // ---- Customer cancel (public, own order id only) ----
    // Packed hone ke baad cancel nahi: UPDATE sirf tab chalta hai
    // jab status abhi "new" ho, isliye packed/shipped/delivered
    // order cancel ki koshish server par hi ruk jati hai. Jawab me
    // sirf status jata hai, naam/mobile/address kabhi nahi.
    if (req.method === "POST" && action === "cancel") {
      const cancelCfg = await shopSettings(connString);
      if (!cancelCfg.orderCancel) {
        send(res, 403, { ok: false, error: "cancel_off", message: "Order cancel is not available right now." });
        return;
      }
      const body = await readBody(req);
      const oid = typeof body.id === "string" ? body.id.trim().slice(0, 80) : "";
      if (!oid) { send(res, 400, { ok: false, error: "bad_id" }); return; }
      const rows = await neonQuery(
        connString,
        "UPDATE orders SET status = 'cancelled', status_updated_at = now() WHERE order_id = $1 AND status = 'new' RETURNING order_id, status, status_updated_at",
        [oid]
      );
      if (rows[0]) {
        send(res, 200, { ok: true, order_id: rows[0].order_id, status: rows[0].status, status_updated_at: rows[0].status_updated_at });
        return;
      }
      const cur = await neonQuery(
        connString,
        "SELECT status, status_updated_at FROM orders WHERE order_id = $1",
        [oid]
      );
      if (!cur[0]) { send(res, 404, { ok: false, error: "not_found" }); return; }
      if (cur[0].status === "cancelled") {
        send(res, 200, { ok: true, order_id: oid, status: "cancelled" });
        return;
      }
      send(res, 409, { ok: false, error: "cannot_cancel", status: cur[0].status, status_updated_at: cur[0].status_updated_at || null });
      return;
    }

    // ---- Admin login: code (POST body) -> session token ----
    // Galat code par rok lib/admin-auth.js lagata hai.
    if (req.method === "POST" && action === "admin-login") {
      const body = await readBody(req);
      const auth = await checkAdmin(req, body);
      if (!auth.ok) {
        send(res, auth.status, { ok: false, error: auth.error, retryAfterSec: auth.retryAfterSec || undefined });
        return;
      }
      send(res, 200, { ok: true, token: auth.token || undefined });
      return;
    }

    // ---- Product ka server wala daam (public, sirf padhna) ----
    if (req.method === "GET" && action === "price") {
      const sp = await serverPrice(connString, productIdParam);
      if (!sp) { send(res, 404, { ok: false, error: "bad_product" }); return; }
      send(res, 200, { ok: true, name: sp.name, price: sp.price });
      return;
    }

    // ---- Save a new order (customer, no admin code) ----
    if (req.method === "POST" && action === "") {
      const body = await readBody(req);
      const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
      // Naam aur daam server ki list se; browser ka bheja daam
      // order me nahi likhta (sync 369).
      // Cart order (2026-12-25): items[] aaye to har item ka naam/daam
      // server list se, kul daam jod kar ek hi order row banti hai.
      const shopCfg = await shopSettings(connString);
      if (!shopCfg.open) {
        send(res, 403, { ok: false, error: "shop_closed", message: "Shop is closed. Please come back later." });
        return;
      }
      let product = "";
      let price = 0;
      const soldItems = [];
      let size = typeof body.size === "string" ? body.size.trim() : "";
      let colour = typeof body.colour === "string" ? body.colour.trim() : "";
      if (Array.isArray(body.items) && body.items.length) {
        if (body.items.length > 20) { send(res, 400, { ok: false, error: "bad_product" }); return; }
        const parts = [];
        const sizes = [];
        const colours = [];
        for (const it of body.items) {
          const isp = await serverPrice(connString, it && typeof it.productId === "string" ? it.productId.trim() : "");
          const qty = Math.max(1, Math.min(10, parseInt(it && it.qty, 10) || 1));
          if (!isp || !Number.isFinite(isp.price) || isp.price <= 0) {
            send(res, 400, { ok: false, error: "bad_product" });
            return;
          }
          if (isp.out) {
            send(res, 400, { ok: false, error: "out_of_stock", message: isp.name + " is out of stock." });
            return;
          }
          soldItems.push({ id: it.productId.trim(), name: isp.name, qty: qty });
          const isz = validSize(isp, typeof it.size === "string" ? it.size : "");
          const icl = typeof it.colour === "string" ? it.colour.trim().slice(0, 40) : "";
          parts.push(isp.name + " x" + qty + (isz ? " (Size " + isz + (icl ? ", " + icl : "") + ")" : (icl ? " (" + icl + ")" : "")));
          if (isz) sizes.push(isz);
          if (icl) colours.push(icl);
          price += isp.price * qty;
        }
        product = parts.join("; ").slice(0, 1000);
        size = sizes.join(", ").slice(0, 100);
        colour = colours.join(", ").slice(0, 200);
      } else {
        const sp = await serverPrice(connString, typeof body.productId === "string" ? body.productId.trim() : "");
        if (!sp || !Number.isFinite(sp.price) || sp.price <= 0) {
          send(res, 400, { ok: false, error: "bad_product" });
          return;
        }
        if (sp.out) {
          send(res, 400, { ok: false, error: "out_of_stock", message: sp.name + " is out of stock." });
          return;
        }
        product = sp.name;
        price = sp.price;
        size = validSize(sp, size);
        soldItems.push({ id: body.productId.trim(), name: sp.name, qty: 1 });
      }
      // Coupon chhoot + delivery charge (panel se set).
      const coup = shopCfg.couponBox
        ? await couponDiscount(connString, body.coupon, price)
        : { discount: 0 };
      if (coup.error) { send(res, 400, { ok: false, error: coup.error, message: coup.message }); return; }
      // Sab par sale (panel switch): daam % kam, server par hi.
      if (shopCfg.saleOn && shopCfg.salePct > 0) {
        price = Math.max(1, Math.round(price * (100 - shopCfg.salePct) / 100));
      }
      // Itne ke upar free delivery (panel rakam).
      const effDelivery = (shopCfg.freeAbove > 0 && price - coup.discount >= shopCfg.freeAbove) ? 0 : shopCfg.delivery;
      price = price - coup.discount + effDelivery;
      if (coup.code) product = (product + " [Coupon " + coup.code + " -₹" + coup.discount + "]").slice(0, 1000);
      if (effDelivery > 0) product = (product + " [Delivery ₹" + effDelivery + "]").slice(0, 1000);
      // Galat jaankari server par hi rukti hai (2026-12-26).
      const valid = validateCustomer(body);
      if (valid.error) {
        send(res, 400, { ok: false, error: valid.error, message: valid.message });
        return;
      }
      const name = valid.name;
      const mobile = valid.mobile;
      const pincode = valid.pincode;
      const address = valid.address;
      if (!orderId || orderId.length > 80 || !product) {
        send(res, 400, { ok: false, error: "bad_order", message: "Your order could not be placed. Please try again." });
        return;
      }
      // Ek order ID ek hi baar: dobara wahi ID aaye to naya
      // order nahi banta, pehle wala jawab milta hai. Jawab me
      // naam/mobile/address nahi jata.
      const existing = await neonQuery(
        connString,
        "SELECT order_id, status, price FROM orders WHERE order_id = $1 ORDER BY id ASC LIMIT 1",
        [orderId]
      );
      if (existing[0]) {
        send(res, 200, { ok: true, duplicate: true, order_id: existing[0].order_id, status: existing[0].status, price: existing[0].price });
        return;
      }
      // Payment state is decided here, never by the client label alone.
      const label = typeof body.payment === "string" ? body.payment.trim() : "";
      const rpOrderId = typeof body.razorpay_order_id === "string" ? body.razorpay_order_id.trim() : "";
      const rpPaymentId = typeof body.razorpay_payment_id === "string" ? body.razorpay_payment_id.trim() : "";
      const rpSignature = typeof body.razorpay_signature === "string" ? body.razorpay_signature.trim() : "";
      let payment = "";
      if ((rpOrderId || rpPaymentId || rpSignature) && !shopCfg.onlinePay) {
        send(res, 403, { ok: false, error: "online_off", message: "Online payment is not available right now. Please use Cash on Delivery." });
        return;
      }
      if (label === "COD" && !shopCfg.cod) {
        send(res, 403, { ok: false, error: "cod_off", message: "Cash on Delivery is not available right now. Please pay online." });
        return;
      }
      if (rpOrderId || rpPaymentId || rpSignature) {
        // Client claims a Razorpay payment: proof must verify, else no row.
        if (!verifyRazorpayPayment(rpOrderId, rpPaymentId, rpSignature)) {
          send(res, 400, { ok: false, error: "bad_payment_proof", message: "Payment could not be verified. Please try again." });
          return;
        }
        // Wahi payment proof dobara kisi aur order par nahi chalega.
        const usedPayment = await neonQuery(
          connString,
          "SELECT order_id FROM orders WHERE razorpay_payment_id = $1 LIMIT 1",
          [rpPaymentId]
        );
        if (usedPayment[0]) {
          send(res, 409, { ok: false, error: "payment_already_used", message: "This payment is already used for another order." });
          return;
        }
        // Razorpay se asal rakam jaancho: kata paisa order ke
        // kul ke barabar ho tabhi Paid likhega.
        const rpPayment = await fetchRazorpayPayment(rpPaymentId);
        if (!rpPayment) {
          send(res, 502, { ok: false, error: "payment_check_failed", message: "Payment could not be checked. Please try again in a moment." });
          return;
        }
        if (rpPayment.status !== "captured" || rpPayment.order_id !== rpOrderId ||
            Number(rpPayment.amount) !== price * 100 || rpPayment.currency !== "INR") {
          send(res, 400, { ok: false, error: "payment_amount_mismatch", message: "Payment amount does not match this order." });
          return;
        }
        payment = "Razorpay (verified)";
      } else if (label === "Advance" || label === "COD") {
        payment = label + " (unverified)";
      } else {
        payment = "unverified";
      }
      // Fake order ki bheed par halki rok: ek hi mobile se
      // ghante me 15 se zyada, ya ek hi IP se 30 se zyada order
      // aaye to thodi der rok. Asal customer itne order nahi
      // karta, isliye wo nahi atkega.
      const ipHash = clientIp(req);
      const recent = await neonQuery(
        connString,
        "SELECT (SELECT COUNT(*)::int FROM orders WHERE mobile = $1 AND created_at > now() - interval '1 hour') AS by_mobile, (SELECT COUNT(*)::int FROM orders WHERE ip_hash = $2 AND $2 <> '' AND created_at > now() - interval '1 hour') AS by_ip",
        [mobile, ipHash]
      );
      if (recent[0] && (recent[0].by_mobile >= 15 || recent[0].by_ip >= 30)) {
        send(res, 429, { ok: false, error: "too_many_orders", message: "Too many orders from this number. Please try again after some time." });
        return;
      }
      const rows = await neonQuery(
        connString,
        "INSERT INTO orders (order_id, product, price, size, colour, customer_name, mobile, pincode, address, payment, razorpay_payment_id, razorpay_order_id, ip_hash, items_json) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14 WHERE NOT EXISTS (SELECT 1 FROM orders WHERE order_id = $1) AND ($11 = '' OR NOT EXISTS (SELECT 1 FROM orders WHERE razorpay_payment_id = $11)) RETURNING order_id, price, payment, status, created_at",
        [orderId, product, price, size, colour, name, mobile, pincode, address, payment, rpPaymentId || "", rpOrderId || "", ipHash, JSON.stringify(soldItems)]
      );
      if (!rows[0]) {
        // Beech me wahi order ID ya payment ID aa gaya.
        const again = await neonQuery(
          connString,
          "SELECT order_id, status, price FROM orders WHERE order_id = $1 ORDER BY id ASC LIMIT 1",
          [orderId]
        );
        if (again[0]) {
          send(res, 200, { ok: true, duplicate: true, order_id: again[0].order_id, status: again[0].status, price: again[0].price });
          return;
        }
        send(res, 409, { ok: false, error: "payment_already_used", message: "This payment is already used for another order." });
        return;
      }
      // Stock ginti kam karo; khatam ho to out of stock.
      try {
        for (const si of soldItems) {
          const t = si.id.indexOf("u-") === 0 ? ["user_products", "id", parseInt(si.id.slice(2), 10)]
            : si.id.indexOf("h-") === 0 ? ["shop_products", "pid", si.id.slice(2)]
            : ["featured_items", "item_id", si.id];
          await neonQuery(connString,
            "UPDATE " + t[0] + " SET stock_qty = GREATEST(0, stock_qty - $2), stock_out = CASE WHEN stock_qty - $2 <= 0 THEN TRUE ELSE stock_out END WHERE " + t[1] + " = $1 AND stock_qty >= 0",
            [t[2], si.qty]);
        }
      } catch (e) { /* stock column na ho to order na ruke */ }
      send(res, 200, { ok: true, order_id: rows[0].order_id, price: rows[0].price, payment: rows[0].payment, status: rows[0].status });
      return;
    }

    // ---- List all orders (admin only) ----
    if (req.method === "GET" && action === "") {
      const auth = await checkAdmin(req, null);
      if (!auth.ok) {
        send(res, auth.status, { ok: false, error: auth.error });
        return;
      }
      const rows = await neonQuery(
        connString,
        "SELECT id, order_id, product, price, size, colour, customer_name, mobile, pincode, address, payment, status, status_updated_at, created_at, items_json FROM orders ORDER BY id DESC",
        []
      );
      try { await addOrderPhotos(connString, rows); }
      catch (e) {
        rows.forEach(function (r) { r.photo = r.photo || ""; delete r.items_json; });
      }
      send(res, 200, { ok: true, orders: rows });
      return;
    }

    // ---- Update status (admin only) ----
    if (req.method === "POST" && action === "status") {
      const body = await readBody(req);
      const auth = await checkAdmin(req, body);
      if (!auth.ok) {
        send(res, auth.status, { ok: false, error: auth.error, retryAfterSec: auth.retryAfterSec || undefined });
        return;
      }
      const id = parseInt(body.id, 10);
      const allowed = ["new", "packed", "shipped", "delivered", "cancelled"];
      const status = allowed.indexOf(body.status) >= 0 ? body.status : "";
      if (!id || !status) {
        send(res, 400, { ok: false, error: "bad_status" });
        return;
      }
      await neonQuery(connString, "UPDATE orders SET status = $1, status_updated_at = now() WHERE id = $2", [status, id]);
      send(res, 200, { ok: true });
      return;
    }

    // ---- Delete an order (admin only) ----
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
      await neonQuery(connString, "DELETE FROM orders WHERE id = $1", [id]);
      send(res, 200, { ok: true });
      return;
    }

    send(res, 405, { ok: false, error: "method_not_allowed" });
  } catch (err) {
    send(res, 500, { ok: false, error: "server_error" });
  }
};
