/* ═══════════════════════════════════════════════
 * export.js — 내보내기
 *  - 국세청 업무용승용차 운행기록부 (별지 제29호 서식) CSV
 *  - 전체 데이터 JSON 백업
 * CSV는 UTF-8 BOM 포함 → 한글 Excel에서 바로 열림
 * ═══════════════════════════════════════════════ */
const Exporter = (() => {

  function esc(v) {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  function row(cells) { return cells.map(esc).join(',') + '\r\n'; }

  /**
   * 국세청 별지 제29호 서식(업무용승용차 운행기록부)에 맞춘 CSV 생성
   * @param {Object} opts { year, month, vehicle, trips, drivers, company }
   */
  function ntsCsv({ year, month, vehicle, trips, drivers, company }) {
    const driverName = id => (drivers.find(d => d.id === id)?.name) || '';
    const driverDept = id => (drivers.find(d => d.id === id)?.dept) || '';

    let csv = '﻿'; // BOM
    csv += row([`업무용승용차 운행기록부 (별지 제29호 서식)`]);
    csv += row([`과세기간`, `${year}년 ${month}월`, ``, `법인명`, company || '']);
    csv += row([`차종`, vehicle?.model || '', ``, `자동차등록번호`, vehicle?.plate || '']);
    csv += row([]);
    csv += row(['①사용일자', '②부서', '③성명(사용자)', '④운전자',
      '⑤주행 전 계기판 거리(km)', '⑥주행 후 계기판 거리(km)', '⑦주행거리(km)',
      '⑧출·퇴근용 거리(km)', '⑨일반업무용 거리(km)', '출발지', '도착지', '비고']);

    let totalKm = 0, bizKm = 0, commuteKm = 0;
    const sorted = [...trips].sort((a, b) =>
      (a.date + a.startTime).localeCompare(b.date + b.startTime));

    for (const t of sorted) {
      const km = t.distanceKm || 0;
      totalKm += km;
      const isCommute = t.purpose === 'commute';
      const isBiz = t.purpose === 'business';
      if (isCommute) commuteKm += km;
      if (isBiz) bizKm += km;
      csv += row([
        t.date, driverDept(t.driverId), driverName(t.driverId), driverName(t.driverId),
        t.odoBefore ?? '', t.odoAfter ?? '', km.toFixed(1),
        isCommute ? km.toFixed(1) : '', isBiz ? km.toFixed(1) : '',
        t.startAddress || '', t.endAddress || '',
        (t.purpose === 'personal' ? '[비업무] ' : '') + (t.note || ''),
      ]);
    }

    const workKm = bizKm + commuteKm;
    const ratio = totalKm > 0 ? (workKm / totalKm * 100) : 0;
    csv += row([]);
    csv += row(['⑩과세기간 총 주행거리(km)', totalKm.toFixed(1),
      '⑪업무용 사용거리(km)', workKm.toFixed(1),
      '⑫업무사용비율(%)', ratio.toFixed(1)]);
    return csv;
  }

  function download(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  async function exportNts(year, month, vehicle, trips, drivers) {
    const company = await DB.getSetting('company', '');
    const csv = ntsCsv({ year, month, vehicle, trips, drivers, company });
    const plate = (vehicle?.plate || 'all').replace(/\s/g, '');
    download(`운행기록부_${plate}_${year}-${String(month).padStart(2, '0')}.csv`,
      csv, 'text/csv;charset=utf-8');
  }

  async function exportJson() {
    const data = await DB.exportAll();
    download(`차량운행일지_백업_${new Date().toISOString().slice(0, 10)}.json`,
      JSON.stringify(data, null, 2), 'application/json');
  }

  return { exportNts, exportJson };
})();
