/* ------------------------------------------------------------------ *
 * window.api — Electron preload.js 를 Tauri 위에서 그대로 재현한다.
 *
 * renderer.js 는 한 줄도 고치지 않는다. 그래서 여기서 노출하는 함수의
 * 이름·인자·반환 모양을 preload.js 와 정확히 같게 맞춘다.
 *
 * Electron 과 다른 점은 세 가지뿐이고, 모두 이 파일 안에서 흡수한다.
 *   1. node:path 가 없으므로 경로 조작을 직접 구현한다.
 *   2. 로컬 이미지는 file:// 대신 Tauri 의 asset 프로토콜로 바꾼다.
 *   3. 네이티브 3버튼 대화상자가 없으므로 HTML 모달로 만든다.
 * ------------------------------------------------------------------ */

import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';

import { marked } from 'marked';
import hljs from 'highlight.js';
import DOMPurify from 'dompurify';

import { resolveRef, isLocalRef } from './local-path.js';

marked.setOptions({ gfm: true, breaks: false, pedantic: false });

const MD_EXTS = new Set(['.md', '.markdown', '.mdown', '.mkd', '.mdtext', '.mdtxt']);

/* ----------------------------------------------------------- 경로 유틸
   node:path 대신 쓰는 최소 구현. 문서 안 상대 경로를 펴는 규칙은
   local-path.js 에 있다(남이 만든 문서의 UNC·절대 경로를 거른다). */

const SEP = /[\\/]/;

function basename(p) {
  const parts = String(p).split(SEP);
  return parts[parts.length - 1] || '';
}

function extname(p) {
  const base = basename(p);
  const i = base.lastIndexOf('.');
  return i <= 0 ? '' : base.slice(i);
}

/** 문서 이미지를 내주는 사용자 정의 프로토콜 (src-tauri/src/local_access.rs). */
const IMAGE_PROTOCOL = 'mdimg';

/** 제목 텍스트 -> 앵커 id (GitHub 규칙에 가깝게, 한글 유지) */
function slugify(text, used) {
  let base = text
    .toLowerCase()
    .trim()
    .replace(/[\s]+/g, '-')
    .replace(/[^\p{L}\p{N}\-_]/gu, '');
  if (!base) base = 'section';
  let slug = base;
  let n = 1;
  while (used.has(slug)) slug = `${base}-${n++}`;
  used.add(slug);
  return slug;
}

function highlight(codeEl) {
  const langClass = [...codeEl.classList].find((c) => c.startsWith('language-'));
  const lang = langClass ? langClass.slice(9).toLowerCase() : null;
  const source = codeEl.textContent;
  try {
    const result = lang && hljs.getLanguage(lang)
      ? hljs.highlight(source, { language: lang, ignoreIllegals: true })
      : hljs.highlightAuto(source);
    codeEl.innerHTML = result.value;         // hljs 출력은 이스케이프된 안전한 HTML
    codeEl.classList.add('hljs');
    if (result.language) codeEl.dataset.lang = result.language;
  } catch {
    codeEl.classList.add('hljs');
  }
}

/** 마크다운 -> { html, toc } */
function render(markdown, baseDir) {
  const rawHtml = marked.parse(markdown ?? '');
  const safeHtml = DOMPurify.sanitize(rawHtml, {
    ADD_ATTR: ['align', 'target', 'rel', 'id', 'start', 'colspan', 'rowspan'],
    ADD_TAGS: ['details', 'summary'],
    /* 문서가 data-md-path · data-file-path 같은 속성을 직접 써 넣으면 아래의
       경로 검사를 건너뛰고 renderer.js 의 링크 처리로 바로 간다. 필요한
       data-* 는 모두 sanitize 뒤에 우리가 붙이므로 문서의 것은 받지 않는다. */
    ALLOW_DATA_ATTR: false,
  });

  const doc = new DOMParser().parseFromString(`<div id="__root">${safeHtml}</div>`, 'text/html');
  const root = doc.getElementById('__root');

  root.querySelectorAll('pre > code').forEach(highlight);

  const toc = [];
  const used = new Set();
  root.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((h) => {
    const text = h.textContent.trim();
    const id = h.id || slugify(text, used);
    h.id = id;
    toc.push({ id, text, level: Number(h.tagName[1]) });
  });

  /* Electron 은 file:// 을 그대로 썼지만, WebView2 에서는 프로토콜을 거쳐야 한다.
     이미지는 문서 폴더 안의 상대 경로만 받는다. 메인 쪽 mdimg 프로토콜도
     열린 문서의 폴더 안인지 다시 확인하므로, 문서에 프로토콜 주소를 직접
     써 넣어도 바깥 파일은 나오지 않는다. */
  root.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src');
    const abs = resolveRef(src, baseDir, { contain: true });
    if (abs) img.setAttribute('src', convertFileSrc(abs, IMAGE_PROTOCOL));
    else if (isLocalRef(src)) img.removeAttribute('src');   // 문서 폴더 밖·UNC·절대 경로
    img.setAttribute('loading', 'lazy');
  });

  root.querySelectorAll('a[href]').forEach((a) => {
    const href = a.getAttribute('href');
    if (href.startsWith('#')) {
      let frag = href.slice(1);
      try { frag = decodeURIComponent(frag); } catch {}
      a.dataset.anchor = frag;
      return;
    }
    if (/^(https?|mailto):/i.test(href)) { a.dataset.external = href; return; }
    // 다른 .md 는 새 탭으로 연다 — ../ 로 위 폴더를 가리켜도 되지만 UNC·절대 경로는 안 된다
    const md = resolveRef(href, baseDir, { contain: false });
    if (md && MD_EXTS.has(extname(md).toLowerCase())) { a.dataset.mdPath = md; return; }
    // 그 밖의 파일은 문서 폴더 안에 있을 때만, 메인이 확인을 받은 뒤 연다
    const file = resolveRef(href, baseDir, { contain: true });
    if (file) {
      a.dataset.filePath = file;
      a.dataset.fileBase = baseDir;
    }
  });

  /* 할 일 목록은 읽기 화면에서 눌러 켤 수 있게 열어 둔다 (renderer.js 가
     원문의 그 줄을 고친다). marked 는 할 일 항목의 체크박스를 <li> 의 첫
     자식으로 낸다. 본문에 직접 써 넣은 체크박스는 원문의 어느 줄과 짝인지
     알 수 없으므로 예전처럼 잠가 둔다. */
  root.querySelectorAll('input[type="checkbox"]').forEach((el) => {
    const p = el.parentElement;
    if (p && p.tagName === 'LI' && p.firstElementChild === el) {
      el.removeAttribute('disabled');
      el.classList.add('task');
    } else {
      el.setAttribute('disabled', '');
    }
  });

  return { html: root.innerHTML, toc };
}

/* ------------------------------------------------------------- 모달
   Tauri 의 다이얼로그 플러그인은 버튼 두 개까지만 지원한다.
   저장 / 저장 안 함 / 취소 세 갈래가 필요하므로 직접 만든다.
   반환값은 Electron 판과 같게 0 / 1 / 2 이다. */

const MODAL_CSS = `
.mv-modal-back{position:fixed;inset:0;z-index:9999;display:flex;align-items:center;
  justify-content:center;background:rgba(0,0,0,.42)}
.mv-modal{min-width:340px;max-width:min(560px,88vw);padding:20px 22px 16px;border-radius:10px;
  background:var(--surface,#fff);color:var(--ink,#1a1a1a);
  box-shadow:0 18px 48px rgba(0,0,0,.34);font-family:var(--font-body,system-ui,sans-serif)}
.mv-modal h3{margin:0 0 8px;font-size:15px;font-weight:700}
.mv-modal p{margin:0 0 16px;font-size:13px;line-height:1.6;color:var(--ink-mid,#555);
  white-space:pre-wrap;word-break:break-word}
.mv-modal-row{display:flex;gap:8px;justify-content:flex-end}
.mv-modal button{padding:6px 14px;font:inherit;font-size:13px;border-radius:6px;cursor:pointer;
  border:1px solid var(--line,#d8d8d4);background:var(--paper,#fafafa);color:inherit}
.mv-modal button.primary{background:var(--accent,#3067d6);border-color:transparent;color:#fff}
.mv-modal button:focus-visible{outline:2px solid var(--accent,#3067d6);outline-offset:2px}
`;

let cssInjected = false;

function ensureCss() {
  if (cssInjected) return;
  cssInjected = true;
  const style = document.createElement('style');
  style.textContent = MODAL_CSS;
  document.head.appendChild(style);
}

/** 버튼 라벨 배열을 주면 눌린 인덱스를 돌려준다. cancelIndex 는 Esc 로 나갈 때 값. */
function modal({ title, detail, buttons, cancelIndex }) {
  ensureCss();
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'mv-modal-back';

    const box = document.createElement('div');
    box.className = 'mv-modal';
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');

    const h = document.createElement('h3');
    h.textContent = title;
    const p = document.createElement('p');
    p.textContent = detail || '';
    const row = document.createElement('div');
    row.className = 'mv-modal-row';

    const done = (index) => {
      document.removeEventListener('keydown', onKey, true);
      back.remove();
      resolve(index);
    };

    const onKey = (e) => {
      if (e.key === 'Escape' && cancelIndex != null) {
        e.preventDefault();
        e.stopPropagation();
        done(cancelIndex);
      }
    };

    buttons.forEach((label, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      if (i === 0) b.className = 'primary';
      b.addEventListener('click', () => done(i));
      row.appendChild(b);
    });

    box.append(h, p, row);
    back.appendChild(box);
    document.body.appendChild(back);
    document.addEventListener('keydown', onKey, true);
    row.querySelector('button')?.focus();
  });
}

/* ------------------------------------------------------------ 이벤트 */

const on = (name, cb) => { listen(name, (e) => cb(e.payload)); };

/** 렌더러가 동기적으로 읽어 가므로 마지막 상태를 들고 있는다. */
let lastUpdateState = { status: 'idle' };

/** app:close-requested 가 "모두 저장" 답을 받으면 부를 콜백. */
let saveAllQuitCb = null;

/* 이벤트 연결은 window.api 를 만든 뒤에 한다.
   여기서 예외가 나면 window.api 할당에 도달하지 못해 renderer.js 가
   통째로 죽는다. 실제로 진단하기 가장 어려운 실패 방식이다. */
function wireEvents() {
  listen('update:state', (e) => { lastUpdateState = e.payload; });

  // 메인이 알려주는 오류는 모달로 보여 준다 (Electron 의 showErrorBox 자리)
  listen('app:error', (e) => {
    const { title, detail } = e.payload || {};
    modal({ title: title || '오류', detail, buttons: ['확인'], cancelIndex: 0 });
  });

  /* 저장하지 않은 탭이 있는 채로 창을 닫으려 할 때.
     Electron 판의 win.on('close') 대화상자를 그대로 재현한다 —
     모두 저장 / 저장 안 함 / 취소. */
  listen('app:close-requested', async (e) => {
    const n = Number(e.payload) || 0;
    const answer = await modal({
      title: n === 1
        ? '저장하지 않은 문서가 1개 있습니다.'
        : `저장하지 않은 문서가 ${n}개 있습니다.`,
      detail: '저장하지 않으면 변경 내용이 사라집니다.',
      buttons: ['모두 저장', '저장 안 함', '취소'],
      cancelIndex: 2,
    });

    if (answer === 0) saveAllQuitCb?.();          // 저장이 끝나면 렌더러가 forceQuit 을 부른다
    else if (answer === 1) invoke('force_quit');  // 그냥 닫는다
    // 2 는 취소 — 아무것도 하지 않는다
  });

  // 도움말 → MD Viewer 정보
  listen('help:about', async () => {
    const version = await invoke('app_version');
    modal({
      title: `MD Viewer ${version}`,
      detail: 'Tauri · WebView2 기반',
      buttons: ['확인'],
      cancelIndex: 0,
    });
  });

  // 도움말 → .md 기본 앱으로 지정
  listen('app:set-default', () => { chooseDefaultApp(); });
  setTimeout(askDefaultAppOnce, DEFAULT_APP_ASK_DELAY);

  /* 파일 드롭.
     WebView2 는 OS 파일 드래그를 DOM 이벤트로 주지 않는다. Tauri 가 주는
     경로를 받아 처리하고, renderer.js 의 시각 효과 클래스만 맞춰 준다. */
  getCurrentWebview().onDragDropEvent((event) => {
    const { type } = event.payload;
    if (type === 'over') {
      document.body.classList.add('dragging');
      return;
    }
    if (type === 'leave') {
      document.body.classList.remove('dragging');
      return;
    }
    if (type === 'drop') {
      document.body.classList.remove('dragging');
      const paths = (event.payload.paths || [])
        .filter((p) => MD_EXTS.has(extname(p).toLowerCase()));
      if (paths.length) invoke('open_path', { paths });
    }
  });
}

/* ------------------------------------------------------- .md 기본 앱
   Windows 는 프로그램이 기본 앱을 스스로 바꾸지 못하게 한다. 그래서 메인은
   Windows 의 '연결 프로그램' 창을 띄워 줄 뿐이고, 고르는 것은 사용자다.
   (src-tauri/src/default_app.rs) */

/** 창이 뜨고 세션 복원 안내 같은 것들이 먼저 지나가게 둔다. */
const DEFAULT_APP_ASK_DELAY = 2500;

async function chooseDefaultApp() {
  const result = await invoke('set_default_app');
  const status = result?.status;

  if (status === 'default') {
    modal({
      title: '이제 .md 파일을 MD Viewer 로 엽니다.',
      detail: '탐색기에서 .md 파일을 더블클릭하면 바로 이 창에서 열립니다.',
      buttons: ['확인'],
      cancelIndex: 0,
    });
    return;
  }
  if (status === 'canceled') return;     // 사용자가 그냥 닫았다 — 더 묻지 않는다

  /* 다른 앱을 골랐거나, 창을 띄우지 못했거나, Windows 가 선택을 저장하지
     않았다. 설정 앱의 기본 앱 화면으로 가는 길을 알려 준다. */
  const answer = await modal({
    title: '아직 .md 파일의 기본 앱이 MD Viewer 가 아닙니다.',
    detail:
      (result?.message ? result.message + '\n\n' : '') +
      'Windows 설정 → 앱 → 기본 앱 → "파일 형식별 기본 앱 선택" 에서\n' +
      '.md 항목을 MD Viewer 로 바꿀 수 있습니다.',
    buttons: ['Windows 설정 열기', '닫기'],
    cancelIndex: 1,
  });
  if (answer === 0) invoke('open_default_apps_settings');
}

/** 시작할 때 한 번. 기본 앱이 아니고, 사용자가 그만 묻지 말라고 하지 않았을 때만. */
async function askDefaultAppOnce() {
  let state;
  try {
    state = await invoke('default_app_status');
  } catch {
    return;                              // 확인을 못 하면 묻지도 않는다
  }
  if (!state?.supported || state.isDefault || state.dev) return;

  const settings = await invoke('get_settings').catch(() => ({}));
  if (settings?.defaultAppAsk === 'never') return;

  const answer = await modal({
    title: '.md 파일을 MD Viewer 로 열까요?',
    detail:
      '지금은 .md 파일을 더블클릭하면 다른 앱이 열립니다.\n' +
      '도움말 메뉴의 ".md 기본 앱으로 지정" 에서 언제든 바꿀 수 있습니다.',
    buttons: ['기본 앱으로 지정', '나중에', '다시 묻지 않기'],
    cancelIndex: 1,
  });
  if (answer === 0) chooseDefaultApp();
  else if (answer === 2) invoke('set_settings', { patch: { defaultAppAsk: 'never' } });
}

/* --------------------------------------------------------------- API */

const tauriApi = {
  render,
  ready: () => invoke('ready'),

  /* ---- 파일 ---- */
  pickFiles: () => invoke('pick_files'),
  openPath: (p) => invoke('open_path', { paths: p }),
  readFile: (p) => invoke('read_file', { path: p }),
  saveFile: (path, text) => invoke('save_file', { path: path || null, text }),
  saveFileAs: (text, name) => invoke('save_file_as', { text, name: name || null }),
  setWatchList: (paths) => invoke('set_watch_list', { paths: (paths || []).filter(Boolean) }),
  /** 파일 메뉴의 '최근 문서' 를 다시 만든다. 목록의 주인은 렌더러다. */
  setRecent: (paths) => invoke('set_recent', { paths: (paths || []).filter(Boolean) }),

  /** 0 저장 / 1 저장 안 함 / 2 취소 — Electron 판과 같은 계약 */
  confirmClose: (name) => modal({
    title: `${name} 의 변경 내용을 저장할까요?`,
    detail: '저장하지 않으면 지금까지의 수정이 사라집니다.',
    buttons: ['저장', '저장 안 함', '취소'],
    cancelIndex: 2,
  }),

  /* ---- 상태 보고 ---- */
  reportState: (state) => invoke('report_state', {
    name: state?.name ?? '제목 없음',
    dirty: !!state?.dirty,
    dirtyCount: state?.dirtyCount ?? 0,
  }),
  forceQuit: () => invoke('force_quit'),

  /* ---- 창 ----
     단축키는 렌더러가 받으므로(메뉴 액셀러레이터는 WebView2 를 뚫지 못한다)
     창을 만지는 두 가지도 렌더러가 부를 수 있어야 한다. */
  toggleDevtools: () => invoke('toggle_devtools'),
  toggleFullscreen: () => invoke('toggle_fullscreen'),

  /* ---- 바깥으로 ---- */
  openExternal: (url) => invoke('open_external', { url }),
  /** base 는 링크가 있던 문서의 폴더. 메인이 그 폴더 안인지, 여는 형식이
      안전한지 확인하고 사용자에게 한 번 더 묻는다. */
  openLocal: (p, base) => invoke('open_local', { path: p, base: base || '' }),
  reveal: (p) => invoke('reveal', { path: p || '' }),

  /* ---- 업데이트 ---- */
  appVersion: () => invoke('app_version'),
  updateState: async () => lastUpdateState,
  checkUpdate: () => invoke('check_update'),
  downloadUpdate: () => invoke('download_update'),
  installUpdate: () => invoke('install_update'),
  onUpdateState: (cb) => on('update:state', cb),

  /* ---- 설정 ---- */
  getSettings: () => invoke('get_settings'),
  setSettings: (patch) => invoke('set_settings', { patch }),
  systemPrefersDark: async () =>
    window.matchMedia('(prefers-color-scheme: dark)').matches,

  /* ---- 드롭된 File 객체의 경로 ----
     WebView2 는 경로를 주지 않는다. 위의 onDragDropEvent 가 이미 처리하므로
     여기서는 null 을 돌려 renderer.js 의 중복 처리를 막는다. */
  pathForFile: () => null,

  /* ---- 메인에서 오는 신호 ---- */
  onOpen: (cb) => on('tab:open', cb),
  onFileChanged: (cb) => on('file:changed', cb),

  /* 렌더러는 "모두 저장하고 끝내라"는 신호만 받는다. 그 앞의 세 갈래
     질문은 아래 app:close-requested 처리기가 대신 한다. */
  onSaveAllQuit: (cb) => { saveAllQuitCb = cb; },
  onZoom: (cb) => on('view:zoom', cb),
  onToggleToc: (cb) => on('view:toggle-toc', () => cb()),
  onToggleTheme: (cb) => on('view:toggle-theme', () => cb()),
  onMode: (cb) => on('view:mode', cb),

  onCommand: (cb) => {
    const names = [
      'doc:new', 'doc:save', 'doc:save-as', 'doc:save-all', 'doc:reload', 'doc:reveal',
      'doc:export-pdf',
      'tab:close', 'tab:close-others', 'tab:next', 'tab:prev',
      'edit:undo', 'edit:redo', 'edit:find', 'edit:bold', 'edit:italic', 'edit:link',
      'help:syntax', 'help:keys',
    ];
    for (const name of names) listen(name, () => cb(name));
  },
};

/** 화면 위에 진단 상자를 띄운다. 콘솔을 열지 않아도 보이게. */
function notice(text, tone = 'error') {
  const paint = () => {
    const box = document.createElement('pre');
    box.style.cssText =
      'position:fixed;inset:12px;z-index:99999;overflow:auto;padding:14px;' +
      (tone === 'error'
        ? 'background:#2a0f12;color:#ffd9dd;border:1px solid #7a2530;'
        : 'background:#12212a;color:#d5ecff;border:1px solid #25566f;') +
      'font:12px/1.5 monospace;border-radius:8px;white-space:pre-wrap';
    box.textContent = text;
    document.body.appendChild(box);
  };
  if (document.body) paint();
  else document.addEventListener('DOMContentLoaded', paint);
}

/* 어느 런타임에서 열렸는지 가린다.

   - Electron: preload.js 가 이미 window.api 를 만들어 두었다. 게다가
     contextBridge 가 만든 그 속성은 non-configurable 이라 덮어쓰면
     예외가 난다. 손대지 않고 비켜선다.
   - Tauri: 아래에서 window.api 를 만든다.
   - 둘 다 아님(브라우저로 index.html 을 직접 연 경우 등): 안내만 띄운다.
     예전에는 여기서 getCurrentWebview() 가 undefined 를 읽어
     'Cannot read properties of undefined (reading metadata)' 로 죽었다. */

const hasElectronApi = typeof window.api?.render === 'function';
const hasTauri = !!window.__TAURI_INTERNALS__;

if (hasElectronApi) {
  // Electron 판으로 실행 중이다. preload 가 다 해 두었다.
} else if (!hasTauri) {
  notice(
    'MD Viewer 를 브라우저나 다른 런타임에서 열었습니다.\n\n' +
    '이 화면은 Tauri 앱 안에서만 동작합니다.\n' +
    '설치본을 실행하거나, 개발 중이라면 다음을 쓰세요:\n\n' +
    '  npm run tauri:dev      (Tauri 판 — Rust 툴체인 필요)\n' +
    '  npm run dev            (Electron 판 — main 브랜치)',
    'info',
  );
} else {
  window.api = tauriApi;
  try {
    wireEvents();
  } catch (err) {
    notice('api 초기화에 실패했습니다.\n\n' + (err?.stack || String(err)));
  }
}
