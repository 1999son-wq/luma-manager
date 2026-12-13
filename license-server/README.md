# LUMA 라이선스 서버

LUMA Manager의 라이선스 키를 만들고, 키 하나당 컴퓨터 2대까지 등록을 관리하는 서버입니다. Cloudflare Workers와 D1(SQLite)에서 돌아갑니다.

지금은 **테스트 단계**입니다. 앱은 처음 실행할 때 "라이선스 키 생성" 버튼만 보여 주고, 누르면 키가 만들어지고 그 컴퓨터가 바로 등록됩니다. 결제(Lemon Squeezy)는 만들어 두었지만 꺼져 있습니다.

## 저장하는 정보와 암호화

| 정보 | 저장 방식 |
|---|---|
| 라이선스 키 | 저장하지 않음. HMAC-SHA256(서버 비밀값 `HASH_PEPPER`)과 끝 4자리만 |
| 기기 식별값 | 앱에서 SHA-256 → 서버에서 다시 HMAC. 원래 값으로 되돌릴 수 없음 |
| 기기 이름, OS, 앱 버전 | AES-256-GCM(서버 비밀값 `DATA_KEY`). 열 이름을 함께 묶어, 다른 열로 옮기면 풀리지 않음 |
| 구매자 이메일, 주문번호 | AES-256-GCM. 주문번호는 중복 확인용 HMAC도 저장 |
| IP 주소 | HMAC만, 남용 방지용으로 1시간 뒤 삭제 |
| 요금제, 상태, 날짜 | 평문 (통계용) |

데이터베이스만 유출되면 읽을 수 있는 키, 이메일, 기기 이름, IP가 없습니다. 비밀값은 Cloudflare에만 있고 저장소에는 없습니다. 앱 쪽 키는 macOS 키체인 또는 Windows DPAPI로 암호화해서 저장합니다.

서버가 주는 라이선스 토큰은 Ed25519로 서명됩니다. 앱은 공개키로 확인하므로, 서버가 잠시 꺼져 있어도 30일 동안은 등록 상태를 믿습니다.

## 처음 배포하기 (맥 터미널)

필요한 것: Cloudflare 계정(무료)과 Node.

1. 설치하고 로그인하기 (브라우저가 열립니다)
   ```bash
   cd ~/Documents/Codex/2026-07-18/s/outputs/luma-manager/license-server
   npm install
   npx wrangler login
   ```
2. 데이터베이스 만들기. 출력된 `database_id`를 `wrangler.toml`의 `REPLACE_WITH_DATABASE_ID` 자리에 넣습니다.
   ```bash
   npx wrangler d1 create luma-license
   ```
3. 테이블 만들기
   ```bash
   npm run db:init
   ```
4. 비밀값 만들기. 백업 비밀번호를 물어봅니다. 비밀번호는 Claude에게 보내지 마세요.
   ```bash
   node tools/setup-secrets.mjs
   ```
   - `~/.luma-manager/license-secrets-backup.enc`가 생깁니다. 비밀번호로 잠긴 백업이니 **USB에도 복사**해 두세요. `HASH_PEPPER`를 잃으면 이미 발급한 키를 모두 쓸 수 없게 됩니다.
   - `token-public-key.pem`(공개키)이 생깁니다. 이 내용을 앱의 `src/core/trust.js` `LICENSE_PUBLIC_KEYS`에 넣습니다.
5. 배포하기. 출력된 주소(예: `https://luma-license.<계정>.workers.dev`)를 `package.json`의 `lumaManager.licenseUrl`에 넣습니다.
   ```bash
   npm run deploy
   ```

`licenseUrl`과 `LICENSE_PUBLIC_KEYS`가 둘 다 들어간 매니저 버전부터 라이선스 화면이 나타납니다. 그 전 버전은 아무것도 바뀌지 않습니다.

## 통계 보기

```bash
curl -s -H "Authorization: Bearer $(cat ~/.luma-manager/license-admin-token)" https://luma-license.<계정>.workers.dev/v1/admin/stats
```

요금제별 키 수와 등록된 컴퓨터 수만 나옵니다. 개인 정보는 나오지 않습니다.

## 테스트 단계 끝내기 / 결제 켜기

- 테스트 키 발급 중지: `wrangler.toml`에서 `ALLOW_TEST_KEYS = "0"`으로 바꾸고 `npm run deploy`
- 결제 켜기 (Lemon Squeezy):
  1. 상품을 만듭니다.
  2. `LEMONSQUEEZY_STORE_ID`와 `LEMONSQUEEZY_VARIANT_ID`를 `wrangler.toml`에 넣습니다.
  3. API 키와 웹훅 서명 비밀값을 넣습니다.
     ```bash
     npx wrangler secret put LEMONSQUEEZY_API_KEY
     ```
     ```bash
     npx wrangler secret put LEMONSQUEEZY_WEBHOOK_SECRET
     ```
  4. 웹훅 주소를 `https://<서버>/v1/webhooks/lemonsqueezy`로 등록합니다. 이벤트는 `order_created`와 `order_refunded`입니다.
  5. `PAYMENT_PROVIDER = "lemonsqueezy"`로 바꾸고 배포합니다.

  그러면 앱에 "구매하기" 버튼이 나타납니다. 결제를 마치면 키가 자동으로 앱에 전달되고 등록됩니다. 환불하면 키가 취소됩니다.

## 내 컴퓨터에서 시험하기

```bash
node license-server/tools/local-server.mjs
```

```bash
LUMA_LICENSE_URL=http://127.0.0.1:8787 LUMA_LICENSE_PUBLIC_KEY=license-server/.local/token-public-key.pem npm start
```

`license-server/.local/`에는 시험용 비밀값과 DB가 생기며 커밋되지 않습니다.

## API

| 요청 | 하는 일 |
|---|---|
| `GET /v1/config` | 테스트 키·결제가 켜져 있는지, 최대 기기 수 |
| `POST /v1/licenses/test` | 테스트 키 발급 (IP당 시간당 5개) |
| `POST /v1/activate` | `{key, deviceId, deviceName, platform, appVersion}`로 이 컴퓨터 등록. 2대가 넘으면 409 `DEVICE_LIMIT`와 등록된 기기 목록 |
| `POST /v1/validate` | 등록된 컴퓨터의 토큰 갱신 |
| `POST /v1/deactivate` | `{key, activationId}` 또는 `{key, deviceId}`로 슬롯 해제 |
| `POST /v1/checkout` | 결제 페이지 주소 (결제가 켜졌을 때만) |
| `POST /v1/claim` | 결제가 끝난 키를 한 번만 받기 |
| `POST /v1/webhooks/lemonsqueezy` | 결제 알림 (서명 확인) |
| `GET /v1/admin/stats` | 통계 (관리자 토큰 필요) |

## 플러그인 다운로드를 R2 로 옮기기 (0.2.0)

플러그인 ZIP 은 Cloudflare R2 (`luma-packages`) 에 두고, 라이선스 서버가
등록된 컴퓨터에만 내려 줍니다 (`/v1/packages/<plugin>/<file>`). 다운로드는
플러그인·설치/업데이트·플랜별로 집계됩니다. 매니저 설치 파일은 GitHub 그대로입니다.

처음 한 번, `license-server/` 에서:

```bash
npx wrangler r2 bucket create luma-packages
npx wrangler d1 execute luma-license --remote --file=migrations/0002_packages.sql
npx wrangler deploy
```

R2 를 처음 쓰면 Cloudflare 대시보드에서 R2 를 켜야 할 수 있습니다 (무료 사용량 안에서는 요금 없음).

관리 도구 (`tools/admin.mjs`, 관리자 토큰은 `~/.luma-manager/license-admin-token`):

```bash
node tools/admin.mjs stats                 # 라이선스 수, 등록 컴퓨터, 플러그인별 다운로드
node tools/admin.mjs find 고객@이메일        # 키를 잃어버린 고객 찾기
node tools/admin.mjs reissue LUMA-....     # 새 키 발급 (이전 키는 해제)
node tools/admin.mjs requires luma-color free   # 이 플러그인은 누구나 받게 (Free)
node tools/admin.mjs requires luma-color pro    # 정식(유료) 키만. 무료 기간에는 wrangler.toml 의 TEST_KEYS_GET_PRO="1" 이라 테스트 키도 받음
```

순서: 매니저 0.2.0 배포 → `node tools/release.mjs move-to-r2` (기존 플러그인을 R2 로 복사하고 카탈로그 서명·배포).
이후 플러그인 배포는 `release.mjs plugin` 이 자동으로 R2 에 올립니다.
