// sales-tools/reseal.mjs 시험: node --test test/*.test.mjs
// 데이터는 전부 가짜다(비밀번호 'test-pw', 채널 '가게A'·'가게B'). 반복 횟수는 빠르게 돌도록 1,000회로 둔다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reseal, sealPayload, unlock, extractData, readPayload, ResealError, DATA_SLOT } from '../sales-tools/reseal.mjs';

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
