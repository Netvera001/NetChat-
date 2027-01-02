/* Clippardy keyboard-style media picker bridge.
   Reuses the existing composer and message media pipeline. */
(() => {
  if (window.__clippardyEmojiBridgeInstalled) return;
  window.__clippardyEmojiBridgeInstalled = true;
  let panel = null, composer = null, originalStyle = null, input = null;
  let caretStart = 0, caretEnd = 0, pickerPromise = null, outsideHandler = null;
  let activeTab = 'emoji', gifFiles = [], reactionPick = null;
  const $ = (s, root = document) => root.querySelector(s);
  const STORAGE_KEY = 'clippardy.personalStickers.v1';
  const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function rememberCaret() {
    if (!input || document.activeElement !== input) return;
    caretStart = input.selectionStart ?? input.value.length;
    caretEnd = input.selectionEnd ?? caretStart;
  }
  let sheet = 'compact';   // compact -> mid (shortcuts) -> full (search)
  function setSheet(level) { sheet = level; layout(); }
  // The sheet is full height and slides with translateY, which stays smooth while the finger moves.
  function heights() {
    const vh = window.visualViewport?.height || window.innerHeight, small = Math.max(270, Math.min(vh * .56, 480));
    // The tallest the sheet may go: just under the chat header, so the contact stays visible.
    const header = document.querySelector('.chat-header')?.getBoundingClientRect();
    const top = header && header.height ? Math.max(0, header.bottom - (window.visualViewport?.offsetTop || 0)) + 4 : 0;
    const full = Math.max(small, vh - top);
    return { vh, compact: small, mid: Math.min(full, Math.max(small, vh * .68)), full };
  }
  function place(h, animate) {
    const ease = animate ? 'transform .42s cubic-bezier(.22,1,.36,1)' : 'none', vh = heights().vh;
    panel.style.transition = ease; panel.style.transform = `translate3d(0,${vh - h}px,0)`;
    composer.style.transition = ease; composer.style.transform = `translate3d(0,${-h}px,0)`;
  }
  function bindDrag() {
    let y0 = 0, x0 = 0, h0 = 0, h = 0, lastY = 0, lastT = 0, speed = 0, state = '', frame = 0;
    panel.querySelector('.clippardy-keyboard-grabber').style.cssText = 'height:30px;flex:0 0 30px;touch-action:none';
    panel.querySelector('.clippardy-keyboard-toolbar').style.touchAction = 'none';
    panel.style.willChange = 'transform'; if (composer) composer.style.willChange = 'transform';
    panel.addEventListener('touchstart', e => {
      const t = e.touches[0]; y0 = lastY = t.clientY; x0 = t.clientX; lastT = e.timeStamp; speed = 0;
      h0 = h = heights()[sheet]; state = 'maybe';
    }, { passive: true });
    panel.addEventListener('touchmove', e => {
      if (!state || state === 'scroll') return;
      const t = e.touches[0], dy = t.clientY - y0, dx = t.clientX - x0;
      if (state === 'maybe') {
        if (Math.abs(dy) < 6 && Math.abs(dx) < 6) {
          const view = panel.querySelector('.clippardy-media-view');
          if (e.cancelable && Math.abs(dy) > Math.abs(dx) && activeTab !== 'emoji' && (sheet !== 'full' || (dy > 0 && view.scrollTop <= 0))) e.preventDefault();
          return;
        }
        const handle = e.target.closest('.clippardy-keyboard-grabber,.clippardy-keyboard-toolbar,.ncg-top');
        const view = panel.querySelector('.clippardy-media-view');
        const top = activeTab !== 'emoji' && view && (dy < 0 ? sheet !== 'full' : view.scrollTop <= 0);
        state = Math.abs(dy) > Math.abs(dx) && (handle || top) ? 'drag' : 'scroll';
        if (state === 'scroll') return;
        panel.querySelector('.clippardy-picker-content').style.paddingBottom = '0px';   // draw everything while dragging
      }
      e.preventDefault();
      speed = (t.clientY - lastY) / Math.max(1, e.timeStamp - lastT); lastY = t.clientY; lastT = e.timeStamp;
      const max = heights()[activeTab !== 'emoji' ? 'full' : 'mid'];
      h = Math.max(heights().compact, Math.min(max, h0 - dy));
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; if (panel && state === 'drag') place(h, false); });
    }, { passive: false });
    const end = () => {
      if (state !== 'drag') { state = ''; return; }
      state = ''; cancelAnimationFrame(frame); frame = 0;
      const levels = activeTab !== 'emoji' ? ['compact', 'mid', 'full'] : ['compact', 'mid'], sizes = heights();
      const aim = h - speed * 180;   // a quick flick carries further
      setSheet(levels.reduce((best, l) => Math.abs(sizes[l] - aim) < Math.abs(sizes[best] - aim) ? l : best));
    };
    panel.addEventListener('touchend', end); panel.addEventListener('touchcancel', end);
  }
  function layout() {
    if (!panel) return;
    if (!composer) {   // reaction mode: no composer to dock, just a bottom sheet
      const vv0 = window.visualViewport, vh0 = vv0?.height || window.innerHeight;
      panel.style.height = `${Math.max(270, Math.min(vh0 * .56, 480))}px`;
      panel.style.bottom = `${vv0 ? Math.max(0, window.innerHeight - (vv0.offsetTop + vv0.height)) : 0}px`;
      return;
    }
    const vv = window.visualViewport;
    const vh = vv?.height || window.innerHeight;
    const bottomGap = vv ? Math.max(0, window.innerHeight - (vv.offsetTop + vv.height)) : 0;
    if (activeTab === 'emoji' && sheet === 'full') sheet = 'mid';
    const panelHeight = heights()[sheet];
    panel.classList.toggle('ncg-mid', sheet === 'mid'); panel.classList.toggle('ncg-full', sheet === 'full');
    panel.style.maxHeight = 'none';
    const typing = activeTab === 'emoji' && sheet !== 'full';
    composer.style.setProperty('visibility', typing ? 'visible' : 'hidden', 'important');
    composer.style.setProperty('background', '#0b141b', 'important');
    composer.style.setProperty('left', '0', 'important');
    composer.style.setProperty('right', '0', 'important');
    composer.style.setProperty('padding', '8px 10px', 'important');
    composer.style.setProperty('opacity', '1', 'important');
    composer.style.setProperty('border', '0', 'important');
    composer.style.setProperty('border-radius', '0', 'important');
    composer.style.setProperty('box-shadow', 'none', 'important');
    composer.style.setProperty('backdrop-filter', 'none', 'important');
    const media = panel.querySelector('.clippardy-media-view');
    if (media) media.style.touchAction = activeTab === 'emoji' || sheet === 'full' ? 'pan-x pan-y' : 'pan-x';
    panel.style.height = `${vh}px`;
    panel.style.bottom = `${bottomGap}px`;
    panel.querySelector('.clippardy-picker-content').style.paddingBottom = `${vh - panelHeight}px`;
    place(panelHeight, true);
    composer.style.setProperty('position','fixed','important');
    composer.style.setProperty('left','10px','important');
    composer.style.setProperty('right','10px','important');
    composer.style.setProperty('width','auto','important');
    composer.style.setProperty('bottom',`${bottomGap}px`,'important');
    composer.style.setProperty('z-index','15021','important');
    composer.style.setProperty('margin','0','important');
    composer.style.setProperty('box-sizing','border-box','important');
  }
  function close() {
    if (!panel) return;
    document.removeEventListener('pointerdown', outsideHandler, true);
    panel.remove(); panel = null; sheet = 'compact'; outsideHandler = null;
    if (composer) {
      if (originalStyle === null) composer.removeAttribute('style');
      else composer.setAttribute('style', originalStyle);
      composer.classList.remove('clippardy-picker-composer');
    }
    composer = null; originalStyle = null; reactionPick = null;
    $('#emojiBtn')?.setAttribute('aria-expanded','false');
  }
  function insertEmoji(emoji) {
    if (!input?.isConnected) return;
    const value = input.value, a = Math.max(0,Math.min(caretStart,value.length)), b = Math.max(a,Math.min(caretEnd,value.length));
    input.value = value.slice(0,a) + emoji + value.slice(b);
    caretStart = caretEnd = a + emoji.length;
    input.dispatchEvent(new Event('input',{bubbles:true}));
  }
  function composerAdd(files) {
    const accepted = window.netChatSetComposerMedia?.(files, {append:true});
    if (!accepted) {
      const fileInput = $('#chatMediaInput') || $('input[type="file"][multiple]');
      if (fileInput && files[0]) {
        try { const dt = new DataTransfer(); [...(fileInput.files||[])].forEach(f=>dt.items.add(f)); files.forEach(f=>dt.items.add(f)); fileInput.files=dt.files; fileInput.dispatchEvent(new Event('change',{bubbles:true})); }
        catch(e) { console.error('Could not add media to composer',e); }
      } else { alert('The existing chat media composer is unavailable.'); return false; }
    }
    return !!accepted;
  }
  function readStickers(){ try { return JSON.parse(localStorage.getItem(STORAGE_KEY)||'[]').filter(x=>x&&x.data&&x.name); } catch { return []; } }
  function saveStickerFile(file){
    if (!file || !file.type.startsWith('image/')) { alert('Choose an image file for a sticker.'); return; }
    if (file.size > 8*1024*1024) { alert('Please choose an image smaller than 8 MB.'); return; }
    const img = new Image(), url = URL.createObjectURL(file);
    img.onload = () => {
      const canvas=document.createElement('canvas'), scale=Math.min(1,512/Math.max(img.width,img.height));
      canvas.width=Math.max(1,Math.round(img.width*scale)); canvas.height=Math.max(1,Math.round(img.height*scale));
      canvas.getContext('2d').drawImage(img,0,0,canvas.width,canvas.height); URL.revokeObjectURL(url);
      const data=canvas.toDataURL('image/webp',.86), stickers=readStickers();
      stickers.unshift({id:`s_${Date.now()}_${Math.random().toString(36).slice(2,7)}`,name:file.name.replace(/\.[^.]+$/,'').slice(0,40)||'My sticker',data,createdAt:Date.now()});
      try { localStorage.setItem(STORAGE_KEY,JSON.stringify(stickers.slice(0,60))); renderStickers(); }
      catch(e){ alert('Device storage is full. Remove some saved stickers and try again.'); }
    };
    img.onerror=()=>{URL.revokeObjectURL(url);alert('This image could not be opened.');}; img.src=url;
  }
  async function sendText(url) {
    const box = $('#messageInput'), draft = box?.value || '';
    const sending = window.netChatSendMessage?.({ text: url, files: [] });
    if (box && draft) { box.value = draft; box.dispatchEvent(new Event('input', { bubbles: true })); }
    await sending;
  }
  async function sendSticker(item) {
    const mark = url => url.split('#')[0] + '#nc-sticker';
    close();
    try {
      if (item.url) return await sendText(mark(item.url));
      const blob = await (await fetch(item.data)).blob();
      const file = new File([blob], 'sticker.webp', { type: blob.type || 'image/webp' });
      // offline: the normal queue keeps the picture and sends it later
      if (!navigator.onLine) return void await window.netChatSendMessage?.({ text: '', files: [file] });
      const { url } = await window.netChatUploadMedia(file);
      const list = readStickers(), saved = list.find(x => x.id === item.id);
      if (saved) { saved.url = url; try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list)); } catch {} }
      await sendText(mark(url));
    } catch (error) { console.error('Sticker not sent:', error); alert('Could not send that sticker. Check your connection and try again.'); }
  }
  function renderStickers(){
    const host=$('.clippardy-media-view',panel); if(!host)return;
    window.NCStickers.mount(host, { send: sendSticker, create: saveStickerFile, notice: text => { const n = document.createElement('p'); n.textContent = text; n.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);z-index:20000;background:#233138;color:#fff;padding:8px 14px;border-radius:18px;font-size:13px'; document.body.appendChild(n); setTimeout(() => n.remove(), 1500); } });
  }
  function renderGifs(){
    const host=$('.clippardy-media-view',panel); if(!host)return;
    host.innerHTML='';
    window.NCGifs?.mount(host, async url => {
      close();
      const box = $('#messageInput'), draft = box?.value || '';
      const sending = window.netChatSendMessage?.({ text: url, files: [] });
      if (box && draft) { box.value = draft; box.dispatchEvent(new Event('input', { bubbles: true })); }   // keep what was being typed
      await sending;
    }, { setSheet, stickers: () => { setSheet('mid'); switchTab('stickers'); } });
  }
  function eraseLast() {
    const box = $('#messageInput'); if (!box) return;
    let start = Math.min(caretStart, box.value.length), end = Math.min(caretEnd, box.value.length);
    if (start === end && start > 0) {   // remove one whole emoji, including skin tones and joined emoji
      const before = box.value.slice(0, start);
      const parts = window.Intl?.Segmenter ? [...new Intl.Segmenter().segment(before)].map(x => x.segment) : Array.from(before);
      start -= parts[parts.length - 1].length;
    }
    box.value = box.value.slice(0, start) + box.value.slice(end);
    caretStart = caretEnd = start; box.setSelectionRange(start, start);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  }
  function paintCorner() {   // emoji tab: delete key, as in other chat apps; other tabs: close
    const b = panel.querySelector('.clippardy-picker-close'), erase = activeTab === 'emoji' && !reactionPick;
    b.textContent = erase ? '⌫' : '×'; b.setAttribute('aria-label', erase ? 'Delete' : 'Close picker');
  }
  function switchTab(tab){
    activeTab=tab; panel.querySelectorAll('[data-tab]').forEach(b=>{const on=b.dataset.tab===tab;b.classList.toggle('active',on);b.setAttribute('aria-selected',String(on));});
    const host=$('.clippardy-picker-mount',panel); host.innerHTML='';
    if(tab==='emoji'){host.innerHTML='<div class="clippardy-emoji-mount"></div>';const mount = $('.clippardy-emoji-mount',host); mount.style.cssText = 'height:100%;width:100%;overflow:hidden';
      window.NCEmoji.mount(mount, u => { if (reactionPick) { const cb = reactionPick; close(); cb(u); } else insertEmoji(u); }); }
    else {host.innerHTML='<div class="clippardy-media-view"></div>';if(tab==='gif')renderGifs();else renderStickers();}
    paintCorner();
    layout();
  }
  function open(onPick){
    const reacting = typeof onPick === 'function';
    if(reacting && panel) close();
    input=$('#messageInput'); if(!input && !reacting)return;
    if(panel){close();return;}
    if(reacting){ composer=null; originalStyle=null; reactionPick=onPick; caretStart=caretEnd=0; }
    else { composer=input.closest('.chat-input-bar'); if(!composer)return;
    originalStyle=composer.getAttribute('style'); caretStart=input.selectionStart??input.value.length;caretEnd=input.selectionEnd??caretStart;input.blur(); }
    panel=document.createElement('section');panel.className='clippardy-keyboard-panel';panel.setAttribute('role','dialog');panel.setAttribute('aria-label','Emoji GIF and sticker picker');
    panel.innerHTML=`<div class="clippardy-keyboard-grabber"><span></span></div><div class="clippardy-keyboard-toolbar"><button type="button" class="clippardy-picker-search-icon" aria-label="Search emojis">⌕</button><div class="clippardy-picker-tabs" role="tablist"><button type="button" data-tab="emoji" role="tab" aria-selected="true" class="active">☺ <span>Emoji</span></button><button type="button" data-tab="gif" role="tab" aria-selected="false">GIF</button><button type="button" data-tab="stickers" role="tab" aria-selected="false">▢ <span>Stickers</span></button></div><button type="button" class="clippardy-picker-close" aria-label="Close picker">×</button></div><div class="clippardy-picker-content"><div class="clippardy-picker-mount"></div></div>`;
    document.body.appendChild(panel);if(reacting)panel.classList.add('clippardy-reaction-mode');else{composer.classList.add('clippardy-picker-composer');$('#emojiBtn')?.setAttribute('aria-expanded','true');}layout();
    $('.clippardy-picker-close',panel).addEventListener('click',()=>{ if (activeTab === 'emoji' && !reactionPick) eraseLast(); else close(); });
    panel.querySelectorAll('[data-tab]').forEach(b=>b.addEventListener('click',()=>switchTab(b.dataset.tab)));
    $('.clippardy-picker-search-icon',panel).addEventListener('click',()=>{if(activeTab==='gif'){setSheet('full');panel.querySelector('.ncg-search input')?.focus();return;}(activeTab==='sticker'||activeTab==='stickers'?window.NCStickers:window.NCEmoji).toggleSearch(panel);});
    outsideHandler=e=>{if(panel&&!panel.contains(e.target)&&!composer?.contains(e.target)&&!e.target.closest?.('[data-react-open]'))close();};document.addEventListener('pointerdown',outsideHandler,true);
    bindDrag();
    switchTab('emoji');
  }
  document.addEventListener('click',e=>{if(!e.target.closest?.('#emojiBtn'))return;e.preventDefault();e.stopImmediatePropagation();open();},true);
  /* Public hook: open this same emoji picker to choose ONE emoji (used for channel reactions). */
  window.netChatPickEmoji = (cb) => open(cb);
  document.addEventListener('pointerdown',e=>{if(panel&&e.target.closest?.('#messageInput'))close();},true);
  document.addEventListener('selectionchange',rememberCaret);
  window.addEventListener('resize',layout);window.addEventListener('orientationchange',()=>requestAnimationFrame(layout));window.visualViewport?.addEventListener('resize',layout);
})();
