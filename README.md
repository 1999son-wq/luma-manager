# LUMA Manager

LUMA 플러그인(LUMA Color, LUMA Text Fill, MyKit …)을 한 곳에서 설치·업데이트·삭제하는 macOS/Windows 데스크톱 앱입니다.

- 설치된 After Effects 버전을 찾아서 원하는 버전에만 설치합니다.
- 업데이트가 나오면 표시합니다. 업데이트는 플러그인별로 하거나 한 번에 모두 할 수 있습니다.
- 바꾸는 동안에만 기존 파일을 임시 보관했다가, 중간에 실패하면 이전 상태로 되돌립니다. 끝나면 임시 보관본은 지웁니다.
- 매니저 없이 수동으로 설치된 버전도 인식합니다(구성요소별 버전과 위치, 다른 폴더의 중복 사본 표시). 삭제된 파일은 "복구"할 수 있습니다.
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
  selfupdate.js    매니저 자체 업데이트 (Mac: .app 교체, Windows: 설치 파일 실행)
  elevate.js       관리자 권한 실행 (macOS osascript / Windows UAC)
  privileged.js    관리자 권한으로 실행되는 부분. 서명된 카탈로그를 직접 검증하고 경로를 스스로 정함
  safefs.js        관리자 쪽 경로 검사 (링크·정션 거부, 소유자 확인, 폴더 권한 잠금)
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
| `app` (별도 프로그램) | `/Applications/` (쓰기 권한이 없으면 `~/Applications/`) | `%LOCALAPPDATA%\Programs\` + 시작 메뉴 바로가기(`shortcut: true`) | 사용자 |

Windows의 After Effects는 `C:\Program Files\Adobe` 밖(다른 드라이브, 직접 고른 폴더)에 설치돼 있어도 찾습니다. 0.1.8부터 After Effects가 설치할 때 남기는 레지스트리 값 `HKLM\SOFTWARE\Adobe\After Effects\<버전>\PluginInstallPath`를 읽기 때문입니다. 그 폴더의 상위 폴더에 `AfterFX.exe`가 있을 때만 인정하므로, 지운 버전의 남은 값은 무시됩니다. 사용자가 쓸 수 있는 폴더면 관리자 권한 없이 설치합니다.

그래도 찾지 못하면 "설치할 After Effects" 칸에서 **폴더 지정**으로 After Effects 폴더를 직접 고를 수 있습니다(`settings.aeFolders`). `Adobe After Effects 2025` 같은 최상위 폴더나 그 안의 `Plug-ins`·`Support Files`·`.app`을 골라도 같은 설치로 인식하고, macOS는 After Effects 앱, Windows는 `Support Files\AfterFX.exe`와 `Plug-ins` 폴더가 실제로 있을 때만 받아들입니다. 폴더 경로는 웹 화면이 아니라 시스템 폴더 선택 창에서만 받습니다. 관리자 권한 단계는 고른 폴더를 그대로 믿지 않습니다. macOS는 그 폴더가 root 소유이고 Adobe 앱(`com.adobe.AfterEffects`)이 들어 있는지 다시 확인하고, Windows는 Program Files와 레지스트리에서 찾은 폴더만 받습니다. 그래서 Windows에서 관리자 권한이 필요한 폴더는 직접 지정할 수 없다고 안내합니다(Creative Cloud로 설치했다면 레지스트리로 찾습니다). 목록에서 빼도(×) 이미 설치된 플러그인은 그대로 둡니다.

`app` 형식(예: Render Manager)은 After Effects와 상관없는 독립 프로그램입니다. 카탈로그의 `plugins`가 아니라 `apps` 목록에 넣습니다. LUMA Manager 0.1.1 이하는 `plugins` 안의 모르는 형식을 만나면 카탈로그 전체를 거부하지만, `apps` 목록은 무시하기 때문입니다. Windows 항목에는 실행 파일 이름 `exe`가 필요합니다. After Effects가 실행 중이어도 설치할 수 있습니다. 대신 그 프로그램이 실행 중이면 설치·삭제를 막습니다. 패키지 안의 심볼릭 링크는 `app` 안에서, 같은 앱 안을 가리킬 때만 허용합니다(Electron 프레임워크용).

0.1.2부터는 모르는 구성 요소 형식이 있어도 카탈로그 전체를 거부하지 않습니다. 그 항목만 "매니저 업데이트 필요"로 표시합니다.

매니저 데이터(상태, 다운로드)는 `~/Library/Application Support/LUMA Manager/`(Windows는 `%APPDATA%\LUMA Manager\`)에 둡니다. 설치 중 임시 보관본은 `Backups/`(관리자 권한 파일은 `/Library/Application Support/LUMA Manager/Backups/`, Windows는 `%ProgramData%\LUMA Manager\Backups\`)에 잠깐 두었다가 작업이 끝나면 지웁니다.

CEP 패널이 미서명이면 설치 전에 사용자 동의를 받고 `PlayerDebugMode`를 켭니다. 미서명 패널이 있는 LUMA 플러그인이 하나도 남지 않으면(모두 서명된 패널로 업데이트하거나 삭제하면), 그 마지막 업데이트·삭제 때 `PlayerDebugMode`를 끕니다. 매니저가 켰던 값은 원래 값으로 되돌리고, 매니저 전부터 켜져 있던 값(예전 LUMA 설치 스크립트가 켬)은 `0`으로 바꿉니다. 단, 사용자·시스템 CEP 폴더에 서명(`META-INF/signatures.xml`) 없는 다른 확장이 있으면 그 패널이 쓰고 있으니 그대로 둡니다. 한 번 끈 뒤에는 서명된 플러그인의 업데이트·삭제로 다시 건드리지 않습니다. Gatekeeper나 격리(quarantine) 속성은 건드리지 않습니다.

### 서명된 CEP 확장 (`signed: true`)

ZXP 인증서로 서명한 CEP 확장은 `PlayerDebugMode` 없이 로드되므로, 카탈로그의 `cep-extension` 항목에 `"signed": true`를 적으면 동의를 묻지 않고 `PlayerDebugMode`도 읽거나 바꾸지 않습니다.

```json
{ "type": "cep-extension", "source": "studio.luma.toolkit", "signed": true }
```

- 패키지의 그 폴더는 `.zxp`를 압축 해제한 것이어야 합니다. 설치할 때 `META-INF/signatures.xml`이 없으면 `PACKAGE_INVALID`로 거부합니다(서명이 실제로 맞는지는 CEP가 로드할 때 확인합니다).
- 서명 뒤에는 폴더 안의 파일을 하나도 바꾸면 안 됩니다. ZIP은 실행 권한을 보존하므로(ditto/tar) 서명 전에 맞춰 둔 권한이 그대로 설치됩니다.
- `signed`는 `cep-extension`에만, `true`/`false`로만 쓸 수 있습니다.
- 0.2.0 이하 매니저는 `signed`를 모르므로 미서명으로 보고 동의를 묻습니다(설치 자체는 됩니다). 동의 없이 설치되게 하려면 그 플러그인에 `minManagerVersion`을 이 기능이 들어간 버전으로 지정하세요.
- 실제 Mac/Windows의 After Effects에서 서명된 확장이 `PlayerDebugMode` 없이 로드되는지는 **확인 필요**입니다.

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
node tools/catalog.mjs keygen          # 개인키: ~/.luma-manager/catalog-signing-key.pem (암호로 잠김, 저장소 밖, 꼭 백업)
git add src/core/trust.js && git commit -m "Add catalog signing key"
```

### 서명 키 두 개

매니저는 `src/core/trust.js`에 적힌 공개키 두 개 중 하나로 서명된 카탈로그를 믿습니다.
- **평소 키:** `~/.luma-manager/catalog-signing-key.pem`. 평소 서명에 씁니다. USB에도 복사본을 둡니다.
- **예비 키:** Mac 밖(USB)에만 둡니다. 비밀번호도 평소 키와 다릅니다.

평소 키를 잃어버리면 이렇게 복구합니다.
1. 예비 키로 서명합니다: `node tools/catalog.mjs sign --catalog ../luma-releases/catalog.json --key <USB의 예비 키>`
2. `keygen`으로 새 평소 키를 만들고, 잃어버린 키는 `trust.js`에서 지운 매니저 업데이트를 배포합니다.

예비 키는 그 키가 들어간 매니저(0.1.6 이상)를 쓰는 고객에게만 통합니다. 키가 하나도 남지 않으면 이미 설치된 매니저에는 업데이트를 보낼 수 없으니, 두 키를 모두 잃지 않게 보관하세요.

## 한 번에 올리기 (tools/release.mjs)

Mac 터미널에서 이 폴더에 들어가 명령 하나만 실행하면 배포가 끝납니다. 처음 한 번만 `git pull`로 이 스크립트를 받아 두세요. 아래 "플러그인 새 버전 올리기"와 "LUMA Manager 새 버전 올리기"의 수동 절차를 이 스크립트가 대신합니다.

```bash
cd ~/Documents/Codex/2026-07-18/s/outputs/luma-manager
NODE=~/.local/node-v26.15.0-darwin-arm64/bin/node

# 플러그인 (이미 카탈로그에 있는 것)
$NODE tools/release.mjs plugin --id luma-cel-smear --version 0.3.7 \
  --mac ../luma-packages/LUMACelSmear-mac-0.3.7.zip --win ../luma-packages/LUMACelSmear-win-0.3.7.zip \
  --notes-ko "변경 내용" --notes-en "What changed" --notes-ja "変更内容"

# LUMA Manager (package.json 버전을 올린 PR 을 merge 하고 빌드가 끝난 뒤).
# 노트는 tools/release-notes.json 의 "manager" -> 버전에서 읽습니다.
$NODE tools/release.mjs manager --version 0.3.0

# 배포 전에 노트만 확인 (아무것도 바꾸지 않음)
$NODE tools/release.mjs notes --id luma-color --version 1.0.17
```

### 릴리스 노트 (0.3.0부터)

매니저는 카드와 "다른 버전" 창, 매니저 업데이트 안내에서 **버전마다** 변경 내역을 보여 줍니다. 그래서 배포 도구가 버전과 노트를 짝지어 지킵니다.

- **어디에 적나**: 매니저와 Toolkit(`mykit`) 등은 `tools/release-notes.json`(`{ "<id 또는 manager>": { "<버전>": { ko, en, ja } } }`), Color·Particles는 각 저장소의 `packaging/release-notes.json`(`{ "<버전>": { ko, en, ja } }`). 명령줄 `--notes-ko/en/ja`가 있으면 그것이 먼저이고, 빠진 언어만 파일에서 채웁니다. 두 파일이 같은 버전을 다르게 적었으면 멈춥니다.
- **멈추는 경우(업로드 전)**: 그 버전 노트가 없음, ko·en·ja 중 하나라도 없음, 어느 언어든 직전 버전 노트와 글자가 같음(0.2.3이 0.2.2 노트로 나간 사고). 같은 내용이 정말 맞으면 `--allow-same-notes`를 붙이면 한 번 더 묻습니다(`--yes`로는 넘어가지 않음).
- **배포 전 확인**: `plugin`/`manager`는 업로드 전에 플러그인·버전·플랫폼·직전 버전·세 언어 전문·각 언어의 출처를 보여 주고 확인을 묻습니다. `release-all.sh`는 시작할 때 할 일마다 `release.mjs notes`로 같은 확인을 합니다.
- **카탈로그**: 항목(플러그인·앱·`manager`)마다 `changelog`(`{ "<버전>": { ko, en, ja } }`)에 지금 제공하는 버전(현재 + `previous`)의 노트를 둡니다. 배포할 때 새 버전 노트를 넣고, 더 이상 제공하지 않는 버전은 빼고, 위 노트 파일에 있는 이전 버전 노트를 채웁니다(카탈로그에 있는 것은 덮어쓰지 않음). `releaseNotes`는 0.2.x 이하 매니저용으로 남기고 항상 최신(헤드라인) 버전 노트와 같게 씁니다. schema는 1 그대로이고 구버전 매니저는 `changelog`를 무시합니다.
- **매니저가 보여 주는 규칙**: `changelog[버전]` → 없고 그 버전이 최신이면 `releaseNotes` → 없으면 "이 버전의 변경 내역이 없습니다". 다른 버전의 노트로 채우지 않습니다. 잘못된 `changelog` 값은 그 값만 무시하고 카탈로그는 받아들입니다.
- **과거 노트**: luma-releases의 catalog.json 기록에서 확인되는 것만 `tools/release-notes.json`에 옮겼습니다(그 버전이 처음 나온 카탈로그의 노트이고, 직전 버전 노트와 같지 않은 것만). 매니저 0.1.7·0.1.8·0.2.1은 직전 버전 노트가 그대로 남아 있어 넣지 않았고, Cel Smear·Render Manager·Text Fill 1.8.0·Particles 0.1.0은 기록이 없습니다.
- `node tools/catalog.mjs changelog --catalog ../luma-releases/catalog.json`: 배포 없이 노트 파일에서 `changelog`만 채웁니다(serial +1, 그다음 `sign`). `catalog.mjs verify`는 `releaseNotes`와 최신 버전 `changelog`가 다르면 실패하고, 최신 버전 노트 없음·인접 버전 노트 같음은 경고만 합니다.

구성 요소가 바뀌는 릴리스(예: LUMA Toolkit을 ScriptUI 패널에서 서명된 CEP 패널로)에는 `--components`로 새 목록(JSON 배열)을, `--min-manager`로 그 패키지를 설치할 수 있는 가장 오래된 매니저 버전을 줍니다. 업데이트할 때 매니저는 새 목록에 없는 이전 파일(예: ScriptUI 패널)을 지웁니다. Mac과 Windows의 구성 요소 이름이 다르면(예: `LUMA Color.plugin`과 `LUMAColor.aex`) 파일에 `{"mac": [...], "win": [...]}`처럼 플랫폼별 목록을 줍니다. LUMA Color(`packaging/components.json`)와 LUMA Particles(`packaging/components.json`)가 이 형식을 씁니다.

```bash
$NODE tools/release.mjs plugin --id mykit --version 0.4.0 \
  --mac ../mykit/dist/LUMAToolkit-CEP-mac-0.4.0.zip --win ../mykit/dist/LUMAToolkit-CEP-win-0.4.0.zip \
  --components ../mykit/packaging/cep/components.json --min-manager 0.2.2 \
  --notes-ko "변경 내용" --notes-en "What changed" --notes-ja "変更内容"
```

교체되어 "이전 버전"으로 옮겨지는 빌드는 자기 구성 요소 목록을 그대로 가집니다(되돌리기 설치에 씀). 이 수정 전에 `--components`로 배포한 릴리스는 이전 버전에 새 목록이 들어갔습니다(LUMA Toolkit 0.3.0, serial 25). `repair-previous`가 luma-releases의 catalog.json 기록에서 각 이전 버전의 원래 목록을 찾아 바로잡고 카탈로그를 올립니다(serial +1). `--dry-run`으로 먼저 바뀔 내용만 볼 수 있습니다.

```bash
$NODE tools/release.mjs repair-previous --dry-run
```

### 전부 한 번에 (tools/release-all.sh)

매니저와 서명된 패널이 든 플러그인 세 개를 순서대로 한 번에 배포합니다: LUMA Manager → LUMA Toolkit(`../mykit`) → LUMA Color(`../luma-color`) → LUMA Particles(`../luma-particles`). 네 저장소가 이 폴더 옆에 있어야 합니다(`--base`로 바꿀 수 있음).

```bash
./tools/release-all.sh
```

1. 네 저장소가 main이고 커밋 안 된 변경이 없는지 확인한 뒤 최신으로 받습니다.
2. 배포된 카탈로그와 비교해 할 일을 보여 줍니다. 이미 배포된 버전은 건너뜁니다.
3. **한 번** 진행 여부(`y`), 카탈로그 서명 키 비밀번호, ZXP 인증서 비밀번호를 묻습니다. 그다음에는 묻지 않습니다(각 단계를 `--yes`로 실행).
4. 차례로 배포합니다. 중간에 멈추면 원인을 고치고 다시 실행하세요. 끝난 단계는 건너뛰고 이어서 합니다.

빌드·서명 경로는 `~/.luma-release.env`(luma-color README 참고)에서 읽습니다. 릴리스 노트는 매니저와 Toolkit은 `tools/release-notes.json`, Color와 Particles는 각 저장소의 `packaging/release-notes.json`에 버전별로 ko·en·ja를 적습니다. 시작할 때 할 일마다 노트를 보여 주고, 없거나 언어가 빠졌거나 직전 버전과 같으면 아무것도 올리기 전에 멈춥니다(위 "릴리스 노트").

스크립트가 하는 일:
1. `../luma-releases`를 GitHub 최신 상태로 맞춥니다. 커밋 안 된 변경이 있으면 멈춥니다.
2. 패키지를 검사하고 `catalog.json`에 기록합니다(serial +1).
   - 플러그인: 카탈로그에 적힌 구성 요소가 ZIP 안에 다 있는지 확인합니다.
   - 매니저: GitHub Actions 빌드 결과물을 받고 Mac 앱의 버전과 서명을 확인합니다. Mac 빌드가 없으면(Mac 서버를 못 받은 경우) 이 Mac에서 빌드할지 묻습니다.
3. **업로드 확인을 묻고** GitHub Release를 만듭니다. 올라간 파일의 해시를 다시 확인합니다. 파일이 같은 Release가 이미 있으면 그대로 씁니다.
4. 카탈로그에 서명합니다. 여기서 서명 키 비밀번호를 입력합니다.
5. PR을 만들고 **merge 확인을 묻습니다**. merge하면 배포된 카탈로그의 서명이 맞는지 확인하고 끝납니다.

`--dry-run`을 붙이면 2단계까지만 하고 `catalog.json`만 바꿉니다. 이때 되돌리려면 `../luma-releases`에서 `git checkout -f main`을 실행합니다. 새 플러그인은 처음 한 번 아래 `add --template` 방식으로 항목을 만든 뒤부터 이 스크립트를 쓸 수 있습니다.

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
     --notes-ko "부분 렌더 속도 향상" --notes-en "Faster partial renders" --notes-ja "部分レンダリングの高速化"
   node tools/catalog.mjs sign --catalog ../luma-releases/catalog.json
   ```
   노트는 ko·en·ja 세 언어가 모두 있어야 하고 직전 버전 노트와 같으면 멈춥니다(위 "릴리스 노트"). 노트 없이 기록하려면 `--no-notes`(이때 예전 버전의 `releaseNotes`를 남기지 않고 지웁니다).
   `add` 명령은 ZIP을 검사하고, 카탈로그에 적힌 구성 요소(`LUMA Color.plugin`, `LUMAColorPanel` 등)가 다 들어 있는지 확인한 뒤 크기·해시·버전을 기록합니다. Mac과 Windows 버전은 따로 올릴 수 있습니다.
4. `catalog.json`과 `catalog.json.sig`를 커밋하고 푸시합니다. 고객이 앱을 열거나 새로고침하면 업데이트가 표시됩니다.

## LUMA Manager 새 버전 올리기 (자체 업데이트)

고객의 매니저는 시작할 때 카탈로그를 읽습니다. `manager.platforms`에 자기보다 새 버전이 있으면 "지금 업데이트" 버튼을 보여 줍니다. 버튼을 누르면 다음 순서로 진행합니다.
1. 파일을 받고, 서명된 카탈로그의 SHA-256과 대조합니다.
2. Mac: 같은 폴더에 새 `.app`을 풀고 번들 ID와 버전을 확인한 뒤, 기존 앱과 바꾸고 다시 시작합니다.
3. Windows: 설치 파일을 조용히(`/S`) 실행하고 새 버전을 시작합니다.

앱이 직접 받은 파일이라 Mac의 "그래도 열기"나 Windows SmartScreen 경고가 다시 뜨지 않습니다. Mac에서 DMG 안에서 실행 중이거나 응용 프로그램 폴더로 옮기지 않은 경우에는 앱 안에서 업데이트할 수 없습니다. 이때는 그 이유와 다운로드 링크만 보여 줍니다.

1. `package.json`의 `version`을 올리고 merge합니다. 새 버전이면 빌드가 자동으로 시작되고, 성공하면 `v<버전>` 태그가 붙습니다.
2. 빌드가 끝나면 결과물(Artifacts)을 받습니다.
3. 결과물을 `luma-releases`의 Release에 올립니다. Mac은 `.zip`(자체 업데이트용)과 `.dmg`(처음 설치용)를, Windows는 `.exe`를 올립니다.
4. 카탈로그에 등록하고 서명합니다.
   ```bash
   node tools/catalog.mjs manager --catalog ../luma-releases/catalog.json --platform mac --version 0.2.0 \
     --file LUMA-Manager-0.2.0-mac.zip --url https://github.com/1999son-wq/luma-releases/releases/download/manager-0.2.0/LUMA-Manager-0.2.0-mac.zip \
     --notes-ko "..." --notes-en "..." --notes-ja "..."
   node tools/catalog.mjs manager --catalog ../luma-releases/catalog.json --platform win --version 0.2.0 \
     --file LUMA-Manager-Setup-0.2.0.exe --url https://github.com/1999son-wq/luma-releases/releases/download/manager-0.2.0/LUMA-Manager-Setup-0.2.0.exe \
     --notes-ko "..." --notes-en "..." --notes-ja "..."
   node tools/catalog.mjs sign --catalog ../luma-releases/catalog.json
   ```

`add`와 `manager` 명령은 카탈로그의 `serial`을 1씩 올립니다. 앱은 이미 본 것보다 `serial`이 낮은 카탈로그를 거부합니다. 그래서 누군가 예전에 서명된 오래된 카탈로그를 다시 내보내도 고객이 구버전으로 되돌아가지 않습니다. 카탈로그를 손으로 고칠 때도 `serial`을 올린 뒤 서명하세요.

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
- `LUMA_FAKE_AE_RUNNING=0` 또는 `1`(`LUMA_FAKE_ROOT`와 함께): After Effects 실행 여부를 실제 프로세스 대신 이 값으로 정합니다. e2e 가 이 컴퓨터에서 AE 가 켜져 있는지에 따라 달라지지 않게 합니다.

패키징된 앱에서는 이 기능들이 모두 꺼집니다.

## 앱 빌드

main에 들어온 `package.json` 버전에 아직 `v<버전>` 태그가 없으면 GitHub Actions가 Mac(`.dmg`·`.zip`, universal)과 Windows(`.exe` 설치 파일)를 빌드합니다. 둘 다 성공하면 그 커밋에 `v<버전>` 태그를 붙입니다. 버전을 올리지 않은 merge는 테스트만 돌고, 같은 버전을 다시 빌드하려면 Actions에서 **Run workflow**를 누릅니다. 결과물은 Actions 아티팩트로 올라갑니다. 로컬 빌드는 `npm run dist:mac` / `npm run dist:win`입니다.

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

## 변경 내역

### 0.3.1

- 공통 모션(shared/motion): 탭·다이얼로그·토스트·카드 상태 변화, 중단 가능한 스프링, reduced-motion이면 페이드만.
- 공통 타이포·간격 기준(design.css), 어두운 스크롤바.

### 0.3.0
- 버전별 변경 내역: 카드의 "변경 내역", "다른 버전" 창의 버전마다, 매니저 업데이트 안내에 노트를 보여 줍니다. 설치한 버전 이후 버전만 모아 볼 수 있고, 노트가 없는 버전은 "변경 내역이 없습니다"로 표시합니다(다른 버전 노트로 채우지 않음). ko/en/ja, 없는 언어는 영어 → 있는 언어 순.
- 카탈로그 `changelog`(항목마다 버전 → 노트). schema 1 그대로, 구버전 매니저는 무시하고 `releaseNotes`를 씁니다.
- 배포 도구: 매니저·플러그인 모두 새 버전 노트 ko/en/ja 필수, 직전 버전 노트 재사용 차단(`--allow-same-notes`), 업로드 전 노트 확인, `release.mjs notes`, `catalog.mjs changelog`, `verify`의 노트 점검. 플러그인 릴리스도 노트 파일을 읽습니다(전에는 매니저만).
- `catalog.mjs sign --offline`이 맨 끝에 올 때 무시되던 문제를 고쳤습니다.
- 개발: `LUMA_FAKE_ROOT`와 함께 `LUMA_FAKE_AE_RUNNING=0|1`로 After Effects 실행 여부를 고정할 수 있습니다(e2e).

### 0.2.3
- Mac: Adobe 기본 권한(`root:admin 775`)의 AE 폴더에 네이티브 플러그인을 설치할 수 있습니다. 0.2.2는 이 폴더를 거부해 "안전 검사에 걸려 관리자 단계가 실행되지 않았습니다"가 났습니다. 정책과 한계는 아래 "보안 설계" 참고.
- AE 폴더를 거부하면 이유를 코드(`AE_FOLDER_PERMISSIONS`, `AE_FOLDER_UNSAFE`)와 함께 AE 이름·경로로 알려 줍니다.
- 카탈로그를 `catalog.bundle.json` 한 파일로 받아 서명 불일치를 막고, 일시 문제면 화면을 막지 않고 배경에서 다시 확인합니다.
- 구성요소별 버전과 위치를 보여 주고, `Plug-ins` 아래 다른 폴더의 같은 이름 플러그인을 "중복 사본"으로 알려 줍니다(지우지 않음). 네이티브 플러그인 버전은 카탈로그 `versionProbe.plistKey`가 있으면 `Info.plist`에서 읽습니다.

## 보안 설계

공격자를 두 종류로 보고 막습니다.

**1. 다운로드 서버나 네트워크를 장악한 공격자**
- 앱은 `trust.js`의 키로 서명된 카탈로그만 믿습니다. 서명 개인키는 개발자 Mac에만 있고, 암호로 잠겨 있습니다.
- 카탈로그의 `serial`이 이전에 본 값보다 낮으면 거부합니다. 그래서 예전에 서명한 카탈로그를 다시 보내 구버전으로 되돌리는 공격이 통하지 않습니다. `package.json`의 `lumaManager.minCatalogSerial`로 하한도 정할 수 있습니다.
- `sign`은 공개된 카탈로그보다 serial이 높아야 서명합니다.
- ZIP과 매니저 설치 파일은 카탈로그의 크기·SHA-256이 맞아야 씁니다.
- ZIP은 풀기 전에 위험한 경로(`..`, 절대 경로, `:`, 역슬래시)와 심볼릭 링크를 검사합니다. 매니저 자체 업데이트만 예외로 링크를 허용하고, 풀고 나서 링크가 앱 안을 가리키는지 확인합니다.

**2. 고객 컴퓨터에서 같은 사용자 권한으로 도는 악성 프로그램**
이 프로그램이 관리자 비밀번호 입력을 틈타 시스템 파일을 바꾸지 못하게 하는 것이 목표입니다.
- 관리자 쪽(`privileged.js`)은 일반 권한 쪽이 보낸 내용을 믿지 않습니다. 받는 것은 "어떤 플러그인을, 어느 AE에"뿐입니다.
  - 카탈로그 원본과 서명을 받아 관리자 쪽에서 다시 검증합니다.
  - ZIP은 관리자 전용 폴더로 복사한 뒤(링크면 거부) 크기와 해시를 다시 확인하고 그 자리에서 풉니다.
  - 복사할 파일과 설치 위치는 관리자 쪽이 카탈로그에서 직접 정합니다. 설치 위치는 관리자 쪽이 찾은 AE `Plug-ins` 폴더 바로 아래만 허용합니다.
  - 삭제는 그 플러그인의 이펙트 이름에만 허용하고, 그 밖의 요청은 실행하지 않고 보고만 합니다.
- AE 폴더 확인 (macOS): 실제 경로(링크 없음)여야 하고, root 소유에 다른 사용자가 쓸 수 없어야 하며(권한 비트와 ACL 모두), 앱의 번들 ID가 `com.adobe.AfterEffects`여야 합니다.
  - **0.2.3 정책 변경: admin 그룹을 신뢰합니다.** Adobe 설치 프로그램은 AE 최상위 폴더(`/Applications/Adobe After Effects 20xx`)를 `root:admin 775`로 둡니다. 0.2.2는 이것을 "다른 사용자가 쓸 수 있음"으로 거부해서 Mac에서 네이티브 플러그인을 설치할 수 없었습니다. 0.2.3부터 **AE 최상위 폴더에 한해** 소유자가 root이고 그룹이 admin(gid 80)이면 그룹 쓰기를 허용합니다. 모든 사용자 쓰기(other)는 계속 거부하고, `Plug-ins` 폴더와 매니저의 시스템 폴더(백업·작업·결과)는 예전처럼 그룹 쓰기도 거부합니다.
  - 의미: admin 그룹 사용자는 원래 AE 최상위 폴더 안의 모든 것(AE 앱 자체 포함)을 바꿀 수 있으므로, 이 검사로 막던 것이 따로 없었습니다. 다만 admin 권한으로 도는 프로그램이 검사와 복사 사이에 `Plug-ins` 폴더를 바꿔치기할 수 있는 시간이 생깁니다. 그래서 관리자 쪽은 파일을 바꾸기 직전과 마지막 이름 바꾸기 직전에 AE 폴더와 `Plug-ins`의 실제 경로·장치·inode가 검사 때와 같은지 다시 확인합니다. **이것은 그 틈을 줄일 뿐 없애지는 않습니다.** 바꿔치기돼도 써지는 것은 해시가 맞는 우리 패키지뿐입니다.
  - 거부할 때는 이유를 코드로 돌려줍니다: `AE_FOLDER_PERMISSIONS`(not-root-owned, group-writable, other-writable, acl-writable) 또는 `AE_FOLDER_UNSAFE`(linked, missing, changed, not-after-effects). 화면과 오류 정보에 AE 이름·경로·이유가 나옵니다.
- 결과 파일은 요청 파일 옆이 아니라 관리자 쪽이 잠근 `LUMA Manager/Results/`에 씁니다. 결과 파일 이름은 매번 새로 만드는 난수입니다. 백업과 작업 폴더도 같은 곳에 둡니다.
  - Windows에서는 `%ProgramData%\LUMA Manager`의 권한을 Administrators·SYSTEM 전체, Users 읽기로 다시 설정합니다.
  - 정션이 있으면 거부합니다.
- 관리자 단계는 사용자 환경 변수를 물려받지 않습니다.
  - macOS: `env -i`로 비웁니다.
  - Windows: 시스템 폴더를 HKLM 레지스트리에서 읽습니다.
  - Electron 퓨즈로 `NODE_OPTIONS`와 `--inspect`를 끕니다.
- Windows 설치는 `C:\Program Files`에 하는 관리자 설치(perMachine)입니다. 관리자로 실행되는 앱 파일을 일반 사용자가 바꿀 수 없게 하려는 것입니다.

**카탈로그 받기 (0.2.3)**
- `catalog.bundle.json` 한 파일에 카탈로그 원본 바이트(base64)와 서명을 함께 넣어 받습니다. 서명 대상과 검증 방식은 `catalog.json.sig`와 같습니다. raw.githubusercontent.com이 `catalog.json`과 `.sig`를 따로 최대 5분 캐시해서, 연달아 배포하면 서로 다른 세대가 섞여 서명 오류가 났던 문제를 막습니다.
- 번들이 없거나 깨졌거나 서명이 틀리면 예전처럼 두 파일을 받습니다. 0.2.2 이하 고객을 위해 `catalog.json`·`catalog.json.sig`도 계속 게시합니다(`tools/catalog.mjs sign`이 세 파일을 같이 만듭니다).
- 서명 불일치나 이전 serial(일시 문제)이면 검증된 캐시를 바로 보여 주고, 화면을 막지 않고 30초·1분·2분·4분 뒤 다시 확인합니다(취소 가능). 결과는 `status.catalogStatus`(serial, 마지막 검증 시각, 다음 확인 시각)로 화면에 갑니다.
- `release.mjs`는 직전 카탈로그 배포가 10분 안이면 경고합니다. 0.2.2 고객은 두 파일을 따로 받으므로, 카탈로그는 되도록 한 번에 묶어 올리세요.

**남는 한계**
- macOS의 `/Applications`는 admin 그룹이 쓸 수 있습니다. 관리자 계정을 쓰는 고객이라면 같은 사용자 권한의 악성 프로그램이 `LUMA Manager.app` 자체를 바꿔치기할 수 있습니다. Apple 서명과 공증, 그리고 이를 확인하는 별도 도우미(SMAppService)가 있어야 완전히 막을 수 있습니다. 서명 없이 배포하는 동안은 그대로 남는 문제입니다. 일반적인 macOS 앱 대부분도 같은 조건입니다.
- 서명하지 않은 Windows 설치 파일과 Mac 앱은 처음 실행할 때 경고가 뜹니다(`luma-releases/INSTALL.md` 참고).

## 오류 신고

설치나 업데이트가 실패하면 오류 알림에 "오류 정보 복사" 버튼이 나옵니다. 같은 버튼이 화면 아래에도 있습니다. 누르면 고객에게 받을 정보가 클립보드에 복사됩니다. 어디에도 자동으로 전송되지 않고, 고객이 메일이나 메시지에 붙여 넣어 보냅니다.

- 복사되는 내용: 매니저·Electron·OS 버전, 카탈로그 serial과 확인 상태(마지막 검증 시각, 다음 확인), 찾은 After Effects와 플러그인 폴더, 플러그인별 상태와 구성요소별 버전·위치·중복 사본, 마지막 오류(AE 폴더 거부 이유 포함), 최근 작업 기록 60줄
- 작업 기록은 `<앱 데이터>/Logs/manager.log`에 남습니다. 256KB를 넘으면 `manager.log.1`로 넘기고 새로 씁니다.
- 경로에 들어 있는 사용자 이름은 `~` 또는 `<user>`로 바꿉니다.

## 아직 안 된 것

- **유료(Full) 버전 보호:** 지금은 카탈로그에 올린 ZIP을 누구나 받을 수 있습니다. Full 에디션을 판매하려면 라이선스 키를 확인하고 서명된 임시 URL을 내주는 다운로드 서버가 필요합니다. 현재는 Trial이나 무료 배포본을 올리는 것을 전제로 합니다.
- **실제 Mac/Windows 검증:** 테스트는 Linux에서 가짜 Mac 폴더 구조로 했습니다. 실제 OS에서 확인해야 할 항목:
  - 관리자 권한 요청(osascript / UAC)
  - `ditto`와 `tar` 압축 해제
  - AE 감지
  - CEP 설정
  - 서명된 CEP 확장(`signed: true`)이 `PlayerDebugMode` 없이 로드되는지
