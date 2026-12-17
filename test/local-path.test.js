'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { resolveRef, isLocalRef } = require('../renderer/local-path.js');

const BASE = 'C:\\docs\\proj';

test('문서 폴더 안의 상대 경로는 그대로 편다', () => {
  assert.equal(resolveRef('img/a.png', BASE), 'C:\\docs\\proj\\img\\a.png');
  assert.equal(resolveRef('./a.png', BASE), 'C:\\docs\\proj\\a.png');
  assert.equal(resolveRef('img/../b.png', BASE), 'C:\\docs\\proj\\b.png');
  assert.equal(resolveRef('img%20dir/%ED%95%9C.png', BASE), 'C:\\docs\\proj\\img dir\\한.png');
  assert.equal(resolveRef('a.png#frag', BASE), 'C:\\docs\\proj\\a.png');
  // 예전처럼 / 하나로 시작하면 문서 폴더 기준으로 본다
  assert.equal(resolveRef('/img/a.png', BASE), 'C:\\docs\\proj\\img\\a.png');
});

test('UNC·원격 경로는 받지 않는다 (인코딩해도)', () => {
  for (const ref of [
    '\\\\attacker\\share\\x.png',
    '//attacker/share/x.png',
    '\\/attacker/x.png',
    '%5C%5Cattacker%5Cshare%5Cx.png',
    '%2F%2Fattacker/x.png',
  ]) {
    assert.equal(resolveRef(ref, BASE), null, ref);
    assert.equal(resolveRef(ref, BASE, { contain: false }), null, ref);
  }
});

test('절대 경로·드라이브·대체 데이터 스트림·URL 은 받지 않는다', () => {
  for (const ref of [
    'C:\\Windows\\win.ini',
    'C:/Windows/win.ini',
    'C%3A%5CWindows%5Cwin.ini',
    'file:///C:/Windows/win.ini',
    'a.txt:evil.exe',
    'https://example.com/a.png',
    'data:image/png;base64,AAAA',
    '#section',
    'a%00.png',
  ]) {
    assert.equal(resolveRef(ref, BASE), null, ref);
  }
});

test('이미지와 파일 링크는 문서 폴더 바깥으로 나가지 못한다', () => {
  assert.equal(resolveRef('../secret.png', BASE), null);
  assert.equal(resolveRef('img/../../secret.png', BASE), null);
  assert.equal(resolveRef('../../../../Windows/win.ini', BASE), null);
  assert.equal(resolveRef('%2E%2E%5Csecret.png', BASE), null);
  assert.equal(resolveRef('.', BASE), null);
});

test('다른 .md 로 가는 링크는 위 폴더를 가리킬 수 있지만 드라이브 뿌리는 넘지 못한다', () => {
  assert.equal(resolveRef('../README.md', BASE, { contain: false }), 'C:\\docs\\README.md');
  assert.equal(resolveRef('../../a.md', BASE, { contain: false }), 'C:\\a.md');
  assert.equal(resolveRef('../../../a.md', BASE, { contain: false }), null);
});

test('네트워크 폴더나 \\\\?\\ 접두가 붙은 문서 폴더에서도 같은 규칙을 쓴다', () => {
  assert.equal(resolveRef('a.png', '\\\\srv\\share\\docs'), '\\\\srv\\share\\docs\\a.png');
  assert.equal(resolveRef('../../x.md', '\\\\srv\\share\\docs', { contain: false }), null);
  assert.equal(resolveRef('a.png', '\\\\?\\C:\\docs'), '\\\\?\\C:\\docs\\a.png');
  assert.equal(resolveRef('../x.md', '\\\\?\\C:\\docs', { contain: false }), '\\\\?\\C:\\x.md');
  assert.equal(resolveRef('../../x.md', '\\\\?\\C:\\docs', { contain: false }), null);
});

test('문서 폴더를 모르면(도움말 미리보기 등) 아무것도 펴지 않는다', () => {
  assert.equal(resolveRef('a.png', ''), null);
  assert.equal(resolveRef('', BASE), null);
});

test('isLocalRef 는 지워야 할 로컬 주소만 고른다', () => {
  for (const ref of ['a.png', '../a.png', 'C:\\a.png', 'file:///C:/a.png', '\\\\srv\\x.png', '//srv/x.png']) {
    assert.equal(isLocalRef(ref), true, ref);
  }
  for (const ref of ['https://e.com/a.png', 'data:image/png;base64,AA', 'blob:xyz', '#top', '']) {
    assert.equal(isLocalRef(ref), false, ref);
  }
});
