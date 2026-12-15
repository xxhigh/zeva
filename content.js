// Runs inside the chat iframe (frame.pingpong.ai). parse.js is loaded first and provides
// htmlToRaw / parseSegments / takeNew as globals.

const KEYS = ['autoRead', 'engine', 'voices', 'narratorVoice', 'rate', 'readNarration', 'cardMode', 'lastError', 'currentCharacter'];
const DEFAULTS = { autoRead: true, engine: 'builtin', voices: {}, narratorVoice: '', rate: 1, readNarration: false, cardMode: false, lastError: '', currentCharacter: '' };
// The API key is never read or kept here (only background.js/popup use it). storage.onChanged still
// delivers key changes to this isolated world; they are ignored and never reach the page DOM.
let settings = { ...DEFAULTS };
speechSynthesis.getVoices(); // triggers async voice loading so voices exist by the first utterance

chrome.storage.local.get(KEYS).then((s) => { settings = { ...DEFAULTS, ...s }; });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const k of KEYS) if (k in changes) settings[k] = changes[k].newValue ?? DEFAULTS[k];
  if (changes.autoRead && !settings.autoRead) stopAll();
  if (changes.cardMode && !settings.cardMode) closeCards();
});

// ---- DOM reading ----
const AVATAR = 'button:first-child > img[alt]:not([alt=""])'; // character avatar comes first; the user's comes last

// A character block is the flex row holding [avatar button, column(name, body)].
function bodyRaw(block) {
  const body = block.querySelector(':scope > button + div')?.children[1];
  return body ? htmlToRaw((body.querySelector('.chat') || body).innerHTML) : '';
}

// For ▶: one block plus the outside-bubble narration right before it.
function blockRaw(block) {
  const outside = block.previousElementSibling?.querySelector('div.bg-gray-main');
  return [outside && htmlToRaw(outside.innerHTML), bodyRaw(block)].filter(Boolean).join('\n\n');
}

// For auto-read: a reply row can hold several character blocks with outside narration between
// them. Walk it in DOM order -> [{name, avatar, raw}], one group per block (narration since the previous
// block + that block's body); narration after the last block (e.g. still streaming) is a final group.
function rowGroups(root) {
  const groups = [];
  let pending = [];
  for (const el of root.querySelectorAll(`div.bg-gray-main, ${AVATAR}`)) {
    if (el.tagName === 'DIV') { pending.push(htmlToRaw(el.innerHTML)); continue; }
    pending.push(bodyRaw(el.parentElement.parentElement));
    const avatar = el.src.startsWith('https:') ? el.src : ''; // only https images go into the cards
    groups.push({ name: el.alt, avatar, raw: pending.filter(Boolean).join('\n\n') });
    pending = [];
  }
  if (pending.length) groups.push({ name: groups.at(-1)?.name || '', avatar: groups.at(-1)?.avatar || '', raw: pending.filter(Boolean).join('\n\n') });
  return groups;
}

// ---- speech ----
let queue = [];
let playing = false;
let gen = 0; // bumped on stop, so stale async steps bail out
let audioCtx = null;
let source = null;
let utterance = null;
let playingBtn = null;

function voiceOf(name, engine) {
  return settings.voices?.[name]?.[engine] || '';
}

function enqueue(items, name) {
  for (const item of items) {
    if (!speakable(item.text)) continue; // already recorded as spoken by takeNew, so never retried
    item.name ||= name;
    queue.push(item);
  }
  if (playing) prefetch(queue[0]);
  else next();
}

// Fish audio is requested lazily (the line playing + one ahead, for no gap), so a stop wastes at most 2 paid requests.
// Not while audio is blocked (no user gesture in this frame yet): those lines go to the built-in voice unbilled,
// and requests resume on their own once a click/key has resumed the context (onUserGesture).
function prefetch(item) {
  if (item && settings.engine === 'fish' && audioCtx?.state === 'running') item.audio ||= fetchAudio(item).then((r) => { item.ready = true; return r; });
}

// ---- status pill: the one place that shows playback state (pill + the ▶ that started it) ----
let status = { state: '', item: null };
let pill = null; // { box: role=status live region, kept in the DOM; btn: the visible pill }

function setStatus(state, item = null) {
  if (status.state === state && status.item === item) return; // only touch the DOM on a change
  status = { state, item };
  if (playingBtn) playingBtn.textContent = state === 'loading' ? '…' : '■';
  if (!pill) {
    if (!state) return;
    const box = Object.assign(document.createElement('div'), { className: 'zeva-status' });
    box.setAttribute('role', 'status');
    const btn = Object.assign(document.createElement('button'), { type: 'button', hidden: true });
    btn.setAttribute('aria-label', '읽기 멈추기');
    const mark = Object.assign(document.createElement('span'), { className: 'zeva-eq' });
    mark.append(...[1, 2, 3].map(() => document.createElement('i')));
    const label = document.createElement('span');
    btn.append(mark, label);
    btn.addEventListener('click', () => { if (cur) cur.muted = true; stopAll(); }); // stop, and keep a live reply from resuming
    box.append(btn);
    document.body.append(box);
    pill = { box, btn, label };
  }
  pill.btn.hidden = !state;
  if (!state) return;
  pill.btn.dataset.state = state;
  pill.label.textContent = statusLabel(state, item);
  // Sit just above zeta's input bar (textarea / Send, whichever is higher); 80px from the bottom if not found.
  const top = Math.min(innerHeight - 72, ...[...document.querySelectorAll('textarea[name="message"], button[aria-label="Send"]')]
    .map((e) => e.getBoundingClientRect().top).filter((t) => t > 0));
  pill.box.style.bottom = `${innerHeight - top + 8}px`;
}

// Never throws: in an orphaned script (extension reloaded) storage throws too, and the built-in fallback must still run.
function setLastError(v) {
  if (settings.lastError === v) return;
  try { chrome.storage.local.set({ lastError: v }); } catch {}
}

function fetchAudio(item) {
  const narrator = item.role === 'narrator';
  // async wrapper: sendMessage throws synchronously in an orphaned script (extension reloaded)
  return (async () => chrome.runtime.sendMessage({
    type: 'tts',
    role: item.role,
    text: item.text,
    direction: item.direction, // background turns it into a [cue] (unless switched off; never for the narrator)
    voice: narrator ? settings.narratorVoice : voiceOf(item.name, 'fish'), // '' = Fish's default voice
    speed: settings.rate,
  }))().catch((e) => ({ error: String(e?.message || e) }));
}

async function next() {
  const item = queue.shift();
  if (!item) {
    playing = false;
    setStatus('');
    resetBtn();
    return;
  }
  playing = true;
  prefetch(item);
  prefetch(queue[0]);
  const g = gen;
  try {
    await play(item, g);
  } catch (e) {
    console.warn('[zeva]', e);
  }
  if (g === gen) next();
}

const AUDIO_BLOCKED = '채팅 화면을 한 번 클릭해야 Fish Audio 음성을 재생할 수 있어요';

async function play(item, g) {
  if (!item.audio && settings.engine === 'fish') setLastError(`${AUDIO_BLOCKED} (내장 음성으로 대신 읽었어요)`);
  if (item.audio) {
    if (!item.ready) setStatus('loading', item);
    let r = await item.audio;
    if (g !== gen) return;
    if (r?.audio) {
      try {
        await playMp3(r.audio, g, item);
        return setLastError('');
      } catch {
        r = { error: audioCtx?.state === 'running'
          ? '받은 음성을 재생하지 못했어요' // e.g. a 200 that isn't decodable audio
          : AUDIO_BLOCKED };
      }
      if (g !== gen) return;
    }
    setLastError(`${r?.error || '알 수 없는 오류'} (내장 음성으로 대신 읽었어요)`);
  }
  return speakBuiltin(item);
}

async function playMp3(b64, g, item) {
  audioCtx ||= new AudioContext();
  // Without a user gesture in this frame resume() can stay pending forever: give it 1 s, then fall back.
  await Promise.race([audioCtx.resume(), new Promise((r) => setTimeout(r, 1000))]);
  if (audioCtx.state !== 'running') throw new Error('audio blocked');
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const buffer = await audioCtx.decodeAudioData(bytes.buffer);
  if (g !== gen) return;
  setStatus('speaking', item);
  return new Promise((resolve) => {
    source = audioCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(audioCtx.destination);
    source.onended = resolve;
    source.start();
  });
}

function speakBuiltin(item) {
  return new Promise((resolve) => {
    const u = new SpeechSynthesisUtterance(item.text);
    u.lang = 'ko-KR';
    u.rate = settings.rate;
    const voices = speechSynthesis.getVoices();
    const charVoice = voices.find((v) => v.name === voiceOf(item.name, 'builtin'));
    if (item.role === 'narrator') {
      // A different Korean voice if there is one, otherwise the same voice pitched down.
      const other = voices.find((v) => v.lang.startsWith('ko') && v.name !== (charVoice?.name || ''));
      if (other && charVoice) u.voice = other;
      else u.pitch = 0.7;
    } else if (charVoice) {
      u.voice = charVoice;
    }
    // Chrome sometimes never fires onend (network voices, long lines): also finish when nothing is queued or
    // speaking any more, and cancel after a generous limit (scaled for slow rates) so the queue can't stall.
    const done = () => { clearInterval(poll); clearTimeout(limit); resolve(); };
    // Timers only act on their own utterance: after a stop a newer line may be speaking, and cancel() is global.
    const poll = setInterval(() => { if (utterance !== u || (!speechSynthesis.speaking && !speechSynthesis.pending)) done(); }, 1000);
    const limit = setTimeout(() => { if (utterance === u) speechSynthesis.cancel(); done(); }, 5000 + item.text.length * 250 / Math.min(1, settings.rate));
    u.onend = u.onerror = done;
    setStatus('speaking', item);
    utterance = u; // keep a reference: Chrome can GC an unreferenced utterance and never fire onend
    speechSynthesis.speak(u);
  });
}

function stopAll() {
  gen++;
  queue = [];
  playing = false;
  speechSynthesis.cancel();
  try { source?.stop(); } catch {}
  source = null;
  setStatus('');
  resetBtn();
}

function resetBtn() {
  if (playingBtn) playingBtn.textContent = '▶';
  playingBtn = null;
}

// ---- ▶ buttons ----
function onPlay(btn, block) {
  // The user took over: mute the live reply; a reply only waiting to be seen finished is dropped.
  if (cur) { if (document.querySelector('[data-streaming-reply]')) cur.muted = true; else cur = null; }
  if (playingBtn === btn) return stopAll();
  stopAll();
  const name = block.querySelector(AVATAR)?.alt || '';
  const items = takeNew(parseSegments(blockRaw(block), false), new Set(), settings.readNarration);
  if (!items.length) return;
  playingBtn = btn;
  btn.textContent = '■';
  enqueue(items, name);
}

function addButtons() {
  for (const img of document.querySelectorAll(AVATAR)) {
    const block = img.parentElement.parentElement;
    if (block.closest('[data-streaming-reply]')) continue;
    const nameBox = block.querySelector(':scope > button + div > div');
    if (!nameBox || nameBox.querySelector('.zeva-play')) continue; // idempotent: rows are re-created on scroll
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'zeva-play';
    btn.textContent = '▶';
    btn.title = btn.ariaLabel = '대사 듣기';
    btn.style.cssText = 'margin-left:4px;padding:0 4px;font-size:11px;line-height:16px;color:rgba(255,255,255,.7);background:none;border:0;cursor:pointer';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      onPlay(btn, block);
    });
    nameBox.append(btn);
  }
}

// ---- card mode ("visual novel"): the streaming reply is hidden and shown as click-to-advance cards ----
const CONTROLS = 'button, a, input, textarea, select, [contenteditable]:not([contenteditable="false"])';
let card = null; // { key, list: speech items (all segments), shown, finished }
const cardRow = () => card && document.querySelector(`[data-key="${CSS.escape(card.key)}"]`);

const style = document.createElement('style');
style.textContent = `
[data-zeva-cards] > :not(.zeva-cards) { display: none !important; }
.zeva-cards { display: flex; flex-direction: column; gap: 8px; padding: 8px; cursor: pointer; }
.zeva-n { color: rgba(255,255,255,.6); font-style: italic; white-space: pre-wrap; padding: 0 4px; }
.zeva-c { display: flex; gap: 8px; align-items: flex-start; }
.zeva-c > img { width: 32px; height: 32px; border-radius: 50%; object-fit: cover; flex: none; }
/* full-width, click-through strip that centres the pill; the pill itself is one line, long names get an ellipsis */
.zeva-status { position: fixed; left: 0; right: 0; bottom: 80px; display: flex; justify-content: center; pointer-events: none; z-index: 2147483647; }
.zeva-status button { pointer-events: auto; white-space: nowrap; max-width: calc(100% - 24px); min-width: 0; display: flex; align-items: center; gap: 6px; font-size: 12px; color: #fff; background: rgba(30,31,35,.92); border: 1px solid rgba(255,255,255,.15); border-radius: 999px; padding: 4px 10px; cursor: pointer; }
.zeva-status button[hidden] { display: none; }
.zeva-status button[data-state=loading] { animation: zeva-pulse 1s ease-in-out infinite alternate; }
.zeva-status button > span:last-child { overflow: hidden; text-overflow: ellipsis; }
.zeva-eq { flex: none; display: none; align-items: flex-end; gap: 2px; height: 10px; }
.zeva-status button[data-state=speaking] .zeva-eq { display: inline-flex; }
.zeva-eq i { width: 2px; height: 100%; background: currentColor; animation: zeva-eq .8s ease-in-out infinite alternate; }
.zeva-eq i:nth-child(2) { animation-delay: -.3s; }
.zeva-eq i:nth-child(3) { animation-delay: -.6s; }
@keyframes zeva-pulse { to { opacity: .5; } }
@keyframes zeva-eq { from { transform: scaleY(.3); } }
@media (prefers-reduced-motion: reduce) { .zeva-status * { animation: none !important; } }
.zeva-name { font-size: 12px; color: rgba(255,255,255,.7); margin-bottom: 4px; }
.zeva-d { display: inline-block; max-width: 506px; background: #2b2c30; color: #fff; border-radius: 0 12px 12px 12px; padding: 8px 12px; white-space: pre-wrap; }
.zeva-more { display: flex; justify-content: space-between; align-items: center; color: rgba(255,255,255,.5); }
.zeva-more button { font-size: 11px; color: rgba(255,255,255,.7); background: rgba(255,255,255,.08); border: 0; border-radius: 12px; padding: 2px 8px; cursor: pointer; }`;
document.documentElement.append(style);

// Reveal everything: drop the cards, un-hide zeta's own rendering, never speak the rest.
function closeCards() {
  if (card && cur?.key === card.key) cur.muted = true;
  card = null;
  for (const row of document.querySelectorAll('[data-zeva-cards]')) row.removeAttribute('data-zeva-cards');
  for (const box of document.querySelectorAll('.zeva-cards')) box.remove();
}

function updateCards(groups, finished) {
  const list = groupItems(groups, !finished, new Set(), true);
  // Never shrink while streaming (e.g. a half-mounted re-render); the finished DOM always wins.
  if (finished || list.length >= card.list.length) card.list = list;
  card.shown = Math.min(card.shown, card.list.length);
  card.finished = finished;
  stepCards(false);
}

function stepCards(advance) {
  const r = cardStep(card.list.length, card.shown, card.finished, advance);
  if (r.close) { stopAll(); closeCards(); return; }
  card.shown = r.shown;
  if (r.reveal >= 0) {
    if (advance) stopAll();
    const item = card.list[r.reveal];
    if (settings.autoRead && (item.role === 'character' || settings.readNarration)) enqueue([{ ...item }], settings.currentCharacter);
  }
  renderCards();
}

// Idempotent: only touches the DOM when what is shown changed, so it can't feed the observer a loop.
function renderCards() {
  const row = cardRow();
  if (!row) return; // scrolled out of the virtualized list; re-attached when it comes back
  const indicator = cardIndicator(card.list.length, card.shown, card.finished);
  const shown = card.list.slice(0, card.shown);
  const sig = JSON.stringify([shown, indicator]);
  if (!row.hasAttribute('data-zeva-cards')) row.setAttribute('data-zeva-cards', '');
  let box = row.querySelector(':scope > .zeva-cards');
  if (box?.zevaSig === sig) return;
  if (!box) {
    box = document.createElement('div');
    box.className = 'zeva-cards';
    row.append(box);
  }
  box.zevaSig = sig;
  const el = (cls, text) => Object.assign(document.createElement('div'), { className: cls, textContent: text });
  const cards = shown.map((item) => {
    if (item.role === 'narrator') return el('zeva-n', item.text);
    const col = el('', '');
    col.append(el('zeva-name', item.name), el('zeva-d', item.text));
    if (!item.avatar) return col;
    const wrap = el('zeva-c', '');
    const img = Object.assign(document.createElement('img'), { alt: '' }); // decorative: the name is right next to it
    img.src = item.avatar;
    wrap.append(img, col);
    return wrap;
  });
  const all = Object.assign(document.createElement('button'), { type: 'button', textContent: '전부 보기' });
  all.addEventListener('click', (e) => { e.stopPropagation(); stopAll(); closeCards(); });
  const more = el('zeva-more', '');
  more.append(el('', indicator), all);
  box.replaceChildren(...cards, more);
}

// ---- streaming detection ----
let cur = null; // the reply being auto-read: { key, spoken: Set, muted }

function checkStreaming() {
  const el = document.querySelector('[data-streaming-reply]');
  if (el) {
    const key = el.closest('[data-key]')?.dataset.key;
    if (!cur || cur.key !== key) { // same key = same reply remounted after scrolling, keep what was spoken
      stopAll();
      closeCards();
      cur = { key, spoken: new Set(), muted: false };
      if (settings.cardMode) card = { key, list: [], shown: 0, finished: false };
    }
    // Walk the whole slide/row, not just the streaming wrapper, so bubbles finished outside it keep their order.
    // .swiper-slide first so a regenerate stream doesn't walk older slides.
    const root = el.closest('.swiper-slide, [data-key]') || el;
    if (card?.key === key) updateCards(rowGroups(root), false); // card mode speaks on reveal instead
    else if (settings.autoRead && !cur.muted) {
      enqueue(groupItems(rowGroups(root), true, cur.spoken, settings.readNarration), settings.currentCharacter);
    }
    return;
  }
  if (!cur) return;
  // No streaming row: either finished, or scrolled out of the virtualized list. Only a mounted
  // row without the attribute proves it finished; otherwise wait (a remount resumes above).
  const row = cur.key && document.querySelector(`[data-key="${CSS.escape(cur.key)}"]`);
  const groups = row ? rowGroups(row.querySelector('.swiper-slide-active') || row) : [];
  const isCard = card?.key === cur.key;
  // Wait until a character block is mounted. Card mode can't wait for one: zeta's rendering is hidden,
  // so a narration-only reply must still finish (any group counts).
  if (!(isCard ? groups.length : groups.some((g) => g.name))) return;
  // Read what the final DOM has that wasn't spoken yet (the last paragraph was withheld while streaming).
  if (isCard) updateCards(groups, true);
  else if (settings.autoRead && !cur.muted) {
    enqueue(groupItems(groups, false, cur.spoken, settings.readNarration), settings.currentCharacter);
  }
  cur = null;
}

// The user moved on (sent a message / switched room): drop a reply still waiting to be seen finished.
function dropStale() {
  if (!document.querySelector('[data-streaming-reply]')) cur = null;
}

function updateCharacter() {
  const imgs = document.querySelectorAll(AVATAR);
  const name = imgs[imgs.length - 1]?.alt;
  if (name && name !== settings.currentCharacter) {
    settings.currentCharacter = name;
    chrome.storage.local.set({ currentCharacter: name });
  }
}

let scheduled = false;
new MutationObserver((muts) => {
  if (scheduled || muts.every((m) => pill?.box.contains(m.target))) return; // the pill's own updates need no pass
  scheduled = true;
  // setTimeout, not rAF: rAF stops in hidden tabs and a whole reply could stream by unread
  setTimeout(() => {
    scheduled = false;
    checkStreaming();
    if (card) renderCards(); // re-attach if React re-created the row
    addButtons(); // adding a button triggers one more pass, which finds nothing to add: no loop
    updateCharacter();
  }, 50);
}).observe(document.body, { childList: true, subtree: true, characterData: true });

window.addEventListener('hashchange', () => { stopAll(); closeCards(); cur = null; }); // room switch without reloading the frame

// ---- stop on user send; also unlock audio while we have a user gesture in this frame ----
function onUserGesture() {
  if (settings.engine === 'fish') (audioCtx ||= new AudioContext()).resume();
}
document.addEventListener('click', (e) => {
  onUserGesture();
  if (e.target.closest?.('button[aria-label="Send"]')) { stopAll(); closeCards(); dropStale(); return; }
  // Card mode: a click in the message list (not on a control) shows the next card.
  if (card && !e.target.closest?.(CONTROLS) && cardRow()?.parentElement.contains(e.target)) {
    if (!getSelection().isCollapsed) return; // the click that ends a text-selection drag
    stepCards(true);
  }
}, true);
document.addEventListener('keydown', (e) => {
  onUserGesture();
  if (e.key === 'Enter' && !e.shiftKey && e.target.matches?.('textarea[name="message"]')) { stopAll(); closeCards(); dropStale(); }
  // Space advances cards unless typing; buttons are excluded too so Space doesn't also press a focused button (e.g. Send).
  if (card && e.key === ' ' && !e.repeat && !e.target.closest?.(CONTROLS) && cardRow()) {
    e.preventDefault();
    stepCards(true);
  }
}, true);
