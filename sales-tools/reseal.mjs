#!/usr/bin/env node
// sales/index.html 의 암호화된 본문(PAYLOAD)을 이 폴더의 대시보드 템플릿으로 다시 잠근다.
//
// 아침 빌드는 자기 쪽 템플릿으로 본문을 만들어 올린다. 이 스크립트는 그 본문을 비밀번호로 풀어
// 데이터(window.DASHBOARD_DATA)만 꺼낸 뒤, 여기 템플릿에 끼워 같은 형식(gzip → AES-GCM,
// PBKDF2-SHA256)으로 다시 암호화한다. 이미 현재 템플릿이면 아무것도 바꾸지 않는다.
// 바꾸는 것은 "const PAYLOAD = {...};" 한 줄뿐이다. 잠금 화면(그 줄 밖의 전부)은 글자 그대로 둔다.
//
//   SALES_PASSWORD=... node sales-tools/reseal.mjs [sales/index.html] [--check]
//
// 비밀번호는 환경변수로만 받는다. 풀지 못하거나 데이터 모양이 다르면 파일을 건드리지 않고 실패한다
// (그러면 아침 빌드가 올린 화면이 그대로 남는다).
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const { subtle } = webcrypto;
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const DATA_SLOT = '%%DATA_JSON%%';
const PAYLOAD_LINE = /^(\s*const PAYLOAD = )(\{.*\})(;\s*)$/m;
const DATA_LINE = /^\s*window\.DASHBOARD_DATA = (\{.*\});\s*$/m;

export class ResealError extends Error {}

const b64d = (s) => Buffer.from(s, 'base64');
const b64e = (u) => Buffer.from(u).toString('base64');

async function deriveKey(password, salt, iter, usage) {
  const base = await subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, [usage]);
}

function slotOnce(template, slot, what) {
  if (template.split(slot).length !== 2) throw new ResealError(`${what}에 ${slot} 가 정확히 1회 있어야 합니다`);
}

export function readPayload(sealedHtml) {
  const m = sealedHtml.match(PAYLOAD_LINE);
  if (!m) throw new ResealError('잠긴 파일에서 "const PAYLOAD = {...};" 줄을 찾지 못했습니다 (빌드가 만드는 형식이 바뀌었을 수 있습니다)');
  let payload;
  try { payload = JSON.parse(m[2]); } catch { throw new ResealError('PAYLOAD 가 JSON 이 아닙니다'); }
  if (payload.v !== 1 || payload.kdf !== 'PBKDF2-SHA256' || !Number.isInteger(payload.iter) || !payload.salt || !payload.iv || !payload.ct) {
    throw new ResealError(`모르는 PAYLOAD 형식입니다 (v=${payload.v}, kdf=${payload.kdf})`);
  }
  return { payload, json: m[2] };
}

export async function unlock(sealedHtml, password) {
  const { payload } = readPayload(sealedHtml);
  try {
    const key = await deriveKey(password, b64d(payload.salt), payload.iter, 'decrypt');
    const plain = await subtle.decrypt({ name: 'AES-GCM', iv: b64d(payload.iv) }, key, b64d(payload.ct));
    return gunzipSync(Buffer.from(plain)).toString('utf8');
  } catch {
    throw new ResealError('복호화 실패: SALES_PASSWORD 가 이 파일을 잠근 비밀번호와 다릅니다');
  }
}

export async function sealPayload(innerHtml, password, iter) {
  const salt = webcrypto.getRandomValues(new Uint8Array(16));
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, iter, 'encrypt');
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, gzipSync(Buffer.from(innerHtml, 'utf8'), { level: 9 }));
  return { v: 1, kdf: 'PBKDF2-SHA256', iter, salt: b64e(salt), iv: b64e(iv), ct: b64e(new Uint8Array(ct)) };
}

// 대시보드 템플릿이 읽는 필드. 빠지거나 모양이 다르면 빈 화면을 올리느니 멈춘다.
export function extractData(innerHtml) {
  const m = innerHtml.match(DATA_LINE);
  if (!m) throw new ResealError('풀어낸 HTML에서 "window.DASHBOARD_DATA = {...};" 줄을 찾지 못했습니다');
  let data;
  try { data = JSON.parse(m[1]); } catch { throw new ResealError('DASHBOARD_DATA 가 JSON 이 아닙니다'); }
  const arrays = ['dates', 'sources', 'srcLabel', 'channels', 'channelSource', 'families', 'coverage'];
  const bad = arrays.filter((k) => !Array.isArray(data[k]));
  if (typeof data.asOf !== 'string') bad.push('asOf');
  if (typeof data.daily !== 'string') bad.push('daily');
  if (bad.length) throw new ResealError(`DASHBOARD_DATA 에 없는(또는 형식이 다른) 필드: ${bad.join(', ')}`);
  if (data.sources.length !== 3 || data.srcLabel.length !== 3 || data.coverage.length !== 3) throw new ResealError('출처는 3개(sources·srcLabel·coverage)여야 합니다');
  if (data.channelSource.length !== data.channels.length) throw new ResealError('channels 와 channelSource 의 길이가 다릅니다');
  return { json: m[1], data };
}

export async function reseal({ sealed, dashboardTemplate, password }) {
  slotOnce(dashboardTemplate, DATA_SLOT, '대시보드 템플릿');
  const { payload, json: payloadJson } = readPayload(sealed);
  if (sealed.split(payloadJson).length !== 2) throw new ResealError('PAYLOAD 가 파일에 두 번 이상 있습니다');
  const inner = await unlock(sealed, password);
  const { json: dataJson, data } = extractData(inner);
  const nextInner = dashboardTemplate.replace(DATA_SLOT, () => dataJson);
  const info = { asOf: data.asOf, coverage: data.coverage, dailyRows: data.daily ? data.daily.split('|').length : 0 };
  if (inner === nextInner) return { changed: false, output: sealed, info };

  const nextJson = JSON.stringify(await sealPayload(nextInner, password, payload.iter));
  const output = sealed.replace(payloadJson, () => nextJson);
  if ((await unlock(output, password)) !== nextInner) throw new ResealError('다시 잠근 결과를 풀어 보니 원문과 다릅니다');
  if (output.replace(nextJson, () => '') !== sealed.replace(payloadJson, () => '')) throw new ResealError('PAYLOAD 밖이 바뀌었습니다');
  return { changed: true, output, info };
}

async function main() {
  const args = process.argv.slice(2);
  const check = args.includes('--check');
  const target = args.find((a) => !a.startsWith('--')) || path.join(HERE, '..', 'sales', 'index.html');
  const password = process.env.SALES_PASSWORD;
  const setOutput = (line) => { if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, line + '\n'); };
  if (!password) {
    console.error('SALES_PASSWORD 가 비어 있습니다. 저장소 Settings → Secrets and variables → Actions → Repository secrets 에 등록하세요.');
    process.exit(2);
  }
  try {
    const result = await reseal({
      sealed: readFileSync(target, 'utf8'),
      dashboardTemplate: readFileSync(path.join(HERE, 'web_dashboard_app.html'), 'utf8'),
      password,
    });
    const { asOf, coverage, dailyRows } = result.info;
    console.log(`자료 기준 ${asOf} · 출처별 마지막 날 ${coverage.join(' / ')} · ${dailyRows.toLocaleString('en-US')}행`);
    console.log(`대시보드 템플릿: ${result.changed ? '옛 버전 → 교체 (PAYLOAD 한 줄만 바꿈)' : '이미 현재 버전'}`);
    setOutput(`changed=${result.changed}`);
    setOutput(`as_of=${asOf}`);
    if (!result.changed) { console.log('바꿀 것이 없습니다.'); return; }
    if (check) { console.log('--check: 다시 잠가야 합니다(파일은 그대로 둠).'); process.exit(3); }
    writeFileSync(target, result.output);
    console.log(`다시 잠갔습니다: ${path.relative(process.cwd(), target)} (${Buffer.byteLength(result.output).toLocaleString('en-US')}바이트)`);
  } catch (e) {
    if (!(e instanceof ResealError)) throw e;
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
