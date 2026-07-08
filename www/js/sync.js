/* ═══════════════════════════════════════════════
 * sync.js — 팀 공유 양방향 동기화 클라이언트
 *
 * 동작 방식:
 *  1) push  — 이 기기의 전체 기록(+삭제 tombstone)을 서버로 업로드
 *  2) pull  — 서버가 팀 전체 기기를 uid 기준으로 병합(최신 수정 우선)한
 *             데이터셋을 내려받아 로컬에 적용
 *     · 같은 uid: updatedAt이 더 최신인 쪽이 이김 (Last-Write-Wins)
 *     · 다른 기기의 새 기록: 로컬에 추가 (차량/운전자/장소는 uid로 연결 복원)
 *     · tombstone: 다른 기기에서 삭제된 기록을 로컬에서도 삭제
 *
 * 기기 간 참조(운행→차량/운전자/장소)는 기기별 숫자 id 대신
 * uid(vehicleUid 등)로 직렬화해 어떤 기기에서도 복원 가능합니다.
 * 서버 미설정 시 아무 동작도 하지 않는 완전한 로컬 앱으로 유지됩니다.
 * ═══════════════════════════════════════════════ */
const Sync = (() => {

  async function config() {
    return {
      url: String(await DB.getSetting('syncUrl', '') || '').replace(/\/+$/, ''),
      team: await DB.getSetting('syncTeam', ''),
      device: await DB.getSetting('syncDevice', ''),
      auto: await DB.getSetting('syncAuto', false),
    };
  }

  async function deviceId() {
    let id = await DB.getSetting('deviceId', null);
    if (!id) {
      id = DB.uuid();
      await DB.setSetting('deviceId', id);
    }
    return id;
  }

  function enabled(cfg) { return !!(cfg.url && cfg.team); }

  /** 구버전 기록에 uid/updatedAt이 없으면 채워넣기 (멱등) */
  async function ensureMeta() {
    for (const store of DB.SYNCED) {
      const rows = await DB.all(store);
      for (const r of rows) {
        if (!r.uid || !r.updatedAt) {
          if (!r.uid) r.uid = DB.uuid();
          if (!r.updatedAt) r.updatedAt = new Date().toISOString();
          await DB.putRaw(store, r);
        }
      }
    }
  }

  /** 로컬 숫자 id 참조 → uid 참조로 직렬화한 전체 데이터셋 */
  async function buildDataset() {
    const [trips, vehicles, drivers, places, expenses, tombstones] = await Promise.all(
      ['trips', 'vehicles', 'drivers', 'places', 'expenses', 'tombstones'].map(s => DB.all(s)));
    const uidOf = (list) => new Map(list.map(r => [r.id, r.uid]));
    const vU = uidOf(vehicles), dU = uidOf(drivers), pU = uidOf(places);
    return {
      vehicles, drivers, places, tombstones,
      trips: trips.map(t => ({
        ...t,
        vehicleUid: vU.get(t.vehicleId) || t.vehicleUid || null,
        driverUid: dU.get(t.driverId) || t.driverUid || null,
        startPlaceUid: pU.get(t.startPlaceId) || t.startPlaceUid || null,
        endPlaceUid: pU.get(t.endPlaceId) || t.endPlaceUid || null,
      })),
      expenses: expenses.map(x => ({
        ...x,
        vehicleUid: vU.get(x.vehicleId) || x.vehicleUid || null,
      })),
    };
  }

  /** 1) 이 기기의 데이터를 서버로 푸시 */
  async function push() {
    const cfg = await config();
    if (!enabled(cfg)) return { ok: false, message: '동기화 서버가 설정되지 않았습니다.' };
    await ensureMeta();
    const data = await buildDataset();
    const body = {
      teamCode: cfg.team,
      deviceId: await deviceId(),
      deviceName: cfg.device || '이름 없는 기기',
      syncedAt: new Date().toISOString(),
      data,
    };
    try {
      const res = await fetch(`${cfg.url}/api/sync`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        return { ok: false, message: err.error || `서버 오류 (HTTP ${res.status})` };
      }
      await DB.setSetting('lastSyncAt', body.syncedAt);
      return { ok: true, message: `업로드 완료 (운행 ${data.trips.length}건)` };
    } catch (e) {
      return { ok: false, message: `서버에 연결할 수 없습니다: ${e.message}` };
    }
  }

  /** 2) 서버의 팀 병합 데이터셋을 내려받아 로컬에 적용 */
  async function pull() {
    const cfg = await config();
    if (!enabled(cfg)) return { ok: false, message: '동기화 서버가 설정되지 않았습니다.' };
    let remote;
    try {
      const res = await fetch(`${cfg.url}/api/team/${encodeURIComponent(cfg.team)}/merged`);
      if (!res.ok) return { ok: false, message: `서버 오류 (HTTP ${res.status})` };
      remote = await res.json();
    } catch (e) {
      return { ok: false, message: `서버에 연결할 수 없습니다: ${e.message}` };
    }
    const applied = await applyMerge(remote);
    return { ok: true, message: `내려받기 완료 (변경 ${applied}건 반영)`, applied };
  }

  /**
   * 서버 병합 데이터셋을 로컬 DB에 적용.
   * 반환: 반영된 변경(추가/갱신/삭제) 건수
   */
  async function applyMerge(remote) {
    let changes = 0;

    // 참조 복원용: 각 저장소의 uid → 로컬 숫자 id
    const uidToId = { vehicles: new Map(), drivers: new Map(), places: new Map() };

    // 참조 저장소부터 병합해야 trips/expenses의 uid 참조를 복원할 수 있음
    const ORDER = ['vehicles', 'drivers', 'places', 'trips', 'expenses'];

    // 원격 tombstone: uid → deletedAt (가장 최근 것)
    const tombs = new Map();
    for (const t of (remote.tombstones || [])) {
      const cur = tombs.get(t.uid);
      if (!cur || t.deletedAt > cur.deletedAt) tombs.set(t.uid, t);
    }

    for (const store of ORDER) {
      const locals = await DB.all(store);
      const localByUid = new Map(locals.filter(r => r.uid).map(r => [r.uid, r]));
      // 기존 로컬 참조 맵 채우기
      if (uidToId[store]) for (const r of locals) if (r.uid) uidToId[store].set(r.uid, r.id);

      for (const rec of (remote[store] || [])) {
        if (!rec.uid) continue;
        const tb = tombs.get(rec.uid);
        if (tb && tb.deletedAt >= String(rec.updatedAt || '')) continue; // 삭제가 이김

        const local = localByUid.get(rec.uid);
        if (local && String(local.updatedAt || '') >= String(rec.updatedAt || '')) {
          continue; // 로컬이 같거나 더 최신
        }
        const merged = { ...rec };
        delete merged._device;
        if (local) merged.id = local.id; else delete merged.id;

        // uid 참조 → 이 기기의 숫자 id로 복원
        if (store === 'trips') {
          merged.vehicleId = uidToId.vehicles.get(rec.vehicleUid) ?? merged.vehicleId;
          merged.driverId = uidToId.drivers.get(rec.driverUid) ?? merged.driverId;
          merged.startPlaceId = uidToId.places.get(rec.startPlaceUid) ?? null;
          merged.endPlaceId = uidToId.places.get(rec.endPlaceUid) ?? null;
        } else if (store === 'expenses') {
          merged.vehicleId = uidToId.vehicles.get(rec.vehicleUid) ?? merged.vehicleId;
        }

        const newId = await DB.putRaw(store, merged);
        if (uidToId[store]) uidToId[store].set(rec.uid, local ? local.id : newId);
        changes++;
      }
    }

    // 원격 tombstone 적용: 로컬에서 삭제 + tombstone 보존(재동기화 대비)
    for (const [uid, tb] of tombs) {
      const locals = await DB.all(tb.store);
      const victim = locals.find(r => r.uid === uid);
      if (victim && String(victim.updatedAt || '') <= tb.deletedAt) {
        await DB.delRaw(tb.store, victim.id);
        changes++;
      }
      await DB.putRaw('tombstones', tb);
    }
    return changes;
  }

  /** 양방향 전체 동기화: 푸시 → 풀 */
  async function fullSync() {
    const up = await push();
    if (!up.ok) return up;
    const down = await pull();
    if (!down.ok) return { ok: false, message: `${up.message} / ${down.message}` };
    await DB.setSetting('lastSyncAt', new Date().toISOString());
    return { ok: true, message: `동기화 완료 — ${up.message}, ${down.message}`, applied: down.applied };
  }

  /** 운행/비용 저장 직후 호출 — 자동 동기화가 켜져 있을 때만 조용히 푸시 */
  async function autoPush() {
    const cfg = await config();
    if (!enabled(cfg) || !cfg.auto) return null;
    return push();
  }

  async function lastSyncAt() { return DB.getSetting('lastSyncAt', null); }

  return { config, push, pull, fullSync, autoPush, lastSyncAt };
})();
