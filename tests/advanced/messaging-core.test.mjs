import * as C from "../../netchat-messaging-core.js";
let pass=0,fail=0; const ok=(c,m)=>{c?pass++:fail++;console.log(c?"PASS":"FAIL",m)};
const T=(ms)=>({toMillis:()=>ms});
// ---- reactions ----
let g=C.groupReactions({a:"👍",b:"👍",c:"❤️",d:"👍",e:"😂",bad:"",undefined:"👍"},"c");
ok(g.total===5&&g.groups[0].emoji==="👍"&&g.groups[0].count===3,"groups by emoji with counts; invalid/empty entries ignored");
ok(g.groups.find(x=>x.emoji==="❤️").mine===true&&!g.groups[0].mine,"'mine' flag only on my reaction");
ok(g.groups.map(x=>x.emoji).join()==="👍,❤️,😂","stable order: count desc, then first seen");
ok(C.nextReaction(undefined,"👍")==="👍","add reaction");
ok(C.nextReaction("👍","❤️")==="❤️","change reaction replaces (one per user)");
ok(C.nextReaction("👍","👍")===null,"same emoji removes the reaction");
ok(C.nextReaction("👍","")===null,"empty pick removes");
// one-per-user is structural
const r={}; r["u1"]="👍"; r["u1"]="❤️"; ok(Object.keys(r).length===1,"map keyed by uid can never hold two reactions for one user");
// ---- permissions ----
const own={senderId:"me",text:"hello"}; 
ok(C.canEditMessage(own,"me"),"own text message editable");
ok(!C.canEditMessage(own,"other"),"other user's message not editable");
ok(!C.canEditMessage({...own,media:[{url:"https://x"}]},"me"),"messages with attachments not editable");
ok(!C.canEditMessage({...own,type:"poll"},"me")&&!C.canEditMessage({...own,deleted:true},"me")&&!C.canEditMessage({...own,forwarded:{fromUid:"z"}},"me"),"polls, deleted and forwarded messages not editable");
ok(C.validateEditText("  hi  ","hello").text==="hi","edit text trimmed");
ok(!C.validateEditText("   ","x").ok&&C.validateEditText("hello","hello").unchanged,"empty and unchanged edits rejected");
ok(!C.validateEditText("x".repeat(4001),"a").ok,"over 4000 chars rejected");
ok(C.canForwardMessage({text:"a"})&&C.canForwardMessage({media:[{url:"https://x"}]})&&!C.canForwardMessage({type:"poll",text:"q"})&&!C.canForwardMessage({deleted:true,text:"a"}),"forwardable: text/media yes; poll/deleted no");
// ---- reply to a SPECIFIC media item ----
const media=Array.from({length:50},(_,i)=>({url:`https://res.cloudinary.com/demo/image/upload/v1/p${i}.jpg`,resourceType:"image",fileName:`p${i}.jpg`,bytes:1000+i}));
const msg={senderId:"u2",text:"",media};
const rt=C.buildReplyTo({id:"M1",chatId:"c1",data:msg,senderName:"Ada",mediaIndex:36});
ok(rt.messageId==="M1"&&rt.mediaIndex===36&&rt.type==="image"&&rt.thumb.includes("p36.jpg")&&!rt.thumb.includes("p0.jpg"),"reply to image 37 (index 36) references that exact image, not the first/last");
ok(rt.senderId==="u2"&&rt.chatId==="c1"&&!("url" in rt),"stores ids + preview only; no media file copied");
ok(C.buildReplyTo({id:"M",data:{senderId:"a",text:"hi"}}).type==="text","text reply type");
ok(C.buildReplyTo({id:"M",data:{senderId:"a",media:[{url:"https://x/f.pdf",resourceType:"raw",fileName:"f.pdf",bytes:2048}]}}).type==="document","document reply type + file name");
ok(C.buildReplyTo({id:"M",data:{senderId:"a",media:[{url:"https://x/v.webm",resourceType:"audio",fileName:"voice-1.webm"}]}}).type==="voice","voice reply type");
// preview states
ok(C.replyPreviewState(rt,msg).state==="live"&&C.replyPreviewState(rt,msg).mediaIndex===36,"live original → live preview at the same index");
ok(C.replyPreviewState(rt,undefined).state==="unavailable"&&C.replyPreviewState(rt,undefined).thumb==="","original gone (expired/removed) → unavailable, thumbnail NOT kept");
ok(C.replyPreviewState(rt,{...msg,deleted:true}).state==="deleted","deleted original → 'deleted' state, no media");
ok(C.replyPreviewState({text:"old",senderId:"x"},undefined).state==="plain","legacy reply without messageId still shows its stored text");
ok(C.replyPreviewState(rt,{...msg,media:media.slice(0,10)}).state==="unavailable","original attachment no longer present → unavailable");
ok(C.replyPreviewState({messageId:"T",text:"old"},{senderId:"a",text:"edited text"}).text==="edited text","reply quote follows an edit of the original");
// ---- forwarding ----
const src={senderId:"u2",text:"look",timestamp:T(1000),media:[{url:"https://res.cloudinary.com/d/image/upload/a.jpg",resourceType:"image",fileName:"a.jpg",bytes:5,uploadState:"done",secret:"x"},{url:"blob:bad",resourceType:"image"},{url:"https://x/y.mp4",resourceType:"video",uploadState:"uploading"}]};
const fp=C.buildForwardPayload({source:src,sourceChatId:"c1",sourceMessageId:"M9",senderName:"Ada",myUid:"me",id:"fwd_1"});
ok(fp.senderId==="me"&&fp.forwarded.fromUid==="u2"&&fp.forwarded.fromName==="Ada"&&fp.forwarded.messageId==="M9","forward: new sender is me, original attribution preserved");
ok(fp.media.length===1&&fp.media[0].url===src.media[0].url&&!("uploadState" in fp.media[0])&&!("secret" in fp.media[0]),"forward re-uses the same Cloudinary URL, strips transient/unknown fields and unsafe URLs");
const again=C.buildForwardPayload({source:{...src,forwarded:fp.forwarded,senderId:"me"},sourceChatId:"c2",sourceMessageId:"M10",senderName:"Me",myUid:"z",id:"f"});
ok(again.forwarded.fromUid==="u2","re-forwarding keeps the ORIGINAL author, never the forwarder");
ok(!("timestamp" in fp)&&!("replyTo" in fp)&&!("reactions" in fp),"forward does not copy timestamp, reply or reactions (fresh record)");
const ord=C.orderForForwarding([{id:"b",data:{timestamp:T(30)}},{id:"a",data:{timestamp:T(10)}},{id:"c",data:{timestamp:T(20)}}]).map(x=>x.id).join("");
ok(ord==="acb","forwarded in conversation order regardless of tap order");
ok(C.forwardMessageId("B1","chatXYZ",3)===C.forwardMessageId("B1","chatXYZ",3)&&C.forwardMessageId("B1","c1",0)!==C.forwardMessageId("B1","c1",1)&&C.forwardMessageId("B1","c1",0)!==C.forwardMessageId("B2","c1",0),"deterministic ids: double-tap can't duplicate, different batches differ");
ok(C.forwardPreview({media:[{url:"https://x",resourceType:"raw",fileName:"cv.pdf"}]})==="📄 cv.pdf"&&C.forwardPreview({media:[{url:"u",resourceType:"image"},{url:"u2",resourceType:"image"}]})==="📷 2 photos","chat-list previews for forwarded media");
// ---- disappearing ----
const now=1_000_000_000_000;
ok(C.computeExpiryMs(86400,now,0)===now+86400000&&C.computeExpiryMs(0,now)===0,"expiry = send time + duration; 0 means off");
ok(C.computeExpiryMs(604800,now,-120000)===now-120000+604800000,"device clock 2 min fast: expiry uses the server-corrected clock");
ok(C.isExpired(T(now-1),now)&&!C.isExpired(T(now+1),now)&&!C.isExpired(undefined,now),"isExpired: past yes, future no, no expiry never");
ok(C.isExpired(T(now+60000),now,120000),"server ahead of device → treated as expired on time");
const sel=C.selectExpired([{id:"1",data:{expiresAt:T(now-5)}},{id:"2",data:{}},{id:"3",data:{expiresAt:T(now+5)}}],now).map(d=>d.id).join();
ok(sel==="1","only expired messages selected; messages without expiresAt (sent before the feature) are never touched");
ok(C.EXPIRY_OPTIONS.map(o=>o[1]).join()==="86400,604800,7776000","options: 24 hours, 7 days, 90 days");
console.log(`\n${pass} passed, ${fail} failed`);process.exit(fail?1:0);
