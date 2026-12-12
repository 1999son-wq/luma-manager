# LUMA Manager

LUMA 플러그인(LUMA Color, LUMA Text Fill, MyKit …)을 한 곳에서 설치·업데이트·삭제하는 macOS/Windows 데스크톱 앱입니다.

- 설치된 After Effects 버전을 찾아서 원하는 버전에만 설치합니다.
- 업데이트가 나오면 표시합니다. 업데이트는 플러그인별로 하거나 한 번에 모두 할 수 있습니다.
- 기존 파일은 지우지 않고 백업 폴더로 옮깁니다. 중간에 실패하면 이전 상태로 되돌립니다.
- 매니저 없이 수동으로 설치된 버전도 인식합니다. 삭제된 파일은 "복구"할 수 있습니다.
- UI는 한국어, English, 日本語를 지원합니다.

## 구조

```
src/core/        설치 엔진 (순수 Node, Electron 없이 테스트 가능)
  catalog.js       catalog.json 검증 + Ed25519 서명 확인
  trust.js         카탈로그 서명 공개키
  manager.js       상태 계산, 설치/업데이트/복구/삭제
  ops.js           스테이징 → 백업 → 교체, 실패 시 롤백
  download.js      다운로드 + 크기/SHA-256 확인
  zip.js           압축 해제 전 ZIP 경로 검사 (zip-slip, 심볼릭 링크 차단)
  host.js          OS별 경로, AE 감지, ditto/tar, CEP PlayerDebugMode
  elevate.js       관리자 권한 실행 (macOS osascript / Windows UAC)
  privileged.js    관리자 권한으로 실행되는 부분. 경로를 다시 검증함
src/main/        Electron 메인 프로세스, preload
src/renderer/    UI (HTML/CSS/JS, 외부 라이브러리 없음)
tools/catalog.mjs  릴리스 도구: 키 생성, 패키지 등록, 서명
catalog/catalog.example.json  세 플러그인용 카탈로그 예시
tests/           node:test 단위 테스트, tests/e2e Electron 통합 테스트
```

### 설치 위치

| 구성 요소 (`type`) | macOS | Windows | 권한 |
|---|---|---|---|
| `ae-plugin` | `/Applications/Adobe After Effects <ver>/Plug-ins/` | `C:\Program Files\Adobe\Adobe After Effects <ver>\Support Files\Plug-ins\` | 관리자 (설치 1회당 1번 요청) |
| `cep-extension` | `~/Library/Application Support/Adobe/CEP/extensions/` | `%APPDATA%\Adobe\CEP\extensions\` | 사용자 |
| `scriptui-panel` | `~/Library/Preferences/Adobe/After Effects/<ver>/Scripts/ScriptUI Panels/` | `%APPDATA%\Adobe\After Effects\<ver>\Scripts\ScriptUI Panels\` | 사용자 |
| `user-files` | `~/Library/Application Support/<dest>` | `%APPDATA%\<dest>` | 사용자 |

매니저 데이터(상태, 다운로드, 백업)는 `~/Library/Application Support/LUMA Manager/`(Windows는 `%APPDATA%\LUMA Manager\`)에 둡니다. 관리자 권한으로 설치한 파일의 백업은 `/Library/Application Support/LUMA Manager/Backups/`(Windows는 `%ProgramData%\LUMA Manager\Backups\`)에 둡니다. 백업은 플러그인마다 최근 3개만 남깁니다.

CEP 패널이 미서명이면 설치 전에 사용자 동의를 받고 `PlayerDebugMode`를 켭니다. LUMA 플러그인을 모두 삭제하면 원래 값으로 되돌립니다. Gatekeeper나 격리(quarantine) 속성은 건드리지 않습니다.

## 배포 구조

```
public repo "luma-releases" (예시)
├── catalog.json        ← 앱이 읽는 목록
├── catalog.json.sig    ← Ed25519 서명
└── Releases/           ← 플러그인 ZIP (GitHub Release 첨부 파일)
```

플러그인 소스 저장소는 private으로 둡니다. 고객이 받을 수 있게 **빌드된 ZIP만** 공개 위치에 올립니다. 카탈로그 URL은 `package.json`의 `lumaManager.catalogUrl`에서 바꿉니다. GitHub 대신 S3나 R2 같은 저장소를 써도 됩니다. HTTPS로 받을 수 있으면 충분합니다.

앱은 `trust.js`에 등록된 키로 서명한 카탈로그만 받아들입니다. ZIP 파일은 카탈로그에 적힌 크기와 SHA-256이 맞아야 설치합니다. 그래서 다운로드 서버가 뚫려도 위조된 플러그인은 설치되지 않습니다.

## 처음 한 번

```bash
npm install
node tools/catalog.mjs keygen          # 개인키: ~/.luma-manager/catalog-signing-key.pem (저장소 밖, 꼭 백업)
git add src/core/trust.js && git commit -m "Add catalog signing key"
```

## 플러그인 새 버전 올리기

1. 플러그인 저장소에서 평소처럼 패키지를 만듭니다. 예를 들어 LUMA Color는 `./package-mac.sh` → `dist/LUMAColor-AE2024-mac-1.0.14.zip`.
   - Mac 패키지는 꼭 `ditto -c -k --sequesterRsrc --keepParent`로 만들어야 합니다. 리소스 포크(PiPL)가 보존돼야 하고, 매니저도 `ditto`로 압축을 풉니다.
2. ZIP을 공개 위치에 올립니다.
   ```bash
   gh release create luma-color-1.0.14 -R 1999son-wq/luma-releases dist/LUMAColor-AE2024-mac-1.0.14.zip
   ```
3. 카탈로그에 등록하고 서명합니다.
   ```bash
   node tools/catalog.mjs add --catalog ../luma-releases/catalog.json \
     --plugin luma-color --platform mac --version 1.0.14 \
     --zip dist/LUMAColor-AE2024-mac-1.0.14.zip \
     --url https://github.com/1999son-wq/luma-releases/releases/download/luma-color-1.0.14/LUMAColor-AE2024-mac-1.0.14.zip \
     --notes-ko "부분 렌더 속도 향상" --notes-en "Faster partial renders"
   node tools/catalog.mjs sign --catalog ../luma-releases/catalog.json
   ```
   `add` 명령은 ZIP을 검사하고, 카탈로그에 적힌 구성 요소(`LUMA Color.plugin`, `LUMAColorPanel` 등)가 다 들어 있는지 확인한 뒤 크기·해시·버전을 기록합니다. Mac과 Windows 버전은 따로 올릴 수 있습니다.
4. `catalog.json`과 `catalog.json.sig`를 커밋하고 푸시합니다. 고객이 앱을 열거나 새로고침하면 업데이트가 표시됩니다.

새 플러그인을 추가할 때는 `catalog.json`에 항목(id, name, description, `platforms.<os>.components`)을 먼저 직접 작성합니다. 그다음 `add` 명령을 실행합니다. 형식은 `catalog/catalog.example.json`을 참고하세요.

## 개발

```bash
npm test                 # 단위 테스트 (설치/업데이트/롤백/서명/ZIP 검사)
npm run test:e2e         # 실제 Electron 창으로 설치→업데이트→삭제 (Linux는 xvfb 필요, playwright 필요)
LUMA_CATALOG_URL=file:///path/catalog.json LUMA_ALLOW_UNSIGNED_CATALOG=1 npm start
```

개발 모드(`npm start`)에서만 다음 기능이 동작합니다.
- 서명 없는 카탈로그와 `file://` URL을 허용합니다.
- `LUMA_FAKE_ROOT=<폴더>`를 주면 가짜 macOS 폴더 구조에 설치합니다.

패키징된 앱에서는 이 기능들이 모두 꺼집니다.

## 앱 빌드

`v*` 태그를 푸시하면 GitHub Actions가 Mac(`.dmg`, universal)과 Windows(`.exe` 설치 파일)를 빌드합니다. 결과물은 Actions 아티팩트로 올라갑니다. 로컬 빌드는 `npm run dist:mac` / `npm run dist:win`입니다.

### 서명 없이 배포 (현재 방식)

인증서 없이 배포합니다. Mac 앱은 임시 서명(ad-hoc)만 해서, 처음 실행할 때 고객이 한 번 허용해야 합니다.

| OS | 고객이 보는 것 | 여는 방법 |
|---|---|---|
| macOS | "Apple에서 악성 소프트웨어가 없음을 확인할 수 없습니다" | 시스템 설정 → 개인정보 보호 및 보안 → **그래도 열기** |
| Windows | "Windows의 PC 보호" (SmartScreen) | **추가 정보** → **실행** |

고객용 안내는 `luma-releases` 저장소의 `INSTALL.md`에 있습니다. 새 버전 매니저를 낼 때는 Windows 설치 파일을 [Microsoft 파일 제출](https://www.microsoft.com/en-us/wdsi/filesubmission)에 "Software developer"로 올리면 SmartScreen 경고가 줄어들 수 있습니다(보장되지는 않습니다).

나중에 서명하려면 아래 Secrets만 추가하면 되고, 워크플로는 그대로 둡니다.
- macOS (Apple Developer Program, 연 99달러): `CSC_LINK`, `CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID`
- Windows: `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`. 무료로는 매니저를 오픈소스로 공개하고 SignPath Foundation에 신청하는 방법이 있습니다.

## 아직 안 된 것

- **유료(Full) 버전 보호:** 지금은 카탈로그에 올린 ZIP을 누구나 받을 수 있습니다. Full 에디션을 판매하려면 라이선스 키를 확인하고 서명된 임시 URL을 내주는 다운로드 서버가 필요합니다. 현재는 Trial이나 무료 배포본을 올리는 것을 전제로 합니다.
- **매니저 자체 자동 업데이트:** 새 버전이 나오면 배너와 다운로드 링크만 보여 줍니다. 자동 업데이트(electron-updater)는 앱 서명 후에 붙이는 것이 좋습니다.
- **실제 Mac/Windows 검증:** 테스트는 Linux에서 가짜 Mac 폴더 구조로 했습니다. 실제 OS에서 확인해야 할 항목:
  - 관리자 권한 요청(osascript / UAC)
  - `ditto`와 `tar` 압축 해제
  - AE 감지
  - CEP 설정
