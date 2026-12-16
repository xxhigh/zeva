const DEFAULTS = { autoRead: true, engine: 'builtin', fishKey: '', fishModel: 's3-pro-free', sendCue: false, voices: {}, voicePool: [], poolSeeded: false, cast: [], profiles: {}, cardMode: false, lastError: '', tab: 'dash', collapsed: [], poolTab: 'f' };
const $ = (id) => document.getElementById(id);
let s = { ...DEFAULTS };

const save = (patch) => { Object.assign(s, patch); return chrome.storage.local.set(patch); };
// Changes one entry of a stored object/list over a fresh read, one write at a time: the content script (any tab) saves
// voices too, and writing the whole value from memory would erase what it saved meanwhile.
// shortcut: the content script's own get->set (a few ms) can still race this one; see setEntry in content.js.
let writes = Promise.resolve();
const update = (key, change, extra = {}) => (writes = writes.then(async () => {
  const { [key]: cur } = await chrome.storage.local.get({ [key]: DEFAULTS[key] });
  await save({ [key]: change(key === 'voicePool' ? cleanPool(cur) : cur), ...extra });
}).catch(() => {}));
// What (자동 배정) would give now, by the content script's rule, so its preview plays that voice.
const autoVoice = (name) => pickVoice(name, s.voicePool,
  s.cast.filter((c) => c.name !== name).map((c) => s.voices[c.name]?.fish).filter(isVoiceId), s.profiles[name]?.gender);
const GENDERS = { f: '여성', m: '남성' };
const fishVoice = (v, name) => (isVoiceId(v) ? v : autoVoice(name)); // a malformed stored ID is replaced like none
const isHttps = (u) => /^https:/.test(u || '');
const idError = (id) => (id && !isVoiceId(id) ? '목소리 ID 형식이 아니에요 (예: 9a9cf47702da476aa4629e2506d4a857)' : '');
// Everything from storage or the API goes in as text/properties, never as HTML.
const el = (tag, props = {}, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };
const button = (textContent, ariaLabel, onclick) => el('button', { type: 'button', textContent, ariaLabel, onclick });
const ICONS = { play: 'M5 3.5v9l7.5-4.5z', stop: 'M4.5 4.5h7v7h-7z', loading: 'M2.6 8a1.4 1.4 0 1 0 2.8 0a1.4 1.4 0 1 0-2.8 0M6.6 8a1.4 1.4 0 1 0 2.8 0a1.4 1.4 0 1 0-2.8 0M10.6 8a1.4 1.4 0 1 0 2.8 0a1.4 1.4 0 1 0-2.8 0', x: 'M4.5 4.5l7 7M11.5 4.5l-7 7', move: 'M3 5.5h9.5L10 3M13 10.5H3.5L6 13' };
function iconButton(name, ariaLabel, onclick) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name]);
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', name === 'play' ? 'i fill' : 'i');
  svg.setAttribute('aria-hidden', 'true');
  svg.append(path);
  const b = Object.assign(button('', ariaLabel, onclick), { className: 'icon', title: ariaLabel });
  b.append(svg);
  return b;
}

// The status bar line: preview progress (busy, grey) or an error (red). Class and text always change together.
function setStatus(text, busy = false) {
  $('error').className = busy ? 'busy' : '';
  $('error').textContent = text;
}
$('dismiss').onclick = () => setStatus(''); // hides what is shown; the next error shows again

// ---- previews: one at a time; every ▶ toggles to ■ (stop) ----
// The playing preview is keyed by what it previews ('cast:<engine>:<name>', 'pool:<id>', 'result:<id>'), not by the button node:
// lists are re-rendered on storage changes while it plays, and the new button for the same key shows ■ and stops it.
let playing = null; // { key, stop, loading? }
const finish = (me) => { if (playing === me) { playing = null; syncPlayButtons(); } }; // ended/failed on its own
function stopPreview() {
  const p = playing;
  playing = null;
  p?.stop();
  syncPlayButtons();
}
function togglePreview(key, start) {
  const same = playing?.key === key;
  stopPreview();
  if (!same) start(key);
  syncPlayButtons();
}
// A preview button's look follows `playing`: icon and label swap in place, so focus stays on it. The label change alone
// tells screen readers the state ("… 미리 듣기" / "… 미리 듣기 정지"), so no aria-pressed on top.
function showPlayState(b) {
  const state = playing?.key !== b.dataset.preview ? 'play' : playing.loading ? 'loading' : 'stop'; // loading: ··· (cancels)
  b.ariaLabel = b.title = b.dataset.label + { play: '', stop: ' 정지', loading: ' 불러오는 중, 누르면 취소' }[state];
  b.querySelector('path').setAttribute('d', ICONS[state]);
  b.classList.toggle('loading', state === 'loading');
}
function syncPlayButtons() {
  const bs = [...document.querySelectorAll('button[data-preview]')];
  // its row is gone (voice removed or moved to the other list, new search, character gone): stop, never an orphan sound.
  // A hidden tab's buttons still exist, so switching to 설정 keeps it playing.
  if (playing && !bs.some((b) => b.dataset.preview === playing.key)) return stopPreview();
  bs.forEach(showPlayState);
}
function asPreview(b, key) {
  b.dataset.preview = key;
  b.dataset.label = b.ariaLabel;
  showPlayState(b);
  return b;
}
const previewButton = (key, label, start) => asPreview(iconButton('play', label, () => togglePreview(key, start)), key);

function playUrl(src, key) {
  const a = new Audio(src);
  const me = (playing = { key, stop: () => a.pause() });
  // error fires before play() rejects; a user stop (pause -> AbortError) is no longer `playing` and stays silent
  const fail = () => { if (playing === me) { setStatus('받은 음성을 재생하지 못했어요'); finish(me); } };
  a.onended = () => finish(me);
  a.onerror = fail;
  a.play().catch(fail);
}

// Stop while loading drops the answer (still billed by Fish: the request can't be called back); one request per ▶ press.
async function previewFish(voice, name, key) {
  const me = (playing = { key, loading: true, stop: () => showError() }); // drop 불러오는 중, keep a real last error
  setStatus('불러오는 중...', true);
  const text = `안녕? ${name ? `나는 ${name}. ` : ''}이 목소리로 대사를 읽어 줄게.`;
  const r = await chrome.runtime.sendMessage({ type: 'tts', text, direction: '환하게 웃으며 인사하듯', voice })
    .catch(() => null);
  if (playing !== me) return;
  setStatus(r?.audio ? '' : r?.error || '미리 듣기에 실패했어요 (확장을 다시 열어 주세요)');
  if (!r?.audio) return finish(me);
  playUrl(`data:audio/mpeg;base64,${r.audio}`, key);
  syncPlayButtons();
}

function previewBuiltin(voiceName, name, key) { // a preview of ours still speaking was cancelled by stopPreview()
  const u = new SpeechSynthesisUtterance(`안녕? 나는 ${name}. 이 목소리로 대사를 읽어 줄게.`);
  u.lang = 'ko-KR';
  u.voice = speechSynthesis.getVoices().find((v) => v.name === voiceName) || null;
  // Chrome sometimes never fires onend: a generous limit (as in content.js) so the button can't stay ■ for good.
  const limit = setTimeout(() => { if (playing === me) speechSynthesis.cancel(); finish(me); }, 5000 + u.text.length * 250);
  const me = (playing = { key, stop: () => { clearTimeout(limit); speechSynthesis.cancel(); } });
  u.onend = u.onerror = () => { clearTimeout(limit); finish(me); };
  speechSynthesis.speak(u);
}

// ---- voice controls ----
// Fish: a select of 내 목소리 목록 plus a field for a raw voice ID; both write the same stored value.
function fishControl(name, value, onSave) {
  const groups = byGenderGroup(s.voicePool).map(([label, vs]) => el('optgroup', { label }, ...vs.map((v) => new Option(v.title, v.id))));
  const extra = value && !s.voicePool.some((v) => v.id === value) ? [new Option(`ID ${value.slice(0, 8)}…`, value)] : [];
  const select = el('select', { className: 'grow', ariaLabel: `${name} 목소리` }, new Option('(자동 배정)', ''), ...groups, ...extra);
  select.value = value;
  select.onchange = () => onSave(select.value);
  const raw = el('input', { type: 'text', className: 'grow', placeholder: '목소리 ID 붙여넣기', autocomplete: 'off', ariaLabel: `${name} 목소리 ID` });
  raw.oninput = () => setStatus(idError(raw.value.trim()));
  // Saved once the entry is done (change) or pasted, not per keystroke: a partly typed ID can already look valid.
  raw.onchange = () => {
    const id = raw.value.trim();
    if (id && isVoiceId(id)) onSave(id);
  };
  raw.onpaste = () => setTimeout(() => { raw.oninput(); raw.onchange(); }); // the value is in only after the event
  return [select, el('details', { className: 'idbox' }, el('summary', { textContent: 'ID로 지정' }), raw)];
}

function builtinControl(name, value, onSave) {
  const options = [['', '기본'], ...speechSynthesis.getVoices().filter((v) => v.lang.startsWith('ko')).map((v) => [v.name, v.name])];
  const select = el('select', { className: 'grow', ariaLabel: `${name} 목소리` }, ...options.map(([v, l]) => new Option(l, v)));
  select.value = value;
  select.onchange = () => onSave(select.value);
  return select;
}

// Built-in engine: the Fish-only dashboard parts give way to a hint pointing at 설정.
const showEngine = () => {
  $('fishSettings').hidden = $('fishVoices').hidden = $('autoHint').hidden = s.engine !== 'fish';
  $('fishOnly').hidden = s.engine === 'fish';
  // Their stop buttons are hidden with the Fish parts, so the sound must not outlive them.
  if (s.engine !== 'fish' && /^(pool|result):/.test(playing?.key)) stopPreview();
};
function renderVoices() {
  const fish = s.engine === 'fish';
  showEngine();
  $('castHint').hidden = s.cast.length > 0;
  $('cast').replaceChildren(...s.cast.map(({ name, avatar }) => {
    const voice = () => s.voices[name]?.[s.engine] || '';
    const engine = s.engine;
    // auto: false = the user's choice, never replaced by zeva (content.js marks its own picks auto: true)
    const setVoice = (v) => update('voices', (vs) => ({ ...vs, [name]: { ...vs[name], [engine]: v, ...(engine === 'fish' && { auto: false }) } }));
    const initial = () => el('span', { className: 'avatar ph', ariaHidden: 'true', textContent: [...name][0] || '?' });
    const img = /^https:/.test(avatar) && el('img', { className: 'avatar', src: avatar, alt: '' });
    if (img) img.onerror = () => img.replaceWith(initial()); // not the browser's broken-image icon
    const head = el('div', { className: 'row' }, img || initial(),
      el('span', { className: 'grow clamp name', textContent: name, title: name }),
      previewButton(`cast:${engine}:${name}`, `${name} 미리 듣기`, (key) => (fish ? previewFish(fishVoice(voice(), name), name, key) : previewBuiltin(voice(), name, key))));
    const controls = fish ? fishControl(name, voice(), setVoice) : [builtinControl(name, voice(), setVoice)];
    return el('div', { className: 'card cast', role: 'group', ariaLabel: name }, head, ...controls);
  }));
  syncPlayButtons();
}

// ---- 내 목소리 목록 ----
let seedTried = false;
// Pool voices as [[label, voices]] for the voice selects' optgroups (empty groups left out). The stored order is unchanged.
function byGenderGroup(pool) {
  const lists = poolLists(pool);
  return [['f', '여성'], ['m', '남성'], ['', '분류 필요']].map(([g, label]) => [label, lists[g]]).filter(([, vs]) => vs.length);
}
// One stored list (voicePool, gender per voice); the panel shows 여성 / 남성 as two lists. Moving or classifying a voice
// only sets its gender, in place. poolSeeded: an edited list (even emptied on purpose) is never refilled with the defaults.
const setGender = (v, gender) => update('voicePool', (p) => p.map((x) => (x.id === v.id ? { ...x, gender } : x)), { poolSeeded: true });
const removeVoice = (v) => update('voicePool', (p) => p.filter((x) => x.id !== v.id), { poolSeeded: true });
const previewPool = (v) => (key) => (isHttps(v.sample) ? playUrl(v.sample, key) : previewFish(v.id, '', key)); // sample: free
const poolPreview = (v) => asPreview(poolButton('play', `${v.title} 미리 듣기`, () => togglePreview(`pool:${v.id}`, previewPool(v))), `pool:${v.id}`);
// A mouse click right after a re-render would hit the row that slid under the pointer (double-click on ⇄ or ✕): ignored.
// Keyboard activation (detail 0) always counts.
let poolRenderedAt = 0;
function poolButton(kind, label, action) {
  const onclick = (e) => { if (!e.detail || performance.now() - poolRenderedAt > 300) action(); };
  const b = GENDERS[kind] ? button(GENDERS[kind], label, onclick) : iconButton(kind, label, onclick);
  b.dataset.kind = kind; // focus restore finds the same button in the next row
  return b;
}
const rowsOf = (box) => [...box.querySelectorAll('.item')];
function renderPool() {
  // A re-render keeps focus: on the same control if it is still there, else (its row moved to the other list or was
  // removed) on the same button of the row now in its place, else on the list switch.
  const a = document.activeElement;
  const box = ['pool', 'unsorted'].map($).find((b) => b.contains(a) && a.dataset.kind);
  const lists = poolLists(s.voicePool);
  const tab = s.poolTab === 'm' ? 'm' : 'f';
  const focus = box && { label: a.ariaLabel, kind: a.dataset.kind, box, tab, index: rowsOf(box).indexOf(a.closest('.item')) };
  poolRenderedAt = performance.now();
  const other = tab === 'f' ? 'm' : 'f';
  $('poolCount').textContent = s.voicePool.length || '';
  for (const g of ['f', 'm']) {
    document.querySelector(`input[name=poolTab][value=${g}]`).checked = g === tab;
    $(`poolTab-${g}`).textContent = `${GENDERS[g]} ${lists[g].length}`;
  }
  $('pool').replaceChildren(...lists[tab].map((v) => el('div', { className: 'item row' },
    el('span', { className: 'grow clamp', textContent: v.title, title: v.title }),
    poolPreview(v),
    poolButton('move', `${v.title} ${GENDERS[other]} 목록으로 옮기기`, () => setGender(v, other)),
    poolButton('x', `${v.title} 목록에서 빼기`, () => removeVoice(v)))));
  if (!lists[tab].length) $('pool').append(el('p', { className: 'hint', textContent: `${GENDERS[tab]} 목록이 비어 있어요. 아래 목소리 찾기에서 추가하세요.` }));
  $('unsorted').hidden = !lists[''].length;
  $('unsortedList').replaceChildren(...lists[''].map((v) => el('div', { className: 'item row' },
    el('span', { className: 'grow clamp', textContent: v.title, title: v.title }),
    poolButton('f', `${v.title} 여성 목록에 넣기`, () => setGender(v, 'f')),
    poolButton('m', `${v.title} 남성 목록에 넣기`, () => setGender(v, 'm')),
    poolPreview(v),
    poolButton('x', `${v.title} 목록에서 빼기`, () => removeVoice(v)))));
  $('poolCard').hidden = !s.voicePool.length;
  if (focus) {
    // never onto a row of a list other than the one the user was in (the list choice is per panel, so it can't change here)
    const rows = focus.tab === tab ? rowsOf(focus.box) : [];
    const same = rows.flatMap((r) => [...r.querySelectorAll('button')]).find((b) => b.ariaLabel === focus.label);
    const next = (rows[focus.index] || rows[focus.index - 1])?.querySelector(`[data-kind=${focus.kind}]`);
    (same || next || ($('poolCard').hidden ? $('query') : document.querySelector('input[name=poolTab]:checked'))).focus();
  }
  syncAdded();
  syncPlayButtons();
  if (s.voicePool.length) $('poolHint').textContent = '';
  else if (!$('poolHint').textContent) $('poolHint').textContent = '비어 있어요. 아래 목소리 찾기에서 추가하세요. 비어 있으면 Fish Audio 대신 내장 목소리로 읽어요.';
}
for (const r of document.querySelectorAll('input[name=poolTab]')) r.onchange = () => { save({ poolTab: r.value }); renderPool(); };

// Fill a never-edited empty list once with the built-in default voices (no request, no key needed; also done on install).
function maybeSeed() {
  if (seedTried || s.voicePool.length || s.poolSeeded) return;
  seedTried = true;
  chrome.runtime.sendMessage({ type: 'seed' }).catch(() => {}); // the stored list arrives through storage.onChanged
}

// ---- 목소리 찾기 ----
let searchSeq = 0;
$('search').onclick = async () => {
  $('results').replaceChildren();
  syncPlayButtons(); // a result preview stops with its results
  $('searchState').className = 'hint';
  $('searchState').textContent = '찾는 중…';
  const n = ++searchSeq;
  const r = await chrome.runtime.sendMessage({ type: 'voices', query: $('query').value.trim() }).catch(() => null);
  if (n !== searchSeq) return; // an older search answering late doesn't replace newer results
  if (!r?.items) {
    $('searchState').className = 'err';
    $('searchState').textContent = r?.error || '목소리를 불러오지 못했어요';
    return;
  }
  $('searchState').textContent = r.items.length ? '' : '결과가 없어요';
  $('results').replaceChildren(...r.items.map((v) => {
    const guess = genderWord(`${v.title} ${v.tags.join(' ')} ${v.description}`); // only highlights a button; the user picks
    const play = previewButton(`result:${v.id}`, `${v.title} 미리 듣기`, (key) => (v.sample ? playUrl(v.sample, key) : previewFish(v.id, '', key)));
    const adds = ['f', 'm'].map((gender) => {
      const b = button(`${GENDERS[gender]}에 추가`, `${v.title} ${GENDERS[gender]}에 추가`, () => {
        const entry = { id: v.id, title: v.title, ...(isHttps(v.sample) && { sample: v.sample }), gender };
        update('voicePool', (p) => (p.some((x) => x.id === v.id) ? p : [...p, entry]), { poolSeeded: true });
        play.focus(); // the add buttons give way to the "… 목록에 있음" chip
      });
      b.classList.add('add', ...(gender === guess ? ['primary'] : []));
      return b;
    });
    const card = el('div', { className: 'card result' },
      el('div', { className: 'row' }, el('span', { className: 'grow clamp name', textContent: v.title, title: v.title }), el('span', { className: 'chip', textContent: `♥ ${v.likes}` })),
      el('div', { className: 'meta', textContent: v.description || v.tags.join(' · ') }),
      el('div', { className: 'row' }, play, el('span', { className: 'grow' }), el('span', { className: 'chip in-list', hidden: true }), ...adds));
    card.dataset.id = v.id;
    return card;
  }));
  syncAdded();
  syncPlayButtons();
};
// Search results follow the list: a voice in it shows which list instead of the add buttons (moved: the chip changes;
// removed: it can be added again).
function syncAdded() {
  for (const card of $('results').querySelectorAll('[data-id]')) {
    const v = s.voicePool.find((x) => x.id === card.dataset.id);
    const chip = card.querySelector('.in-list');
    chip.hidden = !v;
    chip.textContent = !v ? '' : poolGender(v) ? `${GENDERS[poolGender(v)]} 목록에 있음` : '목록에 있음 (분류 필요)';
    for (const b of card.querySelectorAll('button.add')) b.hidden = !!v;
  }
}
$('query').onkeydown = (e) => { if (e.key === 'Enter') $('search').click(); };

// ---- settings ----
const SETTINGS = ['autoRead', 'engine', 'fishKey', 'fishModel', 'sendCue', 'cardMode'];
// Also run on storage changes (the side panel stays open while other tabs/the panel of another window change things);
// the control the user is in is left alone, so typing isn't disturbed.
function renderSettings() {
  const set = (e, prop, v) => { if (e && e !== document.activeElement) e[prop] = v; };
  set($('autoRead'), 'checked', s.autoRead);
  set(document.querySelector(`input[name=engine][value=${s.engine}]`) || document.querySelector('input[name=engine]'), 'checked', true);
  set($('fishKey'), 'value', s.fishKey);
  set($('fishModel'), 'value', s.fishModel);
  set($('sendCue'), 'checked', s.sendCue);
  set($('cardMode'), 'checked', s.cardMode);
}
const showError = () => setStatus(s.lastError ? `최근 오류: ${s.lastError}` : '');
function render() {
  renderSettings();
  showError();
  renderVoices();
  renderPool();
}

$('autoRead').onchange = (e) => save({ autoRead: e.target.checked });
for (const r of document.querySelectorAll('input[name=engine]')) r.onchange = (e) => { save({ engine: e.target.value, lastError: '' }); setStatus(''); renderVoices(); };
$('fishKey').oninput = (e) => save({ fishKey: e.target.value.trim() }); // input, not change: closing the panel may fire no change
$('showKey').onclick = (e) => {
  const show = $('fishKey').type === 'password';
  $('fishKey').type = show ? 'text' : 'password';
  e.currentTarget.textContent = show ? '숨김' : '보기';
  e.currentTarget.setAttribute('aria-pressed', show);
};
$('fishModel').onchange = (e) => save({ fishModel: e.target.value });
$('sendCue').onchange = (e) => save({ sendCue: e.target.checked });
$('cardMode').onchange = (e) => save({ cardMode: e.target.checked });

// The content script adds characters and assigns voices while the panel is open; don't redraw under the user's cursor.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  // poolTab: which list this panel shows is its own; another panel switching must not swap the rows under this one
  for (const k of Object.keys(changes)) if (k in DEFAULTS && k !== 'poolTab') s[k] = changes[k].newValue ?? DEFAULTS[k];
  if (changes.voicePool) s.voicePool = cleanPool(s.voicePool);
  if (SETTINGS.some((k) => k in changes)) renderSettings();
  if (changes.lastError) showError();
  if (changes.engine) showEngine(); // not deferred: only visibility, nothing under the cursor
  if (changes.voicePool) renderPool();
  if (changes.cast || changes.voices || changes.voicePool || changes.profiles || changes.engine) redrawVoices();
});
// A redraw is skipped only while the user is in a character voice control of the focused panel (an open native select
// keeps focus, so it isn't closed under them). It runs once focus leaves those controls or the panel (back to the chat),
// or the panel is hidden. If hasFocus() were false with a dropdown open, the worst case is a redraw that closes it.
let redrawPending = false;
function redrawVoices() {
  redrawPending = document.hasFocus() && !!document.activeElement?.closest('#cast');
  if (!redrawPending) renderVoices();
}
// After focus has moved: re-sync a settings control skipped while focused (setting .value fires no input/change, so no
// save loop), and run a pending redraw.
const resync = () => setTimeout(() => { renderSettings(); if (redrawPending) redrawVoices(); });
document.addEventListener('focusout', resync);
window.addEventListener('blur', resync);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'hidden') return;
  stopPreview(); // a preview doesn't play on in a hidden panel (a built-in one is cancelled by its stop)
  if (redrawPending) { redrawPending = false; renderVoices(); }
});

// ---- tabs (대시보드 / 설정): the last one is remembered ----
const tabs = [...document.querySelectorAll('[role=tab]')];
function showTab(tab) {
  for (const t of tabs) {
    t.ariaSelected = String(t === tab);
    t.tabIndex = t === tab ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = t !== tab;
  }
}
for (const t of tabs) t.onclick = () => { showTab(t); save({ tab: t.dataset.tab }); };
tabs[0].parentElement.onkeydown = (e) => {
  const i = tabs.indexOf(document.activeElement);
  const j = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
  if (i < 0 || j === undefined) return;
  e.preventDefault();
  const t = tabs[(j + tabs.length) % tabs.length];
  t.click();
  t.focus();
};
// Dashboard sections fold from their header; folded ones are remembered (ids of the section bodies).
const toggles = [...document.querySelectorAll('.sec-toggle')];
function showFolds() {
  for (const b of toggles) {
    const open = !s.collapsed.includes(b.getAttribute('aria-controls'));
    b.ariaExpanded = String(open);
    $(b.getAttribute('aria-controls')).hidden = !open;
  }
}
for (const b of toggles) b.onclick = () => {
  const id = b.getAttribute('aria-controls');
  save({ collapsed: s.collapsed.includes(id) ? s.collapsed.filter((x) => x !== id) : [...s.collapsed, id] });
  showFolds();
};
$('toSettings').onclick = () => { $('tabSettings').click(); document.querySelector('input[name=engine]:checked')?.focus(); };

speechSynthesis.onvoiceschanged = redrawVoices; // voices load asynchronously
chrome.storage.local.get(DEFAULTS).then((stored) => {
  s = { ...stored, voicePool: cleanPool(stored.voicePool) };
  showTab(tabs.find((t) => t.dataset.tab === s.tab) || tabs[0]); // both panels start hidden: no flash of the wrong tab
  showFolds();
  render();
  maybeSeed();
});
