/* NetChat navigation: screens slide in from the right and leave the same way.
   The phone Back button and the on-screen arrow both go back exactly one screen. */
const BACK = ".nc-back,#setBack,#subBack,#stBackBtn,#closeChatBtn,#closeNetChatSystemBtn,#closeMediaFeedBtn,#closeLightboxBtn,.nc-theme-close,.ncl header .ncl-back,.nch-head [data-back],.nq-back,#nxupClose,#nfBack,#nfInlBack,.nl-view-top [data-x],.nl-head [data-act=back]";
const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
const MOVE = { duration: still ? 0 : 260, easing: "cubic-bezier(.25,.8,.25,1)" };
let stack = [], armed = false, skipPop = false, busy = false, passing = false, wentBackAt = 0, timer;

function topBack() {
  return [...document.querySelectorAll(BACK)].find((b) => {
    const r = b.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && b.contains(hit);
  });
}
function screenOf(button) {
  for (let n = button.parentElement; n && n !== document.body; n = n.parentElement) {
    const r = n.getBoundingClientRect(), p = getComputedStyle(n).position;
    if ((p === "fixed" || p === "absolute") && r.width >= innerWidth * 0.9 && r.height >= innerHeight * 0.6) return n;
  }
  return button.closest("#chatScreen,.settings-page,.sub-page");
}
const hasOwnSlide = (el) => {
  const s = getComputedStyle(el);
  return /transform|all/.test(s.transitionProperty) && parseFloat(s.transitionDuration) > 0;
};

function check() {
  if (busy) return;
  const button = topBack(), screen = button && screenOf(button);
  if (screen) {
    const at = stack.indexOf(screen);
    if (at >= 0) stack.length = at + 1;
    else {
      stack.push(screen);
      if (Date.now() - wentBackAt > 500 && !hasOwnSlide(screen) && !isTab(button, screen) && !screen.classList.contains("ncl-sheet") && !screen.classList.contains("gev")) screen.animate([{ transform: "translateX(100%)" }, { transform: "none" }], MOVE);
    }
  }
  if (button && !armed) { history.pushState({ ncBack: 1 }, ""); armed = true; }
  else if (!button && armed && history.state?.ncBack) { armed = false; skipPop = true; history.back(); }
}
// The bottom-bar pages (Updates, Communities, Calls) are tabs: they swap at once, with no slide.
const isTab = (button, screen) => button.id === "stBackBtn" || !!screen?.classList.contains("nc-tab");
const later = () => { if (!timer) timer = setTimeout(() => { timer = 0; check(); }, 40); };

async function goBack(button) {
  if (busy) return;
  const screen = screenOf(button);
  // A step inside the same window (or a bottom box) must not slide the whole window away and show Home.
  if (button.dataset.inner || screen?.classList.contains("ncl-sheet") || isTab(button, screen)) {
    wentBackAt = Date.now(); passing = true; button.click(); passing = false; return later();
  }
  busy = true;
  const out = screen?.animate([{ transform: "none" }, { transform: "translateX(100%)" }], { ...MOVE, fill: "forwards" });
  try { await out?.finished; } catch {}
  const transition = screen?.style.transition;
  if (screen) screen.style.transition = "none"; // stops the screen sliding a second time
  wentBackAt = Date.now();
  passing = true; button.click(); passing = false;
  stack = stack.filter((s) => s !== screen);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    out?.cancel();
    if (screen) screen.style.transition = transition;
    busy = false; later();
  }));
}

window.addEventListener("click", (e) => {
  const button = e.target.closest?.(BACK);
  if (!button || passing) return;
  e.preventDefault(); e.stopImmediatePropagation();
  goBack(button);
}, true);
window.addEventListener("popstate", () => {
  if (skipPop) { skipPop = false; return later(); }
  if (history.state?.vera || history.state?.ncBack) return; // Vera AI manages its own layers
  armed = false;
  const button = topBack();
  if (button) goBack(button);
});
const QUIET = "#chatMessagesBody,#chatList,.chat-composer,.chat-input-bar,#chatUserStatus";
new MutationObserver((list) => {
  if (list.some((m) => !(m.target.nodeType === 1 && m.target.closest(QUIET)))) later();
}).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "style", "hidden"] });
document.addEventListener("transitionend", later, true);
