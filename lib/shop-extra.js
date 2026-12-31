// api/extra.js — Panel ki 25 khaas cheezein (Shiva, 2026-12-28).
// Settings shop_settings me, sawal-jawab product_qa me, dekhe
// gaye product_views me, stock/chhupana product table ke naye
// column me. Photo sirf link se, direct photo data kabhi nahi.
const { checkAdmin } = require("./admin-auth");
function getConnString(){return process.env.DATABASE_URL||process.env.POSTGRES_URL||process.env.NEON_DATABASE_URL||"";}
async function neonQuery(cs,q,p){const host=new URL(cs).host;const r=await fetch("https://"+host+"/sql",{method:"POST",headers:{"Neon-Connection-String":cs,"Content-Type":"application/json"},body:JSON.stringify({query:q,params:p||[]})});if(!r.ok)throw new Error("db_query_failed");const d=await r.json();return d.rows||[];}
function readBody(req){return new Promise(function(resolve){if(req.body){if(typeof req.body==="string"){try{resolve(JSON.parse(req.body));}catch(e){resolve({});}}else resolve(req.body);return;}let raw="";req.on("data",function(c){raw+=c;});req.on("end",function(){try{resolve(raw?JSON.parse(raw):{});}catch(e){resolve({});}});req.on("error",function(){resolve({});});});}
function send(res,status,obj){res.setHeader("Cache-Control","no-store");res.setHeader("Content-Type","application/json");res.status(status).json(obj);}
let ensured=false;
async function ensure(cs){
  if(ensured)return;
  const qs=[
    "CREATE TABLE IF NOT EXISTS shop_settings (skey TEXT PRIMARY KEY, sval TEXT NOT NULL DEFAULT '')",
    "CREATE TABLE IF NOT EXISTS product_qa (id SERIAL PRIMARY KEY, product_id TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', question TEXT NOT NULL DEFAULT '', answer TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now())",
    "CREATE TABLE IF NOT EXISTS product_views (product_id TEXT PRIMARY KEY, views INT NOT NULL DEFAULT 0)",
    "ALTER TABLE orders ADD COLUMN IF NOT EXISTS seller_note TEXT NOT NULL DEFAULT ''"
  ];
  ["featured_items","shop_products","user_products"].forEach(function(t){
    qs.push("ALTER TABLE "+t+" ADD COLUMN IF NOT EXISTS stock_qty INT NOT NULL DEFAULT -1");
    qs.push("ALTER TABLE "+t+" ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT FALSE");
  });
  for(const q of qs){try{await neonQuery(cs,q,[]);}catch(e){}}
  ensured=true;
}
const KEYS={freeAbove:"x_free_above",saleEnds:"x_sale_ends",saleOn:"x_sale_on",salePct:"x_sale_pct",alsoIds:"x_also_ids",pinDays:"x_pin_days",openTime:"x_open_time",closeTime:"x_close_time",scheduleOn:"x_schedule_on",sortBar:"x_sort_bar",seenRow:"x_seen_row",cartReminder:"x_cart_reminder",pinCheck:"x_pin_check",questions:"x_questions",photoZoom:"x_photo_zoom",orderAgain:"x_order_again",wishBadge:"x_wish_badge",productLink:"x_product_link"};
async function settingsMap(cs){
  const rows=await neonQuery(cs,"SELECT skey,sval FROM shop_settings WHERE skey LIKE 'x\\_%'",[]).catch(function(){return[];});
  const m={};rows.forEach(function(r){m[r.skey]=r.sval;});
  return{
    freeAbove:parseInt(m.x_free_above,10)||0,
    saleEnds:m.x_sale_ends||"",
    saleOn:m.x_sale_on==="1",
    salePct:Math.min(90,parseInt(m.x_sale_pct,10)||0),
    alsoIds:(m.x_also_ids||"").split(",").map(function(s){return s.trim();}).filter(Boolean).slice(0,3),
    pinDays:m.x_pin_days||"",
    openTime:m.x_open_time||"",closeTime:m.x_close_time||"",
    scheduleOn:m.x_schedule_on==="1",
    sortBar:m.x_sort_bar==="1",seenRow:m.x_seen_row==="1",
    cartReminder:m.x_cart_reminder==="1",pinCheck:m.x_pin_check==="1",
    questions:m.x_questions==="1",photoZoom:m.x_photo_zoom==="1",
    orderAgain:m.x_order_again==="1",wishBadge:m.x_wish_badge==="1",
    productLink:m.x_product_link==="1"
  };
}
function tableFor(id){
  if(typeof id!=="string")return null;
  if(id.indexOf("u-")===0)return{t:"user_products",where:"id=$1",key:parseInt(id.slice(2),10)||0};
  if(id.indexOf("h-")===0)return{t:"shop_products",where:"pid=$1",key:id.slice(2)};
  return{t:"featured_items",where:"item_id=$1",key:id};
}
module.exports=async function(req,res){
  const cs=getConnString();
  if(!cs){send(res,500,{ok:false,error:"no_db"});return;}
  const url=new URL(req.url,"http://x");
  const action=(url.searchParams.get("action")||"").replace(/^x-/,"");
  try{
    await ensure(cs);
    if(req.method==="GET"&&action==="settings"){
      const s=await settingsMap(cs);
      // Stock/chhupaye product ki haal dukaan ko.
      const stock={};
      const queries=[
        ["SELECT item_id AS id,stock_qty,hidden FROM featured_items WHERE stock_qty>=0 OR hidden=TRUE",""],
        ["SELECT pid AS id,stock_qty,hidden FROM shop_products WHERE stock_qty>=0 OR hidden=TRUE","h-"],
        ["SELECT id,stock_qty,hidden FROM user_products WHERE stock_qty>=0 OR hidden=TRUE","u-"]
      ];
      for(const q of queries){
        const rows=await neonQuery(cs,q[0],[]).catch(function(){return[];});
        rows.forEach(function(r){stock[q[1]+r.id]={stock:parseInt(r.stock_qty,10),hidden:!!r.hidden};});
      }
      s.stock=stock;
      send(res,200,Object.assign({ok:true},s));return;
    }
    if(req.method==="GET"&&action==="qa"){
      const pid=(url.searchParams.get("product")||"").slice(0,80);
      const rows=await neonQuery(cs,"SELECT id,name,question,answer,created_at FROM product_qa WHERE product_id=$1 ORDER BY id DESC LIMIT 50",[pid]);
      send(res,200,{ok:true,items:rows});return;
    }
    if(req.method==="POST"&&action==="qa-ask"){
      const body=await readBody(req);
      const pid=typeof body.product==="string"?body.product.trim().slice(0,80):"";
      const name=typeof body.name==="string"?body.name.trim().slice(0,60):"";
      const q=typeof body.question==="string"?body.question.trim().slice(0,500):"";
      if(!pid||q.length<3){send(res,400,{ok:false,error:"bad_question",message:"Write your question first."});return;}
      if(/https?:\/\/|www\./i.test(q)){send(res,400,{ok:false,error:"bad_question",message:"Links are not allowed in questions."});return;}
      const rows=await neonQuery(cs,"INSERT INTO product_qa (product_id,name,question) VALUES ($1,$2,$3) RETURNING id",[pid,name,q]);
      send(res,200,{ok:true,id:rows[0]&&rows[0].id});return;
    }
    if(req.method==="POST"&&action==="view"){
      const body=await readBody(req);
      const pid=typeof body.product==="string"?body.product.trim().slice(0,80):"";
      if(pid)await neonQuery(cs,"INSERT INTO product_views (product_id,views) VALUES ($1,1) ON CONFLICT (product_id) DO UPDATE SET views=product_views.views+1",[pid]).catch(function(){});
      send(res,200,{ok:true});return;
    }
    if(req.method==="GET"&&action==="order-notes"){
      const ids=(url.searchParams.get("ids")||"").split(",").map(function(s){return s.trim();}).filter(Boolean).slice(0,50);
      const notes={};
      if(ids.length){
        const rows=await neonQuery(cs,"SELECT order_id,seller_note FROM orders WHERE order_id = ANY($1)",[ids]).catch(function(){return[];});
        rows.forEach(function(r){if(r.seller_note)notes[r.order_id]=r.seller_note;});
      }
      send(res,200,{ok:true,notes:notes});return;
    }
    // ---- Panel wale kaam (admin code) ----
    const body=req.method==="POST"?await readBody(req):{};
    const auth=await checkAdmin(req,body);
    if(!auth.ok){send(res,auth.status,{ok:false,error:auth.error});return;}
    if(req.method==="POST"&&action==="set"){
      const sets=[];
      if(body.freeAbove!==undefined){const v=parseInt(body.freeAbove,10);if(!(v>=0)||v>1000000){send(res,400,{ok:false,error:"bad_value"});return;}sets.push([KEYS.freeAbove,String(v)]);}
      if(typeof body.saleEnds==="string")sets.push([KEYS.saleEnds,body.saleEnds.trim().slice(0,40)]);
      if(typeof body.saleOn==="boolean")sets.push([KEYS.saleOn,body.saleOn?"1":"0"]);
      if(body.salePct!==undefined){const v=parseInt(body.salePct,10);if(!(v>=0)||v>90){send(res,400,{ok:false,error:"bad_value"});return;}sets.push([KEYS.salePct,String(v)]);}
      if(Array.isArray(body.alsoIds))sets.push([KEYS.alsoIds,body.alsoIds.map(function(s){return String(s).trim().slice(0,80);}).filter(Boolean).slice(0,3).join(",")]);
      if(typeof body.pinDays==="string")sets.push([KEYS.pinDays,body.pinDays.trim().slice(0,40)]);
      if(typeof body.openTime==="string")sets.push([KEYS.openTime,/^\d{2}:\d{2}$/.test(body.openTime)?body.openTime:""]);
      if(typeof body.closeTime==="string")sets.push([KEYS.closeTime,/^\d{2}:\d{2}$/.test(body.closeTime)?body.closeTime:""]);
      if(typeof body.scheduleOn==="boolean")sets.push([KEYS.scheduleOn,body.scheduleOn?"1":"0"]);
      ["sortBar","seenRow","cartReminder","pinCheck","questions","photoZoom","orderAgain","wishBadge","productLink"].forEach(function(k){if(typeof body[k]==="boolean")sets.push([KEYS[k],body[k]?"1":"0"]);});
      for(const kv of sets)await neonQuery(cs,"INSERT INTO shop_settings (skey,sval) VALUES ($1,$2) ON CONFLICT (skey) DO UPDATE SET sval=EXCLUDED.sval",kv);
      send(res,200,{ok:true});return;
    }
    if(req.method==="POST"&&action==="product-extra"){
      const t=tableFor(typeof body.id==="string"?body.id.trim():"");
      if(!t||!t.key){send(res,400,{ok:false,error:"bad_product"});return;}
      if(body.stock!==undefined){
        const v=parseInt(body.stock,10);
        if(!(v>=-1)||v>100000){send(res,400,{ok:false,error:"bad_stock"});return;}
        await neonQuery(cs,"UPDATE "+t.t+" SET stock_qty=$2"+(v===0?",stock_out=TRUE":"")+" WHERE "+t.where,[t.key,v]);
      }
      if(typeof body.hidden==="boolean"){
        await neonQuery(cs,"UPDATE "+t.t+" SET hidden=$2 WHERE "+t.where,[t.key,body.hidden]);
      }
      send(res,200,{ok:true});return;
    }
    if(req.method==="POST"&&action==="product-copy"){
      const id=typeof body.id==="string"?body.id.trim():"";
      // Copy sirf Shiva ke apne product ki (u-), photo link wahi.
      if(id.indexOf("u-")!==0){send(res,400,{ok:false,error:"copy_own_only",message:"Copy works for your own products."});return;}
      const uid=parseInt(id.slice(2),10);
      const rows=await neonQuery(cs,"SELECT name,price,photo,photos,thumbnail,cat,mrp,stock_out,no_size,size_type FROM user_products WHERE id=$1",[uid]);
      if(!rows.length){send(res,404,{ok:false,error:"not_found"});return;}
      const r=rows[0];
      const ins=await neonQuery(cs,"INSERT INTO user_products (name,price,photo,photos,thumbnail,cat,mrp,stock_out,no_size,size_type) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id",
        [(r.name+" copy").slice(0,200),r.price,r.photo,r.photos||"[]",r.thumbnail||"",r.cat||"",r.mrp||0,!!r.stock_out,!!r.no_size,r.size_type||""]);
      send(res,200,{ok:true,id:"u-"+(ins[0]&&ins[0].id)});return;
    }
    if(req.method==="POST"&&action==="order-note"){
      const oid=typeof body.orderId==="string"?body.orderId.trim().slice(0,80):"";
      const note=typeof body.note==="string"?body.note.trim().slice(0,300):"";
      if(!oid){send(res,400,{ok:false,error:"bad_order"});return;}
      await neonQuery(cs,"UPDATE orders SET seller_note=$2 WHERE order_id=$1",[oid,note]);
      send(res,200,{ok:true});return;
    }
    if(req.method==="POST"&&action==="qa-list"){
      const rows=await neonQuery(cs,"SELECT id,product_id,name,question,answer,created_at FROM product_qa ORDER BY (answer='') DESC,id DESC LIMIT 100",[]);
      send(res,200,{ok:true,items:rows});return;
    }
    if(req.method==="POST"&&action==="qa-answer"){
      const id=parseInt(body.id,10)||0;
      const ans=typeof body.answer==="string"?body.answer.trim().slice(0,1000):"";
      if(!id){send(res,400,{ok:false,error:"bad_id"});return;}
      await neonQuery(cs,"UPDATE product_qa SET answer=$2 WHERE id=$1",[id,ans]);
      send(res,200,{ok:true});return;
    }
    if(req.method==="POST"&&action==="qa-delete"){
      const id=parseInt(body.id,10)||0;
      await neonQuery(cs,"DELETE FROM product_qa WHERE id=$1",[id]);
      send(res,200,{ok:true});return;
    }
    if(req.method==="POST"&&action==="report"){
      const sums=await neonQuery(cs,
        "SELECT "+
        "COUNT(*) FILTER (WHERE created_at>=date_trunc('day',now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata' AND status<>'cancelled') AS today_n,"+
        "COALESCE(SUM(price) FILTER (WHERE created_at>=date_trunc('day',now() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata' AND status<>'cancelled'),0) AS today_rs,"+
        "COUNT(*) FILTER (WHERE created_at>=now()-interval '7 days' AND status<>'cancelled') AS week_n,"+
        "COALESCE(SUM(price) FILTER (WHERE created_at>=now()-interval '7 days' AND status<>'cancelled'),0) AS week_rs,"+
        "COUNT(*) FILTER (WHERE created_at>=now()-interval '30 days' AND status<>'cancelled') AS month_n,"+
        "COALESCE(SUM(price) FILTER (WHERE created_at>=now()-interval '30 days' AND status<>'cancelled'),0) AS month_rs "+
        "FROM orders WHERE customer_name NOT ILIKE 'TEST%'",[]).catch(function(){return[{}];});
      const top=await neonQuery(cs,
        "SELECT product,COUNT(*) AS n FROM orders WHERE status<>'cancelled' AND customer_name NOT ILIKE 'TEST%' GROUP BY product ORDER BY n DESC LIMIT 5",[]).catch(function(){return[];});
      const views=await neonQuery(cs,
        "SELECT v.product_id,v.views,COALESCE(l.n,0) AS likes FROM product_views v LEFT JOIN (SELECT product_id,COUNT(*) AS n FROM product_likes GROUP BY product_id) l ON l.product_id=v.product_id ORDER BY v.views DESC LIMIT 50",[]).catch(function(){return[];});
      const low=[];
      const lq=[["SELECT item_id AS id,title AS name,stock_qty FROM featured_items WHERE stock_qty>=0 AND stock_qty<=5",""],
        ["SELECT pid AS id,name,stock_qty FROM shop_products WHERE stock_qty>=0 AND stock_qty<=5","h-"],
        ["SELECT id,name,stock_qty FROM user_products WHERE stock_qty>=0 AND stock_qty<=5","u-"]];
      for(const q of lq){const rows=await neonQuery(cs,q[0],[]).catch(function(){return[];});
        rows.forEach(function(r){low.push({id:q[1]+r.id,name:r.name,stock:parseInt(r.stock_qty,10)});});}
      const repeat=await neonQuery(cs,
        "SELECT mobile,COUNT(*) AS n FROM orders WHERE mobile<>'' AND status<>'cancelled' GROUP BY mobile HAVING COUNT(*)>1",[]).catch(function(){return[];});
      send(res,200,{ok:true,sums:sums[0]||{},top:top,views:views,lowStock:low,
        repeatMobiles:repeat.map(function(r){return r.mobile;})});
      return;
    }
    send(res,404,{ok:false,error:"bad_action"});
  }catch(e){
    send(res,500,{ok:false,error:"server_error"});
  }
};
