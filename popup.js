const DEFAULTS = { autoRead: true, engine: 'builtin', fishKey: '', fishModel: 's3-pro-free', sendCue: false, voices: {}, voicePool: [], poolSeeded: false, cast: [], profiles: {}, cardMode: false, lastError: '', tab: 'dash', collapsed: [] };
const $ = (id) => document.getElementById(id);
let s = { ...DEFAULTS };

const save = (patch) => { Object.assign(s, patch); return chrome.storage.local.set(patch); };
// Changes one entry of a stored object/list over a fresh read, one write at a time: the content script (any tab) saves
// voices too, and writing the whole value from memory would erase what it saved meanwhile.
// shortcut: the content script's own get->set (a few ms) can still race this one; see setEntry in content.js.
let writes = Promise.resolve();
const update = (key, change, extra = {}) => (writes = writes.then(async () => {
  const { [key]: cur } = await chrome.storage.local.get({ [key]: DEFAULTS[key] });
  await save({ [key]: change(cur), ...extra });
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
const ICONS = { play: 'M5 3.5v9l7.5-4.5z', x: 'M4.5 4.5l7 7M11.5 4.5l-7 7' };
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

// ---- previews ----
let audio = null;
function playUrl(src) {
  audio?.pause();
  audio = new Audio(src);
  audio.play().catch(() => setStatus('받은 음성을 재생하지 못했어요'));
}

async function previewFish(voice, name) {
  setStatus('불러오는 중...', true);
  const text = `안녕? ${name ? `나는 ${name}. ` : ''}이 목소리로 대사를 읽어 줄게.`;
  const r = await chrome.runtime.sendMessage({ type: 'tts', text, direction: '환하게 웃으며 인사하듯', voice })
    .catch(() => null);
  setStatus(r?.audio ? '' : r?.error || '미리 듣기에 실패했어요 (확장을 다시 열어 주세요)');
  if (r?.audio) playUrl(`data:audio/mpeg;base64,${r.audio}`);
}

function previewBuiltin(voiceName, name) {
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(`안녕? 나는 ${name}. 이 목소리로 대사를 읽어 줄게.`);
  u.lang = 'ko-KR';
  u.voice = speechSynthesis.getVoices().find((v) => v.name === voiceName) || null;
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
      iconButton('play', `${name} 미리 듣기`, () => (fish ? previewFish(fishVoice(voice(), name), name) : previewBuiltin(voice(), name))));
    const controls = fish ? fishControl(name, voice(), setVoice) : [builtinControl(name, voice(), setVoice)];
    return el('div', { className: 'card cast', role: 'group', ariaLabel: name }, head, ...controls);
  }));
}

// ---- 내 목소리 목록 ----
let seedTried = false;
// Pool voices as [[label, voices]] for 여성, 남성, 미지정 (empty groups left out). Display only: the stored order is unchanged.
const byGenderGroup = (pool) => [['f', '여성'], ['m', '남성'], ['', '미지정']]
  .map(([g, label]) => [label, pool.filter((v) => (GENDERS[v.gender] ? v.gender : '') === g)]).filter(([, vs]) => vs.length);
function renderPool() {
  // A re-render (e.g. after a gender change by keyboard) keeps focus on the same control.
  const focused = $('pool').contains(document.activeElement) && document.activeElement.ariaLabel;
  $('poolCount').textContent = s.voicePool.length || '';
  $('pool').replaceChildren(...byGenderGroup(s.voicePool).flatMap(([label, vs]) => [
    el('div', { className: 'group', role: 'heading', ariaLevel: '3' }, label, el('span', { className: 'chip', textContent: vs.length })),
    ...vs.map((v) => el('div', { className: 'item row' },
      el('span', { className: 'grow clamp', textContent: v.title, title: v.title }),
      genderSelect(v),
      iconButton('play', `${v.title} 미리 듣기`, () => (isHttps(v.sample) ? playUrl(v.sample) : previewFish(v.id, ''))), // sample: free
      // poolSeeded: an edited list (even emptied on purpose) is never refilled with the defaults
      iconButton('x', `${v.title} 목록에서 빼기`, () => update('voicePool', (p) => p.filter((x) => x.id !== v.id), { poolSeeded: true }))))]));
  if (focused) [...$('pool').querySelectorAll('select, button')].find((e) => e.ariaLabel === focused)?.focus();
  syncAdded();
  if (s.voicePool.length) $('poolHint').textContent = '';
  else if (!$('poolHint').textContent) $('poolHint').textContent = '비어 있어요. 아래 목소리 찾기에서 추가하세요. 비어 있으면 Fish Audio 대신 내장 목소리로 읽어요.';
}

// A pool voice's gender: auto-assignment gives a character whose gender is known a voice of the same gender first.
function genderSelect(v) {
  const select = el('select', { ariaLabel: `${v.title} 성별`, className: 'compact' },
    ...[['', '미지정'], ...Object.entries(GENDERS)].map(([g, l]) => new Option(l, g)));
  select.value = v.gender || '';
  select.onchange = () => update('voicePool', (p) => p.map((x) => (x.id === v.id ? { ...x, gender: select.value || undefined } : x)));
  return select;
}

// Fill a never-edited empty list once with the built-in default voices (no request, no key needed; also done on install).
function maybeSeed() {
  if (seedTried || s.voicePool.length || s.poolSeeded) return;
  seedTried = true;
  chrome.runtime.sendMessage({ type: 'seed' }).catch(() => {}); // the stored list arrives through storage.onChanged
}

// ---- 목소리 찾기 ----
$('search').onclick = async () => {
  $('results').replaceChildren();
  $('searchState').className = 'hint';
  $('searchState').textContent = '찾는 중…';
  const r = await chrome.runtime.sendMessage({ type: 'voices', query: $('query').value.trim() }).catch(() => null);
  if (!r?.items) {
    $('searchState').className = 'err';
    $('searchState').textContent = r?.error || '목소리를 불러오지 못했어요';
    return;
  }
  $('searchState').textContent = r.items.length ? '' : '결과가 없어요';
  $('results').replaceChildren(...r.items.map((v) => {
    const add = button('목록에 추가', `${v.title} 목록에 추가`, () => {
      const gender = genderWord(`${v.title} ${v.tags.join(' ')}`); // a guess, editable in the list
      const entry = { id: v.id, title: v.title, ...(isHttps(v.sample) && { sample: v.sample }), ...(gender && { gender }) };
      update('voicePool', (p) => (p.some((x) => x.id === v.id) ? p : [...p, entry]), { poolSeeded: true });
      add.disabled = true;
      add.textContent = '추가됨';
    });
    add.dataset.id = v.id;
    return el('div', { className: 'card result' },
      el('div', { className: 'row' }, el('span', { className: 'grow clamp name', textContent: v.title, title: v.title }), el('span', { className: 'chip', textContent: `♥ ${v.likes}` })),
      el('div', { className: 'meta', textContent: v.description || v.tags.join(' · ') }),
      el('div', { className: 'row' },
        iconButton('play', `${v.title} 미리 듣기`, () => (v.sample ? playUrl(v.sample) : previewFish(v.id, ''))), el('span', { className: 'grow' }), add));
  }));
  syncAdded();
};
// Search results' add buttons follow the list (a voice removed from it can be added again).
function syncAdded() {
  for (const b of $('results').querySelectorAll('button[data-id]')) {
    const added = s.voicePool.some((x) => x.id === b.dataset.id);
    b.disabled = added;
    b.textContent = added ? '추가됨' : '목록에 추가';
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
$('fishModel').onchange = (e) => save({ fishModel: e.target.value });
$('sendCue').onchange = (e) => save({ sendCue: e.target.checked });
$('cardMode').onchange = (e) => save({ cardMode: e.target.checked });

// The content script adds characters and assigns voices while the panel is open; don't redraw under the user's cursor.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const k of Object.keys(changes)) if (k in DEFAULTS) s[k] = changes[k].newValue ?? DEFAULTS[k];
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
  audio?.pause(); // a preview doesn't play on in a hidden panel
  speechSynthesis.cancel();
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
  s = stored;
  showTab(tabs.find((t) => t.dataset.tab === s.tab) || tabs[0]); // both panels start hidden: no flash of the wrong tab
  showFolds();
  render();
  maybeSeed();
});
