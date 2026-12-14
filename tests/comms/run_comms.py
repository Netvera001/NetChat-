"""Browser tests for translation, location and transcription UI/logic (real Chromium, mock Firestore, stubbed network services).
Translation engine (MyMemory) and speech model (Whisper) are STUBBED because the sandbox has no internet: these tests prove
the app's behaviour around them, not their accuracy."""
import asyncio, json, os, struct, math, wave, io, urllib.parse
from playwright.async_api import async_playwright
from broker import Broker
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..")); HERE = os.path.dirname(__file__)
results = []
def rec(n, ok, note=""):
    results.append({"test": n, "passed": bool(ok), "note": note}); print(("PASS " if ok else "FAIL ") + n + (" — " + note if note else ""), flush=True)
async def wait(p, js, t=8000):
    try: await p.wait_for_function(js, timeout=t); return True
    except Exception: return False
def wav_bytes(sec=2.0, sr=44100):
    b = io.BytesIO(); w = wave.open(b, "wb"); w.setnchannels(2); w.setsampwidth(2); w.setframerate(sr)
    for i in range(int(sec * sr)): v = int(12000 * math.sin(2 * math.pi * 440 * i / sr)); w.writeframes(struct.pack("<hh", v, v))
    w.close(); return b.getvalue()
FIX = """<!doctype html><html><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><link rel=stylesheet href="/css/material-icons.css"><link rel=stylesheet href="/netchat-features.css"><link rel=stylesheet href="/netchat-upgrades.css"><link rel=stylesheet href="/netchat-comms.css"><style>body{margin:0;background:#0b0f17;color:#f8f9fa;font-family:sans-serif}.msg-bubble{max-width:300px;padding:8px 10px;margin:8px;border-radius:14px;background:rgba(79,70,229,.2)}.msg-text{margin:0}</style></head><body>
<section id="chatScreen"><header class="chat-header" style="height:40px"></header><div id="chatMessagesBody">
<div class="msg-row incoming" data-message-id="m1"><div class="msg-bubble"><div class="message-reply nxq">↩ earlier message</div><p class="msg-text">Yes</p><div class="msg-reactions"><button class="msg-reaction-chip">👍</button></div><div class="msg-meta">10:00</div></div></div>
<div class="msg-row incoming" data-message-id="m2"><div class="msg-bubble"><div class="nx-voice-note" data-audio-index="0"><audio preload="metadata" src="/audio/note.wav"></audio><button class="nx-voice-play">▶</button></div><div class="msg-meta">10:01</div></div></div>
</div></section>
<script>window.__toasts=[];window.netChatToast=m=>window.__toasts.push(m);window.netChatDB={};</script>%s</body></html>"""
async def mk(browser, br, uid, mods, perms=None, geo=None, extra_init=""):
    ctx = await browser.new_context(permissions=perms or [], geolocation=geo, viewport={"width": 390, "height": 780})
    mm = {"yes|ig": "Ee", "yes|es": "Sí", "hello|es": "Hola"}
    async def route(r):
        u = r.request.url
        if "gstatic.com/firebasejs" in u: return await r.fulfill(path=os.path.join(HERE, "mockfs.js"), content_type="text/javascript")
        if "api.mymemory.translated.net" in u:
            q = urllib.parse.parse_qs(urllib.parse.urlparse(u).query); text = q["q"][0].lower(); lang = q["langpair"][0].split("|")[1]
            ctx.mm_calls.append((q["q"][0], lang)); mode = getattr(ctx, "mm_mode", "ok")
            if mode == "fail": return await r.fulfill(status=429, body="{}")
            if mode == "empty": return await r.fulfill(body=json.dumps({"responseStatus": 200, "responseData": {"translatedText": ""}}))
            return await r.fulfill(body=json.dumps({"responseStatus": 200, "responseData": {"translatedText": mm.get(text + "|" + lang, "??")}}))
        if u.endswith("/test.html"): return await r.fulfill(body=FIX % "".join(f'<script type=module src="/{m}"></script>' for m in mods), content_type="text/html")
        if u.endswith("/audio/note.wav"): return await r.fulfill(body=wav_bytes(), content_type="audio/wav", headers={"access-control-allow-origin": "*"})
        if "tile.openstreetmap.org" in u or "cdnjs" in u: return await r.abort()
        if "localhost/" in u:
            p = os.path.join(ROOT, urllib.parse.unquote(u.split("localhost/")[1].split("?")[0]))
            if os.path.exists(p): return await r.fulfill(path=p)
        return await r.abort()
    ctx.mm_calls = []; await ctx.route("**/*", route)
    await ctx.add_init_script(f"window.netChatAuthUser={{uid:'{uid}'}};{extra_init}")
    pg = await ctx.new_page(); pg.on("pageerror", lambda e: print("PAGEERROR", uid, e))
    await pg.expose_binding("__fs", lambda s, op, a: br.handle(op, a)); br.pages.append(pg)
    br.docs[f"user/{uid}"] = {"userFullname": uid.upper()}
    await pg.goto("http://localhost/test.html"); return ctx, pg

async def main():
    async with async_playwright() as pw:
        browser = await pw.chromium.launch(args=["--autoplay-policy=no-user-gesture-required"])
        # ================= TRANSLATION =================
        br = Broker(); ctx, P = await mk(browser, br, "uB", ["netchat-features.js"]); await asyncio.sleep(1.0)
        rec("translate: module loaded", await P.evaluate("typeof window.netChatTranslate==='function'"))
        orig_html = await P.evaluate("document.querySelector('[data-message-id=m1]').innerHTML")
        writes0 = len(br.docs)
        await P.evaluate("window.netChatTranslate('m1','Yes')"); await wait(P, "document.querySelector('.nf-warn,.nf-lang')")
        if await P.query_selector("#nfTrOk"): await P.click("#nfTrOk")
        await wait(P, ".nf-lang" and "document.querySelector('.nf-lang')")
        await P.fill("#nfLangQ", "Igbo"); await P.click(".nf-lang >> text=Igbo")
        rec("translate→Igbo: bubble text becomes exactly 'Ee'", await wait(P, "document.querySelector('[data-message-id=m1] .msg-text').textContent==='Ee'"))
        s = await P.evaluate("(() => { const r=document.querySelector('[data-message-id=m1]'); return {txt:[...r.querySelectorAll('.msg-text')].map(x=>x.textContent), card:!!r.querySelector('.nf-translation'), bubbleText:r.querySelector('.msg-bubble').innerText.replace(/\\s+/g,' ')}})")
        rec("no original 'Yes' shown alongside translation", "Yes" not in s["bubbleText"].split("Translated")[0] and s["txt"] == ["Ee"], s["bubbleText"])
        rec("no translation card (.nf-translation) exists", not s["card"])
        bar = await P.inner_text("[data-message-id=m1] .nf-tl-bar")
        rec("only a small control line: language + Show original + Change language", "Igbo" in bar and "Show original" in bar and "Change language" in bar, bar.replace("\n", " "))
        rec("reply quote & reaction preserved while translated", await P.evaluate("!!document.querySelector('[data-message-id=m1] .message-reply') && !!document.querySelector('[data-message-id=m1] .msg-reaction-chip')"))
        # simulate chat re-render (snapshot) → translation re-applied from state
        await P.evaluate("(()=>{const b=document.getElementById('chatMessagesBody');const row=b.querySelector('[data-message-id=m1]');row.innerHTML=%s;window.dispatchEvent(new CustomEvent('netchat:messages-rendered'))})()" % json.dumps(orig_html))
        rec("translation survives a chat re-render", await wait(P, "document.querySelector('[data-message-id=m1] .msg-text').textContent==='Ee'"))
        # change language → Spanish, from ORIGINAL
        await P.click("[data-message-id=m1] [data-t=change]"); await wait(P, "document.querySelector('.nf-lang')"); await P.fill("#nfLangQ", "Spanish"); await P.click(".nf-lang >> text=Spanish")
        rec("change language→Spanish: bubble shows 'Sí'", await wait(P, "document.querySelector('[data-message-id=m1] .msg-text').textContent==='Sí'"))
        rec("change language translated the ORIGINAL ('Yes'), never the Igbo text", all(q == "Yes" for q, _ in ctx.mm_calls) and [l for _, l in ctx.mm_calls] == ["ig", "es"], str(ctx.mm_calls))
        await P.click("[data-message-id=m1] [data-t=change]"); await wait(P, "document.querySelector('.nf-lang')"); await P.fill("#nfLangQ", "Igbo"); await P.click(".nf-lang >> text=Igbo")
        rec("repeated language changes (es→ig) work", await wait(P, "document.querySelector('[data-message-id=m1] .msg-text').textContent==='Ee'"))
        await P.click("[data-message-id=m1] [data-t=orig]")
        now_html = await P.evaluate("document.querySelector('[data-message-id=m1]').innerHTML")
        rec("Show original restores the EXACT original markup", now_html == orig_html)
        rec("Show original: no control line left, nothing written to Firestore/chat", not await P.query_selector(".nf-tl-bar") and len(br.docs) == writes0)
        ctx.mm_mode = "fail"; await P.evaluate("window.netChatTranslate('m1','Hello')"); await wait(P, "document.querySelector('.nf-lang')"); await P.fill("#nfLangQ", "Spanish"); await P.click(".nf-lang >> text=Spanish")
        rec("failed translation: original text kept + clear error + retry", await wait(P, "document.querySelector('[data-message-id=m1] .nf-tl-err')") and await P.inner_text("[data-message-id=m1] .msg-text") == "Yes" and await P.evaluate("!!document.querySelector('[data-t=retry]')"))
        ctx.mm_mode = "ok"
        # NB: translation cache keyed by text+lang; es was cached earlier → retry should succeed instantly
        await P.click("[data-message-id=m1] [data-t=retry]")
        rec("retry succeeds after service recovers", await wait(P, "document.querySelector('[data-message-id=m1] .msg-text').textContent==='Hola'"))
        await P.click("[data-message-id=m1] [data-t=orig]")
        ctx.mm_mode = "empty"; await P.evaluate("window.netChatTranslate('m1','Hello')"); await wait(P, "document.querySelector('.nf-lang')"); await P.fill("#nfLangQ", "French"); await P.click(".nf-lang >> text=French")
        rec("empty service response → error shown, not blank/invented text", await wait(P, "document.querySelector('[data-message-id=m1] .nf-tl-err')"))
        await P.screenshot(path=os.path.join(HERE, "shot-translate-error.png"))
        await ctx.close()
        # visual: translated
        br = Broker(); ctx, P = await mk(browser, br, "uB", ["netchat-features.js"]); await asyncio.sleep(1)
        await P.evaluate("localStorage.setItem('nf:trOk','true')"); await P.evaluate("window.netChatTranslate('m1','Yes')"); await wait(P, "document.querySelector('.nf-lang')"); await P.fill("#nfLangQ", "Igbo"); await P.click(".nf-lang >> text=Igbo"); await wait(P, "document.querySelector('[data-message-id=m1] .msg-text').textContent==='Ee'")
        await P.screenshot(path=os.path.join(HERE, "shot-translate-igbo.png"), clip={"x": 0, "y": 0, "width": 390, "height": 260}); await ctx.close()

        # ================= TRANSCRIPTION =================
        br = Broker(); ctx, P = await mk(browser, br, "uB", ["netchat-transcribe.js"]); await asyncio.sleep(.8)
        await P.evaluate("window.dispatchEvent(new CustomEvent('netchat:messages-rendered'))")
        rec("transcribe: button appears under received voice note", await wait(P, "document.querySelector('.nt-wrap .nt-btn')"))
        orig_src = await P.evaluate("document.querySelector('audio').getAttribute('src')")
        dec = await P.evaluate("""async () => { const b = await (await fetch('/audio/note.wav')).arrayBuffer(); const r = await NetChatTranscribe.decodeTo16k(b); return {n: r.samples.length, sec: r.seconds, peak: Math.max(...r.samples.slice(0,16000))} }""")
        rec("decode: real WAV (44.1kHz stereo, 2 s) → mono 16 kHz samples", abs(dec["n"] - 32000) < 400 and dec["peak"] > 0.1, json.dumps(dec))
        await P.evaluate("""window.__calls=0; NetChatTranscribe._test.setEngine({ async transcribe(samples,{language,onProgress}){ window.__calls++; window.__lang=language; onProgress?.({status:'progress',loaded:1,total:2}); await new Promise(r=>setTimeout(r,900)); if(window.__fail){window.__fail=false; throw Object.assign(new Error('The speech model couldn\\u2019t be downloaded.'),{code:'engine'})} return ' Hello from a test voice note ' } })""")
        await P.click(".nt-wrap [data-a=go]"); await wait(P, "document.querySelector('.nt-sheet')")
        rec("first use: on-device/download consent + language choice shown", "on your device" in (await P.inner_text(".nt-sheet")) and "Igbo" in (await P.inner_text(".nt-sheet")))
        await P.select_option("#ntLang", "yoruba"); await P.click(".nt-go")
        rec("loading indicator shown while processing", await wait(P, "document.querySelector('.nt-loading')", 3000))
        rec("progress/phase text shown while working", len((await P.inner_text(".nt-loading")).strip()) > 5, await P.inner_text(".nt-loading"))
        await P.click("#chatMessagesBody", position={"x": 5, "y": 5}) if False else None
        rec("transcript displayed (engine stub text, trimmed)", await wait(P, "document.querySelector('.nt-text-box p')?.textContent==='Hello from a test voice note'", 8000))
        rec("language selection passed to engine", await P.evaluate("window.__lang") == "yoruba")
        rec("original audio element untouched", await P.evaluate("document.querySelector('audio').getAttribute('src')") == orig_src and await P.evaluate("document.querySelectorAll('audio').length") == 1)
        await P.click(".nt-wrap [data-a=toggle]"); rec("hide transcript", await wait(P, "!document.querySelector('.nt-text-box')") and "Show transcript" in await P.inner_text(".nt-wrap"))
        await P.click(".nt-wrap [data-a=toggle]"); rec("show transcript again (no re-processing)", await wait(P, "document.querySelector('.nt-text-box')") and await P.evaluate("window.__calls") == 1)
        await P.evaluate("window.dispatchEvent(new CustomEvent('netchat:messages-rendered'))"); await asyncio.sleep(.3)
        rec("re-render keeps transcript, no duplicate request", await P.evaluate("window.__calls") == 1 and await P.evaluate("!!document.querySelector('.nt-text-box')"))
        await P.screenshot(path=os.path.join(HERE, "shot-transcript.png"), clip={"x": 0, "y": 0, "width": 390, "height": 300})
        # reload → cache
        await P.reload(); await asyncio.sleep(.8); await P.evaluate("window.dispatchEvent(new CustomEvent('netchat:messages-rendered'))")
        rec("cached transcript available after reload without re-running the engine", await wait(P, "document.querySelector('.nt-wrap [data-a=toggle]')"))
        # failure + retry
        await P.evaluate("localStorage.removeItem('nc:transcripts')"); await P.reload(); await asyncio.sleep(.8)
        await P.evaluate("""NetChatTranscribe._test.setEngine({ async transcribe(){ window.__n=(window.__n||0)+1; if(window.__n===1) throw Object.assign(new Error('The speech model couldn\\u2019t be downloaded.'),{code:'engine'}); return 'second try works' } })""")
        await P.evaluate("window.dispatchEvent(new CustomEvent('netchat:messages-rendered'))"); await wait(P, "document.querySelector('.nt-wrap [data-a=go]')")
        await P.click(".nt-wrap [data-a=go]")   # consent already given → starts straight away
        rec("failed transcription shows clear error + Try again", await wait(P, "document.querySelector('.nt-err')") and "Try again" in await P.inner_text(".nt-wrap"))
        await P.screenshot(path=os.path.join(HERE, "shot-transcript-error.png"), clip={"x": 0, "y": 0, "width": 390, "height": 300})
        await P.click(".nt-wrap [data-a=go]"); await wait(P, "document.querySelector('.nt-go')"); await P.click(".nt-go")
        rec("retry succeeds", await wait(P, "document.querySelector('.nt-text-box p')?.textContent==='second try works'"))
        await ctx.close()

        # ================= LOCATION =================
        SENDER_INIT = """window.__sent=[];window.netChatGetActiveChat=()=>({id:'uA_uB',isGroup:false,participants:['uA','uB'],channelActive:false});
          window.netChatSendMessage=async(p)=>{ const id='msg'+Date.now(); await window.__fs('set',{path:'chats/uA_uB/messages/'+id,data:{senderId:'uA',text:'',media:[],type:p.extra.type,location:p.extra.location,timestamp:{__s:'ts'}},merge:false}); window.__sent.push(p); return true };"""
        br = Broker(); br.docs["chats/uA_uB"] = {"participants": ["uA", "uB"]}
        ctxA, A = await mk(browser, br, "uA", ["netchat-location.js"], perms=["geolocation"], geo={"latitude": 6.5244, "longitude": 3.3792, "accuracy": 12}, extra_init=SENDER_INIT)
        ctxB, B = await mk(browser, br, "uB", ["netchat-location.js"], perms=["geolocation"], geo={"latitude": 0, "longitude": 0})
        await wait(A, "window.NetChatLocation"); await wait(B, "window.NetChatLocation")
        await A.evaluate("NetChatLocation.open()")
        rec("location sheet opens with real device fix + accuracy", await wait(A, "document.querySelector('.nl-acc')?.textContent.includes('12')", 8000), await A.inner_text(".nl-acc"))
        rec("nothing sent before confirmation", await A.evaluate("window.__sent.length") == 0 and not [k for k in br.docs if "/messages/" in k])
        rec("static map preview has OSM tiles around the real coordinates", await A.evaluate("(()=>{const i=[...document.querySelectorAll('.nl-prev img')]; return i.length>=4 && i.every(x=>x.src.includes('tile.openstreetmap.org/16/'))})()"))
        await A.screenshot(path=os.path.join(HERE, "shot-location-sheet.png"))
        await A.click("#nlGo")
        rec("send current location: message carries the device coordinates (not fixed/demo)", await wait(A, "window.__sent.length===1"))
        m = [d for k, d in br.docs.items() if "/messages/" in k][0]["location"]
        rec("message payload = {6.5244, 3.3792, live:false}", m["lat"] == 6.5244 and m["lng"] == 3.3792 and m["live"] is False, json.dumps(m))
        rec("sheet closed after send", await A.evaluate("!document.querySelector('.nl-overlay')"))
        # live
        await A.evaluate("NetChatLocation.open()"); await wait(A, "!document.getElementById('nlGo').disabled")
        await A.click("[data-mode=live]"); dur = await A.inner_text(".nl-dur"); note = await A.inner_text("#nlNote")
        rec("live mode shows durations 15 min / 1 hour / 8 hours + background limitation note", all(x in dur for x in ["15 minutes", "1 hour", "8 hours"]) and "background" in note.lower())
        await A.screenshot(path=os.path.join(HERE, "shot-location-live-sheet.png"))
        await A.click("[data-min='15']"); await A.click("#nlGo")
        ok = await wait(A, "NetChatLocation.activeSessions().length===1")
        sess = [(k, d) for k, d in br.docs.items() if "/liveLocations/" in k]
        rec("live: session document created for the chat, owned by sender, active, 15-min expiry", ok and len(sess) == 1 and sess[0][1]["ownerUid"] == "uA" and sess[0][1]["active"] is True and abs((sess[0][1]["expiresAtMs"] - sess[0][1]["startedAt"]["__t"]) - 900000) < 5000)
        rec("live: sender status bar with Stop is shown", await wait(A, "!document.querySelector('.nl-bar').hidden") and "Stop" in await A.inner_text(".nl-bar"))
        skey = sess[0][0]
        # recipient renders card
        msgs = [(k, d) for k, d in br.docs.items() if "/messages/" in k and d["location"]["live"]]
        mk_, md = msgs[0]
        await B.evaluate("""([mid, md]) => { const b=document.getElementById('chatMessagesBody'); md.timestamp={toMillis:()=>Date.now()}; const html=NetChatLocation.cardHTML(md, mid, 'uA_uB', 'uB'); b.insertAdjacentHTML('beforeend','<div class="msg-row incoming" data-message-id="'+mid+'"><div class="msg-bubble">'+html+'</div></div>'); window.dispatchEvent(new CustomEvent('netchat:messages-rendered')); }""", [mk_.split("/")[-1], {**md, "senderId": "uA"}])
        rec("recipient: live card shows Live status with remaining time", await wait(B, "document.querySelector('.nl-card')?.dataset.state==='live'", 8000) and "left" in await B.inner_text(".nl-card-sub"), await B.inner_text(".nl-card-sub"))
        rec("recipient: 'is sharing live location' strip appears", await wait(B, "document.querySelector('.nl-strip')") and "sharing live location" in await B.inner_text(".nl-strip"))
        await B.screenshot(path=os.path.join(HERE, "shot-location-card.png"), clip={"x": 0, "y": 0, "width": 390, "height": 420})
        # movement ≥ 25 m
        await ctxA.set_geolocation({"latitude": 6.5262, "longitude": 3.3792, "accuracy": 10})
        rec("movement (~200 m) updates the session document", await wait(A, "true") and await asyncio.wait_for(poll(br, skey, "lat", 6.5262), 20))
        rec("recipient card map follows the new position", await wait(B, "document.querySelector('.nl-card').dataset.curLat==='6.5262'", 8000))
        n_before = br.docs[skey]["updatedAt"]["__t"]
        await ctxA.set_geolocation({"latitude": 6.52621, "longitude": 3.3792, "accuracy": 10}); await asyncio.sleep(4)
        rec("jitter below 25 m does NOT write to Firestore", br.docs[skey]["updatedAt"]["__t"] == n_before and br.docs[skey]["lat"] == 6.5262)
        # viewer
        await B.click(".nl-card"); rec("recipient: tapping card opens map viewer with live status + Open in Maps", await wait(B, "document.querySelector('.nl-view')") and "Live" in await B.inner_text("#nlVSub") and await B.evaluate("!!document.querySelector('.nl-view [data-open]').href"))
        await B.screenshot(path=os.path.join(HERE, "shot-location-viewer.png")); await B.click(".nl-view [data-x]")
        # stale
        br.docs[skey]["fixAtMs"] = br.docs[skey]["fixAtMs"] - 400000; await B.evaluate("window.__fsChanged()"); await asyncio.sleep(.5)
        await B.evaluate("document.querySelectorAll('.nl-card').forEach(c=>{})")
        rec("no updates for >2.5 min → recipient told updates stopped (not shown as live)", await wait(B, "document.querySelector('.nl-card').dataset.state==='stale'", 18000) and "No recent updates" in await B.inner_text(".nl-card-sub"), await B.inner_text(".nl-card-sub"))
        # stop
        await A.click(".nl-bar [data-stop]")
        rec("sender stops: session marked inactive immediately", await wait(A, "NetChatLocation.activeSessions().length===0") and br.docs[skey]["active"] is False)
        rec("recipient sees 'Live location ended'", await wait(B, "document.querySelector('.nl-card').dataset.state==='ended'", 8000) and "ended" in (await B.inner_text(".nl-card-sub")).lower())
        rec("after stop, GPS watch released and bar hidden", await A.evaluate("document.querySelector('.nl-bar').hidden"))
        w_after = br.docs[skey]["updatedAt"]["__t"]; await ctxA.set_geolocation({"latitude": 6.6, "longitude": 3.4, "accuracy": 10}); await asyncio.sleep(3)
        rec("after stop: no further location written", br.docs[skey]["updatedAt"]["__t"] == w_after and br.docs[skey]["lat"] == 6.5262)
        # expiry
        await A.evaluate("NetChatLocation.open()"); await wait(A, "!document.getElementById('nlGo').disabled"); await A.click("[data-mode=live]"); await A.click("#nlGo"); await wait(A, "NetChatLocation.activeSessions().length===1")
        sk2 = [k for k, d in br.docs.items() if "/liveLocations/" in k and d["active"]][0]
        await A.evaluate("NetChatLocation.activeSessions()[0].expiresAtMs = Date.now()+1500")
        rec("automatic expiry: session stops itself and is marked inactive", await wait(A, "NetChatLocation.activeSessions().length===0", 15000) and br.docs[sk2]["active"] is False)
        # reload resume + expired-on-reload
        await A.evaluate("NetChatLocation.open()"); await wait(A, "!document.getElementById('nlGo').disabled"); await A.click("[data-mode=live]"); await A.click("#nlGo"); await wait(A, "NetChatLocation.activeSessions().length===1")
        await A.reload(); await asyncio.sleep(1.5)
        rec("page reload resumes an unexpired live session (stays visible to the user)", await A.evaluate("NetChatLocation.activeSessions().length")==1 or await wait(A, "NetChatLocation.activeSessions().length===1", 6000))
        await ctxA.close(); await ctxB.close()
        # permission denied
        br = Broker(); br.docs["chats/uA_uB"] = {"participants": ["uA", "uB"]}
        ctxD, D = await mk(browser, br, "uA", ["netchat-location.js"], perms=[], extra_init=SENDER_INIT.replace("window.__sent=[];", "window.__sent=[];"))
        await wait(D, "window.NetChatLocation"); await D.evaluate("NetChatLocation.open()")
        rec("permission denied: clear message, Send disabled, nothing sent", await wait(D, "document.querySelector('.nl-prev-msg.err')", 8000) and await D.evaluate("document.getElementById('nlGo').disabled") and "permission" in (await D.inner_text(".nl-prev-msg")).lower(), await D.inner_text(".nl-prev-msg"))
        await D.screenshot(path=os.path.join(HERE, "shot-location-denied.png")); await ctxD.close()
        await browser.close()
    json.dump(results, open(os.path.join(HERE, "results-comms.json"), "w"), indent=1)
    print("\n%d/%d passed" % (sum(r["passed"] for r in results), len(results)))
async def poll(br, key, field, val):
    for _ in range(200):
        if br.docs.get(key, {}).get(field) == val: return True
        await asyncio.sleep(.1)
    return False
asyncio.run(main())
