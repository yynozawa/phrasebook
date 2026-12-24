'use strict';

/* =========================================================
   データ保存（localStorage）
   ========================================================= */
const STORE_KEY = 'phrasebook.v1';
const SETTINGS_KEY = 'phrasebook.settings.v1';
const DAY = 86400000;
const INTERVALS = [0, 1, 3, 7, 14, 30, 60, 120]; // 箱ごとの復習間隔（日）

let db = load(STORE_KEY, { decks: [] });
db.diary ||= [];
let settings = Object.assign(
  { voiceEn: '', voiceJa: '', rate: 1, volume: 1, autoVoice: true, dir: 'en', shuffle: true, cloudOn: false, cloudVoice: '', homeExcluded: [], autoGap: 1, autoCardGap: 0.5 },
  load(SETTINGS_KEY, {})
);

function load(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; }
}
delete settings.cloudKey; // 旧版：キーは端末に置かず、サーバーの環境変数へ移しました
db.deleted ||= {};
function save() { localStorage.setItem(STORE_KEY, JSON.stringify(db)); markDirty(); }
function saveSettings() { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); markDirty(); }
/** 削除したものを記録（他の端末と合わせるときに復活させないため） */
function markDeleted(...ids) {
  const now = Date.now();
  ids.forEach((id) => (db.deleted[id] = now));
  for (const [id, t] of Object.entries(db.deleted)) if (now - t > 180 * 86400000) delete db.deleted[id];
}

/* =========================================================
   クラウド同期（Vercel の /api/data）
   iPhone・iPad・PC で同じデータを使う。この端末にも控えを置くので、
   電波がないときも使え、つながったときに送る。
   ========================================================= */
const SYNC_KEY = 'phrasebook.sync.v1';
const SYNCED_PREFS = ['rate', 'volume', 'autoVoice', 'dir', 'shuffle', 'cloudOn', 'cloudVoice', 'homeExcluded', 'autoGap', 'autoCardGap']; // 端末ごとの声（voiceEn/Ja）は除く
let sync = Object.assign({ pw: '', version: 0, dirty: false, at: 0 }, load(SYNC_KEY, {}));
const saveSync = () => localStorage.setItem(SYNC_KEY, JSON.stringify(sync));
let pushTimer = null, syncing = false, syncState = 'off', syncError = '', pendingRemote = null;

function api(path, opt = {}) {
  return fetch(path, { ...opt, headers: { 'Content-Type': 'application/json', 'X-App-Password': sync.pw, ...(opt.headers || {}) } });
}
const pickPrefs = () => Object.fromEntries(SYNCED_PREFS.map((k) => [k, settings[k]]));
const snapshot = () => ({ decks: db.decks, diary: db.diary, deleted: db.deleted, prefs: pickPrefs() });

function markDirty() {
  if (!sync.pw) return;
  sync.dirty = true; saveSync();
  setSyncState('pending');
  clearTimeout(pushTimer);
  pushTimer = setTimeout(push, 1200);
}

function setSyncState(state, err = '') {
  syncState = state; syncError = err;
  const dot = $('#syncDot');
  if (dot) {
    const label = { off: '☁ 同期オフ', pending: '☁ 未送信', syncing: '☁ 同期中…', ok: '☁ 同期済み', error: '☁ 同期エラー', auth: '☁ 要パスワード' }[state];
    dot.textContent = label;
    dot.className = 'btn ghost sm sync-dot ' + state;
  }
  renderSyncInfo();
}

/** 2つのデータを合わせる。同じものは「学習が進んでいる方／新しい方」、片方で削除したものは削除 */
function mergeData(remote, local) {
  const deleted = { ...(remote.deleted || {}), ...(local.deleted || {}) };
  const alive = (x) => x && !deleted[x.id];
  const rDecks = new Map((remote.decks || []).map((d) => [d.id, d]));
  const decks = [];
  for (const ld of local.decks || []) {
    const rd = rDecks.get(ld.id);
    if (rd) {
      const rCards = new Map(rd.cards.map((c) => [c.id, c]));
      const lIds = new Set(ld.cards.map((c) => c.id));
      ld.cards = ld.cards.map((c) => { const r = rCards.get(c.id); return r && (r.reps || 0) > (c.reps || 0) ? r : c; })
        .concat(rd.cards.filter((c) => !lIds.has(c.id)));
      rDecks.delete(ld.id);
    }
    ld.cards = ld.cards.filter(alive);
    decks.push(ld);
  }
  decks.push(...rDecks.values());
  const diary = new Map();
  for (const e of [...(remote.diary || []), ...(local.diary || [])]) {
    const cur = diary.get(e.id);
    if (!cur || (e.updated || 0) >= (cur.updated || 0)) diary.set(e.id, e);
  }
  return { decks: decks.filter(alive), diary: [...diary.values()].filter(alive), deleted, prefs: local.prefs || remote.prefs || {} };
}

// 学習中・入力中に中身を入れ替えると困るので、そのときは後回し
const busy = () => !!(S || A || T) || !$('#viewCreate').hidden || !$('#viewDiaryEdit').hidden;

function applyData(data, version) {
  db.decks = data.decks || [];
  db.diary = data.diary || [];
  db.deleted = data.deleted || {};
  Object.assign(settings, data.prefs || {});
  localStorage.setItem(STORE_KEY, JSON.stringify(db));
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  sync.version = version; saveSync();
  pendingRemote = null;
  // 今の画面を描き直す
  if (!$('#viewHome').hidden) renderHome();
  if (!$('#viewDeck').hidden) renderDeck();
  if (!$('#viewDiary').hidden) renderDiaryList();
  if (!$('#viewDiaryRead').hidden) renderNotebook();
}
function applyPending() { if (pendingRemote && !busy()) applyData(pendingRemote.data, pendingRemote.version); }

async function push() {
  if (!sync.pw) return;
  if (syncing) { clearTimeout(pushTimer); pushTimer = setTimeout(push, 800); return; }
  syncing = true; setSyncState('syncing');
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await api('/api/data', { method: 'PUT', body: JSON.stringify({ baseVersion: sync.version, data: snapshot() }) });
      if (r.status === 401) { setSyncState('auth', 'パスワードが違います'); return; }
      if (r.status === 409) { // 他の端末が先に保存していた → 合わせてから送り直す
        const cur = await r.json();
        const merged = mergeData(cur.data || { decks: [] }, snapshot());
        db.decks = merged.decks; db.diary = merged.diary; db.deleted = merged.deleted;
        localStorage.setItem(STORE_KEY, JSON.stringify(db));
        sync.version = cur.version;
        continue;
      }
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
      sync.version = j.version; sync.dirty = false; sync.at = Date.now(); saveSync();
      setSyncState('ok');
      if (!$('#viewHome').hidden) renderHome();
      return;
    }
    throw new Error('他の端末と同時に保存が続いたため、あとで送り直します');
  } catch (e) {
    setSyncState('error', e.message === 'Failed to fetch' ? 'オフラインです（つながったら送ります）' : e.message);
  } finally { syncing = false; }
}

async function pull() {
  if (!sync.pw || syncing) return;
  if (sync.dirty) return push();
  setSyncState('syncing');
  try {
    const r = await api('/api/data');
    if (r.status === 401) return setSyncState('auth', 'パスワードが違います');
    const cur = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(cur.error || 'HTTP ' + r.status);
    if (!cur.data) { sync.version = cur.version; sync.dirty = true; saveSync(); return push(); } // クラウドが空 → この端末のデータを送る
    if (cur.version !== sync.version) {
      if (busy()) pendingRemote = cur; else applyData(cur.data, cur.version);
    }
    sync.at = Date.now(); saveSync();
    setSyncState('ok');
  } catch (e) {
    setSyncState('error', e.message === 'Failed to fetch' ? 'オフラインです' : e.message);
  }
}

/** この端末をクラウドにつなぐ（初回） */
async function connectSync(pw) {
  sync = { pw, version: 0, dirty: false, at: 0 };
  setSyncState('syncing');
  try {
    const r = await api('/api/data');
    if (r.status === 401) { sync.pw = ''; saveSync(); return setSyncState('off', 'パスワードが違います'); }
    const cur = await r.json().catch(() => ({}));
    if (!r.ok) { sync.pw = ''; saveSync(); return setSyncState('off', cur.error || 'HTTP ' + r.status); }
    saveSync();
    if (!cur.data) { sync.dirty = true; saveSync(); await push(); return toast('この端末のデータをクラウドに保存しました'); }
    // クラウドにデータがある：この端末にあるのが手つかずのサンプルだけなら、クラウドの方を使う
    const onlySample = !db.diary.length && db.decks.every((d) => d.name.startsWith('サンプル') && d.cards.every((c) => !c.reps));
    if (onlySample || !confirm('クラウドにデータがあります。\nこの端末のデータも合わせて残しますか？\n\nOK：両方を合わせる\nキャンセル：クラウドのデータだけを使う')) {
      applyData(cur.data, cur.version);
      setSyncState('ok');
      toast('クラウドのデータを読み込みました');
    } else {
      const merged = mergeData(cur.data, snapshot());
      db.decks = merged.decks; db.diary = merged.diary; db.deleted = merged.deleted;
      localStorage.setItem(STORE_KEY, JSON.stringify(db));
      sync.version = cur.version; sync.dirty = true; saveSync();
      await push();
      applyData(snapshot(), sync.version);
      toast('この端末とクラウドのデータを合わせました');
    }
  } catch (e) {
    sync.pw = ''; saveSync();
    setSyncState('off', e.message === 'Failed to fetch' ? 'サーバーにつながりません' : e.message);
  }
}
function disconnectSync() {
  sync = { pw: '', version: 0, dirty: false, at: 0 }; saveSync();
  setSyncState('off');
  toast('この端末の同期を解除しました（データはこの端末に残ります）');
}
function renderSyncInfo() {
  const box = $('#syncInfo');
  if (!box) return;
  const on = !!sync.pw;
  $('#syncPw').hidden = on; $('#syncConnect').hidden = on;
  $('#syncNow').hidden = !on; $('#syncOff').hidden = !on;
  const when = sync.at ? new Date(sync.at).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
  box.innerHTML = on
    ? `<b>${{ ok: '✅ 同期しています', pending: '⏳ 送信待ち', syncing: '🔄 同期中…', error: '⚠ 同期できませんでした', auth: '⚠ パスワードを確認してください' }[syncState] || ''}</b>
       <div>最後に同期：${when}</div>${syncError ? `<div class="err">${esc(syncError)}</div>` : ''}`
    : `<div>この端末はまだクラウドにつながっていません。</div>${syncError ? `<div class="err">${esc(syncError)}</div>` : ''}`;
}
// アプリに戻ってきたら最新を取りにいく
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') pull(); });
window.addEventListener('online', () => (sync.dirty ? push() : pull()));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t); toast._t = setTimeout(() => (t.hidden = true), 2200);
}

/* =========================================================
   音声（Web Speech API）
   ========================================================= */
const synth = window.speechSynthesis;
let voices = [];

function loadVoices() {
  if (!synth) return;
  voices = synth.getVoices();
  fillVoiceSelect($('#voiceEn'), (v) => /^en/i.test(v.lang), settings.voiceEn, 'voiceEn');
  fillVoiceSelect($('#voiceJa'), (v) => /^ja/i.test(v.lang), settings.voiceJa, 'voiceJa');
  updateVoiceInfo();
}
function fillVoiceSelect(sel, filter, current, key) {
  const list = voices.filter(filter);
  list.sort((a, b) => score(b) - score(a)); // 自然な声ほど上に
  sel.innerHTML = '<option value="">（自動：いちばん自然な声）</option>' +
    list.map((v) => `<option value="${esc(v.voiceURI)}">${qualityMark(v)}${esc(v.name)} — ${esc(v.lang)}</option>`).join('');
  sel.value = current && list.some((v) => v.voiceURI === current) ? current : '';
  sel.onchange = () => { settings[key] = sel.value; saveSettings(); updateVoiceInfo(); };
}

// macOS / iOS のおもしろ音声・旧式音声（学習には不向き）
const NOVELTY = /\b(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Good News|Jester|Organ|Superstar|Trinoids|Whisper|Wobble|Zarvox|Fred|Junior|Kathy|Ralph|Eddy|Flo|Grandma|Grandpa|Reed|Rocko|Sandy|Shelley)\b/i;

/** 声の自然さを点数化（大きいほど自然） */
function score(v) {
  const id = `${v.name} ${v.voiceURI}`;
  let s = 0;
  if (/premium/i.test(id)) s += 10;                        // iPhone / Mac のプレミアム音声
  if (/natural|neural/i.test(id)) s += 9;                  // Edge の Microsoft Natural 音声
  if (/enhanced|siri/i.test(id)) s += 7;                   // iPhone / Mac の拡張音声・Siri音声
  if (/google/i.test(id)) s += 6;                          // Chrome / Android の Google 音声
  if (/online/i.test(id)) s += 2;
  if (/compact/i.test(id)) s -= 2;                         // 簡易版の音声
  if (NOVELTY.test(v.name) || /eloquence|speech\.synthesis\.voice/i.test(v.voiceURI)) s -= 20;
  if (/^(en-US|ja-JP)$/i.test(v.lang.replace('_', '-'))) s += 1;
  return s;
}
const qualityMark = (v) => (score(v) >= 6 ? '★ ' : '');

function pickVoice(lang) {
  const key = lang === 'ja' ? settings.voiceJa : settings.voiceEn;
  if (key) { const v = voices.find((x) => x.voiceURI === key); if (v) return v; }
  const re = lang === 'ja' ? /^ja/i : /^en/i;
  return voices.filter((v) => re.test(v.lang)).sort((a, b) => score(b) - score(a))[0] || null;
}

/** 設定画面：今使われている声と、高品質な声の入れ方を表示 */
function updateVoiceInfo() {
  const box = $('#voiceInfo');
  if (!box) return;
  if (cloudReady()) {
    box.innerHTML = `<div>いま使われている英語の声：<b>${esc(settings.cloudVoice)}</b> ✅ ネイティブ音声（Google）</div>
      <div class="hint">通信できないときや無料枠の上限に近いときは、自動でブラウザの音声に切り替わります。</div>`;
    return;
  }
  const v = pickVoice('en');
  const good = v && score(v) >= 6;
  const ua = navigator.userAgent;
  const tip = /iPhone|iPad|Macintosh/.test(ua) && 'ontouchend' in document
    ? '設定 → アクセシビリティ → 読み上げコンテンツ → 声 → 英語 で、「プレミアム」または「拡張」と付いた声（例：Ava、Zoe、Evan）をダウンロードし、このアプリを開き直してください。'
    : /Android/.test(ua)
      ? '設定 → 言語と入力（ユーザー補助）→ テキスト読み上げ → Google 音声サービス → 音声データをインストール で、英語（米国）の声をダウンロードしてください。'
      : /Macintosh/.test(ua)
        ? 'システム設定 → アクセシビリティ → 読み上げコンテンツ → システムの声 → 声を管理 で「プレミアム」の英語の声を追加するか、Edge / Chrome で開いてください。'
        : 'Microsoft Edge で開くと「Microsoft ○○ Online (Natural)」という、とても自然な声が使えます。';
  box.innerHTML = `<div>いま使われている英語の声：<b>${v ? esc(v.name) : '（見つかりません）'}</b> ${good ? '✅ 高品質' : '⚠ 標準品質'}</div>
    <div class="hint">${good ? '★ の付いた声は自然な高品質音声です。' : 'もっと自然な声にするには：' + tip}</div>`;
}

/* ---------- ネイティブ音声（Google Cloud Text-to-Speech） ----------
   ・Google のキーはサーバー（Vercel の環境変数）にだけ置き、/api/tts が中継する
   ・今月の文字数はサーバーで iPhone・iPad・PC 合わせて数え、上限を超えそうなら断る
   ・一度作った音声は IndexedDB に保存し、2回目以降は通信なし（＝無料）
   ・速度は再生側で変えるので、同じ文は1回しか作らない
   ・上限に近いときや通信できないときはブラウザの音声に切り替え */
localStorage.removeItem('phrasebook.ttsUsage.v1'); // 旧版の端末ごとの文字数
let ttsUsed = null, ttsCap = 900000;
const cloudReady = () => !!(settings.cloudOn && settings.cloudVoice && sync.pw);

let idbP;
function idb() {
  return (idbP ||= new Promise((res, rej) => {
    const r = indexedDB.open('phrasebook-tts', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('audio');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
}
async function idbReq(mode, fn) {
  const d = await idb();
  return new Promise((res) => {
    const q = fn(d.transaction('audio', mode).objectStore('audio'));
    q.onsuccess = () => res(q.result); q.onerror = () => res(undefined);
  });
}
const idbGet = (k) => idbReq('readonly', (s) => s.get(k)).catch(() => undefined);
const idbPut = (k, v) => idbReq('readwrite', (s) => s.put(v, k)).catch(() => undefined);
const idbCount = () => idbReq('readonly', (s) => s.count()).catch(() => 0);

async function cloudAudio(text) {
  const voice = settings.cloudVoice;
  const cacheKey = voice + '|' + text;
  const hit = await idbGet(cacheKey);
  if (hit) return hit;
  const r = await api('/api/tts', { method: 'POST', body: JSON.stringify({ text, voice }) });
  const j = await r.json().catch(() => ({}));
  if (j.used != null) { ttsUsed = j.used; ttsCap = j.cap; }
  if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
  const blob = new Blob([Uint8Array.from(atob(j.audioContent), (c) => c.charCodeAt(0))], { type: 'audio/mpeg' });
  idbPut(cacheKey, blob);
  return blob;
}

const player = new Audio();
let playerUrl = null, audioFin = null, playId = 0;
function stopAudio() {
  player.pause();
  if (audioFin) { const f = audioFin; audioFin = null; f(); }
}
function playBlob(blob, rate) {
  stopAudio();
  const id = ++playId;
  if (playerUrl) URL.revokeObjectURL(playerUrl);
  playerUrl = URL.createObjectURL(blob);
  return new Promise((resolve) => {
    audioFin = resolve;
    const fin = () => { if (id === playId && audioFin === resolve) { audioFin = null; resolve(); } };
    player.onended = fin; player.onerror = fin;
    player.src = playerUrl;
    player.preservesPitch = true;
    player.defaultPlaybackRate = player.playbackRate = rate;
    player.volume = settings.volume;
    player.play().catch(fin);
  });
}
// iPhone では最初のタップで再生を許可しておく
document.addEventListener('pointerdown', () => {
  player.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
  player.play().catch(() => {});
}, { once: true });

let cloudFailAt = 0;
function cloudFail(e) {
  if (Date.now() - cloudFailAt < 60000) return;
  cloudFailAt = Date.now();
  toast(e.message === 'cap'
    ? '今月の無料枠の上限に近いので、ブラウザの音声で読みます'
    : 'ネイティブ音声を使えませんでした（' + e.message.slice(0, 60) + '）');
}

let speakId = 0;
/** テキストを読み上げ、読み終わったら resolve する */
async function speak(text, lang = 'en', rateMul = 1) {
  if (!text) return;
  const id = ++speakId;
  stopAudio();
  if (synth) synth.cancel();
  if (lang === 'en' && cloudReady()) {
    try {
      const blob = await cloudAudio(text);
      if (id !== speakId) return;
      return await playBlob(blob, Math.max(0.3, Math.min(2, settings.rate * rateMul)));
    } catch (e) {
      if (id !== speakId) return;
      cloudFail(e);
    }
  }
  return browserSpeak(text, lang, rateMul);
}
function browserSpeak(text, lang, rateMul) {
  return new Promise((resolve) => {
    if (!synth || !text) return resolve();
    synth.cancel();
    const u = new SpeechSynthesisUtterance(text);
    const v = pickVoice(lang);
    if (v) u.voice = v;
    u.lang = v ? v.lang : (lang === 'ja' ? 'ja-JP' : 'en-US');
    u.rate = Math.max(0.3, Math.min(2, settings.rate * rateMul));
    u.volume = settings.volume;
    let done = false;
    const fin = () => { if (!done) { done = true; resolve(); } };
    u.onend = fin; u.onerror = fin;
    // 念のためのタイムアウト（ブラウザによって onend が来ないことがある）
    setTimeout(fin, 2000 + text.length * 180 / u.rate);
    synth.speak(u);
  });
}
function stopSpeech() { speakId++; stopAudio(); if (synth) synth.cancel(); }

const guessKind = (s) => (s.trim().split(/\s+/).length <= 1 ? 'word' : 'phrase');


/* 無料翻訳（MyMemory）で日本語訳を自動入力 */
async function translate(text) {
  const url = 'https://api.mymemory.translated.net/get?langpair=en|ja&q=' + encodeURIComponent(text.slice(0, 480));
  const r = await fetch(url);
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const j = await r.json();
  if (j.responseStatus && Number(j.responseStatus) !== 200) throw new Error(j.responseDetails || 'error');
  return (j.responseData?.translatedText || '').trim();
}

/* =========================================================
   発音記号（IPA）：無料辞書 API（dictionaryapi.dev）を単語ごとに引く
   ========================================================= */
const IPA_KEY = 'phrasebook.ipa.v1';
let ipaCache = load(IPA_KEY, {});
// 辞書の結果がばらつく機能語・短縮形は米音で固定
const IPA_FIXED = {
  a: 'ə', an: 'ən', the: 'ðə', i: 'aɪ', you: 'juː', he: 'hiː', she: 'ʃiː', we: 'wiː', they: 'ðeɪ', it: 'ɪt',
  me: 'miː', my: 'maɪ', your: 'jʊr', to: 'tuː', of: 'əv', and: 'ænd', or: 'ɔːr', for: 'fɔːr', in: 'ɪn', on: 'ɑːn',
  at: 'æt', is: 'ɪz', are: 'ɑːr', was: 'wʌz', be: 'biː', do: 'duː', that: 'ðæt', with: 'wɪð', what: 'wʌt',
  "i'm": 'aɪm', "i've": 'aɪv', "i'll": 'aɪl', "i'd": 'aɪd', "you're": 'jʊr', "you've": 'juːv', "you'll": 'juːl',
  "we're": 'wɪr', "we've": 'wiːv', "we'll": 'wiːl', "they're": 'ðɛr', "they've": 'ðeɪv', "it's": 'ɪts',
  "that's": 'ðæts', "what's": 'wʌts', "let's": 'lɛts', "there's": 'ðɛrz', "here's": 'hɪrz',
  "don't": 'doʊnt', "can't": 'kænt', "won't": 'woʊnt', "doesn't": 'ˈdʌzənt', "didn't": 'ˈdɪdənt',
  "isn't": 'ˈɪzənt', "aren't": 'ɑːrnt', "wasn't": 'ˈwʌzənt', "weren't": 'wɝːnt', "haven't": 'ˈhævənt',
  "hasn't": 'ˈhæzənt', "couldn't": 'ˈkʊdənt', "wouldn't": 'ˈwʊdənt', "shouldn't": 'ˈʃʊdənt',
};
const IPA_SUFFIX = { s: 's', re: 'ɚ', ve: 'v', ll: 'l', d: 'd', m: 'm' };

function pickIpa(entries) {
  const ph = entries.flatMap((e) => e.phonetics || []).filter((p) => p.text);
  const t = (ph.find((p) => /-us\.mp3$/.test(p.audio || '')) || ph[0])?.text || entries.find((e) => e.phonetic)?.phonetic || '';
  return t.replace(/^[/[]|[/\]]$/g, '').trim();
}
/** 1語の IPA。見つからなければ ''、通信失敗なら null */
async function wordIpa(w) {
  if (IPA_FIXED[w]) return IPA_FIXED[w];
  if (w in ipaCache) return ipaCache[w];
  let ipa = '';
  try {
    const r = await fetch('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(w));
    if (r.ok) ipa = pickIpa(await r.json());
    else if (r.status !== 404) return null;
  } catch { return null; }
  if (!ipa && w.includes("'")) { // 例：John's → 基本形 + 語尾
    const [base, suf] = w.split("'");
    const b = base && IPA_SUFFIX[suf] ? await wordIpa(base) : '';
    if (b) ipa = b + IPA_SUFFIX[suf];
  }
  ipaCache[w] = ipa;
  localStorage.setItem(IPA_KEY, JSON.stringify(ipaCache));
  return ipa;
}
/** 文全体の IPA（例：/naɪs tuː mit juː/）。辞書にない語はそのまま残す */
async function phraseIpa(text) {
  const ws = text.toLowerCase().replace(/[’‘]/g, "'").match(/[a-z]+(?:['-][a-z]+)*/g) || [];
  if (!ws.length) return '';
  const got = await Promise.all(ws.map(wordIpa));
  if (got.every((x) => !x)) return '';
  return '/' + got.map((x, i) => x || ws[i]).join(' ') + '/';
}

/* =========================================================
   画面遷移
   ========================================================= */
let currentDeckId = null;
const VIEWS = ['#viewHome', '#viewCreate', '#viewDeck', '#viewDiary', '#viewDiaryEdit', '#viewDiaryRead'];
function show(view) {
  VIEWS.forEach((v) => ($(v).hidden = v !== view));
  $('#mainTabs').hidden = !['#viewHome', '#viewDiary'].includes(view);
  $$('#mainTabs button').forEach((b) => b.classList.toggle('on', (b.dataset.tab === 'diary') === view.startsWith('#viewDiary')));
  window.scrollTo(0, 0);
  applyPending();
  if (view === '#viewHome') renderHome();
  if (view === '#viewDeck') renderDeck();
  if (view === '#viewDiary') renderDiaryList();
  if (view === '#viewDiaryRead') renderNotebook();
}
$$('#mainTabs button').forEach((b) => (b.onclick = () => show(b.dataset.tab === 'diary' ? '#viewDiary' : '#viewHome')));
$$('[data-back]').forEach((b) => (b.onclick = () => show(currentDeckId && b.closest('#viewCreate') && createTarget ? '#viewDeck' : '#viewHome')));

const FAV = '__fav';
/** お気に入り：全デッキの ★ を付けたカードを集めた「仮のデッキ」 */
const favDeck = () => ({ id: FAV, name: '★ お気に入り', virtual: true, cards: db.decks.flatMap((d) => d.cards.filter((c) => c.fav)) });
const getDeck = (id) => (id === FAV ? favDeck() : db.decks.find((d) => d.id === id));
const isDue = (c, now = Date.now()) => !c.due || c.due <= now;

function renderHome() {
  const list = $('#deckList');
  const fav = favDeck();
  const favDue = fav.cards.filter((c) => isDue(c)).length;
  const favRow = db.decks.length ? `<div class="deck fav-deck" data-id="${FAV}">
      <div><h3>${esc(fav.name)}${fav.cards.length ? (favDue ? `<span class="badge">復習 ${favDue}</span>` : '<span class="badge ok">完了</span>') : ''}</h3>
      <div class="meta">${fav.cards.length ? `全 ${fav.cards.length} 枚（全デッキから）` : 'カードの ☆ を押すとここに集まります'}</div></div>
      <span class="go">開く ›</span></div>` : '';
  list.innerHTML = favRow + db.decks.map((d) => {
    const due = d.cards.filter((c) => isDue(c)).length;
    const learned = d.cards.filter((c) => (c.box || 0) >= 3).length;
    return `<div class="deck" data-id="${d.id}">
      <div><h3>${esc(d.name)}${due ? `<span class="badge">復習 ${due}</span>` : '<span class="badge ok">完了</span>'}</h3>
      <div class="meta">全 ${d.cards.length} 枚 ・ 定着 ${learned} 枚</div></div>
      <span class="go">開く ›</span></div>`;
  }).join('');
  $('#emptyDecks').hidden = db.decks.length > 0;
  $$('.deck').forEach((el) => (el.onclick = () => { currentDeckId = el.dataset.id; show('#viewDeck'); }));
  renderMulti();
}

/* ---------- まとめて学習（全デッキ／選んだデッキ） ----------
   選んでいないデッキを覚えておくので、新しく作ったデッキは最初から入る */
const pickedDecks = () => db.decks.filter((d) => !(settings.homeExcluded || []).includes(d.id));
/** 複数のデッキに同じ英文があるときは1枚にまとめる（練習・自動再生用） */
function uniqueCards(decks) {
  const seen = new Set();
  return decks.flatMap((d) => d.cards).filter((c) => { const k = c.en.trim().toLowerCase(); return !seen.has(k) && seen.add(k); });
}
function renderMulti() {
  $('#multiBox').hidden = !db.decks.length;
  const ex = new Set(settings.homeExcluded || []);
  $('#mPicks').innerHTML = db.decks.map((d) =>
    `<label class="pick"><input type="checkbox" value="${d.id}" ${ex.has(d.id) ? '' : 'checked'}> ${esc(d.name)} <span class="cnt">${d.cards.length}</span></label>`).join('');
  $$('#mPicks input').forEach((i) => (i.onchange = () => {
    settings.homeExcluded = $$('#mPicks input').filter((x) => !x.checked).map((x) => x.value);
    saveSettings(); renderMulti();
  }));
  const decks = pickedDecks();
  const due = decks.reduce((n, d) => n + d.cards.filter((c) => isDue(c)).length, 0);
  $('#dueAll').textContent = due + ' 件';
  $('#mScope').textContent = !decks.length ? '（デッキを選んでください）' : decks.length === db.decks.length ? '（全デッキ）' : `（${decks.length} デッキ）`;
  $('#mCount').textContent = `${uniqueCards(decks).length} 枚`;
  ['#btnReviewAll', '#mPractice', '#mAuto'].forEach((id) => ($(id).disabled = !decks.length));
}
$('#mAll').onclick = () => { settings.homeExcluded = []; saveSettings(); renderMulti(); };
$('#mNone').onclick = () => { settings.homeExcluded = db.decks.map((d) => d.id); saveSettings(); renderMulti(); };
$('#mPractice').onclick = () => {
  const cards = uniqueCards(pickedDecks());
  if (!cards.length) return toast('選んだデッキにカードがありません');
  startStudy(ordered(cards), false);
};
$('#mAuto').onclick = () => {
  const cards = uniqueCards(pickedDecks());
  if (!cards.length) return toast('選んだデッキにカードがありません');
  startAuto(ordered(cards));
};

/* ---------- 作成画面（入力した文 = 1枚のカード） ---------- */
let createTarget = null; // 既存デッキに追加する場合のID
let addedThisTime = [];

$('#btnCreate').onclick = () => openCreate(currentDeckId && !$('#viewDeck').hidden ? currentDeckId : (db.decks[0]?.id || null));
function openCreate(deckId) {
  createTarget = deckId;
  addedThisTime = [];
  renderPicks(new Set(deckId && getDeck(deckId) ? [deckId] : []), !db.decks.length);
  $('#deckName').value = '';
  clearInputs();
  renderAdded();
  show('#viewCreate');
  $('#srcText').focus();
}
/** 保存先のチェックボックス（複数選択可） */
function renderPicks(checked, newChecked = false) {
  $('#deckPicks').innerHTML = db.decks.map((d) =>
    `<label class="pick"><input type="checkbox" value="${d.id}" ${checked.has(d.id) ? 'checked' : ''}> ${esc(d.name)}</label>`).join('') +
    `<label class="pick new"><input type="checkbox" id="pickNew" ${newChecked ? 'checked' : ''}> ＋ 新しいデッキ</label>`;
  const upd = () => { $('#deckName').hidden = !$('#pickNew').checked; };
  $('#pickNew').onchange = () => { upd(); if ($('#pickNew').checked) $('#deckName').focus(); };
  upd();
}
const pickedDeckIds = () => $$('#deckPicks input[value]:checked').map((i) => i.value);

function clearInputs() { ['#srcText', '#ipaText', '#jaText', '#noteText'].forEach((id) => ($(id).value = '')); }

function renderAdded() {
  $('#addedBox').hidden = !addedThisTime.length;
  $('#addedCount').textContent = `${addedThisTime.length} 枚`;
  $('#addedList').innerHTML = addedThisTime.slice().reverse()
    .map(({ card: c, decks }) => `<div class="added"><b>${esc(c.en)}</b>${c.ipa ? `<span class="ipa">${esc(c.ipa)}</span>` : ''}<span>${esc(c.ja)}</span>
      <span class="decks">→ ${decks.map((d) => esc(d.name)).join('、')}</span></div>`).join('');
}

/* 発音記号の自動入力 */
async function fillIpaField(force) {
  const en = $('#srcText').value.trim();
  if (!en || (!force && $('#ipaText').value.trim())) return;
  const ipa = await phraseIpa(en);
  if ($('#srcText').value.trim() !== en) return; // 取得中に書き換えられた
  if (ipa) $('#ipaText').value = ipa;
  else if (force) toast('発音記号が見つかりませんでした');
}
$('#btnIpa').onclick = async () => {
  if (!$('#srcText').value.trim()) return toast('先に英語を入力してください');
  const btn = $('#btnIpa');
  btn.disabled = true; btn.textContent = '🔤 取得中…';
  await fillIpaField(true);
  btn.disabled = false; btn.textContent = '🔤 発音記号を自動入力';
};
$('#srcText').addEventListener('blur', () => fillIpaField(false));
$('#srcText').addEventListener('input', () => { $('#ipaText').value = ''; });

$('#btnTranslate').onclick = async () => {
  const en = $('#srcText').value.trim();
  if (!en) return toast('先に英語を入力してください');
  const btn = $('#btnTranslate');
  btn.disabled = true; btn.textContent = '🌐 翻訳中…';
  try { $('#jaText').value = await translate(en); }
  catch { toast('翻訳に失敗しました（無料枠の上限の可能性）'); }
  btn.disabled = false; btn.textContent = '🌐 訳を自動入力';
};
$('#btnPreview').onclick = () => speak($('#srcText').value.trim(), 'en');

$('#btnSaveDeck').onclick = () => {
  const en = $('#srcText').value.trim().replace(/\s*\n\s*/g, ' ');
  if (!en) return toast('英語を入力してください');
  const targets = pickedDeckIds().map(getDeck).filter(Boolean);
  const makeNew = $('#pickNew').checked;
  if (!targets.length && !makeNew) return toast('保存先のデッキを選んでください');
  if (makeNew) {
    const name = $('#deckName').value.trim() || `デッキ ${new Date().toLocaleDateString('ja-JP')}`;
    const deck = { id: uid(), name, created: Date.now(), cards: [] };
    db.decks.unshift(deck);
    targets.unshift(deck);
    $('#deckName').value = '';
  }
  // 以降も同じ保存先（作ったデッキを含む）に続けて追加
  renderPicks(new Set(targets.map((d) => d.id)));

  const same = (c) => c.en.toLowerCase() === en.toLowerCase();
  const added = targets.filter((d) => !d.cards.some(same));
  const skipped = targets.filter((d) => d.cards.some(same));
  if (!added.length) { save(); return toast('選んだデッキにはすでに同じカードがあります'); }

  const base = { en, ipa: $('#ipaText').value.trim(), ja: $('#jaText').value.trim(), note: $('#noteText').value.trim(), kind: guessKind(en) };
  // デッキごとに別カード（学習記録はデッキごとに独立）
  const cards = added.map((d) => { const c = { id: uid(), ...base, box: 0, due: 0, reps: 0 }; d.cards.push(c); return c; });
  save();
  currentDeckId = createTarget = added[0].id;
  const entry = { card: cards[0], decks: added };
  addedThisTime.push(entry);
  renderAdded();
  clearInputs();
  toast(`${added.map((d) => `「${d.name}」`).join('')}に追加しました` + (skipped.length ? `（${skipped.length} 個は重複のためスキップ）` : ''));
  $('#srcText').focus();
  // 発音記号が空なら裏で取得して全カードに反映
  if (!base.ipa) phraseIpa(en).then((ipa) => {
    if (!ipa) return;
    cards.forEach((c) => { if (!c.ipa) c.ipa = ipa; });
    save();
    if (!$('#viewCreate').hidden) renderAdded();
  });
};
['#srcText', '#ipaText', '#jaText', '#noteText'].forEach((id) => $(id).addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('#btnSaveDeck').click(); }
}));


/* ---------- デッキ画面 ---------- */
function renderDeck() {
  const d = getDeck(currentDeckId);
  if (!d) return show('#viewHome');
  $('#deckTitle').textContent = (d.virtual ? '' : '📚 ') + d.name;
  ['#btnRenameDeck', '#btnAddMore', '#btnDeleteDeck'].forEach((id) => ($(id).hidden = !!d.virtual));
  const home = (c) => db.decks.find((x) => x.cards.includes(c));
  $('#deckDue').textContent = d.cards.filter((c) => isDue(c)).length;
  $('#cardCount').textContent = `${d.cards.length} 枚`;
  $('#btnFillIpa').hidden = !d.cards.some((c) => !c.ipa);
  $$('#direction button').forEach((b) => b.classList.toggle('on', b.dataset.dir === settings.dir));
  $('#optShuffle').checked = settings.shuffle;
  $('#cardTable').innerHTML = d.cards.map((c) => `
    <div class="crow" data-id="${c.id}">
      <button class="icon say" title="再生">▶</button>
      <div>
        <div class="t-en" contenteditable="plaintext-only" spellcheck="false">${esc(c.en)}</div>
        <div class="t-ja" contenteditable="plaintext-only" data-ph="訳を追加">${esc(c.ja) || '<span class="hint">（クリックして訳を追加）</span>'}</div>
        ${c.note ? `<div class="hint">${esc(c.note)}</div>` : ''}
        ${d.virtual ? `<div class="hint">📚 ${esc(home(c)?.name)}</div>` : ''}
        ${c.alts?.length ? `<div class="hint">💬 言い替え ${c.alts.length} 件</div>` : ''}
      </div>
      <div class="row gap-s"><span class="lv">${levelLabel(c)}</span>
        <button class="icon fav ${c.fav ? 'on' : ''}" title="お気に入り">${c.fav ? '★' : '☆'}</button>
        <button class="icon tool t-split" title="フレーズを分ける">✂</button>
        <button class="icon tool t-alts" title="言い替え">💬</button>
        ${d.virtual ? '' : '<button class="icon del" title="削除">🗑</button>'}</div>
    </div>`).join('') || `<p class="empty">${d.virtual ? 'お気に入りのカードはまだありません。各カードの ☆ を押すと登録できます。' : 'カードがありません'}</p>`;

  $$('.crow').forEach((row) => {
    const c = d.cards.find((x) => x.id === row.dataset.id);
    row.querySelector('.say').onclick = () => speak(c.en, 'en');
    const en = row.querySelector('.t-en'), ja = row.querySelector('.t-ja');
    en.onblur = () => {
      const v = en.textContent.trim();
      if (!v || v === c.en) return;
      c.en = v; c.ipa = ''; save(); // 発音記号は一覧に出さず、カード学習・自動再生で表示
      phraseIpa(v).then((x) => { if (x && c.en === v && !c.ipa) { c.ipa = x; save(); } });
    };
    ja.onfocus = () => { if (!c.ja) ja.textContent = ''; };
    ja.onblur = () => { c.ja = ja.textContent.trim(); save(); if (!c.ja) ja.innerHTML = '<span class="hint">（クリックして訳を追加）</span>'; };
    row.querySelector('.t-split').onclick = () => openTool(c, 'split');
    row.querySelector('.t-alts').onclick = () => openTool(c, 'alts');
    row.querySelector('.fav').onclick = () => { toggleFav(c); renderDeck(); };
    if (!d.virtual) row.querySelector('.del').onclick = () => {
      if (!confirm('このカードを削除しますか？')) return;
      markDeleted(c.id); d.cards = d.cards.filter((x) => x !== c); save(); renderDeck();
    };
  });
}
function levelLabel(c) {
  if (!c.reps) return '未学習';
  const days = Math.ceil(((c.due || 0) - Date.now()) / DAY);
  return `Lv${c.box} ・ ${days <= 0 ? '今日' : days + '日後'}`;
}
$$('#direction button').forEach((b) => (b.onclick = () => { settings.dir = b.dataset.dir; saveSettings(); renderDeck(); }));
$('#optShuffle').onchange = (e) => { settings.shuffle = e.target.checked; saveSettings(); };
$('#btnAddMore').onclick = () => openCreate(currentDeckId);
function toggleFav(c) {
  c.fav = !c.fav;
  if (!c.fav) delete c.fav;
  save();
  toast(c.fav ? '★ お気に入りに登録しました' : 'お気に入りから外しました');
}
$('#btnRenameDeck').onclick = () => {
  const d = getDeck(currentDeckId);
  if (!d || d.virtual) return;
  const name = prompt('新しいデッキ名', d.name);
  if (name == null) return;
  const v = name.trim();
  if (!v) return toast('デッキ名を入れてください');
  if (v === d.name) return;
  d.name = v; save(); renderDeck();
  toast('デッキ名を変更しました');
};
$('#btnFillIpa').onclick = async () => {
  const d = getDeck(currentDeckId);
  const todo = d.cards.filter((c) => !c.ipa);
  const btn = $('#btnFillIpa');
  btn.disabled = true;
  let n = 0;
  for (let i = 0; i < todo.length; i += 4) { // 4枚ずつ取得
    btn.textContent = `🔤 取得中… ${i}/${todo.length}`;
    const got = await Promise.all(todo.slice(i, i + 4).map((c) => phraseIpa(c.en)));
    got.forEach((x, k) => { if (x) { todo[i + k].ipa = x; n++; } });
  }
  save();
  btn.disabled = false; btn.textContent = '🔤 発音記号を取得';
  toast(`${n} 枚に発音記号を付けました` + (n < todo.length ? `（${todo.length - n} 枚は見つからず）` : ''));
  if (currentDeckId === d.id && !$('#viewDeck').hidden) renderDeck();
};
$('#btnDeleteDeck').onclick = () => {
  const d = getDeck(currentDeckId);
  if (!confirm(`デッキ「${d.name}」（${d.cards.length}枚）を削除しますか？元に戻せません。`)) return;
  markDeleted(d.id, ...d.cards.map((c) => c.id)); db.decks = db.decks.filter((x) => x !== d); save(); currentDeckId = null; show('#viewHome');
};

const shuffled = (arr) => { const a = [...arr]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const ordered = (arr) => (settings.shuffle ? shuffled(arr) : [...arr]);

$('#btnStudy').onclick = () => {
  const d = getDeck(currentDeckId);
  const due = d.cards.filter((c) => isDue(c));
  if (!due.length) return toast('今日復習するカードはありません 🎉 「全カード練習」もどうぞ');
  startStudy(ordered(due), true);
};
$('#btnPractice').onclick = () => {
  const d = getDeck(currentDeckId);
  if (!d.cards.length) return toast('カードがありません');
  startStudy(ordered(d.cards), false);
};
$('#btnReviewAll').onclick = () => {
  const due = pickedDecks().flatMap((d) => d.cards.filter((c) => isDue(c)));
  if (!due.length) return toast('選んだデッキに今日復習するカードはありません 🎉');
  startStudy(ordered(due), true);
};
$('#btnAuto').onclick = () => {
  const d = getDeck(currentDeckId);
  if (!d.cards.length) return toast('カードがありません');
  startAuto(ordered(d.cards));
};

/* =========================================================
   学習（フラッシュカード + 間隔反復）
   ========================================================= */
let S = null; // セッション

function startStudy(cards, srs) {
  S = { queue: cards, idx: 0, total: cards.length, srs, revealed: false, done: 0 };
  $('#modeChip').textContent = srs ? '📖 学習（記録あり）' : '🔄 練習モード';
  updateAutoVoiceChip();
  $('#studyModal').hidden = false;
  showCard();
}
function cur() { return S.queue[S.idx]; }
function frontIsEn(c) { return settings.dir === 'en' || !c.ja; }

function showCard() {
  const c = cur();
  if (!c) return finishStudy();
  S.revealed = false;
  const en = frontIsEn(c);
  $('#kind').textContent = c.kind === 'word' ? '単語' : 'フレーズ';
  $('#front').textContent = en ? c.en : c.ja;
  $('#answer').textContent = en ? (c.ja || '（訳が未登録です）') : c.en;
  $('#frontIpa').textContent = en ? c.ipa || '' : '';
  $('#answerIpa').textContent = en ? '' : c.ipa || '';
  $('#note').textContent = c.note || '';
  updateFavChip();
  $('.card-tools').hidden = false;
  $('#back').hidden = true;
  $('#flashHint').hidden = false;
  $('#btnsReveal').hidden = false;
  $('#btnsGrade').hidden = true;
  $('#remain').textContent = `残り ${S.queue.length - S.idx} 枚`;
  $('#progressBar').style.width = (S.done / S.total) * 100 + '%';
  if (settings.autoVoice && en) speak(c.en, 'en');
  else stopSpeech();
}
function reveal() {
  if (!S || S.revealed) return;
  S.revealed = true;
  $('#back').hidden = false;
  $('#flashHint').hidden = true;
  $('#btnsReveal').hidden = true;
  $('#btnsGrade').hidden = false;
  if (settings.autoVoice && !frontIsEn(cur())) speak(cur().en, 'en');
}
function grade(g) {
  if (!S || !S.revealed) return;
  const c = cur();
  if (S.srs) {
    const now = Date.now();
    c.reps = (c.reps || 0) + 1;
    if (g === 0) c.box = 0;
    else if (g === 1) c.box = Math.max(1, c.box || 0);
    else if (g === 2) c.box = Math.min((c.box || 0) + 1, INTERVALS.length - 1);
    else c.box = Math.min((c.box || 0) + 2, INTERVALS.length - 1);
    c.due = g === 0 ? now : now + INTERVALS[c.box] * DAY - 3600000; // 1時間の余裕
    save();
  }
  if (g === 0) {
    // 3枚後にもう一度出す
    S.queue.splice(Math.min(S.idx + 4, S.queue.length), 0, c);
  } else S.done++;
  S.idx++;
  showCard();
}
function finishStudy() {
  $('#progressBar').style.width = '100%';
  $('#kind').textContent = '';
  $('#front').textContent = '🎉 おつかれさまでした！';
  $('#answer').textContent = `${S.total} 枚を学習しました`;
  $('#frontIpa').textContent = $('#answerIpa').textContent = '';
  $('#note').textContent = '';
  $('#back').hidden = false;
  $('#flashHint').hidden = true;
  $('#btnsReveal').hidden = true;
  $('#btnsGrade').hidden = true;
  $('#remain').textContent = '完了';
  $('.card-tools').hidden = true;
  $('#btnFav').hidden = true;
  S.finished = true;
}
function closeStudy() {
  stopSpeech();
  $('#studyModal').hidden = true;
  S = null;
  applyPending();
  if (!$('#viewDeck').hidden) renderDeck(); else renderHome();
}
function updateAutoVoiceChip() {
  const b = $('#toggleAutoVoice');
  b.textContent = settings.autoVoice ? '🔊 自動音声ON' : '🔇 自動音声OFF';
  b.classList.toggle('off', !settings.autoVoice);
}

$('#flash').onclick = (e) => { if (e.target.closest('.flash-tools')) return; if (S?.finished) return closeStudy(); reveal(); };
$('#btnReveal').onclick = reveal;
$$('#btnsGrade .g').forEach((b) => (b.onclick = () => grade(Number(b.dataset.g))));
$('#btnSpeak').onclick = () => S && cur() && speak(cur().en, 'en');
$('#btnSlow').onclick = () => S && cur() && speak(cur().en, 'en', 0.7);
$('#closeStudy').onclick = closeStudy;
function updateFavChip() {
  const b = $('#btnFav'), c = S && cur();
  b.hidden = !c;
  if (!c) return;
  b.textContent = c.fav ? '★ お気に入り' : '☆ お気に入り';
  b.classList.toggle('on', !!c.fav);
}
$('#btnFav').onclick = (e) => { e.stopPropagation(); if (S && cur()) { toggleFav(cur()); updateFavChip(); } };
$('#toggleAutoVoice').onclick = () => { settings.autoVoice = !settings.autoVoice; saveSettings(); updateAutoVoiceChip(); };

/* =========================================================
   自動再生（聞き流し）
   ========================================================= */
let A = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startAuto(cards) {
  A = { cards, idx: 0, playing: true, token: 0 };
  syncGapControls();
  $('#autoModal').hidden = false;
  runAuto();
}
async function runAuto() {
  if (!A) return;
  const token = ++A.token;
  const alive = () => A && A.playing && A.token === token;
  updateAutoButton();
  while (alive()) {
    const c = A.cards[A.idx];
    const repeat = Number($('#aRepeat').value);
    const gap = settings.autoGap * 1000;
    const cardGap = settings.autoCardGap * 1000;
    const rate = Number($('#aRate').value);
    const hide = $('#aHide').checked;

    $('#autoPos').textContent = `${A.idx + 1} / ${A.cards.length}`;
    $('#autoBar').style.width = ((A.idx + 1) / A.cards.length) * 100 + '%';
    $('#autoFront').textContent = c.en;
    $('#autoIpa').textContent = c.ipa || '';
    $('#autoBack').textContent = hide ? '' : c.ja;
    prefetchAuto(A.cards[(A.idx + 1) % A.cards.length]);

    for (let r = 0; r < repeat && alive(); r++) {
      $('#autoStage').textContent = `🔊 英語 ${r + 1}/${repeat}`;
      await speak(c.en, 'en', rate);
      if (!alive()) return;
      if (r + 1 < repeat) await sleep(gap); // 最後の1回のあとはカード間の待ち時間へ
    }
    if (!alive()) return;
    const readJa = $('#aJa').checked && c.ja;
    if (readJa || hide) { await sleep(gap); if (!alive()) return; }
    $('#autoBack').textContent = c.ja;
    if (readJa) {
      $('#autoStage').textContent = '🔊 日本語';
      await speak(c.ja, 'ja');
      if (!alive()) return;
    }
    await sleep(cardGap);
    if (!alive()) return;

    if (A.idx + 1 >= A.cards.length) {
      if (!$('#aLoop').checked) { A.playing = false; $('#autoStage').textContent = '✅ 最後まで再生しました'; updateAutoButton(); return; }
      A.idx = 0;
    } else A.idx++;
  }
}
/** 次のカードのネイティブ音声を先に取っておき、カードの切り替わりで待たないようにする */
function prefetchAuto(c) {
  if (c && cloudReady()) cloudAudio(c.en).catch(() => {});
}
const GAP_CONTROLS = [['#aGap', 'autoGap'], ['#aCardGap', 'autoCardGap']];
function syncGapControls() {
  GAP_CONTROLS.forEach(([id, key]) => {
    $(id).value = settings[key];
    $(id + 'Out').textContent = Number(settings[key]).toFixed(1);
  });
}
GAP_CONTROLS.forEach(([id, key]) => {
  $(id).oninput = () => { settings[key] = Number($(id).value); $(id + 'Out').textContent = settings[key].toFixed(1); };
  $(id).onchange = () => saveSettings();
});
function updateAutoButton() { $('#aPlay').textContent = A?.playing ? '⏸ 一時停止' : '▶ 再生'; }
function autoJump(delta) {
  if (!A) return;
  A.idx = (A.idx + delta + A.cards.length) % A.cards.length;
  stopSpeech();
  A.playing = true;
  runAuto();
}
$('#aPlay').onclick = () => {
  if (!A) return;
  A.playing = !A.playing;
  if (A.playing) runAuto(); else { A.token++; stopSpeech(); $('#autoStage').textContent = '⏸ 一時停止中'; updateAutoButton(); }
};
$('#aPrev').onclick = () => autoJump(-1);
$('#aNext').onclick = () => autoJump(1);
$('#closeAuto').onclick = () => { if (A) { A.playing = false; A.token++; } A = null; stopSpeech(); $('#autoModal').hidden = true; };

/* =========================================================
   フレーズを分ける ／ 言い替え
   ========================================================= */
let T = null; // { card, a, b }
const deckOf = (card) => db.decks.find((d) => d.cards.includes(card)) || getDeck(currentDeckId);
const trimPunct = (s) => s.replace(/^[\s"“”‘’'(\[,.;:!?-]+|[\s"“”‘’'()\],.;:!?-]+$/g, '').replace(/^(['’])/, '');

function openTool(card, tab) {
  T = { card, a: null, b: null };
  $('#toolEn').textContent = card.en;
  $('#toolJa').textContent = card.ja || '';
  $('#altOwnEn').value = '';
  $('#altOwnJa').value = '';
  renderTokens();
  renderChildren();
  renderAlts();
  switchTab(tab);
  $('#toolModal').hidden = false;
}
function closeTool() {
  $('#toolModal').hidden = true;
  T = null;
  if (!$('#viewDeck').hidden) renderDeck();
}
function switchTab(tab) {
  $$('#toolTabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === tab));
  $('#tabSplit').hidden = tab !== 'split';
  $('#tabAlts').hidden = tab !== 'alts';
}
$$('#toolTabs button').forEach((b) => (b.onclick = () => switchTab(b.dataset.tab)));
$('#closeTool').onclick = closeTool;
$('#toolModal').addEventListener('click', (e) => { if (e.target.id === 'toolModal') closeTool(); });

/* ---- 分ける ---- */
function words() { return T.card.en.split(/\s+/).filter(Boolean); }
function range() {
  if (T.a === null) return null;
  const b = T.b === null ? T.a : T.b;
  return [Math.min(T.a, b), Math.max(T.a, b)];
}
function renderTokens() {
  const r = range();
  $('#tokens').innerHTML = words().map((w, i) => {
    const sel = r && i >= r[0] && i <= r[1];
    const anchor = T.a === i && T.b === null;
    return `<button class="tok ${sel ? 'sel' : ''} ${anchor ? 'anchor' : ''}" data-i="${i}">${esc(w)}</button>`;
  }).join('');
  $$('#tokens .tok').forEach((b) => (b.onclick = () => {
    const i = Number(b.dataset.i);
    if (T.a === null || T.b !== null) { T.a = i; T.b = null; } else T.b = i;
    renderTokens();
  }));
  const text = r ? trimPunct(words().slice(r[0], r[1] + 1).join(' ')) : '';
  $('#splitForm').hidden = !text;
  if (text && $('#splitText').textContent !== text) { $('#splitText').textContent = text; $('#splitJa').value = ''; }
}
$('#splitSay').onclick = () => speak($('#splitText').textContent, 'en');
$('#splitClear').onclick = () => { T.a = T.b = null; renderTokens(); };
$('#splitTranslate').onclick = async () => {
  const btn = $('#splitTranslate');
  btn.disabled = true; btn.textContent = '🌐 翻訳中…';
  try { $('#splitJa').value = await translate($('#splitText').textContent); }
  catch { toast('翻訳に失敗しました'); }
  btn.disabled = false; btn.textContent = '🌐 訳を自動入力';
};
$('#splitAdd').onclick = () => {
  const en = $('#splitText').textContent.trim();
  if (!en) return;
  if (addCardTo(deckOf(T.card), { en, ja: $('#splitJa').value.trim(), note: '元の文: ' + T.card.en, parentId: T.card.id })) {
    T.a = T.b = null;
    renderTokens();
    renderChildren();
  }
};
function addCardTo(deck, { en, ja = '', note = '', parentId }) {
  if (deck.cards.some((c) => c.en.toLowerCase() === en.toLowerCase())) { toast('同じカードがすでにあります'); return false; }
  const card = { id: uid(), en, ipa: '', ja, note, kind: guessKind(en), parentId, box: 0, due: 0, reps: 0 };
  deck.cards.push(card);
  save();
  phraseIpa(en).then((x) => { if (x) { card.ipa = x; save(); } });
  toast(`「${deck.name}」に追加しました`);
  return true;
}
function renderChildren() {
  const kids = deckOf(T.card).cards.filter((c) => c.parentId === T.card.id);
  $('#childList').innerHTML = kids.length
    ? `<div class="sub-h">この文から作ったカード（${kids.length}）</div>` + kids.map((c) => `
      <div class="alt"><button class="icon" data-say="${esc(c.en)}">▶</button>
        <div><b>${esc(c.en)}</b><div class="ja">${esc(c.ja)}</div></div><span></span></div>`).join('')
    : '';
  bindSay('#childList');
}
function bindSay(root) { $$(root + ' [data-say]').forEach((b) => (b.onclick = () => speak(b.dataset.say, 'en'))); }

/* ---- 言い替え ---- */
function renderAlts() {
  const alts = T.card.alts || [];
  $('#altsList').innerHTML = alts.length ? alts.map((a, i) => `
    <div class="alt">
      <button class="icon" data-say="${esc(a.en)}">▶</button>
      <div><b>${esc(a.en)}</b>${a.ja ? `<div class="ja">${esc(a.ja)}</div>` : ''}${a.nuance ? `<div class="nu">${esc(a.nuance)}</div>` : ''}</div>
      <div class="row gap-s"><button class="btn ghost sm add" data-add="${i}">＋カード</button><button class="icon del" data-del="${i}">🗑</button></div>
    </div>`).join('') : '<p class="hint">まだ言い替えはありません。</p>';
  bindSay('#altsList');
  $$('#altsList [data-add]').forEach((b) => (b.onclick = () => {
    const a = alts[b.dataset.add];
    addCardTo(deckOf(T.card), { en: a.en, ja: a.ja, note: '言い替え元: ' + T.card.en + (a.nuance ? '\n' + a.nuance : ''), parentId: T.card.id });
    renderChildren();
  }));
  $$('#altsList [data-del]').forEach((b) => (b.onclick = () => { alts.splice(Number(b.dataset.del), 1); save(); renderAlts(); }));
}
function mergeAlts(list) {
  const card = T.card;
  card.alts = card.alts || [];
  const seen = new Set([card.en, ...card.alts.map((a) => a.en)].map((s) => s.toLowerCase()));
  let n = 0;
  for (const a of list) {
    if (!a?.en || seen.has(a.en.toLowerCase())) continue;
    seen.add(a.en.toLowerCase());
    card.alts.push({ en: a.en, ja: a.ja || '', nuance: a.nuance || '' });
    n++;
  }
  save();
  return n;
}
$('#altOwnAdd').onclick = () => {
  const en = $('#altOwnEn').value.trim();
  if (!en) return;
  mergeAlts([{ en, ja: $('#altOwnJa').value.trim(), nuance: '' }]);
  $('#altOwnEn').value = '';
  $('#altOwnJa').value = '';
  $('#altOwnEn').focus();
  renderAlts();
};
['#altOwnEn', '#altOwnJa'].forEach((id) => $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) $('#altOwnAdd').click(); }));

/* 学習画面から開く */
$('#studySplit').onclick = (e) => { e.stopPropagation(); if (S && cur()) { stopSpeech(); openTool(cur(), 'split'); } };
$('#studyAlts').onclick = (e) => { e.stopPropagation(); if (S && cur()) { stopSpeech(); openTool(cur(), 'alts'); } };

/* =========================================================
   英語日記
   ========================================================= */
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const WDAYS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
function dateParts(s) {
  const [y, m, d] = (s || todayStr()).split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return { y, m, d, mon: MONTHS[m - 1], wd: WDAYS[dt.getDay()] };
}
const wordCount = (s) => (s.match(/[A-Za-z0-9’']+/g) || []).length;
const getEntry = (id) => db.diary.find((e) => e.id === id);
let diaryId = null;   // 表示・編集中の日記
let nbMode = 'pen';   // 添削の表示：pen＝赤ペン / clean＝清書

function renderDiaryList() {
  const list = db.diary.slice().sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.created - a.created);
  $('#diaryList').innerHTML = list.map((e) => {
    const p = dateParts(e.date);
    const first = e.body.split('\n').find((l) => l.trim()) || '';
    return `<div class="diary-item" data-id="${e.id}">
      <div class="d-date"><b>${p.d}</b><span>${p.mon} ${p.y}</span><span class="wd">${p.wd}</span></div>
      <div class="d-main">
        <h3>${esc(e.title || first)}</h3>
        ${e.title ? `<p>${esc(first)}</p>` : ''}
        <div class="d-meta">${wordCount(e.body)} words${e.fix ? '<span class="badge">添削済み</span>' : ''}</div>
      </div>
      <span class="go">読む ›</span></div>`;
  }).join('');
  $('#emptyDiary').hidden = list.length > 0;
  $$('.diary-item').forEach((el) => (el.onclick = () => { diaryId = el.dataset.id; show('#viewDiaryRead'); }));
}

/* ---------- 書く ---------- */
let diarySnapshot = '';
const diaryFields = () => ({ date: $('#dDate').value, title: $('#dTitle').value.trim(), body: $('#dBody').value.trim(), fix: $('#dFix').value.trim(), note: $('#dNote').value.trim() });
function openDiaryEdit(id) {
  diaryId = id;
  const e = id ? getEntry(id) : null;
  $('#diaryEditTitle').textContent = e ? '日記を編集' : '日記を書く';
  $('#dDate').value = e?.date || todayStr();
  $('#dTitle').value = e?.title || '';
  $('#dBody').value = e?.body || '';
  $('#dFix').value = e?.fix || '';
  $('#dNote').value = e?.note || '';
  updateDiaryCount();
  diarySnapshot = JSON.stringify(diaryFields());
  show('#viewDiaryEdit');
  (e ? $('#dFix') : $('#dBody')).focus();
}
function updateDiaryCount() { $('#dCount').textContent = `${wordCount($('#dBody').value)} words`; }
$('#dBody').addEventListener('input', updateDiaryCount);
$('#btnNewDiary').onclick = () => openDiaryEdit(null);
$('#dCopy').onclick = () => {
  const body = $('#dBody').value.trim();
  if (!body) return toast('先に日記の本文を書いてください');
  if ($('#dFix').value.trim() && !confirm('添削欄を本文で上書きしますか？')) return;
  $('#dFix').value = body;
  $('#dFix').focus();
};
$('#diaryEditBack').onclick = () => {
  if (JSON.stringify(diaryFields()) !== diarySnapshot && !confirm('保存せずに戻りますか？')) return;
  show(diaryId && getEntry(diaryId) ? '#viewDiaryRead' : '#viewDiary');
};
$('#dSave').onclick = () => {
  const f = diaryFields();
  if (!f.body) return toast('日記の本文を書いてください');
  let e = diaryId && getEntry(diaryId);
  if (e) Object.assign(e, f, { updated: Date.now() });
  else { e = { id: uid(), ...f, created: Date.now(), updated: Date.now() }; db.diary.push(e); }
  save();
  diaryId = e.id;
  diarySnapshot = JSON.stringify(f);
  toast('日記を保存しました');
  show('#viewDiaryRead');
};
['#dDate', '#dTitle', '#dBody', '#dFix', '#dNote'].forEach((id) => $(id).addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('#dSave').click(); }
}));

/* ---------- 読む（ノート表示） ---------- */
/** 単語ごとの差分（最長共通部分列）。改行も1語として扱う */
function wordDiff(a, b) {
  const tok = (s) => s.replace(/\r/g, '').split('\n').flatMap((line, i) => (i ? ['\n'] : []).concat(line.split(/[ \t]+/).filter(Boolean)));
  const A = tok(a), B = tok(b), n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { ops.push(['=', A[i]]); i++; j++; }
    else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) ops.push(['+', B[j++]]);
    else ops.push(['-', A[i++]]);
  }
  return ops;
}
/** 赤ペン表示：消した語は取り消し線、足した語は赤 */
function penHtml(orig, fix) {
  const out = [];
  let del = [], ins = [];
  // 連続した変更はまとめて「消した語 → 足した語」の順に書く
  const flush = () => {
    const d = del.filter((w) => w !== '\n'), a = ins.filter((w) => w !== '\n');
    if (d.length) out.push(`<del>${d.map(esc).join(' ')}</del>`);
    if (a.length) out.push(`<ins>${a.map(esc).join(' ')}</ins>`);
    ins.filter((w) => w === '\n').forEach(() => out.push('\n'));
    del = []; ins = [];
  };
  for (const [t, w] of wordDiff(orig, fix)) {
    if (t === '=') { flush(); out.push(w === '\n' ? '\n' : esc(w)); }
    else (t === '-' ? del : ins).push(w);
  }
  flush();
  return out.reduce((s, w) => (w === '\n' ? s + '\n' : s + (s && !s.endsWith('\n') ? ' ' : '') + w), '');
}
const paraHtml = (s) => esc(s);

function renderNotebook() {
  const e = getEntry(diaryId);
  if (!e) return show('#viewDiary');
  const p = dateParts(e.date);
  const changed = e.fix && e.fix !== e.body;
  $('#notebook').innerHTML = `
    <div class="nb-date"><span>${p.y}.${String(p.m).padStart(2, '0')}.${String(p.d).padStart(2, '0')}</span><span class="wd">${p.wd}</span><span class="nb-words">${wordCount(e.body)} words</span></div>
    ${e.title ? `<h2 class="nb-title">${esc(e.title)}</h2>` : ''}
    <div class="nb-text">${paraHtml(e.body)}</div>
    ${e.fix ? `
    <div class="nb-gap"></div>
    <div class="nb-head">
      <span class="nb-label">添削</span>
      <span class="nb-tools">
        ${changed ? `<span class="seg small" id="nbMode"><button data-m="pen" class="${nbMode === 'pen' ? 'on' : ''}">赤ペン</button><button data-m="clean" class="${nbMode === 'clean' ? 'on' : ''}">清書</button></span>` : '<span class="muted">直すところはありませんでした</span>'}
        <button class="icon" id="nbSay" title="添削後の文を読み上げ">▶</button>
      </span>
    </div>
    <div class="nb-text nb-fix">${changed && nbMode === 'pen' ? penHtml(e.body, e.fix) : paraHtml(e.fix)}</div>` : ''}
    ${e.note ? `
    <div class="nb-gap"></div>
    <div class="nb-head"><span class="nb-label note">メモ</span></div>
    <div class="nb-text nb-note">${paraHtml(e.note)}</div>` : ''}`;
  $$('#nbMode button').forEach((b) => (b.onclick = () => { nbMode = b.dataset.m; renderNotebook(); }));
  if (e.fix) $('#nbSay').onclick = () => speak(e.fix.replace(/\s*\n\s*/g, ' '), 'en');
}
$('#diaryReadBack').onclick = () => { stopSpeech(); show('#viewDiary'); };
$('#dEdit').onclick = () => { stopSpeech(); openDiaryEdit(diaryId); };
$('#dDelete').onclick = () => {
  const e = getEntry(diaryId);
  if (!e || !confirm(`${e.date} の日記を削除しますか？元に戻せません。`)) return;
  stopSpeech();
  markDeleted(e.id); db.diary = db.diary.filter((x) => x !== e); save(); diaryId = null; show('#viewDiary');
};

/* =========================================================
   キーボード操作
   ========================================================= */
document.addEventListener('keydown', (e) => {
  if (!$('#toolModal').hidden) { if (e.key === 'Escape') closeTool(); return; }
  if (e.target.matches('input, textarea, select, [contenteditable]')) return;
  if (!$('#studyModal').hidden && S) {
    if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); S.finished ? closeStudy() : reveal(); }
    else if (e.key === 'r' || e.key === 'R') cur() && speak(cur().en, 'en', e.shiftKey ? 0.7 : 1);
    else if (['1', '2', '3', '4'].includes(e.key)) grade(Number(e.key) - 1);
    else if (e.key === 'Escape') closeStudy();
  } else if (!$('#autoModal').hidden && A) {
    if (e.key === ' ') { e.preventDefault(); $('#aPlay').click(); }
    else if (e.key === 'ArrowRight') autoJump(1);
    else if (e.key === 'ArrowLeft') autoJump(-1);
    else if (e.key === 'Escape') $('#closeAuto').click();
  } else if (e.key === 'Escape') {
    $$('.modal').forEach((m) => (m.hidden = true));
  }
});

/* =========================================================
   設定・バックアップ
   ========================================================= */
$('#btnSettings').onclick = () => {
  loadVoices();
  $('#cloudOn').checked = !!settings.cloudOn;
  loadCloudVoices();
  updateCloudStatus();
  $('#settingsModal').hidden = false;
};

/* ネイティブ音声の設定（声の一覧と今月の使用量はサーバーから） */
const REGION = { US: '米国', GB: '英国', AU: '豪州', IN: 'インド' };
async function loadCloudVoices() {
  const sel = $('#cloudVoice');
  if (!sync.pw) { sel.innerHTML = '<option value="">（先に「☁ 同期」でクラウドにつないでください）</option>'; return updateCloudStatus(); }
  sel.innerHTML = '<option value="">読み込み中…</option>';
  try {
    const r = await api('/api/tts?voices=1');
    const j = await r.json().catch(() => ({}));
    if (j.used != null) { ttsUsed = j.used; ttsCap = j.cap; }
    if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
    const rank = (n) => (/Chirp3-HD/.test(n) ? 0 : 1) * 10 + (/^en-US/.test(n) ? 0 : /^en-GB/.test(n) ? 1 : 2);
    const list = (j.voices || []).sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
    if (!list.length) throw new Error('英語の声が見つかりません');
    sel.innerHTML = list.map((v) => {
      const [, region, type, who] = v.name.match(/^en-(\w+)-(Chirp3-HD|Neural2)-(.+)$/);
      const g = v.gender === 'FEMALE' ? '女性' : v.gender === 'MALE' ? '男性' : '';
      return `<option value="${esc(v.name)}">${type === 'Chirp3-HD' ? '★ ' : ''}${esc(who)}（${g}）— ${REGION[region] || region}・${type === 'Chirp3-HD' ? 'Chirp 3 HD' : 'Neural2'}</option>`;
    }).join('');
    if (!list.some((v) => v.name === settings.cloudVoice)) {
      settings.cloudVoice = (list.find((v) => v.name === 'en-US-Chirp3-HD-Aoede') || list[0]).name;
      saveSettings();
    }
    sel.value = settings.cloudVoice;
    updateCloudStatus();
  } catch (e) {
    sel.innerHTML = '<option value="">（声を読み込めませんでした）</option>';
    updateCloudStatus('⚠ ' + (e.message === 'Failed to fetch' ? 'サーバーにつながりません' : e.message));
  }
}
async function updateCloudStatus(err) {
  const box = $('#cloudStatus');
  if (err) { box.textContent = err; return; }
  const n = await idbCount();
  const usage = ttsUsed == null ? '' : ` 今月の使用量 ${ttsUsed.toLocaleString()} / ${ttsCap.toLocaleString()} 文字（iPhone・iPad・PC の合計）・`;
  box.textContent = (cloudReady() ? '✅ ネイティブ音声を使っています。' : settings.cloudOn && !sync.pw ? '⚠ 「☁ 同期」でクラウドにつなぐと使えます。' : '')
    + usage + ` この端末に保存済みの音声 ${n} 件（再生は無料）`;
  updateVoiceInfo();
}
$('#cloudOn').onchange = (e) => { settings.cloudOn = e.target.checked; saveSettings(); updateCloudStatus(); if (e.target.checked && !$('#cloudVoice').value) loadCloudVoices(); };
$('#cloudVoice').onchange = (e) => { settings.cloudVoice = e.target.value; saveSettings(); updateCloudStatus(); };
$('#syncDot').onclick = () => { $('#syncPw').value = ''; renderSyncInfo(); $('#backupModal').hidden = false; };
$('#syncConnect').onclick = async () => {
  const pw = $('#syncPw').value;
  if (!pw) return toast('パスワードを入れてください');
  const btn = $('#syncConnect');
  btn.disabled = true;
  await connectSync(pw);
  btn.disabled = false;
  if (sync.pw) { $('#syncPw').value = ''; if (settings.cloudOn) loadCloudVoices(); }
};
$('#syncPw').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) $('#syncConnect').click(); });
$('#syncNow').onclick = () => (sync.dirty ? push() : pull());
$('#syncOff').onclick = () => { if (confirm('この端末の同期を解除しますか？（データはこの端末に残ります）')) disconnectSync(); };
$$('[data-close]').forEach((b) => (b.onclick = () => (b.closest('.modal').hidden = true)));
$$('.modal').forEach((m) => m.addEventListener('click', (e) => {
  if (e.target === m && (m.id === 'settingsModal' || m.id === 'backupModal')) m.hidden = true;
}));

function bindRange(id, key, label, fmt) {
  const el = $(id);
  el.value = settings[key];
  const upd = () => ($(label).textContent = fmt(Number(el.value)));
  upd();
  el.oninput = () => { settings[key] = Number(el.value); saveSettings(); upd(); };
}
bindRange('#rate', 'rate', '#rateVal', (v) => v.toFixed(2) + 'x');
bindRange('#vol', 'volume', '#volVal', (v) => Math.round(v * 100) + '%');
$('#testVoice').onclick = async () => { await speak('Hello! This is how I sound.', 'en'); await speak('こんにちは。日本語の音声です。', 'ja'); };

$('#btnExport').onclick = () => {
  const blob = new Blob([JSON.stringify(db, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `phrasebook-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
};
$('#importFile').onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!Array.isArray(data.decks)) throw new Error();
    const ids = new Set(db.decks.map((d) => d.id));
    const add = data.decks.filter((d) => !ids.has(d.id));
    db.decks.push(...add);
    const dIds = new Set(db.diary.map((e) => e.id));
    const addDiary = (Array.isArray(data.diary) ? data.diary : []).filter((e) => e?.id && !dIds.has(e.id));
    db.diary.push(...addDiary);
    save(); renderHome();
    toast(`${add.length} 個のデッキ` + (addDiary.length ? `と ${addDiary.length} 件の日記` : '') + 'を読み込みました');
    $('#backupModal').hidden = true;
  } catch { toast('ファイルを読み込めませんでした'); }
  e.target.value = '';
};

/* =========================================================
   初期化
   ========================================================= */
if (synth) {
  loadVoices();
  synth.onvoiceschanged = loadVoices;
} else {
  toast('このブラウザは音声読み上げに対応していません');
}

// 初回はサンプルデッキを用意
if (!db.decks.length && !localStorage.getItem(STORE_KEY + '.seeded')) {
  const sample = [
    ['Nice to meet you.', 'はじめまして。'],
    ["I don't think we've met yet.", 'まだお会いしたことはないと思います。'],
    ['What do you do for a living?', 'お仕事は何をされていますか？'],
    ["I'm looking forward to working with you.", '一緒に仕事できるのを楽しみにしています。'],
    ['Could you say that again?', 'もう一度言っていただけますか？'],
    ['It depends on the situation.', '状況によります。'],
  ];
  db.decks.push({
    id: uid(), name: 'サンプル：はじめての会話', created: Date.now(),
    cards: sample.map(([en, ja]) => ({ id: uid(), en, ja, note: '', kind: 'phrase', box: 0, due: 0, reps: 0 })),
  });
  save();
  localStorage.setItem(STORE_KEY + '.seeded', '1');
}
show('#viewHome');
setSyncState(sync.pw ? (sync.dirty ? 'pending' : 'ok') : 'off');
pull();
