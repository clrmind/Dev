/* ═══════════════════════════════════════════════
 * AI 차량운행일지 — 팀 동기화 서버 (자가 호스팅)
 *
 * 외부 의존성 없는 순수 Node.js(18+) 서버.
 *   node server.js            # 기본 3000 포트
 *   PORT=8080 node server.js
 *
 * 엔드포인트:
 *   POST /api/sync                    앱에서 기기 데이터 푸시
 *   GET  /api/team/<팀코드>/merged     팀 전체를 uid 기준으로 병합한 데이터셋
 *                                     (앱의 양방향 동기화 '내려받기'가 사용)
 *   GET  /?team=<팀코드>               관리자 대시보드 (필터: 월/기기/차량/운전자/목적)
 *   GET  /api/team/<팀코드>/csv        팀 통합 운행 CSV (대시보드와 같은 필터 지원)
 *
 * 저장: ./data/<팀코드>/<기기ID>.json (기기당 최신 스냅샷 1개)
 *
 * ⚠️ 보안 안내: 팀 코드가 곧 접근 암호입니다. 반드시 HTTPS 뒤(리버스 프록시)에
 *    배포하고, 팀 코드는 추측하기 어려운 문자열로 정하세요.
 * ═══════════════════════════════════════════════ */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const MAX_BODY = 20 * 1024 * 1024; // 20MB
const STORES = ['vehicles', 'drivers', 'places', 'trips', 'expenses'];
const PURPOSE = { business: '일반업무용', commute: '출·퇴근용', personal: '비업무용' };

/** 팀코드/기기ID를 파일명으로 안전하게 */
function safeName(s) {
  return String(s || '').replace(/[^a-zA-Z0-9가-힣_-]/g, '_').slice(0, 80);
}

function teamDir(teamCode) { return path.join(DATA_DIR, safeName(teamCode)); }

function readTeam(teamCode) {
  const dir = teamDir(teamCode);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .map(f => {
      try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); }
      catch { return null; }
    })
    .filter(Boolean);
}

/* ── 팀 병합 (양방향 동기화의 핵심) ──
 * 구버전 앱 스냅샷(uid 없음)도 기기별 합성 uid를 부여해 포함시키고,
 * 같은 uid는 updatedAt이 최신인 레코드가 이기며(LWW),
 * tombstone(삭제 기록)이 더 최신이면 해당 레코드를 제외합니다. */
function normalizeDevice(dev) {
  const data = dev.data || {};
  const out = { tombstones: data.tombstones || [] };
  const synth = (store, id) => `${dev.deviceId}:${store}:${id}`;
  for (const store of STORES) {
    out[store] = (data[store] || []).map(r => {
      const rec = { ...r, _device: dev.deviceName || dev.deviceId };
      if (!rec.uid) rec.uid = synth(store, rec.id);
      if (store === 'trips') {
        if (!rec.vehicleUid && rec.vehicleId != null) rec.vehicleUid = synth('vehicles', rec.vehicleId);
        if (!rec.driverUid && rec.driverId != null) rec.driverUid = synth('drivers', rec.driverId);
      }
      if (store === 'expenses' && !rec.vehicleUid && rec.vehicleId != null) {
        rec.vehicleUid = synth('vehicles', rec.vehicleId);
      }
      return rec;
    });
  }
  return out;
}

function mergeTeam(devices) {
  const norm = devices.map(normalizeDevice);
  const merged = {};
  for (const store of STORES) {
    const byUid = new Map();
    for (const dev of norm) {
      for (const r of dev[store]) {
        const cur = byUid.get(r.uid);
        if (!cur || String(r.updatedAt || '') > String(cur.updatedAt || '')) byUid.set(r.uid, r);
      }
    }
    merged[store] = [...byUid.values()];
  }
  const tombs = new Map();
  for (const dev of norm) {
    for (const t of dev.tombstones) {
      const cur = tombs.get(t.uid);
      if (!cur || t.deletedAt > cur.deletedAt) tombs.set(t.uid, t);
    }
  }
  merged.tombstones = [...tombs.values()];
  for (const store of STORES) {
    merged[store] = merged[store].filter(r => {
      const tb = tombs.get(r.uid);
      return !(tb && tb.deletedAt >= String(r.updatedAt || ''));
    });
  }
  return merged;
}

/** 병합본에서 대시보드/CSV용 운행 행(차량·운전자 이름 포함) 생성 */
function tripRows(merged) {
  const vByUid = new Map(merged.vehicles.map(v => [v.uid, v]));
  const dByUid = new Map(merged.drivers.map(d => [d.uid, d]));
  const rows = merged.trips.map(t => {
    const v = vByUid.get(t.vehicleUid);
    const d = dByUid.get(t.driverUid);
    return {
      ...t,
      device: t._device,
      vehicleName: v ? `${v.model}${v.plate ? ' ' + v.plate : ''}` : '',
      driverName: d ? d.name : '',
    };
  });
  rows.sort((a, b) => (b.date + (b.startTime || '')).localeCompare(a.date + (a.startTime || '')));
  return rows;
}

/** 대시보드/CSV 공통 필터 — query: month(YYYY-MM), device, vehicle(uid), driver(uid), purpose */
function applyFilters(rows, q) {
  const month = q.get('month') || '';
  const device = q.get('device') || '';
  const vehicle = q.get('vehicle') || '';
  const driver = q.get('driver') || '';
  const purpose = q.get('purpose') || '';
  return rows.filter(r =>
    (!month || (r.date || '').startsWith(month)) &&
    (!device || r.device === device) &&
    (!vehicle || r.vehicleUid === vehicle) &&
    (!driver || r.driverUid === driver) &&
    (!purpose || r.purpose === purpose));
}

function json(res, code, obj) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(obj));
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function handleSync(req, res) {
  let body = '';
  let size = 0;
  req.on('data', chunk => {
    size += chunk.length;
    if (size > MAX_BODY) { json(res, 413, { error: '데이터가 너무 큽니다.' }); req.destroy(); return; }
    body += chunk;
  });
  req.on('end', () => {
    let payload;
    try { payload = JSON.parse(body); } catch { return json(res, 400, { error: '잘못된 JSON입니다.' }); }
    const { teamCode, deviceId, deviceName, syncedAt, data } = payload;
    if (!teamCode || !deviceId || !data) return json(res, 400, { error: 'teamCode, deviceId, data는 필수입니다.' });

    const dir = teamDir(teamCode);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, safeName(deviceId) + '.json'),
      JSON.stringify({ deviceId, deviceName, syncedAt, data }, null, 1));
    json(res, 200, { ok: true, tripCount: (data.trips || []).length });
  });
}

function handleCsv(res, teamCode, q) {
  const merged = mergeTeam(readTeam(teamCode));
  const rows = applyFilters(tripRows(merged), q);

  let csv = '﻿'; // BOM (한글 Excel)
  csv += ['사용일자', '출발', '도착', '기기(직원)', '운전자', '차량', '출발지', '도착지', '주행거리(km)', '운행목적', '비고'].join(',') + '\r\n';
  for (const r of rows) {
    csv += [r.date, r.startTime || '', r.endTime || '', r.device, r.driverName, r.vehicleName,
      r.startAddress || '', r.endAddress || '', (r.distanceKm || 0).toFixed(1),
      PURPOSE[r.purpose] || r.purpose || '', r.note || ''].map(csvCell).join(',') + '\r\n';
  }
  const suffix = q.get('month') || 'all';
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="team-trips-${suffix}.csv"`,
  });
  res.end(csv);
}

function handleDashboard(res, teamCode, q) {
  if (!teamCode) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(`<!DOCTYPE html><html lang="ko"><meta charset="utf-8">
<title>차량운행일지 팀 대시보드</title>
<body style="font-family:sans-serif;max-width:480px;margin:80px auto;text-align:center">
<h1>🚗 차량운행일지 팀 대시보드</h1>
<form method="get"><input name="team" placeholder="팀 코드 입력" style="padding:10px;font-size:16px">
<button style="padding:10px 16px;font-size:16px">열기</button></form></body></html>`);
  }
  const devices = readTeam(teamCode);
  const merged = mergeTeam(devices);
  const allRows = tripRows(merged);

  // 필터 기본값: 이번 달 (month 파라미터가 아예 없을 때만)
  if (!q.has('month')) q.set('month', new Date().toISOString().slice(0, 7));
  const rows = applyFilters(allRows, q);

  const totalKm = rows.reduce((s, r) => s + (r.distanceKm || 0), 0);
  const workKm = rows.filter(r => r.purpose !== 'personal').reduce((s, r) => s + (r.distanceKm || 0), 0);

  // 필터 select 옵션 (전체 데이터 기준)
  const deviceNames = [...new Set(allRows.map(r => r.device).filter(Boolean))];
  const vehicleOpts = merged.vehicles.map(v => ({ uid: v.uid, name: `${v.model}${v.plate ? ' ' + v.plate : ''}` }));
  const driverOpts = merged.drivers.map(d => ({ uid: d.uid, name: d.name }));

  const sel = (name, options, current, anyLabel) => `
    <select name="${name}">
      <option value="">${anyLabel}</option>
      ${options.map(o => `<option value="${esc(o.value)}"${o.value === current ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}
    </select>`;

  const filterQS = new URLSearchParams();
  for (const k of ['month', 'device', 'vehicle', 'driver', 'purpose']) {
    if (q.get(k)) filterQS.set(k, q.get(k));
  }

  const html = `<!DOCTYPE html><html lang="ko"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>팀 대시보드 — ${esc(teamCode)}</title>
<style>
body{font-family:sans-serif;max-width:1080px;margin:24px auto;padding:0 16px;color:#0f172a}
h1{font-size:20px} .cards{display:flex;gap:12px;flex-wrap:wrap;margin:16px 0}
.card{background:#f1f5f9;border-radius:12px;padding:14px 20px;min-width:140px}
.card b{display:block;font-size:22px} .card small{color:#64748b}
table{border-collapse:collapse;width:100%;font-size:13px}
th,td{border-bottom:1px solid #e2e8f0;padding:7px 8px;text-align:left;white-space:nowrap}
th{background:#f8fafc} tr:hover{background:#f8fafc}
.dl{display:inline-block;margin:8px 12px 8px 0;padding:9px 14px;background:#1a56db;color:#fff;border-radius:8px;text-decoration:none;font-size:14px}
.muted{color:#64748b;font-size:13px}
form.filters{display:flex;gap:8px;flex-wrap:wrap;align-items:center;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px;margin:12px 0}
form.filters select,form.filters input{padding:8px;font-size:14px;border:1px solid #cbd5e1;border-radius:8px}
form.filters button{padding:8px 14px;font-size:14px;background:#1a56db;color:#fff;border:0;border-radius:8px;cursor:pointer}
form.filters a{font-size:13px;color:#64748b}
</style>
<body>
<h1>🚗 팀 대시보드 — ${esc(teamCode)}</h1>

<form class="filters" method="get">
  <input type="hidden" name="team" value="${esc(teamCode)}">
  <input type="month" name="month" value="${esc(q.get('month') || '')}" title="월 (비우면 전체 기간)">
  ${sel('device', deviceNames.map(n => ({ value: n, label: n })), q.get('device') || '', '기기 전체')}
  ${sel('vehicle', vehicleOpts.map(v => ({ value: v.uid, label: v.name })), q.get('vehicle') || '', '차량 전체')}
  ${sel('driver', driverOpts.map(d => ({ value: d.uid, label: d.name })), q.get('driver') || '', '운전자 전체')}
  ${sel('purpose', [
    { value: 'business', label: '일반업무용' },
    { value: 'commute', label: '출·퇴근용' },
    { value: 'personal', label: '비업무용' },
  ], q.get('purpose') || '', '목적 전체')}
  <button>적용</button>
  <a href="/?team=${encodeURIComponent(teamCode)}&month=">필터 초기화(전체 기간)</a>
</form>

<div class="cards">
  <div class="card"><b>${devices.length}</b><small>동기화된 기기</small></div>
  <div class="card"><b>${rows.length}</b><small>선택 조건 운행 건수</small></div>
  <div class="card"><b>${totalKm.toFixed(1)}</b><small>선택 조건 주행 (km)</small></div>
  <div class="card"><b>${totalKm > 0 ? (workKm / totalKm * 100).toFixed(1) : '—'}%</b><small>업무사용비율</small></div>
</div>
<a class="dl" href="/api/team/${encodeURIComponent(teamCode)}/csv?${filterQS.toString()}">📄 현재 필터로 CSV 다운로드</a>
<a class="dl" href="/api/team/${encodeURIComponent(teamCode)}/csv">📄 전체 기간 통합 CSV</a>

<h2 style="font-size:16px">기기별 동기화 상태</h2>
<table><tr><th>기기</th><th>운행 건수</th><th>마지막 동기화</th></tr>
${devices.map(d => `<tr><td>${esc(d.deviceName || d.deviceId)}</td><td>${(d.data?.trips || []).length}</td><td>${esc((d.syncedAt || '').replace('T', ' ').slice(0, 16))}</td></tr>`).join('')}
</table>

<h2 style="font-size:16px">운행 목록 (${rows.length}건 중 최대 200건 표시)</h2>
<div style="overflow-x:auto">
<table><tr><th>일자</th><th>시간</th><th>기기(직원)</th><th>운전자</th><th>차량</th><th>출발지</th><th>도착지</th><th>거리</th><th>목적</th><th>비고</th></tr>
${rows.slice(0, 200).map(r => `<tr><td>${esc(r.date)}</td><td>${esc(r.startTime || '')}</td><td>${esc(r.device)}</td><td>${esc(r.driverName)}</td><td>${esc(r.vehicleName)}</td><td>${esc(r.startAddress || '')}</td><td>${esc(r.endAddress || '')}</td><td>${(r.distanceKm || 0).toFixed(1)}km</td><td>${esc(PURPOSE[r.purpose] || '')}</td><td>${esc(r.note || '')}</td></tr>`).join('')}
</table></div>
<p class="muted">같은 기록이 여러 기기에 있으면 최신 수정본 1건만 표시됩니다(양방향 동기화 병합 기준과 동일).
국세청 별지 제29호 서식(차량 단위)은 각 기기의 앱 → 통계 탭에서 내보낼 수 있습니다.</p>
</body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  // 앱(PWA/네이티브)에서의 크로스 오리진 요청 허용
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
    return res.end();
  }

  if (req.method === 'POST' && url.pathname === '/api/sync') return handleSync(req, res);

  const mergedMatch = url.pathname.match(/^\/api\/team\/([^/]+)\/merged$/);
  if (req.method === 'GET' && mergedMatch) {
    return json(res, 200, mergeTeam(readTeam(decodeURIComponent(mergedMatch[1]))));
  }

  const csvMatch = url.pathname.match(/^\/api\/team\/([^/]+)\/csv$/);
  if (req.method === 'GET' && csvMatch) {
    return handleCsv(res, decodeURIComponent(csvMatch[1]), url.searchParams);
  }

  if (req.method === 'GET' && url.pathname === '/') {
    return handleDashboard(res, url.searchParams.get('team'), url.searchParams);
  }

  json(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`🚗 차량운행일지 동기화 서버 실행 중: http://localhost:${PORT}`);
  console.log(`   데이터 저장 위치: ${DATA_DIR}`);
});
