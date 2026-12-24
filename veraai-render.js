/* NetChat — Vera answer renderer (no external libraries, works offline).
 * Turns a Vera reply (Markdown + LaTeX-style maths/chemistry) into safe HTML.
 *   VeraRender.md(text, { sources })  -> HTML string      (everything is HTML-escaped first; links limited to http/https/mailto)
 *   VeraRender.tex(src, display)      -> HTML string      (a practical LaTeX subset: fractions, roots, sub/superscripts, Greek, arrows, \ce{} chemistry…)
 * Currency such as "$5 and $10" is NOT treated as maths. */
(function (root) {
  "use strict";
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;

  /* ------------------------------------------------------------------ maths / chemistry */
  const GREEK = { alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", upsilon: "υ", phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω", Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω" };
  const SYM = { rightarrow: "→", to: "→", longrightarrow: "⟶", Rightarrow: "⇒", Longrightarrow: "⟹", leftarrow: "←", gets: "←", Leftarrow: "⇐", leftrightarrow: "↔", Leftrightarrow: "⇔", iff: "⇔", rightleftharpoons: "⇌", leftrightharpoons: "⇋", uparrow: "↑", downarrow: "↓", times: "×", cdot: "·", div: "÷", pm: "±", mp: "∓", neq: "≠", ne: "≠", leq: "≤", le: "≤", geq: "≥", ge: "≥", ll: "≪", gg: "≫", approx: "≈", equiv: "≡", sim: "∼", simeq: "≃", cong: "≅", propto: "∝", infty: "∞", partial: "∂", nabla: "∇", degree: "°", circ: "°", angle: "∠", perp: "⊥", parallel: "∥", in: "∈", notin: "∉", subset: "⊂", subseteq: "⊆", supset: "⊃", cup: "∪", cap: "∩", forall: "∀", exists: "∃", therefore: "∴", because: "∵", ldots: "…", dots: "…", cdots: "⋯", vdots: "⋮", sum: "∑", prod: "∏", int: "∫", oint: "∮", hbar: "ħ", ell: "ℓ", bullet: "•", ast: "∗", star: "⋆", oplus: "⊕", otimes: "⊗", langle: "⟨", rangle: "⟩", prime: "′", emptyset: "∅", mid: "∣", lbrace: "{", rbrace: "}", vert: "|", Vert: "‖", neg: "¬", land: "∧", lor: "∨", checkmark: "✓", textdegree: "°", textcelsius: "℃", AA: "Å", lt: "<", gt: ">", setminus: "∖", nmid: "∤", lceil: "⌈", rceil: "⌉", lfloor: "⌊", rfloor: "⌋" };
  const OPS = new Set(["sin", "cos", "tan", "cot", "sec", "csc", "log", "ln", "lim", "exp", "max", "min", "det", "sup", "inf", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "gcd", "mod", "ker", "dim", "deg", "Pr", "arg"]);
  const SPACE = { ",": "\u2009", ";": "\u2004", ":": "\u2005", "!": "", quad: "\u2003", qquad: "\u2003\u2003", " ": " " };
  const isChem = (src) => /\\ce\b|\\(?:rightarrow|longrightarrow|rightleftharpoons|leftrightarrow|xrightarrow)\b/.test(src) || /(^|[^A-Za-z\\])(?:[A-Z][a-z]?)+(?:_|\^|\d)/.test(src) && !/[a-z]\s*[=<>]\s*[a-z0-9]/.test(src);

  function ce(s) {                         // mhchem-style \ce{…}  ->  HTML
    let out = "", i = 0, prev = "";
    const sup = (t) => `<sup>${esc(t).replace(/-/g, "−")}</sup>`;
    while (i < s.length) {
      const ch = s[i], rest = s.slice(i);
      let m;
      if (ch === "^" || ch === "_") {
        let arg = "";
        if (s[i + 1] === "{") { const j = s.indexOf("}", i); arg = s.slice(i + 2, j < 0 ? s.length : j); i = j < 0 ? s.length : j + 1; }
        else { m = /^[\^_]([0-9]*[+\-−]?|[A-Za-z]+)/.exec(rest); arg = m ? m[1] : ""; i += 1 + (m ? m[0].length - 1 : 0); }
        out += ch === "^" ? sup(arg) : `<sub>${esc(arg)}</sub>`; prev = "x"; continue;
      }
      if ((m = /^\((aq|s|l|g)\)/.exec(rest))) { out += `<span class="vm-state">${m[0]}</span>`; i += m[0].length; prev = ")"; continue; }
      if (/\d/.test(ch)) {
        m = /^\d+(?:\.\d+)?/.exec(rest); const prevCh = s[i - 1] || "";
        out += /[A-Za-z)\]]/.test(prevCh) && !/\./.test(m[0]) ? `<sub>${m[0]}</sub>` : m[0]; i += m[0].length; prev = "d"; continue;
      }
      if (rest.startsWith("<=>")) { out += ' <span class="vm-arrow">⇌</span> '; i += 3; prev = " "; continue; }
      if (rest.startsWith("<->")) { out += ' <span class="vm-arrow">↔</span> '; i += 3; prev = " "; continue; }
      if (rest.startsWith("->")) { out += ' <span class="vm-arrow">→</span> '; i += 2; prev = " "; continue; }
      if (rest.startsWith("<-")) { out += ' <span class="vm-arrow">←</span> '; i += 2; prev = " "; continue; }
      if (ch === "+" || ch === "-") {
        const before = s[i - 1] || " ", after = s[i + 1] || " ";
        if (/[A-Za-z0-9)\]]/.test(before) && /[\s)\]]|$/.test(after) && after !== "-" && (after === " " || after === ")" || after === "]" || i === s.length - 1)) { out += sup(ch); i++; prev = "c"; continue; }
        out += ch === "+" ? ' <span class="vm-op">+</span> ' : ' <span class="vm-op">−</span> '; i++; prev = " "; continue;
      }
      if (ch === "." && /[A-Za-z0-9)]/.test(s[i - 1] || "") && /[A-Za-z0-9(]/.test(s[i + 1] || "")) { out += "·"; i++; continue; }
      if (ch === "*") { out += "·"; i++; continue; }
      if (ch === "=") { out += ' <span class="vm-op">=</span> '; i++; continue; }
      if (ch === "\\") { m = /^\\([A-Za-z]+)/.exec(rest); if (m) { out += SYM[m[1]] || GREEK[m[1]] || ""; i += m[0].length; continue; } }
      if (ch === "{" || ch === "}") { i++; continue; }
      out += esc(ch); i++; prev = ch;
    }
    return `<span class="vm-ce">${out.replace(/ {2,}/g, " ").trim()}</span>`;
  }

  function tex(src, display) {
    const chem = isChem(String(src));
    const s = String(src).replace(/\\\s*$/, "");
    let pos = 0;
    const peek = () => s[pos];
    const raw = () => {                    // {...} as raw text (balanced)
      if (peek() !== "{") return s[pos++] || "";
      let depth = 0, st = ++pos;
      for (; pos < s.length; pos++) { if (s[pos] === "{") depth++; else if (s[pos] === "}") { if (!depth) break; depth--; } }
      const t = s.slice(st, pos); pos++; return t;
    };
    const arg = () => { while (peek() === " ") pos++; if (peek() === "{") { pos++; const h = seq(true); return h; } return atom(); };
    const sub = (txt) => `<sub>${txt}</sub>`, sup = (txt) => `<sup>${txt}</sup>`;
    function cmd() {
      const m = /^[A-Za-z]+/.exec(s.slice(pos));
      if (!m) { const c = s[pos++] || ""; if (SPACE[c] !== undefined) return SPACE[c]; if ("{}%$&_#".includes(c)) return esc(c); if (c === "|") return "‖"; if (c === "\\") return "<br>"; return esc(c); }
      const name = m[0]; pos += name.length;
      if (name === "frac" || name === "dfrac" || name === "tfrac") { const a = arg(), b = arg(); return `<span class="vm-frac"><span class="vm-n">${a}</span><span class="vm-d">${b}</span></span>`; }
      if (name === "sqrt") { let n = ""; if (peek() === "[") { const j = s.indexOf("]", pos); n = s.slice(pos + 1, j); pos = j + 1; } const a = arg(); return `<span class="vm-sqrt">${n ? `<sup class="vm-idx">${esc(n)}</sup>` : ""}<span class="vm-rt">√</span><span class="vm-rad">${a}</span></span>`; }
      if (name === "ce") return ce(raw());
      if (name === "text" || name === "mathrm" || name === "textrm" || name === "mathsf" || name === "operatorname" || name === "textnormal") return `<span class="vm-t">${esc(raw())}</span>`;
      if (name === "mathbf" || name === "textbf" || name === "boldsymbol" || name === "bm") return `<b>${arg()}</b>`;
      if (name === "mathit" || name === "textit" || name === "emph") return `<i>${arg()}</i>`;
      if (name === "mathcal" || name === "mathbb" || name === "mathscr") return `<span class="vm-t">${arg()}</span>`;
      if (name === "overline" || name === "bar") return `<span class="vm-over">${arg()}</span>`;
      if (name === "underline") return `<span class="vm-under">${arg()}</span>`;
      if (name === "vec") return `<span class="vm-vec">${arg()}</span>`;
      if (name === "hat" || name === "widehat") return `<span class="vm-hat">${arg()}</span>`;
      if (name === "dot") return `<span class="vm-dotacc">${arg()}</span>`;
      if (name === "boxed") return `<span class="vm-box">${arg()}</span>`;
      if (name === "xrightarrow" || name === "xrightleftharpoons" || name === "xleftarrow") { const t = arg(); const a = name === "xleftarrow" ? "←" : name === "xrightleftharpoons" ? "⇌" : "→"; return `<span class="vm-xarrow"><span class="vm-xt">${t}</span><span class="vm-arrow">${a}</span></span>`; }
      if (name === "overset" || name === "stackrel") { const a = arg(), b = arg(); return `<span class="vm-xarrow"><span class="vm-xt">${a}</span><span>${b}</span></span>`; }
      if (name === "left" || name === "right" || name === "big" || name === "Big" || name === "bigg") { const c = s[pos]; if (c === ".") { pos++; return ""; } if (c === "\\") { return ""; } pos++; return esc(c === "<" ? "⟨" : c === ">" ? "⟩" : c); }
      if (name === "begin") return env(raw());
      if (name === "end") { raw(); return ""; }
      if (name === "displaystyle" || name === "textstyle" || name === "limits" || name === "nolimits" || name === "mathstrut" || name === "phantom") return "";
      if (name === "hspace" || name === "vspace") { raw(); return " "; }
      if (name === "quad" || name === "qquad") return SPACE[name];
      if (OPS.has(name)) return `<span class="vm-t">${name}</span>`;
      if (GREEK[name]) return GREEK[name];
      if (SYM[name]) return /^[→⟶⇒⟹←⇐↔⇔⇌⇋]$/.test(SYM[name]) ? `<span class="vm-arrow vm-pad">${SYM[name]}</span>` : SYM[name];
      return esc("\\" + name);
    }
    function env(name) {
      const j = s.indexOf("\\end{" + name + "}", pos); const body = s.slice(pos, j < 0 ? s.length : j); pos = j < 0 ? s.length : j + name.length + 6;
      const rows = body.split(/\\\\/).map((r) => r.trim()).filter(Boolean);
      const cell = (c) => tex(c.trim(), false).replace(/^<span class="vm[^>]*>|<\/span>$/g, "");
      const grid = `<span class="vm-mat">${rows.map((r) => `<span class="vm-row">${r.split("&").map((c) => `<span class="vm-cell">${tex(c.trim(), false)}</span>`).join("")}</span>`).join("")}</span>`;
      const L = { pmatrix: "(", bmatrix: "[", vmatrix: "|", Bmatrix: "{", cases: "{" }[name], R = { pmatrix: ")", bmatrix: "]", vmatrix: "|", Bmatrix: "}" }[name];
      void cell;
      return `<span class="vm-envwrap">${L ? `<span class="vm-big">${L}</span>` : ""}${grid}${R ? `<span class="vm-big">${R}</span>` : ""}</span>`;
    }
    function atom() {
      const c = s[pos];
      if (c === undefined) return "";
      if (c === "{") { pos++; return seq(true); }
      if (c === "\\") { pos++; return cmd(); }
      pos++;
      if (c === "+") return '<span class="vm-op">+</span>';
      if (c === "-") return '<span class="vm-op">−</span>';
      if (c === "=" || c === "<" || c === ">") return `<span class="vm-op">${esc(c)}</span>`;
      if (c === "*") return "∗";
      if (c === "~") return "\u00a0";
      if (c === "'") return "′";
      if (/[A-Za-z]/.test(c)) return chem ? c : `<i>${c}</i>`;
      return esc(c);
    }
    function seq(inGroup) {
      let out = "";
      while (pos < s.length) {
        const c = s[pos];
        if (c === "}" && inGroup) { pos++; return out; }
        if (c === "}") { pos++; continue; }
        if (c === " " || c === "\n" || c === "\t") { pos++; if (/\S/.test(s[pos] || "")) { /* TeX ignores spaces in maths */ } continue; }
        let a = atom();
        while (peek() === "_" || peek() === "^") {
          let lo = "", up = "";
          while (peek() === "_" || peek() === "^") { const k = s[pos++]; const x = arg(); if (k === "_") lo = x; else up = x; }
          a += lo && up ? `<span class="vm-ss"><sup>${up}</sup><sub>${lo}</sub></span>` : lo ? sub(lo) : sup(up);
        }
        out += a;
      }
      return out;
    }
    const html = seq(false);
    return display ? `<div class="vm-block"><span class="vm">${html}</span></div>` : `<span class="vm">${html}</span>`;
  }

  /* ------------------------------------------------------------------ Markdown */
  function extractMath(t, store) {         // returns text with math replaced by \u0000M<n>\u0000
    const put = (html) => { store.push(html); return `\u0000M${store.length - 1}\u0000`; };
    t = t.replace(/\\\$/g, "\u0000D\u0000");
    t = t.replace(/\$\$([\s\S]+?)\$\$/g, (_, a) => put(tex(a.trim(), true)));
    t = t.replace(/\\\[([\s\S]+?)\\\]/g, (_, a) => put(tex(a.trim(), true)));
    t = t.replace(/\\\(([\s\S]+?)\\\)/g, (_, a) => put(tex(a.trim(), false)));
    let out = "", i = 0;
    while (i < t.length) {
      const c = t[i];
      if (c === "$") {
        const nxt = t[i + 1];
        if (nxt && !/\s/.test(nxt)) {
          let j = i + 1;
          for (; j < t.length && t[j] !== "\n"; j++) {
            if (t[j] === "$" && !/\s/.test(t[j - 1]) && !/[0-9A-Za-z]/.test(t[j + 1] || "") && j > i + 1) break;
          }
          if (t[j] === "$" && j > i + 1) { out += put(tex(t.slice(i + 1, j), false)); i = j + 1; continue; }
        }
      }
      out += c; i++;
    }
    return out.replace(/\u0000D\u0000/g, "$");
  }

  const SAFE_URL = /^(https?:\/\/|mailto:)/i;
  function inline(t, ctx) {
    t = t.replace(/\*\*(?=\S)([^\n]+?)\*\*/g, "<b>$1</b>").replace(/__(?=\S)([^\n]+?)__/g, "<b>$1</b>");
    t = t.replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]+?)\*(?![*\w])/g, "$1<i>$2</i>").replace(/(^|[^_\w])_(?=[^\s_])([^_\n]+?)_(?![_\w])/g, "$1<i>$2</i>");
    t = t.replace(/~~(?=\S)([^\n]+?)~~/g, "<s>$1</s>");
    t = t.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (m, label, url) => { const u = url.replace(/&amp;/g, "&"); return SAFE_URL.test(u) ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${label}</a>` : label; });
    t = t.replace(/\[(\d{1,2})\]/g, (m, n) => (ctx.sources || []).some((s) => s.n === Number(n)) ? `<a class="vr-cite" href="#" data-cite="${n}">${n}</a>` : m);
    return t;
  }
  const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
  const LIST_RE = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.*)$/;
  const splitRow = (r) => r.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

  function list(lines, i, ctx) {
    const first = LIST_RE.exec(lines[i]), base = first[1].length, ordered = /\d/.test(first[2]); const start = ordered ? parseInt(first[2], 10) : 1;
    const items = [];
    while (i < lines.length) {
      const m = LIST_RE.exec(lines[i]);
      if (m && m[1].length === base) { items.push({ text: m[3], kids: [] }); i++; }
      else if (m && m[1].length > base && items.length) { const r = list(lines, i, ctx); items[items.length - 1].kids.push(r.html); i = r.i; }
      else if (!m && /^\s+\S/.test(lines[i]) && items.length) { items[items.length - 1].text += "\n" + lines[i].trim(); i++; }
      else if (/^\s*$/.test(lines[i])) { let k = i; while (k < lines.length && /^\s*$/.test(lines[k])) k++; const nm = k < lines.length && LIST_RE.exec(lines[k]); if (nm && nm[1].length >= base && ((nm[1].length === base && /\d/.test(nm[2]) === ordered) || nm[1].length > base)) i = k; else break; }
      else break;
    }
    const tag = ordered ? "ol" : "ul";
    return { i, html: `<${tag}${ordered && start !== 1 ? ` start="${start}"` : ""}>${items.map((it) => `<li>${inline(it.text, ctx).replace(/\n/g, "<br>")}${it.kids.join("")}</li>`).join("")}</${tag}>` };
  }

  function blocks(t, ctx) {
    const lines = t.split("\n"), out = []; let i = 0;
    const startsBlock = (l, nx) => /^#{1,4}\s/.test(l) || /^\s*([-*_])\s*(\1\s*){2,}$/.test(l) || /^&gt;\s?/.test(l) || LIST_RE.test(l) || (l.includes("|") && nx !== undefined && TABLE_SEP.test(nx)) || /^\u0000B\d+\u0000$/.test(l.trim());
    while (i < lines.length) {
      const line = lines[i];
      if (/^\s*$/.test(line)) { i++; continue; }
      let m;
      if ((m = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(line))) { out.push(`<h${Math.min(5, m[1].length + 2)} class="vr-h">${inline(m[2], ctx)}</h${Math.min(5, m[1].length + 2)}>`); i++; continue; }
      if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) { out.push("<hr>"); i++; continue; }
      if (/^\u0000B\d+\u0000$/.test(line.trim())) { out.push(line.trim()); i++; continue; }
      if (line.includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1])) {
        const head = splitRow(line); const al = splitRow(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? "center" : /-+:$/.test(c) ? "right" : "left")); i += 2; const rows = [];
        while (i < lines.length && lines[i].includes("|") && !/^\s*$/.test(lines[i])) { rows.push(splitRow(lines[i])); i++; }
        const td = (tag, c, k) => `<${tag} style="text-align:${al[k] || "left"}">${inline(c, ctx)}</${tag}>`;
        out.push(`<div class="vr-table"><table><thead><tr>${head.map((c, k) => td("th", c, k)).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((_, k) => td("td", r[k] ?? "", k)).join("")}</tr>`).join("")}</tbody></table></div>`); continue;
      }
      if (/^&gt;\s?/.test(line)) { const q = []; while (i < lines.length && /^&gt;\s?/.test(lines[i])) { q.push(lines[i].replace(/^&gt;\s?/, "")); i++; } out.push(`<blockquote>${blocks(q.join("\n"), ctx)}</blockquote>`); continue; }
      if (LIST_RE.test(line)) { const r = list(lines, i, ctx); out.push(r.html); i = r.i; continue; }
      const p = [line]; i++;
      while (i < lines.length && !/^\s*$/.test(lines[i]) && !startsBlock(lines[i], lines[i + 1])) { p.push(lines[i]); i++; }
      const html = inline(p.join("\n"), ctx).replace(/\n/g, "<br>");
      out.push(/^\u0000M\d+\u0000$/.test(html.trim()) ? html : `<p>${html}</p>`);
    }
    return out.join("");
  }

  function md(text, opts) {
    const ctx = { sources: (opts && opts.sources) || [] }, code = [], maths = [], inl = [];
    let t = String(text || "").replace(/\r\n?/g, "\n");
    t = t.replace(/```([\w+#-]*)[^\n]*\n?([\s\S]*?)```/g, (_, lang, body) => { code.push({ lang: lang.toLowerCase(), code: body.replace(/\n$/, "") }); return `\n\u0000B${code.length - 1}\u0000\n`; });
    t = t.replace(/(`+)([^`\n]+?)\1/g, (_, q, c) => { inl.push(c); return `\u0000I${inl.length - 1}\u0000`; });
    t = extractMath(t, maths);
    t = esc(t);
    let html = blocks(t, ctx);
    html = html.replace(/\u0000I(\d+)\u0000/g, (_, n) => `<code>${esc(inl[+n])}</code>`).replace(/\u0000M(\d+)\u0000/g, (_, n) => maths[+n]);
    html = html.replace(/\u0000B(\d+)\u0000/g, (_, n) => {
      const b = code[+n], runnable = ["python", "py"].includes(b.lang);
      return `<div class="vr-code"><div class="vr-code-bar"><span>${esc(b.lang || "code")}</span><span><button type="button" data-copy>${icon("content_copy")}Copy</button>${runnable ? `<button type="button" data-run>${icon("play_arrow")}Run</button>` : ""}</span></div><pre><code>${esc(b.code)}</code></pre><div class="vr-run-out" hidden></div></div>`;
    });
    return html;
  }

  /** Plain text for reading aloud / copying: maths and chemistry without markup. */
  function plain(text) {
    return String(text || "").replace(/```[\s\S]*?```/g, " code block ").replace(/\$\$?([^$]+)\$\$?/g, (m, a) => a.replace(/\\ce\{([^}]*)\}/g, "$1").replace(/\\(?:rightarrow|to)/g, " yields ").replace(/[\\{}_^]/g, "")).replace(/[*_`#>|]/g, "").replace(/\[\d{1,2}\]/g, "");
  }

  const api = { md, tex, plain, esc };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.VeraRender = api;
})(typeof window !== "undefined" ? window : globalThis);
