/* ═══════════════════════════════════════════════
 * db.js — IndexedDB 저장소
 * 저장소: trips(운행기록), vehicles(차량), drivers(운전자),
 *         places(학습된 장소), expenses(주유/정비 비용), settings(설정)
 * ═══════════════════════════════════════════════ */
const DB = (() => {
  const NAME = 'vehicle-log';
  const VERSION = 2; // v2: expenses 저장소 추가
  let db = null;

  function open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(NAME, VERSION);
      req.onupgradeneeded = (e) => {
        const d = e.target.result;
        if (!d.objectStoreNames.contains('trips')) {
          const t = d.createObjectStore('trips', { keyPath: 'id', autoIncrement: true });
          t.createIndex('date', 'date');
          t.createIndex('vehicleId', 'vehicleId');
        }
        if (!d.objectStoreNames.contains('vehicles'))
          d.createObjectStore('vehicles', { keyPath: 'id', autoIncrement: true });
        if (!d.objectStoreNames.contains('drivers'))
          d.createObjectStore('drivers', { keyPath: 'id', autoIncrement: true });
        if (!d.objectStoreNames.contains('places'))
          d.createObjectStore('places', { keyPath: 'id', autoIncrement: true });
        if (!d.objectStoreNames.contains('settings'))
          d.createObjectStore('settings', { keyPath: 'key' });
        if (!d.objectStoreNames.contains('expenses')) {
          const x = d.createObjectStore('expenses', { keyPath: 'id', autoIncrement: true });
          x.createIndex('date', 'date');
          x.createIndex('vehicleId', 'vehicleId');
        }
      };
      req.onsuccess = () => { db = req.result; resolve(db); };
      req.onerror = () => reject(req.error);
    });
  }

  function tx(store, mode, fn) {
    return open().then(() => new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const s = t.objectStore(store);
      const req = fn(s);
      // IDBRequest면 결과값(없으면 undefined)을, 아니면 반환값 그대로 전달
      t.oncomplete = () => resolve(req && typeof req === 'object' && 'result' in req ? req.result : req);
      t.onerror = () => reject(t.error);
    }));
  }

  const api = {
    add: (store, obj) => tx(store, 'readwrite', s => s.add(obj)),
    put: (store, obj) => tx(store, 'readwrite', s => s.put(obj)),
    del: (store, id) => tx(store, 'readwrite', s => s.delete(id)),
    get: (store, id) => tx(store, 'readonly', s => s.get(id)),
    all: (store) => tx(store, 'readonly', s => s.getAll()),

    /** date가 'YYYY-MM-DD' 형식인 trips를 [from, to] 범위로 조회 */
    tripsBetween: (from, to) =>
      tx('trips', 'readonly', s => s.index('date').getAll(IDBKeyRange.bound(from, to))),

    /** 비용 기록을 날짜 범위로 조회 */
    expensesBetween: (from, to) =>
      tx('expenses', 'readonly', s => s.index('date').getAll(IDBKeyRange.bound(from, to))),

    getSetting: async (key, fallback = null) => {
      const row = await api.get('settings', key);
      return row ? row.value : fallback;
    },
    setSetting: (key, value) => api.put('settings', { key, value }),

    /** 전체 데이터를 JSON 직렬화 가능한 객체로 내보내기 */
    exportAll: async () => ({
      exportedAt: new Date().toISOString(),
      version: VERSION,
      trips: await api.all('trips'),
      vehicles: await api.all('vehicles'),
      drivers: await api.all('drivers'),
      places: await api.all('places'),
      expenses: await api.all('expenses'),
      settings: await api.all('settings'),
    }),

    /** 백업 JSON 복원 (기존 데이터 위에 병합, id 충돌 시 덮어씀) */
    importAll: async (data) => {
      for (const store of ['trips', 'vehicles', 'drivers', 'places', 'expenses', 'settings']) {
        for (const row of (data[store] || [])) await api.put(store, row);
      }
    },
  };
  return api;
})();
