/* ═══════════════════════════════════════════════
 * sync.js — 팀 공유 동기화 클라이언트
 *
 * 회사가 자가 호스팅하는 동기화 서버(저장소 server/ 폴더)로
 * 이 기기의 전체 기록을 푸시합니다. 관리자는 서버 대시보드에서
 * 팀 전체 운행 현황과 통합 운행기록부 CSV를 확인할 수 있습니다.
 *
 * - 설정: 서버 URL + 팀 코드 + 기기 이름 (설정 탭)
 * - 수동 "지금 동기화" + 운행 저장 시 자동 동기화(선택)
 * - 서버 미설정 시 아무 동작도 하지 않음 (완전한 로컬 앱으로 유지)
 * ═══════════════════════════════════════════════ */
const Sync = (() => {

  async function config() {
    return {
      url: (await DB.getSetting('syncUrl', '')).replace(/\/+$/, ''),
      team: await DB.getSetting('syncTeam', ''),
      device: await DB.getSetting('syncDevice', ''),
      auto: await DB.getSetting('syncAuto', false),
    };
  }

  async function deviceId() {
    let id = await DB.getSetting('deviceId', null);
    if (!id) {
      id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2));
      await DB.setSetting('deviceId', id);
    }
    return id;
  }

  function enabled(cfg) { return !!(cfg.url && cfg.team); }

  /** 이 기기의 전체 데이터를 서버로 푸시 */
  async function push() {
    const cfg = await config();
    if (!enabled(cfg)) return { ok: false, message: '동기화 서버가 설정되지 않았습니다.' };

    const data = await DB.exportAll();
    delete data.settings; // API 키 등 민감한 설정은 전송하지 않음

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
      const j = await res.json();
      await DB.setSetting('lastSyncAt', body.syncedAt);
      return { ok: true, message: `동기화 완료 — 운행 ${j.tripCount ?? data.trips.length}건 업로드`, at: body.syncedAt };
    } catch (e) {
      return { ok: false, message: `서버에 연결할 수 없습니다: ${e.message}` };
    }
  }

  /** 운행 저장 직후 호출 — 자동 동기화가 켜져 있을 때만 조용히 푸시 */
  async function autoPush() {
    const cfg = await config();
    if (!enabled(cfg) || !cfg.auto) return null;
    return push();
  }

  async function lastSyncAt() { return DB.getSetting('lastSyncAt', null); }

  return { config, push, autoPush, lastSyncAt };
})();
