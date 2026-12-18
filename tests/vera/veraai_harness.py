"""Shared helpers: run the REAL veraai.html / index.html in Chromium.
Firebase's CDN modules are replaced by tiny in-memory fakes (no network), the Vera Worker is stubbed by the tests.
Everything else (veraai.js, veraai-session.js, firebase-core.js, netchat-devices-core.js, netchat-account-guard.js,
vera-launcher.js, the real index.html) is the project's own code."""
import json, os, threading, http.server, socketserver, functools
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
CORS = {"access-control-allow-origin": "*"}

FAKE_APP = "export const initializeApp=(cfg,name)=>({name:name||'[DEFAULT]',options:cfg});export const getApps=()=>[];export const getApp=()=>({name:'[DEFAULT]'});export const deleteApp=async()=>{};"
FAKE_AUTH = """export const getAuth=(app)=>({app,get currentUser(){return window.__FAKE.user}});
export const onAuthStateChanged=(a,cb)=>{setTimeout(()=>cb(window.__FAKE.user),0);return()=>{}};
export const reload=async(u)=>{const f=window.__FAKE;if(f.reloadErr)throw{code:f.reloadErr};if(f.verifyOnReload)u.emailVerified=true};
export const signOut=async()=>{window.__signedOut=true};export const signInAnonymously=async()=>({user:window.__FAKE.user});"""
FAKE_FS = """const rec=(ref)=>({exists:()=>{const f=window.__FAKE;return ref.c==='user'?f.profile!==null:ref.c==='userRestrictions'?!!f.restriction:ref.c==='deviceSessions'?!!f.session:false},data:()=>{const f=window.__FAKE;return ref.c==='user'?f.profile:ref.c==='deviceSessions'?f.session:f.restriction}});
export const initializeFirestore=()=>({});export const persistentLocalCache=()=>({});export const persistentMultipleTabManager=()=>({});
export const getFirestore=()=>(window.__DB=window.__DB||{});
export const doc=(db,c,id)=>({c,id});export const collection=(db,c)=>({c});
export const getDocFromCache=async()=>{throw new Error('cache-miss')};
export const getDoc=async(ref)=>rec(ref);export const getDocFromServer=async(ref)=>rec(ref);
export const onSnapshot=(ref,cb)=>{Promise.resolve().then(()=>cb(rec(ref)));return()=>{}};
export const updateDoc=async(ref,data)=>{if(window.__failUpdate)throw new Error('permission-denied');await new Promise(r=>setTimeout(r,150));window.__updates.push({ref,data})};
export const addDoc=async()=>({});export const serverTimestamp=()=>({});"""

def init_script(user="ok", profile="ok", restriction=None, reload_err=None, verify_on_reload=False, session=None, linked=False):
    u = {"ok": '{uid:"u1",email:"u@x.com",emailVerified:true,displayName:"Ada",getIdToken:async()=>"TEST.ID.TOKEN"}',
         "unverified": '{uid:"u1",email:"u@x.com",emailVerified:false,displayName:"Ada",getIdToken:async()=>"TEST.ID.TOKEN"}',
         "none": "null"}[user]
    p = {"ok": '{userFullname:"Ada Test",netChatID:"NC12345678901",privacy:{typing:true}}', "missing": "null"}[profile]
    return f"""window.__FAKE={{user:{u},profile:{p},restriction:{json.dumps(restriction)},reloadErr:{json.dumps(reload_err)},verifyOnReload:{json.dumps(verify_on_reload)},session:{json.dumps(session)}}};
{'try{localStorage.setItem("nc:activeAccount","d_ABCDEFGHIJKLMNOP1234")}catch(e){}' if linked else ''}
window.__toasts=[];window.__updates=[];window.__failUpdate=false;window.netChatToast=m=>window.__toasts.push(m);"""

async def install(ctx, **kw):
    """Add fakes to a browser context. Must be called before navigation."""
    await ctx.add_init_script(init_script(**kw))
    async def fb(route):
        u = route.request.url
        body = FAKE_APP if u.endswith("firebase-app.js") else FAKE_AUTH if u.endswith("firebase-auth.js") else FAKE_FS if u.endswith("firebase-firestore.js") else "export{};"
        await route.fulfill(status=200, headers={**CORS, "content-type": "application/javascript"}, body=body)
    await ctx.route("https://www.gstatic.com/firebasejs/**", fb)

class _Q(http.server.SimpleHTTPRequestHandler):
    def __init__(s, *a, **k): super().__init__(*a, directory=ROOT, **k)
    def log_message(s, *a): pass
    def end_headers(s):
        s.send_header("Cache-Control", "no-store"); super().end_headers()
def serve():
    socketserver.TCPServer.allow_reuse_address = True
    srv = socketserver.TCPServer(("127.0.0.1", 0), _Q); threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv, f"http://127.0.0.1:{srv.server_address[1]}"
