'use strict';
// End-to-end check of the real Electron app against a fake macOS tree.
//   xvfb-run -a node tests/e2e/electron-smoke.js [screenshot-dir]
// Installs LUMA Color through the UI (including the CEP consent dialog),
// then updates and uninstalls it, and saves screenshots along the way.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { _electron: electron } = require('playwright');
const { tempDir, writeFiles, makePackage, fakeMac } = require('../helpers');

const manifest = (v) => `<ExtensionManifest ExtensionBundleVersion="${v}"></ExtensionManifest>`;

async function colorPackage(dir, version) {
  return makePackage(dir, `color-${version}`, {
    [`LUMAColor-mac-${version}/LUMA Color.plugin/Contents/Info.plist`]: `<string>${version}</string>`,
    [`LUMAColor-mac-${version}/LUMAColorPanel/CSXS/manifest.xml`]: manifest(version),
  });
}

function catalogFor(pkg, version, textFill, app) {
  return {
    schema: 1,
    manager: { latestVersion: '99.0.0', downloadUrl: 'https://example.com/', changelog: { '99.0.0': { ko: '매니저 버전별 변경 내역', en: 'Manager version notes', ja: 'Manager の変更内容' } } },
    plugins: [
      {
        id: 'luma-color', name: 'LUMA Color', version,
        description: { ko: '컬러 그레이딩 플러그인과 에디터 패널.', en: 'Color grading plug-in and editor panel.' },
        releaseNotes: { ko: `${version} 변경 사항`, en: `${version} changes` },
        changelog: { [version]: { ko: `${version} 변경 사항\n- <b>일반 텍스트</b>`, en: `${version} changes`, ja: `${version} の変更内容` } },
        platforms: { mac: { previous: [{ version: '1.0.1', url: pkg.url, sha256: pkg.sha256, size: pkg.size, components: [{ type: 'ae-plugin', source: 'LUMA Color.plugin' }] }], url: pkg.url, sha256: pkg.sha256, size: pkg.size, root: `LUMAColor-mac-${version}`, components: [
          { type: 'ae-plugin', source: 'LUMA Color.plugin' },
          { type: 'cep-extension', source: 'LUMAColorPanel', versionProbe: { file: 'CSXS/manifest.xml', pattern: 'ExtensionBundleVersion="([^"]+)"' } },
        ] } },
      },
      {
        id: 'luma-text-fill', name: 'LUMA Text Fill', version: '1.8.0',
        description: { ko: '텍스트·셰이프 채우기 플러그인.', en: 'Text and shape fill plug-in.' },
        platforms: { mac: { url: textFill.url, sha256: textFill.sha256, size: textFill.size, components: [{ type: 'ae-plugin', source: 'LUMA Text Fill.plugin' }] } },
      },
      {
        id: 'luma-win-only', name: 'Windows only sample', version: '1.0.0',
        platforms: { win: { url: 'https://example.com/x.zip', sha256: '0'.repeat(64), size: 1, components: [{ type: 'ae-plugin', source: 'x.aex' }] } },
      },
    ],
    apps: [
      {
        id: 'render-manager', name: 'Render Manager', version: '1.6.1',
        platforms: { mac: { url: app.url, sha256: app.sha256, size: app.size, root: 'RM', components: [{ type: 'app', source: 'Render Manager.app' }] } },
      },
    ],
  };
}

async function main() {
  const shots = process.argv[2];
  const root = await tempDir('luma-e2e-');
  await fakeMac(root, ['2024', '2025', '2026']);
  // A manually installed older panel, to show the "external" state.
  await writeFiles(path.join(root, 'Users/dev/Library/Application Support/Adobe/CEP/extensions'), { 'LUMAColorPanel/CSXS/manifest.xml': manifest('1.0.4') });
  const v13 = await colorPackage(root, '1.0.13');
  const v14 = await colorPackage(root, '1.0.14');
  const textFill = await makePackage(root, 'textfill', { 'LUMA Text Fill.plugin/Contents/Info.plist': 'x' });
  const rm = await makePackage(root, 'rm', { 'RM/Render Manager.app/Contents/Info.plist': 'x' });
  const catalogFile = path.join(root, 'catalog.json');
  await fsp.writeFile(catalogFile, JSON.stringify(catalogFor(v13, '1.0.13', textFill, rm)));

  const app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, '..', '..'), '--no-sandbox', `--user-data-dir=${path.join(root, 'electron-profile')}`],
    env: { ...process.env, LUMA_FAKE_AE_RUNNING: process.env.LUMA_E2E_AE_RUNNING || '0', LUMA_FAKE_ROOT: root, LUMA_CATALOG_URL: `file://${catalogFile}`, LUMA_ALLOW_UNSIGNED_CATALOG: '1', LANG: 'ko_KR.UTF-8' },
  });
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()); });
  await page.setViewportSize({ width: 880, height: 760 });
  await page.waitForSelector('.card');
  // The language is chosen in 환경설정 (Settings).
  const setLanguage = async (language) => {
    await page.locator('#open-settings').click();
    await page.waitForSelector('#settings-dialog[open]');
    await page.selectOption('#language', language);
    await page.locator('#license-close').click();
  };
  await setLanguage('ko');
  const shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, `${name}.png`) }); };

  const card = (name) => page.locator('.card', { has: page.locator('h3', { hasText: name }) });
  assert.equal(await card('LUMA Color').locator('.badge').textContent(), '기존 설치 파일 발견');
  assert.equal(await card('LUMA Text Fill').locator('.badge').textContent(), '설치 안 됨');
  assert.equal(await card('Windows only sample').locator('.badge').textContent(), '이 OS 미지원');
  assert.equal(await page.locator('.chip').count(), 3);
  await shot('1-initial');
  const changes = card('LUMA Color').locator('.changelog');
  await changes.locator('summary').click();
  assert.match(await changes.textContent(), /1.0.13/);
  assert.equal(await changes.locator('.notes b').count(), 0);
  await card('LUMA Text Fill').locator('.changelog summary').click();
  assert.match(await card('LUMA Text Fill').locator('.notes').textContent(), /이 버전의 변경 내역이 없습니다/);
  await page.locator('#banners .changelog summary').click();
  assert.match(await page.locator('#banners .notes').textContent(), /매니저 버전별/);
  await shot('notes-ko');
  await card('LUMA Color').locator('.other-versions').click();
  assert.equal(await page.locator('#versions-list details[open]').count(), 1);
  await page.locator('#versions-list li').nth(1).locator('summary').click();
  assert.match(await page.locator('#versions-list li').nth(1).locator('.notes').textContent(), /이 버전의 변경 내역이 없습니다/);
  await page.locator('#versions-list li').nth(1).locator('summary').focus();
  await page.waitForTimeout(8500);
  assert.equal(await page.locator('#versions-list details[open]').count(), 2);
  assert.equal(await page.locator('#versions-list li').nth(1).locator('summary').evaluate(n => n === document.activeElement), true);
  await shot('notes-versions');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.dataset.focusKey === 'versions:luma-color');
  for (const lang of ['en', 'ja']) {
    await setLanguage(lang);
    // The cards re-render after the language change; wait instead of reading at once.
    await changes.locator('.note-language', { hasText: lang === 'en' ? 'English' : '日本語' }).waitFor();
    await shot(`notes-${lang}`);
  }
  await page.setViewportSize({ width: 540, height: 760 });
  await shot('notes-narrow');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await page.setViewportSize({ width: 880, height: 760 });
  await setLanguage('ko');


  if (process.env.LUMA_E2E_NOTES_ONLY === '1') {
    assert.equal(await card('LUMA Color').getByRole('button', { name: '설치(교체)' }).isDisabled(), true);
    const many = catalogFor(v13, '1.0.13', textFill, rm);
    const current = many.plugins[0].platforms.mac;
    current.previous = Array.from({ length: 20 }, (_, i) => ({ ...current, previous: undefined, version: `0.9.${20 - i}` }));
    await fsp.writeFile(catalogFile, JSON.stringify(many));
    await page.locator('#refresh').click();
    await card('LUMA Color').locator('.other-versions').click();
    await page.waitForFunction(() => document.querySelectorAll('#versions-list li').length === 21);
    assert.equal(await page.locator('#versions-list .version-row button:not([disabled])').count(), 0);
    await shot('notes-many-versions-ae-running');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('#versions-dialog').open);
    await fsp.unlink(catalogFile);
    await page.locator('#refresh').click();
    await changes.locator('.cached-notes').waitFor();
    assert.match(await changes.locator('.cached-notes').textContent(), /저장된 목록 기준/);
    await shot('notes-offline-cache');
    await app.close();
    assert.deepEqual(errors, []);
    console.log('electron notes while AE running and offline: OK');
    return;
  }

  // Install only into AE 2025 and 2026.
  await page.locator('.chip', { hasText: '2024' }).locator('input').uncheck();
  await card('LUMA Color').getByRole('button', { name: '설치(교체)' }).click();
  // Existing files: confirm the replacement first (lists the replace targets).
  await page.waitForSelector('dialog[open]');
  await shot('2a-replace-confirm');
  await page.locator('#confirm-ok').click();
  await page.getByRole('button', { name: '허용하고 설치' }).waitFor();
  await shot('2-cep-consent');
  await page.getByRole('button', { name: '허용하고 설치' }).click();
  await page.waitForFunction(() => document.querySelector('.toast.success'));
  await card('LUMA Color').locator('.badge', { hasText: '최신 버전' }).waitFor();
  const plugin = (year) => path.join(root, `Applications/Adobe After Effects ${year}/Plug-ins/LUMA Color.plugin`);
  assert.ok(!fs.existsSync(plugin('2024')));
  assert.ok(fs.existsSync(plugin('2025')) && fs.existsSync(plugin('2026')));
  await shot('3-installed');

  // Two newer builds: collect only versions after the installed one.
  const history = catalogFor(v14, '1.0.15', textFill, rm);
  const build = history.plugins[0].platforms.mac;
  build.previous = [
    { ...build, version: '1.0.14', previous: undefined },
    { ...build, version: '1.0.13', previous: undefined },
  ];
  history.plugins[0].changelog['1.0.14'] = { en: 'Intermediate release in English' };
  history.plugins[0].changelog['1.0.15'].ko += '\n' + '- 긴 변경 내역 줄\n'.repeat(40);
  history.manager.platforms = { mac: { version: '99.0.0', url: v14.url, sha256: v14.sha256, size: v14.size } };
  await fsp.writeFile(catalogFile, JSON.stringify(history));
  await page.locator('#refresh').click();
  await card('LUMA Color').locator('.since-installed input').check();
  assert.match(await changes.textContent(), /Intermediate release in English/);
  assert.equal(await changes.locator('.note-language').nth(1).textContent(), 'English');
  assert.doesNotMatch(await changes.locator('.changelog-body').first().textContent(), /최신 1.0.13/);
  await shot('notes-since-installed');
  await card('LUMA Color').locator('.since-installed input').uncheck();
  await changes.locator('.changelog-body').focus();
  await changes.locator('.changelog-body').evaluate(n => { n.scrollTop = 150; });
  await page.evaluate(() => { document.querySelector('main').scrollTop = 160; });
  await page.waitForTimeout(8500);
  assert.equal(await changes.locator('.changelog-body').evaluate(n => n.scrollTop), 150);
  assert.equal(await page.locator('main').evaluate(n => n.scrollTop), 160);
  assert.equal(await changes.locator('.changelog-body').evaluate(n => n === document.activeElement), true);
  await page.evaluate(() => { document.querySelector('main').scrollTop = 0; });
  await shot('notes-manager-update');


  // Publish 1.0.14 and update from the UI.
  await fsp.writeFile(catalogFile, JSON.stringify(catalogFor(v14, '1.0.14', textFill, rm)));
  await page.getByRole('button', { name: '새로고침' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.badge')].some((b) => b.textContent === '업데이트 있음'));
  await card('LUMA Color').locator('.changelog summary').click();
  await shot('4-update-available');
  await card('LUMA Color').getByRole('button', { name: '업데이트' }).click();
  await card('LUMA Color').locator('.badge', { hasText: '최신 버전' }).waitFor();
  assert.match(fs.readFileSync(path.join(root, 'Users/dev/Library/Application Support/Adobe/CEP/extensions/LUMAColorPanel/CSXS/manifest.xml'), 'utf8'), /1\.0\.14/);

  // Uninstall.
  await card('LUMA Color').getByRole('button', { name: '삭제' }).click();
  await page.locator('dialog[open]').getByRole('button', { name: '삭제' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.badge')][0].textContent === '설치 안 됨');
  assert.ok(!fs.existsSync(plugin('2025')));

  // A standalone app installs into Applications and gets an Open button.
  await card('Render Manager').getByRole('button', { name: '설치' }).click();
  await card('Render Manager').getByRole('button', { name: '열기' }).waitFor();
  assert.ok(fs.existsSync(path.join(root, 'Applications/Render Manager.app/Contents/Info.plist')));
  await shot('4b-app');

  // Support report: copied to the clipboard, with activity and without the user folder name.
  await page.getByRole('button', { name: '오류 정보 복사' }).click();
  await page.locator('.toast.success', { hasText: '오류 정보를 복사했습니다' }).waitFor();
  const report = await app.evaluate(({ clipboard }) => clipboard.readText());
  assert.match(report, /LUMA Manager: \d+\.\d+\.\d+/);
  assert.match(report, /Render Manager \[render-manager\]: installed/);
  assert.match(report, /install ok id=luma-color ae=After Effects 2026,After Effects 2025/);
  assert.doesNotMatch(report, /Last error: CEP_CONSENT_REQUIRED/);
  assert.match(report, /install ok id=luma-color/);
  assert.match(report, /uninstall ok id=luma-color/);
  assert.doesNotMatch(report, /Users\/dev/);
  if (shots) fs.writeFileSync(path.join(shots, 'report.txt'), report);
  await shot('4c-report');

  await setLanguage('en');
  assert.equal(await page.locator('#open-settings').textContent(), 'Settings');
  await shot('5-english');
  await app.close();
  assert.deepEqual(errors, []);
  console.log('electron smoke: OK');
}

main().catch((error) => { console.error(error); process.exit(1); });
