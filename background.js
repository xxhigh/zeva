// Calls Fish Audio TTS on behalf of the content script and popup, so the API key never reaches the page.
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

chrome.runtime.onInstalled.addListener(async () => {
  // The OpenAI engine is gone: never send an old OpenAI key anywhere, and fall back to the built-in voice.
  await chrome.storage.local.remove('apiKey');
  const { engine } = await chrome.storage.local.get('engine');
  if (engine === 'openai') await chrome.storage.local.set({ engine: 'builtin' });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== 'tts') return;
  limited(() => tts(msg)).then(sendResponse, (e) => sendResponse({
    error: e?.name === 'TimeoutError' ? 'Fish Audio 응답이 없어요 (시간 초과)' : `Fish Audio 요청 실패: ${e?.message || e}`,
  }));
  return true; // async response
});

// Safety net: the content script requests lazily (line playing + one ahead), but card clicks and several
// frames/the popup can add up; Fish allows 5 concurrent requests (pay-as-you-go), so keep at most 3 in flight.
let active = 0;
const waiting = [];
async function limited(fn) {
  if (active < 3) active++;
  else await new Promise((r) => waiting.push(r)); // the finishing request hands its slot over
  try { return await fn(); } finally { const next = waiting.shift(); if (next) next(); else active--; }
}

async function tts({ role, text, direction, voice, speed }) {
  const { fishKey, fishModel, sendCue } = await chrome.storage.local.get({ fishKey: '', fishModel: 's3-pro-free', sendCue: true });
  if (!speakable(String(text))) return { error: '읽을 글자가 없는 줄이에요' }; // never send a cue alone
  if (!fishKey) return { error: 'Fish Audio API 키가 없어요' };
  if (voice && !isVoiceId(voice)) return { error: '목소리 ID 형식이 아니에요 (예: 32자리 영문·숫자)' };
  const res = await fetch('https://api.fish.audio/v1/tts', {
    method: 'POST',
    signal: AbortSignal.timeout(20000), // a request that never answers would hold a limiter slot forever (covers the body too)
    headers: {
      Authorization: `Bearer ${fishKey}`,
      'Content-Type': 'application/json',
      model: MODELS.includes(fishModel) ? fishModel : 's3-pro-free',
    },
    body: JSON.stringify({
      text: fishText({ role, text: String(text), direction: sendCue ? direction : '' }),
      ...(voice && { reference_id: voice }),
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
