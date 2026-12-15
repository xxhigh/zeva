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

if (typeof module !== 'undefined') module.exports = { htmlToRaw, parseSegments, takeNew, groupItems, cardStep, cardIndicator, fishText, isVoiceId, CUE_MAX, statusLabel, speakable };
