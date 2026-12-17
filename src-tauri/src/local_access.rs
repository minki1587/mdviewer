// 문서가 가리키는 로컬 파일에 대한 접근 규칙
//
// 문서는 남이 만든 것일 수 있다. 예전에는 asset 프로토콜의 범위가 "**" 라
// 문서에 이미지 하나만 걸어도 디스크의 아무 파일이나 읽혔고, \\server\share
// 같은 UNC 경로를 걸면 Windows 가 그 서버에 로그인 정보(NTLM)를 보냈다.
// 링크도 open_local 이 경로를 그대로 기본 프로그램에 넘겨 .exe 나 스크립트가
// 실행될 수 있었다.
//
// 이제는 이렇게 한다.
//   - 사용자가 실제로 연 문서의 폴더만 기억한다(DocDirs).
//   - 이미지는 asset 프로토콜 대신 mdimg 프로토콜로 내준다. 요청 경로가
//     기억한 폴더 안인지 글자만으로 먼저 확인하고, 그 전에는 디스크나
//     네트워크를 건드리지 않는다. 바로가기·정션으로 빠져나가지 못하게
//     실제 경로로 한 번 더 확인한다.
//   - 문서 링크로 여는 파일은 링크가 있던 문서의 폴더 안, 안전한 형식일 때만,
//     사용자에게 물어본 뒤 연다.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tauri::http::{header, Request, Response, StatusCode};

/// mdimg 프로토콜로 내줄 수 있는 이미지 형식과 MIME.
const IMAGE_TYPES: [(&str, &str); 11] = [
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("avif", "image/avif"),
    ("bmp", "image/bmp"),
    ("ico", "image/x-icon"),
    ("svg", "image/svg+xml"),
    ("tif", "image/tiff"),
    ("tiff", "image/tiff"),
];

/// 문서 링크로 기본 프로그램에 넘겨도 되는 형식. 실행 파일·스크립트·바로가기,
/// 그리고 브라우저가 스크립트를 돌릴 수 있는 html·svg·xml 은 넣지 않는다.
const OPEN_EXTS: [&str; 29] = [
    // 문서
    "pdf", "txt", "log", "csv", "tsv", "json",
    "docx", "xlsx", "pptx", "odt", "ods", "odp", "hwp", "hwpx",
    // 이미지
    "png", "jpg", "jpeg", "gif", "webp", "avif", "bmp",
    // 소리·영상
    "mp3", "wav", "ogg", "flac", "m4a", "mp4", "webm", "mov",
];

/* ------------------------------------------------------------------ *
 * 경로 열쇠 — 디스크를 건드리지 않고 경로를 비교한다
 * ------------------------------------------------------------------ */

/// 비교용으로 정리한 경로. parts[0] 은 뿌리("c:" 또는 "\\server\share").
/// Windows 처럼 대소문자를 가리지 않고, 조각 끝의 점·공백을 무시한다.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PathKey {
    parts: Vec<String>,
}

impl PathKey {
    /// dir 보다 깊은 곳(dir 자신은 아님)에 있으면 참.
    pub fn is_inside(&self, dir: &PathKey) -> bool {
        self.parts.len() > dir.parts.len() && self.parts[..dir.parts.len()] == dir.parts[..]
    }
}

fn strip_prefix_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    if s.len() >= prefix.len() && s.is_char_boundary(prefix.len())
        && s[..prefix.len()].eq_ignore_ascii_case(prefix)
    {
        Some(&s[prefix.len()..])
    } else {
        None
    }
}

/// 경로 문자열을 PathKey 로. 형식이 이상하면(상대 경로, 장치 경로, ..,
/// 대체 데이터 스트림, 와일드카드 등) None.
pub fn path_key(raw: &str) -> Option<PathKey> {
    if raw.chars().any(|c| c == '\0' || c.is_control()) {
        return None;
    }
    let s = raw.replace('/', "\\");

    let (root, rest) = if let Some(r) = strip_prefix_ci(&s, r"\\?\UNC\") {
        unc_root(r)?
    } else if let Some(r) = s.strip_prefix(r"\\?\") {
        drive_root(r)?
    } else if let Some(r) = s.strip_prefix(r"\\") {
        unc_root(r)?
    } else {
        drive_root(&s)?
    };

    let mut parts = vec![root];
    for seg in rest.split('\\') {
        if seg.is_empty() {
            continue;
        }
        if seg == "." || seg == ".." {
            return None;
        }
        if seg.chars().any(|c| matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|')) {
            return None;
        }
        // Windows 는 이름 끝의 점과 공백을 버린다 ("a.txt." == "a.txt")
        let trimmed = seg.trim_end_matches(['.', ' ']);
        if trimmed.is_empty() {
            return None;
        }
        parts.push(trimmed.to_lowercase());
    }
    Some(PathKey { parts })
}

/// "C:\rest" -> ("c:", "\rest")
fn drive_root(s: &str) -> Option<(String, &str)> {
    let b = s.as_bytes();
    if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
        let rest = &s[2..];
        if rest.is_empty() || rest.starts_with('\\') {
            return Some((s[..2].to_ascii_lowercase(), rest));
        }
    }
    None
}

/// "server\share\rest" -> ("\\server\share", "\rest")
fn unc_root(s: &str) -> Option<(String, &str)> {
    let mut it = s.splitn(3, '\\');
    let server = it.next().filter(|x| !x.is_empty())?;
    let share = it.next().filter(|x| !x.is_empty())?;
    let rest = it.next().unwrap_or("");
    // \\.\ 와 \\?\ 는 장치 경로다
    if server == "." || server == "?" {
        return None;
    }
    let bad = |x: &str| x == "." || x == ".." || x.contains([':', '*', '?', '"', '<', '>', '|']);
    if bad(server) || bad(share) {
        return None;
    }
    Some((format!(r"\\{}\{}", server, share).to_lowercase(), rest))
}

/// canonicalize 가 붙이는 \\?\ 를 떼어 사람과 셸이 읽는 모양으로 돌린다.
pub fn display_path(p: &Path) -> String {
    let s = p.to_string_lossy();
    if let Some(r) = strip_prefix_ci(&s, r"\\?\UNC\") {
        format!(r"\\{}", r)
    } else if let Some(r) = s.strip_prefix(r"\\?\") {
        r.to_string()
    } else {
        s.to_string()
    }
}

fn ext_of(p: &Path) -> String {
    p.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default()
}

/// path 가 dirs 중 하나의 안에 있는 실제 파일·폴더면 그 정규 경로를 준다.
/// 글자만으로 먼저 거르므로, 허락하지 않은 곳(특히 원격 서버)에는
/// 파일 시스템 요청이 나가지 않는다.
pub fn resolve_inside(path: &str, dirs: &[PathKey]) -> Result<PathBuf, String> {
    let key = path_key(path).ok_or_else(|| "경로 형식을 받을 수 없습니다.".to_string())?;
    if !dirs.iter().any(|d| key.is_inside(d)) {
        return Err("문서가 있는 폴더 바깥의 파일입니다.".into());
    }
    let real = fs::canonicalize(path).map_err(|_| "파일을 찾을 수 없습니다.".to_string())?;
    let real_key = path_key(&real.to_string_lossy())
        .ok_or_else(|| "경로 형식을 받을 수 없습니다.".to_string())?;
    if !dirs.iter().any(|d| real_key.is_inside(d)) {
        return Err("바로가기나 연결 지점을 따라가면 문서 폴더 바깥입니다.".into());
    }
    Ok(real)
}

/* ------------------------------------------------------------------ *
 * 사용자가 연 문서의 폴더
 * ------------------------------------------------------------------ */

#[derive(Default)]
pub struct DocDirs {
    dirs: Mutex<Vec<PathKey>>,
}

impl DocDirs {
    /// 문서를 열거나 저장할 때 부른다. 그 문서의 폴더(와 실제 경로)를 기억한다.
    pub fn remember_doc(&self, doc_path: &str) {
        let Some(parent) = Path::new(doc_path).parent() else { return };
        let mut keys = Vec::new();
        if let Some(k) = path_key(&parent.to_string_lossy()) {
            keys.push(k);
        }
        // 사용자가 직접 연 문서의 폴더이므로 실제 경로를 확인해도 된다
        if let Ok(real) = fs::canonicalize(parent) {
            if let Some(k) = path_key(&real.to_string_lossy()) {
                keys.push(k);
            }
        }
        let mut dirs = self.dirs.lock().unwrap();
        for k in keys {
            if !dirs.contains(&k) {
                dirs.push(k);
            }
        }
    }

    fn snapshot(&self) -> Vec<PathKey> {
        self.dirs.lock().unwrap().clone()
    }

    fn knows(&self, key: &PathKey) -> bool {
        self.dirs.lock().unwrap().contains(key)
    }
}

/* ------------------------------------------------------------------ *
 * mdimg 프로토콜 — 문서 이미지
 * ------------------------------------------------------------------ */

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = s.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn refuse(status: StatusCode) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain")
        .body(Vec::new())
        .unwrap()
}

/// 요청 경로가 열린 문서 폴더 안의 이미지 파일이면 그 경로를 준다.
fn image_path(uri_path: &str, dirs: &[PathKey]) -> Result<(PathBuf, &'static str), StatusCode> {
    let encoded = uri_path.strip_prefix('/').unwrap_or(uri_path);
    let path = percent_decode(encoded).ok_or(StatusCode::BAD_REQUEST)?;
    let real = resolve_inside(&path, dirs).map_err(|_| StatusCode::FORBIDDEN)?;
    let ext = ext_of(&real);
    let mime = IMAGE_TYPES
        .iter()
        .find(|(e, _)| *e == ext)
        .map(|(_, m)| *m)
        .ok_or(StatusCode::FORBIDDEN)?;
    if !real.is_file() {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok((real, mime))
}

pub fn serve_image(dirs: &DocDirs, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let (path, mime) = match image_path(request.uri().path(), &dirs.snapshot()) {
        Ok(v) => v,
        Err(status) => return refuse(status),
    };
    match fs::read(&path) {
        Ok(bytes) => Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, mime)
            .header("X-Content-Type-Options", "nosniff")
            // SVG 를 주소창으로 직접 열어도 스크립트가 돌지 않게
            .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
            .header(header::CACHE_CONTROL, "no-cache")
            .body(bytes)
            .unwrap(),
        Err(_) => refuse(StatusCode::NOT_FOUND),
    }
}

/* ------------------------------------------------------------------ *
 * 문서 링크로 파일 열기
 * ------------------------------------------------------------------ */

/// 링크로 열어도 되는지 확인하고, 연다면 넘길 실제 경로를 준다.
/// base 는 링크가 있던 문서의 폴더이고, 사용자가 연 문서의 폴더여야 한다.
pub fn check_open(dirs: &DocDirs, path: &str, base: &str) -> Result<PathBuf, String> {
    let base_key = path_key(base)
        .filter(|k| dirs.knows(k))
        .ok_or_else(|| "링크가 있던 문서의 폴더를 확인할 수 없습니다.".to_string())?;

    let mut allowed = vec![base_key];
    if let Ok(real) = fs::canonicalize(base) {
        if let Some(k) = path_key(&real.to_string_lossy()) {
            allowed.push(k);
        }
    }

    let real = resolve_inside(path, &allowed)?;
    if real.is_dir() {
        return Ok(real);
    }
    let ext = ext_of(&real);
    if OPEN_EXTS.contains(&ext.as_str()) {
        Ok(real)
    } else if ext.is_empty() {
        Err("확장자가 없는 파일은 문서 링크로 열지 않습니다.".into())
    } else {
        Err(format!("보안을 위해 .{} 파일은 문서 링크로 열지 않습니다.", ext))
    }
}

/* ------------------------------------------------------------------ *
 * 시험
 * ------------------------------------------------------------------ */

#[cfg(test)]
mod tests {
    use super::*;

    fn key(s: &str) -> PathKey {
        path_key(s).unwrap_or_else(|| panic!("열쇠를 못 만듦: {s}"))
    }

    #[test]
    fn 같은_경로의_여러_표기를_같게_본다() {
        assert_eq!(key(r"C:\Docs\a.png"), key(r"c:/docs/A.PNG"));
        assert_eq!(key(r"\\?\C:\Docs\a.png"), key(r"C:\Docs\a.png"));
        assert_eq!(key(r"\\?\UNC\srv\share\a.png"), key(r"\\srv\share\a.png"));
        assert_eq!(key(r"C:\Docs\a.png."), key(r"C:\Docs\a.png"));
        assert_eq!(key(r"C:\Docs\\a.png"), key(r"C:\Docs\a.png"));
    }

    #[test]
    fn 이상한_경로는_받지_않는다() {
        for bad in [
            r"docs\a.png",            // 상대 경로
            r"\docs\a.png",           // 드라이브 없음
            r"C:docs\a.png",          // 드라이브 상대
            r"C:\docs\..\a.png",      // ..
            r"C:\docs\.\a.png",
            r"C:\docs\a.txt:evil",    // 대체 데이터 스트림
            r"C:\docs\*.png",
            r"\\.\PhysicalDrive0",    // 장치 경로
            r"\\?\GLOBALROOT\x",
            r"\\server",              // 공유 이름 없음
            "C:\\docs\\a\0.png",
        ] {
            assert!(path_key(bad).is_none(), "받으면 안 됨: {bad:?}");
        }
    }

    #[test]
    fn 폴더_안쪽만_안으로_본다() {
        let dir = key(r"C:\Docs");
        assert!(key(r"C:\Docs\a.png").is_inside(&dir));
        assert!(key(r"C:\docs\img\a.png").is_inside(&dir));
        assert!(!key(r"C:\Docs").is_inside(&dir));
        assert!(!key(r"C:\Docs2\a.png").is_inside(&dir));
        assert!(!key(r"C:\a.png").is_inside(&dir));
        assert!(!key(r"D:\Docs\a.png").is_inside(&dir));
        assert!(!key(r"\\attacker\share\a.png").is_inside(&dir));
    }

    #[test]
    fn 허락하지_않은_원격_경로는_디스크를_건드리기_전에_거른다() {
        let dirs = [key(r"C:\Docs")];
        // 존재 여부를 알 수 없는 서버여도 글자만으로 거절된다
        let err = resolve_inside(r"\\attacker.invalid\share\x.png", &dirs).unwrap_err();
        assert!(err.contains("바깥"));
        assert!(resolve_inside(r"C:\Windows\win.ini", &dirs).is_err());
    }

    #[test]
    fn 이미지_요청은_문서_폴더_안의_이미지만_내준다() {
        let tmp = std::env::temp_dir().join(format!("mdviewer-test-{}", std::process::id()));
        let docs = tmp.join("docs");
        fs::create_dir_all(docs.join("img")).unwrap();
        fs::write(docs.join("img").join("a.png"), b"png").unwrap();
        fs::write(docs.join("note.txt"), b"txt").unwrap();
        fs::write(tmp.join("secret.png"), b"png").unwrap();

        let state = DocDirs::default();
        state.remember_doc(&docs.join("readme.md").to_string_lossy());
        let dirs = state.snapshot();

        let enc = |p: &Path| {
            let s = p.to_string_lossy().replace('%', "%25").replace(':', "%3A").replace('\\', "%5C");
            format!("/{s}")
        };

        let ok = image_path(&enc(&docs.join("img").join("a.png")), &dirs).unwrap();
        assert_eq!(ok.1, "image/png");
        assert_eq!(
            image_path(&enc(&docs.join("note.txt")), &dirs).unwrap_err(),
            StatusCode::FORBIDDEN,
        );
        assert_eq!(
            image_path(&enc(&tmp.join("secret.png")), &dirs).unwrap_err(),
            StatusCode::FORBIDDEN,
        );
        assert_eq!(
            image_path("/%5C%5Cattacker.invalid%5Cshare%5Cx.png", &dirs).unwrap_err(),
            StatusCode::FORBIDDEN,
        );

        // 링크로 열기 — 폴더 안의 안전한 형식만, 알려진 문서 폴더 기준으로만
        let base = docs.to_string_lossy().to_string();
        assert!(check_open(&state, &docs.join("note.txt").to_string_lossy(), &base).is_ok());
        fs::write(docs.join("run.exe"), b"MZ").unwrap();
        fs::write(docs.join("run.bat"), b"echo").unwrap();
        fs::write(docs.join("page.html"), b"<script>").unwrap();
        for bad in ["run.exe", "run.bat", "page.html"] {
            let err = check_open(&state, &docs.join(bad).to_string_lossy(), &base).unwrap_err();
            assert!(err.contains("열지 않습니다"), "{bad}: {err}");
        }
        assert!(check_open(&state, &tmp.join("secret.png").to_string_lossy(), &base).is_err());
        // 모르는 폴더를 base 로 내밀어도 받지 않는다
        let other = tmp.to_string_lossy().to_string();
        assert!(check_open(&state, &tmp.join("secret.png").to_string_lossy(), &other).is_err());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn 사람이_읽는_경로로_돌린다() {
        assert_eq!(display_path(Path::new(r"\\?\C:\Docs\a.pdf")), r"C:\Docs\a.pdf");
        assert_eq!(display_path(Path::new(r"\\?\UNC\srv\share\a.pdf")), r"\\srv\share\a.pdf");
        assert_eq!(display_path(Path::new(r"C:\Docs\a.pdf")), r"C:\Docs\a.pdf");
    }
}
