/* ═══════════════════════════════════════════════
 * app.js — 메인 앱 로직 (UI · 운행 흐름 · 데이터 연결)
 * ═══════════════════════════════════════════════ */
(() => {
  'use strict';

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => document.querySelectorAll(sel);

  /* ── 상태 ── */
  let vehicles = [], drivers = [];
  let activeTrip = null;          // { startedAt, start:{lat,lon}, vehicleId, driverId, baseKm }
  let liveTimer = null;
  let logMonth = monthKey(new Date());
  let statsMonth = monthKey(new Date());
  let expMonth = monthKey(new Date());
  let editingTripId = null;
  let editingExpenseId = null;
  let tripMap = null; // Leaflet 지도 인스턴스 (모달에서 재사용)

  function monthKey(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }
  function monthLabel(key) { const [y, m] = key.split('-'); return `${y}년 ${Number(m)}월`; }
  function shiftMonth(key, delta) {
    const [y, m] = key.split('-').map(Number);
    return monthKey(new Date(y, m - 1 + delta, 1));
  }
  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function timeStr(d) { return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }

  function toast(msg, ms = 2600) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(t._timer);
    t._timer = setTimeout(() => t.classList.add('hidden'), ms);
  }

  function gpsStatus(state) { // 'off' | 'on' | 'err'
    const el = $('#gps-status');
    el.className = 'gps-status' + (state === 'on' ? ' on' : state === 'err' ? ' err' : '');
    el.textContent = state === 'on' ? 'GPS 추적중' : state === 'err' ? 'GPS 오류' : 'GPS';
  }

  /* ═══════════ 초기화 ═══════════ */
  async function init() {
    vehicles = await DB.all('vehicles');
    drivers = await DB.all('drivers');
    if (vehicles.length === 0) {
      const v = { model: '내 차량', plate: '', odometer: 0 };
      v.id = await DB.add('vehicles', v);
      vehicles = [v];
    }
    if (drivers.length === 0) {
      const d = { name: '본인', dept: '' };
      d.id = await DB.add('drivers', d);
      drivers = [d];
    }
    renderSelects();
    bindTabs();
    bindDrive();
    bindLog();
    bindStats();
    bindExpenses();
    bindSettings();
    bindModal();
    await renderTodayTrips();
    await renderLog();
    await renderStats();
    await renderExpenses();
    await renderSettings();
    await resumeIfNeeded();
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

    // 자동 동기화가 켜져 있으면 앱 시작 시 조용히 양방향 동기화
    Sync.config().then(async cfg => {
      if (cfg.url && cfg.team && cfg.auto) {
        const r = await Sync.fullSync();
        if (r.ok && r.applied > 0) {
          await refreshAfterSync();
          toast(`다른 기기의 변경 ${r.applied}건을 반영했습니다.`);
        }
      }
    });
  }

  function renderSelects() {
    const vOpts = vehicles.map(v => `<option value="${v.id}">${escapeHtml(v.model)}${v.plate ? ' (' + escapeHtml(v.plate) + ')' : ''}</option>`).join('');
    const dOpts = drivers.map(d => `<option value="${d.id}">${escapeHtml(d.name)}</option>`).join('');
    for (const id of ['drive-vehicle', 'f-vehicle', 'stats-vehicle', 'x-vehicle']) $('#' + id).innerHTML = vOpts;
    $('#log-vehicle').innerHTML = '<option value="">전체</option>' + vOpts;
    $('#exp-vehicle').innerHTML = '<option value="">전체</option>' + vOpts;
    for (const id of ['drive-driver', 'f-driver']) $('#' + id).innerHTML = dOpts;
  }

  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  /* ═══════════ 탭 ═══════════ */
  function bindTabs() {
    $$('.tab-bar button').forEach(btn => btn.addEventListener('click', () => {
      $$('.tab-bar button').forEach(b => b.classList.toggle('active', b === btn));
      $$('.tab').forEach(t => t.classList.toggle('active', t.id === btn.dataset.tab));
      if (btn.dataset.tab === 'tab-log') renderLog();
      if (btn.dataset.tab === 'tab-stats') renderStats();
      if (btn.dataset.tab === 'tab-expense') renderExpenses();
      if (btn.dataset.tab === 'tab-settings') renderSettings();
    }));
  }

  /* ═══════════ 운행 탭 ═══════════ */
  function bindDrive() {
    $('#btn-start').addEventListener('click', () => startTrip(false));
    $('#btn-stop').addEventListener('click', endTrip);
    $('#auto-detect').addEventListener('change', (e) => {
      if (e.target.checked) {
        AI.startAutoDetect({
          isDriving: () => !!activeTrip,
          onDriveStart: () => { toast('🤖 주행이 감지되어 운행을 시작합니다.'); startTrip(true); },
          onDriveEnd: () => { toast('🤖 정차가 감지되어 운행을 종료합니다.'); endTrip(); },
        });
        $('#auto-detect-status').textContent = '자동 감지 대기 중… (화면이 켜져 있는 동안 동작합니다)';
      } else {
        AI.stopAutoDetect();
        $('#auto-detect-status').textContent = '';
      }
    });
  }

  async function startTrip(auto) {
    if (activeTrip) return;
    const vehicleId = Number($('#drive-vehicle').value);
    const driverId = Number($('#drive-driver').value);
    let start = null;
    try { start = await Geo.currentPosition(); }
    catch (e) {
      if (!auto) { toast('현재 위치를 가져올 수 없습니다. 위치 권한을 확인해 주세요.'); gpsStatus('err'); return; }
    }
    activeTrip = { startedAt: Date.now(), start, vehicleId, driverId, baseKm: 0, liveKm: 0 };
    await DB.setSetting('activeTrip', activeTrip);
    beginTracking();
    $('#drive-idle').classList.add('hidden');
    $('#drive-active').classList.remove('hidden');
    if (start) {
      Geo.reverseGeocode(start.lat, start.lon).then(addr => {
        activeTrip.startAddress = addr;
        $('#live-origin').textContent = `출발지: ${addr}`;
        DB.setSetting('activeTrip', activeTrip);
      });
    }
  }

  function beginTracking() {
    gpsStatus('on');
    let lastSave = 0;
    Geo.startTracking((u) => {
      activeTrip.liveKm = activeTrip.baseKm + u.distanceKm;
      activeTrip.last = { lat: u.lat, lon: u.lon };
      if (!activeTrip.start) activeTrip.start = { lat: u.lat, lon: u.lon }; // 시작 위치 못 얻었던 경우 보정
      $('#live-dist').textContent = activeTrip.liveKm.toFixed(1);
      $('#live-speed').textContent = Math.round(u.speedKmh);
      // 새로고침 대비 30초마다 진행 상황 저장
      if (Date.now() - lastSave > 30000) {
        lastSave = Date.now();
        DB.setSetting('activeTrip', { ...activeTrip, baseKm: activeTrip.liveKm });
      }
    }, () => gpsStatus('err'));
    liveTimer = setInterval(() => {
      const s = Math.floor((Date.now() - activeTrip.startedAt) / 1000);
      const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
      $('#live-time').textContent = h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
        : `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    }, 1000);
  }

  async function endTrip() {
    if (!activeTrip) return;
    const result = Geo.stopTracking();
    clearInterval(liveTimer);
    gpsStatus('off');

    const trip = await buildTripRecord(result);
    $('#drive-idle').classList.remove('hidden');
    $('#drive-active').classList.add('hidden');
    $('#live-origin').textContent = '';
    $('#live-dist').textContent = '0.0';
    $('#live-time').textContent = '00:00';
    activeTrip = null;
    await DB.setSetting('activeTrip', null);

    if (!trip) { toast('이동이 기록되지 않아 저장하지 않았습니다.'); return; }
    await renderTodayTrips();
    openModal(trip.id); // 저장 직후 확인/보완할 수 있게 편집창 표시
    toast(`운행 저장 완료 — ${trip.distanceKm.toFixed(1)}km`);
    Sync.autoPush(); // 자동 동기화(설정 시) — 실패해도 로컬 기록에는 영향 없음
  }

  /** 추적 결과 → 운행 기록 생성 (주소 변환·AI 분류·계기판 거리 포함) */
  async function buildTripRecord(result) {
    const at = activeTrip;
    const startPos = at.start || (result && result.start);
    const endPos = (result && result.end) || at.last;
    const distanceKm = Math.round(((result ? result.distanceKm : 0) + at.baseKm) * 10) / 10;
    if (!startPos || !endPos || distanceKm < 0.1) return null;

    const started = new Date(at.startedAt), ended = new Date();
    const [startAddress, endAddress] = await Promise.all([
      at.startAddress ? Promise.resolve(at.startAddress) : Geo.reverseGeocode(startPos.lat, startPos.lon),
      Geo.reverseGeocode(endPos.lat, endPos.lon),
    ]);
    const startPlace = await AI.recordVisit(startPos.lat, startPos.lon, startAddress);
    const endPlace = await AI.recordVisit(endPos.lat, endPos.lon, endAddress);

    const date = `${started.getFullYear()}-${String(started.getMonth() + 1).padStart(2, '0')}-${String(started.getDate()).padStart(2, '0')}`;
    const ai = await AI.classifyTrip({ startPlace, endPlace, date, startTime: timeStr(started) });

    const vehicle = vehicles.find(v => v.id === at.vehicleId);
    const odoBefore = vehicle ? Math.round(vehicle.odometer || 0) : null;
    const odoAfter = odoBefore != null ? Math.round(odoBefore + distanceKm) : null;

    const trip = {
      date, startTime: timeStr(started), endTime: timeStr(ended),
      startAddress: AI.displayName(startPlace, startAddress),
      endAddress: AI.displayName(endPlace, endAddress),
      startCoords: startPos, endCoords: endPos,
      startPlaceId: startPlace.id, endPlaceId: endPlace.id,
      distanceKm, odoBefore, odoAfter,
      vehicleId: at.vehicleId, driverId: at.driverId,
      purpose: ai.purpose, purposeConfirmed: false,
      aiReason: ai.reason, note: '',
      path: result ? result.path : [],
    };
    trip.id = await DB.add('trips', trip);
    if (vehicle) { vehicle.odometer = odoAfter; await DB.put('vehicles', vehicle); }
    return trip;
  }

  /** 앱이 운행 중 새로고침/재시작된 경우 추적 재개 */
  async function resumeIfNeeded() {
    const saved = await DB.getSetting('activeTrip', null);
    if (!saved) return;
    activeTrip = { ...saved, baseKm: saved.baseKm || 0 };
    $('#drive-idle').classList.add('hidden');
    $('#drive-active').classList.remove('hidden');
    if (activeTrip.startAddress) $('#live-origin').textContent = `출발지: ${activeTrip.startAddress}`;
    beginTracking();
    toast('진행 중이던 운행을 이어서 기록합니다.');
  }

  /* ═══════════ 운행 목록 렌더링 ═══════════ */
  function tripRowHtml(t) {
    return `
      <div class="trip" data-id="${t.id}">
        <span class="t-time">${t.startTime}</span>
        <div class="t-route">
          <div class="t-path">${escapeHtml(t.startAddress || '?')} → ${escapeHtml(t.endAddress || '?')}</div>
          <div class="t-note">${escapeHtml(t.note || '')}</div>
        </div>
        <span class="badge ${t.purpose}">${AI.label(t.purpose)}${t.purposeConfirmed ? '' : ' ·AI'}</span>
        <span class="t-dist">${(t.distanceKm || 0).toFixed(1)}km</span>
      </div>`;
  }

  async function renderTodayTrips() {
    const today = todayStr();
    const trips = (await DB.tripsBetween(today, today))
      .sort((a, b) => b.startTime.localeCompare(a.startTime));
    $('#today-trips').innerHTML = trips.length
      ? trips.map(tripRowHtml).join('')
      : '<div class="empty">오늘 기록된 운행이 없습니다.</div>';
    bindTripClicks($('#today-trips'));
  }

  function bindTripClicks(container) {
    container.querySelectorAll('.trip').forEach(el =>
      el.addEventListener('click', () => openModal(Number(el.dataset.id))));
  }

  /* ═══════════ 일지 탭 ═══════════ */
  function bindLog() {
    $('#log-prev').addEventListener('click', () => { logMonth = shiftMonth(logMonth, -1); renderLog(); });
    $('#log-next').addEventListener('click', () => { logMonth = shiftMonth(logMonth, 1); renderLog(); });
    $('#log-vehicle').addEventListener('change', renderLog);
    $('#btn-add-manual').addEventListener('click', () => openModal(null));
  }

  async function renderLog() {
    $('#log-month').textContent = monthLabel(logMonth);
    const vFilter = $('#log-vehicle').value;
    let trips = await DB.tripsBetween(`${logMonth}-01`, `${logMonth}-31`);
    if (vFilter) trips = trips.filter(t => t.vehicleId === Number(vFilter));
    trips.sort((a, b) => (b.date + b.startTime).localeCompare(a.date + a.startTime));

    const byDate = {};
    for (const t of trips) (byDate[t.date] ||= []).push(t);

    const html = Object.entries(byDate).map(([date, list]) => {
      const total = list.reduce((s, t) => s + (t.distanceKm || 0), 0);
      const d = new Date(date + 'T00:00');
      const dow = ['일', '월', '화', '수', '목', '금', '토'][d.getDay()];
      return `
        <div class="day-group">
          <div class="day-head">
            <span class="d-date">${date} (${dow})</span>
            <span class="d-total">${list.length}건 · ${total.toFixed(1)}km</span>
          </div>
          ${list.map(tripRowHtml).join('')}
        </div>`;
    }).join('');
    $('#log-list').innerHTML = html || '<div class="card"><div class="empty">이 달의 운행 기록이 없습니다.</div></div>';
    bindTripClicks($('#log-list'));
  }

  /* ═══════════ 통계 탭 ═══════════ */
  function bindStats() {
    $('#stats-prev').addEventListener('click', () => { statsMonth = shiftMonth(statsMonth, -1); renderStats(); });
    $('#stats-next').addEventListener('click', () => { statsMonth = shiftMonth(statsMonth, 1); renderStats(); });
    $('#stats-vehicle').addEventListener('change', renderStats);
    $('#btn-export-nts').addEventListener('click', async () => {
      const { vehicle, trips } = await statsData();
      if (!trips.length) { toast('내보낼 기록이 없습니다.'); return; }
      const [y, m] = statsMonth.split('-').map(Number);
      await Exporter.exportNts(y, m, vehicle, trips, drivers);
      toast('운행기록부 CSV를 다운로드했습니다.');
    });
    $('#btn-export-json').addEventListener('click', async () => {
      await Exporter.exportJson();
      toast('백업 파일을 다운로드했습니다.');
    });
    bindReport();
  }

  /* ═══════════ AI 월간 리포트 ═══════════ */
  function bindReport() {
    $('#btn-report').addEventListener('click', async () => {
      const [y, m] = statsMonth.split('-').map(Number);
      $('#report-title').textContent = `${y}년 ${m}월 운행 리포트`;
      $('#report-text').textContent = '';
      $('#report-status').textContent = '리포트를 생성하고 있습니다…';
      $('#report-modal').classList.remove('hidden');

      // 리포트는 항상 전체 차량 기준 (통계 탭 필터와 무관)
      const trips = await DB.tripsBetween(`${statsMonth}-01`, `${statsMonth}-31`);
      const result = await Report.generate(statsMonth, trips, vehicles, drivers);
      $('#report-text').textContent = result.text;
      $('#report-status').textContent =
        result.source === 'claude' ? 'Claude AI가 작성한 리포트입니다.'
        : result.error ? `AI 리포트 생성 실패(${result.error}) — 기본 요약으로 대체했습니다.`
        : 'Claude API 키를 설정하면 세무 시사점이 포함된 AI 리포트를 받을 수 있습니다.';
    });
    $('#report-close').addEventListener('click', () => $('#report-modal').classList.add('hidden'));
    $('#report-modal').addEventListener('click', (e) => {
      if (e.target.id === 'report-modal') $('#report-modal').classList.add('hidden');
    });
    $('#report-copy').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText($('#report-text').textContent);
        toast('리포트를 복사했습니다.');
      } catch (e) { toast('복사에 실패했습니다.'); }
    });
  }

  async function statsData() {
    const vehicleId = Number($('#stats-vehicle').value);
    const vehicle = vehicles.find(v => v.id === vehicleId) || null;
    let trips = await DB.tripsBetween(`${statsMonth}-01`, `${statsMonth}-31`);
    if (vehicle) trips = trips.filter(t => t.vehicleId === vehicle.id);
    return { vehicle, trips };
  }

  async function renderStats() {
    $('#stats-month').textContent = monthLabel(statsMonth);
    const { trips } = await statsData();
    const sum = p => trips.filter(t => t.purpose === p).reduce((s, t) => s + (t.distanceKm || 0), 0);
    const total = trips.reduce((s, t) => s + (t.distanceKm || 0), 0);
    const biz = sum('business'), commute = sum('commute'), personal = sum('personal');
    const workKm = biz + commute;
    const ratio = total > 0 ? workKm / total * 100 : 0;
    $('#stats-summary').innerHTML = `
      <div class="s-item"><b>${trips.length}</b><small>운행 건수</small></div>
      <div class="s-item"><b>${total.toFixed(1)}</b><small>총 주행 (km)</small></div>
      <div class="s-item"><b>${biz.toFixed(1)}</b><small>일반업무 (km)</small></div>
      <div class="s-item"><b>${commute.toFixed(1)}</b><small>출·퇴근 (km)</small></div>
      <div class="s-item"><b>${personal.toFixed(1)}</b><small>비업무 (km)</small></div>
      <div class="s-item"><b>${workKm.toFixed(1)}</b><small>업무용 합계 (km)</small></div>`;
    $('#usage-fill').style.width = `${ratio.toFixed(1)}%`;
    $('#usage-pct').textContent = total > 0 ? `${ratio.toFixed(1)}%` : '기록 없음';
  }

  /* ═══════════ 비용 탭 ═══════════ */
  const EXP_TYPE = {
    fuel: '⛽ 주유', maintenance: '🔧 정비', toll: '🛣️ 통행료', parking: '🅿️ 주차', etc: '기타',
  };
  const won = (n) => Math.round(n || 0).toLocaleString('ko-KR');

  function bindExpenses() {
    $('#exp-prev').addEventListener('click', () => { expMonth = shiftMonth(expMonth, -1); renderExpenses(); });
    $('#exp-next').addEventListener('click', () => { expMonth = shiftMonth(expMonth, 1); renderExpenses(); });
    $('#exp-vehicle').addEventListener('change', renderExpenses);
    $('#btn-add-expense').addEventListener('click', () => openExpenseModal(null));

    // 비용 모달
    $('#x-cancel').addEventListener('click', closeExpenseModal);
    $('#expense-modal').addEventListener('click', (e) => { if (e.target.id === 'expense-modal') closeExpenseModal(); });
    $('#x-type').addEventListener('change', () =>
      $('#x-fuel-row').classList.toggle('hidden', $('#x-type').value !== 'fuel'));
    $('#x-delete').addEventListener('click', async () => {
      if (!editingExpenseId || !confirm('이 비용 기록을 삭제할까요?')) return;
      await DB.del('expenses', editingExpenseId);
      closeExpenseModal();
      await renderExpenses();
      toast('삭제했습니다.');
    });
    $('#expense-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const exp = {
        date: $('#x-date').value,
        type: $('#x-type').value,
        amount: Math.round(Number($('#x-amount').value) || 0),
        vehicleId: Number($('#x-vehicle').value),
        liters: $('#x-type').value === 'fuel' ? (Number($('#x-liters').value) || null) : null,
        odometer: $('#x-type').value === 'fuel' ? (Number($('#x-odometer').value) || null) : null,
        memo: $('#x-memo').value.trim(),
      };
      if (editingExpenseId) { exp.id = editingExpenseId; await DB.put('expenses', exp); }
      else await DB.add('expenses', exp);
      closeExpenseModal();
      await renderExpenses();
      toast('저장했습니다.');
      Sync.autoPush();
    });
  }

  async function openExpenseModal(expenseId) {
    editingExpenseId = expenseId;
    const x = expenseId ? await DB.get('expenses', expenseId) : null;
    $('#expense-title').textContent = x ? '비용 기록 수정' : '비용 기록 추가';
    $('#x-delete').classList.toggle('hidden', !x);
    $('#x-date').value = x?.date || todayStr();
    $('#x-type').value = x?.type || 'fuel';
    $('#x-amount').value = x?.amount ?? '';
    $('#x-vehicle').value = x?.vehicleId || vehicles[0]?.id;
    $('#x-liters').value = x?.liters ?? '';
    $('#x-odometer').value = x?.odometer ?? '';
    $('#x-memo').value = x?.memo || '';
    $('#x-fuel-row').classList.toggle('hidden', ($('#x-type').value) !== 'fuel');
    $('#expense-modal').classList.remove('hidden');
  }

  function closeExpenseModal() {
    $('#expense-modal').classList.add('hidden');
    editingExpenseId = null;
  }

  async function renderExpenses() {
    $('#exp-month').textContent = monthLabel(expMonth);
    const vFilter = $('#exp-vehicle').value;
    let expenses = await DB.expensesBetween(`${expMonth}-01`, `${expMonth}-31`);
    if (vFilter) expenses = expenses.filter(x => x.vehicleId === Number(vFilter));
    expenses.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);

    // 요약
    const sumType = (t) => expenses.filter(x => x.type === t).reduce((s, x) => s + (x.amount || 0), 0);
    const total = expenses.reduce((s, x) => s + (x.amount || 0), 0);
    let trips = await DB.tripsBetween(`${expMonth}-01`, `${expMonth}-31`);
    if (vFilter) trips = trips.filter(t => t.vehicleId === Number(vFilter));
    const monthKm = trips.reduce((s, t) => s + (t.distanceKm || 0), 0);
    $('#exp-summary').innerHTML = `
      <div class="s-item"><b>${won(total)}</b><small>총 비용 (원)</small></div>
      <div class="s-item"><b>${won(sumType('fuel'))}</b><small>주유 (원)</small></div>
      <div class="s-item"><b>${won(sumType('maintenance'))}</b><small>정비 (원)</small></div>
      <div class="s-item"><b>${won(sumType('toll') + sumType('parking') + sumType('etc'))}</b><small>통행·주차·기타 (원)</small></div>
      <div class="s-item"><b>${monthKm > 0 ? won(total / monthKm) : '—'}</b><small>km당 비용 (원)</small></div>
      <div class="s-item"><b>${fuelEfficiency(expenses) ?? '—'}</b><small>평균 연비 (km/L)</small></div>`;
    $('#exp-fuel-eff').textContent = fuelEfficiency(expenses)
      ? '※ 연비는 이번 달 주유 기록의 계기판 거리 간격과 주유량으로 추정한 값입니다.'
      : '주유 기록에 주유량(L)과 계기판 거리를 입력하면 연비가 계산됩니다.';

    // 목록
    $('#exp-list').innerHTML = expenses.length ? `
      <div class="day-group">
        ${expenses.map(x => `
          <div class="trip" data-xid="${x.id}">
            <span class="t-time">${x.date.slice(5)}</span>
            <div class="t-route">
              <div class="t-path">${EXP_TYPE[x.type] || x.type}${x.liters ? ` · ${x.liters}L` : ''}</div>
              <div class="t-note">${escapeHtml(x.memo || '')}</div>
            </div>
            <span class="t-dist">${won(x.amount)}원</span>
          </div>`).join('')}
      </div>` : '<div class="card"><div class="empty">이 달의 비용 기록이 없습니다.</div></div>';
    $('#exp-list').querySelectorAll('.trip').forEach(el =>
      el.addEventListener('click', () => openExpenseModal(Number(el.dataset.xid))));
  }

  /** 주유 기록 2건 이상 + 계기판 거리/주유량이 있으면 평균 연비(km/L) 추정 */
  function fuelEfficiency(expenses) {
    const fuels = expenses.filter(x => x.type === 'fuel' && x.odometer && x.liters)
      .sort((a, b) => a.odometer - b.odometer);
    if (fuels.length < 2) return null;
    const km = fuels[fuels.length - 1].odometer - fuels[0].odometer;
    // 마지막 주유분은 아직 소비 전이므로 제외
    const liters = fuels.slice(0, -1).reduce((s, x) => s + x.liters, 0);
    if (km <= 0 || liters <= 0) return null;
    return (km / liters).toFixed(1);
  }

  /* ═══════════ 설정 탭 ═══════════ */
  function bindSettings() {
    $('#btn-add-vehicle').addEventListener('click', async () => {
      const model = prompt('차종 (예: 그랜저 하이브리드)');
      if (!model) return;
      const plate = prompt('자동차등록번호 (예: 12가 3456)') || '';
      const odo = Number(prompt('현재 계기판 누적거리 (km)') || 0);
      const v = { model, plate, odometer: odo };
      v.id = await DB.add('vehicles', v);
      vehicles.push(v);
      renderSelects(); renderSettings();
    });
    $('#btn-add-driver').addEventListener('click', async () => {
      const name = prompt('운전자 성명');
      if (!name) return;
      const dept = prompt('부서 (예: 영업팀)') || '';
      const d = { name, dept };
      d.id = await DB.add('drivers', d);
      drivers.push(d);
      renderSelects(); renderSettings();
    });
    $('#btn-save-settings').addEventListener('click', async () => {
      await DB.setSetting('company', $('#set-company').value.trim());
      await DB.setSetting('kakaoKey', $('#set-kakao').value.trim());
      await DB.setSetting('claudeKey', $('#set-claude').value.trim());
      await saveSyncSettings();
      toast('설정을 저장했습니다.');
    });
    $('#btn-sync-now').addEventListener('click', async () => {
      await saveSyncSettings(); // 입력만 하고 저장을 안 눌렀어도 반영
      $('#sync-status').textContent = '동기화 중… (업로드 후 다른 기기의 기록을 내려받습니다)';
      const r = await Sync.fullSync();
      if (r.ok && r.applied > 0) await refreshAfterSync(); // renderSettings가 상태 문구를 덮으므로 먼저 실행
      $('#sync-status').textContent = r.message;
      toast(r.ok ? '동기화 완료' : '동기화 실패');
    });
    $('#btn-import-json').addEventListener('click', () => $('#import-file').click());
    $('#import-file').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        await DB.importAll(data);
        vehicles = await DB.all('vehicles');
        drivers = await DB.all('drivers');
        renderSelects();
        await Promise.all([renderTodayTrips(), renderLog(), renderStats(), renderExpenses(), renderSettings()]);
        toast('백업을 복원했습니다.');
      } catch (err) { toast('복원 실패: 올바른 백업 파일이 아닙니다.'); }
      e.target.value = '';
    });
  }

  /** 풀 동기화로 데이터가 바뀐 뒤 화면/상태 새로고침 */
  async function refreshAfterSync() {
    vehicles = await DB.all('vehicles');
    drivers = await DB.all('drivers');
    renderSelects();
    await Promise.all([renderTodayTrips(), renderLog(), renderStats(), renderExpenses(), renderSettings()]);
  }

  async function saveSyncSettings() {
    await DB.setSetting('syncUrl', $('#set-sync-url').value.trim());
    await DB.setSetting('syncTeam', $('#set-sync-team').value.trim());
    await DB.setSetting('syncDevice', $('#set-sync-device').value.trim());
    await DB.setSetting('syncAuto', $('#set-sync-auto').checked);
  }

  async function renderSettings() {
    $('#set-company').value = await DB.getSetting('company', '');
    $('#set-kakao').value = await DB.getSetting('kakaoKey', '');
    $('#set-claude').value = await DB.getSetting('claudeKey', '');
    $('#set-sync-url').value = await DB.getSetting('syncUrl', '');
    $('#set-sync-team').value = await DB.getSetting('syncTeam', '');
    $('#set-sync-device').value = await DB.getSetting('syncDevice', '');
    $('#set-sync-auto').checked = await DB.getSetting('syncAuto', false);
    const last = await Sync.lastSyncAt();
    $('#sync-status').textContent = last ? `마지막 동기화: ${last.replace('T', ' ').slice(0, 16)}` : '';

    $('#vehicle-list').innerHTML = vehicles.map(v => `
      <div class="m-item">
        <div class="m-info"><b>${escapeHtml(v.model)}</b>
          <small>${escapeHtml(v.plate || '번호 미등록')} · 누적 ${Math.round(v.odometer || 0).toLocaleString()}km</small></div>
        <div class="m-actions">
          <button class="btn-small" data-act="edit-vehicle" data-id="${v.id}">수정</button>
          <button class="btn-small" data-act="del-vehicle" data-id="${v.id}">삭제</button>
        </div>
      </div>`).join('') || '<div class="empty">등록된 차량이 없습니다.</div>';

    $('#driver-list').innerHTML = drivers.map(d => `
      <div class="m-item">
        <div class="m-info"><b>${escapeHtml(d.name)}</b><small>${escapeHtml(d.dept || '부서 미지정')}</small></div>
        <div class="m-actions">
          <button class="btn-small" data-act="edit-driver" data-id="${d.id}">수정</button>
          <button class="btn-small" data-act="del-driver" data-id="${d.id}">삭제</button>
        </div>
      </div>`).join('') || '<div class="empty">등록된 운전자가 없습니다.</div>';

    const places = (await DB.all('places')).sort((a, b) => (b.visits || 0) - (a.visits || 0)).slice(0, 30);
    const kindLabel = { home: '🏠 집', work: '🏢 회사', client: '🤝 거래처', '': '미지정' };
    $('#place-list').innerHTML = places.map(p => `
      <div class="m-item">
        <div class="m-info"><b>${escapeHtml(p.label || p.address || '이름 없는 장소')}</b>
          <small>${kindLabel[p.kind] || '미지정'} · 방문 ${p.visits || 0}회</small></div>
        <div class="m-actions">
          <button class="btn-small" data-act="edit-place" data-id="${p.id}">이름/종류</button>
        </div>
      </div>`).join('') || '<div class="empty">운행이 쌓이면 자주 가는 장소가 자동으로 등록됩니다.</div>';

    bindManageActions();
  }

  function bindManageActions() {
    $$('#tab-settings [data-act]').forEach(btn => {
      btn.onclick = async () => {
        const id = Number(btn.dataset.id);
        const act = btn.dataset.act;
        if (act === 'edit-vehicle') {
          const v = vehicles.find(x => x.id === id);
          v.model = prompt('차종', v.model) || v.model;
          v.plate = prompt('자동차등록번호', v.plate) ?? v.plate;
          v.odometer = Number(prompt('계기판 누적거리 (km)', v.odometer) || v.odometer);
          await DB.put('vehicles', v);
        } else if (act === 'del-vehicle') {
          if (vehicles.length <= 1) { toast('최소 1대의 차량이 필요합니다.'); return; }
          if (!confirm('이 차량을 삭제할까요? (운행 기록은 유지됩니다)')) return;
          await DB.del('vehicles', id);
          vehicles = vehicles.filter(x => x.id !== id);
        } else if (act === 'edit-driver') {
          const d = drivers.find(x => x.id === id);
          d.name = prompt('성명', d.name) || d.name;
          d.dept = prompt('부서', d.dept) ?? d.dept;
          await DB.put('drivers', d);
        } else if (act === 'del-driver') {
          if (drivers.length <= 1) { toast('최소 1명의 운전자가 필요합니다.'); return; }
          if (!confirm('이 운전자를 삭제할까요?')) return;
          await DB.del('drivers', id);
          drivers = drivers.filter(x => x.id !== id);
        } else if (act === 'edit-place') {
          const p = await DB.get('places', id);
          const label = prompt('장소 이름 (예: 본사, 김포공장, A거래처)', p.label || '');
          if (label !== null) p.label = label.trim();
          const kind = prompt('종류를 입력하세요 — home(집) / work(회사) / client(거래처) / 빈칸(기타)', p.kind || '');
          if (kind !== null && ['home', 'work', 'client', ''].includes(kind.trim())) p.kind = kind.trim();
          await DB.put('places', p);
        }
        renderSelects();
        renderSettings();
      };
    });
  }

  /* ═══════════ 운행 편집 모달 ═══════════ */
  function bindModal() {
    $('#f-cancel').addEventListener('click', closeModal);
    $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
    $('#f-delete').addEventListener('click', async () => {
      if (!editingTripId || !confirm('이 운행 기록을 삭제할까요?')) return;
      await DB.del('trips', editingTripId);
      closeModal();
      await Promise.all([renderTodayTrips(), renderLog(), renderStats()]);
      toast('삭제했습니다.');
    });
    $('#trip-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const base = editingTripId ? await DB.get('trips', editingTripId) : {};
      const trip = {
        ...base,
        date: $('#f-date').value,
        startTime: $('#f-start-time').value,
        endTime: $('#f-end-time').value,
        startAddress: $('#f-origin').value.trim(),
        endAddress: $('#f-dest').value.trim(),
        distanceKm: Math.round(Number($('#f-dist').value) * 10) / 10,
        vehicleId: Number($('#f-vehicle').value),
        driverId: Number($('#f-driver').value),
        purpose: $('#f-purpose').value,
        purposeConfirmed: true,
        note: $('#f-note').value.trim(),
      };
      if (editingTripId) { trip.id = editingTripId; await DB.put('trips', trip); }
      else {
        const vehicle = vehicles.find(v => v.id === trip.vehicleId);
        if (vehicle) {
          trip.odoBefore = Math.round(vehicle.odometer || 0);
          trip.odoAfter = Math.round(trip.odoBefore + trip.distanceKm);
          vehicle.odometer = trip.odoAfter;
          await DB.put('vehicles', vehicle);
        }
        await DB.add('trips', trip);
      }
      closeModal();
      await Promise.all([renderTodayTrips(), renderLog(), renderStats()]);
      toast('저장했습니다.');
      Sync.autoPush();
    });
  }

  /** 운행 경로/출발·도착 지점을 모달 안 지도에 표시 (Leaflet) */
  function renderTripMap(t) {
    const el = $('#f-map');
    const hasPath = t?.path && t.path.length >= 2;
    const hasEnds = t?.startCoords && t?.endCoords;
    if (typeof L === 'undefined' || (!hasPath && !hasEnds)) {
      el.classList.add('hidden');
      return;
    }
    el.classList.remove('hidden');
    if (!tripMap) {
      tripMap = L.map('f-map', { attributionControl: true, zoomControl: false });
      L.control.zoom({ position: 'bottomright' }).addTo(tripMap);
      L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap contributors',
      }).addTo(tripMap);
      tripMap._layers2 = L.layerGroup().addTo(tripMap); // 경로/마커 전용 레이어
    }
    tripMap._layers2.clearLayers();

    const pts = hasPath
      ? t.path.map(p => [p.lat, p.lon])
      : [[t.startCoords.lat, t.startCoords.lon], [t.endCoords.lat, t.endCoords.lon]];
    if (hasPath) {
      L.polyline(pts, { color: '#1a56db', weight: 4, opacity: 0.85 }).addTo(tripMap._layers2);
    } else {
      L.polyline(pts, { color: '#1a56db', weight: 3, opacity: 0.5, dashArray: '6 8' }).addTo(tripMap._layers2);
    }
    L.circleMarker(pts[0], { radius: 7, color: '#059669', fillColor: '#059669', fillOpacity: 1 })
      .bindPopup('출발').addTo(tripMap._layers2);
    L.circleMarker(pts[pts.length - 1], { radius: 7, color: '#dc2626', fillColor: '#dc2626', fillOpacity: 1 })
      .bindPopup('도착').addTo(tripMap._layers2);

    // 모달이 표시된 뒤에 크기를 계산해야 타일이 올바르게 배치됨
    setTimeout(() => {
      tripMap.invalidateSize();
      tripMap.fitBounds(L.latLngBounds(pts), { padding: [24, 24] });
    }, 60);
  }

  async function openModal(tripId) {
    editingTripId = tripId;
    const t = tripId ? await DB.get('trips', tripId) : null;
    $('#modal-title').textContent = t ? '운행 기록 확인/수정' : '수동 기록 추가';
    $('#f-delete').classList.toggle('hidden', !t);
    $('#f-date').value = t?.date || todayStr();
    $('#f-start-time').value = t?.startTime || timeStr(new Date());
    $('#f-end-time').value = t?.endTime || timeStr(new Date());
    $('#f-origin').value = t?.startAddress || '';
    $('#f-dest').value = t?.endAddress || '';
    $('#f-dist').value = t?.distanceKm ?? '';
    $('#f-vehicle').value = t?.vehicleId || vehicles[0]?.id;
    $('#f-driver').value = t?.driverId || drivers[0]?.id;
    $('#f-purpose').value = t?.purpose || 'business';
    $('#f-note').value = t?.note || '';
    const hint = $('#f-ai-hint');
    if (t && !t.purposeConfirmed && t.aiReason) {
      hint.textContent = `🤖 AI 분류: ${AI.label(t.purpose)} — ${t.aiReason}`;
      hint.classList.remove('hidden');
    } else hint.classList.add('hidden');
    $('#modal').classList.remove('hidden');
    renderTripMap(t);
  }

  function closeModal() {
    $('#modal').classList.add('hidden');
    editingTripId = null;
  }

  document.addEventListener('DOMContentLoaded', init);
})();
