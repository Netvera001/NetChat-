import * as C from "../../netchat-backup-core.js";
let pass=0, fail=0; const ok=(c,m)=>{ if(c){pass++;console.log("PASS",m)} else {fail++;console.log("FAIL",m)} };
const fakeTs=(ms)=>({toMillis:()=>ms});
const payload={format:"netchat-backup",version:1,createdAt:Date.now(),account:{uid:"u1"},people:{},contacts:[],archived:[],chats:[]};
for(let c=0;c<3;c++){ const msgs=[]; for(let i=0;i<4000;i++) msgs.push(C.pickMessage("m"+c+"_"+i,{senderId:i%2?"u1":"u2",text:"hello "+i+" "+Math.random(),timestamp:fakeTs(1700000000000+i*1000),media:i%50==0?[{url:"https://x/y.jpg",bytes:1}]:[]})); payload.chats.push({id:"c"+c,meta:C.pickChat({participants:["u1","u2"],createdAt:fakeTs(5)}),messages:C.sortMessages(msgs)}); }
const salt=C.newSalt(); const key=await C.deriveKey("correct horse battery",salt,250000);
ok(await C.verifyKeyCheck(key, await C.makeKeyCheck(key)),"key check accepts right passphrase");
const bad=await C.deriveKey("wrong passphrase!",salt,250000);
ok(!(await C.verifyKeyCheck(bad, await C.makeKeyCheck(key))),"key check rejects wrong passphrase");
const enc=await C.encryptPayload(payload,key,"B1");
ok(enc.chunks.length>=1 && enc.chunks.every(c=>c.data.length<700000),`chunks under Firestore rule limit (${enc.chunks.length} chunks, max ${Math.max(...enc.chunks.map(c=>c.data.length))})`);
const man={chunkCount:enc.chunks.length,chunkHashes:enc.hashes,stats:{compression:enc.compression}};
const dec=await C.decryptPayload(enc.chunks,man,key,"B1");
ok(JSON.stringify(dec)===JSON.stringify(payload),"round trip identical (messages, order, timestamps)");
ok(!JSON.stringify(enc.chunks).includes("hello"),"ciphertext contains no plaintext");
try{await C.decryptPayload(enc.chunks,man,bad,"B1");ok(false,"wrong key rejected")}catch(e){ok(e.code==="integrity","wrong key rejected")}
const t=enc.chunks.map(c=>({...c})); t[0].data=t[0].data.slice(0,-4)+"AAAA";
try{await C.decryptPayload(t,man,key,"B1");ok(false,"tamper detected")}catch(e){ok(e.code==="integrity","tampered chunk detected")}
try{await C.decryptPayload(enc.chunks,man,key,"OTHER");ok(false,"cross-backup swap detected")}catch(e){ok(e.code==="integrity","chunk moved to another backup id detected")}
try{await C.decryptPayload(enc.chunks.slice(0,-1),man,key,"B1");ok(false,"missing chunk")}catch(e){ok(e.code==="incomplete","missing chunk detected")}
if(enc.chunks.length>1){const sw=enc.chunks.map(c=>({...c})); [sw[0].i,sw[1].i]=[sw[1].i,sw[0].i]; try{await C.decryptPayload(sw,man,key,"B1");ok(false,"reorder")}catch(e){ok(true,"reordered chunks detected")}}
// restore planning
const bc=payload.chats[0]; const live=new Map();
bc.messages.slice(0,100).forEach(m=>live.set(m.id,{...m}));
live.set(bc.messages[200].id,{...bc.messages[200],text:"edited"});
const lookalike=bc.messages[301]; live.set("other-id",{...lookalike,id:"other-id"});
const plan=C.planChatRestore(bc,live,"u1");
ok(plan.present===101,"existing ids counted as duplicates, not rewritten ("+plan.present+")");
ok(plan.conflicts.length===1&&plan.conflicts[0]===bc.messages[200].id,"edited message flagged as conflict, live version kept");
ok(plan.lookalike===1,"same sender+time+text under another id treated as duplicate");
ok(plan.add.every(m=>m.senderId==="u1"&&!live.has(m.id)),"only my own missing messages scheduled");
ok(plan.others>0,"others' missing messages not re-created (rules forbid forging senders)");
const after=new Map(live); plan.add.forEach(m=>after.set(m.id,m));
ok(C.verifyRestored(plan.add,after).ok,"verification passes when restored data matches");
after.set(plan.add[0].id,{...plan.add[0],timestamp:{__ts:1}});
ok(!C.verifyRestored(plan.add,after).ok,"verification catches timestamp mismatch");
// timestamp plain round trip
const ts=C.fromPlain(C.toPlain({a:fakeTs(42),b:[fakeTs(7)]}),(ms)=>({ms}));
ok(ts.a.ms===42&&ts.b[0].ms===7,"timestamps survive toPlain/fromPlain");
// ---- multi-chunk integrity ----
{ const big={...payload,blob:(()=>{const u=new Uint8Array(1_300_000);for(let i=0;i<u.length;i+=65536)crypto.getRandomValues(u.subarray(i,i+65536));return C.b64(u)})()}; const e2=await C.encryptPayload(big,key,"B2");
  const m2={chunkCount:e2.chunks.length,chunkHashes:e2.hashes,stats:{compression:e2.compression}};
  ok(e2.chunks.length>=3&&e2.chunks.every(c=>c.data.length<700000),"large backup splits into "+e2.chunks.length+" chunks, each below 700k chars");
  ok(JSON.stringify(await C.decryptPayload(e2.chunks,m2,key,"B2"))===JSON.stringify(big),"multi-chunk round trip");
  const sw=e2.chunks.map(c=>({...c})); const a=sw[0].data; sw[0].data=sw[1].data; sw[1].data=a;
  try{await C.decryptPayload(sw,m2,key,"B2");ok(false,"swap")}catch(e){ok(e.code==="integrity","swapped chunk data detected")} }
// ---- restore executor with a fake database: duplicates, interruption, resume, unavailable chat ----
{ const db=new Map(); const mk=(id,s,ms,t)=>({id,senderId:s,text:t,timestamp:{__ts:ms}});
  const chatA={id:"A",messages:[mk("a1","me",1,"x"),mk("a2","me",2,"y"),mk("a3","them",3,"z"),mk("a4","me",4,"w")]};
  const chatB={id:"B",messages:[mk("b1","me",1,"q")]}; const chatC={id:"C",messages:[mk("c1","me",1,"gone")]};
  db.set("A",new Map([["a1",mk("a1","me",1,"x")]])); db.set("B",new Map());
  let writes=0, failAt=-1; const written=[];
  const io={chatState:async(id)=>db.has(id)?"ok":"missing",listMessages:async(id)=>new Map(db.get(id)),
    writeMessages:async(id,msgs)=>{ if(failAt===writes++) throw Object.assign(new Error("net"),{code:"unavailable"}); msgs.forEach(m=>{ if(db.get(id).has(m.id)) throw new Error("OVERWRITE!"); db.get(id).set(m.id,m); written.push(m.id); }); }};
  let saved=[]; const store={load:async()=>saved,save:async(x)=>{saved=x}};
  const payload2={chats:[chatA,chatB,chatC]};
  const ctl={aborted:false}; failAt=-1;
  const r1=await C.executeRestore({payload:payload2,selected:["A","B","C"],me:"me",io,store,signal:ctl,batchSize:1});
  ok(db.get("A").size===4-1+0||db.get("A").has("a2")&&db.get("A").has("a4")&&!db.get("A").has("a3"),"A: own missing restored, other person's message not forged");
  ok(r1.chats[0].present===1&&r1.chats[0].added===2&&r1.chats[0].others===1,"A report counts duplicates/added/others");
  ok(r1.chats[0].verified===true,"A verified after restore (ids, timestamps, order)");
  ok(r1.chats[2].error.includes("no longer exists"),"unavailable conversation reported, nothing created");
  const w=written.length; const r2=await C.executeRestore({payload:payload2,selected:["A","B","C"],me:"me",io,store,signal:ctl});
  ok(written.length===w&&r2.chats.every(c=>c.added===0),"second run is idempotent: no duplicates, no overwrite");
  // interruption mid-restore
  db.set("A",new Map([["a1",mk("a1","me",1,"x")]])); saved=[]; written.length=0; writes=0; failAt=1;
  const r3=await C.executeRestore({payload:payload2,selected:["A","B"],me:"me",io,store,signal:ctl,batchSize:1});
  ok(r3.chats[0].error&&db.get("A").size===2,"network failure mid-restore stops cleanly after "+db.get("A").size+" of 3 messages");
  ok(!saved.includes("A"),"interrupted chat is not marked done");
  failAt=-1; const r4=await C.executeRestore({payload:payload2,selected:["A","B"],me:"me",io,store,signal:ctl,batchSize:1});
  ok(db.get("A").has("a2")&&db.get("A").has("a4")&&db.get("B").has("b1")&&saved.includes("A")&&saved.includes("B"),"resume completes the remainder without duplicates");
  ctl.aborted=true; const r5=await C.executeRestore({payload:payload2,selected:["A"],me:"me",io,store:{load:async()=>[],save:async()=>{}},signal:ctl}); ok(r5.interrupted,"abort signal reported as interrupted"); }
console.log(`\n${pass} passed, ${fail} failed`); process.exit(fail?1:0);
