// sales-tools/reseal.mjs 시험: node --test test/*.test.mjs
// 데이터는 전부 가짜다(비밀번호 'test-pw', 채널 '가게A'·'가게B'). 반복 횟수는 빠르게 돌도록 1,000회로 둔다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { reseal, restoreLock, sealPayload, unlock, extractData, readPayload, ResealError, DATA_SLOT, PAYLOAD_SLOT } from '../sales-tools/reseal.mjs';

const PW = 'test-pw';
const ITER = 1000;
const DATA = {
  asOf: '2026-01-02 09:00 (한국 시간)', dates: ['2026-01-01', '2026-01-02'],
  sources: ['이지포스', '아워박스', '이카운트'], srcLabel: ['본점', '커머스', '영업'],
  channels: ['가게A', '가게B'], channelSource: [0, 1], families: ['빵'],
  coverage: ['2026-01-02', '2026-01-02', '2026-01-02'], daily: '0,0,0,1,1000|1,1,0,2,$&3000',
};
// 아침 빌드가 올리는 본문을 흉내 낸 옛 템플릿, 그리고 잠금 화면 두 가지(비밀번호 칸 / 운영포털 전용)
const OLD_DASH = `<html><body class="old"><script>\n  window.DASHBOARD_DATA = ${DATA_SLOT};\n</script></body></html>\n`;
const LOCKS = {
  '비밀번호 칸': (p) => `<html><body><form id="gate"><input id="pw"></form><script>\n  const PAYLOAD = ${p};\n  const SESSION_KEY = "x";\n</script></body></html>\n`,
  '운영포털 전용': (p) => `<html><body><div id="gate"><p id="msg">운영포털에서만 열립니다.</p></div><script>\n  const PAYLOAD = ${p};\n  const PORTAL = /^https:\\/\\/example\\.test$/;\n  window.addEventListener("message", () => {});\n</script></body></html>\n`,
};
const DASH = readFileSync(new URL('../sales-tools/web_dashboard_app.html', import.meta.url), 'utf8');
const LOCK = readFileSync(new URL('../sales-tools/lock.html', import.meta.url), 'utf8');
const LOCK_ONLY = LOCK.replace(PAYLOAD_SLOT, () => '');
const CLI = fileURLToPath(new URL('../sales-tools/reseal.mjs', import.meta.url));

const sealWith = async (lock, innerHtml) => lock(JSON.stringify(await sealPayload(innerHtml, PW, ITER)));
const morningBuild = (lock = LOCKS['비밀번호 칸'], data = DATA) => sealWith(lock, OLD_DASH.replace(DATA_SLOT, () => JSON.stringify(data)));
const withoutPayload = (html) => html.replace(readPayload(html).json, () => '');

test('대시보드 템플릿에 자리표시자가 정확히 1회 있다', () => {
  assert.equal(DASH.split(DATA_SLOT).length, 2);
  assert.match(DASH, /^  window\.DASHBOARD_DATA = %%DATA_JSON%%;$/m);
});

for (const [name, lock] of Object.entries(LOCKS)) {
  test(`옛 템플릿 본문을 현재 템플릿으로 다시 잠근다 — 잠금 화면(${name})은 글자 그대로`, async () => {
    const sealed = await morningBuild(lock);
    const r = await reseal({ sealed, dashboardTemplate: DASH, password: PW });
    assert.equal(r.changed, true);
    const inner = await unlock(r.output, PW);
    assert.equal(inner, DASH.replace(DATA_SLOT, () => JSON.stringify(DATA)));
    assert.deepEqual(extractData(inner).data, DATA); // '$&' 같은 치환 특수문자도 그대로
    assert.equal(readPayload(r.output).payload.iter, ITER); // 빌드가 쓴 반복 횟수를 따른다
    assert.equal(withoutPayload(r.output), withoutPayload(sealed)); // PAYLOAD 한 줄 밖은 그대로
    assert.notEqual(readPayload(r.output).json, readPayload(sealed).json);
  });
}

test('이미 현재 템플릿이면 아무것도 바꾸지 않는다', async () => {
  const first = await reseal({ sealed: await morningBuild(), dashboardTemplate: DASH, password: PW });
  const second = await reseal({ sealed: first.output, dashboardTemplate: DASH, password: PW });
  assert.equal(second.changed, false);
  assert.equal(second.output, first.output);
});

test('비밀번호가 다르면 멈춘다', async () => {
  await assert.rejects(reseal({ sealed: await morningBuild(), dashboardTemplate: DASH, password: 'other' }), (e) => e instanceof ResealError && /복호화 실패/.test(e.message));
});

test('데이터 모양이 다르면 멈춘다', async () => {
  const { daily, ...noDaily } = DATA;
  await assert.rejects(reseal({ sealed: await morningBuild(undefined, noDaily), dashboardTemplate: DASH, password: PW }), (e) => e instanceof ResealError && /daily/.test(e.message));
  await assert.rejects(reseal({ sealed: await morningBuild(undefined, { ...DATA, sources: ['a', 'b'] }), dashboardTemplate: DASH, password: PW }), ResealError);
});

test('PAYLOAD 줄이 없는 파일은 멈춘다', async () => {
  await assert.rejects(reseal({ sealed: '<html></html>', dashboardTemplate: DASH, password: PW }), ResealError);
});

// ── 잠금 화면 되돌리기 ──────────────────────────────────────────────
test('잠금 화면 템플릿에 PAYLOAD 자리표시자가 정확히 1회 있다', () => {
  assert.equal(LOCK.split(PAYLOAD_SLOT).length, 2);
  assert.match(LOCK, /^  const PAYLOAD = %%PAYLOAD_JSON%%;$/m);
});

test('빌드가 다른 잠금 화면을 올리면 원본으로 되돌린다 — 비밀번호 없이, PAYLOAD 는 글자 그대로', async () => {
  const sealed = await morningBuild(LOCKS['비밀번호 칸']);
  const r = restoreLock({ sealed, lockTemplate: LOCK });
  assert.equal(r.changed, true);
  assert.equal(readPayload(r.output).json, readPayload(sealed).json);
  assert.equal(withoutPayload(r.output), LOCK_ONLY);
  assert.equal(await unlock(r.output, PW), await unlock(sealed, PW));
  assert.equal(restoreLock({ sealed: r.output, lockTemplate: LOCK }).changed, false); // 한 번 더 돌리면 바꿀 것 없음
});

test('잠금 화면을 되돌린 뒤 본문을 다시 잠가도 잠금 화면은 원본 그대로', async () => {
  const locked = restoreLock({ sealed: await morningBuild(LOCKS['비밀번호 칸']), lockTemplate: LOCK });
  const r = await reseal({ sealed: locked.output, dashboardTemplate: DASH, password: PW });
  assert.equal(r.changed, true);
  assert.equal(withoutPayload(r.output), LOCK_ONLY);
  assert.equal(await unlock(r.output, PW), DASH.replace(DATA_SLOT, () => JSON.stringify(DATA)));
});

test('PAYLOAD 를 읽지 못하면 잠금 화면도 건드리지 않는다', async () => {
  const sealed = await morningBuild();
  assert.throws(() => restoreLock({ sealed: '<html></html>', lockTemplate: LOCK }), ResealError);
  assert.throws(() => restoreLock({ sealed: sealed.replace('"v":1', () => '"v":2'), lockTemplate: LOCK }), ResealError); // 모르는 형식
  assert.throws(() => restoreLock({ sealed, lockTemplate: '<html></html>' }), ResealError); // 자리표시자 없는 템플릿
  assert.throws(() => restoreLock({ sealed, lockTemplate: `<script>\n  let PAYLOAD = ${PAYLOAD_SLOT};\n</script>` }), ResealError); // 줄 형식이 다른 템플릿
});

// ── 명령줄(워크플로가 부르는 방식) ─────────────────────────────────────
const runCli = (file, env = {}, args = []) => {
  const { SALES_PASSWORD, GITHUB_OUTPUT, ...clean } = process.env;
  return spawnSync(process.execPath, [CLI, file, ...args], { env: { ...clean, ...env }, encoding: 'utf8' });
};
const outputs = (file) => Object.fromEntries(readFileSync(file, 'utf8').trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

test('명령줄: 비밀번호 유무·오류에 따라 반영 범위와 종료 코드가 달라진다', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'reseal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'index.html');
  const out = path.join(dir, 'out.txt');
  const build = await morningBuild(LOCKS['비밀번호 칸']);
  const fresh = () => { writeFileSync(file, build); writeFileSync(out, ''); };
  const body = async () => unlock(readFileSync(file, 'utf8'), PW);
  const NEW_BODY = DASH.replace(DATA_SLOT, () => JSON.stringify(DATA));

  // 비밀번호 없음: 잠금 화면만 되돌리고 실패(2)로 끝난다. 본문은 빌드가 올린 그대로.
  fresh();
  let r = runCli(file, { GITHUB_OUTPUT: out });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(withoutPayload(readFileSync(file, 'utf8')), LOCK_ONLY);
  assert.equal(readPayload(readFileSync(file, 'utf8')).json, readPayload(build).json);
  assert.deepEqual(outputs(out), { changed: 'true', lock_restored: 'true', body_resealed: 'false', as_of: '' });

  // 맞는 비밀번호: 잠금 화면과 본문 모두 현재 템플릿
  fresh();
  r = runCli(file, { GITHUB_OUTPUT: out, SALES_PASSWORD: PW });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(withoutPayload(readFileSync(file, 'utf8')), LOCK_ONLY);
  assert.equal(await body(), NEW_BODY);
  assert.deepEqual(outputs(out), { changed: 'true', lock_restored: 'true', body_resealed: 'true', as_of: DATA.asOf });

  // 같은 파일을 한 번 더: 바꿀 것 없음
  const settled = readFileSync(file, 'utf8');
  writeFileSync(out, '');
  r = runCli(file, { GITHUB_OUTPUT: out, SALES_PASSWORD: PW });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(file, 'utf8'), settled);
  assert.equal(outputs(out).changed, 'false');

  // 틀린 비밀번호: 잠금 화면은 되돌리고 본문은 그대로, 실패(1)
  fresh();
  r = runCli(file, { GITHUB_OUTPUT: out, SALES_PASSWORD: 'other' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /복호화 실패/);
  assert.equal(withoutPayload(readFileSync(file, 'utf8')), LOCK_ONLY);
  assert.equal(readPayload(readFileSync(file, 'utf8')).json, readPayload(build).json);
  assert.deepEqual(outputs(out), { changed: 'true', lock_restored: 'true', body_resealed: 'false', as_of: '' });

  // --check: 알리기만 하고 파일은 그대로(3)
  fresh();
  r = runCli(file, { GITHUB_OUTPUT: out, SALES_PASSWORD: PW }, ['--check']);
  assert.equal(r.status, 3, r.stderr);
  assert.equal(readFileSync(file, 'utf8'), build);
  assert.equal(outputs(out).changed, 'false');

  // PAYLOAD 줄이 없는 파일: 아무것도 건드리지 않고 실패(1)
  writeFileSync(file, '<html></html>'); writeFileSync(out, '');
  r = runCli(file, { GITHUB_OUTPUT: out, SALES_PASSWORD: PW });
  assert.equal(r.status, 1);
  assert.equal(readFileSync(file, 'utf8'), '<html></html>');
  assert.equal(outputs(out).changed, 'false');
});

// ── 본점 매장 구분(안국점, 2026-12-22) ─────────────────────────────────
test('본점 매장 선택(전체/본점/안국점) 화면이 템플릿에 있다', () => {
  for (const id of ['storeField', 'storeSeg', 'storeCard', 'storeSeg2', 'storeTable']) {
    assert.equal(DASH.split(`id="${id}"`).length, 2, `${id} 가 정확히 1회`);
  }
  assert.match(DASH, /DATA\.storeDaily/);
});

test('매장별 자료(stores·storeDaily)는 다시 잠가도 그대로 남는다', async () => {
  const withStores = { ...DATA, stores: ['본점', '안국점'], storeDaily: '0,0,0,1,700|0,1,0,1,300' };
  const r = await reseal({ sealed: await morningBuild(undefined, withStores), dashboardTemplate: DASH, password: PW });
  const inner = await unlock(r.output, PW);
  assert.equal(inner, DASH.replace(DATA_SLOT, () => JSON.stringify(withStores)));
  assert.deepEqual(extractData(inner).data, withStores);
});

// ── 해외영업 (이카운트 권수진, 2026-12-22) ─────────────────────────────────
test('해외영업 출처가 템플릿에 있고 출처별 합계가 3개로 고정돼 있지 않다', () => {
  assert.match(DASH, /const SRC_OVERSEAS = "이카운트해외";/);
  assert.match(DASH, /value: SRC_OVERSEAS, label: srcName\(SRC_OVERSEAS\)/);
  assert.match(DASH, /해외영업 \$\{DATA\.coverage\[3\]/);
  assert.doesNotMatch(DASH, /\[0, 0, 0\]/);
  assert.doesNotMatch(DASH, /\[0, 1, 2\]/);
});

test('해외영업 자료(sources·srcLabel 4번째)는 다시 잠가도 그대로 남는다', async () => {
  const withOverseas = { ...DATA, sources: [...DATA.sources.slice(0, 3), '이카운트해외'], srcLabel: [...DATA.srcLabel.slice(0, 3), '해외영업'], coverage: [...DATA.coverage.slice(0, 3), '2026-01-02'] };
  const r = await reseal({ sealed: await morningBuild(undefined, withOverseas), dashboardTemplate: DASH, password: PW });
  const inner = await unlock(r.output, PW);
  assert.equal(inner, DASH.replace(DATA_SLOT, () => JSON.stringify(withOverseas)));
  assert.deepEqual(extractData(inner).data, withOverseas);
});

// ── 팝업스토어 (팝업 시트 5행 월 합계, 2026-12-22) ─────────────────────────────────
test('팝업스토어 본점 매장 선택과 안내 문구가 템플릿에 있다', () => {
  assert.match(DASH, /const POPUP_NAME = DATA\.popupStore \|\| "팝업스토어";/);
  assert.match(DASH, /STORE_CHOICES = HAS_POPUP \? STORE_NAMES\.concat\(\[POPUP_NAME\]\) : STORE_NAMES;/);
  assert.match(DASH, /\[STORE_ALL, \.\.\.STORE_CHOICES\]\.map/);
  assert.ok(DASH.includes('팝업스토어는 팝업 시트 월 합계(5행) 기준, 일별 없음. 12월 LG 트윈타워 팝업은 본점 이지포스와 겹칠 수 있음(담당자 검증 중).'));
  // 일별·주별 추이에는 넣지 않고 월별 보기에서만 더한다
  assert.match(DASH, /if \(popInc && state\.grain === "month"\)/);
});

test('팝업스토어 자료(popupMonthly)는 다시 잠가도 그대로 남는다', async () => {
  const withPopup = { ...DATA, stores: ['본점', '안국점'], storeDaily: '0,0,0,1,700|0,1,0,1,300', popupStore: '팝업스토어', popupMonthly: '2026-01,100|2026-02,0' };
  const r = await reseal({ sealed: await morningBuild(undefined, withPopup), dashboardTemplate: DASH, password: PW });
  const inner = await unlock(r.output, PW);
  assert.equal(inner, DASH.replace(DATA_SLOT, () => JSON.stringify(withPopup)));
  assert.deepEqual(extractData(inner).data, withPopup);
});

// ── 카드 수와 휴대폰 배치 (2026-12-23) ─────────────────────────────────
// 출처가 늘어 카드가 5장이 됐을 때 .kpis.n5 의 휴대폰 규칙이 없어, 폰에서 5칸으로 눌려 금액이 상자 밖으로 나갔다.
test('카드 3장·5장은 휴대폰 폭에서 한 줄에 하나씩 놓인다', () => {
  const css = DASH.slice(DASH.indexOf('<style>'), DASH.indexOf('</style>'));
  const phone = css.slice(css.indexOf('@media (max-width: 520px)'), css.indexOf('@media (max-width: 330px)'));
  for (const n of [3, 5]) {
    assert.match(css, new RegExp(`\\.kpis\\.n${n} \\{`), `n${n} 기본 규칙`);
    assert.match(phone, new RegExp(`\\.kpis\\.n${n}[^{}]*\\{ grid-template-columns: minmax\\(0, 1fr\\);`), `n${n} 휴대폰 규칙`);
  }
});

// ── 팝업 일별은 참고 자료 (2026-12-23) ─────────────────────────────────
test('팝업 일별(popupDaily)은 있으면 그대로 남고, 월 합계와 맞는 달만 쓴다', async () => {
  const withDaily = { ...DATA, popupStore: '팝업스토어', popupMonthly: '2026-01,100|2026-02,0', popupDaily: '2026-01-02,40|2026-01-03,60' };
  const r = await reseal({ sealed: await morningBuild(undefined, withDaily), dashboardTemplate: DASH, password: PW });
  assert.deepEqual(extractData(await unlock(r.output, PW)).data, withDaily);
  // 규칙을 정하는 줄을 템플릿에서 그대로 꺼내 실행해 본다
  const pick = (from, to) => DASH.slice(DASH.indexOf(from), DASH.indexOf(to));
  const src = pick('    const POPUP_DAYS = new Map();', '    // 일별을 쓸 수 있는 달의 [날짜, 금액]') + pick('    // 일별을 쓸 수 있는 달의 [날짜, 금액]', '    // 이 기간의 팝업 안내 문구');
  const rule = (monthly, daily) => new Function('DATA', 'POPUP_MONTHLY', 'latestDate', 'monthEndOf', `${src}; return popupInRange;`)(
    { popupDaily: daily }, monthly, () => '2026-02-10', (ym) => `${ym}-${{ '2026-01': '31', '2026-02': '28' }[ym]}`);
  const M = [['2026-01', 100], ['2026-02', 30]];
  const good = rule(M, '2026-01-02,40|2026-01-03,60|2026-02-01,30');
  assert.equal(good('2026-01-01', '2026-01-31'), 100, '달 전체 = 월 합계');
  assert.equal(good('2026-01-03', '2026-01-03'), 60, '하루 = 일별');
  assert.equal(good('2026-01-03', '2026-02-10'), 90, '걸친 기간 = 일별 + 이번 달 월 합계');
  assert.equal(good('2026-01-10', '2026-01-20'), 0, '팝업이 없던 날');
  for (const [what, daily] of [['일별 없음', undefined], ['하루 빠짐', '2026-01-02,40'], ['빈 칸', '2026-01-02,40|2026-01-03,'], ['날짜가 다른 해', '2025-01-02,40|2025-01-03,60']]) {
    const f = rule(M, daily);
    assert.equal(f('2026-01-01', '2026-01-31'), 100, `${what}: 달 전체는 그대로`);
    assert.equal(f('2026-01-03', '2026-01-03'), 100, `${what}: 월 합계로 돌아간다`);
  }
});
