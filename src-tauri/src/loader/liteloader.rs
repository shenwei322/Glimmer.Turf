use std::{fs, path::Path, sync::Arc, time::Duration};

use md5::{Digest, Md5};
use serde::Deserialize;
use serde_json::{json, Value};

use crate::{
    download::{self, DownloadLimits, Job, JobError, TaskHandle},
    mirror::{Mirror, Source},
    settings::Settings,
};

use super::{InstallSpec, LoaderVersion};

const LITELOADER_LIST: &str = "https://bmclapi2.bangbang93.com/liteloader/list/?mcversion=";
const LITELOADER_DOWNLOAD: &str = "https://bmclapi2.bangbang93.com/liteloader/download/?version=";
const SPONGE_MAVEN: &str = "https://repo.spongepowered.org/maven";
const LAUNCH_CLASS: &str = "net.minecraft.launchwrapper.Launch";
const DEFAULT_TWEAK: &str = "com.mumfrey.liteloader.launch.LiteLoaderTweaker";

#[derive(Debug, Clone, Deserialize, Default, PartialEq, Eq)]
pub(crate) struct LiteLibrary {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub url: String,
}

#[derive(Debug, Clone, Deserialize, Default, PartialEq, Eq)]
pub(crate) struct LiteBuild {
    #[serde(default)]
    pub tweak_class: String,
    #[serde(default)]
    pub libraries: Vec<LiteLibrary>,
    #[serde(default)]
    pub file: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub md5: String,
}

#[derive(Debug, Clone, Deserialize, Default, PartialEq, Eq)]
pub(crate) struct LiteRecord {
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub build: Option<LiteBuild>,
    #[serde(default)]
    pub tweak_class: String,
    #[serde(default)]
    pub libraries: Vec<LiteLibrary>,
    #[serde(default)]
    pub file: String,
    #[serde(default)]
    pub md5: String,
}

impl LiteRecord {
    pub fn normalized_version(&self) -> String {
        self.build
            .as_ref()
            .map(|build| build.version.trim())
            .filter(|value| !value.is_empty())
            .unwrap_or(self.version.trim())
            .to_owned()
    }

    pub fn normalized_tweak(&self) -> String {
        let value = self
            .build
            .as_ref()
            .map(|build| build.tweak_class.trim())
            .filter(|value| !value.is_empty())
            .unwrap_or(self.tweak_class.trim());
        if value.is_empty() {
            DEFAULT_TWEAK.to_owned()
        } else {
            value.to_owned()
        }
    }

    pub fn normalized_libraries(&self) -> Vec<LiteLibrary> {
        if let Some(build) = &self.build {
            if !build.libraries.is_empty() {
                return build.libraries.clone();
            }
        }
        self.libraries.clone()
    }

    pub fn normalized_file(&self) -> String {
        let name = self
            .build
            .as_ref()
            .map(|build| build.file.trim())
            .filter(|value| !value.is_empty())
            .unwrap_or(self.file.trim());
        if name.is_empty() {
            format!("liteloader-{}.jar", self.normalized_version())
        } else {
            name.to_owned()
        }
    }

    pub fn normalized_md5(&self) -> String {
        let value = self
            .build
            .as_ref()
            .map(|build| build.md5.trim())
            .filter(|value| !value.is_empty())
            .unwrap_or(self.md5.trim());
        value.to_ascii_lowercase()
    }
}

/// 列表端点有时返回数组、有时返回单个对象；两种形状都接受。
pub(crate) fn parse_records(text: &str) -> Result<Vec<LiteRecord>, String> {
    let value: Value = serde_json::from_str(text)
        .map_err(|error| format!("解析 LiteLoader 元数据失败：{error}"))?;
    match value {
        Value::Array(items) => items
            .into_iter()
            .map(|item| {
                serde_json::from_value::<LiteRecord>(item)
                    .map_err(|error| format!("解析 LiteLoader 条目失败：{error}"))
            })
            .collect(),
        Value::Object(_) => Ok(vec![serde_json::from_value::<LiteRecord>(value)
            .map_err(|error| format!("解析 LiteLoader 条目失败：{error}"))?]),
        _ => Err("LiteLoader 元数据格式无效".to_owned()),
    }
}

pub(crate) fn maven_path(name: &str) -> Option<String> {
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    let mut parts = name.split(':');
    let group = parts.next()?.trim();
    let artifact = parts.next()?.trim();
    let version = parts.next()?.trim();
    let classifier = parts
        .next()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if group.is_empty() || artifact.is_empty() || version.is_empty() {
        return None;
    }
    let classifier = classifier
        .map(|value| format!("-{value}"))
        .unwrap_or_default();
    Some(format!(
        "{}/{artifact}/{version}/{artifact}-{version}{classifier}.jar",
        group.replace('.', "/")
    ))
}

pub(crate) fn build_version_json(
    version_id: &str,
    record: &LiteRecord,
    base_manifest: &Value,
) -> Value {
    let version = record.normalized_version();
    let tweak = record.normalized_tweak();
    let mut libraries = Vec::new();
    for library in record.normalized_libraries() {
        let Some(path) = maven_path(&library.name) else {
            continue;
        };
        let base = if library.url.trim().is_empty() {
            SPONGE_MAVEN.to_owned()
        } else {
            library.url.trim().trim_end_matches('/').to_owned()
        };
        libraries.push(json!({
            "name": library.name.trim(),
            "url": base,
            "downloads": { "artifact": { "path": path, "url": format!("{base}/{path}") } }
        }));
    }
    libraries.push(json!({
        "name": format!("com.mumfrey:liteloader:{version}"),
        "downloads": {
            "artifact": {
                "path": format!("com/mumfrey/liteloader/{version}/{}", record.normalized_file()),
                "url": format!("{LITELOADER_DOWNLOAD}{version}")
            }
        }
    }));
    let has_modern_game = base_manifest
        .pointer("/arguments/game")
        .and_then(Value::as_array)
        .is_some();
    let mut json = json!({
        "id": version_id,
        "inheritsFrom": record_mc_version(base_manifest, version_id),
        "type": base_manifest.get("type").and_then(Value::as_str).unwrap_or("release"),
        "mainClass": LAUNCH_CLASS,
        "libraries": libraries
    });
    if has_modern_game {
        json["arguments"] = json!({ "game": ["--tweakClass", tweak] });
    } else {
        let parent_args = base_manifest
            .get("minecraftArguments")
            .and_then(Value::as_str)
            .unwrap_or("");
        json["minecraftArguments"] = Value::String(
            format!("{parent_args} --tweakClass {tweak}")
                .trim()
                .to_owned(),
        );
    }
    json
}

fn record_mc_version(_base_manifest: &Value, _version_id: &str) -> Value {
    // 调用方在构建前会把真实 inheritsFrom 写入 base_manifest 的扩展键；缺省不写。
    _base_manifest
        .get("_flint_base_id")
        .cloned()
        .unwrap_or(Value::Null)
}

async fn fetch_records(http: &reqwest::Client, mc: &str) -> Result<Vec<LiteRecord>, String> {
    let url = format!("{LITELOADER_LIST}{mc}");
    let response = http
        .get(&url)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|error| format!("获取 LiteLoader 版本列表失败：{error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "获取 LiteLoader 版本列表失败：HTTP {}",
            response.status()
        ));
    }
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取 LiteLoader 版本列表失败：{error}"))?;
    parse_records(&text)
}

pub(crate) async fn list(
    http: &reqwest::Client,
    game_version: Option<&str>,
) -> Result<Vec<LoaderVersion>, String> {
    let Some(mc) = game_version
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return Err("请先选择游戏版本".to_owned());
    };
    let records = fetch_records(http, mc).await?;
    let mut seen = std::collections::HashSet::new();
    Ok(records
        .into_iter()
        .filter_map(|record| {
            let version = record.normalized_version();
            if version.is_empty() || !seen.insert(version.clone()) {
                return None;
            }
            Some(LoaderVersion {
                stable: !version.to_ascii_uppercase().contains("SNAPSHOT"),
                version,
            })
        })
        .collect())
}

async fn download_to(
    http: &reqwest::Client,
    mirror: &Mirror,
    settings: &Settings,
    task: &Arc<TaskHandle>,
    urls: &[String],
    destination: &Path,
    label: &str,
) -> Result<(), String> {
    if destination.is_file()
        && fs::metadata(destination)
            .map(|m| m.len() > 0)
            .unwrap_or(false)
    {
        return Ok(());
    }
    if let Some(parent) = destination.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("创建目录失败：{error}"))?;
    }
    let limits = DownloadLimits::new(settings.connections);
    let mut last_error = String::from("没有可用的下载地址");
    for url in urls {
        if !task.wants_run() {
            return Err(download::interrupted_reason(task).to_owned());
        }
        let _ = fs::remove_file(destination);
        let job = Job {
            source: Source::Url(url.clone()),
            dest: destination.to_path_buf(),
            size: 0,
            sha1: String::new(),
        };
        match download::download_job(http, mirror, task, &job, settings.verify_files, &limits).await
        {
            Ok(()) => {
                if destination.is_file()
                    && fs::metadata(destination)
                        .map(|m| m.len() > 0)
                        .unwrap_or(false)
                {
                    return Ok(());
                }
                last_error = format!("{label}下载结果为空");
            }
            Err(JobError::Aborted) => return Err(download::interrupted_reason(task).to_owned()),
            Err(JobError::Failed(message)) => last_error = message,
        }
    }
    Err(format!("下载{label}失败：{last_error}"))
}

fn md5_of_file(path: &Path) -> Result<String, String> {
    let bytes = fs::read(path).map_err(|error| format!("读取 {} 失败：{error}", path.display()))?;
    let mut hasher = Md5::new();
    hasher.update(&bytes);
    Ok(format!("{:x}", hasher.finalize()))
}

pub(crate) async fn install(
    http: &reqwest::Client,
    mirror: &Mirror,
    settings: &Settings,
    spec: &InstallSpec,
    task: &Arc<TaskHandle>,
) -> Result<String, String> {
    let wanted = spec.loader_version.trim();
    task.set_phase_without_app("download", &format!("正在获取 LiteLoader {wanted} 元数据"));
    let records = fetch_records(http, &spec.game_version).await?;
    let record = records
        .into_iter()
        .find(|record| record.normalized_version() == wanted)
        .ok_or_else(|| {
            format!(
                "找不到 LiteLoader {wanted}（Minecraft {}）",
                spec.game_version
            )
        })?;
    let version = record.normalized_version();
    if version.is_empty() {
        return Err("LiteLoader 元数据缺少版本号".to_owned());
    }

    let game_dir = Path::new(&settings.game_dir);
    super::require_parent(game_dir, &spec.game_version)?;
    let base_dir = game_dir.join("versions").join(&spec.game_version);
    let base_manifest_path = base_dir.join(format!("{}.json", spec.game_version));
    let base_text = fs::read_to_string(&base_manifest_path).map_err(|error| {
        format!(
            "读取基础版本 JSON 失败（{}）：{error}",
            base_manifest_path.display()
        )
    })?;
    let mut base_manifest: Value = serde_json::from_str(&base_text)
        .map_err(|error| format!("解析基础版本 JSON 失败：{error}"))?;
    base_manifest["_flint_base_id"] = Value::String(spec.game_version.clone());
    if !base_dir
        .join(format!("{}.jar", spec.game_version))
        .is_file()
    {
        return Err(format!(
            "基础 Minecraft 客户端 JAR 不存在：{}",
            base_dir.display()
        ));
    }
    let version_id = match spec
        .instance_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(name) => download::sanitize_instance(name)?,
        None => format!("{}-LiteLoader-{version}", spec.game_version),
    };
    let version_dir = game_dir.join("versions").join(&version_id);
    let created = !version_dir.exists();
    let libraries_dir = game_dir.join("libraries");

    let result = async {
        let mut jobs: Vec<(String, Vec<String>, std::path::PathBuf, Option<String>)> = Vec::new();
        for library in record.normalized_libraries() {
            let Some(path) = maven_path(&library.name) else {
                continue;
            };
            let base = if library.url.trim().is_empty() {
                SPONGE_MAVEN.to_owned()
            } else {
                library.url.trim().trim_end_matches('/').to_owned()
            };
            jobs.push((
                library.name.clone(),
                vec![format!("{base}/{path}")],
                libraries_dir.join(&path),
                None,
            ));
        }
        let core_path = libraries_dir
            .join("com/mumfrey/liteloader")
            .join(&version)
            .join(record.normalized_file());
        let core_url = format!("{LITELOADER_DOWNLOAD}{version}");
        jobs.push((
            format!("com.mumfrey:liteloader:{version}"),
            vec![core_url],
            core_path.clone(),
            Some(record.normalized_md5()).filter(|value| value.len() == 32),
        ));

        let total = jobs.len() as u32;
        task.restart_phase("download", "正在下载 LiteLoader 与依赖库", 0, total);
        for (name, urls, destination, expected_md5) in jobs {
            if !task.wants_run() {
                return Err(download::interrupted_reason(task).to_owned());
            }
            let label = format!(" {name}");
            download_to(http, mirror, settings, task, &urls, &destination, &label).await?;
            if let Some(expected) = expected_md5 {
                let actual = md5_of_file(&destination)?;
                if actual != expected {
                    let _ = fs::remove_file(&destination);
                    return Err(format!(
                        "LiteLoader 核心 JAR MD5 不一致（期望 {expected}，实际 {actual}）"
                    ));
                }
            } else if destination.exists() {
                let bytes = fs::read(&destination)
                    .map_err(|error| format!("读取 {label} 失败：{error}"))?;
                if bytes.len() < 4 || &bytes[..2] != b"PK" {
                    let _ = fs::remove_file(&destination);
                    return Err(format!("{label} 不是有效的 jar 文件"));
                }
            }
        }
        task.restart_phase("install", "正在写入 LiteLoader 实例配置", 0, 1);
        fs::create_dir_all(&version_dir)
            .map_err(|error| format!("创建 LiteLoader 实例目录失败：{error}"))?;
        let json = build_version_json(&version_id, &record, &base_manifest);
        let mut json = json;
        json["inheritsFrom"] = Value::String(spec.game_version.clone());
        let json_path = version_dir.join(format!("{version_id}.json"));
        let text = serde_json::to_string_pretty(&json)
            .map_err(|error| format!("序列化 LiteLoader 版本 JSON 失败：{error}"))?;
        let temp = json_path.with_extension("json.tmp");
        fs::write(&temp, text)
            .map_err(|error| format!("写入 LiteLoader 版本 JSON 失败：{error}"))?;
        fs::rename(&temp, &json_path)
            .map_err(|error| format!("保存 LiteLoader 版本 JSON 失败：{error}"))?;
        Ok(version_id)
    }
    .await;
    if result.is_err() && created {
        let _ = fs::remove_dir_all(&version_dir);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"{
      "_id":"59c2244afaa4ba3b264f0d7e","mcversion":"1.12.2",
      "build":{
        "tweakClass":"com.mumfrey.liteloader.launch.LiteLoaderTweaker",
        "libraries":[{"name":"net.minecraft:launchwrapper:1.12"},{"name":"org.ow2.asm:asm-all:5.2"}],
        "stream":"SNAPSHOT","file":"liteloader-1.12.2-SNAPSHOT.jar","version":"1.12.2-SNAPSHOT",
        "md5":"1420785ecbfed5aff4a586c5c9dd97eb"
      },
      "hash":"1420785ecbfed5aff4a586c5c9dd97eb","type":"SNAPSHOT","version":"1.12.2-SNAPSHOT","__v":0
    }"#;

    #[test]
    fn parses_single_object_and_array_shapes() {
        let single = parse_records(SAMPLE).unwrap();
        assert_eq!(single.len(), 1);
        assert_eq!(single[0].normalized_version(), "1.12.2-SNAPSHOT");
        assert_eq!(
            single[0].normalized_file(),
            "liteloader-1.12.2-SNAPSHOT.jar"
        );
        assert_eq!(
            single[0].normalized_md5(),
            "1420785ecbfed5aff4a586c5c9dd97eb"
        );
        assert_eq!(single[0].normalized_tweak(), DEFAULT_TWEAK);
        assert_eq!(single[0].normalized_libraries().len(), 2);
        let array = parse_records(&format!("[{SAMPLE}]")).unwrap();
        assert_eq!(array, single);
    }

    #[test]
    fn builds_legacy_json_and_library_urls() {
        let record = parse_records(SAMPLE).unwrap().remove(0);
        let base = serde_json::json!({
            "_flint_base_id": "1.12.2",
            "minecraftArguments": "--username ${auth_player_name}",
            "type": "release"
        });
        let json = build_version_json("1.12.2-LiteLoader-1.12.2-SNAPSHOT", &record, &base);
        assert_eq!(json["inheritsFrom"], "1.12.2");
        assert_eq!(json["mainClass"], LAUNCH_CLASS);
        assert_eq!(json["minecraftArguments"], "--username ${auth_player_name} --tweakClass com.mumfrey.liteloader.launch.LiteLoaderTweaker");
        let libs = json["libraries"].as_array().unwrap();
        assert_eq!(libs.len(), 3);
        assert_eq!(libs[0]["name"], "net.minecraft:launchwrapper:1.12");
        assert_eq!(libs[0]["url"], SPONGE_MAVEN);
        assert_eq!(libs[0]["downloads"]["artifact"]["url"], "https://repo.spongepowered.org/maven/net/minecraft/launchwrapper/1.12/launchwrapper-1.12.jar");
        assert_eq!(
            libs[1]["downloads"]["artifact"]["path"],
            "org/ow2/asm/asm-all/5.2/asm-all-5.2.jar"
        );
        assert_eq!(libs[2]["name"], "com.mumfrey:liteloader:1.12.2-SNAPSHOT");
        assert_eq!(
            libs[2]["downloads"]["artifact"]["path"],
            "com/mumfrey/liteloader/1.12.2-SNAPSHOT/liteloader-1.12.2-SNAPSHOT.jar"
        );
    }

    #[test]
    fn maven_path_handles_classifiers_and_rejects_invalid() {
        assert_eq!(maven_path("g:a:1").as_deref(), Some("g/a/1/a-1.jar"));
        assert_eq!(
            maven_path("org.ow2.asm:asm-all:5.2").as_deref(),
            Some("org/ow2/asm/asm-all/5.2/asm-all-5.2.jar")
        );
        assert_eq!(
            maven_path("g:a:1:cls").as_deref(),
            Some("g/a/1/a-1-cls.jar")
        );
        assert!(maven_path("bad").is_none());
        assert!(maven_path("").is_none());
    }
}
