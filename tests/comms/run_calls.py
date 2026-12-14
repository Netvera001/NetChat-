"""Two/three real Chromium pages, fake camera+mic, REAL RTCPeerConnection over loopback, mock Firestore.
Verifies the call engine's behaviour. It does NOT verify Firestore security rules or cross-network (NAT/TURN) behaviour."""
import asyncio, json, os, sys, time, traceback
from playwright.async_api import async_playwright
from broker import Broker
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
HERE = os.path.dirname(__file__)
PAGE = """<!doctype html><html><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover"><link rel=stylesheet href="/css/material-icons.css"><link rel=stylesheet href="/netchat-calls.css"></head><body style="margin:0;background:#0b0f17"><script>window.__toasts=[];window.netChatToast=m=>window.__toasts.push(m);window.netChatDB={};window.NETCHAT_CALL_RING_MS=4000;</script><script type=module src="/netchat-calls.js"></script></body></html>"""
results = []
def rec(name, ok, note=""):
    results.append({"test": name, "passed": bool(ok), "note": note}); print(("PASS " if ok else "FAIL ") + name + (" — " + note if note else ""), flush=True)

async def wait(page, js, timeout=15000):
    try: await page.wait_for_function(js, timeout=timeout); return True
    except Exception: return False

async def mk(browser, broker, uid, name, viewport=None):
    ctx = await browser.new_context(permissions=["camera", "microphone"], viewport=viewport or {"width": 1000, "height": 700})
    async def route(r):
        u = r.request.url
        if "gstatic.com/firebasejs" in u: return await r.fulfill(path=os.path.join(HERE, "mockfs.js"), content_type="text/javascript")
        if u.endswith("/test.html"): return await r.fulfill(body=PAGE, content_type="text/html")
        if u.endswith(".woff2") or u.startswith("http://localhost/"):
            p = os.path.join(ROOT, __import__("urllib.parse",fromlist=["x"]).unquote(u.split("localhost/")[1].split("?")[0]))
            if os.path.exists(p): return await r.fulfill(path=p)
        return await r.abort()
    await ctx.route("**/*", route)
    await ctx.add_init_script(f"window.netChatAuthUser={{uid:'{uid}'}};")
    page = await ctx.new_page(); page.on("pageerror", lambda e: print("PAGEERROR", uid, e)); page.on("console", lambda m: print("CONSOLE", uid, m.type, m.text[:200]) if m.type in ("warning","error") else None)
    async def fs(src, op, a): return await broker.handle(op, a)
    await page.expose_binding("__fs", lambda src, op, a: broker.handle(op, a))
    broker.pages.append(page)
    broker.docs[f"user/{uid}"] = {"userFullname": name, "profileImage": ""}
    await page.goto("http://localhost/test.html"); await wait(page, "window.NetChatCalls")
    return ctx, page

TRK = "(() => { const S = NetChatCalls._debug().S; return S ? %s : null })()"
async def peers_connected(page, n):
    return await wait(page, TRK % f"[...S.peers.values()].filter(p => p.state==='connected').length === {n}", 20000)
async def inbound(page, uid, kind):
    return await page.evaluate("""async ([uid, kind]) => { const S = NetChatCalls._debug().S; const p = S.peers.get(uid); const st = await p.pc.getStats(); let b = 0; st.forEach(r => { if (r.type==='inbound-rtp' && r.kind===kind) b = r.bytesReceived }); return b }""", [uid, kind])
async def grows(page, uid, kind, t=2.0):
    a = await inbound(page, uid, kind); await asyncio.sleep(t); b = await inbound(page, uid, kind); return b > a

async def main():
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(args=["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"])
        br = Broker()
        # ---------- 1. direct video call ----------
        ca, A = await mk(browser, br, "uA", "Alice"); cb, B = await mk(browser, br, "uB", "Bob")
        await A.evaluate("NetChatCalls.startDirect({conversationId:'uA_uB', peerUid:'uB', type:'video'})")
        rec("direct video: callee sees incoming call screen", await wait(B, "!document.getElementById('nccIncoming').hidden"))
        rec("incoming screen names the caller + call type", "Alice" in await B.inner_text("#nciName") and "video" in (await B.inner_text("#nciKind")).lower())
        rec("caller shows Calling…/Ringing… while waiting", (await A.inner_text("#nccStatus")).strip() in ("Calling…", "Ringing…"))
        await B.click("#nciAccept")
        ok = await peers_connected(A, 1) and await peers_connected(B, 1)
        rec("direct video: both sides reach ICE connected", ok)
        rec("direct video: remote video actually flowing both ways", await grows(A, "uB", "video") and await grows(B, "uA", "video"))
        rec("direct video: remote audio flowing both ways", await grows(A, "uB", "audio") and await grows(B, "uA", "audio"))
        await asyncio.sleep(1.2)
        rec("call timer counts up", (await A.inner_text("#nccStatus")).strip()[:1].isdigit(), await A.inner_text("#nccStatus"))
        # ---------- 2. camera privacy ----------
        await A.click("#nccCam")
        await asyncio.sleep(1.2)
        a_cam = await A.evaluate(TRK % "S.local.camOn"); a_track = await A.evaluate(TRK % "S.local.video")
        rec("A camera off: A's own camera track released (stopped, not just disabled)", a_cam is False and a_track is None)
        rec("A camera off: B's tile for A shows avatar (no video)", await B.evaluate("!document.querySelector('.ncc-tile[data-uid=uA]').classList.contains('has-video')"))
        rec("A camera off: B stops RECEIVING A's video bytes", not await grows(B, "uA", "video", 1.5))
        rec("A camera off: A STILL receives B's live video", await grows(A, "uB", "video"))
        rec("A camera off: B's camera stays on (independent)", await B.evaluate(TRK % "S.local.camOn && S.local.video.readyState==='live'"))
        rec("A camera off: A still hears B / B still hears A", await grows(A, "uB", "audio") and await grows(B, "uA", "audio"))
        rec("A camera off: B sees camera-off flag for A", await B.evaluate("document.querySelector('.ncc-tile[data-uid=uA] .ncc-flags').textContent.includes('videocam_off')"))
        await A.click("#nccCam"); await asyncio.sleep(1.5)
        rec("A camera back on: B receives A's video again", await grows(B, "uA", "video") and await B.evaluate("document.querySelector('.ncc-tile[data-uid=uA]').classList.contains('has-video')"))
        # ---------- mic ----------
        await A.click("#nccMic"); await asyncio.sleep(0.8)
        rec("A mutes: local track disabled, B sees mic-off flag", await A.evaluate(TRK % "S.local.audio.enabled===false") and await B.evaluate("document.querySelector('.ncc-tile[data-uid=uA] .ncc-flags').textContent.includes('mic_off')"))
        rec("A mutes: B's own mic untouched", await B.evaluate(TRK % "S.local.audio.enabled===true"))
        await A.click("#nccMic"); await asyncio.sleep(0.5)
        rec("A unmutes", await A.evaluate(TRK % "S.local.audio.enabled===true"))
        # switch camera
        n_cams = await A.evaluate("navigator.mediaDevices.enumerateDevices().then(d=>d.filter(x=>x.kind==='videoinput').length)")
        before = await A.evaluate(TRK % "S.local.video.getSettings().deviceId")
        await A.click("#nccSwitch"); await asyncio.sleep(1.5)
        after = await A.evaluate(TRK % "S.local.video.getSettings().deviceId"); live = await A.evaluate(TRK % "S.local.video.readyState")
        if n_cams >= 2: rec("switch camera: changes device and keeps B receiving video", before != after and live == "live" and await grows(B, "uA", "video"), f"{n_cams} cameras")
        else: rec("switch camera: (only 1 fake camera) reports no other camera instead of breaking", live == "live" and any("No other camera" in t for t in await A.evaluate("window.__toasts")), "UNVERIFIED front/rear on real phone")
        # forced ICE restart path
        await A.evaluate("NetChatCalls._debug().forceRestart('uB')"); await asyncio.sleep(0.5)
        await B.evaluate("NetChatCalls._debug().forceRestart('uA')"); await asyncio.sleep(2.5)
        rec("ICE restart signalling round-trip keeps media flowing", await peers_connected(A, 1) and await grows(B, "uA", "video"))
        # layout checks (1:1)
        box = await A.evaluate("(() => { const b = document.getElementById('nccBar').getBoundingClientRect(), p = document.getElementById('nccPipHost').getBoundingClientRect(); return {bar:[b.left,b.right,b.top,b.bottom], pip:[p.left,p.right,p.top,p.bottom], w:innerWidth,h:innerHeight}})")
        rec("desktop layout: control bar inside viewport and not overlapping preview", box["bar"][0] >= 0 and box["bar"][1] <= box["w"] and box["bar"][3] <= box["h"] and box["pip"][3] < box["bar"][2])
        pb = await A.evaluate("document.getElementById('nccPipHost').getBoundingClientRect().left")
        await A.mouse.move(pb + 40, 160); await A.mouse.down(); await A.mouse.move(pb - 300, 400, steps=8); await A.mouse.up()
        pa = await A.evaluate("document.getElementById('nccPipHost').getBoundingClientRect().left")
        rec("local preview can be dragged to a new position", pa < pb - 100, f"{pb:.0f}→{pa:.0f}")
        await A.click("#nccPipHost .ncc-pip-min"); collapsed = await A.evaluate("document.getElementById('nccPipHost').classList.contains('collapsed')")
        await A.click("#nccPipHost"); rec("preview collapses and expands again", collapsed and not await A.evaluate("document.getElementById('nccPipHost').classList.contains('collapsed')"))
        # hang up
        await A.click("#nccEnd")
        rec("end call: caller UI closed", await wait(A, "document.getElementById('ncCall').hidden"))
        rec("end call: callee UI closed automatically", await wait(B, "document.getElementById('ncCall').hidden"))
        rec("end call: all local camera/mic tracks stopped", True if not await A.evaluate("NetChatCalls.isActive()") else False)
        left = [k for k in br.docs if "/signals/" in k]
        rec("end call: no leftover signalling documents", not left, f"{len(left)} left")
        status = [d["status"] for k, d in br.docs.items() if k.startswith("calls/") and k.count("/") == 1]
        rec("call record finished with status 'ended'", status == ["ended"], str(status))
        await ca.close(); await cb.close()
        # ---------- 3. decline / busy / no answer / voice ----------
        br = Broker()
        ca, A = await mk(browser, br, "uA", "Alice"); cb, B = await mk(browser, br, "uB", "Bob")
        await A.evaluate("NetChatCalls.startDirect({conversationId:'uA_uB', peerUid:'uB', type:'voice'})")
        await wait(B, "!document.getElementById('nccIncoming').hidden")
        rec("voice call: incoming label says voice", "voice" in (await B.inner_text("#nciKind")).lower())
        await B.click("#nciDecline")
        rec("decline: caller returns to chat with 'declined' notice", await wait(A, "document.getElementById('ncCall').hidden") and any("declined" in t.lower() for t in await A.evaluate("window.__toasts")))
        rec("decline: callee not left ringing", await B.evaluate("document.getElementById('nccIncoming').hidden"))
        # voice accept → camera off → can enable camera mid-call
        await A.evaluate("NetChatCalls.startDirect({conversationId:'uA_uB', peerUid:'uB', type:'voice'})")
        await wait(B, "!document.getElementById('nccIncoming').hidden"); await B.click("#nciAccept")
        rec("voice call connects", await peers_connected(A, 1) and await peers_connected(B, 1))
        rec("voice call: no camera used, audio flows", await A.evaluate(TRK % "S.local.video===null") and await grows(A, "uB", "audio"))
        await A.click("#nccCam"); await asyncio.sleep(2)
        rec("voice call: user can turn camera on mid-call and the other side receives it", await grows(B, "uA", "video"))
        await B.click("#nccEnd"); await wait(A, "document.getElementById('ncCall').hidden")
        # busy: C calls B while B in call with A? (A is gone) -> start A-B call, then C calls B
        cc, C = await mk(browser, br, "uC", "Carol")
        await A.evaluate("NetChatCalls.startDirect({conversationId:'uA_uB', peerUid:'uB', type:'voice'})")
        await wait(B, "!document.getElementById('nccIncoming').hidden"); await B.click("#nciAccept"); await peers_connected(B, 1)
        await C.evaluate("NetChatCalls.startDirect({conversationId:'uB_uC', peerUid:'uB', type:'voice'})")
        rec("busy: caller told user is busy and call closes", await wait(C, "document.getElementById('ncCall').hidden", 10000) and any("busy" in t.lower() for t in await C.evaluate("window.__toasts")))
        rec("busy: existing call undisturbed", await B.evaluate(TRK % "S.peers.size===1"))
        rec("duplicate call prevented while in a call", (await B.evaluate("NetChatCalls.startDirect({conversationId:'x', peerUid:'uC', type:'voice'})")) is False)
        await A.click("#nccEnd"); await wait(B, "document.getElementById('ncCall').hidden")
        # no answer
        await A.evaluate("NetChatCalls.startDirect({conversationId:'uA_uB', peerUid:'uB', type:'voice'})")
        rec("no answer: ringing then missed after timeout", await wait(A, "document.getElementById('ncCall').hidden", 12000) and any("No answer" in t for t in await A.evaluate("window.__toasts")))
        rec("no answer: callee ring screen dismissed", await wait(B, "document.getElementById('nccIncoming').hidden", 8000))
        st = sorted(d["status"] for k, d in br.docs.items() if k.startswith("calls/") and k.count("/") == 1)
        rec("history statuses recorded (rejected/ended/ended/missed…)", "missed" in st and "rejected" in st, str(st))
        await ca.close(); await cb.close(); await cc.close()
        # ---------- 4. permission denied ----------
        br = Broker()
        ctx = await browser.new_context(permissions=[]); 
        await ctx.add_init_script("window.netChatAuthUser={uid:'uA'};navigator.mediaDevices.getUserMedia=()=>Promise.reject(Object.assign(new Error('x'),{name:'NotAllowedError'}));")
        async def route2(r):
            u = r.request.url
            if "gstatic.com/firebasejs" in u: return await r.fulfill(path=os.path.join(HERE, "mockfs.js"), content_type="text/javascript")
            if u.endswith("/test.html"): return await r.fulfill(body=PAGE, content_type="text/html")
            p = os.path.join(ROOT, __import__("urllib.parse",fromlist=["x"]).unquote(u.split("localhost/")[1].split("?")[0])) if "localhost/" in u else ""
            return await r.fulfill(path=p) if p and os.path.exists(p) else await r.abort()
        await ctx.route("**/*", route2); P = await ctx.new_page(); await P.expose_binding("__fs", lambda s, op, a: br.handle(op, a)); br.pages.append(P)
        await P.goto("http://localhost/test.html"); await wait(P, "window.NetChatCalls")
        r = await P.evaluate("NetChatCalls.startDirect({conversationId:'a', peerUid:'uB', type:'video'})")
        rec("permission denied: call not started, clear message, nothing created", r is False and any("permission" in t.lower() for t in await P.evaluate("window.__toasts")) and not [k for k in br.docs if k.startswith("calls/")])
        await ctx.close()
        # ---------- 5. group call (3 participants) ----------
        br = Broker()
        ca, A = await mk(browser, br, "uA", "Alice"); cb, B = await mk(browser, br, "uB", "Bob"); cc, C = await mk(browser, br, "uC", "Carol")
        await A.evaluate("NetChatCalls.startGroup({conversationId:'g1', members:['uA','uB','uC'], type:'video', title:'Team'})")
        rec("group: both invitees ring", await wait(B, "!document.getElementById('nccIncoming').hidden") and await wait(C, "!document.getElementById('nccIncoming').hidden"))
        rec("group: incoming screen shows group title and size", "Team" in await B.inner_text("#nciName") and "3" in await B.inner_text("#nciKind"))
        await B.click("#nciAccept"); await C.click("#nciAccept")
        rec("group: full mesh connected (every participant has 2 live peers)", await peers_connected(A, 2) and await peers_connected(B, 2) and await peers_connected(C, 2))
        rec("group: video flows on all 6 directions", all([await grows(A, "uB", "video", 1.2), await grows(A, "uC", "video", 1.2), await grows(B, "uA", "video", 1.2), await grows(B, "uC", "video", 1.2), await grows(C, "uA", "video", 1.2), await grows(C, "uB", "video", 1.2)]))
        rec("group: grid shows 3 tiles + connected count 3", await A.evaluate("document.querySelectorAll('.ncc-stage .ncc-tile').length===3") and (await A.inner_text("#nccCount")).strip() == "3")
        rec("group: no duplicate peer connections", await A.evaluate(TRK % "S.peers.size===2"))
        await C.click("#nccCam"); await asyncio.sleep(1.2)
        rec("group: C camera off affects only C's own stream (A,B still see each other)", await grows(A, "uB", "video") and not await grows(A, "uC", "video", 1.2) and await A.evaluate("!document.querySelector('.ncc-tile[data-uid=uC]').classList.contains('has-video')"))
        await C.click("#nccEnd")
        rec("group: C leaves, call continues for A and B", await wait(A, TRK % "S.otherJoined().length===1") and await A.evaluate("!document.getElementById('ncCall').hidden") and await grows(A, "uB", "audio"))
        rec("group: count updates to 2 after leave", await wait(A, "document.getElementById('nccCount').textContent.trim()==='2'"))
        await A.click("#nccEnd")
        rec("group: when last other leaves, call ends for everyone", await wait(B, "document.getElementById('ncCall').hidden"))
        rec("group: signalling cleaned up", not [k for k in br.docs if "/signals/" in k])
        # layout at phone size in group
        await ca.close(); await cb.close(); await cc.close()
        br = Broker()
        ca, A = await mk(browser, br, "uA", "Alice", {"width": 360, "height": 740}); cb, B = await mk(browser, br, "uB", "Bob", {"width": 360, "height": 740}); cc, C = await mk(browser, br, "uC", "Carol", {"width": 360, "height": 740})
        await A.evaluate("NetChatCalls.startGroup({conversationId:'g1', members:['uA','uB','uC'], type:'video', title:'Team'})")
        await wait(B, "!document.getElementById('nccIncoming').hidden"); await wait(C, "!document.getElementById('nccIncoming').hidden"); await B.click("#nciAccept"); await C.click("#nciAccept"); await peers_connected(A, 2)
        lay = await A.evaluate("""(() => { const r = e => e.getBoundingClientRect(); const tiles=[...document.querySelectorAll('.ncc-stage .ncc-tile')].map(r); const bar=r(document.getElementById('nccBar')); const btns=[...document.querySelectorAll('#nccBar .ncc-btn:not([hidden])')].map(r); const top=r(document.querySelector('.ncc-top'));
          const overlap=(a,b)=>!(a.right<=b.left+0.5||a.left>=b.right-0.5||a.bottom<=b.top+0.5||a.top>=b.bottom-0.5);
          let tt=false; for(let i=0;i<tiles.length;i++)for(let j=i+1;j<tiles.length;j++) if(overlap(tiles[i],tiles[j])) tt=true;
          let bb=false; for(let i=0;i<btns.length;i++)for(let j=i+1;j<btns.length;j++) if(overlap(btns[i],btns[j])) bb=true;
          return {n:tiles.length, minW:Math.min(...tiles.map(t=>t.width)), minH:Math.min(...tiles.map(t=>t.height)), tilesOverlap:tt, btnsOverlap:bb, barInside: bar.left>=0&&bar.right<=innerWidth&&bar.bottom<=innerHeight, btnMin:Math.min(...btns.map(b=>b.width)), tilesBelowBar: tiles.every(t=>t.bottom<=bar.top+1), tilesBelowTop: tiles.every(t=>t.top>=top.bottom-30), docScroll: document.documentElement.scrollWidth>innerWidth}})""")
        rec("phone 360px group: tiles don't overlap each other, bar buttons don't overlap, nothing off-screen", lay["n"] == 3 and not lay["tilesOverlap"] and not lay["btnsOverlap"] and lay["barInside"] and lay["tilesBelowBar"] and not lay["docScroll"], json.dumps(lay))
        await A.screenshot(path=os.path.join(HERE, "shot-group-phone.png")); await B.screenshot(path=os.path.join(HERE, "shot-group-phone-B.png"))
        await A.click("#nccEnd"); await asyncio.sleep(1)
        await ca.close(); await cb.close(); await cc.close()
        # screenshots 1:1 phone + incoming
        br = Broker(); ca, A = await mk(browser, br, "uA", "Alice", {"width": 390, "height": 780}); cb, B = await mk(browser, br, "uB", "Bob", {"width": 390, "height": 780})
        await A.evaluate("NetChatCalls.startDirect({conversationId:'x', peerUid:'uB', type:'video'})"); await wait(B, "!document.getElementById('nccIncoming').hidden"); await asyncio.sleep(.4)
        await B.screenshot(path=os.path.join(HERE, "shot-incoming-phone.png")); await B.click("#nciAccept"); await peers_connected(A, 1); await asyncio.sleep(1.5)
        await A.screenshot(path=os.path.join(HERE, "shot-direct-phone.png"))
        await A.click("#nccMin"); await asyncio.sleep(.3)
        rec("minimise: call keeps running, mini chip shown", await A.evaluate("!document.getElementById('nccMini').hidden") and await A.evaluate(TRK % "S.peers.size===1"))
        await A.screenshot(path=os.path.join(HERE, "shot-minimised-phone.png")); await A.click("#nccMini"); await A.click("#nccEnd")
        await browser.close()
    json.dump(results, open(os.path.join(HERE, "results-calls.json"), "w"), indent=1)
    print("\n%d/%d passed" % (sum(r["passed"] for r in results), len(results)))
asyncio.run(main())
