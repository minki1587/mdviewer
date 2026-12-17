'use strict';

/*
 * 문서 안의 상대 경로(이미지 src, 링크 href)를 실제 파일 경로로 펴는 규칙.
 *
 * 문서는 남이 만든 것일 수 있다. 그래서 문서가 가리키는 경로를 곧이곧대로
 * 믿지 않는다.
 *   - \\server\share 같은 UNC·원격 경로는 받지 않는다. 이미지 하나만 걸어도
 *     Windows 가 그 서버에 로그인 정보(NTLM)를 보낸다.
 *   - C:\... 같은 절대 경로, 드라이브 문자, 대체 데이터 스트림(a.txt:x)을
 *     받지 않는다.
 *   - 이미지와 일반 파일 링크는 문서 폴더 바깥으로 나가지 못한다(contain).
 *     다른 .md 문서로 가는 링크만 ../ 로 위 폴더를 가리킬 수 있다.
 *
 * api-entry.js 가 esbuild 로 묶어 쓰고, test/local-path.test.js 가 직접 시험한다.
 */

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const SEP = /[\\/]/;

/** 문서 폴더 경로의 뿌리(드라이브·UNC 서버/공유) 가 몇 조각인지. */
function rootLength(baseDir) {
  const s = String(baseDir);
  if (/^[\\/]{2}\?[\\/]UNC[\\/]/i.test(s)) return 4;   // \\?\UNC\server\share
  if (/^[\\/]{2}\?[\\/]/.test(s)) return 2;            // \\?\C:
  if (/^[\\/]{2}/.test(s)) return 2;                   // \\server\share
  if (/^[a-z]:/i.test(s)) return 1;                    // C:
  return 0;                                            // 상대 경로나 / 로 시작하는 경로
}

/**
 * 문서 폴더(baseDir) 기준으로 ref 를 편다. 받을 수 없는 경로면 null.
 *
 * @param {string} ref       문서에 적힌 src / href (URL 인코딩 그대로)
 * @param {string} baseDir   문서가 있는 폴더
 * @param {{contain?: boolean}} [opts]  contain 이 참이면 문서 폴더 바깥은 null
 */
function resolveRef(ref, baseDir, { contain = true } = {}) {
  if (!ref || !baseDir) return null;
  const raw = String(ref);
  // http:, mailto:, data:, #앵커, //호스트 — 로컬 파일이 아니다
  if (SCHEME.test(raw) || raw.startsWith('#') || /^[\\/]{2}/.test(raw)) return null;

  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch {}
  const [clean] = decoded.split('#');
  if (!clean) return null;

  // 인코딩을 풀고 나서 다시 본다 (%5C%5Cserver, C%3A%5C 등)
  if (/^[\\/]{2}/.test(clean)) return null;     // UNC·원격
  if (clean.includes(':')) return null;         // 드라이브 문자, 대체 데이터 스트림
  if (clean.includes('\0')) return null;

  const base = String(baseDir).split(SEP).filter((s) => s && s !== '.');
  const rootLen = rootLength(baseDir);
  if (base.length < rootLen) return null;

  const out = base.slice();
  let depth = 0;                                // 문서 폴더 아래로 몇 단계 내려왔는지
  for (const seg of clean.split(SEP)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (depth > 0) { depth--; out.pop(); continue; }
      if (contain || out.length <= rootLen) return null;
      out.pop();
      continue;
    }
    out.push(seg);
    depth++;
  }
  if (depth === 0) return null;                 // 폴더 자신이나 그 위를 가리킨다

  const unc = /^[\\/]{2}/.test(String(baseDir));
  return (unc ? '\\\\' : '') + out.join('\\');
}

/**
 * 로컬 파일을 가리키는 주소처럼 보이면 참. resolveRef 가 거른 이미지의 src 를
 * 지울지 정할 때 쓴다. http:, data:, blob:, #앵커 는 로컬이 아니다.
 * file:, C:\..., //host, \\server 는 로컬(또는 그렇게 해석될 수 있는) 주소다.
 */
function isLocalRef(ref) {
  if (!ref) return false;
  const s = String(ref);
  if (/^[\\/]{2}/.test(s)) return true;
  if (/^[a-z]:/i.test(s) || /^file:/i.test(s)) return true;
  return !SCHEME.test(s) && !s.startsWith('#');
}

module.exports = { resolveRef, isLocalRef };
