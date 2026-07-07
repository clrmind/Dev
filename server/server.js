/* ═══════════════════════════════════════════════
 * AI 차량운행일지 — 팀 동기화 서버 (자가 호스팅)
 *
 * 외부 의존성 없는 순수 Node.js(18+) 서버.
 *   node server.js            # 기본 3000 포트
 *   PORT=8080 node server.js
 *
 * 엔드포인트:
 *   POST /api/sync                          앱에서 기기 데이터 푸시
 *   GET  /?team=<팀코드>                     관리자 대시보드 (팀 전체 현황)
 *   GET  /api/team/<팀코드>/csv?month=YYYY-MM  팀 통합 운행 CSV 다운로드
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

const PURPOSE = { business: '일반업무용', commute: '출·퇴근용', personal: '비업무용' };

/** 팀 전체 운행을 기기 정보와 함께 평탄화 */
function teamTrips(devices) {
  const rows = [];
  for (const dev of devices) {
    const vehicles = dev.data?.vehicles || [];
    const drivers = dev.data?.drivers || [];
    for (const t of (dev.data?.trips || [])) {
      rows.push({
        device: dev.deviceName || dev.deviceId,
        vehicle: (() => { const v = vehicles.find(v => v.id === t.vehicleId); return v ? `${v.model}${v.plate ? ' ' + v.plate : ''}` : ''; })(),
        driver: (drivers.find(d => d.id === t.driverId) || {}).name || '',
        ...t,
      });
    }
  }
  rows.sort((a, b) => (b.date + (b.startTime || '')).localeCompare(a.date + (a.startTime || '')));
  return rows;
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

function handleCsv(res, teamCode, month) {
  const devices = readTeam(teamCode);
  let rows = teamTrips(devices);
  if (month) rows = rows.filter(r => r.date && r.date.startsWith(month));

  let csv = '﻿'; // BOM (한글 Excel)
  csv += ['사용일자', '출발', '도착', '기기(직원)', '운전자', '차량', '출발지', '도착지', '주행거리(km)', '운행목적', '비고'].join(',') + '\r\n';
  for (const r of rows) {
    csv += [r.date, r.startTime || '', r.endTime || '', r.device, r.driver, r.vehicle,
      r.startAddress || '', r.endAddress || '', (r.distanceKm || 0).toFixed(1),
      PURPOSE[r.purpose] || r.purpose || '', r.note || ''].map(csvCell).join(',') + '\r\n';
  }
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="team-trips-${month || 'all'}.csv"`,
  });
  res.end(csv);
}

function handleDashboard(res, teamCode) {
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
  const rows = teamTrips(devices);
  const thisMonth = new Date().toISOString().slice(0, 7);
  const monthRows = rows.filter(r => r.date && r.date.startsWith(thisMonth));
  const totalKm = monthRows.reduce((s, r) => s + (r.distanceKm || 0), 0);
  const workKm = monthRows.filter(r => r.purpose !== 'personal').reduce((s, r) => s + (r.distanceKm || 0), 0);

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
</style>
<body>
<h1>🚗 팀 대시보드 — ${esc(teamCode)}</h1>
<div class="cards">
  <div class="card"><b>${devices.length}</b><small>동기화된 기기</small></div>
  <div class="card"><b>${monthRows.length}</b><small>이번 달 운행 건수</small></div>
  <div class="card"><b>${totalKm.toFixed(1)}</b><small>이번 달 총 주행 (km)</small></div>
  <div class="card"><b>${totalKm > 0 ? (workKm / totalKm * 100).toFixed(1) : '—'}%</b><small>업무사용비율</small></div>
</div>
<a class="dl" href="/api/team/${encodeURIComponent(teamCode)}/csv?month=${thisMonth}">📄 이번 달 통합 CSV</a>
<a class="dl" href="/api/team/${encodeURIComponent(teamCode)}/csv">📄 전체 기간 통합 CSV</a>
<h2 style="font-size:16px">기기별 동기화 상태</h2>
<table><tr><th>기기</th><th>운행 건수</th><th>마지막 동기화</th></tr>
${devices.map(d => `<tr><td>${esc(d.deviceName || d.deviceId)}</td><td>${(d.data?.trips || []).length}</td><td>${esc((d.syncedAt || '').replace('T', ' ').slice(0, 16))}</td></tr>`).join('')}
</table>
<h2 style="font-size:16px">최근 운행 (최대 100건)</h2>
<div style="overflow-x:auto">
<table><tr><th>일자</th><th>시간</th><th>기기(직원)</th><th>운전자</th><th>차량</th><th>출발지</th><th>도착지</th><th>거리</th><th>목적</th></tr>
${rows.slice(0, 100).map(r => `<tr><td>${esc(r.date)}</td><td>${esc(r.startTime || '')}</td><td>${esc(r.device)}</td><td>${esc(r.driver)}</td><td>${esc(r.vehicle)}</td><td>${esc(r.startAddress || '')}</td><td>${esc(r.endAddress || '')}</td><td>${(r.distanceKm || 0).toFixed(1)}km</td><td>${esc(PURPOSE[r.purpose] || '')}</td></tr>`).join('')}
</table></div>
<p class="muted">국세청 별지 제29호 서식(차량 단위)은 각 기기의 앱 → 통계 탭에서 내보낼 수 있습니다.</p>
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

  const csvMatch = url.pathname.match(/^\/api\/team\/([^/]+)\/csv$/);
  if (req.method === 'GET' && csvMatch) {
    return handleCsv(res, decodeURIComponent(csvMatch[1]), url.searchParams.get('month'));
  }

  if (req.method === 'GET' && url.pathname === '/') {
    return handleDashboard(res, url.searchParams.get('team'));
  }

  json(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`🚗 차량운행일지 동기화 서버 실행 중: http://localhost:${PORT}`);
  console.log(`   데이터 저장 위치: ${DATA_DIR}`);
});
