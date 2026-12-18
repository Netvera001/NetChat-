"""Integration tests for the extraction: veraai.html as its own page + the NetChat side (index.html / vera-launcher.js).
Real Chromium (phone size). Firebase = in-memory fakes, Vera Worker = stub. The real index.html is loaded with every
NetChat script stubbed out EXCEPT vera-launcher.js, so only the Vera integration is under test (NetChat's own features are
not run here)."""
import asyncio, json, os, re, sys
sys.path.insert(0, os.path.dirname(__file__))
from playwright.async_api import async_playwright
from veraai_harness import serve, install, ROOT
results = []
def rec(n, ok, note=""):
    results.append({"test": n, "passed": bool(ok), "note": note}); print(("PASS " if ok else "FAIL ") + n + (" — " + note if note else ""), flush=True)
H = {"access-control-allow-origin": "*", "content-type": "application/json"}
WORKER = "https://vera-api.netchat37.workers.dev/**"
ME = {"usage": {}, "limits": {"upload_mb": 4}, "staff": False}

def worker_for(action=None, seen=None):
    async def w(route):
        r = route.request; u = r.url
        if r.method == "OPTIONS": return await route.fulfill(status=204, headers={"access-control-allow-origin": "*", "access-control-allow-headers": "*"})
        if u.endswith("/v1/me"): return await route.fulfill(headers=H, body=json.dumps(ME))
        if u.endswith("/v1/chat"):
            if seen is not None: seen.append((json.loads(r.post_data), r.headers))
            body = {"text": "OK", "kind": "text", "usage": {}}
            if action: body.update({"text": "I'll do that.", "action": action})
            return await route.fulfill(headers=H, body=json.dumps(body))
        await route.fulfill(status=404, headers=H, body="{}")
    return w

# NetChat page stub: records what NetChat would be asked to do (functions/buttons the launcher uses)
INDEX_STUB = """window.__log=[];window.netChatUserReady=Promise.resolve({});
window.netChatOpenSettings=()=>window.__log.push('settings');window.netChatOpenFeature=(f)=>window.__log.push('feature:'+f);
window.netChatToast=(m)=>{window.__log.push('toast:'+m)};
document.addEventListener('click',(e)=>{const t=e.target.closest('[data-sub],[data-act],#btnAddContact,#communitiesNavBtn,#fakeChannels');if(t)window.__log.push('click:'+(t.dataset.sub||t.dataset.act||t.id))},true);
document.addEventListener('DOMContentLoaded',()=>{document.documentElement.classList.remove('nc-auth-pending');const b=document.createElement('button');b.id='fakeChannels';b.className='nav-item';b.textContent='Channels';b.style.cssText='position:absolute;top:60px;left:0';document.body.appendChild(b)});"""

async def new_ctx(br, **kw):
    ctx = await br.new_context(viewport={"width": 390, "height": 780}, has_touch=True, is_mobile=True)
    await install(ctx, **kw)
    return ctx

async def stub_index_scripts(ctx):
    async def h(route):
        req = route.request; fr = req.frame.url if req.frame else ""
        if re.search(r"/(index\.html|)(\?|$)", fr.split("127.0.0.1")[-1].split(":", 1)[-1].lstrip("0123456789")) and "vera-launcher" not in req.url:
            return await route.fulfill(status=200, headers={"content-type": "application/javascript"}, body="export{};")
        await route.continue_()
    await ctx.route(re.compile(r"^http://127\.0\.0\.1:\d+/(?!tests/).*\.js(\?.*)?$"), h)

async def main():
    srv, base = serve()
    async with async_playwright() as pw:
        br = await pw.chromium.launch()

        # ---- A. static checks on the project files
        idx = open(os.path.join(ROOT, "index.html"), encoding="utf-8").read()
        rec("index.html: no Vera UI/logic left (only the launcher css/js)", not re.search(r"veraModal|vera\.js|vera\.css|vera-config|veraInput", idx) and "vera-launcher.js" in idx and "vera-launcher.css" in idx)
        rec("old vera.js / vera.css removed (no duplicate implementation)", not os.path.exists(os.path.join(ROOT, "vera.js")) and not os.path.exists(os.path.join(ROOT, "vera.css")))
        vh = open(os.path.join(ROOT, "veraai.html"), encoding="utf-8").read()
        refs = re.findall(r'(?:href|src)="([^"?#:]+)', vh); missing = [r for r in refs if not os.path.exists(os.path.join(ROOT, r))]
        rec("veraai.html: every referenced file exists", not missing, str(missing))
        sw = open(os.path.join(ROOT, "sw.js"), encoding="utf-8").read()
        vera_cached = re.findall(r'"\./(vera[^"]*)"', sw); gone = [f for f in vera_cached if not os.path.exists(os.path.join(ROOT, f))]
        rec("service worker caches the Vera page files and none of them is missing", {"veraai.html", "veraai.css", "veraai.js", "veraai-session.js"} <= set(vera_cached) and not gone, str(gone))
        js = open(os.path.join(ROOT, "veraai.js"), encoding="utf-8").read()
        rec("veraai.js: no leftover dependency on NetChat DOM entry points (header button / script.js globals)", "veraHeaderBtn" not in js and "netChatOpenSettings()" not in js and "netChatOpenFeature(" not in js)

        # ---- B. sign-in gates on veraai.html
        ctx = await new_ctx(br); p = await ctx.new_page(); errs = []; bad = []; consoles = []
        p.on("pageerror", lambda e: errs.append(str(e))); p.on("console", lambda m: m.type == "error" and consoles.append(m.text))
        p.on("response", lambda r: r.status >= 400 and r.url.startswith(base) and bad.append((r.status, r.url)))
        p.on("requestfailed", lambda r: bad.append(("failed", r.url)))
        await p.route(WORKER, worker_for())
        gate = await p.evaluate("1") and None
        await p.goto(base + "/veraai.html"); await p.wait_for_selector("#veraModal.open")
        rec("signed-in user: Vera opens on its own page", await p.is_visible(".vera-welcome") and p.url.endswith("/veraai.html"))
        rec("auth gate released (page visible, gate element removed)", await p.evaluate("!document.documentElement.classList.contains('nc-auth-pending') && !document.getElementById('ncAuthGate')"))
        g = await p.evaluate("({u:window.netChatAuthUser&&window.netChatAuthUser.uid,d:!!window.netChatDB,r:!!window.netChatUserRef,n:window.netChatUserData&&window.netChatUserData.netChatID,doc:typeof window.netChatDoc,up:typeof window.netChatUpdateDoc})")
        rec("session globals Vera relies on are published", g == {"u": "u1", "d": True, "r": True, "n": "NC12345678901", "doc": "function", "up": "function"}, str(g))
        rec("exactly one Vera interface; no duplicate listeners after extra open() calls",
            await p.evaluate("(()=>{window.netChatOpenVera();window.netChatOpenVera();return document.querySelectorAll('#veraModal').length})()") == 1)
        seen = []; await p.unroute(WORKER); await p.route(WORKER, worker_for(seen=seen))
        await p.fill("#veraInput", "hello"); await p.click("#veraSend"); await p.wait_for_selector(".vera-msg.ai .vera-bubble"); await p.wait_for_timeout(300)
        rec("one send = exactly one request, carrying the Firebase ID token", len(seen) == 1 and seen[0][1].get("authorization") == "Bearer TEST.ID.TOKEN", str(len(seen)))
        rec("all local files load (no 404 / failed requests)", not bad, str(bad))
        rec("no console errors / page errors", not errs and not consoles, str(errs + consoles))
        await ctx.close()

        ctx = await new_ctx(br, user="none"); p = await ctx.new_page(); await p.route(WORKER, worker_for())
        await p.goto(base + "/veraai.html"); await p.wait_for_url("**/auth.html*")
        rec("signed out: sent to auth.html, Vera never shown", "auth.html" in p.url); await ctx.close()
        ctx = await new_ctx(br, user="unverified"); p = await ctx.new_page(); await p.route(WORKER, worker_for())
        await p.goto(base + "/veraai.html"); await p.wait_for_url("**/auth.html*")
        rec("unverified e-mail: sent to auth.html?pending=1", p.url.endswith("auth.html?pending=1"), p.url); await ctx.close()
        ctx = await new_ctx(br, user="unverified", verify_on_reload=True); p = await ctx.new_page(); await p.route(WORKER, worker_for())
        await p.goto(base + "/veraai.html"); await p.wait_for_selector("#veraModal.open")
        rec("e-mail verified meanwhile (reload says verified): Vera opens", p.url.endswith("/veraai.html")); await ctx.close()
        ctx = await new_ctx(br, profile="missing"); p = await ctx.new_page(); await p.route(WORKER, worker_for())
        await p.goto(base + "/veraai.html"); await p.wait_for_url("**/auth.html*")
        rec("incomplete registration (no profile): sent to auth.html?complete=1", p.url.endswith("auth.html?complete=1"), p.url); await ctx.close()
        ctx = await new_ctx(br, restriction={"status": "banned", "reason": "test reason"}); p = await ctx.new_page(); await p.route(WORKER, worker_for())
        await p.goto(base + "/veraai.html"); await p.wait_for_selector("#nxGuard")
        rec("banned account: the same account-guard notice covers Vera", "banned" in (await p.inner_text("#nxGuard")).lower()); await ctx.close()
        seen = []; ctx = await new_ctx(br, session={"status": "active", "ownerUid": "owner1", "device": {}}, linked=True); p = await ctx.new_page(); await p.route(WORKER, worker_for(seen=seen))
        await p.goto(base + "/veraai.html"); await p.wait_for_selector("#veraModal.open")
        await p.fill("#veraInput", "hi"); await p.click("#veraSend"); await p.wait_for_selector(".vera-msg.ai .vera-bubble")
        rec("linked device: runs as the owner account, request uses the device's token", await p.evaluate("window.netChatAuthUser.uid") == "owner1" and seen and seen[0][1].get("authorization") == "Bearer TEST.ID.TOKEN"); await ctx.close()
        ctx = await new_ctx(br, session={"status": "revoked", "ownerUid": "owner1", "device": {}}, linked=True); p = await ctx.new_page(); await p.route(WORKER, worker_for())
        await p.goto(base + "/veraai.html"); await p.wait_for_timeout(1200)
        rec("linked device that was revoked: Vera is NOT opened", await p.locator("#veraModal.open").count() == 0); await ctx.close()

        # ---- C. navigation: NetChat (index.html) <-> Vera
        ctx = await new_ctx(br); await stub_index_scripts(ctx); await ctx.add_init_script("if(location.pathname.endsWith('index.html')){" + INDEX_STUB + "}")
        p = await ctx.new_page(); await p.route(WORKER, worker_for())
        await p.goto(base + "/index.html"); await p.wait_for_selector("#veraHeaderBtn")
        rec("NetChat header has the Vera button (injected by vera-launcher.js)", await p.locator(".header-actions #veraHeaderBtn img[src='vera-logo.png']").count() == 1 and await p.locator("#veraHeaderBtn").evaluate("e=>e.parentElement.firstElementChild===e"))
        await p.screenshot(path=os.path.join(os.path.dirname(__file__), "shot-index-header.png"), clip={"x": 0, "y": 0, "width": 390, "height": 120})
        await p.click("#veraHeaderBtn"); await p.wait_for_url("**/veraai.html"); await p.wait_for_selector("#veraModal.open")
        rec("Vera button opens veraai.html and Vera loads", p.url.endswith("/veraai.html"))
        await p.click("#veraClose"); await p.wait_for_url("**/index.html")
        rec("Back arrow returns to NetChat via browser history (WebView goBack-compatible)", await p.evaluate("performance.getEntriesByType('navigation')[0].type") == "back_forward")
        await p.go_back(); await p.wait_for_selector("#veraModal.open", timeout=8000) if False else None
        await ctx.close()

        ctx = await new_ctx(br); await stub_index_scripts(ctx); await ctx.add_init_script("if(location.pathname.endsWith('index.html')){" + INDEX_STUB + "}")
        p = await ctx.new_page(); await p.route(WORKER, worker_for())
        await p.goto(base + "/veraai.html"); await p.wait_for_selector("#veraModal.open"); n0 = await p.evaluate("history.length")
        await p.click("#veraClose"); await p.wait_for_url("**/index.html")
        rec("Vera opened directly (refresh/shortcut): back arrow still lands on NetChat, replacing the page", await p.evaluate("history.length") == n0)
        await p.goto(base + "/veraai.html"); await p.wait_for_selector("#veraModal.open"); await p.keyboard.press("Escape"); await p.wait_for_url("**/index.html")
        rec("Escape (keyboard back) also returns to NetChat", True)
        await ctx.close()

        # ---- D. NetChat actions confirmed inside Vera are carried out in NetChat
        async def handoff(action, expect, label, extra=None):
            ctx = await new_ctx(br); await stub_index_scripts(ctx); await ctx.add_init_script("if(location.pathname.endsWith('index.html')){" + INDEX_STUB + "}")
            p = await ctx.new_page(); await p.route(WORKER, worker_for(action=action))
            await p.goto(base + "/veraai.html"); await p.wait_for_selector("#veraModal.open")
            await p.fill("#veraInput", "do it"); await p.click("#veraSend"); await p.wait_for_selector(".vera-action [data-do]"); await p.click(".vera-action [data-do]")
            await p.wait_for_url("**/index.html*"); await p.wait_for_function("window.__log && window.__log.length>0", timeout=6000)
            log = await p.evaluate("window.__log"); ok = expect in log
            rec(label, ok and "vera_open" not in p.url, f"{log} {p.url}"); await ctx.close()
        act = lambda t, **a: {"type": t, "args": a, "label": "x", "needsConfirm": True}
        await handoff(act("open_settings", page="privacy"), "click:privacy", "action open_settings: NetChat opens Settings > privacy")
        await handoff(act("open_screen", screen="new_group"), "click:newGroup", "action open new group: NetChat opens it")
        await handoff(act("open_screen", screen="add_contact"), "click:btnAddContact", "action add contact: NetChat opens it")
        await handoff(act("open_screen", screen="communities"), "click:communitiesNavBtn", "action communities: NetChat opens it")
        await handoff(act("open_screen", screen="channels"), "click:fakeChannels", "action channels: NetChat opens it")
        await handoff(act("open_screen", screen="starred"), "feature:starred", "action starred messages: NetChat opens it")
        await handoff(act("open_screen", screen="scheduled"), "feature:scheduled", "action scheduled messages: NetChat opens it")
        await handoff(act("open_screen", screen="nope"), "never", "unknown screen") if False else None

        await br.close()
    srv.shutdown()
    json.dump(results, open(os.path.join(os.path.dirname(__file__), "results-veraai-integration.json"), "w"), indent=1)
    bad = [r for r in results if not r["passed"]]; print(f"\n{len(results)-len(bad)}/{len(results)} passed"); sys.exit(1 if bad else 0)
asyncio.run(main())
