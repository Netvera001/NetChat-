"""20-person limit: real Worker + real LiveKit server, 21 lightweight SDK connections (audio only) from ONE page.
Checks the server side, NOT 20 real phones."""
import asyncio, base64, json
from playwright.async_api import async_playwright
from run_group import serve, br, SDK
async def main():
    srv = await asyncio.start_server(serve, "127.0.0.1", 8788)
    ids = [f"u{i:02d}" for i in range(1, 22)]
    br.docs["chats/big"] = {"participants": ids}
    br.docs["calls/lim"] = {"kind": "group", "createdBy": "u01", "participants": ids, "status": "connected", "offer": {"conversationId": "big"}}
    async with async_playwright() as pw:
        b = await pw.chromium.launch(args=["--disable-features=LocalNetworkAccessChecks"]); p = await b.new_page()
        async def route(r):
            if r.request.url == "http://localhost/": return await r.fulfill(body="<html></html>", content_type="text/html")
            await r.continue_()
        await p.route("**/*", route); await p.goto("http://localhost/"); await p.add_script_tag(path=SDK)
        toks = ["x." + base64.urlsafe_b64encode(json.dumps({"sub": u, "aud": "example-48a2b"}).encode()).decode().rstrip("=") + ".x" for u in ids]
        out = await p.evaluate("""async (toks) => {
          const ask = async t => { const r = await fetch('http://127.0.0.1:8787/token', {method:'POST', headers:{Authorization:'Bearer '+t,'Content-Type':'application/json'}, body: JSON.stringify({callId:'lim'})}); return {status:r.status, ...await r.json()}; };
          const early = await ask(toks[20]);             // pass obtained before the room filled up
          const rooms = [];
          for (let i = 0; i < 20; i++) { const a = await ask(toks[i]); const room = new LivekitClient.Room(); await room.connect(a.url, a.token, {autoSubscribe:false}); rooms.push(room); }
          await new Promise(r => setTimeout(r, 2000));
          const seen = rooms[0].remoteParticipants.size + 1;
          const late = await ask(toks[20]);
          let bypass = 'connected'; try { const x = new LivekitClient.Room(); await x.connect(early.url, early.token, {maxRetries:0}); } catch (e) { bypass = 'refused'; }
          await rooms[5].disconnect(); await new Promise(r => setTimeout(r, 1500));
          const after = await ask(toks[20]);
          return {seen, late: late.status, lateText: late.error, bypass, after: after.status};
        }""", toks)
        print(out); await b.close()
    srv.close()
asyncio.run(main())
