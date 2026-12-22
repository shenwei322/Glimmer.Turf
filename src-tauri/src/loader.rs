use std::{fs, path::Path, sync::Arc, time::Duration};

use futures_util::{stream, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    download::{self, DownloadLimits, JobError, TaskHandle},
    mirror::{Mirror, MirrorKind},
    settings::Settings,
};

mod addons;
mod install_forgelike;
mod liteloader;
mod optifine;
mod processors;
mod profile;

const FORGE_MAVEN: &str = "https://maven.minecraftforge.net/net/minecraftforge/forge";
const NEOFORGE_MAVEN: &str = "https://maven.neoforged.net/releases/net/neoforged/neoforge";
const NEOFORGE_LEGACY_MAVEN: &str = "https://maven.neoforged.net/releases/net/neoforged/forge";
const FORGE_PROMOTIONS_URL: &str =
    "https://files.minecraftforge.net/net/minecraftforge/forge/promotions_slim.json";
const BMCLAPI_MAVEN: &str = "https://bmclapi2.bangbang93.com/maven";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LoaderKind {
    Fabric,
    Quilt,
    Forge,
    NeoForge,
    LegacyFabric,
    Babric,
    OptiFine,
    LiteLoader,
}

impl LoaderKind {
    pub fn parse(value: &str) -> Result<Self, String> {
        match value.trim().to_ascii_lowercase().as_str() {
            "fabric" => Ok(Self::Fabric),
            "quilt" => Ok(Self::Quilt),
            "forge" => Ok(Self::Forge),
            "neoforge" => Ok(Self::NeoForge),
            "legacyfabric" => Ok(Self::LegacyFabric),
            "babric" => Ok(Self::Babric),
            "optifine" => Ok(Self::OptiFine),
            "liteloader" => Ok(Self::LiteLoader),
            other => Err(format!("未知的加载器：{other}")),
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Fabric => "fabric",
            Self::Quilt => "quilt",
            Self::Forge => "forge",
            Self::NeoForge => "neoforge",
            Self::LegacyFabric => "legacyfabric",
            Self::Babric => "babric",
            Self::OptiFine => "optifine",
            Self::LiteLoader => "liteloader",
        }
    }

    /// Forge 系没有 meta 档案，只能跑官方 installer。
    #[allow(dead_code)]
    pub fn uses_installer(self) -> bool {
        matches!(self, Self::Forge | Self::NeoForge)
    }
}

#[derive(Debug, Clone)]
pub struct InstallSpec {
    pub loader: String,
    pub game_version: String,
    pub loader_version: String,
    pub instance_name: Option<String>,
    pub isolated: bool,
}

pub(crate) fn default_instance_id(
    kind: LoaderKind,
    game_version: &str,
    loader_version: &str,
) -> String {
    match kind {
        LoaderKind::Fabric => {
            format!("fabric-loader-{loader_version}-{game_version}")
        }
        LoaderKind::Quilt => format!("quilt-loader-{loader_version}-{game_version}"),
        LoaderKind::Forge => {
            let prefix = format!("{game_version}-");
            let full = if loader_version.starts_with(&prefix) {
                loader_version.to_owned()
            } else {
                format!("{prefix}{loader_version}")
            };
            let build = full.strip_prefix(&prefix).unwrap_or(&full).to_owned();
            format!("{game_version}-forge-{build}")
        }
        LoaderKind::NeoForge => format!("neoforge-{loader_version}"),
        LoaderKind::LegacyFabric => {
            format!("legacy-fabric-loader-{loader_version}-{game_version}")
        }
        LoaderKind::Babric => format!("babric-loader-{loader_version}-{game_version}"),
        LoaderKind::OptiFine => {
            let (kind, patch) = loader_version
                .split_once('-')
                .unwrap_or((loader_version, ""));
            format!("{game_version}-OptiFine_{kind}_{patch}")
        }
        LoaderKind::LiteLoader => format!("{game_version}-LiteLoader-{loader_version}"),
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct LoaderVersion {
    pub version: String,
    #[serde(default)]
    pub stable: bool,
}

#[derive(Debug, Clone, Deserialize)]
struct FabricLoader {
    version: String,
    #[serde(default)]
    stable: bool,
}

/// `/v2/versions/loader/{mc}` 返回的是 `{ loader: {...}, intermediary: {...} }`，
/// 只有不带版本号的 `/v2/versions/loader` 才是裸的 loader 数组。
#[derive(Debug, Clone, Deserialize)]
struct FabricLoaderEntry {
    loader: FabricLoader,
}

#[derive(Debug, Clone, Deserialize)]
struct FabricProfile {
    #[serde(default)]
    id: String,
    #[serde(rename = "inheritsFrom", default)]
    inherits_from: String,
    #[serde(default)]
    libraries: Vec<Value>,
    #[serde(rename = "mainClass", default)]
    main_class: Option<String>,
    #[serde(default)]
    arguments: Option<Value>,
    #[serde(rename = "releaseTime", default)]
    release_time: Option<String>,
    #[serde(default)]
    time: Option<String>,
}

fn meta_bases(kind: LoaderKind, prefer_bmclapi: bool) -> Vec<String> {
    match kind {
        // OptiFine 与 LiteLoader 各自使用独立的 BMCLAPI 元数据/下载端点，不走 Fabric Meta。
        LoaderKind::OptiFine | LoaderKind::LiteLoader => Vec::new(),
        LoaderKind::Fabric => {
            let (official, mirror) = (
                "https://meta.fabricmc.net/v2".to_owned(),
                "https://bmclapi2.bangbang93.com/fabric-meta/v2".to_owned(),
            );
            if prefer_bmclapi {
                vec![mirror, official]
            } else {
                vec![official, mirror]
            }
        }
        LoaderKind::Quilt => {
            // BMCLAPI 的 quilt-meta 路径当前返回 404，官方源优先，镜像保留为后续启用时的兜底。
            vec![
                "https://meta.quiltmc.org/v3".to_owned(),
                "https://bmclapi2.bangbang93.com/quilt-meta/v3".to_owned(),
            ]
        }
        LoaderKind::LegacyFabric => vec!["https://meta.legacyfabric.net/v2".to_owned()],
        LoaderKind::Babric => vec!["https://meta.babric.glass-launcher.net/v2".to_owned()],
        LoaderKind::Forge | LoaderKind::NeoForge => Vec::new(),
    }
}

fn loader_meta_urls(kind: LoaderKind, game_version: &str, prefer_bmclapi: bool) -> Vec<String> {
    meta_bases(kind, prefer_bmclapi)
        .into_iter()
        .map(|base| format!("{base}/versions/loader/{game_version}"))
        .collect()
}

fn loader_profile_urls(
    kind: LoaderKind,
    game_version: &str,
    loader_version: &str,
    prefer_bmclapi: bool,
) -> Vec<String> {
    meta_bases(kind, prefer_bmclapi)
        .into_iter()
        .map(|base| format!("{base}/versions/loader/{game_version}/{loader_version}/profile/json"))
        .collect()
}

async fn fetch_fabric_profile(
    http: &reqwest::Client,
    kind: LoaderKind,
    game_version: &str,
    loader_version: &str,
    prefer_bmclapi: bool,
) -> Result<FabricProfile, String> {
    let mut last_error = String::from("获取加载器档案失败");
    for url in loader_profile_urls(kind, game_version, loader_version, prefer_bmclapi) {
        let attempt = async {
            let response = http
                .get(&url)
                .timeout(Duration::from_secs(20))
                .send()
                .await
                .map_err(|error| format!("获取加载器档案失败：{error}"))?;
            if !response.status().is_success() {
                return Err(format!("获取加载器档案失败：HTTP {}", response.status()));
            }
            let value = response
                .json::<Value>()
                .await
                .map_err(|error| format!("解析加载器档案失败：{error}"))?;
            if !value.is_object() {
                return Err("解析加载器档案失败：顶层不是对象".to_owned());
            }
            if value.get("libraries").and_then(Value::as_array).is_none() {
                return Err("解析加载器档案失败：缺少 libraries".to_owned());
            }
            serde_json::from_value::<FabricProfile>(value)
                .map_err(|error| format!("解析加载器档案失败：{error}"))
        };
        match tokio::time::timeout(Duration::from_secs(20), attempt).await {
            Ok(Ok(profile)) => return Ok(profile),
            Ok(Err(error)) => last_error = error,
            Err(_) => last_error = format!("获取加载器档案超时（{url}）"),
        }
    }
    Err(last_error)
}

pub async fn list_loaders(
    http: &reqwest::Client,
    loader: &str,
    game_version: Option<&str>,
) -> Result<Vec<LoaderVersion>, String> {
    let kind = LoaderKind::parse(loader)?;
    match kind {
        LoaderKind::Forge => list_forge(http, game_version).await,
        LoaderKind::NeoForge => list_neoforge(http, game_version).await,
        LoaderKind::OptiFine => optifine::list(http, game_version).await,
        LoaderKind::LiteLoader => liteloader::list(http, game_version).await,
        _ => list_fabric(http, kind, game_version).await,
    }
}

async fn list_fabric(
    http: &reqwest::Client,
    kind: LoaderKind,
    game_version: Option<&str>,
) -> Result<Vec<LoaderVersion>, String> {
    let Some(game_version) = game_version
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return Err("请先选择游戏版本".to_owned());
    };
    let mut last_error = String::new();
    for url in loader_meta_urls(kind, game_version, true) {
        match fetch_fabric_list(http, &url).await {
            Ok(list) => return Ok(list),
            Err(error) => {
                if last_error.is_empty() {
                    last_error = error;
                }
            }
        }
    }
    Err(last_error)
}

async fn fetch_fabric_list(
    http: &reqwest::Client,
    url: &str,
) -> Result<Vec<LoaderVersion>, String> {
    let response = http
        .get(url)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|error| {
            let mut text = format!("获取加载器版本失败：{error}");
            let mut source = std::error::Error::source(&error);
            while let Some(inner) = source {
                text.push_str(&format!("（{inner}）"));
                source = inner.source();
            }
            text
        })?;
    if !response.status().is_success() {
        return Err(format!("获取加载器版本失败：HTTP {}", response.status()));
    }
    let list: Vec<FabricLoaderEntry> = response
        .json()
        .await
        .map_err(|error| format!("解析加载器版本失败：{error}"))?;
    Ok(list
        .into_iter()
        .map(|entry| LoaderVersion {
            version: entry.loader.version,
            stable: entry.loader.stable,
        })
        .collect())
}

fn forge_build(game_version: &str, version: &str) -> String {
    let stripped = version
        .strip_prefix(&format!("{game_version}-"))
        .unwrap_or(version);
    let echo = format!("-{game_version}");
    stripped.strip_suffix(&echo).unwrap_or(stripped).to_owned()
}

async fn fetch_forge_recommended(http: &reqwest::Client, game_version: &str) -> Option<String> {
    let response = http
        .get(FORGE_PROMOTIONS_URL)
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let body = response.text().await.ok()?;
    let value: Value = serde_json::from_str(&body).ok()?;
    let key = format!("{}-recommended", game_version.replace('-', "_"));
    value
        .pointer(&format!("/promos/{key}"))
        .and_then(Value::as_str)
        .map(str::to_owned)
}

/// Forge 的 maven 版本号本身就是 `<mc>-<forge>`，直接按前缀过滤即可。
async fn list_forge(
    http: &reqwest::Client,
    game_version: Option<&str>,
) -> Result<Vec<LoaderVersion>, String> {
    let urls = vec![
        format!("{BMCLAPI_MAVEN}/net/minecraftforge/forge/maven-metadata.xml"),
        format!("{FORGE_MAVEN}/maven-metadata.xml"),
    ];
    let xml = fetch_first_text(http, &urls).await?;
    let mut list = xml_versions(&xml);
    if let Some(mc) = game_version
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let prefix = format!("{mc}-");
        list.retain(|version| version.starts_with(&prefix));
    }
    list.reverse();
    let recommended = match game_version {
        Some(mc) if !mc.trim().is_empty() => fetch_forge_recommended(http, mc.trim()).await,
        _ => None,
    };
    Ok(list
        .into_iter()
        .map(|version| {
            let stable = game_version.is_some_and(|mc| {
                recommended
                    .as_deref()
                    .is_some_and(|rec| forge_build(mc.trim(), &version) == rec)
            });
            LoaderVersion { version, stable }
        })
        .collect())
}

/// NeoForge 的版本号是 `<mc-minor>.<mc-patch>.<build>`，mc 由前几段推回。
async fn list_neoforge(
    http: &reqwest::Client,
    game_version: Option<&str>,
) -> Result<Vec<LoaderVersion>, String> {
    let mc = game_version
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let mut list: Vec<LoaderVersion> = Vec::new();

    if mc == Some("1.20.1") {
        let old_urls = vec![
            "https://neoforged.forgecdn.net/releases/net/neoforged/forge/maven-metadata.xml"
                .to_owned(),
            format!("{BMCLAPI_MAVEN}/net/neoforged/forge/maven-metadata.xml"),
            format!("{NEOFORGE_LEGACY_MAVEN}/maven-metadata.xml"),
        ];
        let xml = fetch_first_text(http, &old_urls).await?;
        let mut old = xml_versions(&xml);
        old.retain(|version| version.starts_with("1.20.1-"));
        old.reverse();
        return Ok(old
            .into_iter()
            .map(|version| LoaderVersion {
                stable: !version.to_ascii_lowercase().contains("beta"),
                version,
            })
            .collect());
    }
    if mc.is_none() {
        let old_urls = vec![
            "https://neoforged.forgecdn.net/releases/net/neoforged/forge/maven-metadata.xml"
                .to_owned(),
            format!("{BMCLAPI_MAVEN}/net/neoforged/forge/maven-metadata.xml"),
            format!("{NEOFORGE_LEGACY_MAVEN}/maven-metadata.xml"),
        ];
        if let Ok(xml) = fetch_first_text(http, &old_urls).await {
            let mut old = xml_versions(&xml);
            old.retain(|version| version.starts_with("1.20.1-"));
            old.reverse();
            list.extend(old.into_iter().map(|version| LoaderVersion {
                stable: !version.to_ascii_lowercase().contains("beta"),
                version,
            }));
        }
    }

    let urls = vec![
        format!("{BMCLAPI_MAVEN}/net/neoforged/neoforge/maven-metadata.xml"),
        "https://neoforged.forgecdn.net/releases/net/neoforged/neoforge/maven-metadata.xml"
            .to_owned(),
        format!("{NEOFORGE_MAVEN}/maven-metadata.xml"),
    ];
    let xml = fetch_first_text(http, &urls).await?;
    let mut new = xml_versions(&xml);
    if let Some(mc) = mc {
        new.retain(|version| neoforge_mc(version).as_deref() == Some(mc));
    }
    new.reverse();
    list.extend(new.into_iter().map(|version| LoaderVersion {
        stable: !version.to_ascii_lowercase().contains("beta"),
        version,
    }));
    Ok(list)
}

/// NeoForge 版本号是 `<mc 主>.<mc 次>.<mc 补丁>.<build>`，26 之后 Minecraft 改用不带前导 1 的版本号。
fn neoforge_mc(version: &str) -> Option<String> {
    let parts: Vec<&str> = version.split('.').collect();
    let major: u32 = parts.first()?.parse().ok()?;
    let minor: u32 = parts
        .get(1)
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    let patch: u32 = parts
        .get(2)
        .and_then(|value| value.parse().ok())
        .unwrap_or(0);
    Some(if major >= 26 {
        if patch == 0 {
            format!("{major}.{minor}")
        } else {
            format!("{major}.{minor}.{patch}")
        }
    } else if minor == 0 {
        format!("1.{major}")
    } else {
        format!("1.{major}.{minor}")
    })
}

pub async fn install(
    http: &reqwest::Client,
    mirror: &Mirror,
    settings: &Settings,
    loader: &str,
    game_version: &str,
    loader_version: &str,
    instance_name: Option<&str>,
) -> Result<String, String> {
    install_with_isolation(
        http,
        mirror,
        settings,
        loader,
        game_version,
        loader_version,
        instance_name,
        true,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn install_with_isolation(
    http: &reqwest::Client,
    mirror: &Mirror,
    settings: &Settings,
    loader: &str,
    game_version: &str,
    loader_version: &str,
    instance_name: Option<&str>,
    isolated: bool,
) -> Result<String, String> {
    let spec = InstallSpec {
        loader: loader.to_owned(),
        game_version: game_version.to_owned(),
        loader_version: loader_version.to_owned(),
        instance_name: instance_name.map(str::to_owned),
        isolated,
    };
    install_inner(http, mirror, settings, spec, None).await
}

pub(crate) async fn install_task(
    http: reqwest::Client,
    settings: Settings,
    spec: InstallSpec,
    task: Arc<TaskHandle>,
) -> Result<String, String> {
    let mirror = Mirror::from_settings(&settings);
    let isolated = spec.isolated;
    let version_id = install_inner(&http, &mirror, &settings, spec, Some(task)).await?;
    crate::instance::set_isolated(Path::new(&settings.game_dir), &version_id, isolated)?;
    Ok(version_id)
}

async fn install_inner(
    http: &reqwest::Client,
    mirror: &Mirror,
    settings: &Settings,
    spec: InstallSpec,
    task: Option<Arc<TaskHandle>>,
) -> Result<String, String> {
    let kind = LoaderKind::parse(&spec.loader)?;
    let task = match task {
        Some(task) => task,
        None => Arc::new(TaskHandle::new(&spec.game_version)),
    };
    ensure_base(http, mirror, settings, &task, &spec.game_version).await?;
    if !task.wants_run() {
        return Err(download::interrupted_reason(&task).to_owned());
    }
    task.set_phase_without_app(
        "prepare",
        &format!("正在安装 {} 加载器 {}", kind.id(), spec.loader_version),
    );
    match kind {
        LoaderKind::Forge | LoaderKind::NeoForge => {
            install_forgelike::install_unpacked(
                http,
                mirror,
                settings,
                kind.id(),
                &spec.game_version,
                &spec.loader_version,
                spec.instance_name.as_deref(),
                &task,
            )
            .await
        }
        LoaderKind::OptiFine => optifine::install(http, mirror, settings, &spec, &task).await,
        LoaderKind::LiteLoader => liteloader::install(http, mirror, settings, &spec, &task).await,
        _ => {
            install_profile(
                http,
                mirror,
                settings,
                &task,
                kind,
                &spec.game_version,
                &spec.loader_version,
                spec.instance_name.as_deref(),
                spec.isolated,
            )
            .await
        }
    }
}

fn base_complete(game_dir: &Path, game_version: &str) -> bool {
    let dir = game_dir.join("versions").join(game_version);
    dir.join(format!("{game_version}.json")).is_file()
        && dir.join(format!("{game_version}.jar")).is_file()
}

async fn ensure_base(
    http: &reqwest::Client,
    mirror: &Mirror,
    settings: &Settings,
    task: &Arc<TaskHandle>,
    game_version: &str,
) -> Result<(), String> {
    let game_dir = Path::new(&settings.game_dir);
    if base_complete(game_dir, game_version) {
        return Ok(());
    }
    if !task.wants_run() {
        return Err(download::interrupted_reason(task).to_owned());
    }
    task.restart_phase(
        "prepare",
        &format!("正在准备 Minecraft {game_version} 原版文件"),
        0,
        0,
    );
    let plan = download::build_plan_named(http, mirror, game_dir, game_version, game_version, None)
        .await?;
    if !task.wants_run() {
        return Err(download::interrupted_reason(task).to_owned());
    }
    let jobs = plan.jobs;
    let total: u64 = jobs.iter().map(|job| job.size).sum();
    let count = jobs.len() as u32;
    task.restart_phase(
        "download",
        &format!("正在下载 Minecraft {game_version} 原版文件"),
        total,
        count,
    );
    let concurrency = settings.connections.max(1) as usize;
    let verify = settings.verify_files;
    let limits = DownloadLimits::new(settings.connections);
    let results = stream::iter(jobs.into_iter().map(|job| {
        let http = http.clone();
        let mirror = mirror.clone();
        let task = task.clone();
        let limits = limits.clone();
        async move { download::download_job(&http, &mirror, &task, &job, verify, &limits).await }
    }))
    .buffer_unordered(concurrency)
    .collect::<Vec<Result<(), JobError>>>()
    .await;
    let mut failures = Vec::new();
    let mut aborted = false;
    for result in results {
        match result {
            Ok(()) => {}
            Err(JobError::Failed(message)) => failures.push(message),
            Err(JobError::Aborted) => aborted = true,
        }
    }
    if aborted {
        return Err(download::interrupted_reason(task).to_owned());
    }
    if let Some(first) = failures.first() {
        return Err(format!("{} 个原版文件下载失败：{first}", failures.len()));
    }
    if !task.wants_run() {
        return Err(download::interrupted_reason(task).to_owned());
    }
    let natives = plan.natives.clone();
    let natives_dir = plan.version_dir.join("natives");
    tokio::task::spawn_blocking(move || download::extract_natives(&natives, &natives_dir))
        .await
        .map_err(|error| format!("解压原版本地库任务异常：{error}"))??;
    if let Some(legacy) = plan.legacy {
        let assets = plan.assets_dir.clone();
        let game_root = game_dir.to_path_buf();
        tokio::task::spawn_blocking(move || {
            download::materialize_legacy(&assets, &game_root, &legacy)
        })
        .await
        .map_err(|error| format!("原版资源映射任务异常：{error}"))??;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn install_profile(
    http: &reqwest::Client,
    mirror: &Mirror,
    settings: &Settings,
    task: &Arc<TaskHandle>,
    kind: LoaderKind,
    game_version: &str,
    loader_version: &str,
    instance_name: Option<&str>,
    isolated: bool,
) -> Result<String, String> {
    let prefer_bmclapi = mirror.kind != MirrorKind::Official;
    let profile =
        fetch_fabric_profile(http, kind, game_version, loader_version, prefer_bmclapi).await?;
    let parent = if profile.inherits_from.is_empty() {
        game_version.to_owned()
    } else {
        profile.inherits_from.clone()
    };
    let game_dir = Path::new(&settings.game_dir);
    require_parent(game_dir, &parent)?;

    let version_id = match instance_name {
        Some(name) => download::sanitize_instance(name)?,
        None if !profile.id.is_empty() => profile.id.clone(),
        None => default_instance_id(kind, game_version, loader_version),
    };
    let dir = game_dir.join("versions").join(&version_id);
    fs::create_dir_all(&dir)
        .map_err(|error| format!("创建实例目录失败（{}）：{error}", dir.display()))?;

    let mut json = serde_json::Map::new();
    json.insert("id".to_owned(), Value::String(version_id.clone()));
    json.insert("inheritsFrom".to_owned(), Value::String(parent));
    if let Some(main_class) = profile.main_class {
        json.insert("mainClass".to_owned(), Value::String(main_class));
    }
    if let Some(arguments) = profile.arguments {
        json.insert("arguments".to_owned(), arguments);
    }
    if let Some(time) = profile.release_time {
        json.insert("releaseTime".to_owned(), Value::String(time));
    } else if let Some(time) = profile.time {
        json.insert("releaseTime".to_owned(), Value::String(time));
    }
    json.insert("type".to_owned(), Value::String("release".to_owned()));
    json.insert("libraries".to_owned(), Value::Array(profile.libraries));

    let path = dir.join(format!("{version_id}.json"));
    let text = serde_json::to_string_pretty(&Value::Object(json))
        .map_err(|error| format!("写入加载器档案失败：{error}"))?;
    fs::write(&path, text).map_err(|error| format!("写入加载器档案失败：{error}"))?;

    addons::install_required(
        http,
        mirror,
        settings,
        task,
        kind,
        game_version,
        &version_id,
        isolated,
    )
    .await?;

    let libraries = download::libraries_of(&path)?;
    download::download_libraries(http, mirror, settings, task, libraries).await?;
    if !task.wants_run() {
        return Err(download::interrupted_reason(task).to_owned());
    }
    Ok(version_id)
}

fn require_parent(game_dir: &Path, game_version: &str) -> Result<(), String> {
    let parent = game_dir
        .join("versions")
        .join(game_version)
        .join(format!("{game_version}.json"));
    if parent.is_file() {
        return Ok(());
    }
    Err(format!(
        "需要先安装 {game_version} 原版，加载器只能叠加在已安装的版本上"
    ))
}

/// processors 是 Forge 自带的 java 程序，按目标版本要求挑一份能跑的运行时，过低会直接抛 UnsupportedClassVersionError。
fn required_java(game_version: &str) -> u32 {
    let mut parts = game_version.split('.');
    let major: u32 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(1);
    if major >= 2 {
        return 21;
    }
    let minor: u32 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    let patch: u32 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
    match minor {
        21..=99 => 21,
        20 if patch >= 5 => 21,
        18..=20 => 17,
        17 => 16,
        _ => 8,
    }
}

pub(crate) fn required_java_from_parent(game_dir: &Path, game_version: &str) -> u32 {
    let parent_json = game_dir
        .join("versions")
        .join(game_version)
        .join(format!("{game_version}.json"));
    let json = fs::read_to_string(&parent_json)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok());
    json.as_ref()
        .and_then(|value| value.pointer("/javaVersion/majorVersion"))
        .and_then(Value::as_u64)
        .map(|major| major as u32)
        .unwrap_or_else(|| required_java(game_version))
}

pub(crate) fn tail(text: &str, limit: usize) -> String {
    let trimmed = text.trim();
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= limit {
        return trimmed.to_owned();
    }
    chars[chars.len() - limit..].iter().collect()
}

async fn fetch_text(http: &reqwest::Client, url: &str) -> Result<String, String> {
    let response = http
        .get(url)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|error| format!("请求失败：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("请求失败：HTTP {}（{url}）", response.status()));
    }
    response
        .text()
        .await
        .map_err(|error| format!("读取响应失败：{error}"))
}

pub(crate) async fn fetch_first_text(
    http: &reqwest::Client,
    urls: &[String],
) -> Result<String, String> {
    let mut last_error = String::from("没有可用地址");
    for url in urls {
        match fetch_text(http, url).await {
            Ok(text) => return Ok(text),
            Err(error) => last_error = error,
        }
    }
    Err(last_error)
}

fn xml_versions(xml: &str) -> Vec<String> {
    let mut list = Vec::new();
    let mut rest = xml;
    while let Some(start) = rest.find("<version>") {
        let after = &rest[start + "<version>".len()..];
        let Some(end) = after.find("</version>") else {
            break;
        };
        list.push(after[..end].trim().to_owned());
        rest = &after[end + "</version>".len()..];
    }
    list
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mirror::MirrorKind;

    fn test_account() -> crate::account::LaunchAccount {
        crate::account::LaunchAccount {
            username: "Player".to_owned(),
            uuid: crate::account::offline_uuid("Player"),
            access_token: String::new(),
            account_type: "离线账户".to_owned(),
            server: String::new(),
        }
    }

    #[tokio::test]
    #[ignore]
    async fn fabric_list_through_app_client() {
        let http = crate::build_http_client(&crate::settings::Settings::default());
        match list_loaders(&http, "fabric", Some("26.3")).await {
            Ok(list) => println!("ok: {} versions, first={:?}", list.len(), list.first()),
            Err(error) => panic!("{error}"),
        }
    }

    #[tokio::test]
    #[ignore = "需要网络：实测各加载器版本列表"]
    async fn loader_lists_cover_supported_sources() {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(60))
            .build()
            .expect("client");
        let cases = [
            ("forge", "1.20.1"),
            ("neoforge", "1.21.1"),
            ("neoforge", "1.20.1"),
            ("fabric", "1.20.1"),
            ("quilt", "1.20.1"),
            ("legacyfabric", "1.12.2"),
            ("babric", "b1.7.3"),
            ("optifine", "1.12.2"),
            ("optifine", "1.20.1"),
            ("liteloader", "1.12.2"),
        ];
        for (loader, game_version) in cases {
            let list = list_loaders(&http, loader, Some(game_version))
                .await
                .unwrap_or_else(|error| panic!("{loader} {game_version}：{error}"));
            assert!(!list.is_empty(), "{loader} {game_version} 的版本列表为空");
            println!(
                "{loader} {game_version}: {} versions, first={} stable={}",
                list.len(),
                list[0].version,
                list[0].stable
            );
        }
    }

    #[tokio::test]
    async fn neoforge_version_maps_back_to_minecraft() {
        assert_eq!(neoforge_mc("21.1.72").as_deref(), Some("1.21.1"));
        assert_eq!(neoforge_mc("20.6.119").as_deref(), Some("1.20.6"));
        assert_eq!(neoforge_mc("21.0.167").as_deref(), Some("1.21"));
        assert_eq!(neoforge_mc("26.3.0.100").as_deref(), Some("26.3"));
        assert_eq!(neoforge_mc("26.1.2.125").as_deref(), Some("26.1.2"));
    }

    #[test]
    fn forge_build_normalizes_echo_and_prefix() {
        assert_eq!(forge_build("1.20.1", "47.4.0"), "47.4.0");
        assert_eq!(forge_build("1.20.1", "1.20.1-47.4.0"), "47.4.0");
        assert_eq!(
            forge_build("1.7.10", "1.7.10-10.13.4.1614-1.7.10"),
            "10.13.4.1614"
        );
        assert_eq!(forge_build("1.7.10", "10.13.4.1614"), "10.13.4.1614");
    }

    #[test]
    fn default_instance_ids_follow_loader_conventions() {
        assert_eq!(
            default_instance_id(LoaderKind::Fabric, "1.20.1", "0.16.9"),
            "fabric-loader-0.16.9-1.20.1"
        );
        assert_eq!(
            default_instance_id(LoaderKind::Forge, "1.20.1", "47.4.0"),
            "1.20.1-forge-47.4.0"
        );
        assert_eq!(
            default_instance_id(LoaderKind::NeoForge, "1.21.1", "21.1.72"),
            "neoforge-21.1.72"
        );
        assert_eq!(
            default_instance_id(LoaderKind::OptiFine, "1.12.2", "HD_U-C5"),
            "1.12.2-OptiFine_HD_U_C5"
        );
        assert_eq!(
            default_instance_id(LoaderKind::LiteLoader, "1.12.2", "1.12.2-SNAPSHOT"),
            "1.12.2-LiteLoader-1.12.2-SNAPSHOT"
        );
    }

    #[test]
    fn meta_urls_try_preferred_source_and_keep_fallback() {
        let fabric = loader_profile_urls(LoaderKind::Fabric, "1.20.1", "0.16.9", true);
        assert!(fabric[0].starts_with("https://bmclapi2.bangbang93.com/fabric-meta/v2/"));
        assert!(fabric[1].starts_with("https://meta.fabricmc.net/v2/"));
        let official = loader_profile_urls(LoaderKind::Quilt, "1.20.1", "0.23.1", true);
        assert!(official[0].starts_with("https://meta.quiltmc.org/v3/"));
        assert!(official[1].starts_with("https://bmclapi2.bangbang93.com/quilt-meta/v3/"));
        assert_eq!(
            loader_profile_urls(LoaderKind::Babric, "b1.7.3", "1.0.0", true),
            vec!["https://meta.babric.glass-launcher.net/v2/versions/loader/b1.7.3/1.0.0/profile/json"]
        );
    }

    #[tokio::test]
    async fn required_java_follows_minecraft_version() {
        assert_eq!(required_java("1.16.5"), 8);
        assert_eq!(required_java("1.17.1"), 16);
        assert_eq!(required_java("1.20.1"), 17);
        assert_eq!(required_java("1.20.6"), 21);
        assert_eq!(required_java("1.21.1"), 21);
        assert_eq!(required_java("26.3"), 21);
    }

    #[tokio::test]
    async fn xml_versions_reads_maven_metadata() {
        let xml = "<metadata><versioning><versions>\
            <version>1.20.1-47.2.0</version><version>1.20.1-47.4.0</version>\
            </versions></versioning></metadata>";
        assert_eq!(
            xml_versions(xml),
            vec!["1.20.1-47.2.0".to_owned(), "1.20.1-47.4.0".to_owned()]
        );
    }

    #[tokio::test]
    #[ignore = "需要网络、Java 与真实游戏目录，手动运行"]
    async fn install_neoforge_into_temp_dir() {
        let game_dir = std::env::var("TURF_TEST_GAME_DIR").expect("TURF_TEST_GAME_DIR");
        let mc = std::env::var("TURF_TEST_NEOFORGE_MC").unwrap_or_else(|_| "26.3".to_owned());
        let loader =
            std::env::var("TURF_TEST_NEOFORGE_VERSION").unwrap_or_else(|_| "26.3.0.100".to_owned());
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(900))
            .build()
            .expect("client");
        let mirror = Mirror {
            kind: MirrorKind::Official,
            base: String::new(),
        };
        let settings = Settings {
            game_dir: game_dir.clone(),
            ..Settings::default()
        };
        let id = install(&http, &mirror, &settings, "neoforge", &mc, &loader, None)
            .await
            .expect("install");
        let profile = Path::new(&game_dir)
            .join("versions")
            .join(&id)
            .join(format!("{id}.json"));
        assert!(profile.is_file(), "缺少 {id} 的实例档案");
    }

    #[tokio::test]
    #[ignore = "需要网络、Java 与真实游戏目录，手动运行"]
    async fn install_forge_into_temp_dir() {
        let game_dir = std::env::var("TURF_TEST_GAME_DIR").expect("TURF_TEST_GAME_DIR");
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(900))
            .build()
            .expect("client");
        let mirror = Mirror {
            kind: MirrorKind::Official,
            base: String::new(),
        };
        let settings = Settings {
            game_dir: game_dir.clone(),
            ..Settings::default()
        };
        let id = install(&http, &mirror, &settings, "forge", "1.20.1", "47.4.0", None)
            .await
            .expect("install");
        let profile = Path::new(&game_dir)
            .join("versions")
            .join(&id)
            .join(format!("{id}.json"));
        assert!(profile.is_file(), "缺少 {id} 的实例档案");
    }

    #[tokio::test]
    #[ignore = "需要网络与真实游戏目录，手动运行"]
    async fn install_legacy_forge_into_temp_dir() {
        let game_dir = std::env::var("TURF_TEST_GAME_DIR").expect("TURF_TEST_GAME_DIR");
        let mc = std::env::var("TURF_TEST_LEGACY_MC").unwrap_or_else(|_| "1.12.2".to_owned());
        let loader =
            std::env::var("TURF_TEST_LEGACY_VERSION").unwrap_or_else(|_| "14.23.5.2860".to_owned());
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(900))
            .build()
            .expect("client");
        let mirror = Mirror {
            kind: MirrorKind::Official,
            base: String::new(),
        };
        let settings = Settings {
            game_dir: game_dir.clone(),
            ..Settings::default()
        };
        let id = install(&http, &mirror, &settings, "forge", &mc, &loader, None)
            .await
            .expect("install");
        assert_eq!(id, format!("{mc}-forge-{loader}"));
        let profile = Path::new(&game_dir)
            .join("versions")
            .join(&id)
            .join(format!("{id}.json"));
        assert!(profile.is_file(), "缺少 {id} 的实例档案");
        let echo = format!("-{mc}");
        let forge_dir = if loader.ends_with(&echo) {
            format!("{mc}-{loader}")
        } else if ["1.7.10", "1.8", "1.8.8", "1.8.9", "1.9", "1.9.4"].contains(&mc.as_str()) {
            format!("{mc}-{loader}{echo}")
        } else {
            format!("{mc}-{loader}")
        };
        let bundled = Path::new(&game_dir)
            .join("libraries")
            .join("net/minecraftforge/forge")
            .join(&forge_dir)
            .join(format!("forge-{forge_dir}.jar"));
        assert!(
            bundled.is_file(),
            "Legacy Forge 安装器内置的 universal jar 应落盘到 {}",
            bundled.display()
        );
    }

    #[tokio::test]
    #[ignore = "需要网络与真实游戏目录，手动运行"]
    async fn install_fabric_into_temp_dir() {
        let game_dir = std::env::var("TURF_TEST_GAME_DIR").expect("TURF_TEST_GAME_DIR");
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(120))
            .build()
            .expect("client");
        let mirror = Mirror {
            kind: MirrorKind::Official,
            base: String::new(),
        };
        let settings = Settings {
            game_dir,
            mirror: "official".to_owned(),
            custom_mirror: String::new(),
            auto_mirror: false,
            connections: 8,
            verify_files: true,
            java_path: String::new(),
            username: "Player".to_owned(),
            memory_mb: 2048,
            list_mode: "paged".to_owned(),
            ..Settings::default()
        };
        let id = install(
            &http, &mirror, &settings, "fabric", "1.20.1", "0.16.9", None,
        )
        .await
        .expect("install");
        assert_eq!(id, "fabric-loader-0.16.9-1.20.1");
        let profile = Path::new(&settings.game_dir)
            .join("versions")
            .join(&id)
            .join(format!("{id}.json"));
        let text = std::fs::read_to_string(&profile).expect("profile");
        let json: Value = serde_json::from_str(&text).expect("json");
        assert_eq!(
            json.get("mainClass").and_then(Value::as_str),
            Some("net.fabricmc.loader.impl.launch.knot.KnotClient")
        );
        let libs = download::libraries_of(&profile).expect("libs");
        assert_eq!(libs.len(), 8);
    }

    #[tokio::test]
    #[ignore = "需要网络与真实游戏目录，手动运行"]
    async fn install_quilt_into_temp_dir() {
        let game_dir = std::env::var("TURF_TEST_GAME_DIR").expect("TURF_TEST_GAME_DIR");
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(120))
            .build()
            .expect("client");
        let mirror = Mirror {
            kind: MirrorKind::Official,
            base: String::new(),
        };
        let settings = Settings {
            game_dir,
            auto_mirror: false,
            connections: 8,
            verify_files: true,
            ..Settings::default()
        };
        let id = install(&http, &mirror, &settings, "quilt", "1.20.1", "0.23.1", None)
            .await
            .expect("install");
        assert_eq!(id, "quilt-loader-0.23.1-1.20.1");
        let profile = Path::new(&settings.game_dir)
            .join("versions")
            .join(&id)
            .join(format!("{id}.json"));
        assert!(profile.is_file(), "缺少 Quilt 版本 JSON");
        let mods = Path::new(&settings.game_dir)
            .join("versions")
            .join(&id)
            .join("mods");
        let has_qsl = fs::read_dir(&mods)
            .map(|entries| {
                entries.filter_map(Result::ok).any(|entry| {
                    let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                    name.ends_with(".jar") && (name.contains("qsl") || name.contains("qfapi"))
                })
            })
            .unwrap_or(false);
        assert!(has_qsl, "Quilt 实例应自动安装 qsl 前置");
    }

    #[tokio::test]
    #[ignore = "需要网络、Java 与真实 1.12.2/1.20.1 游戏目录，手动运行"]
    async fn install_optifine_into_temp_dir() {
        let game_dir = std::env::var("TURF_TEST_GAME_DIR").expect("TURF_TEST_GAME_DIR");
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(180))
            .build()
            .expect("client");
        let mirror = Mirror {
            kind: MirrorKind::Bmclapi,
            base: "https://bmclapi2.bangbang93.com".to_owned(),
        };
        let settings = Settings {
            game_dir: game_dir.clone(),
            auto_mirror: false,
            connections: 8,
            verify_files: false,
            java_path: String::new(),
            ..Settings::default()
        };
        let listed = list_loaders(&http, "optifine", Some("1.12.2"))
            .await
            .expect("list optifine");
        assert!(listed.iter().any(|entry| entry.version == "HD_U-C5"));
        let id = install(
            &http, &mirror, &settings, "optifine", "1.12.2", "HD_U-C5", None,
        )
        .await
        .expect("install optifine 1.12.2");
        assert_eq!(id, "1.12.2-OptiFine_HD_U_C5");
        let dir = Path::new(&game_dir).join("versions").join(&id);
        let json_path = dir.join(format!("{id}.json"));
        let json: Value =
            serde_json::from_str(&fs::read_to_string(&json_path).expect("json")).expect("parse");
        assert_eq!(json["mainClass"], "net.minecraft.launchwrapper.Launch");
        assert!(json["libraries"]
            .as_array()
            .expect("libraries")
            .iter()
            .any(|lib| lib["name"] == "optifine:OptiFine:1.12.2_HD_U_C5"));
        let patched = Path::new(&game_dir)
            .join("libraries/optifine/OptiFine/1.12.2_HD_U_C5/OptiFine-1.12.2_HD_U_C5.jar");
        assert!(patched.is_file(), "OptiFine Patcher 应生成优化库 JAR");
        assert!(dir.join(format!("{id}.jar")).is_file());
        let args = crate::launch::args::build(
            &crate::version::patch::build(&settings, &id).expect("patch"),
            &settings,
            &test_account(),
        )
        .expect("args");
        assert!(args
            .windows(2)
            .any(|pair| pair == ["--tweakClass", "optifine.OptiFineTweaker"]));
        assert!(args
            .iter()
            .any(|arg| arg.contains("OptiFine-1.12.2_HD_U_C5.jar")));

        // 现代 1.20.1：验证现代 arguments.game 追加与 Patcher 产物。
        let modern = install(
            &http, &mirror, &settings, "optifine", "1.20.1", "HD_U-I6", None,
        )
        .await
        .expect("install optifine 1.20.1");
        assert_eq!(modern, "1.20.1-OptiFine_HD_U_I6");
        let json: Value = serde_json::from_str(
            &fs::read_to_string(
                Path::new(&game_dir)
                    .join("versions")
                    .join(&modern)
                    .join(format!("{modern}.json")),
            )
            .expect("json"),
        )
        .expect("parse");
        assert!(json["arguments"]["game"]
            .as_array()
            .expect("args")
            .iter()
            .any(|value| value == "--tweakClass"));
        assert!(Path::new(&game_dir)
            .join("libraries/optifine/OptiFine/1.20.1_HD_U_I6/OptiFine-1.20.1_HD_U_I6.jar")
            .is_file());
    }

    #[tokio::test]
    #[ignore = "需要网络与真实 1.12.2 游戏目录，手动运行"]
    async fn install_liteloader_into_temp_dir() {
        let game_dir = std::env::var("TURF_TEST_GAME_DIR").expect("TURF_TEST_GAME_DIR");
        let mirror = Mirror {
            kind: MirrorKind::Bmclapi,
            base: "https://bmclapi2.bangbang93.com".to_owned(),
        };
        let settings = Settings {
            game_dir: game_dir.clone(),
            auto_mirror: false,
            connections: 8,
            verify_files: false,
            ..Settings::default()
        };
        // 与生产路径一致：使用带启动器 User-Agent 的共享 HTTP 客户端；BMCLAPI 部分跳转链拒绝默认 reqwest UA。
        let http = crate::build_http_client(&settings);
        let listed = list_loaders(&http, "liteloader", Some("1.12.2"))
            .await
            .expect("list liteloader");
        assert!(listed
            .iter()
            .any(|entry| entry.version == "1.12.2-SNAPSHOT"));
        let id = install(
            &http,
            &mirror,
            &settings,
            "liteloader",
            "1.12.2",
            "1.12.2-SNAPSHOT",
            None,
        )
        .await
        .expect("install liteloader");
        assert_eq!(id, "1.12.2-LiteLoader-1.12.2-SNAPSHOT");
        let dir = Path::new(&game_dir).join("versions").join(&id);
        let json: Value = serde_json::from_str(
            &fs::read_to_string(dir.join(format!("{id}.json"))).expect("json"),
        )
        .expect("parse");
        assert_eq!(json["mainClass"], "net.minecraft.launchwrapper.Launch");
        assert_eq!(json["inheritsFrom"], "1.12.2");
        assert!(json["minecraftArguments"]
            .as_str()
            .expect("legacy args")
            .contains("--tweakClass com.mumfrey.liteloader.launch.LiteLoaderTweaker"));
        let core = Path::new(&game_dir).join(
            "libraries/com/mumfrey/liteloader/1.12.2-SNAPSHOT/liteloader-1.12.2-SNAPSHOT.jar",
        );
        assert!(core.is_file(), "LiteLoader 核心 JAR 应落盘");
        assert!(Path::new(&game_dir)
            .join("libraries/org/ow2/asm/asm-all/5.2/asm-all-5.2.jar")
            .is_file());
        assert!(Path::new(&game_dir)
            .join("libraries/net/minecraft/launchwrapper/1.12/launchwrapper-1.12.jar")
            .is_file());
        let args = crate::launch::args::build(
            &crate::version::patch::build(&settings, &id).expect("patch"),
            &settings,
            &test_account(),
        )
        .expect("args");
        assert!(args.windows(2).any(|pair| {
            pair == [
                "--tweakClass",
                "com.mumfrey.liteloader.launch.LiteLoaderTweaker",
            ]
        }));
        assert!(args
            .iter()
            .any(|arg| arg.contains("liteloader-1.12.2-SNAPSHOT.jar")));
    }

    #[tokio::test]
    #[ignore = "需要网络与真实游戏目录，手动运行"]
    async fn install_legacyfabric_and_babric_into_temp_dir() {
        let game_dir = std::env::var("TURF_TEST_GAME_DIR").expect("TURF_TEST_GAME_DIR");
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(120))
            .build()
            .expect("client");
        let mirror = Mirror {
            kind: MirrorKind::Official,
            base: String::new(),
        };
        let settings = Settings {
            game_dir: game_dir.clone(),
            auto_mirror: false,
            connections: 8,
            verify_files: true,
            ..Settings::default()
        };
        let legacy = install(
            &http,
            &mirror,
            &settings,
            "legacyfabric",
            "1.12.2",
            "0.20.1",
            None,
        )
        .await
        .expect("legacyfabric install");
        assert_eq!(legacy, "fabric-loader-0.20.1-1.12.2");
        let babric = install(
            &http, &mirror, &settings, "babric", "b1.7.3", "0.20.1", None,
        )
        .await
        .expect("babric install");
        assert_eq!(babric, "fabric-loader-0.20.1-b1.7.3");
        for id in [legacy, babric] {
            let profile = Path::new(&game_dir)
                .join("versions")
                .join(&id)
                .join(format!("{id}.json"));
            assert!(profile.is_file(), "缺少 {id} 的版本 JSON");
        }
    }

    #[tokio::test]
    #[ignore = "需要网络、Java 与真实游戏目录，手动运行"]
    async fn install_forge_and_fabric_via_bmclapi() {
        let game_dir = std::env::var("TURF_TEST_BMCL_GAME_DIR").expect("TURF_TEST_BMCL_GAME_DIR");
        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(900))
            .build()
            .expect("client");
        let settings = Settings {
            game_dir,
            mirror: "bmclapi".to_owned(),
            auto_mirror: false,
            connections: 8,
            verify_files: true,
            ..Settings::default()
        };
        let mirror = Mirror::from_settings(&settings);
        assert_eq!(mirror.kind, MirrorKind::Bmclapi);

        let forge = install(
            &http,
            &mirror,
            &settings,
            "forge",
            "1.20.1",
            "47.4.0",
            Some("forge-bmclapi"),
        )
        .await
        .expect("forge via bmclapi");
        assert_eq!(forge, "forge-bmclapi");

        let fabric = install(
            &http,
            &mirror,
            &settings,
            "fabric",
            "1.20.1",
            "0.16.9",
            Some("fabric-bmclapi"),
        )
        .await
        .expect("fabric via bmclapi");
        assert_eq!(fabric, "fabric-bmclapi");
        let profile = Path::new(&settings.game_dir)
            .join("versions")
            .join(&forge)
            .join("forge-bmclapi.json");
        assert!(profile.is_file(), "缺少 BMCLAPI 安装的 Forge 版本 JSON");
    }

    #[test]
    fn loader_kind_roundtrips_and_rejects_unknown() {
        for id in [
            "fabric",
            "quilt",
            "forge",
            "neoforge",
            "legacyfabric",
            "babric",
            "optifine",
            "liteloader",
        ] {
            assert_eq!(LoaderKind::parse(id).expect("parse").id(), id);
        }
        assert_eq!(LoaderKind::parse("Fabric").expect("case").id(), "fabric");
        assert!(LoaderKind::parse("cleanroom").is_err());
        assert!(LoaderKind::parse("unknown-loader").is_err());
        assert!(LoaderKind::Forge.uses_installer());
        assert!(LoaderKind::NeoForge.uses_installer());
        assert!(!LoaderKind::Fabric.uses_installer());
        assert!(!LoaderKind::LegacyFabric.uses_installer());
        assert!(!LoaderKind::Babric.uses_installer());
        assert!(!LoaderKind::OptiFine.uses_installer());
        assert!(!LoaderKind::LiteLoader.uses_installer());
    }
}
