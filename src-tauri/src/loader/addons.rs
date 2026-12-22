use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use serde_json::Value;

use crate::{
    download::{self, Job, TaskHandle},
    mirror::{Mirror, Source},
    settings::Settings,
};

use super::LoaderKind;

const MODRINTH_API: &str = "https://api.modrinth.com/v2";
const MODRINTH_MIRROR: &str = "https://mod.mcimirror.top/modrinth/v2";

fn required_slugs(kind: LoaderKind) -> &'static [&'static str] {
    match kind {
        LoaderKind::Fabric => &["fabric-api"],
        LoaderKind::Quilt => &["qsl"],
        _ => &[],
    }
}

struct AddonFile {
    url: String,
    filename: String,
    size: u64,
    sha1: String,
}

fn text_at(value: &Value, key: &str) -> String {
    value
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned()
}

fn pick_addon_version(body: &Value, game_version: &str) -> Option<AddonFile> {
    let versions = body.as_array()?;
    for version in versions {
        let supports_game = version
            .get("game_versions")
            .and_then(Value::as_array)
            .is_some_and(|list| {
                list.iter()
                    .any(|value| value.as_str() == Some(game_version))
            });
        if !supports_game {
            continue;
        }
        let Some(files) = version.get("files").and_then(Value::as_array) else {
            continue;
        };
        let file = files
            .iter()
            .find(|file| file.get("primary").and_then(Value::as_bool) == Some(true))
            .or_else(|| files.first());
        let Some(file) = file else {
            continue;
        };
        let url = text_at(file, "url");
        let raw_name = text_at(file, "filename");
        if url.is_empty() || raw_name.is_empty() {
            continue;
        }
        let Some(filename) = Path::new(&raw_name)
            .file_name()
            .and_then(|name| name.to_str())
            .map(str::to_owned)
        else {
            continue;
        };
        if filename.is_empty() {
            continue;
        }
        let sha1 = file
            .pointer("/hashes/sha1")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        return Some(AddonFile {
            url,
            filename,
            size: file.get("size").and_then(Value::as_u64).unwrap_or(0),
            sha1,
        });
    }
    None
}

async fn fetch_versions(
    http: &reqwest::Client,
    base: &str,
    slug: &str,
    game_version: &str,
) -> Result<Value, String> {
    let url = format!("{base}/project/{slug}/version");
    let response = http
        .get(&url)
        .query(&[("game_versions", format!("[\"{game_version}\"]"))])
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|error| format!("请求 Modrinth 失败：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("Modrinth 返回 HTTP {}", response.status()));
    }
    response
        .json::<Value>()
        .await
        .map_err(|error| format!("解析 Modrinth 响应失败：{error}"))
}

async fn resolve_addon(
    http: &reqwest::Client,
    slug: &str,
    game_version: &str,
) -> Result<AddonFile, String> {
    let mut last_error = String::new();
    for base in [MODRINTH_API, MODRINTH_MIRROR] {
        match fetch_versions(http, base, slug, game_version).await {
            Ok(body) => match pick_addon_version(&body, game_version) {
                Some(file) => return Ok(file),
                None => last_error = format!("没有支持 {game_version} 的文件"),
            },
            Err(error) => last_error = error,
        }
    }
    Err(last_error)
}

fn mods_dir(game_dir: &Path, version_id: &str, isolated: bool) -> PathBuf {
    if isolated {
        game_dir.join("versions").join(version_id).join("mods")
    } else {
        game_dir.join("mods")
    }
}

pub(crate) async fn install_required(
    http: &reqwest::Client,
    mirror: &Mirror,
    settings: &Settings,
    task: &Arc<TaskHandle>,
    kind: LoaderKind,
    game_version: &str,
    version_id: &str,
    isolated: bool,
) -> Result<(), String> {
    let slugs = required_slugs(kind);
    if slugs.is_empty() {
        return Ok(());
    }
    let game_dir = Path::new(&settings.game_dir);
    let mods = mods_dir(game_dir, version_id, isolated);
    std::fs::create_dir_all(&mods)
        .map_err(|error| format!("创建模组目录失败（{}）：{error}", mods.display()))?;
    let mut jobs = Vec::new();
    for slug in slugs {
        let file = resolve_addon(http, slug, game_version)
            .await
            .map_err(|error| format!("必装前置模组解析失败（{slug}）：{error}"))?;
        jobs.push(Job {
            source: Source::Url(file.url),
            dest: mods.join(&file.filename),
            size: file.size,
            sha1: file.sha1,
        });
    }
    download::download_jobs_with_task(http, mirror, settings, task, jobs, "正在下载加载器前置模组")
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn picks_first_matching_game_version_and_prefers_primary_file() {
        let body = json!([
            { "game_versions": ["1.21.1"], "files": [{ "url": "https://wrong", "filename": "wrong.jar" }] },
            {
                "game_versions": ["1.20.1", "1.20.2"],
                "files": [
                    { "url": "https://other", "filename": "other.jar", "size": 1 },
                    { "url": "https://primary", "filename": "fabric-api.jar", "primary": true, "size": 42, "hashes": { "sha1": "abc" } }
                ]
            }
        ]);
        let file = pick_addon_version(&body, "1.20.1").expect("addon");
        assert_eq!(file.url, "https://primary");
        assert_eq!(file.filename, "fabric-api.jar");
        assert_eq!(file.size, 42);
        assert_eq!(file.sha1, "abc");
    }

    #[test]
    fn strips_directory_components_from_addon_filename() {
        let body = json!([
            { "game_versions": ["1.20.1"], "files": [{ "url": "https://x", "filename": "../evil.jar" }] }
        ]);
        let file = pick_addon_version(&body, "1.20.1").expect("addon");
        assert_eq!(file.filename, "evil.jar");
    }

    #[test]
    fn no_matching_game_version_returns_none() {
        let body = json!([
            { "game_versions": ["1.21.1"], "files": [{ "url": "https://x", "filename": "a.jar" }] }
        ]);
        assert!(pick_addon_version(&body, "1.20.1").is_none());
    }

    #[test]
    fn default_addons_follow_loader_kind() {
        assert_eq!(required_slugs(LoaderKind::Fabric), &["fabric-api"]);
        assert_eq!(required_slugs(LoaderKind::Quilt), &["qsl"]);
        assert!(required_slugs(LoaderKind::Forge).is_empty());
        assert!(required_slugs(LoaderKind::NeoForge).is_empty());
    }
}
