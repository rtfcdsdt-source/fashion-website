// Razorpay order — Fashion Goals website (Vercel serverless function, koi dependency nahi).
// 6 featured products: har ek ₹700 = 70000 paise. 215 Meesho hoodies: har ek ki
// apni selling price (₹500/550/600) — neeche HOODIES map mein fix hai.
// Keys sirf server-side env vars RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET se aati hain.
// Page mein key/secret kabhi nahi hote, aur yahan se kabhi log ya response mein
// wapas nahi bheje jate — sirf Key ID checkout.js ko diya jata hai (woh public hota hai).
// Order banana FREE hai — sirf successful payment par ~2% fee lagti hai.
// User-added products ("u-<n>"): unki price Neon user_products table se aati hai
// (Add Product se add kiye gaye) — isliye Neon helpers yahan bhi hain.

function getConnString() {
  return (
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    process.env.NEON_DATABASE_URL ||
    ""
  );
}

async function neonQuery(connString, query, params) {
  var host = new URL(connString).host;
  var resp = await fetch("https://" + host + "/sql", {
    method: "POST",
    headers: {
      "Neon-Connection-String": connString,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ query: query, params: params || [] })
  });
  if (!resp.ok) throw new Error("db_query_failed");
  var data = await resp.json();
  return data.rows || [];
}

var FEATURED = {
  "flannel": "Red Check Flannel Shirt",
  "floral": "Floral Summer Shirt",
  "blue-jeans": "Classic Blue Jeans",
  "black-jeans": "Black Ripped Jeans",
  "light-jeans": "Light-Wash Ripped Jeans",
  "white-oxford": "White Oxford Shirt"
};
var AMOUNT_PAISE = 70000; // ₹700 (sirf featured products ke liye)
// 215 Meesho hoodies: "h-<meesho code>" -> [name, amount paise]. Har hoodie ki
// apni selling price hai (₹500/550/600 = Meesho cost ₹300–400 + ₹200), isliye
// amount yahin server par fix hai — page jo bheje, charge hamesha yahi hoga.
var HOODIES = {"h-76v4n1":["Urban Style Men's Black Fleece Hoodie",60000],"h-IUYV52":["Men's Solid Black Full Sleeve Hoodie",60000],"h-j0q7h7":["Trendy Black Hoodie For Men - Warm Fleece Winter Wear",50000],"h-i17ffk":["Men's Black Pullover Hoodie | Classic Solid Hooded Sweatshirt with Kangaroo Pock",55000],"h-ikyftq":["Men's & Women's oversized hoodie sweatshirt | relaxed fit hooded pullover",55000],"h-IKXMDP":["Men's hooded sweatshirt | plain full sleeve hoodie | premium cotton blend winter",55000],"h-I18GGR":["Men's cotton hoodie sweatshirt pack of 1 | full Sleeve hooded neck Winter wear f",50000],"h-IHQJ6V":["Regular Solid Hoodie | Men Plain Black Cotton Blend Sweatshirt",55000],"h-bda281":["classic zipper men's hoodies and swetshirt",55000],"h-J0NWHV":["Stylish hoodie for Men | plain solid full sleeve hooded sweatshirt",55000],"h-IDG51L":["Streetwear Basic Hoodie | Men Women Solid Hooded Sweatshirt",55000],"h-I7KMVG":["Relaxed Plain Hoodie | Unisex Men Women Sweatshirt",55000],"h-imqofq":["Unisex Hoodie for Men & Women Full Sleeve Kangaroo Pocket",55000],"h-I35R11":["Stylish Plain Hooded Sweatshirt | Men Women Basic Hoodie",50000],"h-IAOFYH":["Natural Solid Hooded Sweatshirt | Unisex Plain Hoodie",55000],"h-IAD6X8":["Natural Solid Hooded Sweatshirt | Unisex Plain Hoodie",55000],"h-IVUZXJ":["Men Black Full Zip Winter Hoodie",60000],"h-bdb6x6":["Men half zipper hoodies for men letast hoodies for boys",55000],"h-9jzpbs":["Premium plain black hoodie for men & women",55000],"h-iv3y4m":["Urban Men's Zip Up Hoodie – Premium Fleece Full Zip Hooded Sweatshirt, Casual Wi",60000],"h-9pmwhv":["Men's Anime Printed Hoodie | One Piece Joy Boy Luffy Graphic Hoodie | Oversized ",60000],"h-a91vsp":["Trendy Anime Printed Cotton Hoodie for Men | Oversized Luffy Graphic Hoodie | Wi",60000],"h-hkgrh2":["Men Anime Itachi Uchiha Printed Hoodie for Men - Stylish Graphic Print Fleece Ho",60000],"h-itzbau":["Unisex Black Anime Hoodie | Three Sword Samurai Back Print | Oversized Japanese ",55000],"h-IUIDHI":["Men Black Gym Hoodie | Anime Muscular Warrior Back Print | Oversized Bodybuildin",55000],"h-gysdax":["Men Black Printed Hooded Sweatshirt Car Design Full Sleeve Winter Hoodie",60000],"h-IL77IU":["Black Spider Web Graphic Printed Oversized Hoodie for Men & Women",55000],"h-7ye28w":["Trendy Mens Sweatshirts with Wolf Print",55000],"h-h6lcwt":["Men's Oversized Graphic Printed Fleece Hoodie - Drop-Shoulder Warm Winter Sweats",55000],"h-b0yyi9":["Classic Bear Graphic Print Premium Winter Hoodie for Men & Women",50000],"h-81oh6x":["Trendy Batman Logo Black Hoodie for Men - Stylish Winter Wear Sweatshirt",50000],"h-62afgs":["Men's Stylish Black Batman Printed Hoodie | Oversized Cotton Hoodie for Winter W",60000],"h-hwnxkj":["Superhero Stylish Graphic Hoodies for Men",60000],"h-HZ1SHL":["BLACK California EST. 1850 PoeticWork Oversized Hoodie for Men | Printed Streetw",55000],"h-7q8s5n":["Sweatshirt For Men | Hoodies Sweatshirts for Mens",60000],"h-H9AWYT":["Men Oversized Los Angeles Printed Hoodie | Black Hooded Sweatshirt",60000],"h-b5ohll":["Men's Black Hoodie with Cute Bear Graphic Print",55000],"h-axeipq":["Born to Rock Anime Hoodie | Men's Regular Fit Hoodie | Black Anime Hoodie for Me",55000],"h-hkhqd9":["Unisex Black Dragon Printed Hoodie | Stylish Graphic Pullover Hoodie for Men & W",55000],"h-a9aaxv":["Hoodie Black Universal Money Printed Hoodie For Mens",60000],"h-cjp0su":["VERCETTI Oversized Hoodie for Men | Back Print Streetwear Hoodie | Winter Cotton",55000],"h-e0qe0s":["VERCETTI Oversized Hoodie for Men | Back Print Streetwear Hoodie | Winter Cotton",60000],"h-ad0arg":["Eternal Moon Itachi Anime Hoodie | Itachi Uchiha Anime Hoodie | Naruto Anime Hoo",60000],"h-axgrlq":["Toji Fushiguro Behind Anime Hoodie",60000],"h-a4l16t":["Mens Black Hoodie",60000],"h-itnmvj":["Hoodie for Men",60000],"h-A8LU5V":["Black Hoodie For Mens Trendy Hoodies For Winters",60000],"h-b1gppg":["Men Black Printed Hooded Sweatshirt Performance Car Design Full Sleeve Winter Ho",60000],"h-HOT5T4":["Men's Brooklyn Graphic Printed Oversized Hoodie Sweatshirt with Back Print Casua",60000],"h-9O44EO":["One Piece Anime Hoodie | Luffy Gear 5 Joy Boy Graphic Print | Unisex Oversized C",60000],"h-i6i1uz":["Hoodie for Men",60000],"h-I2S9SH":["Hoodie for Men",60000],"h-I49ME8":["Hoodie for Men",60000],"h-i66lfq":["Hoodie for Men",60000],"h-9igcgf":["Anime Printed Hoodie For Men & Boy's",60000],"h-hk5juw":["MEN'S BLACK HOODIE",60000],"h-IZ2MUJ":["Men's Black Anime Printed Hoodie | Itachi Uchiha Graphic Back Print Hooded Sweat",55000],"h-7biycz":["Mens HOOD",55000],"h-ie1nwb":["Men's Black Anime Eyes Printed Hoodie",60000],"h-biwxyn":["Itachi Eternal Gaze Anime Hoodie",55000],"h-hjaxpp":["Black Mens Winter Hooded Sweatshirts",60000],"h-9u2hcw":["Mens Printed Hooded Sweatshirt",55000],"h-hgfm0l":["MENS HOODED FOR WINTER COLLECTIONS",55000],"h-9w2j39":["Tom & Jerry Cartoon Printed Hoodie",60000],"h-HVO2NE":["HAWKLYN Men's Black Graphic Printed Hoodie",60000],"h-hvqkyv":["SCOTT FINCHER Men's Black Graphic Printed Hoodie",60000],"h-hmqrwf":["Men Black Spider Web Graphic Printed Hoodie",60000],"h-5xtylw":["Naruto Itachi Hoodie Dropshoulder",60000],"h-76z1ws":["Unisex Cotton Naruto Hoodie Akatsuki",60000],"h-75px9x":["Trendy Black Love Printed Hoodie for Men & Women",60000],"h-gxdfqf":["Black Stylish Freedom Fleece Hoodie",60000],"h-anf3wg":["Hoodie Black Money Mens Hooded Sweatshirts",60000],"h-a7bya8":["3D Tiger Print Hoodie",55000],"h-i465zp":["Z Black Men's Stylish Printed Hoodie",55000],"h-9whhg2":["New Men's Full Sleeve Black Hooded Neck Graphic Print Hoodie For Men",55000],"h-7j670m":["Men Full Sleeve Printed Hooded Sweatshirt",60000],"h-5vgp4h":["Naruto Itachi Hoodie Dropshoulder",60000],"h-9WHHG1":["New Men's Full Sleeve Black Hooded Neck Graphic Print Hoodie For Men",55000],"h-APMH3C":["KAKASHI PRINTED BLACK HOODIES",55000],"h-hgqo8m":["Men's M Graphic Printed Oversized Hoodie with Back Print",60000],"h-5powi4":["Naruto Itachi Hoodie Anime print for mens Oversized Dropshoulder Hoodies",60000],"h-8267qq":["BENNY BROOKS Men Black Color Hooded Neck Hoodie -gojo hoodie",60000],"h-9gpmdx":["Gojo Satoru Jujutsu Kaisen Hoodie When Granted Everything, You Can't Do Anything",60000],"h-9pmevu":["One Piece Anime Hoodie | Luffy Gear 5 Joy Boy Graphic Print | Unisex Oversized C",60000],"h-a5hg6i":["Men's Oversized Black Cotton hoodie heart desing",55000],"h-7ivwow":["Back Printed Hooded Neck Anime Hoodies for Men | BlackHOODIE",55000],"h-9tb0v8":["Trendy Anime Printed Black Hoodie for Men & Boys (Killua Design)",55000],"h-a5gdyi":["TRENDY OVERSIZE HODDIES / ANIME PRINT HODDIES/ HODDIE FOR MEN / HODDIE FOR WOMEN",55000],"h-a84q03":["Full sleeves hoodies for men, warm hoodies for boys, fleece inside sweatshirt fo",55000],"h-a9bgkh":["Men Anime Casual Sweatshirt Hooded for Men Regular fit Jujutsu Sweatshirt Goku S",55000],"h-A8GPAH":["Anime Printed Hoodie | Unisex Itachi Uchiha Hoodie | Oversized Winter Hoodie for",60000],"h-5klf57":["Men's Hooded Sweatshirt",60000],"h-76v01w":["Urban Style Men's Black Fleece Hoodie",60000],"h-776V6Q":["Warm Fleece Pullover Hoodie In Budget-friendly comfy for Men",50000],"h-7kirpg":["Sant fashion Men Hoodie Full Sleeve Printed Hooded Sweatshirt",55000],"h-7wv4m5":["Trendy Black Hoodie for Men with Anime Print | Stylish Winter Wear Sweatshirt",60000],"h-9lwbng":["men graphic printed hoodie",60000],"h-9m32e6":["Trendy Men solid hoodie jacket",55000],"h-9sk7rm":["Men's Regular Fit Full Sleeve Winterwear Casual Zipper Hoodie For Men",55000],"h-A850NC":["Men Hooded Sweatshirt | Cotton Fleece Winter Wear Hoodie for Men-Stylish Winter ",50000],"h-AEA3C9":["Mens Printed Hooded Sweatshirt, Fleece Material Full Sleeves Jumper Mens Winter ",55000],"h-AI4V9P":["Hooded Bts Junkook Hoodies Sweatshirts Bts Army Hoodie",60000],"h-HVO2NL":["HAWKLYN Men's Black Graphic Printed Hoodie",60000],"h-HVQKYW":["SCOTT FINCHER Men's Black Graphic Printed Hoodie",60000],"h-HXX73E":["MEN'S FLEECE HOODIES FOR WINTER SWEATSHIRTS HOODIE",55000],"h-I92WN4":["Men's Solid Fleece Hoodie | Pullover Hooded Sweatshirt",55000],"h-ibietf":["Winter Hooded Sweatshirts For Mens",60000],"h-icd322":["Premium Fleece Pullover Hoodie for Men - Regular Fit, Warm & Cozy Sweatshirt",60000],"h-IE0EUF":["VOSIMO MEN'S ZIPPER HOODIE SWEATSHIRT",55000],"h-IGFJAE":["Men's Black Printed Hoodie - Victory Stay Hungry",60000],"h-IIKIUL":["Men's Vintage Graphic Hoodie",50000],"h-IUDJJR":["Men black hoodie for winters",60000],"h-iyuo65":["Men's Black Hoodie for Winter | Stylish Casual Sweatshirt for Men",50000],"h-gukke6":["Trendy Men solid hoodie jacket",55000],"h-C92IZZ":["Mens hooded Sweatshirt",55000],"h-4XIE8T":["Mens Printed Hooded Sweatshirt by Hip Hop Fashion",50000],"h-C0PXH9":["Mens Hooded Sweatshirt",55000],"h-IQ7J89":["Men,s Black and White Full Sleeve Zipper Hoodie (pack of 1 )",50000],"h-IW6TY6":["MEN S HOODIE",50000],"h-9wzxca":["Mens Designer Hoodies | designer Hoodies Pullover Hoodie | Cool Sweatshirts | ho",55000],"h-9X061Y":["Mens Designer Hoodies | designer Hoodies Pullover Hoodie | Cool Sweatshirts | ho",55000],"h-a6yxw0":["Men's hoodie",55000],"h-9LZHYV":["Classic Men's Maroon Fleece Hoodie | Full Sleeve Solid Hooded Sweatshirt for Win",55000],"h-IHLSHJ":["Regular Solid Maroon Hoodie | Men Plain Cotton Blend Sweatshirt | Full Sleeve Re",55000],"h-IA8DJ2":["Men's Full Sleeve Solid Hooded Fleece Hoodie Stylish & Casual Wear",50000],"h-ad82vf":["Myali Fancy Wine Printed Men's Hoodie Sweatshirt in Fleece fabric for winter wea",60000],"h-7rboq8":["Trending funky classy wine and white hoodie for mens los engles hoodie",55000],"h-5ol5ej":["Mens Designer Hoodies | designer Hoodies Pullover Hoodie | Cool Sweatshirts | ho",50000],"h-APVDD2":["Hoodie T-Shirt for Men | Warm Winter Wear Sweatshirt | Soft Stylish Casual Hoodi",55000],"h-hv3y0k":["Men's Maroon New York Printed Hoodie | Oversized Graphic Streetwear Sweatshirt |",55000],"h-HV3C19":["Men's Brown Car Graphic Hoodie | Oversized Automotive Printed Hoodie | Racing Ca",55000],"h-IDQD8Q":["Daily Solid Hoodie | Unisex Plain Cotton Blend Sweatshirt | Full Sleeve Regular ",55000],"h-I4T0II":["VOSIMO MEN'S ZIPPER HOODIE SWEATSHIRT",55000],"h-hxygvt":["MEN'S FLEECE HOODIES FOR WINTER SWEATSHIRTS HOODIE",60000],"h-ITNHZY":["Unisex Hoodie For Winter",60000],"h-7lkcur":["Men's stylish maroon and white losengles hoodie",55000],"h-66862":["Men Top Wear Active Printed Woolen Hoodie Jacket",60000],"h-icxeq0":["Casual Solid Hoodie | Men & Women Basic Hooded Sweatshirt | Soft Cotton Blend | ",55000],"h-66p6de":["Affordable hoodie sweatshirt best comphy stylish design with unique imported and",55000],"h-67vwfv":["Budget-Friendly hoodie sweatshirt with unique and stretchable fabric for Men and",55000],"h-68nv4e":["Classic Affordable Winter Trendy Sweatshirts & Hoodies Budget-friendly comfy for",60000],"h-IGZU7C":["ComfortFit Solid Hoodie | Unisex Plain Hooded Sweatshirt | Soft Cotton Blend | F",55000],"h-I18GGN":["Men's cotton hoodie sweatshirt pack of 1 | full Sleeve hooded neck Winter wear f",50000],"h-5y6bxs":["STYLISH MENS Winter Fleece Pullover Men's Hooded Sweater",55000],"h-IFBZ0N":["Men's Printed Hoodie | Heart Graphic Print Hooded Sweatshirt | Full Sleeve Winte",60000],"h-62q35p":["Classic Sweatshirt Hoody full sleevs with unique imported and stretchable fabric",60000],"h-I9CB6D":["VOSIMO MEN'S HOODIE SWEATSHIRT",55000],"h-IKR2TG":["Men's wine Fleece Hoodie with Graphic Print on Back, Small Front Print, Full Sle",60000],"h-H7XS1L":["Style Leader Mens Winter Freedom Hoodie For Men",55000],"h-7tita4":["Trendy Quality Hoodie Budget-friendly comfort wear for Men",55000],"h-igh97h":["Sky Blue & Casual Winter Hoodie for Men",60000],"h-hlrgb0":["Sky Blue Papa Love Graphic Hoodie for Men & Women | Premium Heart Print Pullover",60000],"h-HW3L0B":["Men's Sky Blue Hoodie",55000],"h-ayfk83":["Hoodie Sky Blue Freedom Mens Casual Hooded Sweatshirts",60000],"h-IHQJ6Q":["Regular Solid Hoodie | Men Plain Blue Cotton Blend Sweatshirt | Full Sleeve Regu",55000],"h-2kuurh":["Men's Hoodie ll Sweatshirt ll Winter Wear ll Hoodie for Mens",55000],"h-9YPGHI":["Vigilante Men's Fullsleeve Hooded Navy Blue Cotton Sweatshirt",55000],"h-7MS6DE":["Men's Cotton Hoodie Sweatshirt Blue pack of 1 | Full Sleeve Hooded Neck Winter W",55000],"h-I17IXK":["hoodie for men,sky blue hoodies for men",60000],"h-I17IXN":["hoodie for men,sky blue hoodies for men",55000],"h-5z70hy":["stylish mens plan hoodie",55000],"h-a91vsn":["Trendy Anime Printed Cotton Hoodie for Men | Oversized Luffy Graphic Hoodie | Wi",60000],"h-9w27nv":["Unisex Naruto Kakashi Hatake Printed Hoodie | Anime Oversized Hoodie for Men & W",60000],"h-9piiq6":["Stylish Men Printed Hoodie | Oversized Winter Hoodie for Men | Trendy Graphic Ho",55000],"h-9XCAL6":["Stylish Men Printed Hoodie | Oversized Winter Hoodie for Men",60000],"h-B0YJT3":["KEESOR Men's Sweatshirt",55000],"h-74AWS9":["Men's hoodie sweatshirt best comfy design",50000],"h-ITNUE5":["hoodie for men",60000],"h-awwz1r":["Hoodie Sky Blue Freedom Mens And Girls Hooded Sweatshirts",60000],"h-A75ZJZ":["Sweatshirt and Hoodie for men | Cozy Sweatshirt for Men | Winter Hoodie | Winter",55000],"h-61l5ck":["hoods/ hood/ hoodie/ hoodies/ men hood/ men hood/ hood for men/ hood for men/ ho",55000],"h-9wzxcc":["Mens Designer Hoodies | designer Hoodies Pullover Hoodie | Cool Sweatshirts | ho",55000],"h-68jrzm":["Men Woolen Solid Hoodie Sweatshirt",60000],"h-a49u5l":["Men Hood TShirts | Full Sleeve Hoodie For Men | Solid Mens Hood Neck Sweatshirt ",55000],"h-66860":["Men Top Wear Active Printed Woolen Hoodie Jacket",60000],"h-9mv915":["STYLISH TRIANGLE PRINTED MEN hoodie jacket",60000],"h-5z70i0":["stylish mens plan hoodie",55000],"h-a49u5j":["Men Hood TShirts | Full Sleeve Hoodie For Men | Solid Mens Hood Neck Sweatshirt ",55000],"h-I1L94U":["Men's Fleece Hoodie Sweatshirt | Warm & Cozy Winter Hooded Pullover | Casual Ful",55000],"h-9me90l":["STYLISH TRIANGLE PRINTED MEN hoodie jacket",60000],"h-I0X61N":["Men's Fleece Hoodie Sweatshirt | Warm Winter Hooded Sweatshirt | Casual Pullover",55000],"h-apvbc2":["Hoodie T-Shirt for Men | Warm Winter Wear Sweatshirt | Soft Stylish Casual Hoodi",55000],"h-9me6be":["STYLISH TRIANGLE PRINTED MEN hoodie jacket",60000],"h-I0X61O":["Men's Fleece Hoodie Sweatshirt | Warm Winter Hooded Sweatshirt | Casual Pullover",55000],"h-ay48fr":["Men's Warm Hoodie T-Shirt | Soft Winter Casual Sweatshirt",50000],"h-I1L94Y":["Men's Fleece Hoodie Sweatshirt | Warm & Cozy Winter Hooded Pullover | Casual Ful",55000],"h-apvbc4":["Hoodie T-Shirt for Men | Warm Winter Wear Sweatshirt | Soft Stylish Casual Hoodi",55000],"h-it2rrm":["Men's Pista Green Coffee Printed Hooded Sweatshirt",60000],"h-5v57gr":["STYLISH MENS HOODIE SWEATSHIRT COTTON FLEECE",55000],"h-ipfe0z":["Men's Warm Hoodie T-Shirt | Soft Winter Casual Sweatshirt",55000],"h-5v2z63":["STYLISH MENS HOODIE SWEATSHIRT",55000],"h-1MJ46Z":["Men's Front Cut Full Sleeves Hoodies Tshirts with Mask Yellow",60000],"h-7ge2fc":["Trendy Classic Women's and Men's Hoodie Latest Trends Best Quality",50000],"h-hsi2ek":["BEING WANTED Trendy Grahpic Printed Men's Hooded Sweatshirt",60000],"h-68q2aw":["Trendy Quality Hoodie Budget-friendly comfort wear for Men",55000],"h-7b4j4y":["Men's Pure Cotton Fleece Winter Hoodie—Warm & Stylish Sweatshirt",50000],"h-5mal7s":["Men's Affordable Winter Printed Hoodie,Pullover Jacket And Sweatshirt",50000],"h-IDS8NQ":["Daily Solid Hoodie | Unisex Plain Cotton Blend Sweatshirt | Full Sleeve Regular ",55000],"h-9RR3NA":["Trendy Elegant Men Sweatshirts",55000],"h-IVUZ7O":["Men Textured Pink Zipper Sweatshirt",60000],"h-9ra24v":["Unisex Anime Print Hoodie for Men & Women | Oversized Casual Sweatshirt with Sty",60000],"h-9w27ns":["Unisex Naruto Kakashi Hatake Printed Hoodie | Anime Oversized Hoodie for Men & W",60000],"h-7ax8o7":["Hoodie Sweatshirt Men Boy casual stylish latest White Black Pink Lavender Beige ",55000],"h-gzz5iq":["Men's Premium Lavender Anime Itachi Printed Hooded Sweatshirt | Heavy Fleece Fab",55000],"h-9rr3n9":["Trendy Hoodie for Men with Anime Print | Stylish Winter Wear Sweatshirt",60000],"h-9sa2tk":["fleece winter hoodie, full sleeve hoodie, hoodie with kangaru pocket, warm hoodi",55000],"h-a3fxig":["LIGHT PURPLE HOODIE 202 2 COLOUR",55000],"h-hxmatr":["Men Plain Casual Hoodie Dusty Rose / Mauve Hoodie",55000],"h-a6agir":["Trendy Unisex Los Angeles California Printed Hoodie for Men & Women | Soft Fleec",50000],"h-5y6bxx":["STYLISH MENS HOODIE SWEATSHIRT",60000],"h-hemzm6":["Men's Lavender Anime Printed Hoodie | Stylish Graphic Pullover Hooded Sweatshirt",60000],"h-HKGUUN":["Men's Itachi Anime Printed Sweatshirt Hoodie",60000],"h-ISSSSL":["Men's Lavender Anime Printed Oversized Hoodie, Korean Streetwear Style Winter Sw",55000],"h-7DTFH2":["Men's Sweatshirts Hoodi Anime Design",60000],"h-HK5CX9":["MEN'S STYLISH HOODIE",55000]};
var FETCH_TIMEOUT_MS = 8000; // Vercel Hobby 10s limit ke andar rehne ke liye

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(obj));
}

// Panel shop control (2026-12-27): featured/hoodie ka naam-daam
// pehle Neon se, taaki panel se badla daam payment me bhi lage
// aur hataya product kharida na ja sake. DB band ho tabhi purani
// server list. Jawab: {name, paise} ya null (product nahi hai).
async function dbPrice(productId) {
  var conn = getConnString();
  if (!conn || !productId) return undefined;
  try {
    if (FEATURED[productId]) {
      var fr = await neonQuery(conn, "SELECT title, price, stock_out FROM featured_items WHERE item_id = $1", [productId]);
      if (!fr.length) return null;
      return { name: fr[0].title, paise: Math.round(Number(fr[0].price) * 100), out: !!fr[0].stock_out };
    }
    if (productId.indexOf("h-") === 0) {
      var hr = await neonQuery(conn, "SELECT name, price, stock_out FROM shop_products WHERE pid = $1", [productId.slice(2)]);
      if (!hr.length) return null;
      return { name: hr[0].name, paise: Math.round(Number(hr[0].price) * 100), out: !!hr[0].stock_out };
    }
  } catch (e) { return undefined; }
  return undefined;
}

module.exports = async function (req, res) {
  if (req.method !== "POST") {
    return send(res, 405, { ok: false, error: "Sirf POST allowed hai." });
  }
  // India-only delivery (Shiva, 2026-12-26): bahar ke desh wale
  // ka Razorpay order bane hi na, paisa katne se pehle ruk jaye.
  // Desh pata na chale to rokna mat — India wala kabhi na ruke.
  var fgCountry = String((req.headers && (req.headers["x-vercel-ip-country"] || req.headers["cf-ipcountry"])) || "").trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(fgCountry) && fgCountry !== "IN") {
    return send(res, 403, { ok: false, error: "india_only", message: "Delivery is available in India only." });
  }
  var body = req.body;
  if (typeof body === "string") {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};
  // Panel shop control (2026-12-27): dukaan band ho to Razorpay
  // order bane hi na; delivery charge + coupon chhoot rakam me.
  var shopCfg = { open: true, delivery: 0, onlinePay: true, couponBox: true };
  try {
    var cfgConn = getConnString();
    if (cfgConn) {
      var cfgRows = await neonQuery(cfgConn,
        "SELECT skey, sval FROM shop_settings WHERE skey IN ('shop_open','delivery_charge','online_pay','coupon_box','x_free_above','x_sale_on','x_sale_pct','x_sale_ends','x_schedule_on','x_open_time','x_close_time')", []);
      cfgRows.forEach(function (r) {
        if (r.skey === "shop_open") shopCfg.open = r.sval !== "0";
        if (r.skey === "delivery_charge") shopCfg.delivery = parseInt(r.sval, 10) || 0;
        if (r.skey === "online_pay") shopCfg.onlinePay = r.sval !== "0";
        if (r.skey === "coupon_box") shopCfg.couponBox = r.sval !== "0";
        if (r.skey === "x_free_above") shopCfg.freeAbove = parseInt(r.sval, 10) || 0;
        if (r.skey === "x_sale_on") shopCfg.saleOn = r.sval === "1";
        if (r.skey === "x_sale_pct") shopCfg.salePct = Math.min(90, parseInt(r.sval, 10) || 0);
        if (r.skey === "x_sale_ends") shopCfg.saleEnds = r.sval;
        if (r.skey === "x_schedule_on") shopCfg._sched = r.sval === "1";
        if (r.skey === "x_open_time") shopCfg._openT = r.sval;
        if (r.skey === "x_close_time") shopCfg._closeT = r.sval;
      });
      if (shopCfg._sched && /^\d{2}:\d{2}$/.test(shopCfg._openT || "") && /^\d{2}:\d{2}$/.test(shopCfg._closeT || "")) {
        var nowIst = new Date(Date.now() + 5.5 * 3600 * 1000);
        var curT = String(nowIst.getUTCHours()).padStart(2, "0") + ":" + String(nowIst.getUTCMinutes()).padStart(2, "0");
        var inTime = shopCfg._openT <= shopCfg._closeT ? (curT >= shopCfg._openT && curT < shopCfg._closeT) : (curT >= shopCfg._openT || curT < shopCfg._closeT);
        if (!inTime) shopCfg.open = false;
      }
      if (shopCfg.saleOn && shopCfg.saleEnds && Date.parse(shopCfg.saleEnds) && Date.now() > Date.parse(shopCfg.saleEnds)) shopCfg.saleOn = false;
    }
  } catch (e) { /* table na ho to chalu, muft */ }
  if (!shopCfg.open) {
    return send(res, 403, { ok: false, error: "Shop is closed. Please come back later." });
  }
  if (!shopCfg.onlinePay) {
    return send(res, 403, { ok: false, error: "Online payment is not available right now. Please use Cash on Delivery." });
  }
  // Sale % kam + itne ke upar free delivery — orders.js jaisa
  // hi hisaab, taaki payment aur order ki rakam mile.
  function fgSaleFree(itemsPaise, discountPaise) {
    var items = itemsPaise;
    if (shopCfg.saleOn && shopCfg.salePct > 0) items = Math.max(100, Math.round(items * (100 - shopCfg.salePct) / 100));
    var after = items - discountPaise;
    var del = (shopCfg.freeAbove > 0 && after >= shopCfg.freeAbove * 100) ? 0 : (shopCfg.delivery || 0) * 100;
    return after + del;
  }
  async function couponPaise(itemsPaise) {
    var code = typeof body.coupon === "string" ? body.coupon.trim().toUpperCase().slice(0, 30) : "";
    if (!code || !shopCfg.couponBox) return { discount: 0 };
    try {
      var rows = await neonQuery(getConnString(),
        "SELECT kind, value FROM shop_coupons WHERE code = $1 AND active = TRUE", [code]);
      if (!rows.length) return { error: "This coupon code is not correct." };
      var d = rows[0].kind === "percent"
        ? Math.floor(itemsPaise * Math.min(100, rows[0].value) / 100)
        : rows[0].value * 100;
      if (d > itemsPaise) d = itemsPaise;
      return { discount: Math.max(0, d) };
    } catch (e) { return { discount: 0 }; }
  }
  // Cart order (2026-12-25): items[] aaye to har item ka daam server
  // list se jod kar ek Razorpay order banta hai.
  if (Array.isArray(body.items) && body.items.length) {
    if (body.items.length > 20) {
      return send(res, 400, { ok: false, error: "Ye product Razorpay se nahi kharida ja sakta." });
    }
    var cartAmount = 0;
    var cartNames = [];
    for (var ci = 0; ci < body.items.length; ci++) {
      var cit = body.items[ci] || {};
      var cqty = Math.max(1, Math.min(10, parseInt(cit.qty, 10) || 1));
      var cpid = typeof cit.productId === "string" ? cit.productId.trim() : "";
      var cdb = (FEATURED[cpid] || cpid.indexOf("h-") === 0) ? await dbPrice(cpid) : undefined;
      if (cdb === null) {
        return send(res, 400, { ok: false, error: "Ye product Razorpay se nahi kharida ja sakta." });
      }
      if (cdb && cdb.out) {
        return send(res, 400, { ok: false, error: cdb.name + " is out of stock." });
      }
      if (cdb) { cartAmount += cdb.paise * cqty; cartNames.push(cdb.name + " x" + cqty); }
      else if (FEATURED[cpid]) { cartAmount += AMOUNT_PAISE * cqty; cartNames.push(FEATURED[cpid] + " x" + cqty); }
      else if (HOODIES[cpid]) { cartAmount += HOODIES[cpid][1] * cqty; cartNames.push(HOODIES[cpid][0] + " x" + cqty); }
      else if (cpid.indexOf("u-") === 0) {
        var cuid = parseInt(cpid.slice(2), 10);
        var cconn = getConnString();
        if (!cuid || !cconn) return send(res, 400, { ok: false, error: "Ye product Razorpay se nahi kharida ja sakta." });
        var crows;
        try { crows = await neonQuery(cconn, "SELECT name, price, stock_out FROM user_products WHERE id = $1", [cuid]); }
        catch (e) { return send(res, 502, { ok: false, error: "Razorpay se order nahi bana — dobara try karo." }); }
        if (!crows.length || !(Number(crows[0].price) > 0)) return send(res, 400, { ok: false, error: "Ye product Razorpay se nahi kharida ja sakta." });
        if (crows[0].stock_out) return send(res, 400, { ok: false, error: crows[0].name + " is out of stock." });
        cartAmount += Math.round(Number(crows[0].price) * 100) * cqty;
        cartNames.push(crows[0].name + " x" + cqty);
      } else {
        return send(res, 400, { ok: false, error: "Ye product Razorpay se nahi kharida ja sakta." });
      }
    }
    var cpn = await couponPaise(cartAmount);
    if (cpn.error) return send(res, 400, { ok: false, error: cpn.error });
    cartAmount = fgSaleFree(cartAmount, cpn.discount);
    body = { productId: "cart", _cartAmount: cartAmount, _cartName: cartNames.join("; ").slice(0, 400) };
  }
  var productId = body.productId;
  var isFeatured = !!(productId && FEATURED[productId]);
  var hoodie = productId ? HOODIES[productId] : null;
  var amountPaise = 0;
  var productName = "";
  if (body._cartAmount) {
    amountPaise = body._cartAmount;
    productName = body._cartName;
  } else if (isFeatured || hoodie) {
    var sdb = await dbPrice(productId);
    if (sdb === null) {
      return send(res, 400, { ok: false, error: "Ye product Razorpay se nahi kharida ja sakta." });
    }
    if (sdb && sdb.out) {
      return send(res, 400, { ok: false, error: sdb.name + " is out of stock." });
    }
    if (sdb) {
      amountPaise = sdb.paise;
      productName = sdb.name;
    } else if (isFeatured) {
      amountPaise = AMOUNT_PAISE;
      productName = FEATURED[productId];
    } else {
      amountPaise = hoodie[1];
      productName = hoodie[0];
    }
    if (!amountPaise || amountPaise <= 0) {
      return send(res, 400, { ok: false, error: "Ye product Razorpay se nahi kharida ja sakta." });
    }
  } else if (productId && productId.indexOf("u-") === 0) {
    // User-added product: price Neon user_products table se lao.
    var uid = parseInt(productId.slice(2), 10);
    if (!uid) {
      return send(res, 400, { ok: false, error: "Ye product Razorpay se nahi kharida ja sakta." });
    }
    var connString = getConnString();
    if (!connString) {
      return send(res, 503, { ok: false, error: "Razorpay abhi set nahi hua hai, thodi der baad try karo." });
    }
    var rows;
    try {
      rows = await neonQuery(connString, "SELECT name, price, stock_out FROM user_products WHERE id = $1", [uid]);
    } catch (e) {
      return send(res, 502, { ok: false, error: "Razorpay se order nahi bana — dobara try karo." });
    }
    if (!rows.length) {
      return send(res, 400, { ok: false, error: "Ye product Razorpay se nahi kharida ja sakta." });
    }
    if (rows[0].stock_out) {
      return send(res, 400, { ok: false, error: rows[0].name + " is out of stock." });
    }
    productName = rows[0].name;
    amountPaise = Math.round(Number(rows[0].price) * 100);
    if (!amountPaise || amountPaise <= 0) {
      return send(res, 400, { ok: false, error: "Ye product Razorpay se nahi kharida ja sakta." });
    }
  } else {
    return send(res, 400, { ok: false, error: "Ye product Razorpay se nahi kharida ja sakta." });
  }
  if (!body._cartAmount) {
    var cpn2 = await couponPaise(amountPaise);
    if (cpn2.error) return send(res, 400, { ok: false, error: cpn2.error });
    amountPaise = fgSaleFree(amountPaise, cpn2.discount);
  }
  var keyId = process.env.RAZORPAY_KEY_ID;
  var secret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !secret) {
    return send(res, 503, { ok: false, error: "Razorpay abhi set nahi hua hai, thodi der baad try karo." });
  }
  // Receipt hi Order ID hai — UPI flow jaisa "FG" + timestamp format,
  // taaki payment aur WhatsApp order ek hi ID se match ho sakein.
  var receipt = "FG" + Date.now() + Math.random().toString(36).slice(2, 8).toUpperCase();
  var ctrl = new AbortController();
  var timer = setTimeout(function () { ctrl.abort(); }, FETCH_TIMEOUT_MS);
  try {
    var r = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Basic " + Buffer.from(keyId + ":" + secret).toString("base64")
      },
      body: JSON.stringify({
        amount: amountPaise,
        currency: "INR",
        receipt: receipt,
        notes: { product: productId, name: productName }
      }),
      signal: ctrl.signal
    });
    var data = {};
    try { data = await r.json(); } catch (e) { data = {}; }
    if (!r.ok || !data.id) {
      return send(res, 502, { ok: false, error: "Razorpay se order nahi bana — dobara try karo." });
    }
    return send(res, 200, {
      ok: true,
      orderId: data.id,
      receipt: receipt,
      keyId: keyId,
      amount: amountPaise,
      currency: "INR"
    });
  } catch (e) {
    return send(res, 504, { ok: false, error: "Razorpay se jod nahi paya — dobara try karo." });
  } finally {
    clearTimeout(timer);
  }
};
