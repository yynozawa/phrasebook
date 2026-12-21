'use strict';

/* =========================================================
   データ保存（localStorage）
   ========================================================= */
const STORE_KEY = 'phrasebook.v1';
const SETTINGS_KEY = 'phrasebook.settings.v1';
const DAY = 86400000;
const INTERVALS = [0, 1, 3, 7, 14, 30, 60, 120]; // 箱ごとの復習間隔（日）

let db = load(STORE_KEY, { decks: [] });
let settings = Object.assign(
  { voiceEn: '', voiceJa: '', rate: 1, volume: 1, autoVoice: true, dir: 'en', shuffle: true },
  load(SETTINGS_KEY, {})
);

function load(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; }
}
function save() { localStorage.setItem(STORE_KEY, JSON.stringify(db)); }
function saveSettings() { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); }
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

/** テキストを読み上げ、読み終わったら resolve する */
function speak(text, lang = 'en', rateMul = 1) {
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
function stopSpeech() { if (synth) synth.cancel(); }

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
   画面遷移
   ========================================================= */
let currentDeckId = null;
function show(view) {
  ['#viewHome', '#viewCreate', '#viewDeck'].forEach((v) => ($(v).hidden = v !== view));
  window.scrollTo(0, 0);
  if (view === '#viewHome') renderHome();
  if (view === '#viewDeck') renderDeck();
}
$$('[data-back]').forEach((b) => (b.onclick = () => show(currentDeckId && b.closest('#viewCreate') && createTarget ? '#viewDeck' : '#viewHome')));

const getDeck = (id) => db.decks.find((d) => d.id === id);
const isDue = (c, now = Date.now()) => !c.due || c.due <= now;

function renderHome() {
  const list = $('#deckList');
  list.innerHTML = db.decks.map((d) => {
    const due = d.cards.filter((c) => isDue(c)).length;
    const learned = d.cards.filter((c) => (c.box || 0) >= 3).length;
    return `<div class="deck" data-id="${d.id}">
      <div><h3>${esc(d.name)}${due ? `<span class="badge">復習 ${due}</span>` : '<span class="badge ok">完了</span>'}</h3>
      <div class="meta">全 ${d.cards.length} 枚 ・ 定着 ${learned} 枚</div></div>
      <span class="go">開く ›</span></div>`;
  }).join('');
  $('#emptyDecks').hidden = db.decks.length > 0;
  $$('.deck').forEach((el) => (el.onclick = () => { currentDeckId = el.dataset.id; show('#viewDeck'); }));
  const all = db.decks.reduce((n, d) => n + d.cards.filter((c) => isDue(c)).length, 0);
  $('#dueAll').textContent = all + ' 件';
}

/* ---------- 作成画面（入力した文 = 1枚のカード） ---------- */
let createTarget = null; // 既存デッキに追加する場合のID
let addedThisTime = [];

$('#btnCreate').onclick = () => openCreate(currentDeckId && !$('#viewDeck').hidden ? currentDeckId : (db.decks[0]?.id || null));
function openCreate(deckId) {
  createTarget = deckId;
  addedThisTime = [];
  const sel = $('#appendTo');
  sel.innerHTML = db.decks.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join('') +
    '<option value="">＋ 新しいデッキを作る</option>';
  sel.value = deckId && getDeck(deckId) ? deckId : '';
  sel.onchange = () => { $('#deckName').hidden = sel.value !== ''; };
  sel.onchange();
  $('#deckName').value = '';
  clearInputs();
  renderAdded();
  show('#viewCreate');
  $('#srcText').focus();
}
function clearInputs() { $('#srcText').value = ''; $('#jaText').value = ''; $('#noteText').value = ''; }

function renderAdded() {
  $('#addedBox').hidden = !addedThisTime.length;
  $('#addedCount').textContent = `${addedThisTime.length} 枚`;
  $('#addedList').innerHTML = addedThisTime.slice().reverse()
    .map((c) => `<div class="added"><b>${esc(c.en)}</b><span>${esc(c.ja)}</span></div>`).join('');
}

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
  let deck = getDeck($('#appendTo').value);
  if (!deck) {
    const name = $('#deckName').value.trim() || `デッキ ${new Date().toLocaleDateString('ja-JP')}`;
    deck = { id: uid(), name, created: Date.now(), cards: [] };
    db.decks.unshift(deck);
    // 以降は作ったデッキに続けて追加
    const sel = $('#appendTo');
    sel.insertAdjacentHTML('afterbegin', `<option value="${deck.id}">${esc(deck.name)}</option>`);
    sel.value = deck.id; sel.onchange();
  }
  if (deck.cards.some((c) => c.en.toLowerCase() === en.toLowerCase())) return toast('同じカードがすでにあります');
  const card = { id: uid(), en, ja: $('#jaText').value.trim(), note: $('#noteText').value.trim(), kind: guessKind(en), box: 0, due: 0, reps: 0 };
  deck.cards.push(card);
  save();
  currentDeckId = createTarget = deck.id;
  addedThisTime.push(card);
  renderAdded();
  clearInputs();
  toast(`「${deck.name}」に追加しました`);
  $('#srcText').focus();
};
['#srcText', '#jaText', '#noteText'].forEach((id) => $(id).addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('#btnSaveDeck').click(); }
}));


/* ---------- デッキ画面 ---------- */
function renderDeck() {
  const d = getDeck(currentDeckId);
  if (!d) return show('#viewHome');
  $('#deckTitle').textContent = '📚 ' + d.name;
  $('#deckDue').textContent = d.cards.filter((c) => isDue(c)).length;
  $('#cardCount').textContent = `${d.cards.length} 枚`;
  $$('#direction button').forEach((b) => b.classList.toggle('on', b.dataset.dir === settings.dir));
  $('#optShuffle').checked = settings.shuffle;
  $('#cardTable').innerHTML = d.cards.map((c) => `
    <div class="crow" data-id="${c.id}">
      <button class="icon say" title="再生">▶</button>
      <div>
        <div class="t-en" contenteditable="plaintext-only" spellcheck="false">${esc(c.en)}</div>
        <div class="t-ja" contenteditable="plaintext-only" data-ph="訳を追加">${esc(c.ja) || '<span class="hint">（クリックして訳を追加）</span>'}</div>
        ${c.note ? `<div class="hint">${esc(c.note)}</div>` : ''}
        ${c.alts?.length ? `<div class="hint">💬 言い替え ${c.alts.length} 件</div>` : ''}
      </div>
      <div class="row gap-s"><span class="lv">${levelLabel(c)}</span>
        <button class="icon tool t-split" title="フレーズを分ける">✂</button>
        <button class="icon tool t-alts" title="言い替え">💬</button>
        <button class="icon del" title="削除">🗑</button></div>
    </div>`).join('') || '<p class="empty">カードがありません</p>';

  $$('.crow').forEach((row) => {
    const c = d.cards.find((x) => x.id === row.dataset.id);
    row.querySelector('.say').onclick = () => speak(c.en, 'en');
    const en = row.querySelector('.t-en'), ja = row.querySelector('.t-ja');
    en.onblur = () => { const v = en.textContent.trim(); if (v && v !== c.en) { c.en = v; save(); } };
    ja.onfocus = () => { if (!c.ja) ja.textContent = ''; };
    ja.onblur = () => { c.ja = ja.textContent.trim(); save(); if (!c.ja) ja.innerHTML = '<span class="hint">（クリックして訳を追加）</span>'; };
    row.querySelector('.t-split').onclick = () => openTool(c, 'split');
    row.querySelector('.t-alts').onclick = () => openTool(c, 'alts');
    row.querySelector('.del').onclick = () => {
      if (!confirm('このカードを削除しますか？')) return;
      d.cards = d.cards.filter((x) => x !== c); save(); renderDeck();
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
$('#btnDeleteDeck').onclick = () => {
  const d = getDeck(currentDeckId);
  if (!confirm(`デッキ「${d.name}」（${d.cards.length}枚）を削除しますか？元に戻せません。`)) return;
  db.decks = db.decks.filter((x) => x !== d); save(); currentDeckId = null; show('#viewHome');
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
  const due = db.decks.flatMap((d) => d.cards.filter((c) => isDue(c)));
  if (!due.length) return toast('今日復習するカードはありません 🎉');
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
  $('#note').textContent = c.note || '';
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
  $('#note').textContent = '';
  $('#back').hidden = false;
  $('#flashHint').hidden = true;
  $('#btnsReveal').hidden = true;
  $('#btnsGrade').hidden = true;
  $('#remain').textContent = '完了';
  $('.card-tools').hidden = true;
  S.finished = true;
}
function closeStudy() {
  stopSpeech();
  $('#studyModal').hidden = true;
  S = null;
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
$('#toggleAutoVoice').onclick = () => { settings.autoVoice = !settings.autoVoice; saveSettings(); updateAutoVoiceChip(); };

/* =========================================================
   自動再生（聞き流し）
   ========================================================= */
let A = null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startAuto(cards) {
  A = { cards, idx: 0, playing: true, token: 0 };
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
    const gap = Number($('#aGap').value) * 1000;
    const rate = Number($('#aRate').value);
    const hide = $('#aHide').checked;

    $('#autoPos').textContent = `${A.idx + 1} / ${A.cards.length}`;
    $('#autoBar').style.width = ((A.idx + 1) / A.cards.length) * 100 + '%';
    $('#autoFront').textContent = c.en;
    $('#autoBack').textContent = hide ? '' : c.ja;

    for (let r = 0; r < repeat && alive(); r++) {
      $('#autoStage').textContent = `🔊 英語 ${r + 1}/${repeat}`;
      $('#autoFront').classList.add('speaking');
      await speak(c.en, 'en', rate);
      $('#autoFront').classList.remove('speaking');
      if (!alive()) return;
      await sleep(gap);
    }
    if (!alive()) return;
    $('#autoBack').textContent = c.ja;
    if ($('#aJa').checked && c.ja) {
      $('#autoStage').textContent = '🔊 日本語';
      await speak(c.ja, 'ja');
      if (!alive()) return;
      await sleep(gap);
    } else if (hide) await sleep(gap * 1.5);
    if (!alive()) return;

    if (A.idx + 1 >= A.cards.length) {
      if (!$('#aLoop').checked) { A.playing = false; $('#autoStage').textContent = '✅ 最後まで再生しました'; updateAutoButton(); return; }
      A.idx = 0;
    } else A.idx++;
  }
}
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
  deck.cards.push({ id: uid(), en, ja, note, kind: guessKind(en), parentId, box: 0, due: 0, reps: 0 });
  save();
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
$('#btnSettings').onclick = () => { loadVoices(); $('#settingsModal').hidden = false; };
$('#btnBackup').onclick = () => ($('#backupModal').hidden = false);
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
    save(); renderHome();
    toast(`${add.length} 個のデッキを読み込みました`);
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
