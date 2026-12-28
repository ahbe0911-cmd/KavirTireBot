import { DurableObject } from "cloudflare:workers";
import { Store } from "./store.mjs";
import { route,runBackground,resolveBotConfig } from "./core.mjs";

// One coordination object per bot, not shared with other applications.
export class TireStore extends DurableObject {
  constructor(ctx,env) {
    super(ctx,env);
    this.store=new Store(ctx.storage.sql,fn=>ctx.storage.transactionSync(fn));
  }
  getMeta(){return this.store.getMeta();}
  watches(chat){return this.store.watches(chat);}
  stock(size){return this.store.stock(size);}
  stocks(){return this.store.stocks();}
  watch(chat,size){return this.store.watch(chat,size);}
  unwatch(chat,size){this.store.unwatch(chat,size);}
  forget(chat){this.store.forget(chat);}
  updateMany(entries,source,now){this.store.updateMany(entries,source,now);}
  claimUpdate(id,now){return this.store.claimUpdate(id,now);}
  finishUpdate(id){this.store.finishUpdate(id);}
  releaseUpdate(id){this.store.releaseUpdate(id);}
  async arm(){
    if(!resolveBotConfig(this.env).TELEGRAM_BOT_TOKEN)return;
    const scheduled=await this.ctx.storage.getAlarm();
    if(scheduled===null)await this.ctx.storage.setAlarm(Date.now()+1500);
  }
  async alarm(){
    if(!resolveBotConfig(this.env).TELEGRAM_BOT_TOKEN)return;
    // Persist the next wake-up before external requests; retry even after interruptions.
    await this.ctx.storage.setAlarm(Date.now()+60000);
    try {await runBackground(resolveBotConfig(this.env),this.store);}
    catch{console.warn(JSON.stringify({event:"background_failed"}));}
  }
}
export default {
  async fetch(request,env){
    // Do not reach storage for irrelevant public requests.
    const pathname=new URL(request.url).pathname;
    if(!["/","/health","/telegram/webhook"].includes(pathname))return new Response("Not found",{status:404});
    const store=env.BOT_STATE.getByName("kavir-tire-bot-v1");
    return route(request,resolveBotConfig(env),store,()=>store.arm());
  }
};
