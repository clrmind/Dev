/* ═══════════════════════════════════════════════
 * report.js — 월간 리포트 자연어 요약
 *
 * 두 가지 엔진:
 *  1) Claude API (설정에서 API 키 입력 시) — 고품질 자연어 리포트
 *  2) 로컬 요약 (키 없음/오프라인/오류 시 폴백) — 규칙 기반 한국어 요약
 * API 키는 이 기기(IndexedDB)에만 저장되며, 운행 통계 요약만 전송됩니다.
 * ═══════════════════════════════════════════════ */
const Report = (() => {
  const CLAUDE_MODEL = 'claude-opus-4-8';

  /* ── 리포트 입력 데이터 집계 ── */
  function aggregate(monthKey, trips, vehicles, drivers, expenses = []) {
    const [y, m] = monthKey.split('-').map(Number);
    const sum = (list) => list.reduce((s, t) => s + (t.distanceKm || 0), 0);
    const byPurpose = (p) => trips.filter(t => t.purpose === p);
    const total = sum(trips);
    const biz = sum(byPurpose('business'));
    const commute = sum(byPurpose('commute'));
    const personal = sum(byPurpose('personal'));
    const workKm = biz + commute;

    // 날짜별 집계 → 최다 운행일
    const byDate = {};
    for (const t of trips) {
      byDate[t.date] = byDate[t.date] || { count: 0, km: 0 };
      byDate[t.date].count++;
      byDate[t.date].km += t.distanceKm || 0;
    }
    const busiest = Object.entries(byDate).sort((a, b) => b[1].km - a[1].km)[0] || null;

    // 자주 간 목적지 상위 5
    const destCount = {};
    for (const t of trips) {
      const d = (t.endAddress || '').trim();
      if (d) destCount[d] = (destCount[d] || 0) + 1;
    }
    const topDests = Object.entries(destCount).sort((a, b) => b[1] - a[1]).slice(0, 5);

    // 차량별 집계
    const byVehicle = vehicles.map(v => {
      const vt = trips.filter(t => t.vehicleId === v.id);
      return { name: v.model, plate: v.plate, count: vt.length, km: sum(vt) };
    }).filter(x => x.count > 0);

    // 운전자별 집계
    const byDriver = drivers.map(d => {
      const dt = trips.filter(t => t.driverId === d.id);
      return { name: d.name, dept: d.dept, count: dt.length, km: sum(dt) };
    }).filter(x => x.count > 0);

    const longest = [...trips].sort((a, b) => (b.distanceKm || 0) - (a.distanceKm || 0))[0] || null;

    // 비용 집계 (주유/정비/기타)
    const expSum = (type) => expenses.filter(x => x.type === type).reduce((s, x) => s + (x.amount || 0), 0);
    const expTotal = expenses.reduce((s, x) => s + (x.amount || 0), 0);
    const cost = expenses.length ? {
      totalWon: expTotal,
      fuelWon: expSum('fuel'),
      maintenanceWon: expSum('maintenance'),
      etcWon: expTotal - expSum('fuel') - expSum('maintenance'),
      wonPerKm: total > 0 ? expTotal / total : null,
    } : null;

    return {
      year: y, month: m,
      tripCount: trips.length,
      totalKm: total, bizKm: biz, commuteKm: commute, personalKm: personal,
      workKm, usageRatio: total > 0 ? workKm / total * 100 : 0,
      drivingDays: Object.keys(byDate).length,
      avgKmPerTrip: trips.length ? total / trips.length : 0,
      busiest, topDests, byVehicle, byDriver, longest, cost,
      unconfirmedCount: trips.filter(t => !t.purposeConfirmed).length,
    };
  }

  const fmt = (n, d = 1) => Number(n).toFixed(d);

  /* ── 로컬 규칙 기반 요약 ── */
  function localReport(a) {
    if (a.tripCount === 0) return `${a.year}년 ${a.month}월에는 기록된 운행이 없습니다.`;
    const lines = [];
    lines.push(`📊 ${a.year}년 ${a.month}월 운행 요약`);
    lines.push('');
    lines.push(`이번 달에는 총 ${a.drivingDays}일 동안 ${a.tripCount}건, ${fmt(a.totalKm)}km를 운행했습니다. ` +
      `건당 평균 주행거리는 ${fmt(a.avgKmPerTrip)}km입니다.`);
    lines.push('');
    lines.push(`업무 목적별로는 일반업무 ${fmt(a.bizKm)}km, 출·퇴근 ${fmt(a.commuteKm)}km, ` +
      `비업무 ${fmt(a.personalKm)}km로, 업무사용비율은 ${fmt(a.usageRatio)}%입니다.` +
      (a.usageRatio >= 100 ? ' 전체 운행이 업무용으로 인정되는 이상적인 상태입니다.'
        : a.usageRatio >= 90 ? ' 업무사용비율이 높아 대부분의 차량 비용을 인정받을 수 있습니다.'
        : ' 업무사용비율에 따라 차량 관련 비용 중 일부만 인정될 수 있으니 참고하세요.'));
    if (a.busiest) {
      lines.push('');
      lines.push(`가장 많이 운행한 날은 ${a.busiest[0]} (${a.busiest[1].count}건, ${fmt(a.busiest[1].km)}km)입니다.` +
        (a.longest ? ` 최장 운행은 ${a.longest.date} ${a.longest.startAddress || ''} → ${a.longest.endAddress || ''} 구간 ${fmt(a.longest.distanceKm)}km였습니다.` : ''));
    }
    if (a.topDests.length) {
      lines.push('');
      lines.push('자주 방문한 목적지: ' + a.topDests.map(([d, n]) => `${d}(${n}회)`).join(', '));
    }
    if (a.cost) {
      lines.push('');
      lines.push(`차량 비용은 총 ${Math.round(a.cost.totalWon).toLocaleString('ko-KR')}원` +
        `(주유 ${Math.round(a.cost.fuelWon).toLocaleString('ko-KR')}원, 정비 ${Math.round(a.cost.maintenanceWon).toLocaleString('ko-KR')}원, 기타 ${Math.round(a.cost.etcWon).toLocaleString('ko-KR')}원)이며` +
        (a.cost.wonPerKm != null ? `, km당 약 ${Math.round(a.cost.wonPerKm).toLocaleString('ko-KR')}원이 들었습니다.` : '입니다.'));
    }
    if (a.byDriver.length > 1) {
      lines.push('');
      lines.push('운전자별: ' + a.byDriver.map(d => `${d.name} ${d.count}건 ${fmt(d.km)}km`).join(', '));
    }
    if (a.unconfirmedCount > 0) {
      lines.push('');
      lines.push(`⚠️ 운행 목적이 확정되지 않은 기록이 ${a.unconfirmedCount}건 있습니다. ` +
        '일지 탭에서 확인해 주시면 운행기록부의 신뢰도가 높아집니다.');
    }
    return lines.join('\n');
  }

  /* ── Claude API 리포트 ── */
  async function claudeReport(a, apiKey) {
    const prompt = `당신은 법인 차량 관리 어시스턴트입니다. 아래 월간 차량 운행 통계를 바탕으로,
경영지원팀에 제출할 수 있는 자연스러운 한국어 월간 운행 리포트를 작성해 주세요.

요구사항:
- 전체 운행 현황 요약, 업무사용비율에 대한 세무적 시사점(업무용승용차 비용 인정 관점), 운행 패턴 분석, 차량 비용(cost 필드가 있으면) 언급, 다음 달 개선 제안 순으로 구성
- 마크다운 제목 없이 문단 위주로, 400자 내외로 간결하게
- 수치는 제공된 데이터만 사용하고 추측하지 않기

통계 데이터(JSON):
${JSON.stringify(a, null, 2)}`;

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: CLAUDE_MODEL,
        max_tokens: 2048,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error?.message || `Claude API 오류 (HTTP ${res.status})`);
    }
    const data = await res.json();
    const text = (data.content || [])
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('\n')
      .trim();
    if (!text) throw new Error('Claude 응답이 비어 있습니다.');
    return `🤖 ${a.year}년 ${a.month}월 AI 운행 리포트\n\n${text}`;
  }

  /**
   * 월간 리포트 생성.
   * @returns {Promise<{text: string, source: 'claude'|'local', error?: string}>}
   */
  async function generate(monthKey, trips, vehicles, drivers) {
    const expenses = await DB.expensesBetween(`${monthKey}-01`, `${monthKey}-31`).catch(() => []);
    const a = aggregate(monthKey, trips, vehicles, drivers, expenses);
    const apiKey = await DB.getSetting('claudeKey', '');
    if (apiKey && a.tripCount > 0) {
      try {
        return { text: await claudeReport(a, apiKey), source: 'claude' };
      } catch (e) {
        // 실패해도 로컬 요약으로 리포트는 반드시 제공
        return { text: localReport(a), source: 'local', error: e.message };
      }
    }
    return { text: localReport(a), source: 'local' };
  }

  return { generate, aggregate };
})();
