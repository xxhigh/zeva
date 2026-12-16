const DEFAULTS = { autoRead: true, engine: 'builtin', fishKey: '', fishModel: 's3-pro-free', sendCue: false, voices: {}, voicePool: [], poolSeeded: false, cast: [], profiles: {}, narratorVoice: '', rate: 1, readNarration: false, cardMode: false, lastError: '' };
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
const autoVoice = (name) => pickVoice(name || '내레이터', s.voicePool,
  [name ? s.narratorVoice : '', ...s.cast.filter((c) => c.name !== name).map((c) => s.voices[c.name]?.fish)].filter(isVoiceId),
  name && s.profiles[name]?.gender);
const GENDERS = { f: '여성', m: '남성' };
const fishVoice = (v, name) => (isVoiceId(v) ? v : autoVoice(name)); // a malformed stored ID is replaced like none
const isHttps = (u) => /^https:/.test(u || '');
const idError = (id) => (id && !isVoiceId(id) ? '목소리 ID 형식이 아니에요 (예: 9a9cf47702da476aa4629e2506d4a857)' : '');
// Everything from storage or the API goes in as text/properties, never as HTML.
const el = (tag, props = {}, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };
const button = (textContent, ariaLabel, onclick) => el('button', { type: 'button', textContent, ariaLabel, onclick });

// ---- previews ----
let audio = null;
function playUrl(src) {
  audio?.pause();
  audio = new Audio(src);
  audio.play().catch(() => { $('error').textContent = '받은 음성을 재생하지 못했어요'; });
}

async function previewFish(voice, name) {
  $('error').textContent = '불러오는 중...';
  const text = `안녕? 나는 ${name || '내레이터'}. 이 목소리로 대사를 읽어 줄게.`;
  const r = await chrome.runtime.sendMessage({ type: 'tts', role: 'character', text, direction: '밝고 친근하게 인사하듯', voice, speed: s.rate })
    .catch(() => null);
  $('error').textContent = r?.audio ? '' : r?.error || '미리 듣기에 실패했어요 (확장을 다시 열어 주세요)';
  if (r?.audio) playUrl(`data:audio/mpeg;base64,${r.audio}`);
}

function previewBuiltin(voiceName, name) {
  speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(`안녕? 나는 ${name}. 이 목소리로 대사를 읽어 줄게.`);
  u.lang = 'ko-KR';
  u.rate = s.rate;
  u.voice = speechSynthesis.getVoices().find((v) => v.name === voiceName) || null;
  speechSynthesis.speak(u);
}

// ---- voice controls ----
// Fish: a select of 내 목소리 목록 plus a field for a raw voice ID; both write the same stored value.
function fishControl(value, onSave) {
  const groups = byGenderGroup(s.voicePool).map(([label, vs]) => el('optgroup', { label }, ...vs.map((v) => new Option(v.title, v.id))));
  const extra = value && !s.voicePool.some((v) => v.id === value) ? [new Option(`ID ${value.slice(0, 8)}…`, value)] : [];
  const select = el('select', { className: 'grow', ariaLabel: '목소리' }, new Option('(자동 배정)', ''), ...groups, ...extra);
  select.value = value;
  select.onchange = () => onSave(select.value);
  const raw = el('input', { type: 'text', className: 'grow', placeholder: '목소리 ID 붙여넣기', autocomplete: 'off', ariaLabel: '목소리 ID' });
  raw.oninput = () => { $('error').textContent = idError(raw.value.trim()); };
  // Saved once the entry is done (change) or pasted, not per keystroke: a partly typed ID can already look valid.
  raw.onchange = () => {
    const id = raw.value.trim();
    if (id && isVoiceId(id)) onSave(id);
  };
  raw.onpaste = () => setTimeout(() => { raw.oninput(); raw.onchange(); }); // the value is in only after the event
  return [select, raw];
}

function builtinControl(value, onSave) {
  const options = [['', '기본'], ...speechSynthesis.getVoices().filter((v) => v.lang.startsWith('ko')).map((v) => [v.name, v.name])];
  const select = el('select', { className: 'grow', ariaLabel: '목소리' }, ...options.map(([v, l]) => new Option(l, v)));
  select.value = value;
  select.onchange = () => onSave(select.value);
  return select;
}

const showEngine = () => { $('fishSettings').hidden = $('fishVoices').hidden = $('autoHint').hidden = s.engine !== 'fish'; };
function renderVoices() {
  const fish = s.engine === 'fish';
  showEngine();
  $('castHint').hidden = s.cast.length > 0;
  $('cast').replaceChildren(...s.cast.map(({ name, avatar }) => {
    const voice = () => s.voices[name]?.[s.engine] || '';
    const engine = s.engine;
    // auto: false = the user's choice, never replaced by zeva (content.js marks its own picks auto: true)
    const setVoice = (v) => update('voices', (vs) => ({ ...vs, [name]: { ...vs[name], [engine]: v, ...(engine === 'fish' && { auto: false }) } }));
    const head = el('div', { className: 'row' });
    if (/^https:/.test(avatar)) head.append(el('img', { className: 'avatar', src: avatar, alt: '' }));
    head.append(el('span', { className: 'grow', textContent: name }),
      button('미리 듣기', `${name} 미리 듣기`, () => (fish ? previewFish(fishVoice(voice(), name), name) : previewBuiltin(voice(), name))));
    const controls = fish ? fishControl(voice(), setVoice) : [builtinControl(voice(), setVoice)];
    return el('div', { className: 'item' }, head, ...controls.map((c) => el('div', { className: 'row' }, c)));
  }));
  const [select, raw] = fishControl(s.narratorVoice, (v) => save({ narratorVoice: v })); // its own key: nothing else to erase
  $('narrator').replaceChildren(el('div', { className: 'row' }, select, button('미리 듣기', '내레이터 미리 듣기', () => previewFish(fishVoice(s.narratorVoice, ''), ''))),
    el('div', { className: 'row' }, raw));
}

// ---- 내 목소리 목록 ----
let seedTried = false;
// Pool voices as [[label, voices]] for 여성, 남성, 미지정 (empty groups left out). Display only: the stored order is unchanged.
const byGenderGroup = (pool) => [['f', '여성'], ['m', '남성'], ['', '미지정']]
  .map(([g, label]) => [label, pool.filter((v) => (GENDERS[v.gender] ? v.gender : '') === g)]).filter(([, vs]) => vs.length);
function renderPool() {
  // A re-render (e.g. after a gender change by keyboard) keeps focus on the same control.
  const focused = $('pool').contains(document.activeElement) && document.activeElement.ariaLabel;
  $('pool').replaceChildren(...byGenderGroup(s.voicePool).flatMap(([label, vs]) => [el('div', { className: 'group', role: 'heading', ariaLevel: '3', textContent: label }), ...vs.map((v) => el('div', { className: 'item row' },
    el('span', { className: 'grow', textContent: v.title }),
    genderSelect(v),
    button('미리 듣기', `${v.title} 미리 듣기`, () => (isHttps(v.sample) ? playUrl(v.sample) : previewFish(v.id, ''))), // sample: free
    // poolSeeded: an edited list (even emptied on purpose) is never refilled with the defaults
    button('✕', `${v.title} 목록에서 빼기`, () => update('voicePool', (p) => p.filter((x) => x.id !== v.id), { poolSeeded: true }))))]));
  if (focused) [...$('pool').querySelectorAll('select, button')].find((e) => e.ariaLabel === focused)?.focus();
  syncAdded();
  if (s.voicePool.length) $('poolHint').textContent = '';
  else if (!$('poolHint').textContent) $('poolHint').textContent = '비어 있어요. 아래 목소리 찾기에서 추가하세요. 비어 있으면 Fish Audio 대신 내장 목소리로 읽어요.';
}

// A pool voice's gender: auto-assignment gives a character whose gender is known a voice of the same gender first.
function genderSelect(v) {
  const select = el('select', { ariaLabel: `${v.title} 성별`, style: 'flex: none; width: auto' },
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
  $('searchState').className = 'note';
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
    return el('div', { className: 'item' },
      el('div', { className: 'row' }, el('strong', { className: 'grow', textContent: v.title }), el('span', { className: 'meta', textContent: `♥ ${v.likes}` })),
      el('div', { className: 'meta', textContent: v.description || v.tags.join(' · ') }),
      el('div', { className: 'row' },
        button('미리 듣기', `${v.title} 미리 듣기`, () => (v.sample ? playUrl(v.sample) : previewFish(v.id, ''))), add));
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
const SETTINGS = ['autoRead', 'engine', 'fishKey', 'fishModel', 'sendCue', 'rate', 'readNarration', 'cardMode'];
// Also run on storage changes (the side panel stays open while other tabs/the panel of another window change things);
// the control the user is in is left alone, so typing isn't disturbed.
function renderSettings() {
  const set = (e, prop, v) => { if (e && e !== document.activeElement) e[prop] = v; };
  set($('autoRead'), 'checked', s.autoRead);
  set(document.querySelector(`input[name=engine][value=${s.engine}]`) || document.querySelector('input[name=engine]'), 'checked', true);
  set($('fishKey'), 'value', s.fishKey);
  set($('fishModel'), 'value', s.fishModel);
  set($('sendCue'), 'checked', s.sendCue);
  set($('rate'), 'value', s.rate);
  $('rateValue').textContent = `${Number(s.rate).toFixed(1)}x`;
  set($('readNarration'), 'checked', s.readNarration);
  set($('cardMode'), 'checked', s.cardMode);
}
const showError = () => { $('error').textContent = s.lastError ? `최근 오류: ${s.lastError}` : ''; };
function render() {
  renderSettings();
  showError();
  renderVoices();
  renderPool();
}

$('autoRead').onchange = (e) => save({ autoRead: e.target.checked });
for (const r of document.querySelectorAll('input[name=engine]')) r.onchange = (e) => { save({ engine: e.target.value, lastError: '' }); $('error').textContent = ''; renderVoices(); };
$('fishKey').oninput = (e) => save({ fishKey: e.target.value.trim() }); // input, not change: closing the panel may fire no change
$('fishModel').onchange = (e) => save({ fishModel: e.target.value });
$('sendCue').onchange = (e) => save({ sendCue: e.target.checked });
$('rate').oninput = (e) => { save({ rate: Number(e.target.value) }); $('rateValue').textContent = `${s.rate.toFixed(1)}x`; };
$('readNarration').onchange = (e) => save({ readNarration: e.target.checked });
$('cardMode').onchange = (e) => save({ cardMode: e.target.checked });

// The content script adds characters and assigns voices while the panel is open; don't redraw under the user's cursor.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  for (const k of Object.keys(changes)) if (k in DEFAULTS) s[k] = changes[k].newValue ?? DEFAULTS[k];
  if (SETTINGS.some((k) => k in changes)) renderSettings();
  if (changes.lastError) showError();
  if (changes.engine) showEngine(); // not deferred: only visibility, nothing under the cursor
  if (changes.voicePool) renderPool();
  if (changes.cast || changes.voices || changes.voicePool || changes.narratorVoice || changes.profiles || changes.engine) redrawVoices();
});
// A redraw is skipped only while the user is in a character/narrator control of the focused panel (an open native select
// keeps focus, so it isn't closed under them). It runs once focus leaves those controls or the panel (back to the chat),
// or the panel is hidden. If hasFocus() were false with a dropdown open, the worst case is a redraw that closes it.
let redrawPending = false;
function redrawVoices() {
  redrawPending = document.hasFocus() && !!document.activeElement?.closest('#cast, #narrator');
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

speechSynthesis.onvoiceschanged = redrawVoices; // voices load asynchronously
chrome.storage.local.get(DEFAULTS).then((stored) => { s = stored; render(); maybeSeed(); });
