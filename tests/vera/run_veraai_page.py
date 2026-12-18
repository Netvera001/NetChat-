"""Real-Chromium UI tests for Vera AI as its OWN PAGE (veraai.html) at phone size (390x780).
Same checks as the original suite (run_vera_ui.py), now through the real veraai.html + veraai-session.js with Firebase faked.
The Cloudflare Worker is STUBBED (page.route): these prove the interface behaviour, not real AI answers."""
import asyncio, json, os, io, zipfile, base64, sys
sys.path.insert(0, os.path.dirname(__file__))
from veraai_harness import serve as hserve, install
from playwright.async_api import async_playwright
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
results = []
def rec(n, ok, note=""):
    results.append({"test": n, "passed": bool(ok), "note": note}); print(("PASS " if ok else "FAIL ") + n + (" — " + note if note else ""), flush=True)
def serve():
    return hserve()
def docx_bytes():
    b = io.BytesIO()
    with zipfile.ZipFile(b, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("word/document.xml", '<w:document><w:body><w:p><w:r><w:t>Photosynthesis notes</w:t></w:r></w:p><w:p><w:r><w:t>Plants use light &amp; water</w:t></w:r></w:p></w:body></w:document>')
        z.writestr("[Content_Types].xml", "<x/>")
    return b.getvalue()
def png_bytes():
    import zlib, struct
    w = h = 8
    raw = b"".join(b"\x00" + b"".join(bytes([(x * 30) % 256, (y * 30) % 256, 180]) for x in range(w)) for y in range(h))
    def ch(t, d): return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    return b"\x89PNG\r\n\x1a\n" + ch(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + ch(b"IDAT", zlib.compress(raw)) + ch(b"IEND", b"")

async def main():
    srv, base = serve()
    async with async_playwright() as pw:
        br = await pw.chromium.launch()
        async def mk(api="ok", staff=False, mode="ok"):
            ctx = await br.new_context(viewport={"width": 390, "height": 780}, has_touch=True, is_mobile=True, permissions=[])
            await install(ctx); page = await ctx.new_page(); errs = []; reqs = []
            page.on("pageerror", lambda e: errs.append(str(e)))
            state = {"mode": mode, "n": 0}
            async def worker(route):
                r = route.request; u = r.url
                if r.method == "OPTIONS": return await route.fulfill(status=204, headers={"access-control-allow-origin": "*", "access-control-allow-headers": "*"})
                H = {"access-control-allow-origin": "*", "content-type": "application/json"}
                usage = {k: {"day": 1, "month": 1} for k in ["chat","reasoning","research","document","code","image","video","voice"]}
                limits = {"chat":{"day":40,"month":600},"reasoning":{"day":10,"month":150},"research":{"day":8,"month":100},"document":{"day":6,"month":80},"code":{"day":10,"month":150},"image":{"day":5,"month":60},"video":{"day":0,"month":0},"voice":{"day":0,"month":0},"upload_mb":4,"per_minute":12}
                if u.endswith("/v1/me"): return await route.fulfill(headers=H, body=json.dumps({"usage": usage, "limits": limits, "staff": staff}))
                if u.endswith("/v1/admin/state"): return await route.fulfill(headers=H, body=json.dumps({"providers":[{"id":"gemini","label":"Google Gemini","cost":"free-tier","configured":True,"enabled":True,"cooldownUntil":0,"ok":3,"fail":1,"lastError":"gemini HTTP 429"},{"id":"openai","label":"OpenAI","cost":"paid","configured":True,"enabled":False,"cooldownUntil":0,"ok":0,"fail":0,"lastError":""},{"id":"groq","label":"Groq","cost":"free-tier","configured":False,"enabled":True,"cooldownUntil":0,"ok":0,"fail":0,"lastError":""}],"order":[],"limits":limits,"flags":{"killAll":False,"killImage":False,"killResearch":False},"errors":[{"at":1,"provider":"gemini","message":"gemini HTTP 429: quota"}],"kb":{"built":"2026","entries":65}}))
                if u.endswith("/v1/admin/config"): reqs.append(("cfg", json.loads(r.post_data))); return await route.fulfill(headers=H, body='{"ok":true}')
                if u.endswith("/v1/chat"):
                    body = json.loads(r.post_data); reqs.append(("chat", body, r.headers)); state["n"] += 1; m = state["mode"]
                    if m == "limit": return await route.fulfill(status=429, headers=H, body=json.dumps({"error":"You've used today's chat allowance. It resets Thu, 17 Dec 2026 00:00:00 UTC.","code":"limit","usage":usage}))
                    if m == "fail_then_ok" and state["n"] == 1: return await route.fulfill(status=503, headers=H, body=json.dumps({"error":"I couldn't get an answer from the AI services right now. Please try again shortly."}))
                    if m == "image": return await route.fulfill(headers=H, body=json.dumps({"text":"Here's your image.","kind":"image","image":"data:image/png;base64,"+base64.b64encode(png_bytes()).decode(),"usage":usage}))
                    if m == "action": return await route.fulfill(headers=H, body=json.dumps({"text":"I'll prepare that change for you.","kind":"text","action":{"type":"set_privacy","args":{"key":"typing","value":False},"label":"x","needsConfirm":True},"usage":usage}))
                    if m == "xss": return await route.fulfill(headers=H, body=json.dumps({"text":"<img src=x onerror=window.__pwned=1> <script>window.__pwned=1</script> [link](javascript:alert(1))","kind":"text","usage":usage}))
                    if m == "research": return await route.fulfill(headers=H, body=json.dumps({"text":"Solar output rose [1]. Costs fell [2].\n\n- point one\n- point two\n\n```python\nprint(1+1)\n```","kind":"text","sources":[{"n":1,"title":"Solar panel","url":"https://en.wikipedia.org/wiki/Solar_panel"},{"n":2,"title":"Cost trends","url":"https://example.org/c"}],"notes":["Live web search is not configured, so only encyclopedia sources were used."],"usage":usage}))
                    return await route.fulfill(headers=H, body=json.dumps({"text":"Photosynthesis is how plants make food.","kind":"text","usage":usage}))
                await route.fulfill(status=404, headers=H, body="{}")
            await page.route("https://vera-api.netchat37.workers.dev/**", worker)
            if api == "none": await page.route("**/vera-config.js*", lambda r: r.fulfill(status=200, headers={"content-type": "application/javascript"}, body='window.NETCHAT_VERA_API_URL="PASTE_YOUR_CLOUDFLARE_WORKER_URL_HERE";'))
            await page.goto(base + "/veraai.html"); await page.wait_for_selector("#veraModal.open")
            return ctx, page, errs, reqs
        ov = "document.documentElement.scrollWidth <= window.innerWidth + 1"
        async def openv(p): await p.wait_for_selector("#veraModal.open")
        async def say(p, t): await p.fill("#veraInput", t); await p.click("#veraSend")

        # 1 open + layout
        ctx, p, errs, reqs = await mk()
        await openv(p)
        rec("opens full-screen with welcome + 6 starters", await p.locator(".vera-starter").count() == 6 and await p.is_visible(".vera-welcome"))
        box = await p.locator(".vera-shell").bounding_box(); rec("fills the phone screen, no sideways scroll", box["width"] >= 388 and box["height"] >= 770 and await p.evaluate(ov), str(box))
        await p.screenshot(path=os.path.join(os.path.dirname(__file__), "shot-veraai-welcome.png"))
        rec("send disabled when empty", await p.is_disabled("#veraSend"))
        await say(p, "What is photosynthesis?")
        await p.wait_for_selector(".vera-msg.ai .vera-bubble")
        c = [r for r in reqs if r[0] == "chat"][0]
        rec("request carries Firebase ID token, no uid/role from client", c[2].get("authorization") == "Bearer TEST.ID.TOKEN" and "uid" not in c[1] and "role" not in c[1])
        rec("answer rendered + follow-up chips", "Photosynthesis" in await p.inner_text(".vera-msg.ai .vera-bubble") and await p.locator(".vera-follow button").count() >= 1)
        rec("no JS errors in basic flow", not errs, str(errs))
        # persistence
        await p.reload(); await openv(p)
        rec("conversation survives reload (device storage)", "Photosynthesis" in await p.inner_text("#veraBody"))
        await ctx.close()

        # 2 research: citations/sources/markdown
        ctx, p, errs, reqs = await mk(mode="research"); await openv(p); await say(p, "research solar with sources")
        await p.wait_for_selector(".vera-sources")
        rec("research: cite chips + source links (only returned sources)", await p.locator(".vera-cite").count() == 2 and await p.locator(".vera-sources a").count() == 2 and "not configured" in await p.inner_text(".vera-note"))
        rec("markdown list + code block rendered", await p.locator(".vera-bubble li").count() == 2 and await p.locator(".vera-code").count() == 1 and await p.locator("[data-run]").count() == 1)
        await p.screenshot(path=os.path.join(os.path.dirname(__file__), "shot-veraai-research.png"))
        await ctx.close()

        # 3 XSS safety
        ctx, p, errs, reqs = await mk(mode="xss"); await openv(p); await say(p, "hi"); await p.wait_for_selector(".vera-msg.ai .vera-bubble")
        rec("XSS: HTML in AI reply is shown as text, not executed", await p.evaluate("!window.__pwned") and await p.locator(".vera-bubble img").count() == 0 and await p.locator(".vera-bubble a[href^='javascript']").count() == 0)
        await ctx.close()

        # 4 limit + error + retry
        ctx, p, errs, reqs = await mk(mode="limit"); await openv(p); await say(p, "hello"); await p.wait_for_selector(".vera-msg.ai .vera-bubble")
        t = await p.inner_text(".vera-msg.ai .vera-bubble"); rec("limit: tells user when allowance resets (not an error style)", "resets" in t and await p.locator(".vera-bubble.err").count() == 0)
        await ctx.close()
        ctx, p, errs, reqs = await mk(mode="fail_then_ok"); await openv(p); await say(p, "hello"); await p.wait_for_selector(".vera-bubble.err")
        rec("server failure shows error + Try again", await p.is_visible(".vera-acts .retry"))
        await p.click(".vera-acts .retry"); await p.wait_for_function("document.querySelectorAll('.vera-msg.ai .vera-bubble:not(.err)').length>=1")
        rec("retry succeeds and removes the error bubble", await p.locator(".vera-bubble.err").count() == 0 and len([r for r in reqs if r[0]=='chat']) == 2)
        await ctx.close()

        # 5 attachments
        ctx, p, errs, reqs = await mk(); await openv(p)
        await p.set_input_files("#veraFile", files=[{"name": "notes.txt", "mimeType": "text/plain", "buffer": b"Mitochondria is the powerhouse of the cell."}])
        await p.wait_for_selector(".vera-att:not([hidden])"); rec("txt attachment chip shown", "notes.txt" in await p.inner_text("#veraAtt"))
        await p.click("#veraSend"); await p.wait_for_selector(".vera-msg.ai .vera-bubble")
        a = [r for r in reqs if r[0] == "chat"][0][1]["attachment"]; rec("txt sent as extracted text", "Mitochondria" in a.get("text", "") and "data" not in a)
        await p.set_input_files("#veraFile", files=[{"name": "essay.docx", "mimeType": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "buffer": docx_bytes()}])
        await p.wait_for_selector(".vera-att:not([hidden])"); await p.click("#veraSend"); await p.wait_for_function("document.querySelectorAll('.vera-msg.ai .vera-bubble').length>=2")
        a = [r for r in reqs if r[0] == "chat"][1][1]["attachment"]; rec("docx text extracted in the browser (Photosynthesis notes / Plants use light & water)", "Photosynthesis notes" in a.get("text", "") and "light & water" in a["text"], a.get("text", "")[:80])
        await p.set_input_files("#veraFile", files=[{"name": "page1.png", "mimeType": "image/png", "buffer": png_bytes()}])
        await p.wait_for_selector(".vera-att img"); await p.click("#veraSend"); await p.wait_for_function("document.querySelectorAll('.vera-msg.ai .vera-bubble').length>=3")
        a = [r for r in reqs if r[0] == "chat"][2][1]["attachment"]; rec("photo downscaled to JPEG base64 and sent", a["mimeType"] == "image/jpeg" and len(a["data"]) > 50 and await p.locator(".vera-thumb").count() == 1)
        await p.set_input_files("#veraFile", files=[{"name": "virus.exe", "mimeType": "application/octet-stream", "buffer": b"MZ"}])
        await p.wait_for_selector(".vera-sys"); rec("unsupported file rejected with explanation", "can read" in await p.inner_text(".vera-sys >> nth=-1"))
        await ctx.close()

        # 6 generated image
        ctx, p, errs, reqs = await mk(mode="image"); await openv(p); await say(p, "generate an image of a cat"); await p.wait_for_selector(".vera-gen img")
        rec("generated image displayed with Save button", await p.is_visible(".vera-gen [data-dl]") and await p.evaluate("document.querySelector('.vera-gen img').naturalWidth>0"))
        await ctx.close()

        # 7 actions: confirm / cancel / failure
        ctx, p, errs, reqs = await mk(mode="action"); await openv(p); await say(p, "turn off my typing indicator"); await p.wait_for_selector(".vera-action")
        rec("action shows a confirmation card and has NOT changed anything yet", "Turn Typing indicator off" in await p.inner_text(".vera-action") and await p.evaluate("window.__updates.length===0"))
        await p.click(".vera-action [data-no]"); rec("cancel: nothing changed", await p.evaluate("window.__updates.length===0") and "Nothing was changed" in await p.inner_text("#veraBody"))
        await say(p, "turn off typing again"); await p.wait_for_selector(".vera-action [data-do]")
        await p.click(".vera-action [data-do]")
        early = "It's saved" in await p.inner_text("#veraBody")
        await p.wait_for_function("window.__updates.length===1")
        rec("confirm: writes privacy.typing=false to Firestore via the user's own doc", await p.evaluate("JSON.stringify(window.__updates[0].data)") == '{"privacy.typing":false}')
        await p.wait_for_function("document.body.innerText.includes(\"It's saved\")"); rec("success claimed only AFTER backend resolved", early is False)
        await p.evaluate("window.__failUpdate=true"); await say(p, "turn off typing a third time"); await p.wait_for_selector(".vera-action [data-do]"); await p.click(".vera-action [data-do]")
        await p.wait_for_function("document.body.innerText.includes('Nothing was changed.') && document.body.innerText.includes(\"couldn't do that\")")
        rec("failed write: honest failure, no success claim", (await p.inner_text("#veraBody")).count("It's saved") == 1)
        await ctx.close()

        # 8 history / settings / staff
        ctx, p, errs, reqs = await mk(); await openv(p); await say(p, "first topic"); await p.wait_for_selector(".vera-msg.ai")
        await p.click("#veraNew"); rec("new chat clears the view", await p.is_visible(".vera-welcome"))
        await say(p, "second topic"); await p.wait_for_selector(".vera-msg.ai"); await p.click("#veraHist")
        rec("history lists both conversations", await p.locator(".vera-conv").count() == 2)
        await p.locator(".vera-conv-open").nth(1).click(); rec("opening an old conversation restores it", "first topic" in await p.inner_text("#veraBody"))
        await p.click("#veraHist"); p.once("dialog", lambda d: asyncio.ensure_future(d.accept())); await p.locator("[data-del]").first.click(); await p.wait_for_timeout(200)
        rec("delete removes a conversation", await p.locator(".vera-conv").count() == 1)
        await p.click("#veraHistory [data-back]"); await p.click("#veraMore"); await p.wait_for_selector(".vera-meter")
        rec("settings: usage meters per feature with 'Not available yet' for video", await p.locator(".vera-meter").count() == 8 and "Not available yet" in await p.inner_text(".vera-usage"))
        rec("settings: no staff section for ordinary users", await p.locator("#vsAdmin").count() == 0)
        await p.screenshot(path=os.path.join(os.path.dirname(__file__), "shot-veraai-settings.png"))
        await ctx.close()
        ctx, p, errs, reqs = await mk(staff=True); await openv(p); await p.click("#veraMore"); await p.wait_for_selector("#vsAdmin"); await p.click("#vsAdmin"); await p.wait_for_selector("#admSave")
        rec("staff panel: providers, paid-off flag, limits and errors shown", "Paid — off unless you enable it" in await p.inner_text("#veraAdmin") and await p.locator("[data-lim]").count() == 16 and "quota" in await p.inner_text("#veraAdmin"))
        await p.click("[data-prov='openai']"); await p.click("#admSave"); await p.wait_for_function("document.querySelector('#admMsg').textContent==='Saved.'")
        cfg = [r for r in reqs if r[0] == "cfg"][0][1]; rec("staff panel saves config (paid provider opt-in sent explicitly)", cfg["providers"]["enabledPaid"] == ["openai"] and cfg["limits"]["chat"]["day"] == 40)
        await p.screenshot(path=os.path.join(os.path.dirname(__file__), "shot-veraai-admin.png"))
        await ctx.close()

        # 9 not configured / offline / voice
        ctx, p, errs, reqs = await mk(api="none"); await openv(p)
        rec("unconfigured backend: clear banner, sending explains setup, no fake reply", "isn't connected" in await p.inner_text("#veraBanner"))
        await say(p, "hello"); await p.wait_for_selector(".vera-msg.ai"); rec("no request made when unconfigured", len([r for r in reqs if r[0]=="chat"]) == 0 and "Cloudflare" in await p.inner_text(".vera-msg.ai"))
        await ctx.close()
        ctx, p, errs, reqs = await mk(); await openv(p)
        await ctx.set_offline(True); await say(p, "hi offline"); await p.wait_for_selector(".vera-msg.ai"); rec("offline: honest message", "offline" in (await p.inner_text(".vera-msg.ai")).lower()); await ctx.set_offline(False)
        await p.click("#veraMic"); rec("mic without speech support: guides user instead of failing silently", any("microphone on your keyboard" in t for t in await p.evaluate("window.__toasts")) or await p.evaluate("!!(window.SpeechRecognition||window.webkitSpeechRecognition)"))
        await ctx.close()

        # 10 Esc/back, desktop width
        ctx = await br.new_context(viewport={"width": 1280, "height": 800}); p = await ctx.new_page(); await install(ctx); await p.route("https://vera-api.netchat37.workers.dev/**", lambda r: r.fulfill(status=200, headers={"access-control-allow-origin": "*", "content-type": "application/json"}, body='{"usage":{},"limits":{"upload_mb":4},"staff":false}'))
        await p.goto(base + "/veraai.html"); await p.wait_for_selector("#veraModal.open")
        w = (await p.locator(".vera-shell").bounding_box())["width"]; rec("desktop: centered column (<=640px)", w <= 641, str(w)); await p.keyboard.press("Escape")
        await p.wait_for_url("**/index.html"); rec("Escape leaves Vera and returns to NetChat (index.html)", p.url.endswith("/index.html")); await ctx.close()
        await br.close()
    srv.shutdown()
    json.dump(results, open(os.path.join(os.path.dirname(__file__), "results-veraai-page.json"), "w"), indent=1)
    bad = [r for r in results if not r["passed"]]; print(f"\n{len(results)-len(bad)}/{len(results)} passed"); sys.exit(1 if bad else 0)
asyncio.run(main())
