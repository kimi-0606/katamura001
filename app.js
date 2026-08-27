// app.js — 現場最強カレンダー
// MVP: カレンダー / 現場登録 / 材料入力 / 施工完了 / 残数管理 / 請求 / バックアップ

(function () {
  'use strict';
  const global = window;
  // ローカルDB書込のたびに呼ぶヘルパー（クラウド同期があれば push を予約）
  function notifySyncPush() {
    if (global.Sync && global.Sync.schedulePush) global.Sync.schedulePush();
  }

  // ===== 定数 =====
  const PARTS = [
    // key,        label,    type,                  isMaterial, group
    { k: 'tsubo',    label: '坪数',     type: 'num',           material: false, unit: '坪' },
    { k: 'yuka',     label: '床',       type: 'num',           material: true  },
    { k: 'tsumakabe',label: '妻壁',     type: 'check_num',     material: true  },
    { k: 'roof',     label: 'ルーフ',   type: 'check_num',     material: false, unit: '箱' },
    { k: 'yane',     label: '屋根',     type: 'num',           material: true  },
    { k: 'kabe1f',   label: '壁1F',     type: 'num',           material: true,  triggersInvoice: true },
    { k: 'kabe2f',   label: '壁2F',     type: 'num',           material: true  },
    { k: 'bouon',    label: '防音壁',   type: 'check_num',     material: true  },
    { k: 'sotoyane', label: '外屋根',   type: 'check_num_amt', material: true, unit: '体', hasAmount: true },
    { k: 'kaidan',   label: '階段',     type: 'check_num',     material: true  }
  ];
  const PART_BY_KEY = Object.fromEntries(PARTS.map(p => [p.k, p]));

  // 設定
  const SETTINGS = {
    stock: 'genba.stock',
    warnYellow: 'genba.warnYellow',
    warnRed: 'genba.warnRed',
    warnRecommend: 'genba.warnRecommend'
  };
  const DEFAULTS = { stock: 200, warnYellow: 100, warnRed: 80, warnRecommend: 20 };

  // ===== ユーティリティ =====
  const $  = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const el = (tag, attrs = {}, children = []) => {
    const e = document.createElement(tag);
    Object.entries(attrs).forEach(([k, v]) => {
      if (k === 'class')    e.className = v;
      else if (k === 'html') e.innerHTML = v;
      else if (k === 'on')   Object.entries(v).forEach(([ev, fn]) => e.addEventListener(ev, fn));
      else if (k === 'dataset') Object.entries(v).forEach(([dk, dv]) => e.dataset[dk] = dv);
      // 読み取り専用 / 属性扱いすべきキーは setAttribute で
      else if (k === 'list' || k === 'for' || k === 'role' || k === 'aria-label') e.setAttribute(k, v);
      else if (k in e)      e[k] = v;
      else                   e.setAttribute(k, v);
    });
    (Array.isArray(children) ? children : [children]).forEach(c => {
      if (c == null) return;
      e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return e;
  };
  const pad = n => String(n).padStart(2, '0');
  const toDateKey = (d) => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
  const parseDateKey = (s) => { const [y,m,d] = s.split('-').map(Number); return new Date(y, m-1, d); };
  const fmtDateJP = (s) => { const d = parseDateKey(s); return `${d.getFullYear()}年${d.getMonth()+1}月${d.getDate()}日`; };
  const fmtMonthJP = (d) => `${d.getFullYear()}年${d.getMonth()+1}月`;
  const escapeHtml = (s='') => s.replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

  const getSetting = (k, def) => {
    const v = localStorage.getItem(k);
    if (v == null) return def;
    const n = Number(v);
    return Number.isFinite(n) ? n : def;
  };
  const setSetting = (k, v) => {
    localStorage.setItem(k, String(v));
    // 設定の更新時刻（同期マージで新しい方を優先するため）
    localStorage.setItem('genba.settingsUpdatedAt', String(Date.now()));
  };

  function toast(msg, ms = 1800) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast._tid);
    toast._tid = setTimeout(() => t.classList.remove('show'), ms);
  }

  // ===== 状態 =====
  const State = {
    view: 'calendar',
    calMonth: new Date(),
    selectedDate: null,           // 'YYYY-MM-DD'
    cache: { sites: [], contractors: [], carpenters: [], reports: [], invoices: [], dateNotes: [], schedules: [], estimates: [], deliveries: [] }
  };

  async function refreshCache() {
    // deletedAt が付いた論理削除レコードは画面には出さない
    const live = (arr) => arr.filter(r => r && !r.deletedAt);
    State.cache.sites       = live(await DB.sites.list());
    State.cache.contractors = live(await DB.contractors.list());
    State.cache.carpenters  = live(await DB.carpenters.list());
    State.cache.reports     = live(await DB.reports.list());
    State.cache.invoices    = live(await DB.invoices.list());
    State.cache.dateNotes   = live(await DB.dateNotes.list());
    State.cache.schedules   = live(await DB.schedules.list());
    State.cache.estimates   = live(await DB.estimates.list());
    State.cache.deliveries  = live(await DB.deliveries.list());
    updateInvoiceBadge();
    // データ件数のフィンガープリントを更新（データ消失検知用）
    try {
      const now = Date.now();
      const total = State.cache.sites.length + State.cache.reports.length
        + State.cache.contractors.length + State.cache.dateNotes.length;
      if (total > 0) {
        const fp = {
          ts: now,
          sites: State.cache.sites.length,
          reports: State.cache.reports.length,
          contractors: State.cache.contractors.length,
          carpenters: State.cache.carpenters.length,
          invoices: State.cache.invoices.length,
          dateNotes: State.cache.dateNotes.length,
          estimates: State.cache.estimates.length,
          deliveries: State.cache.deliveries.length
        };
        localStorage.setItem('genba.lastFingerprint', JSON.stringify(fp));
      }
    } catch (e) {}
  }

  // データ健康チェック: 前回の記録より件数が激減していないか
  function checkDataHealth() {
    let prev;
    try { prev = JSON.parse(localStorage.getItem('genba.lastFingerprint') || 'null'); } catch (e) { prev = null; }
    if (!prev) return { ok: true, prev: null, curr: null };
    const curr = {
      sites: State.cache.sites.length,
      reports: State.cache.reports.length,
      contractors: State.cache.contractors.length,
      dateNotes: State.cache.dateNotes.length
    };
    const prevTotal = (prev.sites||0) + (prev.reports||0) + (prev.contractors||0) + (prev.dateNotes||0);
    const currTotal = curr.sites + curr.reports + curr.contractors + curr.dateNotes;
    // 前回件数 > 0 かつ 現在ほぼ 0 → 消失の可能性
    const suspicious = prevTotal >= 3 && currTotal === 0;
    return { ok: !suspicious, prev, curr, prevTotal, currTotal };
  }

  // 未請求件数バッジ更新
  function updateInvoiceBadge() {
    const badge = document.getElementById('invoice-badge');
    if (!badge) return;
    const inPending = computeInPendingInvoice();
    const count = inPending.size;
    if (count <= 0) {
      badge.classList.add('hidden');
    } else {
      badge.classList.remove('hidden');
      // 1〜20は丸囲み数字、それ以外は数字のまま
      const circled = ['', '①','②','③','④','⑤','⑥','⑦','⑧','⑨','⑩','⑪','⑫','⑬','⑭','⑮','⑯','⑰','⑱','⑲','⑳'];
      badge.textContent = count <= 20 ? circled[count] : String(count);
    }
  }

  // ====================== Undo / Redo ======================
  // 全データ書込操作を「action」として記録し、戻る/進むで取り消し・やり直し
  // action: { do: async fn, undo: async fn, label: string }
  const UndoStack = {
    undoList: [],
    redoList: [],
    MAX: 50,
    async perform(action) {
      await action.do();
      this.undoList.push(action);
      if (this.undoList.length > this.MAX) this.undoList.shift();
      this.redoList = [];
      this.updateButtons();
      notifySyncPush();
    },
    async undo() {
      const a = this.undoList.pop();
      if (!a) return;
      await a.undo();
      this.redoList.push(a);
      this.updateButtons();
      toast('取り消し: ' + (a.label || '操作'));
      await refreshCache();
      rerenderAll();
      notifySyncPush();
    },
    async redo() {
      const a = this.redoList.pop();
      if (!a) return;
      await a.do();
      this.undoList.push(a);
      this.updateButtons();
      toast('やり直し: ' + (a.label || '操作'));
      await refreshCache();
      rerenderAll();
      notifySyncPush();
    },
    updateButtons() {
      const u = document.getElementById('btn-undo');
      const r = document.getElementById('btn-redo');
      if (u) u.disabled = this.undoList.length === 0;
      if (r) r.disabled = this.redoList.length === 0;
      if (u) u.title = this.undoList.length ? '戻る: ' + this.undoList[this.undoList.length-1].label : '戻る';
      if (r) r.title = this.redoList.length ? '進む: ' + this.redoList[this.redoList.length-1].label : '進む';
    }
  };

  // 共通ヘルパー: store内のレコードを「作成・更新・削除」する操作を Undo 対応で実行
  // 戻り値: id（create時のみ）
  async function doAction(label, doFn, undoFn, returnVal) {
    const action = { label, do: doFn, undo: undoFn };
    await UndoStack.perform(action);
    return returnVal;
  }

  function pushUndo(action) {
    UndoStack.undoList.push(action);
    if (UndoStack.undoList.length > UndoStack.MAX) UndoStack.undoList.shift();
    UndoStack.redoList = [];
    UndoStack.updateButtons();
    notifySyncPush();
  }

  // 各ストア毎のUndo対応ヘルパー
  // ※ 削除は物理削除でなく deletedAt による論理削除（Firebaseから復元可能にするため）
  async function createWithUndo(storeName, dbCreator, value, label) {
    const id = await dbCreator(value);
    // dbCreatorが付与した uid 等を読み戻す
    const full = (await DB.raw.get(storeName, id)) || { ...value, id };
    pushUndo({
      label,
      do: async () => { await DB.raw.put(storeName, { ...full, deletedAt: null, updatedAt: Date.now() }); },
      undo: async () => { await DB.raw.put(storeName, { ...full, deletedAt: Date.now(), updatedAt: Date.now() }); }
    });
    return id;
  }

  async function updateWithUndo(storeName, newValue, label) {
    const id = newValue.id;
    const prev = await DB.raw.get(storeName, id);
    const next = { ...newValue, updatedAt: Date.now() };
    await DB.raw.put(storeName, next);
    pushUndo({
      label,
      do: async () => { await DB.raw.put(storeName, { ...newValue, updatedAt: Date.now() }); },
      undo: async () => {
        if (prev) await DB.raw.put(storeName, { ...prev, updatedAt: Date.now() });
        else      await DB.raw.put(storeName, { ...next, deletedAt: Date.now(), updatedAt: Date.now() });
      }
    });
  }

  async function deleteWithUndo(storeName, key, label) {
    const prev = await DB.raw.get(storeName, key);
    if (!prev) return;
    // 論理削除（物理削除しない）
    await DB.raw.put(storeName, { ...prev, deletedAt: Date.now(), updatedAt: Date.now() });
    pushUndo({
      label,
      do:   async () => { await DB.raw.put(storeName, { ...prev, deletedAt: Date.now(), updatedAt: Date.now() }); },
      undo: async () => { await DB.raw.put(storeName, { ...prev, deletedAt: null, updatedAt: Date.now() }); }
    });
  }

  // ====================== 未請求 判定（共通） ======================
  // 未請求 = status='active' かつ (壁1F入力済 or 手動で「請求する」押下済)
  function computeInPendingInvoice() {
    const pendingHasKabe1f = new Set();
    State.cache.reports.forEach(r => {
      if (Number(r.parts?.kabe1f) > 0) pendingHasKabe1f.add(r.siteId);
    });
    const set = new Set();
    State.cache.sites.forEach(s => {
      if (s.status === 'active' && (pendingHasKabe1f.has(s.id) || s.manuallyPendingInvoice)) {
        set.add(s.id);
      }
    });
    return set;
  }

  // 現場を手動で未請求へ移動する
  async function markSiteAsManuallyPending(siteId) {
    if (!confirm('この現場を未請求へ移動しますか？\n（現場データ・日報・写真は削除されません）')) return;
    const fresh = await DB.raw.get('sites', siteId);
    if (!fresh) return;
    if (fresh.manuallyPendingInvoice) { toast('既に未請求一覧にあります'); return; }
    const now = Date.now();
    const next = { ...fresh, manuallyPendingInvoice: true, updatedAt: now };
    await updateWithUndo('sites', next, `未請求に移動: ${fresh.name || ''}`);
    // 請求レコードが無ければ作成
    await refreshCache();
    const existing = State.cache.invoices.find(i => i.siteId === siteId && i.status === 'pending');
    if (!existing) {
      await DB.invoices.create({ siteId, status: 'pending' });
      await refreshCache();
    }
    closeModal();
    renderCalendar(); renderSites(); renderInvoices();
    toast('請求へ移動しました', 2400);
  }

  // 手動で未請求へ移動したフラグを取り消す（進行中へ戻す）
  async function unmarkSiteAsManuallyPending(siteId) {
    if (!confirm('この現場を進行中の一覧に戻しますか？')) return;
    const fresh = await DB.raw.get('sites', siteId);
    if (!fresh) return;
    const next = { ...fresh, manuallyPendingInvoice: false, updatedAt: Date.now() };
    await updateWithUndo('sites', next, `未請求を取消: ${fresh.name || ''}`);
    await refreshCache();
    // 壁1F入力も無ければ請求レコードを削除
    await syncInvoiceForSite(siteId);
    renderCalendar(); renderSites(); renderInvoices();
    toast('進行中に戻しました');
  }

  // ====================== 大工さん・現場表示名 ======================
  function getCarpenter(carpenterId) {
    if (carpenterId == null) return null;
    return State.cache.carpenters.find(c => c.id === carpenterId) || null;
  }
  // 大工名を返す（"〇〇さん" を付ける、既に"さん"なら付けない）
  function carpenterDisplay(c) {
    if (!c || !c.name) return '';
    return c.name.endsWith('さん') || c.name.endsWith('様') ? c.name : c.name + 'さん';
  }
  // カレンダー・現場一覧で使う「現場の表示名」
  // ・大工が登録されていれば大工名（佐藤さん）
  // ・無ければ施主名（site.name）
  function siteDisplayName(site) {
    if (!site) return '';
    const c = getCarpenter(site.carpenterId);
    if (c) return carpenterDisplay(c);
    return site.name || '(無題)';
  }
  // 施主名（短く）
  function siteOwnerName(site) {
    return site && site.name ? site.name : '';
  }

  // ====================== 画像の圧縮（外観写真用） ======================
  function compressImageFile(file, opts = {}) {
    const { maxW = 800, maxH = 800, quality = 0.55 } = opts;
    return new Promise((resolve, reject) => {
      if (!file) { resolve(null); return; }
      const img = new Image();
      const url = URL.createObjectURL(file);
      img.onload = () => {
        try {
          const ratio = Math.min(1, maxW / img.width, maxH / img.height);
          const w = Math.max(1, Math.round(img.width * ratio));
          const h = Math.max(1, Math.round(img.height * ratio));
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          URL.revokeObjectURL(url);
          resolve(dataUrl);
        } catch (e) { URL.revokeObjectURL(url); reject(e); }
      };
      img.onerror = (e) => { URL.revokeObjectURL(url); reject(e); };
      img.src = url;
    });
  }

  // ====================== 外観写真 ======================
  const MAX_PHOTOS = 2;

  function renderSitePhotos(site) {
    const wrap = el('div', { class: 'site-photos' });
    const photos = Array.isArray(site.photos) ? site.photos : [];

    // 写真サムネイル
    const grid = el('div', { class: 'photo-grid' });
    photos.forEach((src, idx) => {
      const cell = el('div', { class: 'photo-cell' });
      const img = el('img', { src, alt: '外観写真', loading: 'lazy' });
      img.addEventListener('click', () => openPhotoViewer(src));
      cell.appendChild(img);
      // 削除ボタン
      cell.appendChild(el('button', { class: 'photo-del', textContent: '✕', title: '削除',
        on: { click: async (e) => {
          e.stopPropagation();
          if (!confirm('この写真を削除しますか？')) return;
          await deleteSitePhoto(site.id, idx);
        }}}));
      grid.appendChild(cell);
    });
    // 追加ボタン（写真がMAX未満なら表示）
    if (photos.length < MAX_PHOTOS) {
      const addCell = el('label', { class: 'photo-cell photo-add' });
      const input = el('input', { type: 'file', accept: 'image/*', capture: 'environment', style: 'display:none;' });
      input.addEventListener('change', async (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        try {
          toast('画像を圧縮中…');
          const dataUrl = await compressImageFile(file);
          if (!dataUrl) return;
          await addSitePhoto(site.id, dataUrl);
        } catch (err) {
          alert('写真の追加に失敗しました: ' + (err?.message || err));
        }
        input.value = '';
      });
      addCell.appendChild(input);
      addCell.appendChild(el('div', { class: 'photo-add-icon', textContent: '📷' }));
      addCell.appendChild(el('div', { class: 'photo-add-label', textContent: photos.length === 0 ? '外観写真を追加' : 'もう1枚追加' }));
      grid.appendChild(addCell);
    }

    wrap.appendChild(grid);
    if (photos.length === 0) {
      wrap.appendChild(el('div', { class: 'helper', style: 'text-align:center; margin-top:4px;',
        textContent: '※ スマホのカメラ／フォトライブラリから選べます（最大' + MAX_PHOTOS + '枚）' }));
    }
    return wrap;
  }

  async function addSitePhoto(siteId, dataUrl) {
    const fresh = await DB.raw.get('sites', siteId);
    if (!fresh) return;
    const photos = Array.isArray(fresh.photos) ? fresh.photos.slice() : [];
    if (photos.length >= MAX_PHOTOS) { alert('写真は最大' + MAX_PHOTOS + '枚までです'); return; }
    photos.push(dataUrl);
    await updateWithUndo('sites', { ...fresh, photos }, `写真追加: ${fresh.name || ''}`);
    await refreshCache();
    closeModal();
    openSiteDetail(siteId);
    toast('外観写真を追加しました');
  }

  async function deleteSitePhoto(siteId, index) {
    const fresh = await DB.raw.get('sites', siteId);
    if (!fresh) return;
    const photos = Array.isArray(fresh.photos) ? fresh.photos.slice() : [];
    if (index < 0 || index >= photos.length) return;
    photos.splice(index, 1);
    await updateWithUndo('sites', { ...fresh, photos }, `写真削除: ${fresh.name || ''}`);
    await refreshCache();
    closeModal();
    openSiteDetail(siteId);
    toast('写真を削除しました');
  }

  function openPhotoViewer(src) {
    const body = el('div', {}, [
      el('h2', { textContent: '外観写真' }),
      el('img', { src, style: 'width:100%; height:auto; border-radius:8px;' }),
      el('div', { style: 'height:10px;' }),
      el('button', { class: 'btn ghost block', textContent: '閉じる', on: { click: closeModal } })
    ]);
    openModal(body);
  }

  // ====================== ウェブ更新ステータス ======================
  function webStatusOf(site) { return (site && site.webStatus) || 'unpublished'; }
  function webStatusLabel(status) {
    if (status === 'candidate') return '掲載候補';
    if (status === 'published') return '更新済み';
    return '未更新';
  }
  function webStatusBadgeClass(status) {
    if (status === 'candidate') return 'badge web-cand';
    if (status === 'published') return 'badge web-pub';
    return 'badge web-unpub';
  }
  function fmtDateSlash(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return `${d.getFullYear()}/${pad(d.getMonth()+1)}/${pad(d.getDate())}`;
  }
  // 手動でステータス変更（Undo対応）
  async function setSiteWebStatus(siteId, newStatus) {
    const fresh = await DB.raw.get('sites', siteId);
    if (!fresh) return;
    const now = Date.now();
    const next = {
      ...fresh,
      webStatus: newStatus,
      webStatusUpdatedAt: now,
      webUpdatedAt: newStatus === 'published' ? now : (fresh.webUpdatedAt || null)
    };
    await updateWithUndo('sites', next, `ウェブ更新: ${fresh.name} → ${webStatusLabel(newStatus)}`);
    await refreshCache();
    rerenderAll();
    toast(`ウェブ更新を「${webStatusLabel(newStatus)}」にしました`);
  }
  // ウェブ更新ステータスを切替えるピッカー（タップで開く）
  function openWebStatusPicker(siteId) {
    const site = State.cache.sites.find(s => s.id === siteId);
    if (!site) return;
    const cur = webStatusOf(site);
    const mkBtn = (status, label, activeStyle) => el('button', {
      class: 'btn block',
      style: cur === status ? activeStyle : 'background:var(--gray-100);color:var(--gray-700);',
      textContent: label,
      on: { click: async () => { closeModal(); await setSiteWebStatus(siteId, status); } }
    });
    const body = el('div', {}, [
      el('h2', { textContent: `📸 ウェブ更新：${site.name || '(無題)'}` }),
      el('div', { class: 'helper', style: 'margin-bottom:10px;',
        textContent: '現在：' + webStatusLabel(cur) + (cur === 'published' && site.webUpdatedAt ? '（更新日 ' + fmtDateSlash(site.webUpdatedAt) + '）' : '') }),
      el('div', { style: 'display:flex; flex-direction:column; gap:8px;' }, [
        mkBtn('unpublished', '未更新',   'background:var(--gray-500);color:white;'),
        mkBtn('candidate',   '掲載候補', 'background:#FFB300;color:white;'),
        mkBtn('published',   '更新済み（更新日も記録）', 'background:var(--green);color:white;')
      ]),
      el('div', { style: 'height:10px;' }),
      el('button', { class: 'btn ghost block', textContent: 'キャンセル', on: { click: closeModal } })
    ]);
    openModal(body);
  }

  // 壁1F入力時の自動昇格（未更新 → 掲載候補）
  async function autoPromoteWebStatusIfNeeded(siteId) {
    const reports = State.cache.reports.filter(r => r.siteId === siteId);
    const hasKabe1f = reports.some(r => Number(r.parts?.kabe1f) > 0);
    if (!hasKabe1f) return;
    const fresh = await DB.raw.get('sites', siteId);
    if (!fresh) return;
    const status = webStatusOf(fresh);
    if (status !== 'unpublished') return; // 既に変更済みなら何もしない
    const now = Date.now();
    await DB.raw.put('sites', { ...fresh, webStatus: 'candidate', webStatusUpdatedAt: now, updatedAt: now });
    await refreshCache();
    notifySyncPush();
    toast(`「${fresh.name}」を📸 ウェブ掲載候補に追加しました`, 3000);
  }

  // ====================== 日報→材料在庫の連動 ======================
  // 1日報あたりの材料体数を計算（坪数・ルーフは除外）
  function reportMaterial(report) {
    if (!report || !report.parts) return 0;
    let total = 0;
    PARTS.forEach(p => {
      if (!p.material) return;
      const v = report.parts[p.k];
      if (p.type === 'num') total += Number(v) || 0;
      else if (p.type === 'check_num_amt') { if (v?.on) total += Number(v.value) || 0; }
      else { if (v?.on) total += Number(v.value) || 0; }
    });
    return total;
  }

  // 日報を新規作成し、材料体数だけ在庫を自動減算する（Undo対応）
  async function reportCreateWithStock(reportData, label) {
    const mat = reportMaterial(reportData);
    const dataWithMark = { ...reportData, materialApplied: mat };
    const id = await DB.reports.create(dataWithMark);
    const fullReport = (await DB.raw.get('dailyReports', id)) || { ...dataWithMark, id };
    if (mat > 0) {
      setStock(Math.max(0, getStock() - mat));
      await DB.materials.add({ type: 'consume', amount: -mat, siteId: reportData.siteId, note: label });
    }
    pushUndo({
      label,
      do: async () => {
        await DB.raw.put('dailyReports', { ...fullReport, deletedAt: null, updatedAt: Date.now() });
        if (mat > 0) setStock(Math.max(0, getStock() - mat));
      },
      undo: async () => {
        await DB.raw.put('dailyReports', { ...fullReport, deletedAt: Date.now(), updatedAt: Date.now() });
        if (mat > 0) setStock(getStock() + mat);
      }
    });
    renderStockPill();
    return id;
  }

  // 日報を更新し、材料体数の差分だけ在庫を自動調整する（Undo対応）
  async function reportUpdateWithStock(newReport, label) {
    const oldReport = await DB.raw.get('dailyReports', newReport.id);
    const oldMat = (oldReport && oldReport.materialApplied != null) ? oldReport.materialApplied : reportMaterial(oldReport || {});
    const newMat = reportMaterial(newReport);
    const updated = { ...newReport, materialApplied: newMat, updatedAt: Date.now() };
    const delta = newMat - oldMat; // 正=さらに使う / 負=戻る
    await DB.raw.put('dailyReports', updated);
    if (delta !== 0) {
      setStock(Math.max(0, getStock() - delta));
      await DB.materials.add({ type: 'adjust', amount: -delta, siteId: newReport.siteId, note: label });
    }
    pushUndo({
      label,
      do: async () => {
        await DB.raw.put('dailyReports', { ...updated, updatedAt: Date.now() });
        if (delta !== 0) setStock(Math.max(0, getStock() - delta));
      },
      undo: async () => {
        if (oldReport) await DB.raw.put('dailyReports', { ...oldReport, updatedAt: Date.now() });
        else            await DB.raw.put('dailyReports', { ...updated, deletedAt: Date.now(), updatedAt: Date.now() });
        if (delta !== 0) setStock(getStock() + delta);
      }
    });
    renderStockPill();
  }

  // 日報を論理削除し、材料体数を在庫に戻す（Undo対応）
  async function reportDeleteWithStock(reportId, label) {
    const oldReport = await DB.raw.get('dailyReports', reportId);
    if (!oldReport || oldReport.deletedAt) return;
    const mat = (oldReport.materialApplied != null) ? oldReport.materialApplied : reportMaterial(oldReport);
    await DB.raw.put('dailyReports', { ...oldReport, deletedAt: Date.now(), updatedAt: Date.now() });
    if (mat > 0) {
      setStock(getStock() + mat);
      await DB.materials.add({ type: 'restore', amount: mat, siteId: oldReport.siteId, note: label });
    }
    pushUndo({
      label,
      do: async () => {
        await DB.raw.put('dailyReports', { ...oldReport, deletedAt: Date.now(), updatedAt: Date.now() });
        if (mat > 0) setStock(getStock() + mat);
      },
      undo: async () => {
        await DB.raw.put('dailyReports', { ...oldReport, deletedAt: null, updatedAt: Date.now() });
        if (mat > 0) setStock(Math.max(0, getStock() - mat));
      }
    });
    renderStockPill();
  }

  // 既存日報（v2.1以前）で materialApplied が未設定のものに対し、
  // 1回限りで在庫に反映する（active な現場のみ対象）
  async function migrateLegacyReportMaterials() {
    if (localStorage.getItem('genba.reportStockMigrated') === 'v1') return;
    let totalDeduct = 0;
    const updates = [];
    State.cache.reports.forEach(r => {
      if (r.materialApplied == null) {
        const mat = reportMaterial(r);
        r.materialApplied = mat;
        updates.push(r);
        const site = State.cache.sites.find(s => s.id === r.siteId);
        if (site && site.status === 'active' && mat > 0) totalDeduct += mat;
      }
    });
    for (const r of updates) {
      await DB.raw.put('dailyReports', r);
    }
    if (totalDeduct > 0) {
      setStock(Math.max(0, getStock() - totalDeduct));
      await DB.materials.add({ type: 'adjust', amount: -totalDeduct, siteId: null, note: '既存日報の材料を反映' });
    }
    localStorage.setItem('genba.reportStockMigrated', 'v1');
    if (updates.length > 0) toast(`既存日報 ${updates.length}件 を在庫に反映しました`, 3500);
  }

  // ====================== 材料搬入 ======================
  const DELIVERY_DEFAULT = 160;

  // 期限到来（当日以降）の搬入予定を在庫へ自動加算
  async function applyDueDeliveries() {
    const today = DB.today();
    const due = State.cache.deliveries.filter(d => !d.applied && d.date <= today);
    if (due.length === 0) return;
    let totalAdded = 0;
    for (const d of due) {
      setStock(getStock() + (Number(d.amount) || 0));
      await DB.raw.put('deliveries', { ...d, applied: 1, appliedAt: Date.now() });
      await DB.materials.add({ type: 'delivery', amount: Number(d.amount) || 0, note: '材料搬入: ' + (d.memo || d.date) });
      totalAdded += Number(d.amount) || 0;
    }
    await refreshCache();
    renderStockPill();
    notifySyncPush();
    if (totalAdded > 0) toast(`材料搬入予定 ${totalAdded}体 を在庫に加算しました`, 4000);
  }

  // 材料搬入の作成（Undo対応・即時加算 or 予定保存）
  async function createDelivery(deliveryData, applyNow, label) {
    const amount = Number(deliveryData.amount) || 0;
    const full = {
      date: deliveryData.date,
      amount,
      memo: deliveryData.memo || '',
      applied: applyNow ? 1 : 0,
      appliedAt: applyNow ? Date.now() : null,
      createdAt: Date.now()
    };
    const id = await DB.deliveries.create(full);
    const stored = (await DB.raw.get('deliveries', id)) || { ...full, id };
    if (applyNow) {
      setStock(getStock() + amount);
      await DB.materials.add({ type: 'delivery', amount, note: '材料搬入: ' + (full.memo || full.date) });
    }
    pushUndo({
      label,
      do: async () => {
        await DB.raw.put('deliveries', { ...stored, deletedAt: null, updatedAt: Date.now() });
        if (applyNow) setStock(getStock() + amount);
      },
      undo: async () => {
        await DB.raw.put('deliveries', { ...stored, deletedAt: Date.now(), updatedAt: Date.now() });
        if (applyNow) setStock(Math.max(0, getStock() - amount));
      }
    });
    renderStockPill();
    return id;
  }

  // 材料搬入の論理削除（Undo対応・搬入済なら在庫から減算）
  async function deleteDelivery(deliveryId, label) {
    const d = await DB.raw.get('deliveries', deliveryId);
    if (!d || d.deletedAt) return;
    const amount = Number(d.amount) || 0;
    const wasApplied = !!d.applied;
    await DB.raw.put('deliveries', { ...d, deletedAt: Date.now(), updatedAt: Date.now() });
    if (wasApplied) {
      setStock(Math.max(0, getStock() - amount));
      await DB.materials.add({ type: 'adjust', amount: -amount, note: '材料搬入の取消' });
    }
    pushUndo({
      label,
      do: async () => {
        await DB.raw.put('deliveries', { ...d, deletedAt: Date.now(), updatedAt: Date.now() });
        if (wasApplied) setStock(Math.max(0, getStock() - amount));
      },
      undo: async () => {
        await DB.raw.put('deliveries', { ...d, deletedAt: null, updatedAt: Date.now() });
        if (wasApplied) setStock(getStock() + amount);
      }
    });
    renderStockPill();
  }

  function openDeliveryForm(date) {
    const today = DB.today();
    const isFuture = date > today;
    const body = el('div', {}, [
      el('h2', { textContent: `📦 材料搬入：${fmtDateJP(date)}` }),
      isFuture
        ? el('div', { class: 'warning info', textContent: '未来の日付です。「材料搬入予定」として保存し、当日になったら自動で在庫に加算されます。' })
        : el('div', { class: 'warning info', textContent: '本日以前の日付です。保存すると即座に在庫へ加算されます。' }),
      el('label', { textContent: '材料数（体）' }),
      el('input', { class: 'input', id: 'df-amount', type: 'number', inputmode: 'numeric', min: '0', value: String(DELIVERY_DEFAULT) }),
      el('label', { textContent: 'メモ（任意）' }),
      el('textarea', { class: 'textarea', id: 'df-memo', placeholder: '《納品業者》《ロット》など' }),
      el('div', { style: 'height: 12px;' }),
      el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn ghost', textContent: 'キャンセル', on: { click: closeModal } }),
        el('button', { class: 'btn', textContent: isFuture ? '搬入予定として保存' : '保存して在庫に加算', on: { click: async () => {
          const amount = Number($('#df-amount').value) || 0;
          if (amount <= 0) { alert('材料数を入力してください'); return; }
          const memo = $('#df-memo').value.trim();
          await createDelivery({ date, amount, memo }, !isFuture,
            isFuture ? `材料搬入予定: ${date} +${amount}` : `材料搬入: ${date} +${amount}`);
          await refreshCache();
          closeModal();
          renderCalendar();
          toast(isFuture ? `搬入予定 +${amount}体 を保存しました` : `+${amount}体 を在庫に加算しました`);
        }}})
      ])
    ]);
    openModal(body);
  }

  // 材料搬入履歴（設定画面）
  function renderDeliveryHistory() {
    const list = $('#delivery-history');
    if (!list) return;
    list.innerHTML = '';
    const all = [...State.cache.deliveries].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    if (all.length === 0) {
      list.appendChild(el('div', { class: 'empty', textContent: '材料搬入の記録はまだありません' }));
      return;
    }
    all.forEach(d => {
      const applied = !!d.applied;
      const item = el('div', { class: 'list-item' }, [
        el('div', { style: 'flex:1; min-width:0;' }, [
          el('div', { class: 'title' }, [
            document.createTextNode(`${d.date} ・ +${d.amount}体`),
            applied
              ? el('span', { class: 'badge green', style: 'margin-left:6px;', textContent: '搬入済' })
              : el('span', { class: 'badge yellow', style: 'margin-left:6px;', textContent: '搬入予定' })
          ]),
          d.memo ? el('div', { class: 'sub', textContent: d.memo }) : null
        ]),
        el('div', { class: 'actions' }, [
          el('button', { class: 'btn sm ghost', textContent: '削除', on: { click: async () => {
            if (!confirm(applied ? 'この搬入記録を削除します（在庫から減算されます）。よろしいですか？' : 'この搬入予定を削除しますか？')) return;
            await deleteDelivery(d.id, `材料搬入を削除: ${d.date}`);
            await refreshCache();
            renderDeliveryHistory();
            renderSettings();
            renderCalendar();
            toast('削除しました');
          }}})
        ])
      ]);
      list.appendChild(item);
    });
  }

  // ====================== 最近使った（recency） ======================
  function touchRecent(kind, id) {
    if (id == null) return;
    const key = `genba.recent.${kind}`;
    let list = [];
    try { list = JSON.parse(localStorage.getItem(key) || '[]'); } catch (e) {}
    list = list.filter(x => x !== id);
    list.unshift(id);
    list = list.slice(0, 50);
    localStorage.setItem(key, JSON.stringify(list));
  }
  function recentOrder(kind) {
    try {
      const list = JSON.parse(localStorage.getItem(`genba.recent.${kind}`) || '[]');
      const map = new Map();
      list.forEach((id, i) => map.set(id, i));
      return (a, b) => {
        const ai = map.has(a.id) ? map.get(a.id) : 9999;
        const bi = map.has(b.id) ? map.get(b.id) : 9999;
        if (ai !== bi) return ai - bi;
        return (b.createdAt || 0) - (a.createdAt || 0);
      };
    } catch (e) { return () => 0; }
  }
  function isRecent(kind, id) {
    try {
      const list = JSON.parse(localStorage.getItem(`genba.recent.${kind}`) || '[]');
      return list[0] === id;
    } catch (e) { return false; }
  }

  function rerenderAll() {
    if (State.view === 'calendar')    renderCalendar();
    if (State.view === 'estimates')   renderEstimates();
    if (State.view === 'sites')       renderSites();
    if (State.view === 'contractors') renderContractors();
    if (State.view === 'invoices')    renderInvoices();
    if (State.view === 'favorites')   renderFavorites();
    if (State.view === 'settings')    renderSettings();
    renderStockPill();
  }

  // ====================== 〈〉キーワード抽出 ======================
  // 〈定期総会〉 や 《〇〇》 のように囲まれたフレーズを抜き出す
  function extractPhrases(text) {
    if (!text) return [];
    const re = /[〈《]([^〈〉《》]+)[〉》]/g;
    const phrases = [];
    let m;
    while ((m = re.exec(text)) !== null) {
      const p = m[1].trim();
      if (p) phrases.push(p);
    }
    return [...new Set(phrases)];
  }
  // 全 dateNotes から「フレーズ→[日付...]」のインデックスを構築（日付は昇順）
  function phraseIndex() {
    const map = new Map();
    State.cache.dateNotes.forEach(n => {
      extractPhrases(n.text).forEach(p => {
        if (!map.has(p)) map.set(p, []);
        if (!map.get(p).includes(n.date)) map.get(p).push(n.date);
      });
    });
    map.forEach(arr => arr.sort());
    return map;
  }

  // カレンダーの最小年: 2026年1月
  const CAL_MIN_YEAR = 2026;
  const CAL_MIN_MONTH = 0; // 0=Jan
  function updateCalNavButtons() {
    const prev = document.getElementById('cal-prev');
    if (!prev) return;
    const y = State.calMonth.getFullYear(), m = State.calMonth.getMonth();
    const atMin = (y < CAL_MIN_YEAR) || (y === CAL_MIN_YEAR && m <= CAL_MIN_MONTH);
    prev.disabled = atMin;
    prev.style.opacity = atMin ? '0.35' : '';
  }

  // ===== 在庫管理 =====
  function getStock() { return getSetting(SETTINGS.stock, DEFAULTS.stock); }
  function setStock(n) { setSetting(SETTINGS.stock, Math.max(0, Math.floor(n))); }

  async function changeStock(delta, info = {}) {
    const before = getStock();
    const after = Math.max(0, before + delta);
    setStock(after);
    await DB.materials.add({
      type: info.type || (delta >= 0 ? 'purchase' : 'consume'),
      amount: delta,
      siteId: info.siteId || null,
      note: info.note || ''
    });
    renderStockPill();
    notifySyncPush();
    return after;
  }

  function renderStockPill() {
    const pill = $('#stock-pill');
    const stock = getStock();
    const y = getSetting(SETTINGS.warnYellow, DEFAULTS.warnYellow);
    const r = getSetting(SETTINGS.warnRed, DEFAULTS.warnRed);
    pill.textContent = `残 ${stock} 体`;
    pill.classList.remove('warn', 'danger');
    if (stock <= r) pill.classList.add('danger');
    else if (stock <= y) pill.classList.add('warn');
    renderStockBanner();
  }

  // 残材料が 100 未満になったら常時バナー表示
  function renderStockBanner() {
    const banner = document.getElementById('stock-banner');
    if (!banner) return;
    const stock = getStock();
    const y = getSetting(SETTINGS.warnYellow, DEFAULTS.warnYellow); // 100
    const r = getSetting(SETTINGS.warnRed, DEFAULTS.warnRed);       // 80
    if (stock >= y) {
      banner.classList.add('hidden');
      banner.classList.remove('danger');
      banner.innerHTML = '';
      return;
    }
    banner.classList.remove('hidden');
    banner.classList.toggle('danger', stock <= r);
    const msg = stock <= r
      ? `至急 材料注文して下さい。残 ${stock} 体`
      : `材料注文して下さい。残 ${stock} 体`;
    banner.innerHTML = '';
    banner.appendChild(el('span', { class: 'icon', textContent: '⚠' }));
    banner.appendChild(el('span', { textContent: msg }));
  }

  function stockWarning() {
    const stock = getStock();
    const y = getSetting(SETTINGS.warnYellow, DEFAULTS.warnYellow);
    const r = getSetting(SETTINGS.warnRed, DEFAULTS.warnRed);
    const recommend = getSetting(SETTINGS.warnRecommend, DEFAULTS.warnRecommend);
    if (stock <= r) return { level: 'danger', text: `⚠ 材料残${stock}体。すぐに発注してください！` };
    if (stock <= y) return { level: 'warn', text: `⚠ 材料残${stock}体。発注を準備してください。` };
    if (stock - recommend <= y) return { level: 'info', text: `あと ${stock - y} 体で発注推奨` };
    return null;
  }

  // ===== ビュー切替 =====
  function switchView(name) {
    State.view = name;
    $$('.view').forEach(v => v.classList.add('hidden'));
    $(`#view-${name}`)?.classList.remove('hidden');
    $$('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.view === name));
    const titles = {
      calendar: '📅 カレンダー', estimates: '📋 見積もり', sites: '🏗️ 現場', contractors: '🏢 工務店',
      invoices: '💰 請求管理', favorites: '♥ お気に入り', settings: '⚙️ 設定'
    };
    $('#appbar-title').textContent = titles[name] || '';
    // 各画面のレンダリング
    if (name === 'calendar')    renderCalendar();
    if (name === 'estimates')   renderEstimates();
    if (name === 'sites')       renderSites();
    if (name === 'contractors') renderContractors();
    if (name === 'invoices')    renderInvoices();
    if (name === 'favorites')   renderFavorites();
    if (name === 'settings')    renderSettings();
  }

  // ====================== カレンダー ======================
  function renderCalendar() {
    const d = new Date(State.calMonth.getFullYear(), State.calMonth.getMonth(), 1);
    $('#cal-title').textContent = fmtMonthJP(d);
    const grid = $('#cal-grid');
    grid.innerHTML = '';
    ['日','月','火','水','木','金','土'].forEach((w, i) => {
      grid.appendChild(el('div', { class: 'cal-dow' + (i===0?' sun':'') + (i===6?' sat':''), textContent: w }));
    });
    const firstDow = d.getDay();
    const daysInMonth = new Date(d.getFullYear(), d.getMonth()+1, 0).getDate();
    const today = toDateKey(new Date());

    // 日付ごとに集計（日報をsiteIdで集約 / 予定 / メモ）
    const reportsByDateSite = {};  // dk -> { siteId: [reports] }
    State.cache.reports.forEach(r => {
      if (!reportsByDateSite[r.date]) reportsByDateSite[r.date] = {};
      if (!reportsByDateSite[r.date][r.siteId]) reportsByDateSite[r.date][r.siteId] = [];
      reportsByDateSite[r.date][r.siteId].push(r);
    });
    const schedulesByDate = {};   // dk -> [schedule, ...]
    State.cache.schedules.forEach(s => {
      if (!schedulesByDate[s.date]) schedulesByDate[s.date] = [];
      schedulesByDate[s.date].push(s);
    });
    // v2: 1日複数メモ対応
    const memosByDate = {};
    State.cache.dateNotes.forEach(n => {
      if (!memosByDate[n.date]) memosByDate[n.date] = [];
      memosByDate[n.date].push(n);
    });
    // 材料搬入
    const deliveriesByDate = {};
    State.cache.deliveries.forEach(d => {
      if (!deliveriesByDate[d.date]) deliveriesByDate[d.date] = [];
      deliveriesByDate[d.date].push(d);
    });
    const siteById = Object.fromEntries(State.cache.sites.map(s => [s.id, s]));

    for (let i = 0; i < firstDow; i++) {
      grid.appendChild(el('div', { class: 'cal-cell empty' }));
    }
    for (let day = 1; day <= daysInMonth; day++) {
      const dk = toDateKey(new Date(d.getFullYear(), d.getMonth(), day));
      const dow = new Date(d.getFullYear(), d.getMonth(), day).getDay();
      const cls = ['cal-cell', 'active'];
      if (dow === 0) cls.push('sun');
      if (dow === 6) cls.push('sat');
      if (dk === today) cls.push('today');

      const cell = el('div', { class: cls.join(' '), dataset: { date: dk } });
      cell.appendChild(el('div', { class: 'd', textContent: String(day) }));

      // セル内に「予定 / 現場 / メモ」を小さく一覧表示
      const chips = el('div', { class: 'chips' });
      const items = [];

      // 1) 予定（schedules）
      const scheds = schedulesByDate[dk] || [];
      scheds.forEach(s => {
        const siteName = s.siteId ? (siteById[s.siteId]?.name || '') : '';
        const label = s.title || siteName || '予定';
        items.push({ cls: 'chip schedule', label });
      });

      // 2) 日報のある現場（現場名:作業内容 / 状態で色分け）
      const siteReports = reportsByDateSite[dk] || {};
      Object.entries(siteReports).forEach(([sid, reports]) => {
        const s = siteById[Number(sid)];
        if (!s) return;
        const summary = compactPartSummary(reports);
        const statusCls = s.status === 'completed' ? 'completed'
                         : s.status === 'invoiced' ? 'invoiced'
                         : 'active';
        const label = `${siteDisplayName(s)}：${summary || '日報'}`;
        items.push({ cls: `chip work ${statusCls}`, label });
      });

      // 3) 材料搬入（材料+160）
      const dels = deliveriesByDate[dk] || [];
      dels.forEach(d => {
        items.push({ cls: 'chip delivery' + (d.applied ? '' : ' scheduled'), label: `材料+${d.amount}` });
      });

      // 4) メモ（複数対応・ハートは先頭に）
      const memos = memosByDate[dk] || [];
      memos.forEach(n => {
        const fav = !!n.favorite;
        if (n.text) items.push({ cls: 'chip memo' + (fav ? ' fav' : ''), label: (fav ? '♥ ' : '') + n.text });
        else if (fav) items.push({ cls: 'chip memo fav', label: '♥' });
      });

      const MAX_VISIBLE = 3;
      items.slice(0, MAX_VISIBLE).forEach(it => {
        chips.appendChild(el('div', { class: it.cls, textContent: it.label }));
      });
      if (items.length > MAX_VISIBLE) {
        chips.appendChild(el('div', { class: 'chip more', textContent: `+${items.length - MAX_VISIBLE}件` }));
      }
      cell.appendChild(chips);

      cell.addEventListener('click', () => selectDate(dk));
      grid.appendChild(cell);
    }
    // 既に選択日があるなら詳細を更新
    if (State.selectedDate) renderDayPanel(State.selectedDate);
  }

  function selectDate(dk) {
    State.selectedDate = dk;
    renderDayPanel(dk);
    // スクロール
    setTimeout(() => $('#day-panel').scrollIntoView({behavior:'smooth', block:'nearest'}), 50);
  }

  async function renderDayPanel(dk) {
    const panel = $('#day-panel');
    panel.style.display = 'block';
    $('#day-title').textContent = fmtDateJP(dk);
    // 入力欄は常に空（新規メモ追加用）
    $('#day-memo').value = '';
    $('#day-memo').dataset.date = dk;
    // 入力欄のハート（新規メモに付けるフラグ）はリセット
    const heartBtn = $('#day-memo-heart');
    if (heartBtn) {
      heartBtn.classList.remove('on');
      heartBtn.textContent = '♡';
      heartBtn.dataset.on = '0';
    }
    // この日のメモカードを表示
    renderMemoCards(dk);
    // 〈〉キーワードの履歴表示
    renderMemoHints(dk);

    // この日の材料搬入
    const delList = $('#day-deliveries');
    if (delList) {
      delList.innerHTML = '';
      const todaysDel = State.cache.deliveries.filter(d => d.date === dk);
      todaysDel.forEach(d => {
        const row = el('div', { class: 'delivery-row' }, [
          el('span', { class: 'd-icon', textContent: '📦' }),
          el('div', { style: 'flex:1; min-width:0;' }, [
            el('div', { class: 'd-amount', textContent: `材料 +${d.amount}体` }),
            el('div', { class: 'd-sub', textContent: (d.applied ? '搬入済み' : '搬入予定（当日に自動加算）') + (d.memo ? ' ・ ' + d.memo : '') })
          ]),
          el('button', { class: 'del', textContent: '✕', title: '削除',
            on: { click: async () => {
              if (!confirm(d.applied ? '削除すると在庫から減算されます。よろしいですか？' : '搬入予定を削除しますか？')) return;
              await deleteDelivery(d.id, `材料搬入を削除: ${d.date}`);
              await refreshCache();
              renderCalendar();
              toast('削除しました');
            }}})
        ]);
        delList.appendChild(row);
      });
    }

    // 未請求現場のSet（壁1F入力済 or 手動請求フラグ）— この日の作業内容/進行中の両方で除外
    const inPendingInvoice = computeInPendingInvoice();
    // 後段の互換のために pendingSiteIds も同じ集合
    const pendingSiteIds = inPendingInvoice;

    // この日の作業内容（日報サマリー）— 未請求現場の日報はここから除外
    const workList = $('#day-work');
    workList.innerHTML = '';
    const todaysReports = State.cache.reports
      .filter(r => r.date === dk && !inPendingInvoice.has(r.siteId));
    if (todaysReports.length === 0) {
      workList.appendChild(el('div', { class: 'helper', textContent: 'この日の作業記録はまだありません' }));
    } else {
      todaysReports.forEach(r => {
        const row = buildWorkRow(r, dk);
        if (row) workList.appendChild(row);
      });
    }
    // 未請求現場で当日に作業した分の案内（クリックで請求タブへ）
    const hiddenForPending = State.cache.reports
      .filter(r => r.date === dk && inPendingInvoice.has(r.siteId));
    if (hiddenForPending.length > 0) {
      const hiddenSiteIds = new Set(hiddenForPending.map(r => r.siteId));
      workList.appendChild(el('div', {
        class: 'helper', style: 'margin-top:6px; padding:8px 10px; background:var(--yellow-bg); color:var(--yellow); border-radius:6px; cursor:pointer;',
        on: { click: () => switchView('invoices') }
      }, [ document.createTextNode(`📌 未請求現場の本日作業 ${hiddenSiteIds.size}件 は「請求」タブの未請求一覧で確認できます（タップ）`) ]));
    }

    // 現場一覧
    const list = $('#day-sites');
    list.innerHTML = '';

    // 当日報告のあった現場（未請求現場は表示しない）
    const reportSiteIds = new Set(State.cache.reports
      .filter(r => r.date === dk && !inPendingInvoice.has(r.siteId))
      .map(r => r.siteId));
    const activeSites = State.cache.sites.filter(s =>
      // 進行中（未請求でない）or 当日に既に日報がある現場のみ
      (s.status === 'active' && !pendingSiteIds.has(s.id)) || reportSiteIds.has(s.id)
    );
    // 最近使った順にソート
    activeSites.sort(recentOrder('site'));

    if (activeSites.length === 0) {
      list.appendChild(el('div', { class: 'empty', textContent: '進行中の現場はありません' }));
    } else {
      activeSites.forEach(s => {
        const contractor = State.cache.contractors.find(c => c.id === s.contractorId);
        const carp = getCarpenter(s.carpenterId);
        const hasReport = reportSiteIds.has(s.id);
        const recentTag = isRecent('site', s.id) ? el('span', { class: 'recent-tag', textContent: '最近' }) : null;
        const item = el('div', { class: 'list-item' }, [
          el('div', { style: 'flex:1; min-width: 0;' }, [
            el('div', { class: 'title' }, [ document.createTextNode(siteDisplayName(s)), recentTag ]),
            el('div', { class: 'sub', textContent: (contractor ? contractor.name : '') + (carp && s.name ? ' ・ 施主 ' + s.name : '') + (hasReport ? ' ・ 本日入力済' : '') })
          ]),
          el('div', { class: 'actions' }, [
            el('button', { class: 'btn sm', textContent: hasReport ? '編集' : '日報入力',
              on: { click: () => openDailyInput(s.id, dk) } })
          ])
        ]);
        list.appendChild(item);
      });
    }

    // 「他の現場を選択」ボタン
    list.appendChild(el('button', { class: 'btn outline block', style:'margin-top:8px;', textContent: '＋ 他の現場を選択',
      on: { click: () => pickSiteThenInput(dk) } }));
  }

  // ====================== コンパクトな部位サマリー（カレンダーセル内用） ======================
  // 例: "屋根30,壁50" / "ルーフ" / "床25,屋根30"
  function compactPartSummary(reports) {
    const tot = { yuka: 0, tsumakabe: 0, tsumaOn: false, yane: 0, kabe: 0, bouon: 0, bouonOn: false,
                  roofBoxes: 0, roofOn: false, sotoyane: 0, sotoOn: false, kaidan: 0, kaidanOn: false };
    reports.forEach(r => {
      const p = r.parts || {};
      tot.yuka += Number(p.yuka) || 0;
      if (p.tsumakabe?.on) { tot.tsumaOn = true; tot.tsumakabe += Number(p.tsumakabe.value) || 0; }
      tot.yane += Number(p.yane) || 0;
      tot.kabe += (Number(p.kabe1f) || 0) + (Number(p.kabe2f) || 0);
      if (p.bouon?.on) { tot.bouonOn = true; tot.bouon += Number(p.bouon.value) || 0; }
      if (p.roof?.on) { tot.roofOn = true; tot.roofBoxes += Number(p.roof.value) || 0; }
      if (p.sotoyane?.on) { tot.sotoOn = true; tot.sotoyane += Number(p.sotoyane.value) || 0; }
      if (p.kaidan?.on) { tot.kaidanOn = true; tot.kaidan += Number(p.kaidan.value) || 0; }
    });
    const segs = [];
    if (tot.yuka > 0)       segs.push(`床${tot.yuka}`);
    if (tot.tsumaOn)        segs.push(tot.tsumakabe > 0 ? `妻壁${tot.tsumakabe}` : '妻壁○');
    if (tot.yane > 0)       segs.push(`屋根${tot.yane}`);
    if (tot.kabe > 0)       segs.push(`壁${tot.kabe}`);
    if (tot.bouonOn)        segs.push(tot.bouon > 0 ? `防音${tot.bouon}` : '防音○');
    if (tot.roofOn)         segs.push(tot.roofBoxes > 0 ? `ルーフ${tot.roofBoxes}` : 'ルーフ○');
    if (tot.sotoOn)         segs.push(tot.sotoyane > 0 ? `外屋根${tot.sotoyane}` : '外屋根○');
    if (tot.kaidanOn)       segs.push(tot.kaidan > 0 ? `階段${tot.kaidan}` : '階段○');
    return segs.join(',');
  }

  // ====================== 作業内容サマリー ======================
  // 1日報 → 「現場名 / 工務店 / 部位 体数」の行
  // 例: 阿部様邸  壁35体  屋根20体
  function buildWorkRow(report, dateKey) {
    const site = State.cache.sites.find(s => s.id === report.siteId);
    if (!site) return null;
    const c = State.cache.contractors.find(x => x.id === site.contractorId);

    // 部位サマリーの構築
    const parts = report.parts || {};
    const segments = [];

    // 数値型: 「{label}{value}」（コロン・単位省略）
    // ○のみ: 「{label}:○」
    if (Number(parts.yuka) > 0) segments.push(`床${parts.yuka}`);
    if (parts.tsumakabe?.on) {
      segments.push(parts.tsumakabe.value > 0 ? `妻壁${parts.tsumakabe.value}` : '妻壁:○');
    }
    if (Number(parts.yane) > 0) segments.push(`屋根${parts.yane}`);
    // 壁: 1F+2F合算（内訳は補足扱い）
    const kabe = (Number(parts.kabe1f) || 0) + (Number(parts.kabe2f) || 0);
    if (kabe > 0) segments.push(`壁${kabe}`);
    if (parts.bouon?.on) {
      segments.push(parts.bouon.value > 0 ? `防音壁${parts.bouon.value}` : '防音壁:○');
    }
    if (parts.roof?.on) {
      segments.push(parts.roof.value > 0 ? `ルーフ${parts.roof.value}箱` : 'ルーフ:○');
    }
    if (parts.sotoyane?.on) {
      const v = parts.sotoyane.value || 0;
      const a = parts.sotoyane.amount || 0;
      if (v > 0 || a > 0) segments.push(`外屋根${v}${a > 0 ? '/' + a.toLocaleString() + '円' : ''}`);
      else segments.push('外屋根:○');
    }
    if (parts.kaidan?.on) {
      segments.push(parts.kaidan.value > 0 ? `階段${parts.kaidan.value}` : '階段:○');
    }
    // 坪数（補足情報として末尾に）
    const tsubo = Number(parts.tsubo) || 0;

    const row = el('div', { class: 'work-row',
      on: { click: () => openDailyInput(report.siteId, dateKey) }
    });
    row.appendChild(el('div', { class: 'work-icon', textContent: '🏗' }));
    const bodyEl = el('div', { class: 'work-body' });
    // 1行目: 表示名（大工さん優先）+ ウェブ更新バッジ
    const nameLine = el('div', { class: 'work-name' });
    nameLine.appendChild(document.createTextNode(siteDisplayName(site)));
    const ws = webStatusOf(site);
    if (ws !== 'unpublished') {
      nameLine.appendChild(el('span', { class: webStatusBadgeClass(ws), style: 'margin-left:6px; font-size:10px;', textContent: '📸 ' + webStatusLabel(ws) }));
    }
    bodyEl.appendChild(nameLine);
    // 2行目: 工務店名 + 施主名（大工がいる場合のみ施主名も表示）
    const carp = getCarpenter(site.carpenterId);
    const contractorLine = (c ? c.name : '') + ((carp && site.name) ? ' ・ 施主 ' + site.name : '');
    if (contractorLine) bodyEl.appendChild(el('div', { class: 'work-contractor', textContent: contractorLine }));
    // 3行目: 部位サマリー
    const partsEl = el('div', { class: 'work-parts' });
    if (segments.length === 0) {
      partsEl.appendChild(el('span', { class: 'empty', textContent: '材料の入力なし' }));
    } else {
      segments.forEach(s => partsEl.appendChild(el('span', { textContent: s })));
    }
    bodyEl.appendChild(partsEl);
    // メタ: 坪数 / 人数 / 備考
    const metaBits = [];
    if (tsubo > 0)         metaBits.push(`坪数${tsubo}坪`);
    if (report.workers)    metaBits.push(`${report.workers}人`);
    if (report.note)       metaBits.push(report.note);
    if (metaBits.length > 0) bodyEl.appendChild(el('div', { class: 'work-meta', textContent: metaBits.join(' ・ ') }));
    row.appendChild(bodyEl);
    row.appendChild(el('span', { class: 'chev', textContent: '›' }));
    return row;
  }

  // ====================== メモカード ======================
  function renderMemoCards(dk) {
    const list = $('#day-memo-list');
    if (!list) return;
    list.innerHTML = '';
    const notes = State.cache.dateNotes.filter(n => n.date === dk)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    if (notes.length === 0) return;
    notes.forEach(n => list.appendChild(buildMemoCard(n, dk)));
  }

  function buildMemoCard(note, currentDate) {
    const card = el('div', { class: 'memo-card' + (note.favorite ? ' fav' : '') });
    card.appendChild(el('div', { class: 'body', textContent: note.text || '(空メモ)' }));

    // 〈〉フレーズタグ
    const phrases = extractPhrases(note.text);
    if (phrases.length > 0) {
      const tags = el('div');
      phrases.forEach(p => tags.appendChild(el('span', { class: 'phrase-tag', textContent: `〈${p}〉` })));
      card.appendChild(tags);
    }

    const meta = el('div', { class: 'meta' });
    const time = note.updatedAt || note.createdAt || 0;
    const t = time ? new Date(time) : null;
    const timeStr = t ? `${t.getFullYear()}/${pad(t.getMonth()+1)}/${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}` : '';
    meta.appendChild(el('span', { textContent: timeStr }));

    const actions = el('div', { class: 'actions' });
    // ハート
    actions.appendChild(el('button', {
      class: 'icon-btn heart' + (note.favorite ? ' on' : ''),
      textContent: note.favorite ? '♥' : '♡',
      title: 'お気に入り',
      on: { click: async () => {
        const next = { ...note, favorite: !note.favorite, updatedAt: Date.now() };
        await updateWithUndo('dateNotes', next, next.favorite ? `お気に入り追加: ${currentDate}` : `お気に入り解除: ${currentDate}`);
        await refreshCache();
        renderMemoCards(currentDate);
        renderCalendar();
        toast(next.favorite ? 'お気に入りに追加 ♥' : 'お気に入り解除');
      }}
    }));
    // 編集
    actions.appendChild(el('button', {
      class: 'icon-btn edit', textContent: '✏️', title: '編集',
      on: { click: () => openEditMemo(note, currentDate) }
    }));
    // 削除
    actions.appendChild(el('button', {
      class: 'icon-btn del', textContent: '🗑', title: '削除',
      on: { click: async () => {
        if (!confirm('このメモを削除しますか？')) return;
        await deleteWithUndo('dateNotes', note.id, `メモ削除: ${currentDate}`);
        await refreshCache();
        renderMemoCards(currentDate);
        renderCalendar();
        renderMemoHints(currentDate);
        toast('削除しました');
      }}
    }));
    meta.appendChild(actions);
    card.appendChild(meta);
    return card;
  }

  function openEditMemo(note, currentDate) {
    const body = el('div', {}, [
      el('h2', { textContent: 'メモを編集' }),
      el('label', { textContent: '本文' }),
      el('textarea', { class: 'textarea', id: 'edm-text', value: note.text || '',
        on: { input: (e) => autoCalc(e.target) } }),
      el('div', { style: 'display: flex; align-items: center; gap: 8px; margin-top:8px;' }, [
        (() => {
          const btn = el('button', {
            class: 'heart-btn' + (note.favorite ? ' on' : ''),
            textContent: note.favorite ? '♥' : '♡',
            id: 'edm-heart',
            on: { click: () => {
              const cur = btn.classList.contains('on');
              btn.classList.toggle('on', !cur);
              btn.textContent = !cur ? '♥' : '♡';
            }}
          });
          return btn;
        })(),
        el('span', { class: 'helper', style: 'margin: 0;', textContent: 'お気に入り' })
      ]),
      el('div', { style: 'height: 12px;' }),
      el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn ghost', textContent: 'キャンセル', on: { click: closeModal } }),
        el('button', { class: 'btn', textContent: '更新', on: { click: async () => {
          const text = $('#edm-text').value.trim();
          const fav = $('#edm-heart').classList.contains('on');
          const next = { ...note, text, favorite: fav, updatedAt: Date.now() };
          await updateWithUndo('dateNotes', next, `メモ更新: ${currentDate}`);
          await refreshCache();
          closeModal();
          renderMemoCards(currentDate);
          renderCalendar();
          renderMemoHints(currentDate);
          toast('更新しました');
        }}})
      ])
    ]);
    openModal(body);
  }

  // ====================== メモ内の自動計算 ======================
  // 「数式=」を入力した瞬間、= の直後に計算結果を挿入する
  // 対応: + － × ÷ （半角/全角、* / も可）
  function autoCalc(inputEl) {
    if (!inputEl) return false;
    const text = inputEl.value;
    const pos = inputEl.selectionStart;
    if (pos == null) return false;
    const before = text.slice(0, pos);
    // 数式 = がカーソル直前で終わっているか
    const m = before.match(/(\d+(?:[.．]\d+)?)\s*([+＋\-－×÷*＊/／])\s*(\d+(?:[.．]\d+)?)\s*[=＝]$/);
    if (!m) return false;
    const after = text.slice(pos);
    // 既に直後に数字（結果）がある場合は二重計算しない
    if (/^\s*-?\d/.test(after)) return false;

    const a = parseFloat(m[1].replace('．', '.'));
    const b = parseFloat(m[3].replace('．', '.'));
    const op = m[2];
    let result;
    if (op === '+' || op === '＋')                      result = a + b;
    else if (op === '-' || op === '－')                 result = a - b;
    else if (op === '×' || op === '*' || op === '＊')   result = a * b;
    else if (op === '÷' || op === '/' || op === '／') {
      if (b === 0) return false;                         // ゼロ除算は計算しない
      result = a / b;
    } else return false;
    if (!isFinite(result)) return false;
    // 浮動小数点誤差を丸める
    result = Math.round(result * 1e6) / 1e6;

    const resStr = String(result);
    inputEl.value = before + resStr + after;
    const newPos = before.length + resStr.length;
    try { inputEl.setSelectionRange(newPos, newPos); } catch (e) {}
    return true;
  }

  // ====================== 〈〉ヒント表示 ======================
  function renderMemoHints(currentDate) {
    const hints = $('#day-memo-hints');
    if (!hints) return;
    hints.innerHTML = '';
    const input = $('#day-memo');
    const text = input ? input.value : '';
    const phrases = extractPhrases(text);
    if (phrases.length === 0) return;
    const idx = phraseIndex();
    phrases.forEach(p => {
      const dates = (idx.get(p) || []).filter(d => d !== currentDate);
      const hint = el('div', { class: 'phrase-hint' });
      hint.appendChild(el('span', { class: 'phrase', textContent: `〈${p}〉` }));
      if (dates.length === 0) {
        hint.appendChild(el('span', { class: 'empty-note', textContent: '初めての記録です' }));
      } else {
        const datesEl = el('span', { class: 'dates' });
        datesEl.appendChild(document.createTextNode('前回: '));
        dates.slice().reverse().slice(0, 6).forEach(d => {
          const a = el('a', { href: '#', class: 'date-link', textContent: d,
            on: { click: (e) => { e.preventDefault(); selectDate(d); renderCalendar(); } }
          });
          datesEl.appendChild(a);
        });
        if (dates.length > 6) datesEl.appendChild(document.createTextNode(`他${dates.length - 6}件`));
        hint.appendChild(datesEl);
      }
      hints.appendChild(hint);
    });
  }

  // ====================== 見積もり依頼 ======================
  function fmtYen(n) {
    const v = Number(n) || 0;
    return '¥' + v.toLocaleString();
  }

  function renderEstimates() {
    const searchEl = $('#estimate-search');
    const term = (searchEl ? searchEl.value : '').trim().toLowerCase();
    const matchTerm = (e) => {
      if (!term) return true;
      return (e.contractorName || '').toLowerCase().includes(term);
    };

    const all = State.cache.estimates.filter(matchTerm);
    const pending = all.filter(e => e.status === 'pending')
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    const history = all.filter(e => e.status !== 'pending')
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    // 未定一覧
    const pEl = $('#estimates-pending');
    pEl.innerHTML = '';
    if (pending.length === 0) {
      pEl.appendChild(el('div', { class: 'empty', textContent: term ? '該当する見積もりはありません' : '未定の見積もり依頼はありません' }));
    } else {
      pending.forEach(e => pEl.appendChild(buildEstimateCard(e, false)));
    }

    // 履歴
    const hEl = $('#estimates-history');
    hEl.innerHTML = '';
    if (history.length === 0) {
      hEl.appendChild(el('div', { class: 'empty', textContent: term ? '該当する履歴はありません' : '見積もり履歴はまだありません' }));
    } else {
      history.forEach(e => hEl.appendChild(buildEstimateCard(e, true)));
    }
  }

  function buildEstimateCard(e, isHistory) {
    const card = el('div', { class: 'estimate-card' +
      (e.status === 'accepted' ? ' accepted' : e.status === 'rejected' ? ' rejected' : '') });

    // ヘッダー: 日付 + 工務店名 + 状態バッジ
    const head = el('div', { class: 'est-head' });
    head.appendChild(el('span', { class: 'est-date', textContent: e.date || '日付未定' }));
    head.appendChild(el('span', { class: 'est-contractor', textContent: e.contractorName || '工務店未設定' }));
    if (e.status === 'accepted')      head.appendChild(el('span', { class: 'badge green', textContent: '○ 採用' }));
    else if (e.status === 'rejected') head.appendChild(el('span', { class: 'badge', textContent: '× 見送り' }));
    else                               head.appendChild(el('span', { class: 'badge yellow', textContent: '未定' }));
    card.appendChild(head);

    // 本文: 現場名 / 坪数 / 金額
    card.appendChild(el('div', { class: 'est-site', textContent: e.siteName || '(現場名なし)' }));
    const info = el('div', { class: 'est-info' });
    info.appendChild(el('span', { textContent: `坪数 ${e.tsubo ? e.tsubo + '坪' : '—'}` }));
    info.appendChild(el('span', { class: 'est-amount', textContent: `見積 ${fmtYen(e.amount)}` }));
    card.appendChild(info);

    // アクション
    const actions = el('div', { class: 'est-actions' });
    if (!isHistory) {
      // 未定: ○/× ＋ 編集
      actions.appendChild(el('button', { class: 'btn sm success', textContent: '○ 採用（工務店一覧へ）',
        on: { click: () => acceptEstimate(e) } }));
      actions.appendChild(el('button', { class: 'btn sm', style: 'background:var(--gray-500);', textContent: '× 見送り',
        on: { click: () => rejectEstimate(e) } }));
      actions.appendChild(el('button', { class: 'btn sm ghost', textContent: '編集',
        on: { click: () => openEstimateForm(e) } }));
    } else {
      // 履歴: 戻す / 編集
      if (e.status === 'accepted') {
        const c = State.cache.contractors.find(x => x.id === e.contractorId)
               || State.cache.contractors.find(x => x.name === e.contractorName);
        if (c) {
          actions.appendChild(el('button', { class: 'btn sm ghost', textContent: '工務店を見る',
            on: { click: () => openContractorHistory(c.id) } }));
        }
      }
      actions.appendChild(el('button', { class: 'btn sm ghost', textContent: '未定に戻す',
        on: { click: () => revertEstimate(e) } }));
      actions.appendChild(el('button', { class: 'btn sm ghost', textContent: '編集',
        on: { click: () => openEstimateForm(e) } }));
    }
    card.appendChild(actions);
    return card;
  }

  // 見積もりの工務店が工務店一覧に無ければ追加する（Undo対応）
  async function ensureContractorListed(name, contractorId) {
    if (!name) return null;
    if (contractorId && State.cache.contractors.find(c => c.id === contractorId)) return contractorId;
    const found = State.cache.contractors.find(c => c.name === name);
    if (found) return found.id;
    // 新規作成
    const id = await createWithUndo('contractors', (v) => DB.contractors.create(v),
      { name, phone: '', note: '見積もりから追加', createdAt: Date.now() },
      `工務店追加: ${name}`);
    touchRecent('contractor', id);
    toast(`工務店「${name}」を工務店一覧に追加しました`, 2600);
    return id;
  }

  // ○採用: 工務店を工務店一覧へ追加し、見積を accepted に
  async function acceptEstimate(estimate) {
    if (!confirm(`「${estimate.contractorName || '(工務店名なし)'}」を採用し、工務店一覧に追加しますか？`)) return;
    await updateWithUndo('estimates',
      { ...estimate, status: 'accepted', updatedAt: Date.now() },
      `見積採用: ${estimate.contractorName || estimate.siteName}`);
    await refreshCache();
    const cid = await ensureContractorListed(estimate.contractorName, estimate.contractorId);
    if (cid && cid !== estimate.contractorId) {
      // 見積に工務店IDを紐付け
      await DB.raw.put('estimates', { ...estimate, status: 'accepted', contractorId: cid, updatedAt: Date.now() });
    }
    await refreshCache();
    renderEstimates(); renderContractors();
    toast('採用しました');
  }

  // ×見送り: 見積を rejected に（履歴に保存・削除しない）
  async function rejectEstimate(estimate) {
    if (!confirm(`「${estimate.siteName}」を見送りにしますか？（見積もり履歴に保存されます）`)) return;
    await updateWithUndo('estimates',
      { ...estimate, status: 'rejected', updatedAt: Date.now() },
      `見積見送り: ${estimate.siteName}`);
    await refreshCache();
    renderEstimates();
    toast('見送りとして履歴に保存しました');
  }

  // 未定に戻す
  async function revertEstimate(estimate) {
    if (estimate.status === 'accepted') {
      if (!confirm('未定に戻します。採用時に工務店一覧へ追加した工務店はそのまま残ります。よろしいですか？')) return;
    }
    await updateWithUndo('estimates',
      { ...estimate, status: 'pending', updatedAt: Date.now() },
      `見積を未定に戻す: ${estimate.siteName}`);
    await refreshCache();
    renderEstimates();
    toast('未定に戻しました');
  }

  function openEstimateForm(estimate = null) {
    const isEdit = !!estimate;
    const contractors = [...State.cache.contractors].sort(recentOrder('contractor'));
    let statusState = estimate?.status || 'pending';  // 'pending' | 'accepted' | 'rejected'

    const renderStatusButtons = (container) => {
      container.innerHTML = '';
      const opts = [
        { v: 'pending',  label: '未定', cls: 'ghost' },
        { v: 'accepted', label: '○',   cls: 'success' },
        { v: 'rejected', label: '×',   cls: '' }
      ];
      opts.forEach(o => {
        const active = statusState === o.v;
        container.appendChild(el('button', {
          class: 'btn ' + (active ? o.cls || '' : 'ghost'),
          style: o.v === 'rejected' && active ? 'background:var(--gray-500);' : '',
          textContent: o.label,
          on: { click: () => { statusState = o.v; renderStatusButtons(container); } }
        }));
      });
    };
    const statusRow = el('div', { class: 'btn-row' });
    renderStatusButtons(statusRow);

    const body = el('div', {}, [
      el('h2', { textContent: isEdit ? '見積もりを編集' : '新規見積もり依頼' }),
      el('label', { textContent: '日付' }),
      el('input', { class: 'input', id: 'ef-date', type: 'date', value: estimate?.date || DB.today() }),
      el('label', { textContent: '工務店名' }),
      el('input', { class: 'input', id: 'ef-contractor', value: estimate?.contractorName || '',
        placeholder: '工務店名（入力または選択）', list: 'ef-contractor-list' }),
      (() => {
        const dl = el('datalist', { id: 'ef-contractor-list' });
        contractors.forEach(c => dl.appendChild(el('option', { value: c.name })));
        return dl;
      })(),
      el('label', { textContent: '現場名（任意）' }),
      el('input', { class: 'input', id: 'ef-site', value: estimate?.siteName || '', placeholder: '例: 〇〇様邸' }),
      el('div', { class: 'row' }, [
        el('div', {}, [
          el('label', { textContent: '坪数' }),
          el('input', { class: 'input', id: 'ef-tsubo', type: 'number', inputmode: 'numeric', min: '0', value: estimate?.tsubo || '' })
        ]),
        el('div', {}, [
          el('label', { textContent: '見積金額（円）' }),
          el('input', { class: 'input', id: 'ef-amount', type: 'number', inputmode: 'numeric', min: '0', value: estimate?.amount || '' })
        ])
      ]),
      el('label', { textContent: '施工決定' }),
      statusRow,
      el('div', { class: 'helper', textContent: '○：工務店一覧へ追加 ／ ×：見積もり履歴へ保存 ／ 未定：依頼一覧に表示' }),
      el('div', { style: 'height: 12px;' }),
      el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn ghost', textContent: 'キャンセル', on: { click: closeModal } }),
        el('button', { class: 'btn', textContent: '保存', on: { click: async () => {
          const date = $('#ef-date').value;
          const cname = $('#ef-contractor').value.trim();
          const sname = $('#ef-site').value.trim();
          const tsubo = Number($('#ef-tsubo').value) || 0;
          const amount = Number($('#ef-amount').value) || 0;
          if (!cname && !sname) { alert('工務店名または現場名を入力してください'); return; }
          const matched = State.cache.contractors.find(c => c.name === cname);
          const data = {
            date, contractorName: cname, contractorId: matched ? matched.id : (estimate?.contractorId || null),
            siteName: sname, tsubo, amount, status: statusState
          };
          let savedEstimate;
          if (isEdit) {
            savedEstimate = { ...estimate, ...data, updatedAt: Date.now() };
            await updateWithUndo('estimates', savedEstimate, `見積更新: ${cname || sname}`);
          } else {
            const id = await createWithUndo('estimates', (v) => DB.estimates.create(v),
              { ...data, createdAt: Date.now(), updatedAt: Date.now() },
              `見積追加: ${cname || sname}`);
            savedEstimate = { ...data, id };
          }
          await refreshCache();
          // ○採用なら工務店一覧へ追加
          if (statusState === 'accepted') {
            await ensureContractorListed(cname, data.contractorId);
            await refreshCache();
          }
          closeModal();
          renderEstimates(); renderContractors();
          const msg = statusState === 'accepted' ? '○採用として保存しました'
                    : statusState === 'rejected' ? '×見送りとして履歴に保存しました'
                    : (isEdit ? '更新しました' : '見積もり依頼を追加しました');
          toast(msg);
        }}})
      ]),
      isEdit ? el('div', {}, [
        el('div', { style: 'height: 16px;' }),
        el('button', { class: 'btn danger block sm', textContent: 'この見積もりを削除', on: { click: async () => {
          if (!confirm('完全に削除します（履歴からも消えます）。よろしいですか？')) return;
          await deleteWithUndo('estimates', estimate.id, `見積削除: ${estimate.siteName}`);
          await refreshCache();
          closeModal();
          renderEstimates();
          toast('削除しました');
        }}})
      ]) : null
    ]);
    openModal(body);
  }

  // ====================== お気に入り画面 ======================
  function renderFavorites() {
    // 検索中なら全データ検索結果を表示、未検索ならお気に入り一覧
    const searchEl = $('#favorite-search');
    const term = (searchEl ? searchEl.value : '').trim();
    const resultsEl = $('#favorite-results');
    const normalEl = $('#favorite-normal');
    if (term) {
      if (resultsEl) resultsEl.classList.remove('hidden');
      if (normalEl)  normalEl.classList.add('hidden');
      renderFavoriteSearch(term);
      return;
    }
    if (resultsEl) resultsEl.classList.add('hidden');
    if (normalEl)  normalEl.classList.remove('hidden');

    // ハートしたメモ
    const notes = $('#fav-notes');
    notes.innerHTML = '';
    const favs = State.cache.dateNotes.filter(n => n.favorite);
    if (favs.length === 0) {
      notes.appendChild(el('div', { class: 'empty', textContent: 'ハートしたメモはまだありません。カレンダーで♡をタップしてください。' }));
    } else {
      favs.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
      favs.forEach(n => {
        notes.appendChild(el('div', { class: 'list-item' }, [
          el('div', { style: 'flex:1; min-width:0;' }, [
            el('div', { class: 'title' }, [
              document.createTextNode(fmtDateJP(n.date)),
              el('span', { textContent: ' ♥', style: 'color: var(--red); margin-left: 4px;' })
            ]),
            el('div', { class: 'sub', textContent: n.text || '(空)' })
          ]),
          el('div', { class: 'actions' }, [
            el('button', { class: 'btn sm ghost', textContent: '日付へ',
              on: { click: () => { switchView('calendar'); setTimeout(() => { selectDate(n.date); renderCalendar(); }, 50); } } })
          ])
        ]));
      });
    }

    // 〈〉キーワード履歴
    const phrasesEl = $('#fav-phrases');
    phrasesEl.innerHTML = '';
    const idx = phraseIndex();
    if (idx.size === 0) {
      phrasesEl.appendChild(el('div', { class: 'empty', textContent: 'メモに〈定期総会〉のように〈〉で囲んだ言葉を書くと、ここに集まります。' }));
      return;
    }
    const sorted = [...idx.entries()].sort((a, b) => {
      if (b[1].length !== a[1].length) return b[1].length - a[1].length;
      return (b[1][b[1].length-1] || '').localeCompare(a[1][a[1].length-1] || '');
    });
    sorted.forEach(([phrase, dates]) => {
      const item = el('div', { class: 'list-item' }, [
        el('div', { style: 'flex:1; min-width:0;' }, [
          el('div', { class: 'title', textContent: `〈${phrase}〉` }),
          el('div', { class: 'sub' }, (() => {
            const children = [ document.createTextNode(`${dates.length}件: `) ];
            dates.slice().reverse().slice(0, 8).forEach((d) => {
              children.push(el('a', { href: '#', class: 'date-link', textContent: d,
                style: 'color: var(--blue-dark); text-decoration: underline; margin-right: 6px;',
                on: { click: (e) => { e.preventDefault(); switchView('calendar'); setTimeout(() => { selectDate(d); renderCalendar(); }, 50); } }
              }));
            });
            if (dates.length > 8) children.push(document.createTextNode(`他${dates.length - 8}件`));
            return children;
          })())
        ])
      ]);
      phrasesEl.appendChild(item);
    });
  }

  // 全データからメモを検索して結果を表示
  function renderFavoriteSearch(term) {
    const wrap = $('#favorite-results');
    if (!wrap) return;
    wrap.innerHTML = '';
    const lc = term.toLowerCase();
    const hit = (s) => s && s.toLowerCase().includes(lc);
    const results = [];

    // 1) 日付メモ（dateNotes）
    State.cache.dateNotes.forEach(n => {
      if (hit(n.text)) {
        results.push({ kind: 'memo', date: n.date, siteName: '', contractorName: '',
          text: n.text, sortKey: n.date || '' });
      }
    });
    // 2) 日報の備考（note）
    State.cache.reports.forEach(r => {
      if (hit(r.note)) {
        const site = State.cache.sites.find(s => s.id === r.siteId);
        const c = site ? State.cache.contractors.find(x => x.id === site.contractorId) : null;
        results.push({ kind: 'report', date: r.date, siteId: r.siteId,
          siteName: site?.name || '', contractorName: c?.name || '',
          text: r.note, sortKey: r.date || '' });
      }
    });
    // 3) 現場メモ（sites.memo）
    State.cache.sites.forEach(s => {
      if (hit(s.memo)) {
        const c = State.cache.contractors.find(x => x.id === s.contractorId);
        results.push({ kind: 'site', siteId: s.id, date: '',
          siteName: s.name || '', contractorName: c?.name || '',
          text: s.memo, sortKey: '' });
      }
    });
    // 4) 材料搬入メモ（deliveries.memo）
    State.cache.deliveries.forEach(d => {
      if (hit(d.memo)) {
        results.push({ kind: 'delivery', date: d.date, siteName: '', contractorName: '',
          text: `材料搬入 +${d.amount}体 ／ ${d.memo}`, sortKey: d.date || '' });
      }
    });

    // 日付の新しい順（日付なしは末尾）
    results.sort((a, b) => (b.sortKey || '').localeCompare(a.sortKey || ''));

    wrap.appendChild(el('div', { class: 'helper', style: 'margin: 8px 0;',
      textContent: `「${term}」の検索結果：${results.length}件` }));

    if (results.length === 0) {
      wrap.appendChild(el('div', { class: 'empty', textContent: 'メモに一致するデータが見つかりませんでした' }));
      return;
    }

    results.forEach(r => {
      const meta = [];
      if (r.date)            meta.push(r.date);
      if (r.siteName)        meta.push('🏗 ' + r.siteName);
      if (r.contractorName)  meta.push('🏢 ' + r.contractorName);
      const kindLabel = { memo: 'メモ', report: '日報備考', site: '現場メモ', delivery: '材料搬入' }[r.kind] || '';

      const item = el('div', { class: 'list-item', on: { click: () => {
        if (r.kind === 'site') {
          switchView('sites');
          setTimeout(() => openSiteDetail(r.siteId), 60);
        } else {
          // 日付ベース → カレンダーでその日を選択
          switchView('calendar');
          setTimeout(() => { if (r.date) { selectDate(r.date); renderCalendar(); } }, 60);
        }
      }}}, [
        el('div', { style: 'flex:1; min-width:0;' }, [
          el('div', { class: 'title' }, [
            el('span', { class: 'badge blue', style: 'margin-right:6px;', textContent: kindLabel }),
            document.createTextNode(meta.join(' ・ ') || '（日付・現場なし）')
          ]),
          el('div', { class: 'sub', style: 'white-space:normal;', textContent: r.text || '' })
        ]),
        el('div', { class: 'actions' }, [ el('span', { textContent: '›', style: 'font-size:20px; color:#999;' }) ])
      ]);
      wrap.appendChild(item);
    });
  }

  // ====================== 現場追加（→日報入力へ） ======================
  function openScheduleForm(date) {
    // フォーム状態（既存リスト or 新規現場作成）
    const form = {
      siteMode: 'pick',          // 'pick' | 'new'
      newSite: {
        name: '',
        address: '',
        memo: '',
        contractorMode: 'pick',  // 'pick' | 'new'
        pickedContractorId: '',
        newContractor: { name: '', phone: '' }
      }
    };

    const root = el('div', {});

    const render = () => {
      // 現在のDOM値を読み戻し（再描画前に保存）
      const nsName = root.querySelector('#nsf-name');
      const nsAddr = root.querySelector('#nsf-address');
      const nsMemo = root.querySelector('#nsf-memo');
      if (nsName) form.newSite.name    = nsName.value;
      if (nsAddr) form.newSite.address = nsAddr.value;
      if (nsMemo) form.newSite.memo    = nsMemo.value;
      const ncName = root.querySelector('#ncf-name');
      const ncPhone = root.querySelector('#ncf-phone');
      if (ncName)  form.newSite.newContractor.name  = ncName.value;
      if (ncPhone) form.newSite.newContractor.phone = ncPhone.value;

      root.innerHTML = '';
      const active = State.cache.sites.filter(s => s.status === 'active').sort(recentOrder('site'));
      const contractors = [...State.cache.contractors].sort(recentOrder('contractor'));

      root.appendChild(el('h2', { textContent: `現場を追加：${fmtDateJP(date)}` }));

      if (form.siteMode === 'pick') {
        // 既存現場の一覧（タップで日報入力へ）
        root.appendChild(el('label', { textContent: '現場名' }));
        root.appendChild(el('div', { class: 'helper', style: 'margin-bottom:6px;', textContent: '現場をタップして日報入力へ進みます' }));

        if (active.length === 0) {
          root.appendChild(el('div', { class: 'empty', textContent: '進行中の現場はまだありません。下のボタンから新規作成してください。' }));
        } else {
          active.forEach(s => {
            const c = State.cache.contractors.find(c => c.id === s.contractorId);
            const recentTag = isRecent('site', s.id) ? el('span', { class: 'recent-tag', textContent: '最近' }) : null;
            root.appendChild(el('div', { class: 'list-item', on: { click: () => {
              touchRecent('site', s.id);
              if (s.contractorId) touchRecent('contractor', s.contractorId);
              closeModal();
              openDailyInput(s.id, date);
            }}}, [
              el('div', { style: 'flex:1; min-width: 0;' }, [
                el('div', { class: 'title' }, [ document.createTextNode(siteDisplayName(s)), recentTag ]),
                el('div', { class: 'sub', textContent: (c ? c.name : '') + (getCarpenter(s.carpenterId) && s.name ? ' ・ 施主 ' + s.name : '') })
              ]),
              el('div', { class: 'actions' }, [ el('span', { textContent: '›', style: 'font-size:20px; color:#999;' }) ])
            ]));
          });
        }

        root.appendChild(el('div', { style: 'height: 6px;' }));
        root.appendChild(el('button', { class: 'btn outline block', textContent: '＋ 新規現場を作成…',
          on: { click: () => { form.siteMode = 'new'; render(); } } }));
        root.appendChild(el('div', { style: 'height: 8px;' }));
        root.appendChild(el('button', { class: 'btn ghost block sm', textContent: 'キャンセル', on: { click: closeModal } }));

      } else if (form.siteMode === 'new') {
        // 新規現場フォーム（インライン）
        const inline = el('div', { class: 'card', style: 'background: var(--blue-soft); border-left: 3px solid var(--blue);' });
        inline.appendChild(el('div', { class: 'section-title', style: 'margin-top:0;', textContent: '新規現場' }));

        inline.appendChild(el('label', { textContent: '現場名' }));
        inline.appendChild(el('input', { class: 'input', id: 'nsf-name', value: form.newSite.name, placeholder: '例: 〇〇様邸' }));

        // 工務店 (pick / new)
        inline.appendChild(el('label', { textContent: '工務店' }));
        const csel = el('select', { class: 'select', id: 'nsf-contractor' });
        csel.appendChild(el('option', { value: '', textContent: '— 選択 —' }));
        contractors.forEach(c => csel.appendChild(el('option', { value: String(c.id), textContent: c.name })));
        csel.appendChild(el('option', { value: '__new__', textContent: '＋ 新規工務店を作成…' }));
        csel.value = form.newSite.contractorMode === 'new' ? '__new__' : (form.newSite.pickedContractorId || '');
        csel.addEventListener('change', () => {
          const v = csel.value;
          if (v === '__new__') form.newSite.contractorMode = 'new';
          else { form.newSite.contractorMode = 'pick'; form.newSite.pickedContractorId = v; }
          render();
        });
        inline.appendChild(csel);

        // 新規工務店フォーム
        if (form.newSite.contractorMode === 'new') {
          const cinline = el('div', { class: 'card', style: 'margin-top:8px; background: #FFFCEF; border-left: 3px solid #C28800;' });
          cinline.appendChild(el('div', { class: 'section-title', style: 'margin-top:0;', textContent: '新規工務店' }));
          cinline.appendChild(el('label', { textContent: '工務店名' }));
          cinline.appendChild(el('input', { class: 'input', id: 'ncf-name', value: form.newSite.newContractor.name, placeholder: '例: 〇〇工務店' }));
          cinline.appendChild(el('label', { textContent: '電話番号（任意）' }));
          cinline.appendChild(el('input', { class: 'input', id: 'ncf-phone', value: form.newSite.newContractor.phone, type: 'tel' }));
          inline.appendChild(cinline);
        }

        inline.appendChild(el('label', { textContent: '住所（任意）' }));
        inline.appendChild(el('input', { class: 'input', id: 'nsf-address', value: form.newSite.address }));
        inline.appendChild(el('label', { textContent: '現場メモ（任意）' }));
        inline.appendChild(el('textarea', { class: 'textarea', id: 'nsf-memo', value: form.newSite.memo, placeholder: '《特記事項》など' }));

        root.appendChild(inline);

        root.appendChild(el('div', { style: 'height: 12px;' }));
        root.appendChild(el('div', { class: 'btn-row' }, [
          el('button', { class: 'btn ghost', textContent: '← 戻る', on: { click: () => { form.siteMode = 'pick'; render(); } } }),
          el('button', { class: 'btn', textContent: '作成して日報入力へ →', on: { click: onCreate } })
        ]));
      }
    };

    const onCreate = async () => {
      // 最新DOM値を取り込み
      if (root.querySelector('#nsf-name'))    form.newSite.name    = root.querySelector('#nsf-name').value.trim();
      if (root.querySelector('#nsf-address')) form.newSite.address = root.querySelector('#nsf-address').value.trim();
      if (root.querySelector('#nsf-memo'))    form.newSite.memo    = root.querySelector('#nsf-memo').value.trim();
      if (root.querySelector('#ncf-name'))    form.newSite.newContractor.name  = root.querySelector('#ncf-name').value.trim();
      if (root.querySelector('#ncf-phone'))   form.newSite.newContractor.phone = root.querySelector('#ncf-phone').value.trim();

      try {
        if (!form.newSite.name) { alert('現場名を入力してください'); return; }
        let contractorId = null;
        const createdLabels = [];
        if (form.newSite.contractorMode === 'new') {
          if (!form.newSite.newContractor.name) { alert('新規工務店名を入力してください'); return; }
          contractorId = await createWithUndo('contractors',
            (v) => DB.contractors.create(v),
            { name: form.newSite.newContractor.name, phone: form.newSite.newContractor.phone, note: '', createdAt: Date.now() },
            `工務店追加: ${form.newSite.newContractor.name}`);
          touchRecent('contractor', contractorId);
          createdLabels.push(`工務店「${form.newSite.newContractor.name}」`);
        } else {
          if (!form.newSite.pickedContractorId) { alert('工務店を選択してください'); return; }
          contractorId = Number(form.newSite.pickedContractorId);
        }
        const sid = await createWithUndo('sites',
          (v) => DB.sites.create(v),
          { name: form.newSite.name, contractorId, address: form.newSite.address, memo: form.newSite.memo,
            status: 'active', hasKabe1f: false, completedAt: null, createdAt: Date.now() },
          `現場追加: ${form.newSite.name}`);
        touchRecent('site', sid);
        touchRecent('contractor', contractorId);
        createdLabels.push(`現場「${form.newSite.name}」`);

        await refreshCache();
        closeModal();
        renderCalendar(); renderSites(); renderContractors();
        if (createdLabels.length) toast(`${createdLabels.join('・')} を作成しました`, 2400);
        // 日報入力画面へ
        openDailyInput(sid, date);
      } catch (e) {
        console.error(e);
        alert('作成に失敗しました: ' + (e.message || e));
      }
    };

    render();
    openModal(root);
  }

  // ====================== 現場登録 ======================
  async function renderSites() {
    // 未請求一覧に出ている現場（壁1F入力済かつactive）は「進行中」からは外す
    const pendingSiteIds = computeInPendingInvoice();
    const active = State.cache.sites
      .filter(s => s.status === 'active' && !pendingSiteIds.has(s.id))
      .sort(recentOrder('site'));
    const pendingCount = pendingSiteIds.size;
    const done = State.cache.sites.filter(s => s.status !== 'active')
      .sort((a, b) => (b.completedAt || 0) - (a.completedAt || 0));

    // 📸 ウェブ掲載候補セクション（先頭）
    renderWebCandidatesSection();

    const renderList = (container, sites) => {
      container.innerHTML = '';
      if (sites.length === 0) {
        container.appendChild(el('div', { class: 'empty', textContent: '現場はありません' }));
        return;
      }
      sites.forEach(s => {
        const c = State.cache.contractors.find(c => c.id === s.contractorId);
        const totals = computeSiteTotals(s.id);
        const badge =
          s.status === 'active'   ? el('span', { class: 'badge blue',  textContent: '進行中' }) :
          s.status === 'completed'? el('span', { class: 'badge green', textContent: '施工完了' }) :
          s.status === 'invoiced' ? el('span', { class: 'badge green', textContent: '請求済' }) : null;
        const recentTag = isRecent('site', s.id) ? el('span', { class: 'recent-tag', textContent: '最近' }) : null;
        const ws = webStatusOf(s);
        const webBadge = el('span', { class: webStatusBadgeClass(ws), textContent: '📸 ' + webStatusLabel(ws) });
        const carp = getCarpenter(s.carpenterId);
        const item = el('div', { class: 'list-item' }, [
          el('div', { style: 'flex:1; min-width: 0;' }, [
            el('div', { class: 'title' }, [ document.createTextNode(siteDisplayName(s)), recentTag ]),
            el('div', { class: 'sub' }, [
              (c ? c.name : '工務店未設定') + (carp && s.name ? ' ・ 施主 ' + s.name : ''),
              ' ・ 合計 ',
              el('strong', { textContent: `${totals.totalMaterial}体` })
            ]),
            el('div', { style: 'margin-top:4px; display: flex; gap: 4px; flex-wrap: wrap;' }, [ webBadge ])
          ]),
          el('div', { class: 'actions' }, [
            badge,
            el('button', { class: 'btn sm ghost', textContent: '詳細',
              on: { click: () => openSiteDetail(s.id) } })
          ])
        ]);
        container.appendChild(item);
      });
    };
    renderList($('#sites-active'), active);
    // 未請求一覧に移った現場の案内（リンクで請求タブへ）
    if (pendingCount > 0) {
      const note = el('div', { class: 'helper', style: 'margin: 6px 2px 0; padding: 8px 10px; background: var(--yellow-bg); color: var(--yellow); border-radius: 6px; cursor: pointer;',
        on: { click: () => switchView('invoices') } },
        [ document.createTextNode(`📌 壁1F入力済の現場 ${pendingCount}件 は「請求」タブの未請求一覧へ移動しました（タップで開く）`) ]);
      $('#sites-active').appendChild(note);
    }
    renderList($('#sites-done'), done);
  }

  // 📸 ウェブ掲載候補セクション
  function renderWebCandidatesSection() {
    const wrap = $('#web-candidates-section');
    if (!wrap) return;
    wrap.innerHTML = '';
    const candidates = State.cache.sites
      .filter(s => webStatusOf(s) === 'candidate')
      .sort((a, b) => (b.webStatusUpdatedAt || 0) - (a.webStatusUpdatedAt || 0));
    if (candidates.length === 0) return;
    const card = el('div', { class: 'web-candidate-card' });
    card.appendChild(el('div', { class: 'head' }, [
      el('span', { textContent: '📸 ウェブ掲載候補' }),
      el('span', { class: 'count', textContent: String(candidates.length) + '件' }),
    ]));
    candidates.forEach(s => {
      const c = State.cache.contractors.find(c => c.id === s.contractorId);
      const totals = computeSiteTotals(s.id);
      const since = s.webStatusUpdatedAt ? fmtDateSlash(s.webStatusUpdatedAt) : '';
      const carp = getCarpenter(s.carpenterId);
      const item = el('div', { class: 'list-item', style: 'background:white;' }, [
        el('div', { style: 'flex:1; min-width:0;' }, [
          el('div', { class: 'title', textContent: siteDisplayName(s) }),
          el('div', { class: 'sub', textContent:
            (c ? c.name + ' ・ ' : '') + (carp && s.name ? '施主 ' + s.name + ' ・ ' : '') + `壁1F:${totals.parts.kabe1f.value}体` + (since ? ' ・ 候補日 ' + since : '') })
        ]),
        el('div', { class: 'actions' }, [
          el('button', { class: 'btn sm success', textContent: '✓ 更新済み',
            on: { click: () => setSiteWebStatus(s.id, 'published') } }),
          el('button', { class: 'btn sm ghost', textContent: '詳細',
            on: { click: () => openSiteDetail(s.id) } })
        ])
      ]);
      card.appendChild(item);
    });
    wrap.appendChild(card);
  }

  function openSiteForm(siteId = null) {
    const site = siteId ? State.cache.sites.find(s => s.id === siteId) : null;
    const contractors = State.cache.contractors;
    if (contractors.length === 0) {
      if (!confirm('工務店がまだ登録されていません。先に工務店を登録しますか？')) return;
      switchView('contractors');
      openContractorForm();
      return;
    }

    // フォーム状態
    const form = {
      contractorId: site?.contractorId || '',
      carpenterMode: 'existing',     // 'existing' | 'new' | 'none'
      carpenterId: site?.carpenterId || '',
      newCarpenterName: ''
    };

    const root = el('div', {});

    const render = () => {
      // 現値を保存
      const nm = root.querySelector('#sf-name')?.value;
      const ad = root.querySelector('#sf-address')?.value;
      const mm = root.querySelector('#sf-memo')?.value;
      const ncn = root.querySelector('#sf-newcarp')?.value;
      if (ncn != null) form.newCarpenterName = ncn;

      root.innerHTML = '';
      root.appendChild(el('h2', { textContent: site ? '現場を編集' : '新規現場登録' }));

      // 工務店
      root.appendChild(el('label', { textContent: '工務店' }));
      const csel = el('select', { class: 'select', id: 'sf-contractor' });
      csel.appendChild(el('option', { value: '', textContent: '— 選択 —' }));
      contractors.forEach(c => csel.appendChild(el('option', { value: String(c.id), textContent: c.name })));
      csel.value = form.contractorId ? String(form.contractorId) : '';
      csel.addEventListener('change', () => {
        form.contractorId = Number(csel.value) || '';
        // 工務店が変わったら大工選択をリセット
        form.carpenterMode = 'existing'; form.carpenterId = ''; form.newCarpenterName = '';
        render();
      });
      root.appendChild(csel);

      // 大工さん（工務店選択後に表示）
      if (form.contractorId) {
        const carpentersOfC = State.cache.carpenters.filter(c => c.contractorId === form.contractorId);
        root.appendChild(el('label', { textContent: '大工さん' }));
        const psel = el('select', { class: 'select', id: 'sf-carpenter' });
        psel.appendChild(el('option', { value: 'none', textContent: '— 指定なし —' }));
        carpentersOfC.forEach(c => psel.appendChild(el('option', { value: String(c.id), textContent: carpenterDisplay(c) })));
        psel.appendChild(el('option', { value: '__new__', textContent: '＋ 新規大工を追加…' }));
        if (form.carpenterMode === 'new') psel.value = '__new__';
        else if (form.carpenterId) psel.value = String(form.carpenterId);
        else psel.value = 'none';
        psel.addEventListener('change', () => {
          const v = psel.value;
          if (v === '__new__') { form.carpenterMode = 'new'; form.carpenterId = ''; }
          else if (v === 'none') { form.carpenterMode = 'existing'; form.carpenterId = ''; }
          else { form.carpenterMode = 'existing'; form.carpenterId = Number(v) || ''; }
          render();
        });
        root.appendChild(psel);

        // 新規大工フォーム
        if (form.carpenterMode === 'new') {
          root.appendChild(el('div', { class: 'card', style: 'background:#FFFCEF; border-left:3px solid #C28800; margin-top:8px;' }, [
            el('label', { textContent: '新規大工さんの名前' }),
            el('input', { class: 'input', id: 'sf-newcarp', value: form.newCarpenterName, placeholder: '例: 佐藤' })
          ]));
        }
      }

      // 現場名（施主名）
      root.appendChild(el('label', { textContent: '施主名（現場名）' }));
      root.appendChild(el('input', { class: 'input', id: 'sf-name', value: nm != null ? nm : (site?.name || ''), placeholder: '例: 田中様' }));
      root.appendChild(el('label', { textContent: '住所（任意）' }));
      root.appendChild(el('input', { class: 'input', id: 'sf-address', value: ad != null ? ad : (site?.address || '') }));
      root.appendChild(el('label', { textContent: 'メモ' }));
      root.appendChild(el('textarea', { class: 'textarea', id: 'sf-memo', value: mm != null ? mm : (site?.memo || ''), placeholder: '《特記事項》などをここに' }));

      // フッター
      root.appendChild(el('div', { style: 'height: 12px;' }));
      root.appendChild(renderFooter());
    };

    // フッター（保存・削除）は別関数で定義
    const renderFooter = () => el('div', {}, [
      el('div', { style: 'height: 12px;' }),
      el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn ghost', textContent: 'キャンセル', on: { click: closeModal } }),
        el('button', { class: 'btn', textContent: '保存', on: { click: async () => {
          const cid = Number($('#sf-contractor').value);
          const name = $('#sf-name').value.trim();
          if (!cid || !name) { alert('工務店と現場名は必須です'); return; }

          // 大工さんの確定（必要なら新規作成）
          let carpenterId = null;
          if (form.carpenterMode === 'new') {
            const newName = ($('#sf-newcarp')?.value || '').trim();
            if (!newName) { alert('新規大工さんの名前を入力してください'); return; }
            carpenterId = await createWithUndo('carpenters',
              (v) => DB.carpenters.create(v),
              { name: newName, contractorId: cid },
              `大工追加: ${newName}`);
          } else if (form.carpenterMode === 'existing' && form.carpenterId) {
            carpenterId = Number(form.carpenterId);
          }

          const data = {
            contractorId: cid,
            carpenterId,
            name,
            address: $('#sf-address').value.trim(),
            memo: $('#sf-memo').value.trim()
          };
          if (site) {
            await updateWithUndo('sites', { ...site, ...data }, `現場更新: ${name}`);
            toast('現場を更新しました');
          } else {
            const sid = await createWithUndo('sites',
              (v) => DB.sites.create(v),
              { ...data, status: 'active', hasKabe1f: false, completedAt: null, createdAt: Date.now() },
              `現場追加: ${name}`);
            touchRecent('site', sid);
            toast('現場を登録しました');
          }
          touchRecent('contractor', cid);
          await refreshCache();
          closeModal();
          renderSites();
          renderCalendar();
          renderContractors();
        }}})
      ]),
      site ? el('div', {}, [
        el('div', { style: 'height: 16px;' }),
        el('button', { class: 'btn danger block sm', textContent: 'この現場を削除', on: { click: async () => {
          if (!confirm('この現場と関連する日報・請求を削除します。よろしいですか？')) return;
          // 関連を論理削除（Undo対応: まとめて1つのアクション）
          const rs = State.cache.reports.filter(r => r.siteId === site.id);
          const invs = State.cache.invoices.filter(i => i.siteId === site.id);
          const markDeleted = async () => {
            const ts = Date.now();
            for (const r of rs)   await DB.raw.put('dailyReports', { ...r, deletedAt: ts, updatedAt: ts });
            for (const i of invs) await DB.raw.put('invoices', { ...i, deletedAt: ts, updatedAt: ts });
            await DB.raw.put('sites', { ...site, deletedAt: ts, updatedAt: ts });
          };
          const action = {
            label: `現場削除: ${site.name}`,
            do: markDeleted,
            undo: async () => {
              const ts = Date.now();
              await DB.raw.put('sites', { ...site, deletedAt: null, updatedAt: ts });
              for (const r of rs)   await DB.raw.put('dailyReports', { ...r, deletedAt: null, updatedAt: ts });
              for (const i of invs) await DB.raw.put('invoices', { ...i, deletedAt: null, updatedAt: ts });
            }
          };
          await UndoStack.perform(action);
          await refreshCache();
          closeModal();
          renderSites();
          renderCalendar();
          toast('削除しました');
        }}})
      ]) : null
    ]);

    render();
    openModal(root);
  }

  async function openSiteDetail(siteId) {
    const s = State.cache.sites.find(x => x.id === siteId);
    if (!s) return;
    const c = State.cache.contractors.find(c => c.id === s.contractorId);
    const totals = computeSiteTotals(siteId);
    const reports = State.cache.reports.filter(r => r.siteId === siteId).sort((a,b) => a.date.localeCompare(b.date));

    const ws = webStatusOf(s);
    const webStatusBlock = el('div', { class: 'web-status-row' }, [
      el('div', { class: 'label', textContent: 'ウェブ更新' }),
      el('div', { class: 'value' }, [
        el('span', { class: webStatusBadgeClass(ws), textContent: '📸 ' + webStatusLabel(ws) })
      ]),
      ws === 'published' && s.webUpdatedAt
        ? el('div', { class: 'date', textContent: '更新日：' + fmtDateSlash(s.webUpdatedAt) })
        : null,
      el('div', { class: 'actions' }, [
        el('button', { class: 'btn sm ' + (ws === 'unpublished' ? 'ghost' : 'outline'),
          textContent: '未更新',
          on: { click: () => setSiteWebStatus(s.id, 'unpublished') } }),
        el('button', { class: 'btn sm ' + (ws === 'candidate' ? '' : 'outline'),
          style: ws === 'candidate' ? 'background:#FFB300;color:white;border:0;' : '',
          textContent: '掲載候補',
          on: { click: () => setSiteWebStatus(s.id, 'candidate') } }),
        el('button', { class: 'btn sm ' + (ws === 'published' ? 'success' : 'outline'),
          textContent: '更新済み',
          on: { click: () => setSiteWebStatus(s.id, 'published') } })
      ])
    ]);

    const carpForDetail = getCarpenter(s.carpenterId);
    const detailSubtitle = (c ? c.name : '工務店未設定') +
      (carpForDetail && s.name ? ' / 施主 ' + s.name : '') +
      (s.address ? ' / ' + s.address : '');
    // 外観写真ブロック（上部）
    const photosBlock = renderSitePhotos(s);

    const body = el('div', {}, [
      el('h2', { textContent: siteDisplayName(s) }),
      el('div', { class: 'helper', textContent: detailSubtitle }),
      photosBlock,
      s.memo ? el('div', { class: 'card', style: 'margin-top:10px;', textContent: s.memo }) : null,

      webStatusBlock,

      el('div', { class: 'section-title', textContent: '現状の集計' }),
      renderSummary(totals, { showMissing: false, partDates: computePartDates(siteId) }),

      // 進行中の現場のみ、各部位の合計値を直接編集可能に
      s.status === 'active' ? el('div', {}, [
        el('div', { class: 'section-title', textContent: '各部位の施工材料数を編集（タップ）' }),
        el('div', { class: 'helper', style: 'margin-bottom: 6px;', textContent: '※ 編集すると、不足/超過分が本日付の日報として自動追加されます' }),
        renderEditablePartGrid(siteId)
      ]) : null,

      el('div', { class: 'section-title', textContent: '日報履歴' }),
      reports.length === 0
        ? el('div', { class: 'empty', textContent: 'まだ日報がありません' })
        : el('div', {}, reports.map(r => {
            const summary = PARTS
              .filter(p => p.k !== 'tsubo')
              .map(p => {
                const v = r.parts?.[p.k];
                if (p.type === 'num') return v ? `${p.label}${v}` : null;
                if (p.type === 'check_num_amt') return (v?.on && v?.value) ? `${p.label}${v.value}/${(v.amount||0).toLocaleString()}円` : null;
                return (v?.on && v?.value) ? `${p.label}${v.value}${p.unit||''}` : null;
              }).filter(Boolean).join(' ');
            return el('div', { class: 'list-item' }, [
              el('div', { style: 'flex:1; min-width:0;' }, [
                el('div', { class: 'title', textContent: fmtDateJP(r.date) }),
                el('div', { class: 'sub', textContent: summary || '(入力なし)' })
              ]),
              el('div', { class: 'actions' }, [
                el('button', { class: 'btn sm ghost', textContent: '編集',
                  on: { click: () => { closeModal(); openDailyInput(siteId, r.date); }}})
              ])
            ]);
          })),

      el('div', { style: 'height: 12px;' }),
      el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn ghost', textContent: '編集', on: { click: () => openSiteForm(siteId) } }),
        el('button', { class: 'btn', textContent: '日報入力', on: { click: () => openDailyInput(siteId, DB.today()) } })
      ]),
      s.status === 'active' ? el('div', { style: 'margin-top:10px;' }, [
        el('button', { class: 'btn success block', textContent: '✓ 施工完了',
          on: { click: () => openComplete(siteId) } })
      ]) : null
    ]);
    openModal(body);
  }

  // ====================== 工務店 ======================
  function contractorStats(c) {
    // 工務店ごとに「今年」「今月」の件数 / 合計体数 を集計
    const now = new Date();
    const thisMonth = `${now.getFullYear()}-${pad(now.getMonth()+1)}`;
    const thisYear  = String(now.getFullYear());
    const cSites = State.cache.sites.filter(s => s.contractorId === c.id);
    const cSiteIds = new Set(cSites.map(s => s.id));

    let monthSites = new Set(), yearSites = new Set();
    let monthMaterial = 0, yearMaterial = 0;
    let monthAmount = 0, yearAmount = 0;
    let allMaterial = 0;
    State.cache.reports.forEach(r => {
      if (!cSiteIds.has(r.siteId)) return;
      const inMonth = r.date.startsWith(thisMonth);
      const inYear  = r.date.startsWith(thisYear);
      if (!inYear) { /* 過去年でも all には加算 */ }
      // 材料量計算（ルーフ・坪数除外）
      let mat = 0, amt = 0;
      PARTS.forEach(p => {
        if (!p.material) return;
        const v = r.parts?.[p.k];
        if (p.type === 'num')               mat += Number(v) || 0;
        else if (p.type === 'check_num_amt'){ if (v?.on) { mat += Number(v.value) || 0; amt += Number(v.amount) || 0; } }
        else                                { if (v?.on) mat += Number(v.value) || 0; }
      });
      allMaterial += mat;
      if (inMonth) { monthSites.add(r.siteId); monthMaterial += mat; monthAmount += amt; }
      if (inYear)  { yearSites.add(r.siteId);  yearMaterial  += mat; yearAmount  += amt; }
    });
    return {
      sitesTotal: cSites.length,
      sitesThisMonth: monthSites.size,
      sitesThisYear:  yearSites.size,
      materialThisMonth: monthMaterial,
      materialThisYear:  yearMaterial,
      materialAll:       allMaterial,
      amountThisMonth: monthAmount,
      amountThisYear:  yearAmount,
      cSites
    };
  }

  async function renderContractors() {
    const list = $('#contractors-list');
    list.innerHTML = '';
    if (State.cache.contractors.length === 0) {
      list.appendChild(el('div', { class: 'empty', textContent: '工務店はまだ登録されていません' }));
      return;
    }
    // 最近使った順にソート
    const sorted = [...State.cache.contractors].sort(recentOrder('contractor'));
    sorted.forEach(c => {
      const st = contractorStats(c);
      const recentTag = isRecent('contractor', c.id) ? el('span', { class: 'recent-tag', textContent: '最近' }) : null;
      const item = el('div', { class: 'list-item' }, [
        el('div', { style: 'flex:1; min-width: 0;' }, [
          el('div', { class: 'title' }, [ document.createTextNode(c.name), recentTag ]),
          el('div', { class: 'sub', textContent: `現場 ${st.sitesTotal}件 ・ 今月 ${st.sitesThisMonth}件 ・ 今月${st.materialThisMonth}体${c.phone ? ' ・ ' + c.phone : ''}` })
        ]),
        el('div', { class: 'actions' }, [
          el('button', { class: 'btn sm', textContent: '履歴', on: { click: () => openContractorHistory(c.id) } }),
          el('button', { class: 'btn sm ghost', textContent: '編集', on: { click: () => openContractorForm(c.id) } })
        ])
      ]);
      list.appendChild(item);
    });
  }

  // 工務店別履歴モーダル
  function openContractorHistory(cid) {
    const c = State.cache.contractors.find(x => x.id === cid);
    if (!c) return;
    const st = contractorStats(c);
    const now = new Date();

    // 現場別内訳
    const breakdown = st.cSites.map(s => {
      const reports = State.cache.reports.filter(r => r.siteId === s.id);
      let mat = 0, amt = 0;
      reports.forEach(r => {
        PARTS.forEach(p => {
          if (!p.material) return;
          const v = r.parts?.[p.k];
          if (p.type === 'num') mat += Number(v) || 0;
          else if (p.type === 'check_num_amt') { if (v?.on) { mat += Number(v.value)||0; amt += Number(v.amount)||0; } }
          else { if (v?.on) mat += Number(v.value)||0; }
        });
      });
      return { site: s, reports: reports.length, material: mat, amount: amt,
               lastDate: reports.length ? reports.map(r=>r.date).sort().pop() : null };
    }).sort((a,b) => (b.lastDate||'').localeCompare(a.lastDate||''));

    const body = el('div', {}, [
      el('h2', { textContent: `${c.name} の履歴` }),
      el('div', { class: 'helper', textContent: c.phone ? `📞 ${c.phone}` : '' }),

      el('div', { class: 'section-title', textContent: `今月（${now.getFullYear()}年${now.getMonth()+1}月）` }),
      el('div', { class: 'stat-grid' }, [
        el('div', { class: 'stat-box' }, [
          el('div', { class: 'label', textContent: '現場件数' }),
          el('div', { class: 'value', innerHTML: `${st.sitesThisMonth}<span class="unit">件</span>` })
        ]),
        el('div', { class: 'stat-box' }, [
          el('div', { class: 'label', textContent: '使用体数' }),
          el('div', { class: 'value', innerHTML: `${st.materialThisMonth}<span class="unit">体</span>` })
        ])
      ]),

      el('div', { class: 'section-title', textContent: `今年（${now.getFullYear()}年）` }),
      el('div', { class: 'stat-grid' }, [
        el('div', { class: 'stat-box' }, [
          el('div', { class: 'label', textContent: '現場件数' }),
          el('div', { class: 'value', innerHTML: `${st.sitesThisYear}<span class="unit">件</span>` })
        ]),
        el('div', { class: 'stat-box' }, [
          el('div', { class: 'label', textContent: '使用体数' }),
          el('div', { class: 'value', innerHTML: `${st.materialThisYear}<span class="unit">体</span>` })
        ])
      ]),
      st.amountThisYear > 0 ? el('div', { class: 'helper', textContent: `今年の外屋根金額合計: ${st.amountThisYear.toLocaleString()}円（今月: ${st.amountThisMonth.toLocaleString()}円）` }) : null,

      el('div', { class: 'section-title', textContent: '月ごとの現場一覧（直近6ヶ月）' }),
      (() => {
        // 大工フィルタ用の状態と再描画コンテナ
        const carpsOfC = State.cache.carpenters.filter(cp => cp.contractorId === c.id);
        let filterCarpenter = ''; // '' = すべて
        const filterWrap = el('div', {});

        // 大工セレクタ
        if (carpsOfC.length > 0) {
          const lbl = el('label', { textContent: '大工さんで絞り込み' });
          const psel = el('select', { class: 'select' });
          psel.appendChild(el('option', { value: '', textContent: '— すべての大工 —' }));
          carpsOfC.forEach(cp => psel.appendChild(el('option', { value: String(cp.id), textContent: carpenterDisplay(cp) })));
          psel.addEventListener('change', () => { filterCarpenter = psel.value; renderMonths(); });
          filterWrap.appendChild(lbl);
          filterWrap.appendChild(psel);
        }
        const listWrap = el('div', {});
        filterWrap.appendChild(listWrap);

        // 月別リストの描画（フィルタ変更時に再呼出）
        function renderMonths() {
          listWrap.innerHTML = '';
          // 直近6ヶ月の境界
          const now = new Date();
          const cutoff = new Date(now.getFullYear(), now.getMonth() - 5, 1); // 6ヶ月前の月初
          const cutoffKey = `${cutoff.getFullYear()}-${pad(cutoff.getMonth()+1)}`;

          let filteredSites = st.cSites;
          if (filterCarpenter) filteredSites = filteredSites.filter(s => s.carpenterId === Number(filterCarpenter));

          const enriched = filteredSites.map(s => {
            const rs = State.cache.reports.filter(r => r.siteId === s.id);
            const firstDate = rs.length ? rs.map(r => r.date).sort()[0] : null;
            const lastDate  = rs.length ? rs.map(r => r.date).sort().pop() : null;
            let completedDate = null;
            if (s.completedAt) {
              const d = new Date(s.completedAt);
              completedDate = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
            }
            const groupKey = firstDate ? firstDate.slice(0, 7) :
              (s.createdAt ? new Date(s.createdAt).toISOString().slice(0,7) : '未分類');
            return { site: s, firstDate, lastDate, completedDate, groupKey, reports: rs.length };
          }).filter(e => e.groupKey >= cutoffKey); // 直近6ヶ月のみ

          const byMonth = {};
          enriched.forEach(e => { (byMonth[e.groupKey] ||= []).push(e); });
          const monthsDesc = Object.keys(byMonth).sort().reverse();

          if (monthsDesc.length === 0) {
            listWrap.appendChild(el('div', { class: 'empty', textContent: filterCarpenter ? 'この大工さんの現場（直近6ヶ月）はありません' : '現場（直近6ヶ月）はありません' }));
            return;
          }
          monthsDesc.forEach(month => {
            const [y, m] = month.split('-');
            const monthLabel = m ? `${y}年${Number(m)}月` : month;
            const count = byMonth[month].length;
            listWrap.appendChild(el('div', { class: 'month-header', textContent: `${monthLabel}（${count}件）` }));
            byMonth[month].sort((a, b) => (a.firstDate || '').localeCompare(b.firstDate || ''));
            byMonth[month].forEach(e => {
              const statusBadge =
                e.site.status === 'invoiced'  ? el('span', { class: 'badge green', textContent: '請求済' }) :
                e.site.status === 'completed' ? el('span', { class: 'badge green', textContent: '完了' }) :
                el('span', { class: 'badge blue', textContent: '進行中' });
              const cp = getCarpenter(e.site.carpenterId);
              const item = el('div', { class: 'list-item' }, [
                el('div', { style: 'flex:1; min-width:0;' }, [
                  el('div', { class: 'title' }, [
                    document.createTextNode(siteDisplayName(e.site)),
                    statusBadge ? el('span', { style: 'margin-left: 6px;' }, [statusBadge]) : null
                  ]),
                  el('div', { class: 'sub' }, [
                    (cp && e.site.name ? '施主 ' + e.site.name + ' ・ ' : ''),
                    e.firstDate ? `🚧 開始 ${e.firstDate}` : '🚧 開始 —',
                    e.completedDate ? ` ・ ✓ 完了 ${e.completedDate}` : '',
                    ` ・ 日報${e.reports}件`
                  ].filter(Boolean).join(''))
                ]),
                el('div', { class: 'actions' }, [
                  el('button', { class: 'btn sm ghost', textContent: '詳細',
                    on: { click: () => { closeModal(); openSiteDetail(e.site.id); } } })
                ])
              ]);
              listWrap.appendChild(item);
            });
          });
        }
        renderMonths();
        return filterWrap;
      })()
    ]);
    openModal(body);
  }

  function openContractorForm(id = null) {
    const c = id ? State.cache.contractors.find(x => x.id === id) : null;
    const body = el('div', {}, [
      el('h2', { textContent: c ? '工務店を編集' : '新規工務店登録' }),
      el('label', { textContent: '工務店名' }),
      el('input', { class: 'input', id: 'cf-name', value: c?.name || '' }),
      el('label', { textContent: '電話番号（任意）' }),
      el('input', { class: 'input', id: 'cf-phone', value: c?.phone || '', type: 'tel' }),
      el('label', { textContent: 'メモ' }),
      el('textarea', { class: 'textarea', id: 'cf-note', value: c?.note || '' }),
      el('div', { style: 'height: 12px;' }),
      el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn ghost', textContent: 'キャンセル', on: { click: closeModal } }),
        el('button', { class: 'btn', textContent: '保存', on: { click: async () => {
          const name = $('#cf-name').value.trim();
          if (!name) { alert('工務店名は必須です'); return; }
          const data = { name, phone: $('#cf-phone').value.trim(), note: $('#cf-note').value.trim() };
          if (c) {
            await updateWithUndo('contractors', { ...c, ...data }, `工務店更新: ${name}`);
            toast('更新しました');
          } else {
            const cid = await createWithUndo('contractors',
              (v) => DB.contractors.create(v),
              { ...data, createdAt: Date.now() },
              `工務店追加: ${name}`);
            touchRecent('contractor', cid);
            toast('登録しました');
          }
          await refreshCache();
          closeModal();
          renderContractors();
        }}})
      ]),
      c ? el('div', {}, [
        el('div', { style: 'height: 16px;' }),
        el('button', { class: 'btn danger block sm', textContent: 'この工務店を削除', on: { click: async () => {
          const cSites = State.cache.sites.filter(s => s.contractorId === c.id);
          if (cSites.length > 0) { alert(`この工務店には ${cSites.length} 件の現場が紐づいています。先に現場を削除してください。`); return; }
          if (!confirm('削除しますか？')) return;
          await deleteWithUndo('contractors', c.id, `工務店削除: ${c.name}`);
          await refreshCache();
          closeModal();
          renderContractors();
          toast('削除しました');
        }}})
      ]) : null
    ]);
    openModal(body);
  }

  // ====================== 日報入力 ======================
  function pickSiteThenInput(date) {
    const active = State.cache.sites.filter(s => s.status === 'active').sort(recentOrder('site'));
    if (active.length === 0) {
      alert('進行中の現場がありません。先に現場を登録してください。');
      return;
    }
    // 「昨日と同じ現場・同じ部位」を1タップ入力するためのショートカット候補
    // = 直近の日報の現場（その日報の部位をコピー）
    const recentReports = State.cache.reports
      .filter(r => r.date < date)
      .sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt||0) - (a.createdAt||0));
    const yest = recentReports[0] || null;
    const yestSite = yest ? State.cache.sites.find(s => s.id === yest.siteId) : null;

    const body = el('div', {}, [
      el('h2', { textContent: '現場を選択' }),
      yest && yestSite ? el('div', { class: 'card', style:'background:var(--blue-soft); margin-bottom:10px;' }, [
        el('div', { class: 'helper', textContent: '昨日（直近）と同じ' }),
        el('div', { style:'font-weight:700; margin-bottom:6px;', textContent: `${yestSite.name} ／ ${yest.date}` }),
        el('button', { class: 'btn block sm', textContent: '📋 1タップ入力（同じ現場・同じ部位）',
          on: { click: async () => {
            closeModal();
            // 既存報告があれば編集、無ければ新規＋部位を流用
            const ex = State.cache.reports.find(r => r.siteId === yestSite.id && r.date === date);
            if (ex) {
              openDailyInput(yestSite.id, date);
              toast('既存の日報があります（編集モード）');
              return;
            }
            // 直接保存してしまうのではなく、編集モードを開いて流用済みの状態にする
            // ※ 入力前に確認してもらうため
            openDailyInput(yestSite.id, date);
            // openDailyInput の中で前回コピーボタンが押されたのと同じ状態にしたいが、
            // 関数スコープを跨ぐので簡易にトーストで案内
            setTimeout(() => toast('「📋 前回コピー」をタップで同じ部位を反映'), 200);
          }}})
      ]) : null,
      ...active.map(s => {
        const c = State.cache.contractors.find(c => c.id === s.contractorId);
        const recentTag = isRecent('site', s.id) ? el('span', { class: 'recent-tag', textContent: '最近' }) : null;
        return el('div', { class: 'list-item', on: { click: () => { closeModal(); openDailyInput(s.id, date); } } }, [
          el('div', { style: 'flex:1; min-width: 0;' }, [
            el('div', { class: 'title' }, [ document.createTextNode(s.name), recentTag ]),
            el('div', { class: 'sub', textContent: c ? c.name : '' })
          ]),
          el('div', { class: 'actions' }, [el('span', { textContent: '›', style:'font-size:20px;color:#999;' })])
        ]);
      })
    ]);
    openModal(body);
  }

  function emptyParts() {
    const o = {};
    PARTS.forEach(p => {
      if (p.type === 'num')          o[p.k] = 0;
      else if (p.type === 'check_num_amt') o[p.k] = { on: false, value: 0, amount: 0 };
      else                            o[p.k] = { on: false, value: 0 };
    });
    return o;
  }

  function openDailyInput(siteId, date) {
    const site = State.cache.sites.find(s => s.id === siteId);
    if (!site) return;
    const c = State.cache.contractors.find(c => c.id === site.contractorId);
    const existing = State.cache.reports.find(r => r.siteId === siteId && r.date === date);
    const parts = existing ? JSON.parse(JSON.stringify(existing.parts)) : emptyParts();
    const workers = existing?.workers || 0;
    const note = existing?.note || '';
    const draft = { siteId, date, parts, workers, note, id: existing?.id };

    // この現場の「前回の日報」（編集中の日付を除く）
    const otherReports = State.cache.reports.filter(r => r.siteId === siteId && r.date !== date);
    const prevReport = otherReports.sort((a, b) => b.date.localeCompare(a.date))[0] || null;

    const renderParts = () => {
      const grid = $('#dr-parts');
      grid.innerHTML = '';
      PARTS.forEach(p => {
        const v = parts[p.k];
        let valText = '×';
        let hasVal = false;
        if (p.type === 'num') {
          if (v && Number(v) > 0) { valText = `${v}${p.unit||''}`; hasVal = true; }
          else valText = '×';
        } else if (p.type === 'check_num_amt') {
          if (v?.on && v.value) {
            valText = `${v.value}${p.unit||''} / ${(v.amount||0).toLocaleString()}円`; hasVal = true;
          } else if (v?.on) {
            valText = '○'; hasVal = true;
          } else valText = '×';
        } else {
          if (v?.on && v.value) { valText = `${v.value}${p.unit||''}`; hasVal = true; }
          else if (v?.on) { valText = '○'; hasVal = true; }
          else valText = '×';
        }
        grid.appendChild(el('button', {
          class: 'part-btn' + (hasVal ? ' has-value' : ''),
          on: { click: () => openPartInput(p, parts[p.k], (newVal) => { parts[p.k] = newVal; renderParts(); }) }
        }, [
          el('span', { class: 'name', textContent: p.label }),
          el('span', { class: 'val', textContent: valText })
        ]));
      });
    };

    const body = el('div', {}, [
      el('h2', { textContent: `${site.name} ／ ${fmtDateJP(date)}` }),
      el('div', { class: 'helper', textContent: c ? c.name : '' }),
      prevReport ? el('div', { style: 'margin-top:8px;' }, [
        el('button', { class: 'btn outline block sm', textContent: `📋 前回コピー（${prevReport.date} の入力を流用）`,
          on: { click: () => {
            // 部位を上書き
            Object.assign(parts, JSON.parse(JSON.stringify(prevReport.parts || {})));
            renderParts();
            toast(`${prevReport.date} の入力を反映しました`);
          }}})
      ]) : null,
      el('div', { class: 'section-title', textContent: '部位ボタン（タップして入力）' }),
      el('div', { class: 'parts', id: 'dr-parts' }),
      el('label', { textContent: '作業人数（任意）' }),
      el('input', { class: 'input', id: 'dr-workers', type: 'number', min: '0', value: workers || '' }),
      el('label', { textContent: 'メモ' }),
      el('textarea', { class: 'textarea', id: 'dr-note', value: note, placeholder: '《天候》や《備考》など' }),
      el('div', { style: 'height: 12px;' }),
      el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn ghost', textContent: 'キャンセル', on: { click: closeModal } }),
        existing ? el('button', { class: 'btn danger sm', textContent: '日報削除', on: { click: async () => {
          if (!confirm('この日の日報を削除しますか？（残材料が自動で戻ります）')) return;
          await reportDeleteWithStock(existing.id, `日報削除: ${site.name} ${date}`);
          await refreshCache();
          await syncInvoiceForSite(siteId);
          closeModal();
          renderCalendar(); renderSites(); renderInvoices();
          toast('削除し、材料を戻しました');
        }}}) : null,
        el('button', { class: 'btn', textContent: '保存', on: { click: async () => {
          draft.workers = Number($('#dr-workers').value) || 0;
          draft.note = $('#dr-note').value.trim();
          draft.parts = parts;
          const beforeStock = getStock();
          if (existing) {
            await reportUpdateWithStock({ ...existing, ...draft }, `日報更新: ${site.name} ${date}`);
          } else {
            await reportCreateWithStock(
              { ...draft, createdAt: Date.now() },
              `日報追加: ${site.name} ${date}`);
          }
          touchRecent('site', siteId);
          if (site.contractorId) touchRecent('contractor', site.contractorId);
          await refreshCache();
          await syncInvoiceForSite(siteId);
          closeModal();
          renderCalendar(); renderSites(); renderInvoices();
          const afterStock = getStock();
          const diff = beforeStock - afterStock;
          if (diff > 0)      toast(`保存しました（材料 ${diff}体 を減算）`, 2400);
          else if (diff < 0) toast(`保存しました（材料 ${-diff}体 を戻す）`, 2400);
          else                toast('保存しました');
          // 在庫警告
          const w = stockWarning();
          if (w && diff > 0) setTimeout(() => toast(w.text, 3500), 700);
        }}})
      ]),
      // 「請求する」ボタン - 1F壁以外の現場（屋根のみ・防音等）を手動で未請求へ移動
      (() => {
        const alreadyPending = !!(site.manuallyPendingInvoice) ||
          State.cache.reports.some(r => r.siteId === siteId && Number(r.parts?.kabe1f) > 0);
        if (alreadyPending) {
          return el('div', { class: 'helper', style: 'margin-top:12px; text-align:center; color:var(--yellow);',
            textContent: '✓ この現場は既に未請求一覧にあります' });
        }
        return el('div', { style: 'margin-top:12px;' }, [
          el('button', {
            class: 'btn block',
            style: 'background:#FFB300; color:white; font-size:16px; min-height:52px;',
            textContent: '💰 請求する（未請求へ移動）',
            on: { click: () => markSiteAsManuallyPending(siteId) }
          }),
          el('div', { class: 'helper', style: 'text-align:center; margin-top:4px;',
            textContent: '※ 屋根のみ・防音工事など、壁1Fを施工しない現場も未請求へ移動できます' })
        ]);
      })()
    ]);
    openModal(body);
    renderParts();
  }

  function openPartInput(part, current, onSave) {
    let onState = (part.type !== 'num') ? !!current?.on : null;
    let valueState = (part.type === 'num') ? (current || 0) : (current?.value || 0);
    let amountState = (part.type === 'check_num_amt') ? (current?.amount || 0) : 0;

    const render = (root) => {
      root.innerHTML = '';
      root.appendChild(el('h2', { textContent: part.label + '入力' }));
      // ○×トグル
      if (part.type !== 'num') {
        root.appendChild(el('label', { textContent: '実施有無' }));
        const row = el('div', { class: 'btn-row' });
        ['○', '×'].forEach((mark, i) => {
          const isOn = i === 0;
          row.appendChild(el('button', {
            class: 'btn ' + ((onState === isOn) ? '' : 'ghost'),
            textContent: mark,
            on: { click: () => { onState = isOn; render(root); } }
          }));
        });
        root.appendChild(row);
      }
      // 数量
      if (part.type === 'num' || onState) {
        root.appendChild(el('label', { textContent: '数量' + (part.unit ? `（${part.unit}）` : '（体）') }));
        const inp = el('input', { class: 'input', type: 'number', inputmode: 'numeric', value: valueState || '', min: '0' });
        inp.addEventListener('input', () => valueState = Number(inp.value) || 0);
        root.appendChild(inp);
      }
      // 金額（外屋根のみ）
      if (part.type === 'check_num_amt' && onState) {
        root.appendChild(el('label', { textContent: '金額（円）' }));
        const inp = el('input', { class: 'input', type: 'number', inputmode: 'numeric', value: amountState || '', min: '0' });
        inp.addEventListener('input', () => amountState = Number(inp.value) || 0);
        root.appendChild(inp);
      }
      root.appendChild(el('div', { style: 'height: 12px;' }));
      const btnRow = el('div', { class: 'btn-row' });
      btnRow.appendChild(el('button', { class: 'btn ghost', textContent: 'キャンセル', on: { click: () => closeNested() } }));
      btnRow.appendChild(el('button', { class: 'btn', textContent: '決定', on: { click: () => {
        let newVal;
        if (part.type === 'num') newVal = valueState;
        else if (part.type === 'check_num_amt') newVal = { on: onState, value: valueState, amount: amountState };
        else newVal = { on: onState, value: valueState };
        onSave(newVal);
        closeNested();
      }}}));
      root.appendChild(btnRow);
    };

    openNested(render);
  }

  // ====================== 現場詳細の編集グリッド ======================
  function renderEditablePartGrid(siteId) {
    const wrap = el('div', { class: 'parts' });
    const totals = computeSiteTotals(siteId);
    PARTS.forEach(p => {
      const t = totals.parts[p.k];
      let valText, hasVal = false;
      if (p.type === 'num') {
        if (t.value > 0) { valText = `${t.value}${p.unit || ''}`; hasVal = true; }
        else             { valText = '×'; }
      } else if (p.type === 'check_num_amt') {
        if (t.on && t.value > 0) { valText = `${t.value}${p.unit||''} / ${t.amount.toLocaleString()}円`; hasVal = true; }
        else if (t.on)           { valText = '○'; hasVal = true; }
        else                     { valText = '×'; }
      } else {
        if (t.on && t.value > 0) { valText = `${t.value}${p.unit||''}`; hasVal = true; }
        else if (t.on)           { valText = '○'; hasVal = true; }
        else                     { valText = '×'; }
      }
      wrap.appendChild(el('button', {
        class: 'part-btn' + (hasVal ? ' has-value' : ''),
        on: { click: () => openSitePartEdit(siteId, p, t) }
      }, [
        el('span', { class: 'name', textContent: p.label }),
        el('span', { class: 'val', textContent: valText })
      ]));
    });
    return wrap;
  }

  // 現場の集計上の部位値を「新しい合計」に設定する
  // 内部的には、不足/超過分を本日付の日報に書き込むことで合計が一致するようにする
  function openSitePartEdit(siteId, part, currentTotal) {
    // 「設定したい新しい合計値」を入力させる
    let onState = (part.type !== 'num') ? (currentTotal.on || currentTotal.value > 0) : null;
    let valueState = currentTotal.value || 0;
    let amountState = part.type === 'check_num_amt' ? (currentTotal.amount || 0) : 0;

    const render = (root) => {
      root.innerHTML = '';
      root.appendChild(el('h2', { textContent: part.label + ' の合計値を編集' }));
      root.appendChild(el('div', { class: 'helper', style: 'margin-bottom: 6px;', textContent: '※ 本日付の日報が自動調整されます' }));

      if (part.type !== 'num') {
        root.appendChild(el('label', { textContent: '実施有無' }));
        const row = el('div', { class: 'btn-row' });
        ['○', '×'].forEach((mark, i) => {
          const isOn = i === 0;
          row.appendChild(el('button', {
            class: 'btn ' + ((onState === isOn) ? '' : 'ghost'),
            textContent: mark,
            on: { click: () => { onState = isOn; if (!isOn) { valueState = 0; amountState = 0; } render(root); } }
          }));
        });
        root.appendChild(row);
      }
      if (part.type === 'num' || onState) {
        root.appendChild(el('label', { textContent: '新しい合計値' + (part.unit ? `（${part.unit}）` : '（体）') }));
        const inp = el('input', { class: 'input', type: 'number', inputmode: 'numeric', value: valueState || '', min: '0' });
        inp.addEventListener('input', () => valueState = Number(inp.value) || 0);
        root.appendChild(inp);
      }
      if (part.type === 'check_num_amt' && onState) {
        root.appendChild(el('label', { textContent: '新しい金額合計（円）' }));
        const inp = el('input', { class: 'input', type: 'number', inputmode: 'numeric', value: amountState || '', min: '0' });
        inp.addEventListener('input', () => amountState = Number(inp.value) || 0);
        root.appendChild(inp);
      }

      root.appendChild(el('div', { style: 'height: 12px;' }));
      const btnRow = el('div', { class: 'btn-row' });
      btnRow.appendChild(el('button', { class: 'btn ghost', textContent: 'キャンセル', on: { click: closeNested } }));
      btnRow.appendChild(el('button', { class: 'btn', textContent: '更新', on: { click: async () => {
        const ok = await setSitePartTotal(siteId, part, { on: onState, value: valueState, amount: amountState });
        if (!ok) return;
        closeNested();
        await refreshCache();
        renderStockPill();
        // 詳細モーダルを再描画
        closeModal();
        openSiteDetail(siteId);
        rerenderAll();
      }}}));
      root.appendChild(btnRow);
    };

    openNested(render);
  }

  // 現場全体での「ある部位」の合計を newTotal に揃えるための調整を本日付の日報に書く
  async function setSitePartTotal(siteId, part, newTotal) {
    const today = DB.today();
    const allReports = State.cache.reports.filter(r => r.siteId === siteId);
    const otherReports = allReports.filter(r => r.date !== today);
    const todayReport = allReports.find(r => r.date === today) || null;

    // 他の日報の合計を計算
    let otherValue = 0, otherAmount = 0, otherOn = false;
    otherReports.forEach(r => {
      const v = r.parts?.[part.k];
      if (part.type === 'num') {
        if (part.k === 'tsubo') otherValue = Math.max(otherValue, Number(v) || 0);
        else                    otherValue += Number(v) || 0;
      } else if (part.type === 'check_num_amt') {
        if (v?.on) { otherOn = true; otherValue += Number(v.value) || 0; otherAmount += Number(v.amount) || 0; }
      } else {
        if (v?.on) { otherOn = true; otherValue += Number(v.value) || 0; }
      }
    });

    // 本日付の日報にセットする値を計算
    let todayPartValue;
    if (part.k === 'tsubo') {
      // 坪数は max なので「他がotherValueなら、本日にnewTotal.valueを入れればmax結果は max(other, new)」
      if (newTotal.value < otherValue) {
        alert(`他の日報に坪数 ${otherValue} が記録されています。${newTotal.value} に下げるには、過去の日報を直接編集してください。`);
        return false;
      }
      todayPartValue = newTotal.value;
    } else {
      const target = newTotal.value || 0;
      const delta = target - otherValue;
      if (delta < 0) {
        alert(`他の日報の${part.label}合計が ${otherValue} 体です。${target} 体に下げるには、過去の日報を直接編集してください。`);
        return false;
      }
      todayPartValue = delta;
    }

    // 金額（外屋根のみ）
    let todayAmount = 0;
    if (part.type === 'check_num_amt') {
      const targetAmt = newTotal.amount || 0;
      const deltaAmt = targetAmt - otherAmount;
      if (deltaAmt < 0) {
        alert(`他の日報の${part.label}金額合計が ${otherAmount.toLocaleString()} 円です。${targetAmt.toLocaleString()} 円に下げるには、過去の日報を直接編集してください。`);
        return false;
      }
      todayAmount = deltaAmt;
    }

    // 既存の本日付日報があれば差替え、無ければ新規作成（在庫も自動連動）
    if (todayReport) {
      const newParts = { ...todayReport.parts };
      if (part.type === 'num') {
        newParts[part.k] = todayPartValue;
      } else if (part.type === 'check_num_amt') {
        const finalOn = newTotal.on || todayPartValue > 0 || todayAmount > 0;
        newParts[part.k] = { on: finalOn, value: todayPartValue, amount: todayAmount };
      } else {
        const finalOn = newTotal.on || todayPartValue > 0;
        newParts[part.k] = { on: finalOn, value: todayPartValue };
      }
      await reportUpdateWithStock(
        { ...todayReport, parts: newParts, updatedAt: Date.now() },
        `集計編集: ${part.label}`);
    } else {
      const parts = emptyParts();
      if (part.type === 'num') {
        parts[part.k] = todayPartValue;
      } else if (part.type === 'check_num_amt') {
        const finalOn = newTotal.on || todayPartValue > 0 || todayAmount > 0;
        parts[part.k] = { on: finalOn, value: todayPartValue, amount: todayAmount };
      } else {
        const finalOn = newTotal.on || todayPartValue > 0;
        parts[part.k] = { on: finalOn, value: todayPartValue };
      }
      await reportCreateWithStock(
        { siteId, date: today, parts, workers: 0, note: '集計編集による自動追加', createdAt: Date.now() },
        `集計編集: ${part.label}`);
    }
    return true;
  }

  // ====================== 部位ごとの施工日 ======================
  // 日報から「各部位を施工した日付」を集計（昇順）
  // 数値型: value > 0 の日付 / ○×型: on=true の日付（○のみでも記録）
  function computePartDates(siteId) {
    const reports = State.cache.reports
      .filter(r => r.siteId === siteId)
      .sort((a, b) => (a.date || '').localeCompare(b.date || ''));
    const out = {};
    PARTS.forEach(p => out[p.k] = []);
    reports.forEach(r => {
      if (!r.parts || !r.date) return;
      PARTS.forEach(p => {
        const v = r.parts[p.k];
        let hasData = false;
        if (p.type === 'num') {
          if (Number(v) > 0) hasData = true;
        } else if (p.type === 'check_num_amt') {
          if (v && v.on && ((Number(v.value)||0) > 0 || (Number(v.amount)||0) > 0)) hasData = true;
        } else {
          if (v && v.on) hasData = true; // ○ のみでも施工日に含める
        }
        if (hasData && !out[p.k].includes(r.date)) {
          out[p.k].push(r.date);
        }
      });
    });
    return out;
  }
  function fmtMD(dateStr) {
    if (!dateStr) return '';
    const parts = dateStr.split('-').map(Number);
    return `${parts[1]}/${parts[2]}`;
  }

  // ====================== 集計 / 完了 ======================
  function computeSiteTotals(siteId) {
    const reports = State.cache.reports.filter(r => r.siteId === siteId);
    const t = { totalMaterial: 0, roofBoxes: 0, sotoyaneAmount: 0, parts: {} };
    PARTS.forEach(p => {
      let val = 0, on = false, amount = 0;
      reports.forEach(r => {
        const v = r.parts?.[p.k];
        if (p.type === 'num') {
          if (p.k === 'tsubo') { val = Math.max(val, Number(v) || 0); }
          else { val += Number(v) || 0; }
        } else if (p.type === 'check_num_amt') {
          if (v?.on) { on = true; val += Number(v.value) || 0; amount += Number(v.amount) || 0; }
        } else {
          if (v?.on) { on = true; val += Number(v.value) || 0; }
        }
      });
      t.parts[p.k] = { value: val, on, amount };
      if (p.material && val > 0) t.totalMaterial += val;
      if (p.k === 'roof') t.roofBoxes = val;
      if (p.k === 'sotoyane') t.sotoyaneAmount = amount;
    });
    return t;
  }

  function renderSummary(totals, { showMissing, partDates } = { showMissing: false, partDates: null }) {
    const wrap = el('div', { class: 'summary' });
    // 表示順: 仕様の施工順に従う（坪数→床→妻壁→ルーフ→屋根→壁→外屋根→階段）
    const order = ['tsubo','yuka','tsumakabe','roof','yane','kabe1f','kabe2f','bouon','sotoyane','kaidan'];
    const missing = [];
    order.forEach(k => {
      const p = PART_BY_KEY[k];
      const t = totals.parts[k];
      let label = p.label;
      let value;
      if (p.k === 'tsubo') value = t.value > 0 ? `${t.value}坪` : '—';
      else if (p.k === 'roof') value = t.on || t.value > 0 ? `${t.value}${p.unit||''}` : '×';
      else if (p.k === 'sotoyane') value = (t.on || t.value > 0) ? `${t.value}${p.unit||''} / ${t.amount.toLocaleString()}円` : '×';
      else if (p.type === 'num') value = t.value > 0 ? `${t.value}` : '×';
      else value = (t.on || t.value > 0) ? (t.value > 0 ? String(t.value) : '○') : '×';

      // 部位ごとの施工日（複数可・タップでその日のカレンダーへ）— 坪数は除外
      const dates = (partDates && k !== 'tsubo') ? (partDates[k] || []) : [];

      const vEl = el('span', { class: 'v' });
      vEl.appendChild(el('div', { textContent: value }));
      if (dates.length > 0) {
        const dateRow = el('div', { class: 'date-sub' });
        dates.forEach((d, i) => {
          if (i > 0) dateRow.appendChild(document.createTextNode(','));
          dateRow.appendChild(el('a', {
            href: '#', class: 'date-link', textContent: fmtMD(d),
            on: { click: (e) => {
              e.preventDefault();
              e.stopPropagation();
              closeModal();
              switchView('calendar');
              setTimeout(() => { selectDate(d); renderCalendar(); }, 60);
            }}
          }));
        });
        dateRow.appendChild(document.createTextNode(' 施工'));
        vEl.appendChild(dateRow);
      }

      const row = el('div', { class: 'row-s' + (k === 'tsubo' ? ' info' : '') }, [
        el('span', { class: 'k', textContent: label + (k === 'tsubo' ? ' *' : '') }),
        vEl
      ]);
      // 必須項目チェック (坪数・床・屋根・壁1F)
      if (showMissing && ['tsubo','yuka','yane','kabe1f'].includes(k)) {
        const isEmpty = (p.type === 'num') ? !(t.value > 0) : !(t.on && t.value > 0);
        if (isEmpty) { row.classList.add('miss'); missing.push(label); }
      }
      wrap.appendChild(row);
    });
    // 壁(1F+2F) 表示
    const kabeTotal = totals.parts.kabe1f.value + totals.parts.kabe2f.value;
    wrap.appendChild(el('div', { class: 'row-s' }, [
      el('span', { class: 'k', textContent: '壁 合計（1F+2F）' }),
      el('span', { class: 'v', textContent: `${kabeTotal}` })
    ]));
    wrap.appendChild(el('div', { class: 'total' }, [
      el('span', { textContent: '合計（材料）' }),
      el('span', { textContent: `${totals.totalMaterial} 体` })
    ]));

    // ○項目の詳細（合計の下に明示）
    const detailLines = [];
    // 順番: ルーフ → 階段 → 防音壁 → 外屋根 → 妻壁
    const detailOrder = ['roof', 'kaidan', 'bouon', 'sotoyane', 'tsumakabe'];
    detailOrder.forEach(k => {
      const p = PART_BY_KEY[k];
      const t = totals.parts[k];
      if (!t || !t.on) return;
      let line;
      if (k === 'roof') {
        line = t.value > 0 ? `ルーフ○:${t.value}箱` : 'ルーフ○';
      } else if (k === 'sotoyane') {
        const v = t.value || 0;
        const a = t.amount || 0;
        if (v > 0 && a > 0)      line = `外屋根○:${v}体 / ${a.toLocaleString()}円`;
        else if (v > 0)          line = `外屋根○:${v}体`;
        else if (a > 0)          line = `外屋根○:${a.toLocaleString()}円`;
        else                      line = '外屋根○';
      } else {
        line = t.value > 0 ? `${p.label}○:${t.value}体` : `${p.label}○`;
      }
      detailLines.push(line);
    });
    if (detailLines.length > 0) {
      const detailEl = el('div', { class: 'summary-details' });
      detailLines.forEach(l => detailEl.appendChild(el('div', { class: 'detail-line', textContent: l })));
      wrap.appendChild(detailEl);
    }

    return el('div', {}, [
      wrap,
      el('div', { class: 'helper', style: 'margin-top:4px;', textContent: '* 坪数は材料体数に含まれません' }),
      missing.length > 0 ? el('div', { class: 'warning danger', textContent: '未記入: ' + missing.join('、') }) : null
    ]);
  }

  async function openComplete(siteId) {
    const site = State.cache.sites.find(s => s.id === siteId);
    if (!site) return;
    const totals = computeSiteTotals(siteId);
    const stock = getStock();

    const body = el('div', {}, [
      el('h2', { textContent: `施工完了：${site.name}` }),
      el('div', { class: 'section-title', textContent: '入力内容の確認' }),
      renderSummary(totals, { showMissing: true, partDates: computePartDates(siteId) }),
      el('div', { class: 'warning info', textContent: `材料 ${totals.totalMaterial}体 は日報入力時に既に在庫から減算されています（残り ${stock}体）。完了処理では在庫は変動しません。` }),
      el('div', { style: 'height: 12px;' }),
      el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn ghost', textContent: 'キャンセル', on: { click: closeModal } }),
        el('button', { class: 'btn success', textContent: '✓ 施工完了として確定',
          on: { click: async () => {
            const prevSite = { ...site };
            const inv = State.cache.invoices.find(i => i.siteId === siteId && i.status === 'pending');
            const prevInv = inv ? { ...inv } : null;
            const action = {
              label: `施工完了: ${site.name}`,
              do: async () => {
                await DB.raw.put('sites', { ...site, status: 'completed', completedAt: Date.now(), totalsSnapshot: totals });
                if (inv) {
                  await DB.raw.put('invoices', { ...inv, status: 'completed', completedAt: Date.now(), totalsSnapshot: totals });
                } else {
                  await DB.invoices.create({ siteId, status: 'completed', completedAt: Date.now(), totalsSnapshot: totals });
                }
              },
              undo: async () => {
                await DB.raw.put('sites', prevSite);
                if (prevInv) await DB.raw.put('invoices', prevInv);
              }
            };
            await UndoStack.perform(action);
            await refreshCache();
            closeModal();
            promptCreateInvoice(siteId);
            renderCalendar(); renderSites(); renderInvoices(); renderStockPill();
          }}})
      ])
    ]);
    openModal(body);
  }

  function promptCreateInvoice(siteId) {
    const site = State.cache.sites.find(s => s.id === siteId);
    const body = el('div', {}, [
      el('h2', { textContent: '施工完了しました 🎉' }),
      el('div', { textContent: '請求書を作成しますか？' }),
      el('div', { class: 'helper', textContent: 'いつでも「請求」タブから作成できます。' }),
      el('div', { style: 'height: 12px;' }),
      el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn ghost', textContent: 'あとで', on: { click: closeModal } }),
        el('button', { class: 'btn', textContent: '請求書を作成', on: { click: async () => {
          // MVP: 状態を「請求済み」に更新（実際の書類生成は今後）
          await DB.sites.update({ ...site, status: 'invoiced' });
          const inv = State.cache.invoices.find(i => i.siteId === siteId);
          if (inv) await DB.invoices.update({ ...inv, status: 'invoiced', invoicedAt: Date.now() });
          await refreshCache();
          closeModal();
          renderSites(); renderInvoices();
          toast('請求済みにしました');
        }}})
      ])
    ]);
    openModal(body);
  }

  // 壁1Fが日報に含まれているかをチェックし、未請求一覧の整合を取る
  // ※ Undoの履歴を汚さないため直接DBを呼ぶ（日報のUndoで自動的に整合が取れる範囲）
  async function syncInvoiceForSite(siteId) {
    const reports = State.cache.reports.filter(r => r.siteId === siteId);
    const hasKabe1f = reports.some(r => Number(r.parts?.kabe1f) > 0);
    const existingInvoice = State.cache.invoices.find(i => i.siteId === siteId);
    const site = State.cache.sites.find(s => s.id === siteId);
    if (!site) return;
    // 「未請求であるべきか」= 壁1F入力済 or 手動フラグ
    const shouldBePending = hasKabe1f || !!site.manuallyPendingInvoice;
    if (shouldBePending && !existingInvoice) {
      await DB.invoices.create({ siteId, status: 'pending' });
      await DB.sites.update({ ...site, hasKabe1f });
      await refreshCache();
      if (hasKabe1f) toast('壁1F入力を検知 → 未請求一覧に追加しました', 2400);
    } else if (!shouldBePending && existingInvoice && existingInvoice.status === 'pending') {
      // 壁1Fも手動フラグも無いなら未請求から外す
      await DB.invoices.remove(existingInvoice.id);
      await DB.sites.update({ ...site, hasKabe1f: false });
      await refreshCache();
    } else if (hasKabe1f !== site.hasKabe1f) {
      await DB.sites.update({ ...site, hasKabe1f });
      await refreshCache();
    }
    // 壁1Fが入力されていれば、ウェブ更新を自動「掲載候補」へ昇格（未更新時のみ）
    if (hasKabe1f) {
      await autoPromoteWebStatusIfNeeded(siteId);
    }
  }

  // ====================== 請求管理 ======================
  function renderInvoices() {
    const pending = $('#invoices-pending');
    const done = $('#invoices-done');
    pending.innerHTML = ''; done.innerHTML = '';

    // 未請求 = 壁1F入力済 or 手動で「請求する」押下 かつ active
    const pendingSiteIds = computeInPendingInvoice();
    const pendingSites = State.cache.sites.filter(s => pendingSiteIds.has(s.id));
    pendingSites.sort(recentOrder('site'));

    const doneInvs = State.cache.invoices.filter(i => i.status !== 'pending');

    if (pendingSites.length === 0) {
      pending.appendChild(el('div', { class: 'empty', textContent: '未請求の現場はありません（壁1F入力済 または 手動で「請求する」を押した現場が表示されます）' }));
    } else {
      pendingSites.forEach(site => {
        const c = State.cache.contractors.find(c => c.id === site.contractorId);
        const totals = computeSiteTotals(site.id);
        const lastReportDate = State.cache.reports
          .filter(r => r.siteId === site.id)
          .map(r => r.date).sort().pop() || '';
        const ws = webStatusOf(site);
        const webBadge = el('button', {
          class: webStatusBadgeClass(ws) + ' web-badge-btn',
          textContent: '📸 ' + webStatusLabel(ws) + ' ▾',
          title: 'タップで変更',
          on: { click: (e) => { e.stopPropagation(); openWebStatusPicker(site.id); } }
        });
        const webDate = (ws === 'published' && site.webUpdatedAt)
          ? el('span', { class: 'sub', style: 'margin-left:6px; font-size:11px;',
              textContent: '更新日 ' + fmtDateSlash(site.webUpdatedAt) }) : null;
        const manualTag = site.manuallyPendingInvoice
          ? el('span', { class: 'badge', style: 'background:#FFB300; color:white; margin-left:4px;', textContent: '手動' })
          : null;
        pending.appendChild(el('div', { class: 'list-item' }, [
          el('div', { style: 'flex:1; min-width:0;' }, [
            el('div', { class: 'title' }, [ document.createTextNode(siteDisplayName(site)), manualTag ]),
            el('div', { class: 'sub', textContent:
              (c ? c.name + ' ・ ' : '') +
              `現状 ${totals.totalMaterial}体（壁1F: ${totals.parts.kabe1f.value}）` +
              (lastReportDate ? ' ・ 最終日報 ' + lastReportDate : '')
            }),
            el('div', { style: 'margin-top:4px; display:flex; align-items:center; flex-wrap:wrap;' }, [ webBadge, webDate ])
          ]),
          el('div', { class: 'actions' }, [
            el('span', { class: 'badge yellow', textContent: '未請求' }),
            el('button', { class: 'btn sm success', textContent: '施工完了', on: { click: () => openComplete(site.id) } }),
            site.manuallyPendingInvoice ? el('button', { class: 'btn sm ghost', textContent: '戻す',
              title: '未請求を取消して進行中に戻す',
              on: { click: () => unmarkSiteAsManuallyPending(site.id) } }) : null
          ])
        ]));
      });
    }

    if (doneInvs.length === 0) {
      done.appendChild(el('div', { class: 'empty', textContent: '完了した請求はありません' }));
    } else {
      doneInvs.sort((a, b) => (b.completedAt||0) - (a.completedAt||0));
      doneInvs.forEach(inv => {
        const site = State.cache.sites.find(s => s.id === inv.siteId);
        if (!site) return;
        const c = State.cache.contractors.find(c => c.id === site.contractorId);
        const totals = computeSiteTotals(inv.siteId);
        const badge = inv.status === 'invoiced'
          ? el('span', { class: 'badge green', textContent: '請求済' })
          : el('span', { class: 'badge blue', textContent: '完了' });
        const ws2 = webStatusOf(site);
        const webBadge2 = el('button', {
          class: webStatusBadgeClass(ws2) + ' web-badge-btn',
          textContent: '📸 ' + webStatusLabel(ws2) + ' ▾',
          title: 'タップで変更',
          on: { click: (e) => { e.stopPropagation(); openWebStatusPicker(site.id); } }
        });
        const webDate2 = (ws2 === 'published' && site.webUpdatedAt)
          ? el('span', { class: 'sub', style: 'margin-left:6px; font-size:11px;',
              textContent: '更新日 ' + fmtDateSlash(site.webUpdatedAt) }) : null;
        done.appendChild(el('div', { class: 'list-item' }, [
          el('div', { style: 'flex:1; min-width:0;' }, [
            el('div', { class: 'title', textContent: siteDisplayName(site) }),
            el('div', { class: 'sub', textContent: (c ? c.name + ' ・ ' : '') + `${totals.totalMaterial}体` + (totals.sotoyaneAmount ? ` / 外屋根${totals.sotoyaneAmount.toLocaleString()}円` : '') }),
            el('div', { style: 'margin-top:4px; display:flex; align-items:center; flex-wrap:wrap;' }, [ webBadge2, webDate2 ])
          ]),
          el('div', { class: 'actions' }, [
            badge,
            inv.status === 'completed'
              ? el('button', { class: 'btn sm', textContent: '請求書作成', on: { click: () => promptCreateInvoice(inv.siteId) } })
              : el('button', { class: 'btn sm ghost', textContent: '詳細', on: { click: () => openSiteDetail(inv.siteId) } }),
            el('button', { class: 'btn sm danger', textContent: '削除', on: { click: async () => {
              if (!confirm(`「${site.name}」を請求完了欄から削除しますか？\n（現場・日報は残ります）`)) return;
              await deleteWithUndo('invoices', inv.id, `請求完了を削除: ${site.name}`);
              await refreshCache();
              renderInvoices();
              toast('請求完了欄から削除しました');
            }}})
          ])
        ]));
      });
    }
  }

  // ====================== クラウド同期 UI ======================
  function renderSyncCard() {
    const body = $('#sync-body');
    if (!body) return;
    body.innerHTML = '';
    const S = global.Sync;
    if (!S) {
      body.appendChild(el('div', { class: 'sync-status warn', textContent: '同期モジュールが読み込まれていません' }));
      return;
    }
    const state = S.state;
    const last = S.lastSyncAt();
    const lastTxt = last ? `${last.getFullYear()}/${pad(last.getMonth()+1)}/${pad(last.getDate())} ${pad(last.getHours())}:${pad(last.getMinutes())}` : '—';

    // ステータス表示
    let statusCls = '', statusText = '';
    if (state === 'unconfigured')      { statusCls = '';      statusText = '未設定（オフラインで動作中）'; }
    else if (state === 'configured')    { statusCls = 'warn';  statusText = 'Firebase 設定済み — ログインしてください'; }
    else if (state === 'syncing')       { statusCls = 'warn';  statusText = '処理中…'; }
    else if (state === 'signed-in')     { statusCls = 'ok';    statusText = `同期中 ✓ ／ 最終同期 ${lastTxt}`; }
    else if (state === 'error')         { statusCls = 'error'; statusText = `エラー: ${S.lastError || '不明'}`; }
    body.appendChild(el('div', { class: 'sync-status ' + statusCls, textContent: statusText }));
    if (S.user) body.appendChild(el('div', { class: 'helper', textContent: `ログイン中: ${S.user.email}` }));

    // 状態別UI
    if (state === 'unconfigured' || state === 'error') {
      // セットアップガイド & 設定フォーム
      const guide = el('div', { class: 'sync-guide' });
      guide.appendChild(el('h4', { textContent: 'セットアップ手順（初回1回だけ）' }));
      const ol = el('ol');
      [
        ['1. ', el('a', { href: 'https://console.firebase.google.com/', target: '_blank', textContent: 'Firebase Console' }), ' で新しいプロジェクトを作成（無料）'],
        ['2. ', '左メニュー「Authentication」→ Sign-in method → 「メール／パスワード」を有効化'],
        ['3. ', '左メニュー「Firestore Database」→ 「データベースの作成」（本番モード推奨）'],
        ['4. ', 'Firestore のルールを次に変更: ', el('br'), el('code', { textContent: 'allow read, write: if request.auth != null && request.auth.uid == userId;' })],
        ['5. ', 'プロジェクト設定 → 「アプリの追加」→ Web（</>）アイコン → アプリを登録 → ', el('strong', { textContent: 'firebaseConfig オブジェクト' }), ' をコピー'],
        ['6. ', '下の入力欄に貼り付け']
      ].forEach(parts => {
        const li = el('li');
        parts.forEach(p => li.appendChild(typeof p === 'string' ? document.createTextNode(p) : p));
        ol.appendChild(li);
      });
      guide.appendChild(ol);
      body.appendChild(guide);

      body.appendChild(el('label', { textContent: 'Firebase 設定（apiKey/authDomain/projectId/appId を含むJSON）' }));
      const ta = el('textarea', { class: 'textarea', id: 'sync-config', placeholder: '{ "apiKey": "AIza...", "authDomain": "...", "projectId": "...", "appId": "..." }', style: 'min-height: 100px; font-family: ui-monospace, monospace; font-size: 12px;' });
      body.appendChild(ta);
      body.appendChild(el('button', { class: 'btn block', textContent: '設定を保存して接続', on: { click: async () => {
        let cfg;
        try {
          let raw = ta.value.trim();
          // よくある「const firebaseConfig = {...};」形式の文字列も許容
          const m = raw.match(/\{[\s\S]*\}/);
          if (m) raw = m[0];
          // JSメタとして評価せず、JSON5的な単一クォート→ダブルクォートに置換
          raw = raw.replace(/'/g, '"');
          // キー名にクォートが無い場合に補う（簡易）
          raw = raw.replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":');
          cfg = JSON.parse(raw);
        } catch (e) {
          alert('JSONを正しく貼り付けてください: ' + e.message);
          return;
        }
        if (!cfg.apiKey || !cfg.projectId) { alert('apiKey と projectId は必須です'); return; }
        global.Sync.saveConfig(cfg);
        await global.Sync.bootWithConfig(cfg);
        renderSyncCard();
      }}}));
    } else if (state === 'configured' || (state === 'signed-in' && !S.user)) {
      // ログイン/サインアップフォーム
      body.appendChild(el('label', { textContent: 'メールアドレス' }));
      body.appendChild(el('input', { class: 'input', id: 'sync-email', type: 'email', placeholder: 'team@example.com' }));
      body.appendChild(el('label', { textContent: 'パスワード（6文字以上）' }));
      body.appendChild(el('input', { class: 'input', id: 'sync-pass', type: 'password' }));
      body.appendChild(el('div', { style: 'height: 8px;' }));
      body.appendChild(el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn block', textContent: 'ログイン', on: { click: async () => {
          const em = $('#sync-email').value.trim(), pw = $('#sync-pass').value;
          if (!em || !pw) { alert('入力してください'); return; }
          try { await global.Sync.signIn(em, pw); }
          catch (e) { alert('ログイン失敗: ' + e.message); }
          renderSyncCard();
        }}}),
        el('button', { class: 'btn ghost block', textContent: '新規登録', on: { click: async () => {
          const em = $('#sync-email').value.trim(), pw = $('#sync-pass').value;
          if (!em || !pw) { alert('入力してください'); return; }
          if (pw.length < 6) { alert('パスワードは6文字以上'); return; }
          try { await global.Sync.signUp(em, pw); toast('アカウントを作成しました'); }
          catch (e) { alert('登録失敗: ' + e.message); }
          renderSyncCard();
        }}})
      ]));
      body.appendChild(el('div', { style: 'height: 8px;' }));
      body.appendChild(el('button', { class: 'btn outline block sm', textContent: 'Firebase設定をリセット', on: { click: () => {
        if (!confirm('Firebase設定を削除します（データは消えません）')) return;
        global.Sync.clearConfig();
        location.reload();
      }}}));
    } else if (state === 'signed-in') {
      body.appendChild(el('div', { class: 'btn-row' }, [
        el('button', { class: 'btn', textContent: '今すぐ同期', on: { click: async () => {
          await global.Sync.pushSnapshot();
          renderSyncCard();
          toast('同期しました');
        }}}),
        el('button', { class: 'btn ghost', textContent: 'ログアウト', on: { click: async () => {
          if (!confirm('ログアウトしますか？（ローカルデータは保持されます）')) return;
          await global.Sync.signOut();
          renderSyncCard();
        }}})
      ]));
      body.appendChild(el('div', { class: 'helper', style: 'margin-top:6px;', textContent: '※ 同じアカウントでログインしている全端末に変更が自動で配信されます（数秒以内）' }));
    }
  }

  // AppBarの同期ピル更新
  function renderSyncPill() {
    const pill = document.getElementById('sync-pill');
    if (!pill) return;
    const S = global.Sync;
    if (!S || S.state === 'unconfigured') { pill.classList.add('hidden'); return; }
    pill.classList.remove('hidden', 'ok', 'warn', 'error');
    if (S.state === 'signed-in') { pill.classList.add('ok'); pill.textContent = '☁ 同期'; pill.title = `最終同期 ${S.lastSyncAt() ? S.lastSyncAt().toLocaleTimeString() : ''}`; }
    else if (S.state === 'error') { pill.classList.add('error'); pill.textContent = '☁ エラー'; }
    else if (S.state === 'syncing') { pill.classList.add('warn'); pill.textContent = '☁ …'; }
    else { pill.classList.add('warn'); pill.textContent = '☁ 未ログイン'; }
  }

  // データ健康パネル: 生の件数 / IDB状態 / 診断情報
  async function renderDataHealthPanel() {
    const panel = document.getElementById('data-health-panel');
    if (!panel) return;
    panel.innerHTML = '';
    // 生の件数（deletedAt含む）
    const rawCounts = {};
    try {
      for (const s of ['sites','contractors','carpenters','dailyReports','invoices','dateNotes','schedules','estimates','deliveries','materials']) {
        rawCounts[s] = (await DB.raw.all(s)).length;
      }
    } catch (e) { rawCounts._error = e.message || String(e); }
    // localStorage genba.* キー数
    let lsCount = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('genba.')) lsCount++;
    }
    // フィンガープリント
    let fp = null;
    try { fp = JSON.parse(localStorage.getItem('genba.lastFingerprint') || 'null'); } catch (e) {}

    const rows = [
      ['🏗 現場（active/completed 合計）', State.cache.sites.length + '件（生: ' + rawCounts.sites + '）'],
      ['🏢 工務店', State.cache.contractors.length + '件（生: ' + rawCounts.contractors + '）'],
      ['👷 大工', State.cache.carpenters.length + '件（生: ' + (rawCounts.carpenters||0) + '）'],
      ['📝 日報', State.cache.reports.length + '件（生: ' + rawCounts.dailyReports + '）'],
      ['💰 請求', State.cache.invoices.length + '件（生: ' + rawCounts.invoices + '）'],
      ['📅 メモ', State.cache.dateNotes.length + '件（生: ' + rawCounts.dateNotes + '）'],
      ['📋 見積', State.cache.estimates.length + '件（生: ' + rawCounts.estimates + '）'],
      ['📦 材料搬入', State.cache.deliveries.length + '件（生: ' + rawCounts.deliveries + '）'],
      ['📊 材料ログ', '—' + '件（生: ' + rawCounts.materials + '）'],
      ['💾 設定キー数', lsCount + '件'],
      ['🌐 表示URL', location.origin + location.pathname],
      ['📱 端末ID', (localStorage.getItem('genba.clientId') || '—').slice(0,20) + '…'],
      ['🗃 DB名', 'genba-saikyo-calendar (v5)']
    ];
    if (fp) rows.push(['⏱ 最終記録', new Date(fp.ts).toLocaleString('ja-JP') + '（現場' + (fp.sites||0) + '/日報' + (fp.reports||0) + '）']);

    const tbl = el('div', { class: 'health-table' });
    rows.forEach(([k, v]) => {
      tbl.appendChild(el('div', { class: 'health-row' }, [
        el('span', { class: 'k', textContent: k }),
        el('span', { class: 'v', textContent: String(v) })
      ]));
    });
    panel.appendChild(tbl);

    // 消失警告
    const h = checkDataHealth();
    if (!h.ok) {
      panel.appendChild(el('div', { class: 'warning danger', style: 'margin-top: 8px;',
        textContent: `⚠ 以前記録された${h.prevTotal}件のデータが現在確認できません。Safariのストレージ制限や別URL経由アクセスの可能性があります。クラウド同期またはJSONバックアップから復元してください。` }));
    }
    panel.appendChild(el('div', { class: 'helper', style: 'margin-top:6px;',
      textContent: '※ 「生」= 論理削除も含む実際のIndexedDB件数。左側 = 画面表示件数。両方0でも古いフィンガープリントがあれば、ストレージが消えた証拠になります。' }));
  }

  // ====================== 設定 ======================
  function renderSettings() {
    renderSyncCard();
    renderDataHealthPanel();
    renderDeliveryHistory();
    $('#set-stock').value = getStock();
    // 材料履歴
    const log = $('#material-log');
    log.innerHTML = '';
    DB.materials.list().then(list => {
      list = list.filter(m => m && !m.deletedAt);
      list.sort((a,b) => (b.id||0) - (a.id||0));
      if (list.length === 0) {
        log.appendChild(el('div', { class: 'empty', textContent: '材料履歴はまだありません' }));
        return;
      }
      list.slice(0, 30).forEach(m => {
        const sign = m.amount >= 0 ? '+' : '';
        log.appendChild(el('div', { class: 'list-item' }, [
          el('div', {}, [
            el('div', { class: 'title', textContent: `${sign}${m.amount} 体（${m.type}）` }),
            el('div', { class: 'sub', textContent: (m.date || '') + (m.note ? ' / ' + m.note : '') })
          ])
        ]));
      });
    });
  }

  // ====================== モーダル ======================
  function openModal(body) {
    const m = $('#modal-body');
    m.innerHTML = '';
    m.appendChild(body);
    $('#modal-bg').classList.remove('hidden');
  }
  function closeModal() {
    $('#modal-bg').classList.add('hidden');
    // 副モーダルも閉じる
    $('#modal2-bg').classList.add('hidden');
  }
  // 副モーダル（部位入力用 - 既存モーダルの上に重ねる）
  function openNested(renderFn) {
    const m = $('#modal2-body');
    m.innerHTML = '';
    renderFn(m);
    $('#modal2-bg').classList.remove('hidden');
  }
  function closeNested() {
    $('#modal2-bg').classList.add('hidden');
  }

  // ====================== バックアップ ======================
  async function exportJSON() {
    const data = await DB.exportAll();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const ts = new Date().toISOString().slice(0,10);
    a.download = `genba-backup-${ts}.json`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(url); a.remove(); }, 1000);
    toast('JSONをダウンロードしました');
  }

  async function importJSON(file) {
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      if (!confirm('現在のデータは全て上書きされます。続行しますか？')) return;
      await DB.importAll(data);
      await refreshCache();
      renderCalendar(); renderSites(); renderContractors(); renderInvoices(); renderSettings(); renderStockPill();
      toast('復元しました');
    } catch (e) {
      alert('復元に失敗しました：' + e.message);
    }
  }

  // ====================== 初期化 ======================
  async function init() {
    // 初期在庫設定
    if (localStorage.getItem(SETTINGS.stock) == null) {
      setStock(DEFAULTS.stock);
      await DB.materials.add({ type: 'init', amount: DEFAULTS.stock, note: '初期在庫' });
    }
    if (localStorage.getItem(SETTINGS.warnYellow) == null) setSetting(SETTINGS.warnYellow, DEFAULTS.warnYellow);
    if (localStorage.getItem(SETTINGS.warnRed) == null)    setSetting(SETTINGS.warnRed, DEFAULTS.warnRed);
    if (localStorage.getItem(SETTINGS.warnRecommend) == null) setSetting(SETTINGS.warnRecommend, DEFAULTS.warnRecommend);

    // 既存レコードに uid / updatedAt を補完（同期マージの前提）
    if (localStorage.getItem('genba.metaBackfilled') !== 'v1') {
      await DB.backfillMeta();
      localStorage.setItem('genba.metaBackfilled', 'v1');
    }
    await refreshCache();
    // 既存日報の在庫マイグレーション（1回限り）
    await migrateLegacyReportMaterials();
    // 期限到来した材料搬入予定を在庫へ自動加算
    await applyDueDeliveries();
    await refreshCache();
    // 2026年1月より前は表示しない
    if (State.calMonth.getFullYear() < CAL_MIN_YEAR ||
        (State.calMonth.getFullYear() === CAL_MIN_YEAR && State.calMonth.getMonth() < CAL_MIN_MONTH)) {
      State.calMonth = new Date(CAL_MIN_YEAR, CAL_MIN_MONTH, 1);
    }
    renderStockPill();
    renderCalendar();
    updateCalNavButtons();

    // タブナビ
    $$('.tabbar button').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));
    // カレンダー（2026年1月以前への移動は不可）
    const MIN_YEAR = 2026, MIN_MONTH = 0; // 2026年1月
    $('#cal-prev').addEventListener('click', () => {
      const y = State.calMonth.getFullYear(), m = State.calMonth.getMonth();
      if (y < MIN_YEAR || (y === MIN_YEAR && m <= MIN_MONTH)) {
        toast('2026年1月より前には移動できません');
        return;
      }
      State.calMonth.setMonth(m - 1); renderCalendar(); updateCalNavButtons();
    });
    $('#cal-next').addEventListener('click', () => { State.calMonth.setMonth(State.calMonth.getMonth()+1); renderCalendar(); updateCalNavButtons(); });
    // 「＋追加」：常に新規メモカードとして保存（同じ日に何枚でも）
    $('#day-memo-save').addEventListener('click', async () => {
      const dk = $('#day-memo').dataset.date;
      const text = $('#day-memo').value.trim();
      if (!dk) return;
      if (!text) { toast('メモ本文を入力してください'); return; }
      const heart = $('#day-memo-heart');
      const fav = heart?.dataset.on === '1';
      await createWithUndo('dateNotes', (v) => DB.dateNotes.create(v),
        { date: dk, text, favorite: fav, createdAt: Date.now(), updatedAt: Date.now() },
        `メモ追加: ${dk}`);
      await refreshCache();
      // 入力欄＆ハートをリセット
      $('#day-memo').value = '';
      if (heart) { heart.classList.remove('on'); heart.textContent = '♡'; heart.dataset.on = '0'; }
      renderMemoCards(dk);
      renderCalendar();
      renderMemoHints(dk);
      toast(fav ? 'メモを追加 ♥' : 'メモを追加しました');
    });
    // 入力欄のハート（次に追加するメモに反映）
    $('#day-memo-heart').addEventListener('click', () => {
      const btn = $('#day-memo-heart');
      const cur = btn.dataset.on === '1';
      btn.dataset.on = cur ? '0' : '1';
      btn.classList.toggle('on', !cur);
      btn.textContent = !cur ? '♥' : '♡';
    });
    // 入力中: 自動計算 ＋ 〈〉ヒント更新
    $('#day-memo').addEventListener('input', () => {
      autoCalc($('#day-memo'));
      const dk = $('#day-memo').dataset.date;
      if (dk) renderMemoHints(dk);
    });
    $('#add-schedule').addEventListener('click', () => {
      const dk = $('#day-memo').dataset.date || State.selectedDate;
      if (dk) openScheduleForm(dk);
    });
    $('#add-delivery').addEventListener('click', () => {
      const dk = $('#day-memo').dataset.date || State.selectedDate;
      if (dk) openDeliveryForm(dk);
    });

    // 戻る・進む
    $('#btn-undo').addEventListener('click', () => UndoStack.undo());
    $('#btn-redo').addEventListener('click', () => UndoStack.redo());
    // キーボードショートカット (Mac/PC)
    document.addEventListener('keydown', (e) => {
      const meta = e.metaKey || e.ctrlKey;
      if (meta && e.key === 'z' && !e.shiftKey) { e.preventDefault(); UndoStack.undo(); }
      else if (meta && (e.key === 'y' || (e.key === 'z' && e.shiftKey))) { e.preventDefault(); UndoStack.redo(); }
    });
    UndoStack.updateButtons();

    // 現場
    $('#add-site').addEventListener('click', () => openSiteForm());
    // 工務店
    $('#add-contractor').addEventListener('click', () => openContractorForm());
    // 見積もり
    $('#add-estimate').addEventListener('click', () => openEstimateForm());
    $('#estimate-search').addEventListener('input', () => renderEstimates());
    // お気に入り検索
    $('#favorite-search').addEventListener('input', () => renderFavorites());

    // 設定
    $('#set-stock-save').addEventListener('click', async () => {
      const v = Number($('#set-stock').value);
      if (!Number.isFinite(v) || v < 0) { alert('正の数値を入力してください'); return; }
      const delta = v - getStock();
      if (delta !== 0) {
        await changeStock(delta, { type: 'adjust', note: '手動調整' });
      }
      renderSettings();
      toast('在庫を更新しました');
    });
    $('#add-stock-btn').addEventListener('click', async () => {
      const v = Number($('#add-stock').value);
      if (!Number.isFinite(v) || v <= 0) { alert('正の数値を入力してください'); return; }
      await changeStock(v, { type: 'purchase', note: '入庫' });
      $('#add-stock').value = '';
      renderSettings();
      toast(`${v}体を入庫しました`);
    });
    $('#export-json').addEventListener('click', exportJSON);
    $('#import-json').addEventListener('click', () => $('#import-file').click());
    $('#import-file').addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      if (f) importJSON(f);
      e.target.value = '';
    });
    $('#wipe-all').addEventListener('click', async () => {
      if (!confirm('全データを削除します。本当によろしいですか？')) return;
      if (!confirm('最終確認：全データを削除します（論理削除のため、JSONバックアップやクラウドからは復元可能です）。続行しますか？')) return;
      // 物理削除でなく論理削除（deletedAt）— 復元可能にするため
      const ts = Date.now();
      for (const store of ['contractors','sites','dailyReports','invoices','dateNotes','schedules','estimates','deliveries','materials']) {
        const recs = await DB.raw.all(store);
        for (const r of recs) {
          if (r && !r.deletedAt) await DB.raw.put(store, { ...r, deletedAt: ts, updatedAt: ts });
        }
      }
      setStock(DEFAULTS.stock);
      await DB.materials.add({ type: 'init', amount: DEFAULTS.stock, note: '初期化' });
      // Undo履歴はクリア（大量操作のため）
      UndoStack.undoList = []; UndoStack.redoList = []; UndoStack.updateButtons();
      await refreshCache();
      renderStockPill(); renderCalendar(); renderSites(); renderContractors(); renderInvoices(); renderSettings();
      notifySyncPush();
      toast('全データを削除しました');
    });

    // モーダル
    $('#modal-bg').addEventListener('click', (e) => { if (e.target === $('#modal-bg')) closeModal(); });
    $('#modal-close').addEventListener('click', closeModal);
    $('#modal2-bg').addEventListener('click', (e) => { if (e.target === $('#modal2-bg')) closeNested(); });
    $('#modal2-close').addEventListener('click', closeNested);

    // 初期選択日
    selectDate(toDateKey(new Date()));

    // データ健康チェック — 前回よりデータが激減していれば警告バナー表示
    const health = checkDataHealth();
    if (!health.ok) {
      // 上部に永続的な警告バナーを表示
      const wb = document.getElementById('data-health-banner');
      if (wb) {
        wb.classList.remove('hidden');
        const hasSync = localStorage.getItem('genba.firebaseConfig');
        wb.innerHTML = '';
        wb.appendChild(el('span', {
          textContent: `⚠ 以前あったデータ（現場${health.prev.sites||0}件・日報${health.prev.reports||0}件など）が見当たりません。`
        }));
        if (hasSync) {
          wb.appendChild(el('button', { class: 'btn sm', style: 'margin-left:8px;',
            textContent: '☁ クラウドから復元',
            on: { click: async () => {
              switchView('settings');
              toast('クラウド同期タブでログインすると自動復元します', 4000);
            }}}));
        } else {
          wb.appendChild(el('button', { class: 'btn sm', style: 'margin-left:8px;',
            textContent: 'JSONから復元',
            on: { click: () => { switchView('settings'); toast('バックアップJSONを選択してください', 3500); $('#import-json').click(); } }
          }));
        }
      }
      console.warn('[Data Health] 以前:', health.prev, '/ 現在:', health.curr);
    }

    // ===== クラウド同期 =====
    if (global.Sync) {
      // 状態が変わったらピル/設定画面を更新
      global.Sync.onChange(() => {
        renderSyncPill();
        if (State.view === 'settings') renderSyncCard();
      });
      // リモートからスナップショットを受信したら再描画
      window.addEventListener('genba:sync:remote-update', async () => {
        await refreshCache();
        rerenderAll();
        renderMemoCards(State.selectedDate || DB.today());
        // Undo履歴はリモート反映で意味不明になるのでクリア
        UndoStack.undoList = [];
        UndoStack.redoList = [];
        UndoStack.updateButtons();
        toast('クラウドから新しいデータを受信しました', 2400);
      });
      // 初期化
      global.Sync.init().then(() => renderSyncPill());
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
