/* NetChat — one "Call" button in the chat header.
   Tapping it opens a small menu: Video call / Voice call. Each choice simply presses the original (now hidden)
   video / voice buttons, so every existing call rule (blocked contacts, group member picker, permissions) still applies. */
(function () {
  "use strict";
  var btn = document.getElementById("callPickerBtn");
  var pop = document.getElementById("callPicker");
  if (!btn || !pop) return;

  function isOpen() { return pop.classList.contains("open"); }
  function close() {
    pop.classList.remove("open");
    btn.setAttribute("aria-expanded", "false");
  }
  function open() {
    // close the 3-dot menu if it is open so two menus never stack
    var dd = document.getElementById("chatDropdown");
    if (dd) dd.classList.remove("active");
    pop.classList.add("open");
    btn.setAttribute("aria-expanded", "true");
    var first = pop.querySelector("button");
    if (first) { try { first.focus({ preventScroll: true }); } catch (e) { /* ignore */ } }
  }

  btn.addEventListener("click", function (event) {
    event.stopPropagation();
    if (isOpen()) close(); else open();
  });

  pop.addEventListener("click", function (event) {
    var choice = event.target.closest("[data-call]");
    if (!choice) return;
    event.stopPropagation();
    close();
    var target = document.getElementById(choice.getAttribute("data-call") === "video" ? "startCallBtn" : "startVoiceCallBtn");
    if (target) target.click();
  });

  document.addEventListener("click", function (event) {
    if (isOpen() && !pop.contains(event.target) && !btn.contains(event.target)) close();
  });
  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && isOpen()) { close(); btn.focus(); }
  });
  // opening the 3-dot menu closes the call menu
  var menuBtn = document.getElementById("chatMenuBtn");
  if (menuBtn) menuBtn.addEventListener("click", close, true);
  // leaving the chat closes it too
  var back = document.getElementById("closeChatBtn");
  if (back) back.addEventListener("click", close);
})();
