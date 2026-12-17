'use strict';

/*
 * api-entry.js 의 render() 를 실제로 돌려 본다. Tauri API 는 가짜로 바꿔 끼워
 * esbuild 로 묶고 jsdom 안에서 실행한다.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const esbuild = require('esbuild');
const { JSDOM } = require('jsdom');

const STUB = `
export const invoke = async () => null;
export const convertFileSrc = (p, proto = 'asset') =>
  'http://' + proto + '.localhost/' + encodeURIComponent(p);
export const listen = () => {};
export const getCurrentWebview = () => ({ onDragDropEvent() {} });
`;

async function loadRender() {
  const out = await esbuild.build({
    entryPoints: [path.join(__dirname, '..', 'renderer', 'api-entry.js')],
    bundle: true,
    write: false,
    format: 'iife',
    logLevel: 'silent',
    plugins: [{
      name: 'tauri-stub',
      setup(build) {
        build.onResolve({ filter: /^@tauri-apps\/api/ }, () => ({ path: 'stub', namespace: 'stub' }));
        build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: STUB, loader: 'js' }));
      },
    }],
  });
  const dom = new JSDOM('<!doctype html><body></body>', { runScripts: 'outside-only' });
  dom.window.__TAURI_INTERNALS__ = {};
  dom.window.eval(out.outputFiles[0].text);
  return (md, base) => {
    const { html } = dom.window.api.render(md, base);
    return new JSDOM(html).window.document;
  };
}

let render;
test.before(async () => { render = await loadRender(); });
const BASE = 'C:\\docs\\proj';

test('문서 폴더 안 이미지만 mdimg 주소로 바꾸고 나머지 로컬 경로는 지운다', () => {
  const doc = render([
    '![ok](img/a.png) ![up](../secret.png)',
    '<img alt="unc" src="%5C%5Cattacker%5Cx.png"> <img alt="file" src="file:///C:/x.png">',
    '<img alt="web" src="https://example.com/a.png">',
  ].join('\n\n'), BASE);
  const src = Object.fromEntries([...doc.querySelectorAll('img')].map((i) => [i.alt, i.getAttribute('src')]));

  assert.equal(src.ok, 'http://mdimg.localhost/' + encodeURIComponent('C:\\docs\\proj\\img\\a.png'));
  assert.equal(src.up, null);
  assert.equal(src.unc, null);
  assert.equal(src.file, null);
  assert.equal(src.web, 'https://example.com/a.png');
});

test('링크는 .md 는 탭으로, 폴더 안 파일은 문서 폴더와 함께 넘긴다', () => {
  const doc = render('[a](other.md) [b](../README.md) [c](doc.pdf) [d](../../x.pdf)', BASE);
  const [a, b, c, d] = doc.querySelectorAll('a');
  assert.equal(a.dataset.mdPath, 'C:\\docs\\proj\\other.md');
  assert.equal(b.dataset.mdPath, 'C:\\docs\\README.md');
  assert.equal(c.dataset.filePath, 'C:\\docs\\proj\\doc.pdf');
  assert.equal(c.dataset.fileBase, BASE);
  assert.deepEqual({ ...d.dataset }, {});
});

test('문서가 직접 써 넣은 data-* 링크 속성은 버린다', () => {
  const doc = render([
    '<a data-md-path="\\\\attacker\\share\\x.md">md</a>',
    '<a href="https://example.com" data-file-path="C:\\Windows\\notepad.exe" data-file-base="C:\\Windows">file</a>',
    '<a data-external="https://evil.example" data-anchor="x">ext</a>',
    '<a href="%5C%5Cattacker%5Cx.md" data-md-path="\\\\attacker\\x.md">unc</a>',
  ].join('\n\n'), BASE);
  const links = [...doc.querySelectorAll('a')];
  assert.equal(links.length, 4);

  assert.deepEqual({ ...links[0].dataset }, {});
  assert.deepEqual({ ...links[1].dataset }, { external: 'https://example.com' });
  assert.deepEqual({ ...links[2].dataset }, {});
  assert.deepEqual({ ...links[3].dataset }, {});
});
