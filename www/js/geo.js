/* ═══════════════════════════════════════════════
 * geo.js — GPS 추적 · 거리 계산 · 역지오코딩
 *
 * 플랫폼 자동 감지:
 *  - Capacitor 네이티브 앱: @capacitor-community/background-geolocation
 *    → 화면이 꺼지거나 앱이 백그라운드여도 추적 유지
 *  - 브라우저(PWA): Web Geolocation API
 * ═══════════════════════════════════════════════ */
const Geo = (() => {
  const MAX_ACCURACY_M = 60;      // 이보다 부정확한 위치는 버림
  const MAX_SPEED_KMH = 200;      // 순간이동(GPS 튐) 필터
  const MIN_SEGMENT_M = 5;        // 정지 상태 잡음 필터

  const isNative = () => window.Capacitor?.isNativePlatform?.() === true;
  const bgGeo = () => window.Capacitor.registerPlugin('BackgroundGeolocation');

  /** Haversine 거리 (미터) */
  function distM(a, b) {
    const R = 6371000;
    const dLat = (b.lat - a.lat) * Math.PI / 180;
    const dLon = (b.lon - a.lon) * Math.PI / 180;
    const s = Math.sin(dLat / 2) ** 2 +
      Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }

  /* ── 플랫폼 공통 위치 감시 ──
   * cb({lat, lon, accuracy, speedMps|null, t}) 형태로 정규화해 전달.
   * 반환된 핸들을 clearWatch()에 넘겨 중지. */
  function watch(cb, onError, { background = false } = {}) {
    if (isNative()) {
      const plugin = bgGeo();
      const handle = { native: plugin, id: null, stopped: false };
      plugin.addWatcher({
        backgroundTitle: 'AI 차량운행일지',
        backgroundMessage: background
          ? '운행 경로를 기록하고 있습니다.'
          : '주행 시작을 감지하고 있습니다.',
        requestPermissions: true,
        stale: false,
        distanceFilter: 0,
      }, (location, error) => {
        if (error) { onError && onError(error); return; }
        if (!location) return;
        cb({
          lat: location.latitude, lon: location.longitude,
          accuracy: location.accuracy ?? 0,
          speedMps: (location.speed != null && location.speed >= 0) ? location.speed : null,
          t: location.time || Date.now(),
        });
      }).then(id => {
        handle.id = id;
        if (handle.stopped) plugin.removeWatcher({ id }); // watch 직후 바로 중지된 경우
      }).catch(e => onError && onError(e));
      return handle;
    }
    if (!('geolocation' in navigator)) {
      onError && onError(new Error('이 기기는 GPS를 지원하지 않습니다.'));
      return null;
    }
    const webId = navigator.geolocation.watchPosition((pos) => {
      cb({
        lat: pos.coords.latitude, lon: pos.coords.longitude,
        accuracy: pos.coords.accuracy,
        speedMps: (pos.coords.speed != null && pos.coords.speed >= 0) ? pos.coords.speed : null,
        t: pos.timestamp,
      });
    }, onError, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
    return { webId };
  }

  function clearWatch(handle) {
    if (!handle) return;
    if (handle.webId != null) { navigator.geolocation.clearWatch(handle.webId); return; }
    handle.stopped = true;
    if (handle.id != null) handle.native.removeWatcher({ id: handle.id }).catch(() => {});
  }

  /* ── 운행 추적기 ── */
  let trackHandle = null;
  let track = null; // { points:[{lat,lon,t}], distanceM }

  function startTracking(onUpdate, onError) {
    track = { points: [], distanceM: 0 };
    trackHandle = watch((p) => {
      if (p.accuracy > MAX_ACCURACY_M) return;
      const point = { lat: p.lat, lon: p.lon, t: p.t };
      const prev = track.points[track.points.length - 1];
      let speedKmh = p.speedMps != null ? p.speedMps * 3.6 : 0;
      if (prev) {
        const d = distM(prev, point);
        const dtH = (point.t - prev.t) / 3600000;
        const segSpeed = dtH > 0 ? (d / 1000) / dtH : 0;
        if (segSpeed > MAX_SPEED_KMH) return;           // GPS 튐 제거
        if (d >= MIN_SEGMENT_M) track.distanceM += d;   // 잡음 제거
        if (p.speedMps == null) speedKmh = Math.min(segSpeed, MAX_SPEED_KMH);
      }
      track.points.push(point);
      onUpdate({
        lat: p.lat, lon: p.lon,
        distanceKm: track.distanceM / 1000,
        speedKmh,
        pointCount: track.points.length,
      });
    }, onError, { background: true });
  }

  function stopTracking() {
    clearWatch(trackHandle);
    trackHandle = null;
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

  function isTracking() { return trackHandle != null; }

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
    if (isNative() && window.Capacitor.Plugins?.Geolocation) {
      return window.Capacitor.Plugins.Geolocation
        .getCurrentPosition({ enableHighAccuracy: true, timeout: 15000 })
        .then(p => ({ lat: p.coords.latitude, lon: p.coords.longitude }));
    }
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

  return { distM, watch, clearWatch, isNative, startTracking, stopTracking, isTracking, currentPosition, reverseGeocode };
})();
