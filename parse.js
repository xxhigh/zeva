// Pure text helpers shared by content.js and the Node tests.

// innerHTML of a reply (finished <p>/<em> form or raw streaming markdown) -> raw markdown-ish text.
function htmlToRaw(html) {
  return html
    .replace(/<em\b[^>]*>|<\/em>/g, '*')
    .replace(/<\/p>/g, '\n\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

const QUOTES = /^["“”'‘’「『]+|["“”'‘’」』]+$/g;

// Raw text -> [{type: 'narration'|'dialogue', text}]. With streaming=true the last
// paragraph is withheld, because a paragraph is only complete once a blank line follows it.
function parseSegments(raw, streaming) {
  const paras = raw.replace(/​/g, '').split(/\n\s*\n/);
  if (streaming) paras.pop();
  const out = [];
  for (const p of paras) {
    // Odd indices are inside *...*; an unclosed '*' makes the rest narration.
    p.split('*').forEach((part, i) => {
      const text = part.replace(/\s+/g, ' ').trim();
      if (i % 2) { if (text) out.push({ type: 'narration', text }); return; }
      const line = text.replace(QUOTES, '').trim();
      if (line) out.push({ type: 'dialogue', text: line });
    });
  }
  return out;
}

// Segments -> speech items not yet in `spoken` (a Set, mutated). Each dialogue carries the
// narration right before it as its acting direction.
// shortcut: dedupe is by text, so a line repeated verbatim in one reply is spoken once; key by position if that matters.
function takeNew(segments, spoken, withNarration) {
  const items = [];
  let direction = '';
  for (const s of segments) {
    if (s.type === 'narration') direction = s.text;
    const key = s.type + '|' + s.text;
    if (spoken.has(key) || (s.type === 'narration' && !withNarration)) continue;
    spoken.add(key);
    items.push(s.type === 'dialogue'
      ? { role: 'character', text: s.text, direction }
      : { role: 'narrator', text: s.text, direction: '' });
  }
  return items;
}

// A reply row as [{name, avatar, raw}] groups (one per character bubble) -> new speech items tagged with
// the group's name and avatar (avatar only if the group has one). Only the last group can still be streaming, so only it withholds its last paragraph.
function groupItems(groups, streaming, spoken, withNarration) {
  return groups.flatMap((g, i) =>
    takeNew(parseSegments(g.raw, streaming && i === groups.length - 1), spoken, withNarration)
      .map((item) => ({ ...item, name: g.name, ...(g.avatar && { avatar: g.avatar }) })));
}

// Speech item -> Fish Audio text: the acting direction as a leading [cue] (Fish's inline emotion syntax).
// Narrator items and an empty direction send the line alone. Long directions are cut at the last
// sentence/phrase end within the cap if that keeps most of it, otherwise hard-cut.
// Page text must not act as Fish control syntax ([cue], <whisper>…</whisper>, <|speaker:1|>), so brackets
// in the spoken line become look-alikes and are still read; the direction's brackets are dropped.
const CUE_MAX = 150;
const defang = (s) => String(s).replace(/\[/g, '(').replace(/]/g, ')').replace(/</g, '‹').replace(/>/g, '›');
function fishText({ role, text, direction }) {
  let d = role === 'narrator' ? '' : defang(String(direction || '').replace(/[[\]\r\n]+/g, ' ')).replace(/\s+/g, ' ').trim();
  if (d.length > CUE_MAX) {
    const cut = d.slice(0, CUE_MAX).replace(/[\uD800-\uDBFF]$/, ''); // don't leave half a surrogate pair
    const end = cut.match(/^.*[.!?,…~。]/)?.[0] || '';
    d = (end.length >= CUE_MAX / 2 ? end : cut).trim();
  }
  const line = defang(text);
  return d ? `[${d}] ${line}` : line;
}

// Fish voice IDs look like 32 hex chars; checked loosely so a pasted URL or typo fails with a clear message.
const isVoiceId = (id) => /^[\w-]{16,64}$/.test(id);

// A line with no letter or digit in any script (e.g. "—!", "……?!", "♡") has nothing to pronounce: it is never
// spoken (Fish would read the [cue] aloud instead), though it still shows as a card. The jamo ㅡ (U+3161) is
// ignored: Korean writers type it as a dash ("ㅡ!", "ㅡㅡ").
const speakable = (text) => /[\p{L}\p{N}]/u.test(String(text).replace(/ㅡ/g, ''));

// Fish voice for a character that has none yet, from the pool [{id, title}]: the voice used least among `taken`
// (voice IDs already given to others in this chat), ties broken by a hash of the name, so the same inputs always
// give the same voice. '' if the pool is empty.
// FNV-1a plus a final mix: a plain h*31+c put most Korean names on 2-3 voices of 8 (similar syllable code points).
function nameHash(s) {
  let h = 0x811c9dc5;
  for (const c of String(s)) h = Math.imul(h ^ c.codePointAt(0), 0x01000193);
  return (h ^ (h >>> 16)) >>> 0;
}
// gender ('f'|'m'), if known: only the pool voices marked with it, when there are any; otherwise the whole pool.
function byGender(pool, gender) {
  const same = gender ? pool.filter((v) => v.gender === gender) : [];
  return same.length ? same : pool;
}
function pickVoice(name, pool, taken, gender) {
  pool = byGender(pool, gender);
  if (!pool.length) return '';
  const uses = (id) => taken.filter((t) => t === id).length;
  const least = Math.min(...pool.map((v) => uses(v.id)));
  const free = pool.filter((v) => uses(v.id) === least);
  return free[nameHash(name) % free.length].id;
}

// "다른 목소리": the voice after `id`, cycling through the pool with the voices not in `taken` (used by others in this
// chat) first, so every voice still comes round ('' for an empty pool; the first free one if `id` isn't in it).
// With a known gender it cycles through that gender's voices, or the whole pool if they offer no other voice than `id`.
function nextVoice(id, pool, taken = [], gender) {
  const same = byGender(pool, gender);
  if (same.some((v) => v.id !== id)) pool = same;
  const order = [...pool.filter((v) => !taken.includes(v.id)), ...pool.filter((v) => taken.includes(v.id))];
  return order.length ? order[(order.findIndex((v) => v.id === id) + 1) % order.length].id : '';
}

// A gender word -> 'f' | 'm' | undefined. English words are matched whole: "female" contains "male", "woman" "man".
function genderWord(s) {
  const f = /여성|여자|소녀|\b(female|woman|women|girl|lady)\b/i.test(s);
  const m = /남성|남자|소년|\b(male|man|men|boy|guy)\b/i.test(s);
  return f === m ? undefined : f ? 'f' : 'm';
}

// Character profile text (free-form, written by plot creators) -> {gender, age, ageApprox?}, each only from a labelled
// line ("성별: 여성", "【성별】 여성", "Gender: Female", "나이: 24세", "Age: 24") or, with no age label at all, the one
// line that is just an age ("28살"). Never guessed from prose. A wrong value is worse than none (gender drives voice swaps).
// When the text has line breaks a label must start its line (after "- ", "【", "1." …, at most one space: deeper indented
// lines describe someone else), and the text ends at a second profile's "이름:" line. Newline-free text (lost <br>) accepts
// labels anywhere and cuts each value at the next "label:".
// gender: 'f' | 'm', null = a gender label whose value is unusable (unclear, hedged, both genders), undefined = no label.
// A word counts only as 여/남(성|자) plus a plain suffix (여성형, 남자입니다; not 여장남자, 여우, 남녀, 여동생, 여성향).
const F_WORD = /^(?:여(?:성|자)?(?:형|체|애|아이|이다|입니다|임)?(?![가-힣])|(?:female|woman|women|girl|lady)\b)/i;
const M_WORD = /^(?:남(?:성|자)?(?:형|체|애|아이|이다|입니다|임)?(?![가-힣])|(?:male|man|men|boy|guy)\b)/i;
const F_ANY = /여성|여자|소녀|\b(?:female|woman|women|girl|lady)\b/i;
const M_ANY = /남성|남자|소년|\b(?:male|man|men|boy|guy)\b/i;
const HEDGE = /아니|아님|않|였|추정|아마|보이|척|같|\?/;
// After the label: a closing bracket ("【성별】 여성", "[나이] 24", "**성별**: 여성"), a colon/dash/equals, or a space.
// Never a line break: "성별\n\n남자친구 있음" is no label.
const SEP = String.raw`[ \t]*(?:[】\]）)〕」』>*]+[ \t]*[:=-]?|[:=-]|[ \t])`;
const LINE_START = String.raw`(?:^|\n) ?(?:(?:[【\[(（〔「<•·*▪■◆#※★☆♡♥▶▷➤✔✓●○◇□-]|\d{1,2}[.)])[ \t]*)*`;
// Bare "성" is never a label (성: 김 is a surname; 성격, 성향, 성적 지향 aren't gender).
const GENDER_LABEL = String.raw`(?:(?:생물학적|신체적?)[ \t]*성별?|성별[ \t]*정체성|성별|젠더|\bgender\b|\bsex\b)`;
// Apparent ages are only a fallback when the real age is unknown or 200+ (non-humans). 신체 나이 counts as one.
const APPARENT = '외견|외모|겉보기|겉모습|외관|신체';
const AGE_LABEL = String.raw`(?:(${APPARENT})(?:상|적)?[ \t]*)?(?:(?:만|실제)[ \t]*)?(?:나이|연령대|연령|연세|\bage\b)`;
// Run-together text: a value ends where the next "label:" starts, also glued on ("24세성별:", or a known label in
// "여성직업:"), unless it is an apparent age. Never at the value's first word.
const NOT_APPARENT = String.raw`(?<!(?:${APPARENT})(?:상|적)?[ \t]*)`;
const NEXT_LABEL = new RegExp(String.raw`${NOT_APPARENT}(?:나이|연령|성별|젠더|직업|종족|신장|키|체중|몸무게|외모|외형|성격|특징|취미|이름|소속|관계|생일|혈액형|국적)[ \t]*:.*|(?<=.)(?<![가-힣A-Za-z])(?!${APPARENT})[가-힣A-Za-z]+[ \t]*:.*`);
// Estimates (ageApprox), Korean-age-ish: "20대" 20, 초반 +2, 중반 +5, 후반 +8; school year N (초1-6, 중1-3, 고1-3,
// 대1-4): 초N N+7 (초5 12), 중N N+13 (중3 16), 고N N+16 (고2 18), 대N N+19 (대학교 3학년 22). Also 약/대략/추정 …, … 정도/쯤/가량/?.
const PART = { 초반: 2, 중반: 5, 후반: 8 };
const SCHOOL = { 초: 7, 중: 13, 고: 16, 대: 19 };
const GRADES = { 초: 6, 중: 3, 고: 3, 대: 4 };
const TENS = { 열: 10, 스물: 20, 스무: 20, 서른: 30, 마흔: 40, 쉰: 50, 예순: 60, 일흔: 70, 여든: 80, 아흔: 90 };
const ONES = { 하나: 1, 한: 1, 둘: 2, 두: 2, 셋: 3, 세: 3, 넷: 4, 네: 4, 다섯: 5, 여섯: 6, 일곱: 7, 여덟: 8, 아홉: 9 };
// The end of an age value: an optional estimate word, then nothing that continues it (3개월, 10살 차이, 1 000세, 19금, 2X세).
const AFTER = String.raw`[ \t]*(정도|쯤|가량|\?)?(?![ \t]*[\d가-힣A-Za-z])`;
const DECADE = new RegExp(String.raw`^([1-9]0)대(?:[ \t]*(초반|중반|후반))?${AFTER}`);
const NUMBER = new RegExp(String.raw`^(\d{1,3})(?![\d.,])[ \t]*(?:세|살|years?(?:[ \t]+old)?)?${AFTER}`, 'i');
const KO_NUM = new RegExp(`^(${Object.keys(TENS).join('|')})?[ \\t]?(${Object.keys(ONES).join('|')})?[ \\t]*(살|세)?${AFTER}`);
// Age value -> [age, approx] (undefined if not a known form; range checked by the caller).
function ageOf(v) {
  v = v.trim();
  if (/차이|연상|연하/.test(v)) return;
  const pre = v.match(/^(만|약|대략|추정)[ \t]*/);
  v = v.slice(pre?.[0].length || 0);
  const approx = (m) => !!(m.at(-1) || (pre && pre[1] !== '만'));
  let m;
  if ((m = v.match(DECADE))) return [+m[1] + (PART[m[2]] || 0), true];
  if ((m = v.match(NUMBER))) return [+m[1], approx(m)];
  m = v.match(/^(초|중|고|대)(?:등학교|등학생|학교|학생|학)?[ \t]*([1-6])(?:[ \t]*학년)?(?![가-힣\d])/);
  if (m && +m[2] <= GRADES[m[1]]) {
    const exact = v.slice(m[0].length).match(/^[ \t]*[(（][ \t]*(\d{1,3})[ \t]*(?:세|살)[ \t]*[)）]/); // 고3 (19세)
    return exact ? [+exact[1], false] : [SCHOOL[m[1]] + +m[2], true];
  }
  // a units-only numeral (네, 두, 일곱) needs 살/세 after it: 네?, 두 자릿수, 일곱 대죄 are no ages
  if ((m = v.match(KO_NUM)) && (m[1] || (m[2] && m[3]))) return [(TENS[m[1]] || 0) + (ONES[m[2]] || 0), approx(m)];
}
const human = (r) => (r && r[0] > 0 && r[0] < 200 ? r : undefined);
// One gender value -> 'f' | 'm' | null.
function genderOf(v) {
  if (HEDGE.test(v)) return null;
  const words = v.split(/[\s/／,|·()（）[\]【】:→⇒>~-]+/).filter(Boolean);
  const f = words.some((w) => F_WORD.test(w)) || (words.length === 1 && /^f$/i.test(words[0])); // "Sex: F", not "f-ing"
  const m = words.some((w) => M_WORD.test(w)) || (words.length === 1 && /^m$/i.test(words[0]));
  return f && !m && !M_ANY.test(v) ? 'f' : m && !f && !F_ANY.test(v) ? 'm' : null;
}
function profileInfo(text) {
  let t = String(text).replace(/\r\n?/g, '\n').replace(/[​-‍⁠﻿]/g, '').replace(/：/g, ':')
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  const lined = t.includes('\n');
  const label = (l) => new RegExp((lined ? LINE_START : '') + l + SEP + '([^\\n]*)', 'gi');
  if (lined) { // a second profile (a sibling's "이름:" after this one's info, or a second "이름:") ends this one
    const info = t.search(label(`(?:${GENDER_LABEL}|${AGE_LABEL})`));
    const cut = [...t.matchAll(label('이름'))].map((x) => x.index).find((p, i) => i > 0 || (info >= 0 && p > info));
    if (cut !== undefined) t = t.slice(0, cut);
  }
  const values = (l, cut) => [...t.matchAll(label(l))]
    .map((x) => ({ apparent: !!x[1], v: cut ? x.at(-1).trim().replace(NEXT_LABEL, '') : x.at(-1) })).filter((x) => x.v.trim());
  const genders = new Set(values(GENDER_LABEL, !lined).map((x) => genderOf(x.v)));
  const gender = genders.size ? (genders.size === 1 ? [...genders][0] : null) : undefined;
  const ages = values(AGE_LABEL, true);
  const main = ages.find((x) => !x.apparent);
  const inner = main?.v.match(new RegExp(`(?:${APPARENT})(?:상|적)?[ \\t]*(?:나이)?[ \\t]*:?(.*)`));
  const bare = [...t.matchAll(/^[ \t]*(\d{1,3})[ \t]*(?:세|살)[ \t]*$/gm)];
  const r = human(main && ageOf(main.v)) || human(inner && ageOf(inner[1]))
    || ages.filter((x) => x.apparent).map((x) => human(ageOf(x.v))).find(Boolean)
    || (!ages.length && bare.length === 1 ? human([+bare[0][1], false]) : undefined);
  return { gender, age: r?.[0], ...(r?.[1] && { ageApprox: true }) };
}

// Stored profile + newly read info -> the entry to store: a null gender (label now unreadable) removes a stale one,
// and an estimated age never replaces an exact one.
function mergeProfile(old = {}, { gender, age, ageApprox }) {
  const p = { ...old };
  if (gender === null) delete p.gender;
  else if (gender) p.gender = gender;
  if (age && !(ageApprox && old.age && !old.ageApprox)) Object.assign(p, { age, ageApprox: !!ageApprox });
  return p;
}

// Status pill text: 'loading' = audio for the next line is being fetched/decoded, 'speaking' = it is playing.
const statusLabel = (state, item) =>
  state === 'loading' ? '음성 준비 중…' : `${item?.role === 'narrator' ? '내레이션' : item?.name || ''} 읽는 중`.trim();

// Card mode. n = cards available so far, shown = cards revealed, finished = reply done.
// advance=false is a sync pass (reveal the first card automatically); advance=true is a user click/Space.
// Returns the new shown count, the index revealed now (-1 if none) and whether to close the cards.
// Closing happens on the advance past the last card of a finished reply (or at once if it has no cards).
function cardStep(n, shown, finished, advance) {
  if (advance ? shown < n : shown === 0 && n > 0) return { shown: shown + 1, reveal: shown, close: false };
  return { shown, reveal: -1, close: finished && (advance || n === 0) };
}

// What to show below the cards: '▼' = click to continue, '…' = next card not written yet.
const cardIndicator = (n, shown, finished) => (shown < n || finished ? '▼' : '…');

if (typeof module !== 'undefined') module.exports = { htmlToRaw, parseSegments, takeNew, groupItems, cardStep, cardIndicator, fishText, isVoiceId, CUE_MAX, statusLabel, speakable, pickVoice, nextVoice, genderWord, profileInfo, mergeProfile };
