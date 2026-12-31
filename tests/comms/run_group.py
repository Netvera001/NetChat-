"""Group calls with REAL LiveKit server + REAL Worker code + real Chromium pages (fake camera/mic), mock Firestore.
Does NOT verify Firestore security rules, Android, real networks or LiveKit Cloud.
Needs: livekit-server --dev on 7880, node worker_server.mjs, and LIVEKIT_CLIENT=<path to livekit-client.umd.js>."""
import asyncio, base64, json, os, sys, time, urllib.parse
from playwright.async_api import async_playwright
from broker import Broker
HERE = os.path.dirname(os.path.abspath(__file__)); ROOT = os.path.dirname(os.path.dirname(HERE))
SDK = os.environ["LIVEKIT_CLIENT"]
PAGE = """<!doctype html><html><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><link rel=stylesheet href="/netchat-calls.css"><style>.material-symbols-outlined{font-size:0}.material-symbols-outlined:before{content:'•';font-size:16px}</style></head><body style="margin:0;background:#0b0f17"><script>window.__toasts=[];window.__push=[];window.netChatToast=m=>window.__toasts.push(m);window.netChatDB={};window.NETCHAT_CALL_RING_MS=8000;window.NETCHAT_CALL_WAVE_MS=12000;window.NETCHAT_CALLS_API='http://127.0.0.1:8787';window.NCPush={notifyCall:async(i,k,w)=>window.__push.push([k,w])};</script><script type=module src="/netchat-calls.js"></script></body></html>"""
results = []; br = Broker(); pages = {}
def rec(name, ok, note=""):
    results.append({"test": name, "passed": bool(ok), "note": note}); print(("PASS " if ok else "FAIL ") + name + (" — " + note if note else ""), flush=True)

def fields(v):
    if isinstance(v, bool): return {"booleanValue": v}
    if isinstance(v, int): return {"integerValue": str(v)}
    if isinstance(v, str): return {"stringValue": v}
    if isinstance(v, list): return {"arrayValue": {"values": [fields(x) for x in v]}}
    if isinstance(v, dict): return {"mapValue": {"fields": {k: fields(x) for k, x in v.items()}}}
    return {"nullValue": None}
async def serve(reader, writer):
    line = (await reader.readline()).decode()
    while (await reader.readline()) not in (b"\r\n", b""): pass
    doc = br.docs.get(urllib.parse.unquote(line.split(" ")[1][1:]))
    body = json.dumps({"fields": {k: fields(v) for k, v in doc.items()}} if doc is not None else {}).encode()
    writer.write(f"HTTP/1.1 {200 if doc is not None else 404} OK\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body)
    await writer.drain(); writer.close()

async def mk(browser, uid, small=False):
    ctx = await browser.new_context(permissions=["camera", "microphone"], viewport={"width": 390, "height": 760})
    async def route(r):
        u = r.request.url
        if "gstatic.com/firebasejs" in u: return await r.fulfill(path=os.path.join(HERE, "mockfs.js"), content_type="text/javascript")
        if "livekit-client" in u: return await r.fulfill(path=SDK, content_type="text/javascript")
        if u.endswith("/test.html"): return await r.fulfill(body=PAGE, content_type="text/html")
        if u.startswith("http://localhost/"):
            p = os.path.join(ROOT, u.split("localhost/")[1].split("?")[0])
            if os.path.exists(p): return await r.fulfill(path=p)
        if u.startswith("http://127.0.0.1:") or u.startswith("ws://"): return await r.continue_()
        print("BLOCKED", u)
        return await r.abort()
    await ctx.route("**/*", route)
    token = "x." + base64.urlsafe_b64encode(json.dumps({"sub": uid, "aud": "example-48a2b"}).encode()).decode().rstrip("=") + ".x"
    await ctx.add_init_script(f"window.netChatAuthUser={{uid:'{uid}',getIdToken:async()=>'{token}'}};")
    page = await ctx.new_page()
    page.on("pageerror", lambda e: print("PAGEERROR", uid, e))
    page.on("console", lambda m: print("CONSOLE", uid, m.type, m.text[:250]) if m.type in ("error","warning") else None)
    page.on("requestfailed", lambda q: print("REQFAIL", uid, q.url[:120]))
    await page.expose_binding("__fs", lambda src, op, a: br.handle(op, a))
    br.pages.append(page); br.docs[f"user/{uid}"] = {"userFullname": uid.upper(), "profileImage": ""}
    await page.goto("http://localhost/test.html"); await page.wait_for_function("window.NetChatCalls", timeout=30000)
    pages[uid] = page; return page

async def wait(page, js, t=30000):
    try: await page.wait_for_function(js, timeout=t, polling=250); return True
    except Exception: return False
S = "(() => { const S = NetChatCalls._debug().S; return S ? %s : null })()"
ev = lambda p, x: p.evaluate(S % x)
def calls(): return {k: v for k, v in br.docs.items() if k.startswith("calls/") and k.count("/") == 1}
def cid(): return next(k for k, v in calls().items() if v["status"] in ("calling", "connected")).split("/")[1]
def closed(p): return wait(p, "!NetChatCalls.isActive()", 20000)
start_js = "([chat, type]) => { NetChatCalls.startGroup({conversationId:chat, members:DATA, type, title:'Team'}); }"
async def start(page, chat, type_, pick=None):
    await page.evaluate(start_js.replace("DATA", json.dumps(br.docs[f"chats/{chat}"]["participants"])), [chat, type_])
    await page.wait_for_selector("#nccPicker:not([hidden]) .ncc-person", timeout=15000)
    if pick is not None:
        await page.click("#nccPickAll")
        for u in pick: await page.click(f"#nccPickList [data-uid='{u}']")
    await page.click("#nccPickDone")
async def accept(p, t=20000):
    if not await wait(p, "!document.getElementById('nccIncoming').hidden", t): return False
    await p.click("#nciAccept"); return True

async def main():
    server = await asyncio.start_server(serve, "127.0.0.1", 8788)
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(args=["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests"])
        part = sys.argv[1]
        if part == "features":
            ids = ["a", "b", "c", "d", "e"]
            br.docs["chats/g"] = {"participants": ids}
            A, B, C, D, E = [await mk(browser, u) for u in ids]
            # ---- start, selected members, immediate screen ----
            await start(A, "g", "video", pick=["b", "c", "d"])
            rec("caller sees the call screen without waiting for anyone", await wait(A, "!document.getElementById('ncCall').hidden", 2000))
            rec("selected members only are invited", await wait(B, "!document.getElementById('nccIncoming').hidden") and calls()[f"calls/{cid()}"]["participants"] == ["a","b","c","d"] and await E.evaluate("document.getElementById('nccIncoming')?.hidden ?? true"))
            rec("caller is connected to the media server while others still ring", await wait(A, S % "S.room?.state==='connected' && !!S.sent.audio"))
            rec("B joins", await accept(B) and await wait(A, S % "S.peers.size===1"))
            rec("media flows: A has B's audio player and video", await wait(A, "document.querySelectorAll('#nccAudio audio').length===1 && [...document.querySelectorAll('.ncc-tile[data-uid=b].has-video video')].some(v=>v.videoWidth>0)"))
            rec("unanswered C still ringing while call is active", await C.evaluate("!document.getElementById('nccIncoming').hidden") and "c" in calls()[f"calls/{cid()}"]["ringing"])
            await asyncio.sleep(12)
            rec("unanswered members are rung again (new wave + push)", calls()[f"calls/{cid()}"]["wave"] >= 1 and len(await A.evaluate("window.__push")) >= 2)
            rec("C can still join late", await accept(C) and await wait(A, S % "S.peers.size===2"))
            rec("C's phone stops ringing", await C.evaluate("document.getElementById('nccIncoming').hidden"))
            await D.click("#nciDecline")
            rec("decline: D shown as declined, takes no slot", await wait(A, "document.getElementById('nccRosterList').textContent.includes('Declined')") and await ev(A, "S.peers.size") == 2)
            # ---- duplicate call prevention ----
            await B.evaluate("NetChatCalls._debug().S && 1")
            n = len(calls()); await D.evaluate("NetChatCalls.startGroup({conversationId:'g', members:['a','b','c','d','e'], type:'voice', title:'Team'})")
            rec("pressing Call on a group with a running call joins it instead of making a second", await wait(A, S % "S.peers.size===3") and len(calls()) == n)
            # ---- host controls ----
            await A.click("#nccCountWrap"); await A.click("[data-host=mute][data-uid=b]")
            rec("host mute: B is muted and told", await wait(B, S % "S.local.micOn===false") and any("muted your microphone" in t for t in await B.evaluate("window.__toasts")))
            await B.click("#nccMic")
            rec("B can unmute themselves afterwards", await wait(B, S % "S.local.micOn===true && ![...S.room.localParticipant.trackPublications.values()].some(p=>p.source==='microphone'&&p.isMuted)"))
            await A.click("[data-host=camera][data-uid=b]")
            rec("host camera off: B's camera stops and B is told", await wait(B, S % "S.local.camOn===false && S.local.video===null") and any("turned off your camera" in t for t in await B.evaluate("window.__toasts")))
            rec("ordinary participant has no host buttons", await B.evaluate("!document.querySelector('[data-host]')"))
            code = await B.evaluate("""async id => (await fetch('http://127.0.0.1:8787/host',{method:'POST',headers:{Authorization:'Bearer '+await netChatAuthUser.getIdToken(),'Content-Type':'application/json'},body:JSON.stringify({callId:id,action:'mute',uid:'a'})})).status""", cid())
            rec("Worker refuses host actions from a non-host", code == 403, str(code))
            await A.click("[data-host=remove][data-uid=c]"); await A.click("[data-host=remove][data-uid=c]")
            rec("host removes C; C is out and stays out", await closed(C) and any("removed you" in t for t in await C.evaluate("window.__toasts")))
            await C.evaluate("NetChatCalls.startGroup({conversationId:'g', members:['a','b','c','d','e'], type:'video'})"); await asyncio.sleep(2)
            rec("removed C cannot rejoin", not await C.evaluate("NetChatCalls.isActive()"))
            # ---- lock ----
            await A.click("[data-host=lock]")
            rec("lock shows on everyone", await wait(B, "document.getElementById('nccTitle').textContent.includes('🔒')"))
            await E.evaluate("NetChatCalls.startGroup({conversationId:'g', members:['a','b','c','d','e'], type:'video'})"); await asyncio.sleep(1)
            call = calls()[f"calls/{cid()}"]; call["participants"] = call["participants"] + ["e"]
            await E.evaluate("NetChatCalls.startGroup({conversationId:'g', members:['a','b','c','d','e'], type:'video'})")
            rec("locked: a new person is refused", await wait(E, "window.__toasts.some(t=>t.includes('locked'))") and await closed(E))
            rec("locked: people inside stay connected", await ev(A, "S.peers.size") == 2)
            await A.click("[data-host=lock]"); await asyncio.sleep(1)
            await E.evaluate("NetChatCalls.startGroup({conversationId:'g', members:['a','b','c','d','e'], type:'video'})")
            rec("unlocked: the person can join", await wait(A, S % "S.peers.size===3"))
            await E.evaluate("NetChatCalls.leave()")
            rec("leaving frees the slot and the call continues", await wait(A, S % "S.peers.size===2"))
            # ---- minimise, second call ----
            await A.click("#nccRosterClose"); await B.click("#nccMin")
            rec("minimised: call stays connected, no video downloaded", await wait(B, S % "S.room.state==='connected' && [...S.room.remoteParticipants.values()].every(w=>[...w.trackPublications.values()].every(p=>p.kind!=='video'||!p.isDesired))", 8000))
            rec("minimised: audio keeps playing", await B.evaluate("[...document.querySelectorAll('#nccAudio audio')].length>0 && [...document.querySelectorAll('#nccAudio audio')].every(a=>!a.paused)"))
            await B.click("#nccMini")
            rec("maximise brings video back", await wait(B, "[...document.querySelectorAll('.ncc-tile.has-video video')].some(v=>v.videoWidth>0)"))
            await E.evaluate("NetChatCalls.startDirect({conversationId:'b_e', peerUid:'b', type:'voice'})")
            rec("second call: quiet banner, current call untouched", await wait(B, "!document.getElementById('nccWait').hidden") and await ev(B, "S.sfu && S.room.state==='connected'") and await B.evaluate("document.getElementById('nccIncoming').hidden"))
            await B.click("#nccWaitNo")
            rec("second call: decline keeps the current call", await closed(E) and await ev(B, "S.sfu && S.room.state==='connected'"))
            await E.evaluate("NetChatCalls.startDirect({conversationId:'b_e', peerUid:'b', type:'voice'})")
            await wait(B, "!document.getElementById('nccWait').hidden"); await B.click("#nccWaitYes")
            rec("second call: end current and answer", await wait(B, S % "!S.sfu && [...S.peers.values()].some(p=>p.state==='connected')") and await wait(A, S % "S.peers.size===1"))
            await B.evaluate("NetChatCalls.leave()"); await closed(B); await closed(E)
            # ---- duplicate session (same account, second phone) ----
            D2 = await mk(browser, "d")
            await D2.evaluate("NetChatCalls.startGroup({conversationId:'g', members:['a','b','c','d','e'], type:'video'})")
            rec("same account on a second device takes over; first leaves without a kick loop", await closed(D) and await wait(D2, S % "S.room?.state==='connected'"))
            await asyncio.sleep(6)
            rec("…and stays that way", await D2.evaluate("NetChatCalls.isActive()") and not await D.evaluate("NetChatCalls.isActive()"))
            # ---- network interruption ----
            await D2.context.set_offline(True); await D2.evaluate(S % "S.room.simulateScenario('full-reconnect')"); await asyncio.sleep(5); await D2.context.set_offline(False)
            rec("reconnects after an interruption (simulated by LiveKit)", await wait(D2, S % "S.room?.state==='connected' && !!S.sent.audio", 60000) and await wait(A, S % "S.peers.size===1"))
            # ---- end for all ----
            await A.click("#nccEnd"); await A.click("#nccEndAll")
            rec("end for everyone closes every phone", await closed(A) and await closed(D2))
            for p in [A, B, C, D, E, D2]: await p.context.close()
            br.pages.clear()
        else:
            # ---- capacity ----
            ids = [f"u{i:02d}" for i in range(1, 22)]
            br.docs["chats/big"] = {"participants": ids}; br.docs.pop("callLocks/g", None)
            H = await mk(browser, "u01")
            await H.set_viewport_size({"width": 390, "height": 760})
            others = []
            for u in ids[1:]: others.append(await mk(browser, u))
            await start(H, "big", "voice")
            rec("entire group invited (20 others)", await wait(H, S % "S.ringing.length===20"))
            joined = 1; t0 = time.time()
            for p in others[:19]:
                if not await accept(p, 60000): break
                if not await wait(p, S % "S.joined && S.room?.state==='connected'", 90000): break
                joined += 1
                if joined in (2, 5, 10, 15, 20):
                    ok = await wait(H, S % f"S.peers.size==={joined-1} && document.querySelectorAll('#nccAudio audio').length==={joined-1}", 90000)
                    rec(f"{joined} participants: host hears every one (audio tracks subscribed)", ok, f"{time.time()-t0:.0f}s elapsed")
            L = others[19]
            rec("21st person is told the call is full", await accept(L, 60000) and await wait(L, "window.__toasts.some(t=>t.includes('Call is full'))", 60000) and await closed(L))
            rec("…without affecting the 20 inside", await ev(H, "S.peers.size") == 19)
            await H.click("#nccCam")
            await others[0].click("#nccCam")
            rec("paging: at most 5 remote tiles on a phone screen", await H.evaluate("document.querySelectorAll('#nccStage .ncc-tile:not(.self)').length") == 5 and await H.evaluate("!document.getElementById('nccPager').hidden"))
            await H.screenshot(path="/home/claude/t/twenty.png")
            await H.click("#nccCountWrap"); await asyncio.sleep(.5); await H.screenshot(path="/home/claude/t/roster.png")
            await others[0].evaluate("NetChatCalls.leave()")
            rec("after someone leaves, the waiting 21st can join", await wait(H, S % "S.peers.size===18", 60000))
            await L.evaluate("NetChatCalls.startGroup({conversationId:'big', members:[], type:'voice'})")
            rec("…21st now in", await wait(H, S % "S.peers.size===19", 90000))
            await H.evaluate("NetChatCalls._debug().endForAll()")
            gone = [await closed(p) for p in [H] + others]
            rec("end for all with 20 connected", all(gone))
        await browser.close()
    server.close()
    json.dump(results, open(os.path.join(HERE, f"results-group-{sys.argv[1]}.json"), "w"), indent=1)
    print(f"{sum(r['passed'] for r in results)}/{len(results)} passed")
if __name__ == "__main__": asyncio.run(main())
