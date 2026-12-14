"""Shared in-memory Firestore for the multi-page WebRTC tests. Not part of the app."""
import json, time, copy, re
class Broker:
    def __init__(self): self.docs = {}; self.pages = []
    def now(self): return int(time.time()*1000)
    def resolve(self, v):
        if isinstance(v, dict) and "__s" in v and v["__s"] == "ts": return {"__t": self.now()}
        if isinstance(v, dict): return {k: self.resolve(x) for k, x in v.items()}
        if isinstance(v, list): return [self.resolve(x) for x in v]
        return v
    def apply(self, cur, key, val):
        if isinstance(val, dict) and val.get("__s") == "rm": return [x for x in (cur or []) if x not in val["v"]]
        if isinstance(val, dict) and val.get("__s") == "un": return (cur or []) + [x for x in val["v"] if x not in (cur or [])]
        return self.resolve(val)
    def getf(self, d, f):
        for p in f.split("."):
            if not isinstance(d, dict) or p not in d: return None
            d = d[p]
        return d
    def match(self, d, c):
        for w in c:
            v = self.getf(d, w["f"])
            if w["op"] == "==" and v != w["v"]: return False
            if w["op"] == "array-contains" and (not isinstance(v, list) or w["v"] not in v): return False
        return True
    async def handle(self, op, a):
        if op == "get": return copy.deepcopy(self.docs.get(a["path"]))
        if op == "list":
            pre = a["path"] + "/"; out = []
            for p, d in self.docs.items():
                if p.startswith(pre) and "/" not in p[len(pre):] and self.match(d, a["c"]): out.append({"path": p, "data": copy.deepcopy(d)})
            return out
        if op == "set":
            d = {k: self.apply(None, k, v) for k, v in a["data"].items()}
            if a["merge"] and a["path"] in self.docs: self.docs[a["path"]].update(d)
            else: self.docs[a["path"]] = d
        elif op == "update":
            if a["path"] not in self.docs: raise Exception("not-found")
            for k, v in a["data"].items(): self.docs[a["path"]][k] = self.apply(self.docs[a["path"]].get(k), k, v)
        elif op == "delete": self.docs.pop(a["path"], None)
        for pg in self.pages:
            try: await pg.evaluate("window.__fsChanged && window.__fsChanged()")
            except Exception: pass
        return None
