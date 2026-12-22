#!/usr/bin/env node
// sales/index.html 의 디자인을 이 폴더의 템플릿 두 개로 되돌린다. 빌드가 무엇을 올리든 화면이 같게 유지된다.
//
// 1) 잠금 화면 — lock.html
//    "const PAYLOAD = {...};" 한 줄을 뺀 나머지 전부를 lock.html 로 되돌린다. PAYLOAD 는 풀지 않고
//    글자 그대로 옮기므로 비밀번호가 필요 없다.
// 2) 본문 — web_dashboard_app.html
//    PAYLOAD 를 비밀번호로 풀어 데이터(window.DASHBOARD_DATA)만 꺼낸 뒤, 템플릿에 끼워 같은 형식
//    (gzip → AES-GCM, PBKDF2-SHA256)으로 다시 암호화한다. 이미 현재 템플릿이면 바꾸지 않는다.
//
//   SALES_PASSWORD=... node sales-tools/reseal.mjs [sales/index.html] [--check]
//
// 비밀번호는 환경변수로만 받는다. 비밀번호가 없거나 틀리거나 데이터 모양이 다르면 2)는 하지 않고 실패로
// 끝난다(그래도 1)은 반영한다). PAYLOAD 줄을 찾지 못하면 아무것도 건드리지 않는다.
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { webcrypto } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const { subtle } = webcrypto;
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const DATA_SLOT = '%%DATA_JSON%%';
export const PAYLOAD_SLOT = '%%PAYLOAD_JSON%%';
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
  // 출처는 3개(본점·커머스·영업) 또는 4개(+해외영업, 2026-12-22). 세 배열의 길이는 같아야 한다.
  const nSrc = data.sources.length;
  if (![3, 4].includes(nSrc) || data.srcLabel.length !== nSrc || data.coverage.length !== nSrc) throw new ResealError('출처는 3개 또는 4개(sources·srcLabel·coverage 길이 같음)여야 합니다');
  if (data.channelSource.length !== data.channels.length) throw new ResealError('channels 와 channelSource 의 길이가 다릅니다');
  return { json: m[1], data };
}

// 잠금 화면(PAYLOAD 한 줄 밖의 전부)을 템플릿으로 되돌린다. PAYLOAD 는 풀지 않고 글자 그대로 옮긴다.
export function restoreLock({ sealed, lockTemplate }) {
  slotOnce(lockTemplate, PAYLOAD_SLOT, '잠금 화면 템플릿');
  const { json } = readPayload(sealed);
  if (sealed.split(json).length !== 2) throw new ResealError('PAYLOAD 가 파일에 두 번 이상 있습니다');
  const output = lockTemplate.replace(PAYLOAD_SLOT, () => json);
  let back;
  try { back = readPayload(output).json; } catch { throw new ResealError(`잠금 화면 템플릿의 "const PAYLOAD = ${PAYLOAD_SLOT};" 줄이 형식에 맞지 않습니다`); }
  if (back !== json || output.split(json).length !== 2) throw new ResealError('잠금 화면 템플릿에 끼운 PAYLOAD 가 원문과 다릅니다');
  return { changed: output !== sealed, output };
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
  const original = readFileSync(target, 'utf8');
  let current = original;
  const done = { lock: false, body: false, asOf: '' };

  // 여기까지 된 것만 반영하고 끝낸다. 본문에서 멈춰도 되돌린 잠금 화면은 남긴다.
  const finish = (code) => {
    const changed = current !== original;
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed && !check}\nlock_restored=${done.lock}\nbody_resealed=${done.body}\nas_of=${done.asOf}\n`);
    }
    if (!changed) console.log('바꿀 것이 없습니다.');
    else if (check) console.log('--check: 바꿀 것이 있습니다(파일은 그대로 둠).');
    else {
      writeFileSync(target, current);
      console.log(`반영했습니다: ${path.relative(process.cwd(), target)} (${Buffer.byteLength(current).toLocaleString('en-US')}바이트)`);
    }
    process.exit(code === 0 && changed && check ? 3 : code);
  };

  try {
    const lock = restoreLock({ sealed: current, lockTemplate: readFileSync(path.join(HERE, 'lock.html'), 'utf8') });
    current = lock.output;
    done.lock = lock.changed;
    console.log(`잠금 화면: ${lock.changed ? '원본(sales-tools/lock.html)과 다름 → 되돌림' : '원본과 같음'}`);

    if (!password) {
      console.error('::error::SALES_PASSWORD 가 비어 있어 본문 디자인은 확인하지 못했습니다. 저장소 Settings → Secrets and variables → Actions → Repository secrets 에 등록하세요.');
      finish(2);
    }
    const body = await reseal({
      sealed: current,
      dashboardTemplate: readFileSync(path.join(HERE, 'web_dashboard_app.html'), 'utf8'),
      password,
    });
    current = body.output;
    done.body = body.changed;
    done.asOf = body.info.asOf;
    console.log(`자료 기준 ${body.info.asOf} · 출처별 마지막 날 ${body.info.coverage.join(' / ')} · ${body.info.dailyRows.toLocaleString('en-US')}행`);
    console.log(`본문 템플릿: ${body.changed ? '옛 버전 → 교체' : '이미 현재 버전'}`);
    finish(0);
  } catch (e) {
    if (!(e instanceof ResealError)) throw e;
    console.error(`::error::${e.message}`);
    finish(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
