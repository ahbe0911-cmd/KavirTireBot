import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { Store } from "./store.mjs";
import { normalizeSize,parsePrice,parseFeed,parseBulkReport,statusText,secretFor,route,runBackground,resolveBotConfig } from "./core.mjs";
function database() {
  const db=new DatabaseSync(":memory:");
  const sql={exec(q,...args){
    const stmt=db.prepare(q);
    if(/^SELECT/i.test(q))return {toArray:()=>stmt.all(...args)};
    stmt.run(...args);return {toArray:()=>[]};
  }};
  const tx=fn=>{db.exec("BEGIN");try{let out=fn();db.exec("COMMIT");return out;}catch(e){db.exec("ROLLBACK");throw e;}};
  return new Store(sql,tx);
}
const env={TELEGRAM_BOT_TOKEN:"123456789:fake_token_for_test_only_abcdef",PUBLIC_URL:"https://example.workers.dev",ADMIN_IDS:"10"};
const t=Math.floor(Date.now()/1000);
const fake=(calls,callback)=>async(url,init)=>{
  const method=url.split("/").pop(),data=JSON.parse(init.body);calls.push({method,data});
  return Response.json({ok:true,result:callback?callback(method,data):true});
};
const upd=(n,id,text)=>({update_id:n,message:{from:{id},chat:{id,type:"private"},text}});
async function requestUpdate(store,update,fixture=env,f=fetch) {
  return route(new Request(fixture.PUBLIC_URL+"/telegram/webhook",{method:"POST",
    headers:{"x-telegram-bot-api-secret-token":await secretFor(fixture.TELEGRAM_BOT_TOKEN)},body:JSON.stringify(update)}),
    fixture,store,async()=>{},f);
}
test("size, price, feed validation",()=>{
  assert.equal(normalizeSize("۱۸۵/۶۵-۱۴"),"185/65R14");
  assert.equal(parsePrice("۲٬۵۰۰٬۰۰۰"),2500000);
  assert.throws(()=>normalizeSize("000/00R00"));
  assert.throws(()=>parsePrice(-1));
  assert.throws(()=>parseFeed({products:[{size:"185/65R14",status:"available"},{size:"185/65R14",status:"available"}]}));
  assert.throws(()=>parseFeed({products:[{size:"185/65R14",status:"constructor"}]}));
});
test("durable state semantics, one notification per stock transition",()=>{
  const s=database();s.watch(10,"185/65R14");
  s.updateMany([["185/65R14","available",2300000]],"manager",t);
  s.updateMany([["185/65R14","available",2300000]],"manager",t+5);
  const [j,...rest]=s.due(t+6);assert.ok(j);assert.equal(rest.length,0);assert.equal(s.due(t+7).length,0);
  s.done(j.id);s.updateMany([["185/65R14","unavailable",null]],"manager",t+8);
  s.updateMany([["185/65R14","available",null]],"manager",t+9);
  assert.equal(s.due(t+10).length,1);
});
test("removal clears subscriptions and queued notices",()=>{
  const s=database();s.watch(10,"185/65R14");s.updateMany([["185/65R14","available",null]],"manager",t);
  s.unwatch(10,"185/65R14");assert.deepEqual(s.watches(10),[]);assert.deepEqual(s.due(t),[]);
});
test("old reports are explicitly stale",()=>{
  assert.match(statusText("185/65R14",{status:"available",observed:t-2000,price:123,source:"manager"},t),/قدیمی/);
});
test("duplicate update only sends one reply",async()=>{
  const s=database(),calls=[],f=fake(calls);
  const u=upd(1,10,"/start");assert.equal((await requestUpdate(s,u,env,f)).status,200);
  assert.equal((await requestUpdate(s,u,env,f)).status,200);assert.equal(calls.filter(x=>x.method==="sendMessage").length,1);
});
test("private access and admin privilege",async()=>{
  const s=database(),calls=[],f=fake(calls);
  await requestUpdate(s,upd(2,30,"/myid"),env,f);assert.match(calls.at(-1).data.text,/30/);
  await requestUpdate(s,upd(3,30,"/set 185/65R14 available"),env,f);
  assert.match(calls.at(-1).data.text,/خصوصی/);assert.equal(s.stock("185/65R14"),null);
  await requestUpdate(s,upd(4,10,"/set 185/65R14 available 2000000"),env,f);
  assert.equal(s.stock("185/65R14").status,"available");
});
test("webhook rejects unsigned request",async()=>{
  const s=database(); const response=await route(new Request(env.PUBLIC_URL+"/telegram/webhook",{method:"POST",body:"{}"}),env,s,async()=>{});
  assert.equal(response.status,403);
});
test("health when token is unset",async()=>{
  const s=database();
  const response=await route(new Request(env.PUBLIC_URL+"/health"),{},s,async()=>{throw Error("must not arm");});
  const body=await response.json();assert.equal(body.telegram,"token_required");assert.equal(body.admin_configured,false);
});
test("background registers webhook, delivers one alert, no duplicate",async()=>{
  const s=database(),calls=[],f=fake(calls,(method)=>method==="getWebhookInfo"?{url:""}:true);
  s.watch(10,"185/65R14");s.updateMany([["185/65R14","available",2000000]],"manual",t);
  await runBackground(env,s,f);await runBackground(env,s,f);
  assert.equal(s.getMeta().webhook_state,"ok");
  const registration=calls.find(c=>c.method==="setWebhook");
  assert.equal(registration.data.url,env.PUBLIC_URL+"/telegram/webhook");
  assert.equal(registration.data.secret_token,await secretFor(env.TELEGRAM_BOT_TOKEN));
  assert.equal(calls.filter(c=>c.method==="sendMessage").length,1);
});
test("does not overwrite another service's webhook",async()=>{
  const s=database(),calls=[],f=fake(calls,method=>method==="getWebhookInfo"?{url:"https://another.example/webhook"}:true);
  await runBackground(env,s,f);assert.equal(s.getMeta().webhook_state,"existing_other_webhook");assert.equal(calls.some(x=>x.method==="setWebhook"),false);
});
test("Telegram delivery failure releases update for retry",async()=>{
  const s=database(),bad=async()=>Response.json({ok:false,error_code:500},{status:500});
  const response=await requestUpdate(s,upd(6,10,"/start"),env,bad);assert.equal(response.status,503);
  const calls=[];assert.equal((await requestUpdate(s,upd(6,10,"/start"),env,fake(calls))).status,200);
});
test("lease is atomic, completed updates stay deduplicated",()=>{
  const s=database();assert.equal(s.claimUpdate(1,t),"claimed");assert.equal(s.claimUpdate(1,t+1),"busy");
  assert.equal(s.claimUpdate(1,t+91),"claimed");s.finishUpdate(1);assert.equal(s.claimUpdate(1,t+200),"done");
});

test("existing Secret alias is resolved without changing the canonical name",()=>{
  const fakeSecret=env.TELEGRAM_BOT_TOKEN;
  assert.equal(resolveBotConfig({TOKEN_BINDING_NAME:"legacy_binding",legacy_binding:fakeSecret}).TELEGRAM_BOT_TOKEN,fakeSecret);
  assert.equal(resolveBotConfig({TOKEN_BINDING_NAME:"legacy_binding",legacy_binding:"ignored",TELEGRAM_BOT_TOKEN:fakeSecret}).TELEGRAM_BOT_TOKEN,fakeSecret);
  assert.equal(resolveBotConfig({}).TELEGRAM_BOT_TOKEN,undefined);
});

const callback=(n,id,data)=>({update_id:n,callback_query:{id:"cb"+n,from:{id},message:{chat:{id,type:"private"}},data}});
test("admin menu contains quick report, multi-report and safe test",async()=>{
  const s=database(),calls=[],f=fake(calls);
  await requestUpdate(s,upd(20,10,"/admin"),env,f);
  const keyboard=calls.at(-1).data.reply_markup.inline_keyboard.flat();
  assert.ok(keyboard.some(x=>x.callback_data==="admin_pick"));
  assert.ok(keyboard.some(x=>x.callback_data==="admin_bulk"));
  await requestUpdate(s,callback(21,10,"admin_test"),env,f);
  assert.match(calls.at(-1).data.text,/آزمایشی/);assert.equal(s.stocks().length,0);
});
test("quick reporting requires explicit confirmation, stale confirmation rejected",async()=>{
  const s=database(),calls=[],f=fake(calls),size="185/65R14";
  await requestUpdate(s,callback(30,10,"admin_status:"+size+":available"),env,f);
  assert.equal(s.stock(size),null);
  const confirm=calls.at(-1).data.reply_markup.inline_keyboard.flat().find(x=>x.callback_data.startsWith("admin_apply:"));
  assert.ok(confirm);
  await requestUpdate(s,callback(31,10,confirm.callback_data),env,f);
  assert.equal(s.stock(size).status,"available");
  await requestUpdate(s,callback(32,10,"admin_apply:"+size+":unavailable:"+(t-500)),env,f);
  assert.equal(s.stock(size).status,"available");assert.match(calls.at(-1).data.text,/منقضی/);
});
test("batch reports support Persian and reject duplicate or invalid rows",async()=>{
  assert.deepEqual(parseBulkReport("۱۸۵/۶۵R۱۴ موجود ۲٬۵۰۰٬۰۰۰\n195/60R15 ناموجود"),[["185/65R14","available",2500000],["195/60R15","unavailable",null]]);
  assert.throws(()=>parseBulkReport("185/65R14 موجود\n185/65R14 ناموجود"));
  assert.throws(()=>parseBulkReport("185/65R14 ناموجود 5000"));
  const s=database(),calls=[],f=fake(calls);
  await requestUpdate(s,upd(40,10,"/report\n185/65R14 موجود 2500000\n195/60R15 نامعتبر"),env,f);
  assert.equal(s.stocks().length,0);
  await requestUpdate(s,upd(41,10,"/report\n185/65R14 موجود 2500000\n195/60R15 ناموجود"),env,f);
  assert.equal(s.stock("185/65R14").price,2500000);assert.equal(s.stock("195/60R15").status,"unavailable");
});
test("ordinary authorized users cannot submit manual inventory or use admin callbacks",async()=>{
  const s=database(),calls=[],f=fake(calls),e={...env,ALLOWED_USER_IDS:"30"};
  await requestUpdate(s,upd(50,30,"/report\n185/65R14 موجود"),e,f);
  await requestUpdate(s,callback(51,30,"admin_apply:185/65R14:available:"+t),e,f);
  assert.equal(s.stocks().length,0);
  await requestUpdate(s,upd(52,30,"/start"),e,f);
  assert.ok(!calls.at(-1).data.reply_markup.inline_keyboard.flat().some(x=>x.callback_data==="admin"));
});
