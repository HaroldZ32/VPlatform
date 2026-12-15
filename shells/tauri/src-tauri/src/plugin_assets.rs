use percent_encoding::percent_decode_str;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use tauri::http::{Method, Request, Response, StatusCode, header};

pub const SCHEME: &str = "vp-plugin";
pub type PluginRoots = BTreeMap<String, PathBuf>;

#[derive(Deserialize)]
pub struct DiscoveryReport {
    active: Vec<DiscoveredPlugin>,
}

#[derive(Deserialize)]
struct DiscoveredPlugin {
    id: String,
    root_dir: PathBuf,
}

impl DiscoveryReport {
    pub fn into_roots(self) -> PluginRoots {
        self.active
            .into_iter()
            .filter_map(|plugin| {
                let root = plugin.root_dir.canonicalize().ok()?;
                root.is_dir().then_some((plugin.id, root))
            })
            .collect()
    }
}

fn asset_path(roots: &PluginRoots, uri_path: &str) -> Option<PathBuf> {
    let (id, relative) = uri_path.strip_prefix('/')?.split_once('/')?;
    let root = roots.get(id)?;
    let mut path = root.clone();
    for component in relative.split('/') {
        let decoded = percent_decode_str(component).decode_utf8().ok()?;
        if decoded.contains(['/', '\\', ':', '\0']) {
            return None;
        }
        let mut parts = Path::new(decoded.as_ref()).components();
        let Some(Component::Normal(name)) = parts.next() else {
            return None;
        };
        if parts.next().is_some() {
            return None;
        }
        path.push(name);
    }
    let canonical = path.canonicalize().ok()?;
    (canonical.starts_with(root) && canonical.is_file()).then_some(canonical)
}

fn mime_type(path: &Path) -> &'static str {
    match path.extension().and_then(|extension| extension.to_str()) {
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json",
        Some("wasm") => "application/wasm",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("woff") => "font/woff",
        Some("woff2") => "font/woff2",
        Some("ttf") => "font/ttf",
        _ => "application/octet-stream",
    }
}

pub fn serve(roots: &PluginRoots, request: &Request<Vec<u8>>) -> Response<Vec<u8>> {
    let origin = request.headers().get(header::ORIGIN).filter(|origin| {
        matches!(
            origin.to_str(),
            Ok("tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost" | "null")
        )
    });
    let (status, mime, bytes) = if request.method() != Method::GET {
        (StatusCode::METHOD_NOT_ALLOWED, "text/plain", Vec::new())
    } else if let Some(path) = asset_path(roots, request.uri().path()) {
        match fs::read(&path) {
            Ok(bytes) => (StatusCode::OK, mime_type(&path), bytes),
            Err(_) => (StatusCode::NOT_FOUND, "text/plain", Vec::new()),
        }
    } else {
        (StatusCode::NOT_FOUND, "text/plain", Vec::new())
    };
    let mut response = Response::new(bytes);
    *response.status_mut() = status;
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_TYPE, header::HeaderValue::from_static(mime));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        header::HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("no-store"),
    );
    headers.insert(header::VARY, header::HeaderValue::from_static("Origin"));
    if let Some(origin) = origin {
        headers.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin.clone());
    }
    response
}
