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

// Segments -> speech items not yet in `spoken` (a Set, mutated). The first speakable dialogue after a narration carries
// it as its acting direction; the lines after it get none (a cue like [sighing] repeated on every line sounds wrong).
// Spoken-before lines still consume it, so a later streaming pass gives the same result.
// shortcut: dedupe is by text, so a line repeated verbatim in one reply is spoken once; key by position if that matters.
// withNarration: also narration items (role 'narration'), only for card mode to show; narration is never spoken.
function takeNew(segments, spoken, withNarration = false) {
  const items = [];
  let direction = '';
  for (const s of segments) {
    if (s.type === 'narration' && !s.outside) direction = s.text; // scene text outside the bubble is no acting direction
    const own = s.type === 'dialogue' ? direction : '';
    if (s.type === 'dialogue' && speakable(s.text)) direction = '';
    const key = s.type + '|' + s.text;
    if (spoken.has(key) || (s.type === 'narration' && !withNarration)) continue;
    spoken.add(key);
    items.push(s.type === 'dialogue'
      ? { role: 'character', text: s.text, direction: own }
      : { role: 'narration', text: s.text, direction: '' });
  }
  return items;
}

// A reply row as [{name, avatar, outside, raw}] groups (one per character bubble) -> new speech items tagged with
// the group's name and avatar (avatar only if the group has one). Only the last group can still be streaming, so only it withholds its last paragraph.
// A group {outside, raw} -> segments: the narration box(es) before the bubble (scene: always narration, so it is shown
// as a card but never spoken and never an acting direction), then the bubble body. While streaming, the last paragraph is withheld from
// the body, or from the outside text if there is no body yet.
function groupSegments(g, streaming) {
  return [...parseSegments(g.outside || '', streaming && !g.raw).map((s) => ({ ...s, type: 'narration', outside: true })), ...parseSegments(g.raw || '', streaming)];
}

function groupItems(groups, streaming, spoken, withNarration = false) {
  return groups.flatMap((g, i) =>
    takeNew(groupSegments(g, streaming && i === groups.length - 1), spoken, withNarration)
      .map((item) => ({ ...item, name: g.name, ...(g.avatar && { avatar: g.avatar }) })));
}

// Narration -> at most 2 short English delivery cues for Fish Audio (its documented [bracket] style, e.g. [whispering]);
// the Korean narration itself is never sent: the model read long Korean cues aloud. Precision over recall: each stem is
// tied to speech/expression words where Korean stems are ambiguous (겨울/거울/서울, 화면/대화, 떨어지, 차가운 바람).
// [regex, cue, group, delivery]: one cue per group (laughing/chuckling/smiling), delivery cues (how the line sounds)
// win over plain emotions, then the kept ones follow the narration's word order.
// shortcut: narration inside the bubble about other people ("사람들이 웃으며 지나갔다") still gives a cue; needs a parser.
// Mood words count only with a person-ish noun after them ("슬픈 표정", not "슬픈 영화", "우울한 날씨").
const FACE = '(?:목소리|말투|표정|얼굴|눈빛|미소|기색|눈|듯)';
// Speech words count only before a speech verb ("급하게 말했다", not "급하게 먹다가").
const SAY = '(?:말|외|물|불|대답|덧붙|소리|속삭|웃|미소|타이르)';
const CUES = [
  [/속삭|귓속말/, 'whispering', 'soft', 1],
  [/나지막(?!한 (?:언덕|담|산|지붕|돌담|건물))|낮은 목소리|목소리를 낮|작은 목소리|작게 (?:말|중얼)/, 'softly', 'soft', 1],
  [/소리치|소리친|소리쳤|외치|외친|외쳤|소리를 지르|소리 지르|소리를 질|소리 질|고함|버럭|악을 썼|악을 쓰|언성을 높|큰 소리로(?! 웃)|비명을 질|비명을 지르/, 'shouting', 'loud', 1],
  [/웃음을 터[뜨트]|크게 웃|소리 내어 웃|깔깔|킥킥|낄낄|껄껄/, 'laughing', 'laugh', 1],
  [/피식|키득|쿡쿡(?:거|대| 웃)|작게 웃|살짝 웃|픽 웃/, 'chuckling', 'laugh', 1],
  [/미소(?!년|녀|를 지우|를 거두|가 사라|가 굳|가 걷)|싱긋|빙긋|생긋|웃음을 (?:감추|참|숨기)지 못|(?<![비코헛쓴]|안 |못 )(?:웃으며|웃으시|웃고 |웃으면서|웃었|웃는다|웃어 보|웃음을 지|웃음 지)/, 'smiling', 'laugh', 1],
  [/흐느|오열|엉엉/, 'sobbing', 'cry', 1],
  [/(?<![가-힣])(?<!(?:폰|전화|종|알람|벨|사이렌|기)이 )(?:울(?:었|며(?! 겨자)|면서|고 (?!싶)|음을(?! 그치)|음이|기 시작)|운다(?![가-힣]))/, 'crying', 'cry', 1],
  [/눈물(?! 나게| 자국)|울먹|훌쩍(?:이|거|였)|눈시울[이을] 붉|목이 메|목멘|(?<![가-힣])울 것 같/, 'tearful', 'cry', 1],
  [/한숨(?!도| ?(?:자|잤|잘|푹))/, 'sighing', 'sigh', 1],
  [/떨리는 목소리|목소리[가를]? (?:\S+ )?떨(?!어)/, 'trembling voice', 'tremble', 1],
  [/헐떡|숨을 몰아|숨이 차|숨을 헐/, 'out of breath', 'breath', 1],
  [/중얼|혼잣말|웅얼|우물거/, 'mumbling', 'mumble', 1],
  [/망설|머뭇|주저(?!앉)|말끝을 흐|말을 더듬/, 'hesitant', 'hesitate', 1],
  [new RegExp(`(?:다급하게|다급히|급하게|서둘러|황급히) ${SAY}|다급한 (?:목소리|말투|외침)`), 'urgently', 'urgent', 1],
  [/애원|빌며|매달리듯/, 'pleading', 'plead', 1],
  [/(?<![가-힣])화(?:를 내|를 냈|내|냈|가 나(?:서|는|[ .,!])|가 난|가 났|난|났)|분노|격분|노려보|노려봤|이를 갈/, 'angry', 'anger', 0],
  [/짜증|못마땅|퉁명|투덜/, 'annoyed', 'anger', 0],
  [/차갑게(?! ?(?:식|얼|굴었나|굴었던가))|차가운 (?:목소리|말투|눈빛|표정|시선)|냉랭|싸늘(?:하게|한 (?:목소리|말투|눈빛|표정|시선|미소))/, 'cold', 'cold', 0],
  [/다정|상냥|나긋|부드럽게 (?:말|웃|속삭|미소|물|대답|타이르)|부드러운 (?:목소리|말투|미소)|따뜻하게 (?:말|웃|미소|대답)|따뜻한 (?:목소리|말투|미소)/, 'gently', 'gentle', 0],
  [/(?<!안 )(?:놀라(?!운|울)|놀란|놀랐)|화들짝|눈이 휘둥/, 'surprised', 'surprise', 0],
  [/당황|허둥|안절부절/, 'flustered', 'surprise', 0],
  [/수줍|부끄(?!러운 줄)|쑥스|(?:얼굴|볼|뺨|귀)(?:이|가|을|를|까지) (?:붉(?!으락)|빨개(?!질 정도))/, 'shy', 'shy', 0],
  [new RegExp(`슬프|슬퍼|슬펐|슬픈 ${FACE}|우울하게|우울해|우울한 ${FACE}|쓸쓸하게|쓸쓸히|쓸쓸한 ${FACE}|침울|서글`), 'sad', 'sad', 0],
  [new RegExp(`기쁘|기뻐|기뻤|기쁜 ${FACE}`), 'happy', 'joy', 0],
  [/신나서|신났|신이 나|들뜬 (?:목소리|얼굴|표정|마음)|들떠|들떴|(?<!설레)설레(?!설레|발)|설렜/, 'excited', 'joy', 0],
  [/비꼬|빈정|비아냥/, 'sarcastic', 'sneer', 0],
  [/(?<!들의 )비웃|코웃음|콧방귀/, 'scoffing', 'sneer', 0],
  [/놀리듯|놀리는 듯|장난스럽|장난기|장난치|능글/, 'teasing', 'tease', 0],
  [/진지하게|진지한 (?:얼굴|표정|목소리|눈빛|말투)|엄숙한 (?:얼굴|표정|목소리|말투)/, 'serious', 'serious', 0],
  [/단호(?!박)/, 'firm', 'serious', 0],
  [/불안(?!정)|초조|긴장(?!을 풀|이 풀|감|을 늦)/, 'nervous', 'fear', 0],
  [/겁에 질|겁먹|겁을 먹|두려|무서워|무서웠/, 'scared', 'fear', 0],
  [/피곤|지친|지쳐|지쳤|기진맥진/, 'tired', 'tired', 0],
  [/졸린|졸려|하품|잠긴 목소리|비몽사몽/, 'sleepy', 'tired', 0],
].map(([re, ...rest]) => [new RegExp(re.source, 'g'), ...rest]);
// Right after the matched words: "화내지 않", "불안해 보이지 않", "눈물 한 방울 흘리지 않", "당황한 기색 없이",
// "화가 난 것 같지 않", "다정함이라고는 없는" cancel it; "참지 못했다", "숨기지 않았다" don't (other verbs).
const NEGATED = /^[가-힣]{0,3} ?(?:(?:것|듯) 같지 ?않|(?:이라고는|라고는) ?없|(?:(?:한 방울|하나|조차|기색|티를?|내색)[가-힣]{0,2} ?(?:하나 )?)?(?:(?:보이|흘리|나|짓|쉬|내)지 ?)?(?:않|없|못하|말고))/;
// Opposite cues never go together: the later words (closest to the line) win.
const CLASH = new Set(['cry laugh', 'loud soft', 'joy sad', 'cold gentle', 'anger gentle', 'serious tremble', 'hesitate serious', 'fear serious']);
function cueTags(direction) {
  const t = String(direction || '');
  const found = [];
  for (const [re, cue, group, delivery] of CUES) {
    for (const m of t.matchAll(re)) {
      if (!NEGATED.test(t.slice(m.index + m[0].length, m.index + m[0].length + 16))) { found.push({ at: m.index, cue, group, delivery }); break; }
    }
  }
  found.sort((x, y) => x.at - y.at);
  const one = found.filter((f, i) => found.findIndex((g) => g.group === f.group) === i
    && !found.some((g) => g.at > f.at && CLASH.has([f.group, g.group].sort().join(' '))));
  return [...one.filter((f) => f.delivery), ...one.filter((f) => !f.delivery)].slice(0, 2).sort((x, y) => x.at - y.at).map((f) => f.cue);
}

// Speech item -> Fish Audio text: cues from the acting direction as leading [cue] tags (Fish's inline emotion syntax).
// A direction without recognised words sends the line alone.
// Page text must not act as Fish control syntax ([cue], <whisper>…</whisper>, <|speaker:1|>), so brackets
// in the spoken line become look-alikes and are still read.
const defang = (s) => String(s).replace(/\[/g, '(').replace(/]/g, ')').replace(/</g, '‹').replace(/>/g, '›');
function fishText({ text, direction }) {
  const cues = cueTags(direction);
  const line = defang(text);
  return cues.length ? `${cues.map((c) => `[${c}]`).join(' ')} ${line}` : line;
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

// The settings panel's two lists: {f, m} by stored gender, '' = no or an invalid gender (older data, manual edits),
// shown as "분류가 필요해요" and picked like any voice. Stored order kept within each.
// The stored voice pool as a list of usable voices: anything else (a non-list, null items, items without a valid voice ID,
// e.g. from manual edits) is left out. Such items can't be spoken with, and moving/removing by id needs a real id.
const cleanPool = (p) => (Array.isArray(p) ? p.filter((v) => v && typeof v === 'object' && isVoiceId(v.id)) : []);
const poolGender = (v) => (v?.gender === 'f' || v?.gender === 'm' ? v.gender : '');
function poolLists(pool) {
  const lists = { f: [], m: [], '': [] };
  for (const v of pool) lists[poolGender(v)].push(v);
  return lists;
}

// A gender word -> 'f' | 'm' | undefined. English words are matched whole: "female" contains "male", "woman" "man".
function genderWord(s) {
  const f = /여성(?!향)|여자|소녀|\b(female|woman|women|girl|lady)\b/i.test(s);
  const m = /남성(?!향)|남자|소년|\b(male|man|men|boy|guy)\b/i.test(s);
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
  state === 'loading' ? '음성 준비 중…' : `${item?.name || ''} 읽는 중`.trim();

// Card mode. n = cards available so far, shown = cards revealed, finished = reply done.
// advance=false is a sync pass (reveal the first card automatically); advance=true is a user click/Space.
// Returns the new shown count, the index revealed now (-1 if none) and whether to close the cards.
// Closing happens on the advance past the last card of a finished reply (or at once if it has no cards).
function cardStep(n, shown, finished, advance) {
  if (advance ? shown < n : shown === 0 && n > 0) return { shown: shown + 1, reveal: shown, close: false };
  return { shown, reveal: -1, close: finished && (advance || n === 0) };
}

// Card mode look-ahead: indices of the next `n` cards not shown yet that will be spoken (dialogue with something to say).
function cardAhead(list, shown, n = 2) {
  const out = [];
  for (let i = shown; i < list.length && out.length < n; i++) if (list[i].role === 'character' && speakable(list[i].text)) out.push(i);
  return out;
}

// What to show below the cards: '▼' = click to continue, '…' = next card not written yet.
const cardIndicator = (n, shown, finished) => (shown < n || finished ? '▼' : '…');

if (typeof module !== 'undefined') module.exports = { htmlToRaw, parseSegments, takeNew, groupSegments, groupItems, cardStep, cardAhead, cardIndicator, fishText, cueTags, isVoiceId, statusLabel, speakable, pickVoice, nextVoice, cleanPool, poolLists, genderWord, profileInfo, mergeProfile };
