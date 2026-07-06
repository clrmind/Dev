/* ═══════════════════════════════════════════════
 * ai.js — 온디바이스 AI 보조 기능
 *  1) 자주 가는 장소 학습/라벨링 (좌표 클러스터링)
 *  2) 운행 목적 자동 분류 (장소 라벨 + 시간대 + 과거 패턴 학습)
 *  3) 운행 자동 감지 (속도 기반 시작/종료 인식)
 * 모든 학습 데이터는 기기 안에만 저장됩니다.
 * ═══════════════════════════════════════════════ */
const AI = (() => {
  const PLACE_RADIUS_M = 250;   // 같은 장소로 간주하는 반경

  /* ── 1) 장소 학습 ──
   * place: { id, lat, lon, label, kind:'home'|'work'|'client'|'', visits } */
  async function matchPlace(lat, lon) {
    const places = await DB.all('places');
    let best = null, bestD = Infinity;
    for (const p of places) {
      const d = Geo.distM({ lat, lon }, { lat: p.lat, lon: p.lon });
      if (d < PLACE_RADIUS_M && d < bestD) { best = p; bestD = d; }
    }
    return best;
  }

  /** 방문한 좌표를 장소 DB에 기록. 기존 장소면 방문수 증가, 새 장소면 생성 */
  async function recordVisit(lat, lon, address) {
    const existing = await matchPlace(lat, lon);
    if (existing) {
      existing.visits = (existing.visits || 0) + 1;
      if (!existing.address && address) existing.address = address;
      await DB.put('places', existing);
      return existing;
    }
    const place = { lat, lon, address: address || '', label: '', kind: '', visits: 1 };
    place.id = await DB.add('places', place);
    return place;
  }

  /** 장소 라벨이 있으면 주소 대신 라벨 표시용 이름 반환 */
  function displayName(place, address) {
    return (place && place.label) ? place.label : address;
  }

  /* ── 2) 운행 목적 자동 분류 ──
   * 우선순위:
   *  a. 과거에 같은 (출발장소→도착장소) 경로에 사용자가 지정한 목적이 있으면 그것을 따름 (패턴 학습)
   *  b. 집↔회사 라벨 조합이면 출·퇴근
   *  c. 회사→거래처, 거래처 방문이면 일반업무
   *  d. 주말/심야 + 라벨 없는 장소면 비업무 후보
   *  e. 그 외 평일 근무시간대는 일반업무
   * 반환: { purpose, reason, confidence } */
  async function classifyTrip({ startPlace, endPlace, date, startTime }) {
    const day = new Date(`${date}T${startTime || '12:00'}`);
    const dow = day.getDay();               // 0=일, 6=토
    const hour = day.getHours();
    const weekend = dow === 0 || dow === 6;

    // a. 학습된 경로 패턴
    if (startPlace && endPlace) {
      const learned = await learnedPurpose(startPlace.id, endPlace.id);
      if (learned) return { purpose: learned.purpose, confidence: 0.9,
        reason: `이전에 같은 경로를 '${label(learned.purpose)}'(으)로 기록하셨습니다.` };
    }

    const kinds = [startPlace?.kind || '', endPlace?.kind || ''];
    // b. 출·퇴근
    if (kinds.includes('home') && kinds.includes('work'))
      return { purpose: 'commute', confidence: 0.95, reason: '집 ↔ 회사 이동으로 판단됩니다.' };
    // c. 거래처 방문
    if (kinds.includes('client') || (kinds.includes('work') && !weekend))
      return { purpose: 'business', confidence: 0.8, reason: '업무 관련 장소 이동으로 판단됩니다.' };
    // d. 주말·심야 개인 운행 후보
    if (weekend || hour < 6 || hour >= 22)
      return { purpose: 'personal', confidence: 0.6, reason: '주말/심야 운행이라 비업무로 추정합니다. 확인해 주세요.' };
    // e. 기본값
    return { purpose: 'business', confidence: 0.5, reason: '평일 업무시간대 운행이라 일반업무로 추정합니다.' };
  }

  /** 같은 출발→도착 장소 조합에서 사용자가 가장 많이 선택한 목적 */
  async function learnedPurpose(startPlaceId, endPlaceId) {
    const trips = await DB.all('trips');
    const counts = {};
    for (const t of trips) {
      if (t.startPlaceId === startPlaceId && t.endPlaceId === endPlaceId && t.purposeConfirmed) {
        counts[t.purpose] = (counts[t.purpose] || 0) + 1;
      }
    }
    let best = null;
    for (const [purpose, n] of Object.entries(counts)) {
      if (n >= 2 && (!best || n > best.n)) best = { purpose, n };
    }
    return best;
  }

  function label(purpose) {
    return { business: '일반업무용', commute: '출·퇴근용', personal: '비업무용' }[purpose] || purpose;
  }

  /* ── 3) 운행 자동 감지 ──
   * 화면이 켜져 있는 동안 저전력 감시:
   *  - 15km/h 이상 30초 지속 → 운행 시작 콜백
   *  - 운행 중 3km/h 미만 5분 지속 → 운행 종료 콜백  */
  const START_SPEED_KMH = 15, START_HOLD_MS = 30 * 1000;
  const STOP_SPEED_KMH = 3, STOP_HOLD_MS = 5 * 60 * 1000;
  let detectWatch = null;
  let movingSince = null, stillSince = null;

  function startAutoDetect({ onDriveStart, onDriveEnd, isDriving }) {
    if (detectWatch != null || !('geolocation' in navigator)) return;
    let last = null;
    detectWatch = navigator.geolocation.watchPosition((pos) => {
      const p = { lat: pos.coords.latitude, lon: pos.coords.longitude, t: pos.timestamp };
      let speed = pos.coords.speed != null && pos.coords.speed >= 0 ? pos.coords.speed * 3.6 : null;
      if (speed == null && last) {
        const dt = (p.t - last.t) / 1000;
        if (dt > 0) speed = Geo.distM(last, p) / dt * 3.6;
      }
      last = p;
      if (speed == null) return;

      if (!isDriving()) {
        stillSince = null;
        if (speed >= START_SPEED_KMH) {
          if (!movingSince) movingSince = p.t;
          if (p.t - movingSince >= START_HOLD_MS) { movingSince = null; onDriveStart(); }
        } else movingSince = null;
      } else {
        movingSince = null;
        if (speed <= STOP_SPEED_KMH) {
          if (!stillSince) stillSince = p.t;
          if (p.t - stillSince >= STOP_HOLD_MS) { stillSince = null; onDriveEnd(); }
        } else stillSince = null;
      }
    }, () => {}, { enableHighAccuracy: false, maximumAge: 10000, timeout: 30000 });
  }

  function stopAutoDetect() {
    if (detectWatch != null) { navigator.geolocation.clearWatch(detectWatch); detectWatch = null; }
    movingSince = stillSince = null;
  }

  return { matchPlace, recordVisit, displayName, classifyTrip, label, startAutoDetect, stopAutoDetect };
})();
