// Runs in the top zeta-ai.io page (parse.js loaded first). Only on a plot profile page (/<locale>/plots/<id>/profile)
// it reads each character's gender/age from the description text already on screen and saves it for voice picking.
// No requests to zeta, no login token: DOM only. Elsewhere it only checks the URL once a second (zeta is an SPA).

const PREFIX = 'Profile image of '; // img alt on the Korean-locale page; another wording finds nothing (no data)
const nameOf = (img) => img.alt.slice(PREFIX.length).trim();

// Each character's block (one per character on the page): the largest ancestor of its image that holds images of this
// character only, below the section heading (the "캐릭터" h3) and at most 6 levels up. Only that block's <p> text is
// parsed; no label there means nothing is saved, never a label from further up (e.g. the user's persona).
function readPlot() {
  const found = {};
  const cast = [];
  for (const img of document.querySelectorAll(`img[alt^="${PREFIX}"]`)) {
    const name = nameOf(img);
    if (!name || name in found) continue;
    cast.push({ name, avatar: img.currentSrc || img.src });
    let block = null;
    for (let el = img.parentElement, i = 0; el && el !== document.body && i < 6; el = el.parentElement, i++) {
      if (el.querySelector('h3') || [...el.querySelectorAll(`img[alt^="${PREFIX}"]`)].some((x) => nameOf(x) !== name)) break;
      block = el;
    }
    const info = profileInfo([...(block?.querySelectorAll('p') || [])].map((p) => p.textContent).join('\n'));
    found[name] = (info.gender !== undefined || info.age) && info; // null gender: clears a stale one (mergeProfile)
  }
  for (const [name, info] of Object.entries(found)) if (info) save(name, info);
  // Show this plot's characters in the settings panel before the chat starts (the chat frame republishes its own list later).
  const sig = JSON.stringify(cast);
  if (cast.length && sig !== castSeen) { castSeen = sig; chrome.storage.local.set({ cast }).catch(() => {}); }
}
let castSeen = '';

// One name at a time over a fresh read (as content.js does): other tabs/the settings panel may write profiles meanwhile.
const saved = {};
let writes = Promise.resolve();
function save(name, info) {
  const sig = JSON.stringify(info);
  if (saved[name] === sig) return;
  saved[name] = sig;
  writes = writes.then(async () => {
    const { profiles = {} } = await chrome.storage.local.get('profiles');
    await chrome.storage.local.set({ profiles: { ...profiles, [name]: mergeProfile(profiles[name], info) } });
  }).catch(() => {}); // orphaned script (extension reloaded)
}

// Content renders late: watch the page for 20 s after arriving on a profile page, then stop.
let path = '';
let observer = null;
function check() {
  if (location.pathname === path) return;
  path = location.pathname;
  castSeen = '';
  observer?.disconnect();
  observer = null;
  if (!/^\/[^/]+\/plots\/[^/]+\/profile\/?$/.test(path)) return;
  let timer = 0;
  const o = (observer = new MutationObserver(() => { clearTimeout(timer); timer = setTimeout(readPlot, 300); }));
  o.observe(document.body, { childList: true, subtree: true });
  setTimeout(() => { if (observer !== o) return; o.disconnect(); clearTimeout(timer); readPlot(); }, 20000); // a final read: the debounce may never have fired
  readPlot();
}
check();
setInterval(check, 1000);
