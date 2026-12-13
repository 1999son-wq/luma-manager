// Privacy policy and terms of use. One source of text, served two ways:
//   /privacy, /terms   HTML pages (links, the web)
//   /v1/legal          the same text as plain data, shown inside the app
//                      next to its "I agree" checkbox
// OPERATOR_NAME and SUPPORT_EMAIL (wrangler.toml vars) fill in who runs the
// service. These are a starting point, not legal advice. Change LEGAL_VERSION
// whenever the text changes: the app records which version was agreed to.

export const LEGAL_VERSION = '2026-12-14';

const escape = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Blocks: ['h', text] heading, ['p', text] paragraph, ['table', [header], [row]...].
function privacy(operator, contact) {
  return {
    title: 'LUMA 개인정보 처리방침',
    blocks: [
      ['p', `${operator}(이하 "운영자")는 LUMA Manager와 LUMA 플러그인 라이선스 서비스를 제공하면서 아래와 같이 개인정보를 처리합니다.`],
      ['h', '1. 처리하는 정보와 목적'],
      ['table', ['항목', '목적', '저장 방식'],
        ['라이선스 키', '라이선스 확인', '키 자체는 저장하지 않고 되돌릴 수 없는 해시(HMAC)와 끝 4자리만 저장'],
        ['기기 식별값', '키당 등록 기기 수(2대) 관리', '기기 고유값을 앱에서 해시한 뒤 서버에서 다시 해시하여 저장'],
        ['기기 정보(기기 종류, 운영체제, 앱 버전)', '등록된 기기 목록 표시, 고객 지원', 'AES-256 암호화'],
        ['구매자 이메일, 주문번호(유료 구매 시)', '구매 확인, 키 재발급 등 고객 지원', 'AES-256 암호화(조회용 해시 별도)'],
        ['IP 주소', '무단 대량 요청 방지', '해시로만 저장하며 1시간 뒤 삭제'],
        ['다운로드 기록(플러그인, 버전, 설치/업데이트 구분, 요금제)', '서비스 통계와 품질 개선', '라이선스의 임의 ID와 함께 저장(키·이메일과 직접 연결하지 않음)'],
        ['약관 동의 기록(동의한 문서 버전, 시각)', '동의 사실 확인', '라이선스의 임의 ID와 함께 저장']],
      ['p', '이름, 주소, 전화번호, 결제 카드 정보는 수집하지 않습니다. 결제는 결제대행사(Lemon Squeezy)가 처리하며 운영자는 카드 정보를 받지 않습니다.'],
      ['h', '2. 보유 기간'],
      ['p', '라이선스와 기기 정보는 라이선스가 유효한 동안 보관하고, 라이선스가 취소되거나 이용자가 삭제를 요청하면 지체 없이 파기합니다. 단, 전자상거래 등에서의 소비자보호에 관한 법률에 따라 구매 기록은 5년간 보관할 수 있습니다. IP 해시는 1시간 뒤 자동 삭제합니다.'],
      ['h', '3. 제3자 제공 및 처리 위탁'],
      ['table', ['수탁자', '위탁 업무'],
        ['Cloudflare, Inc.', '라이선스 서버 운영과 데이터 보관(암호화된 상태), 플러그인 파일 배포'],
        ['Lemon Squeezy (유료 구매 시)', '결제 처리, 영수증 발송'],
        ['GitHub, Inc.', 'LUMA Manager 설치 파일 배포']],
      ['p', '위 업체의 서버는 해외(미국 등)에 있을 수 있습니다. 운영자는 위 경우 외에는 개인정보를 제3자에게 제공하지 않습니다.'],
      ['h', '4. 이용자의 권리'],
      ['p', '이용자는 언제든지 자신의 정보 열람, 정정, 삭제, 처리 정지를 요청할 수 있습니다. 앱의 환경설정 → 라이선스에서 기기 등록을 직접 해제할 수 있으며, 그 밖의 요청은 아래 문의처로 보내 주세요.'],
      ['h', '5. 안전성 확보 조치'],
      ['p', '저장 정보의 암호화 및 해시 처리, 전송 구간 암호화(HTTPS), 비밀키의 분리 보관, 관리자 접근 제한을 적용합니다.'],
      ['h', '6. 문의처'],
      ['p', `개인정보 보호 책임자: ${operator}\n연락처: ${contact}`],
      ['h', '7. 변경'],
      ['p', '이 방침이 바뀌면 시행 7일 전에 알립니다.'],
    ],
  };
}

function terms(operator, contact) {
  return {
    title: 'LUMA 이용약관',
    blocks: [
      ['h', '1. 목적'],
      ['p', `이 약관은 ${operator}(이하 "운영자")가 제공하는 LUMA Manager, LUMA 플러그인과 라이선스 서비스(이하 "서비스")의 이용 조건을 정합니다.`],
      ['h', '2. 라이선스'],
      ['p', '라이선스 키 하나로 최대 2대의 컴퓨터에서 서비스를 이용할 수 있습니다. 등록된 컴퓨터는 앱에서 직접 해제하고 다른 컴퓨터를 등록할 수 있습니다. 라이선스 키를 다른 사람에게 양도하거나 공유하는 것은 허용되지 않습니다.'],
      ['h', '3. 테스트 라이선스'],
      ['p', '테스트 기간에 무료로 발급된 라이선스는 사전 안내 후 기능이 바뀌거나 이용이 종료될 수 있습니다.'],
      ['h', '4. 유료 라이선스와 환불'],
      ['p', '유료 라이선스의 가격과 결제는 결제 페이지에 표시된 내용을 따릅니다. 환불은 관련 법령과 결제 페이지의 환불 정책에 따르며, 환불된 라이선스 키는 사용할 수 없게 됩니다.'],
      ['h', '5. 금지 행위'],
      ['p', '라이선스 확인을 우회하거나, 플러그인을 무단으로 재배포·판매하거나, 서비스에 과도한 부하를 주는 행위를 금지합니다. 위반 시 라이선스가 취소될 수 있습니다.'],
      ['h', '6. 책임의 한계'],
      ['p', '운영자는 서비스를 안정적으로 제공하기 위해 노력하지만, 이용자의 작업 파일 손실이나 다른 소프트웨어와의 충돌로 생긴 손해에 대해서는 고의 또는 중대한 과실이 없는 한 책임지지 않습니다. 작업 파일은 정기적으로 백업해 주세요.'],
      ['h', '7. 문의'],
      ['p', contact],
    ],
  };
}

function documents(env) {
  const operator = env.OPERATOR_NAME || 'LUMA';
  const contact = env.SUPPORT_EMAIL || '(문의처 준비 중)';
  return { terms: terms(operator, contact), privacy: privacy(operator, contact) };
}

// For the app: plain text only (it renders with textContent).
export function legalData(env) {
  return { version: LEGAL_VERSION, ...documents(env) };
}

function page(doc) {
  const body = doc.blocks.map(([type, ...rest]) => {
    if (type === 'h') return `<h2>${escape(rest[0])}</h2>`;
    if (type === 'p') return `<p>${escape(rest[0]).replace(/\n/g, '<br>')}</p>`;
    const [header, ...rows] = rest;
    return `<table><tr>${header.map((c) => `<th>${escape(c)}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${escape(c)}</td>`).join('')}</tr>`).join('')}</table>`;
  }).join('\n');
  return `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(doc.title)}</title>
<style>body{font:15px/1.7 -apple-system,BlinkMacSystemFont,"Apple SD Gothic Neo","Malgun Gothic",sans-serif;max-width:760px;margin:40px auto;padding:0 20px;color:#1d1f23}
h1{font-size:24px}h2{font-size:17px;margin-top:28px}table{border-collapse:collapse;width:100%;margin:8px 0}td,th{border:1px solid #ddd;padding:6px 8px;text-align:left;vertical-align:top}th{background:#f5f5f7}.muted{color:#777}</style>
</head><body><h1>${escape(doc.title)}</h1><p class="muted">시행일: ${escape(LEGAL_VERSION)}</p>${body}</body></html>`;
}

export const privacyPage = (env) => page(documents(env).privacy);
export const termsPage = (env) => page(documents(env).terms);
