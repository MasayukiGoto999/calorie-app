'use strict';
const VERSION = '1.1.0';
const DEFAULT_MODEL = 'gemini-flash-latest';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));

/* ---------- 保存（IndexedDB） ---------- */
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('calorie-app', 1);
      r.onupgradeneeded = () => {
        const s = r.result.createObjectStore('meals', { keyPath: 'id' });
        s.createIndex('date', 'date');
      };
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  tx(mode, fn) {
    return new Promise((res, rej) => {
      const t = this.db.transaction('meals', mode);
      const out = fn(t.objectStore('meals'));
      t.oncomplete = () => res(out && 'result' in out ? out.result : undefined);
      t.onerror = () => rej(t.error);
    });
  },
  put(m) { return this.tx('readwrite', (s) => s.put(m)); },
  del(id) { return this.tx('readwrite', (s) => s.delete(id)); },
  get(id) { return this.tx('readonly', (s) => s.get(id)); },
  byDate(date) { return this.tx('readonly', (s) => s.index('date').getAll(date)); },
  all() { return this.tx('readonly', (s) => s.getAll()); },
};

const settings = {
  get key() { return localStorage.getItem('geminiKey') || ''; },
  set key(v) { localStorage.setItem('geminiKey', v); },
  get model() { return localStorage.getItem('geminiModel') || DEFAULT_MODEL; },
  set model(v) { localStorage.setItem('geminiModel', v); },
};

/* ---------- 日付 ---------- */
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const addDays = (s, n) => { const d = new Date(s + 'T00:00'); d.setDate(d.getDate() + n); return ymd(d); };
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const dayLabel = (s) => {
  const d = new Date(s + 'T00:00');
  const t = ymd(new Date());
  const pre = s === t ? '今日 ' : s === addDays(t, -1) ? '昨日 ' : '';
  return `${pre}${d.getMonth() + 1}月${d.getDate()}日（${WD[d.getDay()]}）`;
};
const guessMeal = (d) => {
  const h = d.getHours();
  if (h >= 4 && h < 10) return '朝食';
  if (h >= 10 && h < 15) return '昼食';
  if (h >= 17 && h < 23) return '夕食';
  return '間食';
};

/* ---------- 画像 ---------- */
function loadImage(file) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { res(img); URL.revokeObjectURL(url); };
    img.onerror = () => { rej(new Error('画像を読み込めませんでした')); URL.revokeObjectURL(url); };
    img.src = url;
  });
}
function resize(img, max, quality) {
  const r = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * r);
  c.height = Math.round(img.naturalHeight * r);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', quality);
}

/* ---------- Gemini ---------- */
const PROMPT = `あなたは日本の管理栄養士です。この食事写真に写っている料理・飲み物をすべて挙げ、それぞれの量とエネルギー(kcal)を推定してください。
- 料理名は日本語で、一般的な呼び方にする
- 量は「1杯」「約150g」「1切れ」のように見た目から推定する
- kcalは日本食品標準成分表や一般的な外食の値を参考に、整数で
- 食事が写っていない場合は items を空にし、note にその旨を書く
- note には推定の前提や注意点を一言（40字以内）`;

const SCHEMA = {
  type: 'OBJECT',
  properties: {
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          amount: { type: 'STRING' },
          kcal: { type: 'INTEGER' },
        },
        required: ['name', 'amount', 'kcal'],
      },
    },
    note: { type: 'STRING' },
  },
  required: ['items'],
};

class ApiError extends Error {
  constructor(kind, message, status) { super(message); this.kind = kind; this.status = status; }
}
// kind: key（キー不正）/ busy（混雑・一時障害）/ quota（回数上限）/ model（モデルが使えない）/ net（通信）/ other
function classify(status, msg) {
  if (status === 400 && /API key/i.test(msg)) return new ApiError('key', 'APIキーが正しくありません。設定画面でキーを確認してください。', status);
  if (status === 401 || status === 403) return new ApiError('key', 'APIキーが使えません（権限がないか無効です）。設定画面でキーを確認してください。', status);
  if (status === 429) return new ApiError('quota', '無料枠の回数上限に達しました。', status);
  if (status === 503 || status === 500 || status === 502 || status === 504 || /high demand|overloaded|unavailable/i.test(msg))
    return new ApiError('busy', 'Geminiが混雑しています。', status);
  if (status === 404 || /not found|not supported/i.test(msg)) return new ApiError('model', 'このモデルは使えません。', status);
  return new ApiError('other', `エラーが発生しました（${status}）：${msg}`, status);
}

async function gemini(path, body) {
  const key = settings.key;
  if (!key) throw new ApiError('key', '設定画面でGemini APIキーを入力してください。');
  let r;
  try {
    r = await fetch(`${API_BASE}/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-goog-api-key': key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError('net', '通信できませんでした。電波の良い所でもう一度お試しください。');
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw classify(r.status, j.error?.message || '');
  return j;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FALLBACK_MODELS = ['gemini-flash-latest', 'gemini-flash-lite-latest'];

// 混雑時は同じモデルで2回まで再試行し、だめなら別のflash系モデルに切り替える
async function generate(body, onStatus = () => {}) {
  const models = Array.from(new Set([settings.model, ...FALLBACK_MODELS]));
  let last;
  for (const [mi, model] of models.entries()) {
    if (mi > 0) onStatus(`混雑のため別のモデル（${model}）で試しています…`);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const j = await gemini(`models/${model}:generateContent`, body);
        return { j, model };
      } catch (e) {
        last = e;
        if (e.kind === 'key' || e.kind === 'net' || e.kind === 'other') throw e;
        if (e.kind !== 'busy' || attempt === 2) break; // quota / model はすぐ次のモデルへ
        onStatus(`Geminiが混雑中のため再試行しています…（${attempt + 1}/2）`);
        await sleep(2000 * (attempt + 1));
      }
    }
  }
  const msg = {
    busy: 'Geminiが混雑していて推定できませんでした。数分おいてもう一度お試しください。',
    quota: '無料枠の回数上限に達しました。しばらく（目安は翌日）待ってからお試しください。',
    model: 'モデルが使えませんでした。設定画面の「一覧取得」で名前に flash を含むモデルを選んでください。',
  }[last?.kind];
  throw new ApiError(last?.kind || 'other', msg || last?.message || '推定できませんでした。');
}

async function analyzePhoto(dataUrl, onStatus) {
  const b64 = dataUrl.split(',')[1];
  const { j, model } = await generate({
    contents: [{ parts: [{ text: PROMPT }, { inline_data: { mime_type: 'image/jpeg', data: b64 } }] }],
    generationConfig: { responseMimeType: 'application/json', responseSchema: SCHEMA, temperature: 0.2 },
  }, onStatus);
  const text = j.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  if (!text) throw new Error('推定結果が空でした。「再推定」を押してください。');
  let data;
  try { data = JSON.parse(text.replace(/^```(?:json)?|```$/g, '').trim()); }
  catch { throw new Error('推定結果を読み取れませんでした。「再推定」を押してください。'); }
  return {
    items: (data.items || []).map((i) => ({ name: String(i.name || ''), amount: String(i.amount || ''), kcal: Math.round(Number(i.kcal) || 0) })),
    note: data.note || '',
    model,
  };
}

async function listModels() {
  const j = await gemini('models?pageSize=200');
  return (j.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map((m) => m.name.replace(/^models\//, ''))
    .filter((n) => /gemini/.test(n) && !/(tts|image|embedding|audio|live|robotics|computer)/.test(n));
}

/* ---------- 記録画面 ---------- */
let editing = null; // { id, thumb, photo(送信用), isNew }

function showPick() {
  editing = null;
  $('#step-pick').hidden = false;
  $('#step-edit').hidden = true;
  $('#in-camera').value = '';
  $('#in-album').value = '';
}

function itemRow(it = { name: '', amount: '', kcal: '' }) {
  const n = $('#tpl-item').content.firstElementChild.cloneNode(true);
  n.querySelector('.i-name').value = it.name;
  n.querySelector('.i-amount').value = it.amount;
  n.querySelector('.i-kcal').value = it.kcal === '' ? '' : it.kcal;
  n.querySelector('.i-kcal').addEventListener('input', updateTotal);
  n.querySelector('.i-del').addEventListener('click', () => { n.remove(); updateTotal(); });
  return n;
}
function setItems(items) {
  const box = $('#items');
  box.innerHTML = '';
  items.forEach((it) => box.appendChild(itemRow(it)));
  updateTotal();
}
function readItems() {
  return $$('#items .item').map((n) => ({
    name: n.querySelector('.i-name').value.trim(),
    amount: n.querySelector('.i-amount').value.trim(),
    kcal: Math.round(Number(n.querySelector('.i-kcal').value) || 0),
  })).filter((i) => i.name || i.kcal);
}
function updateTotal() {
  const t = $$('#items .i-kcal').reduce((s, i) => s + (Number(i.value) || 0), 0);
  $('#f-total').textContent = Math.round(t).toLocaleString();
}
function setMeal(v) { $$('#f-meal button').forEach((b) => b.classList.toggle('on', b.dataset.v === v)); }
function getMeal() { return $('#f-meal button.on')?.dataset.v || '間食'; }

function openEditor({ id = null, date, time, meal, items = [], thumb = '', note = '', photo = null }) {
  editing = { id: id || (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()), thumb, photo, isNew: !id };
  $('#step-pick').hidden = true;
  $('#step-edit').hidden = false;
  $('#preview').src = thumb || '';
  if (!thumb) $('#preview').removeAttribute('src');
  $('#f-date').value = date; $('#f-time').value = time;
  setMeal(meal);
  setItems(items);
  $('#ai-note').textContent = note;
  $('#analyze-error').hidden = true;
  $('#analyzing').hidden = true;
  $('#btn-retry').hidden = !photo;
  $('#btn-delete').hidden = !id;
  $('#btn-save').textContent = id ? '更新する' : '記録する';
  window.scrollTo(0, 0);
}

async function runAnalyze() {
  if (!editing?.photo) return;
  const myId = editing.id;
  $('#analyzing-text').textContent = '推定中…（数秒〜20秒）';
  $('#analyzing').hidden = false;
  $('#analyze-error').hidden = true;
  $('#btn-save').disabled = true; $('#btn-retry').disabled = true;
  try {
    const r = await analyzePhoto(editing.photo, (t) => { if (editing?.id === myId) $('#analyzing-text').textContent = t; });
    if (editing?.id !== myId) return;
    setItems(r.items.length ? r.items : [{ name: '', amount: '', kcal: '' }]);
    const fb = r.model !== settings.model ? `（混雑のため ${r.model} で推定）` : '';
    $('#ai-note').textContent = (r.note ? 'AIメモ：' + r.note : '') + fb;
  } catch (e) {
    if (editing?.id !== myId) return;
    $('#analyze-error').textContent = e.message + '\n（手入力で記録することもできます）';
    $('#analyze-error').hidden = false;
    if (!readItems().length) setItems([{ name: '', amount: '', kcal: '' }]);
  } finally {
    $('#analyzing').hidden = true;
    $('#btn-save').disabled = false; $('#btn-retry').disabled = false;
  }
}

async function onFile(e) {
  const f = e.target.files?.[0];
  if (!f) return;
  try {
    const img = await loadImage(f);
    const photo = resize(img, 1024, 0.85);
    const thumb = resize(img, 320, 0.75);
    const now = new Date();
    const d = f.lastModified && Date.now() - f.lastModified < 3 * 86400000 && e.target.id === 'in-album' ? new Date(f.lastModified) : now;
    openEditor({ date: ymd(d), time: hm(d), meal: guessMeal(d), thumb, photo });
    runAnalyze();
  } catch (err) {
    alert(err.message);
    showPick();
  }
}

async function onSave() {
  const items = readItems();
  if (!items.length) { alert('品目を1つ以上入力してください'); return; }
  const m = {
    id: editing.id,
    date: $('#f-date').value || ymd(new Date()),
    time: $('#f-time').value || hm(new Date()),
    meal: getMeal(),
    items,
    total: items.reduce((s, i) => s + i.kcal, 0),
    thumb: editing.thumb || '',
    note: ($('#ai-note').textContent || ''),
    updatedAt: Date.now(),
  };
  await DB.put(m);
  currentDay = m.date;
  showPick();
  switchView('list');
}

async function onDelete() {
  if (!editing?.id || !confirm('この記録を削除しますか？')) return;
  await DB.del(editing.id);
  showPick();
  switchView('list');
}

/* ---------- 一覧画面 ---------- */
let currentDay = ymd(new Date());
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const MEAL_ORDER = { 朝食: 0, 昼食: 1, 夕食: 2, 間食: 3 };

async function renderList() {
  $('#day-pick').value = currentDay;
  $('#day-label').textContent = dayLabel(currentDay);
  const meals = (await DB.byDate(currentDay)).sort((a, b) => a.time.localeCompare(b.time) || MEAL_ORDER[a.meal] - MEAL_ORDER[b.meal]);
  const total = meals.reduce((s, m) => s + m.total, 0);
  $('#day-total').textContent = total.toLocaleString();
  $('#day-empty').hidden = meals.length > 0;
  $('#day-list').innerHTML = meals.map((m) => `
    <li data-id="${esc(m.id)}">
      ${m.thumb ? `<img src="${m.thumb}" alt="">` : '<div class="noimg">🍽️</div>'}
      <div class="info">
        <div class="head">${esc(m.meal)}・${esc(m.time)}</div>
        <div class="names">${esc(m.items.map((i) => i.name).join('、'))}</div>
      </div>
      <div class="kcal">${m.total.toLocaleString()} kcal</div>
    </li>`).join('');

  const all = await DB.all();
  const sums = {};
  all.forEach((m) => { sums[m.date] = (sums[m.date] || 0) + m.total; });
  const today = ymd(new Date());
  const rows = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(today, -i);
    rows.push(`<li data-day="${d}"><span>${dayLabel(d)}</span><span>${sums[d] ? sums[d].toLocaleString() + ' kcal' : '—'}</span></li>`);
  }
  $('#week-list').innerHTML = rows.join('');
}

/* ---------- 設定画面 ---------- */
function fillModelSelect(models) {
  const cur = settings.model;
  const list = Array.from(new Set([cur, DEFAULT_MODEL, ...models]));
  $('#s-model').innerHTML = list.map((m) => `<option value="${esc(m)}"${m === cur ? ' selected' : ''}>${esc(m)}${m === DEFAULT_MODEL ? '（標準）' : ''}</option>`).join('');
}
function renderSettings() {
  $('#s-key').value = settings.key;
  fillModelSelect([]);
  $('#s-msg').textContent = '';
}
function saveSettings() {
  settings.key = $('#s-key').value.trim();
  settings.model = $('#s-model').value || DEFAULT_MODEL;
}

/* ---------- 画面切り替え ---------- */
const TITLES = { add: '記録する', list: '記録一覧', settings: '設定' };
function switchView(v) {
  $$('.view').forEach((s) => s.classList.toggle('active', s.id === 'view-' + v));
  $$('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === v));
  $('#title').textContent = TITLES[v];
  if (v === 'list') renderList();
  if (v === 'settings') renderSettings();
  window.scrollTo(0, 0);
}

/* ---------- 起動 ---------- */
async function init() {
  $('#ver').textContent = VERSION;
  await DB.open();
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});

  $$('.tabs button').forEach((b) => b.addEventListener('click', () => switchView(b.dataset.view)));
  $('#in-camera').addEventListener('change', onFile);
  $('#in-album').addEventListener('change', onFile);
  $('#btn-manual').addEventListener('click', () => {
    const d = new Date();
    openEditor({ date: ymd(d), time: hm(d), meal: guessMeal(d), items: [{ name: '', amount: '', kcal: '' }] });
  });
  $$('#f-meal button').forEach((b) => b.addEventListener('click', () => setMeal(b.dataset.v)));
  $('#btn-add-item').addEventListener('click', () => { $('#items').appendChild(itemRow()); });
  $('#btn-cancel').addEventListener('click', () => { const wasEdit = editing && !editing.isNew; showPick(); if (wasEdit) switchView('list'); });
  $('#btn-retry').addEventListener('click', runAnalyze);
  $('#btn-save').addEventListener('click', onSave);
  $('#btn-delete').addEventListener('click', onDelete);

  $('#day-prev').addEventListener('click', () => { currentDay = addDays(currentDay, -1); renderList(); });
  $('#day-next').addEventListener('click', () => { currentDay = addDays(currentDay, 1); renderList(); });
  $('#day-pick').addEventListener('change', (e) => { if (e.target.value) { currentDay = e.target.value; renderList(); } });
  $('#week-list').addEventListener('click', (e) => { const li = e.target.closest('li'); if (li) { currentDay = li.dataset.day; renderList(); } });
  $('#day-list').addEventListener('click', async (e) => {
    const li = e.target.closest('li'); if (!li) return;
    const m = await DB.get(li.dataset.id); if (!m) return;
    switchView('add');
    openEditor({ id: m.id, date: m.date, time: m.time, meal: m.meal, items: m.items, thumb: m.thumb, note: m.note });
  });

  $('#s-show').addEventListener('change', (e) => { $('#s-key').type = e.target.checked ? 'text' : 'password'; });
  $('#s-save').addEventListener('click', () => { saveSettings(); $('#s-msg').textContent = '保存しました'; });
  $('#s-fetch-models').addEventListener('click', async () => {
    saveSettings();
    $('#s-msg').textContent = 'モデル一覧を取得中…';
    try { const ms = await listModels(); fillModelSelect(ms); $('#s-msg').textContent = `${ms.length}件のモデルが見つかりました。名前に flash を含むものがおすすめです。選んだら「保存」を押してください。`; }
    catch (e) { $('#s-msg').textContent = e.message; }
  });
  $('#s-test').addEventListener('click', async () => {
    saveSettings();
    $('#s-msg').textContent = 'テスト中…';
    try {
      const { j, model } = await generate({ contents: [{ parts: [{ text: '「OK」とだけ返してください' }] }] }, (t) => { $('#s-msg').textContent = t; });
      const t = j.candidates?.[0]?.content?.parts?.[0]?.text || '';
      $('#s-msg').textContent = model === settings.model
        ? `接続OK（${model}）：${t.trim().slice(0, 20)}`
        : `接続OK。ただし ${settings.model} は混雑中のため ${model} で応答しました。推定時も自動で切り替わります。`;
    } catch (e) { $('#s-msg').textContent = e.message; }
  });
  $('#s-export').addEventListener('click', async () => {
    const data = { app: 'calorie-app', version: VERSION, exportedAt: new Date().toISOString(), meals: await DB.all() };
    const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
    const file = new File([blob], `calorie-backup-${ymd(new Date())}.json`, { type: 'application/json' });
    if (navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = file.name; a.click();
  });
  $('#s-import').addEventListener('change', async (e) => {
    const f = e.target.files?.[0]; if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      const meals = Array.isArray(data.meals) ? data.meals : [];
      for (const m of meals) if (m.id && m.date && Array.isArray(m.items)) await DB.put(m);
      $('#s-msg').textContent = `${meals.length}件を読み込みました`;
    } catch { $('#s-msg').textContent = '読み込めないファイルでした'; }
    e.target.value = '';
  });

  if (!settings.key) { switchView('settings'); $('#s-msg').textContent = 'はじめにGemini APIキーを入力して「保存」を押してください。'; }

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}

init();
