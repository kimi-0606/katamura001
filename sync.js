// sync.js — Firebase Firestore リアルタイム同期モジュール
// 仕組み: 全データを「スナップショット」として 1 つの Firestore ドキュメントに保存し、
//        端末間で setDoc / onSnapshot により双方向同期する。
// 同じ Firebase アカウント（uid）でログインしている端末は全て同じデータを共有する。
(function (global) {
  'use strict';

  const CONFIG_KEY = 'genba.firebaseConfig';
  const LAST_SYNC_KEY = 'genba.lastSyncTs';

  // この端末固有のID。自分の書込で onSnapshot が発火したとき echo を抑止する
  const CLIENT_ID = (() => {
    let c = localStorage.getItem('genba.clientId');
    if (!c) {
      c = 'c_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
      localStorage.setItem('genba.clientId', c);
    }
    return c;
  })();

  const Sync = {
    state: 'unconfigured',  // 'unconfigured' | 'configured' | 'signed-in' | 'syncing' | 'error'
    user: null,
    app: null,
    auth: null,
    db: null,
    unsub: null,
    listeners: new Set(),
    lastError: null,
    pushTimer: null,
    suppressNextRemote: false,
    paused: false,

    // ----- 設定の保存/読出 -----
    saveConfig(config) { localStorage.setItem(CONFIG_KEY, JSON.stringify(config)); },
    loadConfig() { try { return JSON.parse(localStorage.getItem(CONFIG_KEY) || 'null'); } catch { return null; } },
    clearConfig() { localStorage.removeItem(CONFIG_KEY); },

    // ----- 状態変更通知 -----
    setState(s, err = null) {
      this.state = s;
      this.lastError = err;
      this.listeners.forEach(fn => { try { fn(s, err); } catch (e) { /* noop */ } });
    },
    onChange(fn) {
      this.listeners.add(fn);
      // 初回 immediate
      try { fn(this.state, this.lastError); } catch (e) {}
      return () => this.listeners.delete(fn);
    },

    // ----- 初期化 -----
    async init() {
      if (!global.FB) {
        // Firebase SDKが未読込なら readyイベント待ち
        await new Promise((res) => {
          if (global.FB) { res(); return; }
          window.addEventListener('firebase:ready', res, { once: true });
          setTimeout(res, 6000); // タイムアウト
        });
      }
      if (!global.FB) {
        this.setState('error', 'Firebase SDK の読込に失敗しました（オフライン？）');
        return;
      }
      const config = this.loadConfig();
      if (!config) { this.setState('unconfigured'); return; }
      await this.bootWithConfig(config);
    },

    async bootWithConfig(config) {
      try {
        this.app = global.FB.initializeApp(config);
        this.auth = global.FB.getAuth(this.app);
        // ローカル永続化（ブラウザを閉じても残す）
        try { await global.FB.setPersistence(this.auth, global.FB.browserLocalPersistence); } catch (e) {}
        this.db = global.FB.getFirestore(this.app);
        // ★IndexedDBでオフライン永続化を有効化
        try { await global.FB.enableIndexedDbPersistence(this.db); } catch (e) { /* 既に有効など */ }

        global.FB.onAuthStateChanged(this.auth, (user) => {
          this.user = user;
          if (user) {
            this.setState('signed-in');
            this.startListener();
            // 初回プルで最新を取り込む
            this.initialSync();
          } else {
            this.stopListener();
            this.setState('configured');
          }
        });
      } catch (e) {
        console.error('[Sync] init失敗', e);
        this.setState('error', e.message || String(e));
      }
    },

    // ----- 認証 -----
    async signIn(email, password) {
      this.setState('syncing');
      try { await global.FB.signInWithEmailAndPassword(this.auth, email, password); }
      catch (e) { this.setState('configured', e.message); throw e; }
    },
    async signUp(email, password) {
      this.setState('syncing');
      try { await global.FB.createUserWithEmailAndPassword(this.auth, email, password); }
      catch (e) { this.setState('configured', e.message); throw e; }
    },
    async signOut() {
      try { await global.FB.signOut(this.auth); } catch (e) {}
    },

    // ----- 同期ロジック -----
    docRef() {
      if (!this.user || !this.db) return null;
      return global.FB.doc(this.db, 'workspaces', this.user.uid);
    },

    // 初回サインイン時：リモートをローカルへマージ → マージ結果をプッシュ
    async initialSync() {
      const ref = this.docRef();
      if (!ref) return;
      try {
        const snap = await global.FB.getDoc(ref);
        if (snap.exists()) {
          await this.applyRemoteSnapshot(snap.data());
        }
        // マージ後の状態（ローカル独自分を含む）をリモートへ反映
        await this.pushSnapshot();
        localStorage.setItem(LAST_SYNC_KEY, String(Date.now()));
      } catch (e) {
        console.warn('[Sync] initialSync 失敗:', e);
      }
    },

    // ローカル変更後にコールする（デバウンスで連発を1つに）
    schedulePush(delay = 600) {
      if (this.paused) return;
      if (this.state !== 'signed-in') return;
      clearTimeout(this.pushTimer);
      this.pushTimer = setTimeout(() => this.pushSnapshot(), delay);
    },

    // ローカル全データをリモートへ反映。先にリモートを取り込み、取りこぼし＆空上書きを防ぐ
    async pushSnapshot() {
      const ref = this.docRef();
      if (!ref) return;
      try {
        // 1) 先にリモートをローカルへマージ（他端末の変更を取りこぼさない）
        let remoteExisted = false;
        try {
          const snap = await global.FB.getDoc(ref);
          if (snap.exists()) {
            remoteExisted = true;
            const rdata = snap.data();
            if (rdata && rdata.data && rdata.writerId !== CLIENT_ID) {
              const res = await global.DB.mergeAll(JSON.parse(rdata.data));
              if (res && res.applied > 0) {
                global.dispatchEvent(new CustomEvent('genba:sync:remote-update'));
              }
            }
          }
        } catch (e) { /* オフライン等。続行 */ }

        // 2) マージ済みローカルをエクスポート
        const data = await global.DB.exportAll();

        // 3) 空データガード: ローカルが全ストア空 かつ リモートに既存データがある → 上書きしない
        const STORE_KEYS = ['contractors','sites','dailyReports','invoices','dateNotes','schedules','estimates','deliveries'];
        const isEmpty = !STORE_KEYS.some(k => Array.isArray(data[k]) && data[k].length > 0);
        if (isEmpty && remoteExisted) {
          console.warn('[Sync] ローカルが空のためpushを中止（リモートデータ保護）');
          return;
        }

        // 4) リモートへ書き込み
        await global.FB.setDoc(ref, {
          data: JSON.stringify(data),
          updatedAt: Date.now(),
          writerId: CLIENT_ID
        });
        localStorage.setItem(LAST_SYNC_KEY, String(Date.now()));
        this.notifyListeners();
      } catch (e) {
        console.error('[Sync] pushSnapshot 失敗:', e);
      }
    },

    notifyListeners() {
      // UIに最終同期時刻を反映するだけ
      this.listeners.forEach(fn => { try { fn(this.state, this.lastError); } catch (e) {} });
    },

    startListener() {
      this.stopListener();
      const ref = this.docRef();
      if (!ref) return;
      this.unsub = global.FB.onSnapshot(ref, async (snap) => {
        if (!snap.exists()) return;
        const data = snap.data();
        // 自分の書込は無視（echo抑制）
        if (data.writerId === CLIENT_ID) return;
        await this.applyRemoteSnapshot(data);
      }, (err) => {
        console.warn('[Sync] onSnapshot error:', err);
      });
    },

    stopListener() {
      if (this.unsub) { try { this.unsub(); } catch (e) {} this.unsub = null; }
    },

    // リモートのスナップショットをローカルへ「マージ」する（置換ではない）
    // updatedAt が新しいレコードを優先。ローカルにしかないデータは保持。
    async applyRemoteSnapshot(docData) {
      try {
        const payload = JSON.parse(docData.data || '{}');
        this.paused = true;
        const res = await global.DB.mergeAll(payload);
        localStorage.setItem(LAST_SYNC_KEY, String(Date.now()));
        if (res && res.applied > 0) {
          global.dispatchEvent(new CustomEvent('genba:sync:remote-update'));
        }
      } catch (e) {
        console.error('[Sync] applyRemoteSnapshot 失敗:', e);
      } finally {
        setTimeout(() => { this.paused = false; }, 120);
      }
    },

    lastSyncAt() {
      const ts = Number(localStorage.getItem(LAST_SYNC_KEY) || 0);
      return ts ? new Date(ts) : null;
    },

    clientId: CLIENT_ID
  };

  global.Sync = Sync;
})(window);
