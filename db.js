// db.js - IndexedDB ラッパー (現場最強カレンダー)
// 10年分使えるよう、シンプル&拡張容易な構造で設計
(function (global) {
  'use strict';

  const DB_NAME = 'genba-saikyo-calendar';
  const DB_VERSION = 5;  // v2: dateNotes / v3: estimates / v4: deliveries / v5: carpenters（大工）

  // ストア定義
  const STORES = {
    contractors:    { key: 'id', autoIncrement: true, indexes: [['name', 'name', { unique: false }]] },
    sites:          { key: 'id', autoIncrement: true, indexes: [
                        ['contractorId', 'contractorId', { unique: false }],
                        ['status',       'status',       { unique: false }],
                        ['name',         'name',         { unique: false }]
                      ] },
    dailyReports:   { key: 'id', autoIncrement: true, indexes: [
                        ['siteId', 'siteId', { unique: false }],
                        ['date',   'date',   { unique: false }]
                      ] },
    materials:      { key: 'id', autoIncrement: true, indexes: [
                        ['date',   'date',   { unique: false }],
                        ['type',   'type',   { unique: false }],
                        ['siteId', 'siteId', { unique: false }]
                      ] },
    invoices:       { key: 'id', autoIncrement: true, indexes: [
                        ['siteId', 'siteId', { unique: false }],
                        ['status', 'status', { unique: false }]
                      ] },
    // v2: 1日複数メモ対応。idで一意に、dateはインデックス
    dateNotes:      { key: 'id', autoIncrement: true, indexes: [
                        ['date', 'date', { unique: false }]
                      ] },
    schedules:      { key: 'id', autoIncrement: true, indexes: [
                        ['date',   'date',   { unique: false }],
                        ['siteId', 'siteId', { unique: false }]
                      ] },
    // v3: 見積もり依頼
    estimates:      { key: 'id', autoIncrement: true, indexes: [
                        ['status',       'status',       { unique: false }],
                        ['contractorId', 'contractorId', { unique: false }],
                        ['date',         'date',         { unique: false }]
                      ] },
    // v4: 材料搬入（予定 / 搬入済）
    deliveries:     { key: 'id', autoIncrement: true, indexes: [
                        ['date',    'date',    { unique: false }],
                        ['applied', 'applied', { unique: false }]
                      ] },
    // v5: 大工さん（工務店ごと）
    carpenters:     { key: 'id', autoIncrement: true, indexes: [
                        ['contractorId', 'contractorId', { unique: false }],
                        ['name',         'name',         { unique: false }]
                      ] }
  };

  let _dbPromise = null;

  function open() {
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = req.result;
        const oldVer = e.oldVersion || 0;
        const tx = req.transaction; // versionchange transaction

        // 1) 新規ストア作成（既存のものはスキップ）
        Object.entries(STORES).forEach(([name, def]) => {
          if (!db.objectStoreNames.contains(name)) {
            const opts = { keyPath: def.key };
            if (def.autoIncrement) opts.autoIncrement = true;
            const store = db.createObjectStore(name, opts);
            (def.indexes || []).forEach(([iname, kpath, opts2]) => {
              store.createIndex(iname, kpath, opts2 || {});
            });
          }
        });

        // 2) v1 → v2 マイグレーション: dateNotes (keyPath: 'date') → (keyPath: 'id', date index)
        if (oldVer < 2 && db.objectStoreNames.contains('dateNotes')) {
          try {
            const oldStore = tx.objectStore('dateNotes');
            if (oldStore.keyPath === 'date') {
              // 既存データを読み出してから再作成
              const collected = [];
              const cursorReq = oldStore.openCursor();
              cursorReq.onsuccess = (evt) => {
                const cursor = evt.target.result;
                if (cursor) {
                  collected.push(cursor.value);
                  cursor.continue();
                } else {
                  // 全件取得完了 → ストア再作成
                  db.deleteObjectStore('dateNotes');
                  const newStore = db.createObjectStore('dateNotes', { keyPath: 'id', autoIncrement: true });
                  newStore.createIndex('date', 'date', { unique: false });
                  collected.forEach(item => {
                    const nv = { ...item };
                    delete nv.id; // 念のため
                    newStore.add(nv);
                  });
                }
              };
            }
          } catch (err) {
            console.warn('[DB] migration v1→v2 failed (continuing):', err);
          }
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror   = () => reject(req.error);
      req.onblocked = () => console.warn('[DB] open blocked');
    });
    return _dbPromise;
  }

  function tx(storeNames, mode = 'readonly') {
    return open().then((db) => {
      const t = db.transaction(storeNames, mode);
      return { t, stores: Array.isArray(storeNames)
        ? storeNames.reduce((m,n)=>{m[n]=t.objectStore(n);return m;},{})
        : t.objectStore(storeNames) };
    });
  }

  function req2promise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror   = () => reject(req.error);
    });
  }

  // 汎用CRUD
  async function add(store, value)  { const {stores} = await tx(store, 'readwrite'); return req2promise(stores.add(value)); }
  async function put(store, value)  { const {stores} = await tx(store, 'readwrite'); return req2promise(stores.put(value)); }
  async function get(store, key)    { const {stores} = await tx(store); return req2promise(stores.get(key)); }
  async function del(store, key)    { const {stores} = await tx(store, 'readwrite'); return req2promise(stores.delete(key)); }
  async function all(store)         {
    const {stores} = await tx(store);
    return req2promise(stores.getAll());
  }
  async function clear(store)       { const {stores} = await tx(store, 'readwrite'); return req2promise(stores.clear()); }

  async function byIndex(store, indexName, value) {
    const {stores} = await tx(store);
    const idx = stores.index(indexName);
    return req2promise(idx.getAll(value));
  }

  // ===== uid / メタ情報 =====
  // 端末を跨いでレコードを一意に識別するためのID（autoIncrementのidは端末ローカル専用）
  function genUid() {
    return 'u-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 11);
  }
  // 新規レコードに uid / createdAt / updatedAt を付与
  function withMeta(data) {
    const now = Date.now();
    return { uid: genUid(), createdAt: now, updatedAt: now, ...data };
  }

  // ===== 高レベルAPI =====

  // 工務店
  const contractors = {
    list:   () => all('contractors'),
    get:    (id) => get('contractors', id),
    create: (data) => add('contractors', withMeta(data)),
    update: (data) => put('contractors', data),
    remove: (id) => del('contractors', id)
  };

  // 大工さん（工務店に紐付く）
  const carpenters = {
    list:          () => all('carpenters'),
    byContractor:  (cid) => byIndex('carpenters', 'contractorId', cid),
    get:           (id) => get('carpenters', id),
    create:        (data) => add('carpenters', withMeta(data)),
    update:        (data) => put('carpenters', data),
    remove:        (id) => del('carpenters', id)
  };

  // 現場
  const sites = {
    list:   () => all('sites'),
    listActive:    () => byIndex('sites', 'status', 'active'),
    listCompleted: () => byIndex('sites', 'status', 'completed'),
    listInvoiced:  () => byIndex('sites', 'status', 'invoiced'),
    byContractor:  (cid) => byIndex('sites', 'contractorId', cid),
    get:    (id) => get('sites', id),
    create: (data) => add('sites', withMeta({
      name: '',                  // 施主名（例: 田中様）
      contractorId: null,
      carpenterId: null,         // v5: 大工さん（工務店に紐付く）
      address: '',
      memo: '',
      status: 'active',          // active / pending_invoice / completed / invoiced
      hasKabe1f: false,          // 壁1F入力済みフラグ（請求対象判定）
      manuallyPendingInvoice: false, // 手動で「請求する」を押した現場（壁1F無くても未請求へ）
      completedAt: null,
      photos: [],                // v5: 外観写真（base64 dataURL）最大2枚
      webStatus: 'unpublished',  // 'unpublished'(未更新) | 'candidate'(掲載候補) | 'published'(更新済み)
      webStatusUpdatedAt: null,
      webUpdatedAt: null,        // 更新済みに切り替えた日時
      ...data
    })),
    update: (data) => put('sites', data),
    remove: (id) => del('sites', id)
  };

  // 日報
  const reports = {
    list: () => all('dailyReports'),
    bySite: (siteId) => byIndex('dailyReports', 'siteId', siteId),
    byDate: (date)   => byIndex('dailyReports', 'date', date),
    get:    (id) => get('dailyReports', id),
    create: (data) => add('dailyReports', withMeta(data)),
    update: (data) => put('dailyReports', data),
    remove: (id) => del('dailyReports', id)
  };

  // 材料履歴 (type: 'init' | 'purchase' | 'consume' | 'adjust')
  const materials = {
    list: () => all('materials'),
    add:  (data) => add('materials', withMeta({ date: today(), ...data })),
    remove: (id) => del('materials', id),
    clear: () => clear('materials')
  };

  // 請求
  const invoices = {
    list: () => all('invoices'),
    pending:   () => byIndex('invoices', 'status', 'pending'),
    completed: () => byIndex('invoices', 'status', 'completed'),
    bySite:    (sid) => byIndex('invoices', 'siteId', sid),
    create: (data) => add('invoices', withMeta({ status: 'pending', ...data })),
    update: (data) => put('invoices', data),
    remove: (id) => del('invoices', id)
  };

  // 日付メモ（v2: 1日複数メモ対応）
  const dateNotes = {
    list:   () => all('dateNotes'),
    byDate: (date) => byIndex('dateNotes', 'date', date),
    get:    (id) => get('dateNotes', id),
    create: (data) => add('dateNotes', withMeta(data)),
    update: (data) => put('dateNotes', data),
    remove: (id) => del('dateNotes', id)
  };

  // 見積もり依頼 (status: 'pending'(未定) | 'accepted'(○) | 'rejected'(×))
  const estimates = {
    list:     () => all('estimates'),
    byStatus: (s) => byIndex('estimates', 'status', s),
    get:      (id) => get('estimates', id),
    create:   (data) => add('estimates', withMeta({ status: 'pending', ...data })),
    update:   (data) => put('estimates', data),
    remove:   (id) => del('estimates', id)
  };

  // 材料搬入 (applied: 0=予定 / 1=搬入済)
  const deliveries = {
    list:   () => all('deliveries'),
    byDate: (date) => byIndex('deliveries', 'date', date),
    get:    (id) => get('deliveries', id),
    create: (data) => add('deliveries', withMeta({ applied: 0, ...data })),
    update: (data) => put('deliveries', data),
    remove: (id) => del('deliveries', id)
  };

  // 予定（カレンダー用）
  const schedules = {
    list: () => all('schedules'),
    byDate: (date) => byIndex('schedules', 'date', date),
    bySite: (siteId) => byIndex('schedules', 'siteId', siteId),
    create: (data) => add('schedules', withMeta(data)),
    update: (data) => put('schedules', data),
    remove: (id) => del('schedules', id)
  };

  function today() {
    const d = new Date();
    const z = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${z(d.getMonth()+1)}-${z(d.getDate())}`;
  }

  // ===== バックアップ / 復元 =====
  async function exportAll() {
    const out = { _meta: { name: DB_NAME, version: DB_VERSION, exportedAt: new Date().toISOString() }};
    for (const s of Object.keys(STORES)) {
      out[s] = await all(s);
    }
    // localStorage設定も含める
    out.settings = {};
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('genba.')) {
        out.settings[k] = localStorage.getItem(k);
      }
    }
    return out;
  }

  async function importAll(data) {
    if (!data || !data._meta) throw new Error('不正なバックアップファイルです');
    // 全ストアをクリアして上書き
    for (const s of Object.keys(STORES)) {
      if (Array.isArray(data[s])) {
        await clear(s);
        const {stores} = await tx(s, 'readwrite');
        for (const item of data[s]) {
          // keyが含まれている場合はput
          stores.put(item);
        }
      }
    }
    // 設定復元
    if (data.settings && typeof data.settings === 'object') {
      Object.entries(data.settings).forEach(([k,v]) => {
        localStorage.setItem(k, v);
      });
    }
    return true;
  }

  async function wipeAll() {
    for (const s of Object.keys(STORES)) {
      await clear(s);
    }
  }

  // ===== マージ（端末間同期用） =====
  // uid をキーに、updatedAt が新しいレコードを優先して取り込む。
  // ローカルに無い uid は新規追加（idはローカルで再採番）。空データでの上書きはしない。
  async function mergeAll(data) {
    if (!data) return { applied: 0 };
    let applied = 0;
    for (const s of Object.keys(STORES)) {
      const incoming = Array.isArray(data[s]) ? data[s] : [];
      if (incoming.length === 0) continue;
      const keyPath = STORES[s].key;
      const localRecs = await all(s);
      const byUid = new Map();
      localRecs.forEach(r => { if (r && r.uid != null) byUid.set(r.uid, r); });
      const seen = new Set();
      const { stores } = await tx(s, 'readwrite');
      for (const rrec of incoming) {
        if (!rrec || rrec.uid == null) continue;     // uidが無いレコードは安全のためスキップ
        if (seen.has(rrec.uid)) continue;            // 同一スナップショット内の重複防止
        seen.add(rrec.uid);
        const existing = byUid.get(rrec.uid);
        if (!existing) {
          // 新規 — idはローカルで再採番（端末間のid衝突回避）
          const toInsert = { ...rrec };
          delete toInsert[keyPath];
          stores.add(toInsert);
          applied++;
        } else {
          const ru = rrec.updatedAt || 0;
          const lu = existing.updatedAt || 0;
          if (ru > lu) {
            // 既存ローカルレコードのidを維持して上書き
            stores.put({ ...rrec, [keyPath]: existing[keyPath] });
            applied++;
          }
        }
      }
    }
    // 設定のマージ（settingsUpdatedAt が新しい方を採用）
    if (data.settings && typeof data.settings === 'object') {
      const rTs = Number(data.settings['genba.settingsUpdatedAt'] || 0);
      const lTs = Number(localStorage.getItem('genba.settingsUpdatedAt') || 0);
      if (rTs > lTs) {
        Object.entries(data.settings).forEach(([k, v]) => localStorage.setItem(k, v));
      }
    }
    return { applied };
  }

  // 既存レコード（uid/updatedAt未設定）に決定論的なuidとupdatedAtを補完
  // ※ 同期前の全端末で同じ結果になるよう、uidは 'L-{store}-{id}' の固定式
  async function backfillMeta() {
    for (const s of Object.keys(STORES)) {
      const recs = await all(s);
      let pending = [];
      recs.forEach(r => {
        if (!r) return;
        let changed = false;
        if (r.uid == null)       { r.uid = 'L-' + s + '-' + r[STORES[s].key]; changed = true; }
        if (r.updatedAt == null) { r.updatedAt = r.createdAt || r.appliedAt || 1; changed = true; }
        if (changed) pending.push(r);
      });
      if (pending.length) {
        const { stores } = await tx(s, 'readwrite');
        pending.forEach(r => stores.put(r));
      }
    }
  }

  // 公開
  global.DB = {
    open, raw: { add, put, get, del, all, clear, byIndex },
    contractors, carpenters, sites, reports, materials, invoices, dateNotes, schedules, estimates, deliveries,
    exportAll, importAll, mergeAll, backfillMeta, wipeAll, today, genUid
  };
})(window);
