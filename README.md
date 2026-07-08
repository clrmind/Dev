# 🚗 AI 차량운행일지

법인(업무용) 차량을 위한 **AI 자동 차량운행일지** 앱입니다.
스마트폰 GPS로 운행을 기록하고, 출발지·도착지·주행거리를 날짜별로 정리하며,
**국세청 업무용승용차 운행기록부(별지 제29호 서식)** 형식으로 바로 내보낼 수 있습니다.

**Capacitor 네이티브 앱(Android/iOS)** 과 **PWA(브라우저)** 두 가지 형태를 하나의 코드로 지원합니다.
네이티브 앱에서는 화면이 꺼지거나 앱이 백그라운드에 있어도 GPS 추적이 계속됩니다.
모든 운행 데이터는 사용자 기기에만 저장됩니다.

## 주요 기능

### 📍 GPS 운행 기록
- 운행 시작/종료 버튼 한 번으로 GPS 경로 추적
- **네이티브 앱: 백그라운드 추적** (`@capacitor-community/background-geolocation`) — 화면이 꺼져도 기록 유지
- Haversine 기반 주행거리 자동 계산 (GPS 튐·잡음 필터링)
- 좌표 → 주소 자동 변환 (Kakao API 또는 OpenStreetMap, 오프라인 시 좌표 저장 후 보완 가능)
- 운행 중 앱 재시작 시 자동 이어서 기록

### 🤖 AI 자동화
- **운행 자동 감지**: 15km/h 이상 주행이 감지되면 자동 시작, 5분 정차 시 자동 종료
- **자주 가는 장소 학습**: 반경 250m 클러스터링으로 방문 장소 자동 등록, 이름/종류(집·회사·거래처) 지정 가능
- **운행 목적 자동 분류**: 장소 라벨 + 요일/시간대 + 과거 기록 패턴을 학습해
  출·퇴근용 / 일반업무용 / 비업무용을 자동 제안 (사용자가 확정하면 다음부터 더 정확해짐)
- **월간 리포트 자연어 요약**: 통계 탭에서 한 달 운행을 자연어 리포트로 생성
  - 설정에서 **Claude API 키**(선택)를 입력하면 Claude(`claude-opus-4-8`)가
    업무사용비율의 세무 시사점, 운행 패턴 분석, 개선 제안까지 담은 리포트를 작성
  - 키가 없거나 오프라인이면 로컬 규칙 기반 요약으로 자동 대체 — 리포트는 항상 생성됨
  - API 키는 기기(IndexedDB)에만 저장되고, 리포트 생성 시 개별 주소가 아닌 집계 통계만 전송

### 📄 법인 세무 대응
- 국세청 **업무용승용차 운행기록부(별지 제29호 서식)** 항목 그대로 CSV(Excel) 내보내기
  - 사용일자 / 부서·성명 / 주행 전·후 계기판 거리 / 주행거리 / 출·퇴근용·일반업무용 거리 / 총 주행거리 / 업무사용비율
- 차량별 **계기판 누적거리 자동 관리** (운행마다 주행 전/후 거리 기록)
- 월별 **업무사용비율** 자동 계산 및 시각화

### 🗺️ 지도 경로 표시
- 운행 기록을 열면 GPS 경로가 지도(Leaflet + OpenStreetMap) 위에 폴리라인으로 표시
- 출발(초록)/도착(빨강) 마커, 수동 기록은 좌표가 있으면 직선 표시
- Leaflet은 로컬 번들이라 오프라인에서도 앱은 동작 (지도 타일만 온라인 필요)

### ⛽ 주유/정비 비용 기록
- 비용 탭에서 주유·정비·통행료·주차·기타 비용을 월별로 기록/조회
- 월간 비용 요약: 총 비용, 항목별 합계, **km당 비용**, **평균 연비(km/L)** 자동 계산
  (주유 기록에 주유량과 계기판 거리를 입력하면 연비 추정)
- 비용 데이터는 JSON 백업과 AI 월간 리포트에도 반영

### 🔄 팀 공유 / 양방향 동기화 (선택)
- 회사가 `server/` 폴더의 동기화 서버(의존성 없는 Node.js)를 자가 호스팅하면
  **기기 간 양방향 동기화**가 동작합니다:
  - 이 기기의 기록을 올리고, 같은 팀 다른 기기의 기록·수정·삭제를 내려받음
  - 기기 변경/추가 시 동기화 한 번으로 기록 복원, 한 차량을 여러 직원이 공유 가능
  - 병합 규칙: 모든 기록에 전역 ID(uid) 부여, 같은 기록은 **최신 수정 우선(LWW)**,
    삭제는 tombstone으로 전파되어 다른 기기에서 부활하지 않음
  - 운행→차량/운전자/장소 연결은 uid로 직렬화되어 어느 기기에서도 복원
- 관리자 대시보드(`/?team=팀코드`): 기기별 동기화 상태, 팀 운행 현황, 업무사용비율
  - **필터**: 월 / 기기(직원) / 차량 / 운전자 / 운행목적 — 통계 카드와 목록에 즉시 반영
  - **현재 필터 그대로 CSV 다운로드** (같은 기록이 여러 기기에 있어도 1건으로 병합 표시)
- 수동 "지금 동기화"(양방향), 운행·비용 저장 시 자동 업로드, 앱 시작 시 자동 내려받기
- 미설정 시 완전한 로컬 앱으로 동작 (아무 데이터도 전송하지 않음)

### 📊 관리 기능
- 날짜별 운행 일지 (월 단위 조회, 차량별 필터)
- 월간 통계 대시보드 (건수, 총 주행, 목적별 거리)
- 다중 차량·운전자(부서 포함) 관리
- 수동 기록 추가/수정/삭제, JSON 전체 백업/복원

## 프로젝트 구조

```
www/                    웹 앱 본체 (Capacitor webDir이자 PWA 배포 루트)
  index.html            앱 화면 (운행/일지/통계/설정 4개 탭)
  css/style.css         모바일 우선 스타일 (다크모드 지원)
  js/db.js              IndexedDB 저장소
  js/geo.js             GPS 추적 (네이티브/웹 자동 전환)·거리 계산·역지오코딩
  js/ai.js              장소 학습·목적 자동 분류·운행 자동 감지
  js/report.js          월간 리포트 (Claude API / 로컬 요약)
  js/export.js          국세청 서식 CSV / JSON 백업
  js/sync.js            팀 동기화 클라이언트
  js/app.js             메인 앱 로직 (운행/일지/통계/비용/설정)
  vendor/leaflet/       지도 라이브러리 (로컬 번들)
  sw.js                 서비스워커 (PWA 오프라인 캐싱)
server/                 팀 동기화 서버 (자가 호스팅, server/README.md 참고)
android/                Android 네이티브 프로젝트 (Capacitor 생성)
capacitor.config.json   Capacitor 설정 (appId: com.clrmind.vehiclelog)
```

## 네이티브 앱 빌드 (Android)

사전 준비: Node.js, Android Studio(또는 Android SDK + JDK 17)

```bash
npm install          # Capacitor + 플러그인 설치
npx cap sync         # www/ 변경사항을 네이티브 프로젝트에 반영
npx cap open android # Android Studio에서 열기 → 실행/빌드
# 또는 CLI 빌드:
cd android && ./gradlew assembleDebug
# → android/app/build/outputs/apk/debug/app-debug.apk
```

첫 실행 시 위치 권한 요청에서 **"항상 허용"** 을 선택해야 백그라운드 추적이 동작합니다.
(AndroidManifest에 `ACCESS_BACKGROUND_LOCATION`, `FOREGROUND_SERVICE_LOCATION` 권한 구성 완료)

### iOS

macOS + Xcode 환경에서:

```bash
npm install @capacitor/ios
npx cap add ios
npx cap open ios
```

Info.plist에 `NSLocationAlwaysAndWhenInUseUsageDescription`,
`NSLocationWhenInUseUsageDescription` 설명 문구와
`UIBackgroundModes: location`을 추가하세요 (배경 위치 플러그인 요구사항).

## 웹(PWA)으로 사용하기

같은 코드가 브라우저에서도 그대로 동작합니다 (백그라운드 추적만 제한).

```bash
npx serve www        # 또는 python3 -m http.server -d www 8000
```

HTTPS 정적 호스팅(GitHub Pages, Netlify 등)에 `www/` 폴더를 배포하면
스마트폰에서 접속해 "홈 화면에 추가"로 설치할 수 있습니다.

## API 키 (모두 선택 사항)

| 키 | 용도 | 미입력 시 |
|---|---|---|
| Kakao REST API 키 | 정확한 한국 도로명주소 변환 | OpenStreetMap 사용 |
| Claude API 키 | AI 월간 리포트 (세무 시사점·패턴 분석) | 로컬 규칙 기반 요약 |

설정 탭에서 입력하며, 기기에만 저장됩니다.
Claude API 키는 [Claude Console](https://platform.claude.com)에서 발급받을 수 있습니다.

## 팀 동기화 서버 실행

```bash
cd server && node server.js   # http://localhost:3000 (외부 패키지 불필요)
```

자세한 배포/보안 안내는 [server/README.md](server/README.md)를 참고하세요.

## 다음 단계 후보

- 운행 메모 음성 입력
- 서버 → 앱 양방향 동기화(기기 간 병합)
- 관리자 대시보드에 차량별/기간별 필터
