import test from "node:test";
import assert from "node:assert/strict";
import worker from "./worker.js";
import { links, canonical } from "./links.js";
import { captionFiles, parseTracks } from "./captions.js";
import { analyzeVideo, models, levels } from "./gemini.js";

const id = "9hE5-98ZeCg";
const sample = "https://youtu.be/" + id;
const track = { baseUrl: "https://www.youtube.com/api/timedtext?v=" + id, languageCode: "fa", kind: "asr", name: { simpleText: "فارسی" } };
const events = [{ tStartMs: 3600123, dDurationMs: 1350, segs: [{ utf8: "سلام" }] }];
const html = JSON.stringify({captionTracks:[track], lengthSeconds:"4800"});
const success = () => Response.json({ candidates:[{finishReason:"STOP", content:{parts:[{thought:true,text:"private"},{text:"پاسخ مدل"}]}}],usageMetadata:{totalTokenCount:20} });

for (const url of [
  sample+"?si=abc", "youtube.com/watch?list=PL12&v="+id+"&t=2",
  "https://music.youtube.com/watch?v="+id,"m.youtube.com/watch?v="+id,
  "https://www.youtube.com/shorts/"+id+"?si=test", "youtube.com/live/"+id,
  "youtube-nocookie.com/embed/"+id, "youtube.com/v/"+id, "www.youtube.com/e/"+id,
  "youtube.com/attribution_link?u="+encodeURIComponent("/watch?v="+id),
  "youtube.com/redirect?q="+encodeURIComponent(sample), "studio.youtube.com/video/"+id+"/edit",
  "youtube.com/watch?time_continue=13&amp;v="+id,"youtube.com/watch/"+id,
  "youtube.com/#/watch?v="+id,"https://www.youtubekids.com/watch?v="+id,
]) test(url,()=>assert.deepEqual(links("لینک ("+url+")"),[{videoId:id,url:canonical(id)}]));

test("reject lookalike hosts, malformed IDs and redirects",()=>{
  for (const url of ["evilyoutube.com/watch?v="+id,"youtube.com.evil.test/watch?v="+id,
    "youtu.be/short","youtu.be/"+id+"a","youtube.com/redirect?q=https://example.org/watch?v="+id])
    assert.deepEqual(links(url),[]);
  assert.equal(links(sample+" "+sample+" https://youtube.com/watch?v=dQw4w9WgXcQ").length,2);
  for (const url of ["youtube.com/playlist?list=PL123","youtube.com/@example","youtube.com/clip/Ugkx123456"])
    assert.ok(links(url)[0].page);
});

test("only public timedtext URLs, no arbitrary requests",()=>{
  assert.equal(parseTracks(html).length,1);
  assert.deepEqual(parseTracks(html.replace("www.youtube.com","example.com")),[]);
});
test("long Unicode subtitles split on complete cues, preserving text and absolute time",()=>{
  const many = Array(12000).fill(events[0]);
  const files = [...captionFiles(many,"srt",30000)];
  assert.ok(files.length>1);
  assert.ok(files.every(f=>Buffer.byteLength(f)<=30000 && f.startsWith("1\n01:00:00,123 --> 01:00:01,473")));
  assert.equal(files.join("").match(/سلام/g).length,many.length);
  assert.equal([...captionFiles(many,"txt",10000)].join(""),"سلام\n".repeat(many.length));
});

function fixture(t) {
  const db = new Map([["users","[1,2]"]]);
  const env = { ADMIN_ID:"1", GEMINI_KEYS:"mock", TELEGRAM_TOKEN:"fake", WEBHOOK_SECRET:"local",
    BOT_KV:{ get:async k=>Array.isArray(k)?new Map(k.map(x=>[x,db.get(x)??null])):db.get(k)??null, put:async(k,v)=>db.set(k,v), delete:async k=>db.delete(k),
      list:async({prefix})=>({keys:[...db.keys()].filter(k=>k.startsWith(prefix)).map(name=>({name})),list_complete:true}) } };
  const calls = [], requests = [];
  const f = {db,env,calls,requests,api:success,sub:()=>Response.json({events})};
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    const u = new URL(url);
    if(u.hostname==="api.telegram.org"){
      const body = typeof init.body==="string"? JSON.parse(init.body):Object.fromEntries(init.body);
      calls.push({method:u.pathname.split("/").pop(),...body});
      return Response.json({ok:true,result:{message_id:15,first_name:"test"}});
    }
    if(u.hostname==="generativelanguage.googleapis.com"){
      requests.push({url:u,body:JSON.parse(init.body),headers:init.headers});
      return f.api();
    }
    if(u.hostname==="api.supadata.ai") {
      assert.equal(u.searchParams.get("mode"),"native");
      assert.equal(u.searchParams.get("lang"),"fa");
      return Response.json({lang:"fa",content:[{offset:0,duration:1000,text:"سلام"}]});
    }
    if(u.pathname==="/playlist") return new Response(JSON.stringify({contentId:id,contentType:"LOCKUP_CONTENT_TYPE_VIDEO"}));
    if(u.pathname==="/api/timedtext") return f.sub();
    if(u.pathname==="/oembed") return Response.json({title:"Demo",author_name:"Creator"});
    return new Response(html);
  });
  f.run=async(value,user=1,secret="local")=>{
    const msg = {message_id:12,from:{id:user,first_name:"Test"},chat:{id:user}};
    const update=typeof value==="string"?{callback_query:{id:"cb",from:msg.from,message:msg,data:value}}:{message:{...msg,...value}};
    let pending;
    const r=await worker.fetch(new Request("https://local.test",{method:"POST",headers:{"X-Telegram-Bot-Api-Secret-Token":secret},body:JSON.stringify(update)}),env,{waitUntil:p=>pending=p});
    await pending;
    assert.ok(!calls.some(c=>c.text?.includes("عملیات کامل نشد")),JSON.stringify(calls.at(-1)));
    return r.status;
  };
  return f;
}

for(const mode of Object.keys(levels)) test("direct video + cache "+mode, async t=>{
  const f=fixture(t);
  await f.run("act_"+mode+"_"+id,2);
  assert.equal(f.requests.length,1);
  const {url,body,headers}=f.requests[0];
  assert.ok(url.pathname.includes(models.hydrogen));
  assert.equal(headers["x-goog-api-key"],"mock");
  assert.equal(body.contents[0].parts[0].fileData.fileUri,canonical(id));
  assert.equal(body.generationConfig.thinkingConfig.thinkingLevel,levels[mode]);
  assert.match(f.calls.at(-1).text,/پاسخ مدل/);
  assert.doesNotMatch(f.calls.at(-1).text,/private/);
  await f.run("act_"+mode+"_"+id,2);
  assert.equal(f.requests.length,1);
  assert.equal(JSON.parse(f.db.get("stats_2")).totalCount,2);
});

test("errors never use text-only fallback or populate video cache",async t=>{
  const f=fixture(t);
  f.api=()=>new Response("",{status:503});
  await f.run("act_desc_"+id);
  assert.equal(f.requests.length,3);
  assert.ok(f.requests.every(r=>r.body.contents[0].parts[0].fileData));
  assert.ok(![...f.db.keys()].some(k=>k.startsWith("cache_")));
  f.api=()=>Response.json({candidates:[{finishReason:"MAX_TOKENS",content:{parts:[{text:"truncated"}]}}]});
  await assert.rejects(analyzeVideo(["mock"],{primary:"hydrogen",fallback:false},sample,"quick",Date.now()+5000),/MAX_TOKENS/);
});

test("webhook and administration permissions",async t=>{
  const f=fixture(t);
  assert.equal(await f.run("ai:primary:lite",1,"bad"),403);
  await f.run("ai:primary:lite",2);
  assert.equal(f.db.has("ai_primary"),false);
  delete f.env.WEBHOOK_SECRET;
  assert.equal(await f.run("admin_panel"),503);
});

test("settings, model choice, disabled operations and stale buttons",async t=>{
  const f=fixture(t);
  await f.run({text:"/admin"});
  assert.ok(f.calls.at(-1).reply_markup.inline_keyboard.flat().some(x=>x.callback_data==="admin_ai"));
  await f.run("admin_ai");
  await f.run("ai:primary:lite");
  await f.run("ai:fallback:off");
  await f.run("act_full_"+id,2);
  assert.ok(f.requests[0].url.pathname.includes(models.lite));
  await f.run("ai:enabled:off");
  await f.run("act_desc_"+id,2);
  assert.equal(f.requests.length,1);
  await f.run("ai:subtitles:off");
  await f.run("subs:"+id,2);
  assert.match(f.calls.at(-1).text,/غیرفعال/);
});

test("admin states, IDs, revocation and restoration",async t=>{
  const f=fixture(t);
  await f.run("admin_add");
  await f.run("admin_panel");
  assert.ok(!f.db.has("state_1"));
  await f.run("admin_add"); await f.run({text:"۳۴"});
  assert.ok(JSON.parse(f.db.get("users")).includes(34));
  await f.run("admin_remove"); await f.run({text:"1"});
  assert.match(f.calls.at(-1).text,/ادمین/);
  await f.run("rem_2");
  assert.ok(JSON.parse(f.db.get("users")).includes(2));
  await f.run("confirm_rem_2");
  f.db.set("setting_whitelist_mode","off");
  await f.run({text:"/start"},2);
  assert.ok(!JSON.parse(f.db.get("users")).includes(2));
  await f.run("approve_2");
  assert.ok(JSON.parse(f.db.get("users")).includes(2));
  assert.ok(!f.db.has("revoked_2"));
});

test("admin actions require confirmation and registration works",async t=>{
  const f=fixture(t);
  await f.run("admin_toggle_reg"); await f.run("admin_toggle_whitelist");
  await f.run({text:"/start"},3);
  assert.match(f.calls.at(-1).text,/بسته/);
  await f.run("admin_toggle_reg"); await f.run({text:"/start"},3);
  assert.equal(JSON.parse(f.db.get("stats_3")).totalCount,0);
  f.db.set("cache_test","{}");
  await f.run({text:"/clearcache"}); assert.ok(f.db.has("cache_test"));
  await f.run("confirm_admin_clear_cache"); assert.ok(!f.db.has("cache_test"));
  for(const button of ["admin_list","admin_stats","admin_logs","admin_donate","admin_quota","test_keys","admin_sync_bot_profile"])
    await f.run(button);
});

test("caption language selector and Telegram SRT / TXT uploads",async t=>{
  const f=fixture(t);
  await f.run({caption:sample},2);
  const button=f.calls.at(-1).reply_markup.inline_keyboard.flat().find(b=>b.callback_data==="subs:"+id);
  await f.run(button.callback_data,2);
  const row=f.calls.at(-1).reply_markup.inline_keyboard[0];
  for (const b of row) {
    await f.run(b.callback_data,2);
    const c=f.calls.at(-1);
    assert.equal(c.method,"sendDocument");
    assert.match(await c.document.text(),/سلام/);
    assert.ok(c.document.name.endsWith(b.callback_data.split(":").pop()));
  }
  f.sub=()=>new Response("");
  await f.run(row[0].callback_data,2);
  assert.match(f.calls.at(-1).text,/خالی/);
  assert.equal(f.requests.length,0);
});
test("optional transcript provider requests native captions only",async t=>{
  const f=fixture(t);
  f.env.SUPADATA_API_KEY="mock";
  f.sub=()=>new Response("");
  await f.run("subfile:"+id+":0.fa-a:srt",2);
  const file=f.calls.at(-1).document;
  assert.match(file.name,/fa-native/);
  assert.match(await file.text(),/سلام/);
});
test("playlist and Telegram embedded links open a selectable video",async t=>{
  const f=fixture(t);
  await f.run({text:"ویدیو",entities:[{type:"text_link",url:"https://youtube.com/playlist?list=PL123"}]},2);
  const button=f.calls.at(-1).reply_markup.inline_keyboard[0][1];
  assert.equal(button.callback_data,"pick:"+id);
  await f.run(button.callback_data,2);
  assert.match(f.calls.at(-1).text,/Demo/);
});
test("donation and logs confirmation, support cancellation",async t=>{
  const f=fixture(t);
  await f.run("donate_set");
  await f.run({text:"https://example.org/"});
  await f.run("donate_delete");
  assert.ok(f.db.get("donate_link"));
  await f.run("confirm_donate_delete");
  assert.ok(!f.db.get("donate_link"));
  f.db.set("system_logs","[]");
  await f.run("clear_logs");
  assert.ok(f.db.has("system_logs"));
  await f.run("confirm_clear_logs");
  assert.ok(!f.db.has("system_logs"));
  await f.run("admin_reply_2");
  await f.run({text:"/admin"});
  assert.ok(!f.db.has("state_1"));
  assert.ok(!f.calls.some(c=>c.chat_id===2));
});
test("different primary never reuses older engine results",async t=>{
  const f=fixture(t);
  await f.run("act_quick_"+id,2);
  await f.run("ai:primary:flash");
  await f.run("act_quick_"+id,2);
  assert.equal(f.requests.length,2);
  assert.ok(f.requests[1].url.pathname.includes(models.flash));
});
test("admin video probe requires confirmation and never uses a backup model",async t=>{
  const f=fixture(t);
  await f.run("admin_video_test");
  assert.equal(f.requests.length,0);
  await f.run("admin_video_run:hydrogen",2);
  assert.equal(f.requests.length,0);
  await f.run("admin_video_run:hydrogen");
  assert.equal(f.requests.length,1);
  assert.match(f.calls.at(-1).text,/پاسخ مدل/);
  assert.equal(f.requests[0].body.contents[0].parts[0].fileData.fileUri,canonical(id));
  f.api=()=>new Response("",{status:503});
  await f.run("admin_video_run:hydrogen");
  assert.equal(f.requests.length,2);
  assert.match(f.calls.at(-1).text,/503/);
});
test("broadcast retains the recipient across Telegram rate limits",async t=>{
  const f=fixture(t);
  f.db.set("broadcast_job", JSON.stringify({status:"running",recipients:[2],currentIndex:0,startTime:Date.now(),
    adminChatId:1,progressMsgId:15,totalRecipients:1,successCount:0,otherFailCount:0,blockedCount:0,text:"Hello"}));
  globalThis.fetch=async()=>Response.json({ok:false,error_code:429,parameters:{retry_after:60}});
  let pending;
  await worker.scheduled({},f.env,{waitUntil:p=>pending=p});
  await pending;
  const job=JSON.parse(f.db.get("broadcast_job"));
  assert.equal(job.currentIndex,0);
  assert.ok(job.retryAt>Date.now());
});
