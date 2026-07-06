/* ═══════════════════════════════════════════════
 * geo.js — GPS 추적 · 거리 계산 · 역지오코딩
 * ═══════════════════════════════════════════════ */
const Geo = (() => {
  const MAX_ACCURACY_M = 60;      // 이보다 부정확한 위치는 버림
  const MAX_SPEED_KMH = 200;      // 순간이동(GPS 튐) 필터
  const MIN_SEGMENT_M = 5;        // 정지 상태 잡음 필터

  /** Haversine 거리 (미터) */
  function distM(a, b) {
    const R = 6371000;
    const dLat = (b.lat - a.lat) * Math.PI / 180;
    const dLon = (b.lon - a.lon) * Math.PI / 180;
    const s = Math.sin(dLat / 2) ** 2 +
      Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }

  /* ── 운행 추적기 ── */
  let watchId = null;
  let track = null; // { points:[{lat,lon,t}], distanceM, lastSpeedKmh }

  function startTracking(onUpdate, onError) {
    if (!('geolocation' in navigator)) { onError(new Error('이 기기는 GPS를 지원하지 않습니다.')); return; }
    track = { points: [], distanceM: 0, lastSpeedKmh: 0 };
    watchId = navigator.geolocation.watchPosition((pos) => {
      const { latitude: lat, longitude: lon, accuracy, speed } = pos.coords;
      if (accuracy > MAX_ACCURACY_M) return;
      const p = { lat, lon, t: pos.timestamp };
      const prev = track.points[track.points.length - 1];
      if (prev) {
        const d = distM(prev, p);
        const dtH = (p.t - prev.t) / 3600000;
        const segSpeed = dtH > 0 ? (d / 1000) / dtH : 0;
        if (segSpeed > MAX_SPEED_KMH) return;           // GPS 튐 제거
        if (d >= MIN_SEGMENT_M) track.distanceM += d;   // 잡음 제거
      }
      track.lastSpeedKmh = speed != null && speed >= 0 ? speed * 3.6 :
        (prev ? Math.min(distM(prev, p) / Math.max((p.t - prev.t) / 1000, 1) * 3.6, MAX_SPEED_KMH) : 0);
      track.points.push(p);
      onUpdate({
        lat, lon,
        distanceKm: track.distanceM / 1000,
        speedKmh: track.lastSpeedKmh,
        pointCount: track.points.length,
      });
    }, onError, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
  }

  function stopTracking() {
    if (watchId != null) { navigator.geolocation.clearWatch(watchId); watchId = null; }
    const result = track;
    track = null;
    if (!result || result.points.length === 0) return null;
    return {
      start: result.points[0],
      end: result.points[result.points.length - 1],
      distanceKm: Math.round(result.distanceM / 100) / 10,
      // 경로는 최대 200포인트로 간추려 저장 (백업 용량 절약)
      path: simplify(result.points, 200),
    };
  }

  function isTracking() { return watchId != null; }

  function simplify(points, maxN) {
    if (points.length <= maxN) return points;
    const step = points.length / maxN;
    const out = [];
    for (let i = 0; i < points.length; i += step) out.push(points[Math.floor(i)]);
    if (out[out.length - 1] !== points[points.length - 1]) out.push(points[points.length - 1]);
    return out;
  }

  /** 현재 위치 1회 조회 */
  function currentPosition() {
    return new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(
        p => resolve({ lat: p.coords.latitude, lon: p.coords.longitude }),
        reject, { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 });
    });
  }

  /* ── 역지오코딩: 좌표 → 주소 ──
   * Kakao API 키가 설정되어 있으면 Kakao(한국 주소 정확), 아니면 OSM Nominatim.
   * 실패 시 좌표 문자열 반환 — 기록은 절대 유실되지 않음. */
  async function reverseGeocode(lat, lon) {
    const kakaoKey = await DB.getSetting('kakaoKey', '');
    try {
      if (kakaoKey) {
        const r = await fetch(
          `https://dapi.kakao.com/v2/local/geo/coord2address.json?x=${lon}&y=${lat}`,
          { headers: { Authorization: `KakaoAK ${kakaoKey}` } });
        if (r.ok) {
          const j = await r.json();
          const doc = j.documents && j.documents[0];
          const addr = doc && (doc.road_address?.address_name || doc.address?.address_name);
          if (addr) return addr;
        }
      }
      const r = await fetch(
        `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lon}&accept-language=ko&zoom=17`,
        { headers: { Accept: 'application/json' } });
      if (r.ok) {
        const j = await r.json();
        if (j.display_name) {
          // 국가명 등 뒤쪽 항목을 빼고 간결하게
          return j.display_name.split(',').slice(0, 4).map(s => s.trim()).reverse().join(' ');
        }
      }
    } catch (e) { /* 오프라인 등 — 좌표로 폴백 */ }
    return `${lat.toFixed(5)}, ${lon.toFixed(5)}`;
  }

  return { distM, startTracking, stopTracking, isTracking, currentPosition, reverseGeocode };
})();
