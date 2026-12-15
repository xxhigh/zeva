const DEFAULTS = { autoRead: true, engine: 'builtin', fishKey: '', fishModel: 's3-pro-free', sendCue: true, voices: {}, narratorVoice: '', rate: 1, readNarration: false, cardMode: false, lastError: '', currentCharacter: '' };
const $ = (id) => document.getElementById(id);
let s = { ...DEFAULTS };

const save = (patch) => { Object.assign(s, patch); chrome.storage.local.set(patch); };
const idError = (id) => (id && !isVoiceId(id) ? '목소리 ID 형식이 아니에요 (예: 9a9cf47702da476aa4629e2506d4a857)' : '');

function renderVoices() {
  const name = s.currentCharacter;
  const fish = s.engine === 'fish';
  $('voiceLabel').textContent = name ? `${name}의 목소리` : '캐릭터의 목소리 (제타 채팅을 먼저 열어 주세요)';
  $('voice').disabled = $('voiceId').disabled = $('preview').disabled = !name;
  $('voice').hidden = fish;
  $('voiceId').hidden = $('fishSettings').hidden = $('fishVoices').hidden = !fish;
  $('voiceId').value = s.voices[name]?.fish || '';
  const options = [['', '기본'], ...speechSynthesis.getVoices().filter((v) => v.lang.startsWith('ko')).map((v) => [v.name, v.name])];
  $('voice').replaceChildren(...options.map(([value, label]) => new Option(label, value)));
  $('voice').value = s.voices[name]?.builtin || '';
}

function render() {
  $('autoRead').checked = s.autoRead;
  (document.querySelector(`input[name=engine][value=${s.engine}]`) || document.querySelector('input[name=engine]')).checked = true;
  $('fishKey').value = s.fishKey;
  $('fishModel').value = s.fishModel;
  $('sendCue').checked = s.sendCue;
  $('narratorVoice').value = s.narratorVoice;
  $('rate').value = s.rate;
  $('rateValue').textContent = `${Number(s.rate).toFixed(1)}x`;
  $('readNarration').checked = s.readNarration;
  $('cardMode').checked = s.cardMode;
  $('error').textContent = s.lastError ? `최근 오류: ${s.lastError}` : '';
  renderVoices();
}

$('autoRead').onchange = (e) => save({ autoRead: e.target.checked });
for (const r of document.querySelectorAll('input[name=engine]')) r.onchange = (e) => { save({ engine: e.target.value, lastError: '' }); $('error').textContent = ''; renderVoices(); };
$('fishKey').oninput = (e) => save({ fishKey: e.target.value.trim() }); // input, not change: closing the popup by clicking the page fires no change
$('fishModel').onchange = (e) => save({ fishModel: e.target.value });
$('sendCue').onchange = (e) => save({ sendCue: e.target.checked });
$('narratorVoice').oninput = (e) => { save({ narratorVoice: e.target.value.trim() }); $('error').textContent = idError(s.narratorVoice); };
$('rate').oninput = (e) => { save({ rate: Number(e.target.value) }); $('rateValue').textContent = `${s.rate.toFixed(1)}x`; };
$('readNarration').onchange = (e) => save({ readNarration: e.target.checked });
$('cardMode').onchange = (e) => save({ cardMode: e.target.checked });
const saveVoice = (value) => {
  const name = s.currentCharacter;
  save({ voices: { ...s.voices, [name]: { ...s.voices[name], [s.engine]: value } } });
};
$('voice').onchange = (e) => saveVoice(e.target.value);
$('voiceId').oninput = (e) => { saveVoice(e.target.value.trim()); $('error').textContent = idError(e.target.value.trim()); };

$('preview').onclick = async () => {
  const text = `안녕? 나는 ${s.currentCharacter}. 이 목소리로 대사를 읽어 줄게.`;
  if (s.engine === 'builtin') {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'ko-KR';
    u.rate = s.rate;
    u.voice = speechSynthesis.getVoices().find((v) => v.name === $('voice').value) || null;
    speechSynthesis.speak(u);
    return;
  }
  $('error').textContent = '불러오는 중...';
  const r = await chrome.runtime.sendMessage({ type: 'tts', role: 'character', text, direction: '밝고 친근하게 인사하듯', voice: $('voiceId').value.trim(), speed: s.rate })
    .catch(() => null);
  $('error').textContent = r?.audio ? '' : r?.error || '미리 듣기에 실패했어요 (확장을 다시 열어 주세요)';
  if (r?.audio) new Audio(`data:audio/mpeg;base64,${r.audio}`).play().catch(() => { $('error').textContent = '받은 음성을 재생하지 못했어요'; });
};

speechSynthesis.onvoiceschanged = renderVoices; // voices load asynchronously
chrome.storage.local.get(DEFAULTS).then((stored) => { s = stored; render(); });
