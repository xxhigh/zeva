// Calls Fish Audio TTS on behalf of the content script and the settings panel, so the API key never reaches the page.
// API checked against docs.fish.audio on 2026-12-15: POST /v1/tts, model in a `model` HEADER
// (missing/unknown silently means paid s3-pro, so it is always sent), body = text/reference_id/format/prosody.
importScripts('parse.js'); // fishText, isVoiceId, speakable

const MODELS = ['s3-pro-free', 's3-pro', 'drama-3'];
const ERRORS = {
  401: 'API 키를 확인해 주세요',
  402: '크레딧이 부족해요 (결제 확인)',
  403: '요청이 거부됐어요',
  429: '요청이 너무 많아요 (잠시 후 다시)',
  503: '서버가 바빠요 (잠시 후 다시)',
};

// The toolbar icon opens the settings side panel. Top level, so it is set on every worker start (installs, updates, restarts).
chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});

chrome.runtime.onInstalled.addListener(async () => {
  // The OpenAI engine is gone: never send an old OpenAI key anywhere, and fall back to the built-in voice.
  await chrome.storage.local.remove(['apiKey', 'readNarration', 'narratorVoice']); // narration is no longer read aloud
  const { engine } = await chrome.storage.local.get('engine');
  if (engine === 'openai') await chrome.storage.local.set({ engine: 'builtin' });
  await seed();
});

const HANDLERS = { tts: (msg) => limited(() => tts(msg)), voices: (msg) => listVoices(msg.query, 20), seed: () => seed() };

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = Object.hasOwn(HANDLERS, msg?.type) && HANDLERS[msg.type]; // not 'constructor', 'toString', …
  if (!handler) return;
  handler(msg).then(sendResponse, (e) => sendResponse({
    error: e?.name === 'TimeoutError' ? 'Fish Audio 응답이 없어요 (시간 초과)' : `Fish Audio 요청 실패: ${e?.message || e}`,
  }));
  return true; // async response
});

// ---- voice list (GET /model, docs.fish.audio 2026-12-15). Only searching (user-initiated) calls it. ----
const str = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const httpsUrl = (v) => { try { return new URL(v).protocol === 'https:' ? v : ''; } catch { return ''; } };

// API items -> [{id, title, description, tags, likes, sample}]: only trained TTS voices with a usable ID; every field
// whitelisted, trimmed and typed, URLs only if https (the settings panel inserts them as text / Audio src, never as HTML).
function cleanVoices(json) {
  return (Array.isArray(json?.items) ? json.items : [])
    .filter((m) => m?.type === 'tts' && m.state === 'trained' && typeof m._id === 'string' && isVoiceId(m._id))
    .map((m) => ({
      id: m._id,
      title: str(m.title, 60) || m._id.slice(0, 8),
      description: str(m.description, 120),
      tags: (Array.isArray(m.tags) ? m.tags : []).map((t) => str(t, 20)).filter(Boolean).slice(0, 5),
      likes: Number.isFinite(m.like_count) ? m.like_count : 0,
      sample: httpsUrl((Array.isArray(m.samples) ? m.samples : []).find((x) => httpsUrl(x?.audio))?.audio),
    }));
}

// Korean voices first; the accepted `language` values aren't documented, so if that filter is rejected or finds
// nothing, ask once more without it.
async function listVoices(query, size) {
  const { fishKey } = await chrome.storage.local.get({ fishKey: '' });
  if (!fishKey) return { error: 'Fish Audio API 키가 없어요' };
  for (const language of ['ko', '']) {
    const q = new URLSearchParams({ page_size: String(size), sort_by: 'score' });
    if (str(query, 50)) q.set('title', str(query, 50));
    if (language) q.set('language', language);
    const res = await fetch(`https://api.fish.audio/model?${q}`, {
      headers: { Authorization: `Bearer ${fishKey}` },
      signal: AbortSignal.timeout(20000),
    });
    if (res.ok) {
      const items = cleanVoices(await res.json().catch(() => null));
      if (items.length || !language) return { items };
    } else if (!language || ![400, 422].includes(res.status)) {
      return { error: `Fish Audio 오류: ${ERRORS[res.status] || `알 수 없는 오류 (${res.status})`}` };
    }
  }
}

// Fill an empty 내 목소리 목록 once with this built-in list (the author's picks, in this order; no request). Done on install /
// update and whenever the settings panel opens; a list the user has edited (even emptied: poolSeeded) or filled is never touched.
const DEFAULT_POOL = [
  { id: '79a8364e57844ba5a463dbf3d29ce99c', title: 'Sylvia', gender: 'f', sample: 'https://platform.r2.fish.audio/task/20ad950692124e1ab5e600b629a53693.mp3' },
  { id: '31528c13b1f64b50a7b3be13acd038fc', title: '카프카', gender: 'f', sample: 'https://platform.r2.fish.audio/task/552c981ac9b94530aa32ccdddc16ce09.mp3' },
  { id: '681923c2aee4442f8cdef89f080eb7cf', title: '데니아', gender: 'f', sample: 'https://platform.r2.fish.audio/tasks/2026-08-04/212c80bbd8d648879d83881cec4d5e24.mp3' },
  { id: '1ea12c0fbb8d4194b187de578c551343', title: '티타니아 프로스트', gender: 'f', sample: 'https://platform.r2.fish.audio/tasks/2026-08-12/32f2021ab3634dd2ad6571ab0c012023.mp3' },
  { id: 'c460cd83587e4b828ff0938b2313c406', title: 'ellen joe kr', gender: 'f', sample: 'https://platform.r2.fish.audio/task/78510559508a475381fe8e3a0f22587f.mp3' },
  { id: '2aa8abc5562b4aae80e9b8c58c92c43f', title: 'Korean', gender: 'f', sample: 'https://platform.r2.fish.audio/tasks/2026-07-10/9d8b716b7a2a4ca78e3e72e64201e468.mp3' },
  { id: '4f9d5a1df6e14710b8695a9cc710f0ac', title: 'Mizi- Alienstage', gender: 'f', sample: 'https://platform.r2.fish.audio/task/e0e0c8f20e3b4e849e8bffa37853e30d.mp3' },
  { id: '87d3970929bf47e19cf38472eda5764d', title: '한국 성우', gender: 'm', sample: 'https://platform.r2.fish.audio/task/550920c4415c4821bae573f998ba8ccd.mp3' },
  { id: '34835178d7dc4dcab6c4b1bd86e702e7', title: 'Jumin han', gender: 'm', sample: 'https://platform.r2.fish.audio/task/41d95c2f6eac445c80708fe4d5f528f9.mp3' },
  { id: 'e2c8e23182ae4faebc3b24f4a8b70c1d', title: 'Roland', gender: 'm', sample: 'https://platform.r2.fish.audio/task/a0d2c4fba25d4fdb82f4d3254cf2263e.mp3' },
  { id: '83f27f10e59b4edbae549964c91113a3', title: 'Yi sang', gender: 'm', sample: 'https://platform.r2.fish.audio/task/daf2c7bf31b04fa78cd461337ec59d54.mp3' },
  { id: '836154f53e074a55b1bdc0fdab02dd91', title: 'Rien', gender: 'm', sample: 'https://platform.r2.fish.audio/task/5e800e9cabca4688b9d6e1bf73fe12c7.mp3' },
  { id: '8136a5c6ce2f4e2faeec4ac6385c61cc', title: 'Heathcliff', gender: 'm', sample: 'https://platform.r2.fish.audio/task/91d2678462f74d15b2acda9acf94727a.mp3' },
  { id: 'f53c548d18ba46368acd103b7479b28c', title: 'Gojo Satoru', gender: 'm', sample: 'https://platform.r2.fish.audio/task/f7fefaa644e646999f8796a2ea2894ec.mp3' },
  { id: 'ff2945cbfd274c85b440bd39d8cb3729', title: '여자 성우 A', gender: 'f', sample: 'https://platform.r2.fish.audio/task/45d6206822f24ad68a79e9ee3be0b7a6.mp3' },
];
async function seed() {
  const { voicePool, poolSeeded } = await chrome.storage.local.get({ voicePool: [], poolSeeded: false });
  if (voicePool.length || poolSeeded) return { pool: voicePool };
  await chrome.storage.local.set({ voicePool: DEFAULT_POOL, poolSeeded: true });
  return { pool: DEFAULT_POOL };
}

// Safety net: the content script requests lazily (line playing + one ahead), but card clicks and several
// frames/the settings panel can add up; Fish allows 5 concurrent requests (pay-as-you-go), so keep at most 3 in flight.
let active = 0;
const waiting = [];
async function limited(fn) {
  if (active < 3) active++;
  else await new Promise((r) => waiting.push(r)); // the finishing request hands its slot over
  try { return await fn(); } finally { const next = waiting.shift(); if (next) next(); else active--; }
}

async function tts({ text, direction, voice, speed }) {
  const { fishKey, fishModel, sendCue } = await chrome.storage.local.get({ fishKey: '', fishModel: 's3-pro-free', sendCue: false });
  if (!speakable(String(text))) return { error: '읽을 글자가 없는 줄이에요' }; // never send a cue alone
  if (!fishKey) return { error: 'Fish Audio API 키가 없어요' };
  // Without reference_id Fish picks a different voice every time, so a request without one is never sent.
  if (!voice) return { error: '목소리가 정해지지 않았어요 (내 목소리 목록에 목소리를 추가해 주세요)' };
  if (!isVoiceId(voice)) return { error: '목소리 ID 형식이 아니에요 (예: 32자리 영문·숫자)' };
  const res = await fetch('https://api.fish.audio/v1/tts', {
    method: 'POST',
    signal: AbortSignal.timeout(20000), // a request that never answers would hold a limiter slot forever (covers the body too)
    headers: {
      Authorization: `Bearer ${fishKey}`,
      'Content-Type': 'application/json',
      model: MODELS.includes(fishModel) ? fishModel : 's3-pro-free',
    },
    body: JSON.stringify({
      text: fishText({ text: String(text), direction: sendCue ? direction : '' }),
      reference_id: voice,
      format: 'mp3',
      prosody: { speed: Math.min(2, Math.max(0.5, Number(speed) || 1)) },
    }),
  });
  if (!res.ok) return { error: `Fish Audio 오류: ${ERRORS[res.status] || `알 수 없는 오류 (${res.status})`}` };
  const bytes = new Uint8Array(await res.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return { audio: btoa(bin) };
}
