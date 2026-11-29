/* 로컬 캐시 (IndexedDB) — 오프라인에서도 타임라인·검색이 동작하도록
   v2: 녹음 중 청크를 적립하는 parts 저장소 추가(앱이 꺼져도 녹음을 살릴 수 있게) */
const DB_NAME = "hemory";
const DB_VER = 2;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("records")) db.createObjectStore("records", { keyPath: "id" });
      if (!db.objectStoreNames.contains("pending")) db.createObjectStore("pending", { keyPath: "id" });
      if (!db.objectStoreNames.contains("kv")) db.createObjectStore("kv", { keyPath: "k" });
      if (!db.objectStoreNames.contains("parts")) db.createObjectStore("parts", { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

let _db = null;
async function db() { if (!_db) _db = await openDB(); return _db; }

function tx(store, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    try { out = fn(s); } catch (e) { reject(e); return; }
    t.oncomplete = () => resolve(out?.result !== undefined ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

export const store = {
  async allRecords() { return (await tx("records", "readonly", (s) => s.getAll())) || []; },

  async putRecords(recs) {
    if (!recs?.length) return;
    await tx("records", "readwrite", (s) => { recs.forEach((r) => s.put(r)); });
  },

  async deleteRecords(ids) {
    if (!ids?.length) return;
    await tx("records", "readwrite", (s) => { ids.forEach((id) => s.delete(id)); });
  },

  async replaceAll(recs) {
    await tx("records", "readwrite", (s) => { s.clear(); recs.forEach((r) => s.put(r)); });
  },

  async clearAll() {
    await tx("records", "readwrite", (s) => { s.clear(); });
    await tx("pending", "readwrite", (s) => { s.clear(); });
    await tx("parts", "readwrite", (s) => { s.clear(); });
  },

  async getKV(k, d = null) {
    const row = await tx("kv", "readonly", (s) => s.get(k));
    return row ? row.v : d;
  },
  async setKV(k, v) { await tx("kv", "readwrite", (s) => s.put({ k, v })); },
  async delKV(k) { await tx("kv", "readwrite", (s) => s.delete(k)); },

  /* 업로드 대기 (오프라인) */
  async pendingAll() { return (await tx("pending", "readonly", (s) => s.getAll())) || []; },
  async pendingCount() { return Number(await tx("pending", "readonly", (s) => s.count())) || 0; },
  async pendingGet(id) { return (await tx("pending", "readonly", (s) => s.get(id))) || null; },
  async pendingPut(item) { await tx("pending", "readwrite", (s) => s.put(item)); },
  async pendingDel(id) { await tx("pending", "readwrite", (s) => s.delete(id)); },
  async pendingDelBase(base) {
    if (!base) return;
    const all = await this.pendingAll();
    for (const it of all) { const id = String(it.id || ""); if (id === base || id.startsWith(base + ".")) await this.pendingDel(it.id); }  // v1.8: 접두사 오삭제 방지
  },

  /* 녹음 중 청크 적립 — 한 덩어리씩 append 만 한다(전체 재기록 없음) */
  async partPut(id, blob, extra = {}) {
    if (!blob || !blob.size) return;
    await tx("parts", "readwrite", (s) => s.put({ id, blob, at: Date.now(), ...extra }));
  },
  async partAll(session = "current") {
    const rows = (await tx("parts", "readonly", (s) => s.getAll())) || [];
    return rows.filter((r) => String(r.id).startsWith(session + ":")).sort((a, b) => (a.at || 0) - (b.at || 0));
  },
  async partClear(session = "current") {
    const rows = await this.partAll(session);
    if (!rows.length) return;
    await tx("parts", "readwrite", (s) => { rows.forEach((r) => s.delete(r.id)); });
  },
  async partCount(session = "current") {
    return (await this.partAll(session)).length;
  },
  /* 모든 적립 그룹(세션) — 앱이 끊겨도 어느 녹음인지 구분하기 위해 */
  async partGroups() {
    const rows = (await tx("parts", "readonly", (s) => s.getAll())) || [];
    const map = new Map();
    for (const r of rows) {
      const key = String(r.id).split(":")[0];
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(r);
    }
    const out = [];
    for (const [key, list] of map) {
      list.sort((a, b) => (a.at || 0) - (b.at || 0));
      out.push({ key, parts: list, bytes: list.reduce((a, p) => a + (p.blob?.size || 0), 0), at: list[0]?.at || 0 });
    }
    return out.sort((a, b) => b.at - a.at);
  },
  async partClearGroup(key) {
    const rows = (await this.partGroups()).find((g) => g.key === key);
    if (!rows) return;
    await tx("parts", "readwrite", (s) => { rows.parts.forEach((r) => s.delete(r.id)); });
  },

  /* 진행 중이던 녹음 세션 메타 */
  async sessionGet() { return await this.getKV("recsession", null); },
  async sessionSet(v) { await this.setKV("recsession", v); },
  async sessionDel() { await this.delKV("recsession"); },

  /* 하나의 트랜젝션으로 "큐에 넣기 + 임시 적립(parts) 지우기 + 저장 마커" (v1.8)
     따로 하면 그 사이 창에 앱이 종료됐을 때 같은 녹음이 큐와 parts 두 곳에 남는다. */
  async commitPending(item, sid = "", { keepTag = 0 } = {}) {
    if (!item?.id) throw new Error("commitPending: id 없음");
    const d = await db();
    return await new Promise((resolve, reject) => {
      const t = d.transaction(["pending", "parts", "kv"], "readwrite");
      try {
        t.objectStore("pending").put(item);
        if (sid) {
          const key = String(sid);
          const parts = t.objectStore("parts");
          const req = parts.getAllKeys();
          req.onsuccess = () => {
            for (const k of req.result || []) {
              const s = String(k);
              if (!s.startsWith(key + ":")) continue;
              /* keepTag: 지금 녹음 중인 회전 구간의 청크는 남긴다(그 구간은 아직 저장 전) */
              const tag = s.split(":")[1] || "";
              if (keepTag && tag === String(keepTag).padStart(2, "0")) continue;
              parts.delete(k);
            }
          };
          const kv = t.objectStore("kv");
          kv.get("savedSessions").onsuccess = (e) => {
            const all = (e.target.result && e.target.result.v) || {};
            all[key] = { at: Date.now(), file: item.id };
            const keys = Object.keys(all);
            if (keys.length > 80) for (const k of keys.slice(0, keys.length - 80)) delete all[k];
            kv.put({ k: "savedSessions", v: all });
          };
        }
      } catch (e) { reject(e); return; }
      t.oncomplete = () => resolve(true);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  },

  /* 저장을 마친 세션 표시 (v1.8)
     업로드가 실패해도 오디오는 pending 큐에 들어가 있으므로, 그 순간 parts 는
     '복구할 것'이 아니라 '이미 저장된 것의 사본'이 된다. 그 사실을 세션 id 로 남겨
     다음 실행에서 복구 배너가 같은 녹음을 다시 권하지 않게 한다. */
  async savedSessionsGet() { return (await this.getKV("savedSessions", {})) || {}; },
  async markSessionSaved(key, info = {}) {
    if (!key) return;
    const all = await this.savedSessionsGet();
    all[String(key)] = { at: Date.now(), ...info };
    const keys = Object.keys(all);
    if (keys.length > 80) for (const k of keys.slice(0, keys.length - 80)) delete all[k];
    await this.setKV("savedSessions", all);
  },
  async forgetSessionSaved(key) {
    const all = await this.savedSessionsGet();
    if (!key || !all[String(key)]) return;
    delete all[String(key)];
    await this.setKV("savedSessions", all);
  },

  /* 화자 이름 표 (라벨 → 이름). Drive JSON 이 기준이지만, 오프라인·동기화 경합에서도
     방금 붙인 이름이 사라지지 않도록 기기에도 같은 표를 둔다(기기 값이 우선). */
  async speakerNamesAll() { return (await this.getKV("spknames", {})) || {}; },
  async speakerNamesSet(all) { await this.setKV("spknames", all || {}); },
};
