use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    time::UNIX_EPOCH,
};

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResourceFile {
    pub id: String,
    pub name: String,
    pub path: String,
    pub size: u64,
    pub enabled: bool,
    pub modified: u64,
    pub version: String,
    pub description: String,
    /// mod 声明的目标版本范围（来自 mods.toml 的 minecraft 依赖），空表示未声明。
    pub mc_requirement: String,
    /// 与当前实例的游戏版本、加载器是否匹配；非 mod 资源恒为 true。
    pub compatible: bool,
    /// 资源安装时记录的项目图标；本地已有文件没有元数据时为 None。
    pub icon_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldInfo {
    pub id: String,
    pub name: String,
    pub path: String,
    pub size: u64,
    pub modified: u64,
    pub mode: String,
    pub version: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceOverview {
    pub version_id: String,
    pub path: String,
    pub size: u64,
    pub modified: u64,
    pub loader: String,
    pub has_jar: bool,
    /// 版本隔离：实例使用独立的 gameDir，mod / 存档 / 资源包互不影响。
    pub isolated: bool,
    /// 整合包资源图标；原版实例为空，前端回退到版本图标。
    pub icon_url: Option<String>,
}

/// 实例级配置文件名，放在 `versions/<id>/` 下，随实例目录一起删除。
const INSTANCE_META: &str = "turf.json";

/// 资源分类与目录名的唯一映射：读取、统计与后续操作都从这里取，避免各处硬编码。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResourceKind {
    Mod,
    ResourcePack,
    Shader,
    Datapack,
}

impl ResourceKind {
    pub fn dir(self) -> &'static str {
        match self {
            Self::Mod => "mods",
            Self::ResourcePack => "resourcepacks",
            Self::Shader => "shaderpacks",
            Self::Datapack => "datapacks",
        }
    }

    /// 只有 mod 需要按 Minecraft 版本与加载器过滤兼容性。
    pub fn checks_compat(self) -> bool {
        self == Self::Mod
    }
}

fn instance_path(game_dir: &Path, version_id: &str) -> Option<PathBuf> {
    let id = safe_component(version_id).ok()?;
    Some(game_dir.join("versions").join(id))
}

/// 读取旧版 `turf.json` 的隔离标记；现在所有实例都按实例目录运行，仅用于兼容旧配置与测试。
#[allow(dead_code)]
pub fn is_isolated(game_dir: &Path, version_id: &str) -> bool {
    instance_path(game_dir, version_id)
        .map(|dir| dir.join(INSTANCE_META))
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|json| json.get("isolated").and_then(serde_json::Value::as_bool))
        .unwrap_or(false)
}

/// 写入隔离标记；只改 turf.json，不动版本档案。
pub fn set_isolated(game_dir: &Path, version_id: &str, isolated: bool) -> Result<(), String> {
    let dir = instance_path(game_dir, version_id).ok_or("实例名无效")?;
    if !dir.is_dir() {
        return Err("实例不存在".to_owned());
    }
    let path = dir.join(INSTANCE_META);
    let mut json = fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .unwrap_or_else(|| serde_json::Value::Object(Default::default()));
    let object = json
        .as_object_mut()
        .ok_or("实例配置文件损坏，无法写入隔离设置")?;
    object.insert("isolated".to_owned(), serde_json::Value::Bool(isolated));
    let text = serde_json::to_string_pretty(&json)
        .map_err(|error| format!("序列化实例配置失败：{error}"))?;
    fs::write(&path, text).map_err(|error| format!("写入实例配置失败：{error}"))
}

/// 读取实例图标 URL；没有写 turf.json 时返回 None。
pub fn icon_of(game_dir: &Path, version_id: &str) -> Option<String> {
    instance_path(game_dir, version_id)
        .map(|dir| dir.join(INSTANCE_META))
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|json| {
            json.get("iconUrl")
                .and_then(serde_json::Value::as_str)
                .map(str::to_owned)
        })
}

/// 写入/清除整合包图标；url 为空时删除字段。
pub fn set_icon(game_dir: &Path, version_id: &str, url: Option<&str>) -> Result<(), String> {
    let dir = instance_path(game_dir, version_id).ok_or("实例名无效")?;
    if !dir.is_dir() {
        return Err("实例不存在".to_owned());
    }
    let path = dir.join(INSTANCE_META);
    let mut json = fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .unwrap_or_else(|| serde_json::Value::Object(Default::default()));
    let object = json
        .as_object_mut()
        .ok_or("实例配置文件损坏，无法写入图标")?;
    match url.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => {
            object.insert(
                "iconUrl".to_owned(),
                serde_json::Value::String(value.to_owned()),
            );
        }
        None => {
            object.remove("iconUrl");
        }
    }
    let text = serde_json::to_string_pretty(&json)
        .map_err(|error| format!("序列化实例配置失败：{error}"))?;
    fs::write(&path, text).map_err(|error| format!("写入实例配置失败：{error}"))
}

/// 旧版显式写入 `isolated: false` 的实例继续共享全局游戏目录；缺失标记或标记为 true
/// 的实例使用 `versions/<id>`。这样旧存档仍可见，新实例保持默认隔离。
fn legacy_shared_root(game_dir: &Path, version_id: &str) -> bool {
    instance_path(game_dir, version_id)
        .map(|dir| dir.join(INSTANCE_META))
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|json| json.get("isolated").and_then(serde_json::Value::as_bool))
        == Some(false)
}

pub fn game_root(game_dir: &Path, version_id: &str) -> Option<PathBuf> {
    let instance = instance_path(game_dir, version_id)?;
    if legacy_shared_root(game_dir, version_id) {
        Some(game_dir.to_path_buf())
    } else {
        Some(instance)
    }
}

/// 前端资源类别 → 目录名。与 `ResourceKind` 共用映射，避免安装目录与扫描目录漂移。
fn kind_dir(kind: &str) -> Option<&'static str> {
    match kind {
        "mod" => Some(ResourceKind::Mod.dir()),
        "resourcepack" => Some(ResourceKind::ResourcePack.dir()),
        "shader" => Some(ResourceKind::Shader.dir()),
        "datapack" => Some(ResourceKind::Datapack.dir()),
        _ => None,
    }
}

/// 实例接收社区资源的目录。隔离实例落在 `versions/<id>/<dir>`，未隔离落全局 `gameDir/<dir>`。
pub fn resource_dir(game_dir: &Path, version_id: &str, kind: &str) -> Result<PathBuf, String> {
    let dir = kind_dir(kind).ok_or_else(|| format!("未知资源类别：{kind}"))?;
    let instance = instance_path(game_dir, version_id).ok_or("实例名无效")?;
    if !instance.is_dir() {
        return Err("实例不存在".to_owned());
    }
    let root = game_root(game_dir, version_id).unwrap_or_else(|| game_dir.to_path_buf());
    let target = root.join(dir);
    fs::create_dir_all(&target).map_err(|error| format!("无法创建资源目录：{error}"))?;
    // 建得出目录不代表写得进文件：安全软件拦写盘时只会在这里暴露，提前报比下载到一半失败清楚。
    let probe = target.join(".turf-write-probe");
    fs::write(&probe, b"")
        .map_err(|error| format!("资源目录不可写（可能被安全软件拦截）：{error}"))?;
    let _ = fs::remove_file(&probe);
    Ok(target)
}

/// 实例级设置覆盖：只记录与全局不同的项，缺省表示沿用全局预设。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct InstanceOverride {
    pub memory_mb: Option<u32>,
    pub java_path: Option<String>,
    pub java_args: Option<String>,
}

/// 读取实例覆盖；文件缺失、字段损坏或值类型不对时回退为空覆盖。
pub fn override_of(game_dir: &Path, version_id: &str) -> InstanceOverride {
    instance_path(game_dir, version_id)
        .map(|dir| dir.join(INSTANCE_META))
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|json| json.get("settings").cloned())
        .and_then(|value| serde_json::from_value::<InstanceOverride>(value).ok())
        .unwrap_or_default()
}

/// 写入实例覆盖；全为空时移除 `settings` 块，回到纯全局预设。
pub fn set_override(
    game_dir: &Path,
    version_id: &str,
    value: &InstanceOverride,
) -> Result<(), String> {
    let dir = instance_path(game_dir, version_id).ok_or("实例名无效")?;
    if !dir.is_dir() {
        return Err("实例不存在".to_owned());
    }
    let path = dir.join(INSTANCE_META);
    let mut json = fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .unwrap_or_else(|| serde_json::Value::Object(Default::default()));
    let object = json
        .as_object_mut()
        .ok_or("实例配置文件损坏，无法写入设置")?;

    let mut settings = serde_json::Map::new();
    if let Some(memory) = value.memory_mb {
        settings.insert("memoryMb".to_owned(), serde_json::json!(memory));
    }
    if let Some(java_path) = value
        .java_path
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        settings.insert("javaPath".to_owned(), serde_json::json!(java_path));
    }
    if let Some(java_args) = value
        .java_args
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        settings.insert("javaArgs".to_owned(), serde_json::json!(java_args));
    }

    if settings.is_empty() {
        object.remove("settings");
    } else {
        object.insert("settings".to_owned(), serde_json::Value::Object(settings));
    }

    let text = serde_json::to_string_pretty(&json)
        .map_err(|error| format!("序列化实例配置失败：{error}"))?;
    fs::write(&path, text).map_err(|error| format!("写入实例配置失败：{error}"))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceResources {
    pub mods: Vec<ResourceFile>,
    pub resourcepacks: Vec<ResourceFile>,
    pub shaders: Vec<ResourceFile>,
    pub datapacks: Vec<ResourceFile>,
    pub worlds: Vec<WorldInfo>,
    pub logs: Vec<String>,
    pub options: BTreeMap<String, String>,
}

fn modified(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn dir_size(path: &Path) -> u64 {
    let Ok(entries) = fs::read_dir(path) else {
        return 0;
    };
    entries
        .filter_map(Result::ok)
        .map(|entry| {
            let path = entry.path();
            if path.is_dir() {
                dir_size(&path)
            } else {
                entry.metadata().map(|meta| meta.len()).unwrap_or(0)
            }
        })
        .sum()
}

fn safe_component(value: &str) -> Result<&str, String> {
    if value.is_empty()
        || value == "."
        || value == ".."
        || value.contains('/')
        || value.contains('\\')
        || value.contains(':')
    {
        Err("路径名称无效".to_owned())
    } else {
        Ok(value)
    }
}

fn version_json(game_dir: &Path, version_id: &str) -> Value {
    let path = game_dir
        .join("versions")
        .join(version_id)
        .join(format!("{version_id}.json"));
    fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or(Value::Null)
}

fn mc_version(json: &Value, version_id: &str) -> String {
    let raw = json
        .get("inheritsFrom")
        .and_then(Value::as_str)
        .or_else(|| json.get("id").and_then(Value::as_str))
        .unwrap_or(version_id);
    let head = raw.split('-').next().unwrap_or(raw);
    if is_version_number(head) {
        return head.to_owned();
    }
    // `fabric-loader-0.16.9-1.20.1` 这类没有 inheritsFrom 的目录名，取最后一段版本号，
    // 否则会把加载器名当成 Minecraft 版本，导致 mod 的版本约束全部失效。
    raw.split(|character: char| !(character.is_ascii_digit() || character == '.'))
        .map(|part| part.trim_matches('.'))
        .filter(|part| !part.is_empty() && is_version_number(part))
        .next_back()
        .map(str::to_owned)
        .unwrap_or_else(|| raw.to_owned())
}

fn is_version_number(text: &str) -> bool {
    let mut parts = text.split('.');
    let Some(major) = parts.next() else {
        return false;
    };
    if major.is_empty() || !major.bytes().all(|byte| byte.is_ascii_digit()) {
        return false;
    }
    let rest = parts.collect::<Vec<_>>();
    !rest.is_empty()
        && rest
            .iter()
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

pub fn overview(game_dir: &Path, version_id: &str) -> Result<InstanceOverview, String> {
    let dir = game_dir.join("versions").join(safe_component(version_id)?);
    let json = version_json(game_dir, version_id);
    Ok(InstanceOverview {
        version_id: version_id.to_owned(),
        path: dir.to_string_lossy().into_owned(),
        size: dir_size(&dir),
        modified: modified(&dir),
        loader: crate::download::loader_of(game_dir, version_id, &json),
        has_jar: crate::download::client_jar_present(
            &game_dir.join("versions"),
            version_id,
            Some(&json),
        ),
        isolated: !legacy_shared_root(game_dir, version_id),
        icon_url: icon_of(game_dir, version_id),
    })
}

/// 从资源文件自身提取特色图标：资源包用 pack.png，mod 用 fabric/quilt/forge 声明的图标。
fn resource_icon(path: &Path) -> Option<String> {
    let modified = fs::metadata(path)
        .ok()
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    let key = (path.to_path_buf(), modified);
    let cache = ICON_CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    if let Some(hit) = cache
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(&key)
        .cloned()
    {
        return hit;
    }
    let value = extract_icon(path);
    cache
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .insert(key, value.clone());
    value
}

static ICON_CACHE: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<(std::path::PathBuf, u64), Option<String>>>,
> = std::sync::OnceLock::new();

fn extract_icon(path: &Path) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    let candidate = icon_entry(&mut archive)?;
    let mut entry = archive.by_name(&candidate).ok()?;
    // 图标只用于列表缩略展示，过大的源图直接放弃，避免 IPC 负载膨胀。
    if entry.size() > 96 * 1024 {
        return None;
    }
    let mut bytes = Vec::with_capacity(entry.size() as usize);
    std::io::Read::read_to_end(&mut entry, &mut bytes).ok()?;
    if bytes.is_empty() {
        return None;
    }
    let lower = candidate.to_lowercase();
    let mime = if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else {
        "image/png"
    };
    Some(format!("data:{mime};base64,{}", base64_encode(&bytes)))
}

fn icon_entry(archive: &mut zip::ZipArchive<fs::File>) -> Option<String> {
    // 资源包 / 光影包 / 数据包的标准图标。
    if read_entry_text(archive, "pack.png").is_some() {
        return Some("pack.png".to_owned());
    }
    // Fabric / Quilt 的元数据。
    for meta in ["fabric.mod.json", "quilt.mod.json"] {
        if let Some(text) = read_entry_text(archive, meta) {
            if let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) {
                // Fabric 的 icon 可以是字符串，也可以是按尺寸分组的对象。
                let icon = json.get("icon").and_then(|value| match value {
                    serde_json::Value::String(value) => Some(value.as_str()),
                    serde_json::Value::Object(map) => {
                        map.values().find_map(serde_json::Value::as_str)
                    }
                    _ => None,
                });
                if let Some(icon) = icon {
                    let icon = icon.trim_start_matches('/').to_owned();
                    if !icon.is_empty() && read_entry_text(archive, &icon).is_some() {
                        return Some(icon);
                    }
                }
            }
        }
    }
    // Forge / NeoForge 的 logoFile。
    for meta in ["META-INF/mods.toml", "META-INF/neoforge.mods.toml"] {
        if let Some(text) = read_entry_text(archive, meta) {
            for line in text.lines() {
                let line = line.trim();
                if let Some(rest) = line.strip_prefix("logoFile") {
                    let value = rest
                        .trim_start_matches(|c: char| c == '=' || c.is_whitespace())
                        .trim_matches('"')
                        .trim_matches('\'')
                        .trim_start_matches('/')
                        .to_owned();
                    if !value.is_empty() && read_entry_text(archive, &value).is_some() {
                        return Some(value);
                    }
                }
            }
        }
    }
    // 兜底：根目录常见图标名。
    for name in ["icon.png", "logo.png", "icon.jpg", "logo.jpg"] {
        if read_entry_text(archive, name).is_some() {
            return Some(name.to_owned());
        }
    }
    None
}

fn read_entry_text(archive: &mut zip::ZipArchive<fs::File>, name: &str) -> Option<String> {
    let mut entry = archive.by_name(name).ok()?;
    if entry.size() > 512 * 1024 {
        return None;
    }
    let mut bytes = Vec::with_capacity(entry.size() as usize);
    std::io::Read::read_to_end(&mut entry, &mut bytes).ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((n >> 6) & 63) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(n & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn resources_in(dir: &Path, kind: ResourceKind, mc: &str, loader: &str) -> Vec<ResourceFile> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut result = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_file() {
                return None;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let lower = name.to_lowercase();
            if !(lower.ends_with(".jar") || lower.ends_with(".zip") || lower.ends_with(".disabled"))
            {
                return None;
            }
            let meta = entry.metadata().ok()?;
            let enabled = !lower.ends_with(".disabled");
            let display_name = name.strip_suffix(".disabled").unwrap_or(&name).to_owned();
            let info = if lower.ends_with(".jar") || lower.ends_with(".jar.disabled") {
                jar_metadata(&path)
            } else {
                JarMeta::default()
            };
            let compatible = if !kind.checks_compat() || (mc.is_empty() && loader.is_empty()) {
                true
            } else {
                info.compatible(mc, loader)
            };
            Some(ResourceFile {
                id: name.clone(),
                name: display_name,
                path: path.to_string_lossy().into_owned(),
                size: meta.len(),
                enabled,
                modified: modified(&path),
                version: info.version,
                description: info.description,
                mc_requirement: info.mc_range,
                compatible,
                icon_url: resource_icon(&path),
            })
        })
        .collect::<Vec<_>>();
    result.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    result
}

#[derive(Default, Clone)]
struct JarMeta {
    version: String,
    description: String,
    mc_range: String,
    /// forge / neoforge / fabric / quilt；空表示认不出加载器元数据。
    kind: &'static str,
}

impl JarMeta {
    fn compatible(&self, mc: &str, loader: &str) -> bool {
        if self.kind.is_empty() {
            return true;
        }
        let family = match loader {
            "NeoForge" => self.kind == "neoforge" || self.kind == "forge",
            "Forge" => self.kind == "forge",
            "Fabric" => self.kind == "fabric",
            "Quilt" => self.kind == "quilt" || self.kind == "fabric",
            _ => false,
        };
        if !family {
            return false;
        }
        if self.mc_range.is_empty() {
            return true;
        }
        range_allows(&self.mc_range, mc)
    }
}

fn version_key(value: &str) -> Vec<u32> {
    let mut parts: Vec<u32> = value
        .trim()
        .trim_start_matches(['v', 'V'])
        .split(|character: char| !character.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .filter_map(|part| part.parse().ok())
        .collect();
    // 1.20 与 1.20.0 视为同一版本，去掉末尾的 0 再比较。
    while parts.len() > 1 && parts.last() == Some(&0) {
        parts.pop();
    }
    parts
}

/// 判断 Minecraft 版本是否满足资源声明的范围。同时兼容 Forge/NeoForge 的 Maven 区间
/// （`[1.20.1,1.21)`、`[1.20.1]`）与 Fabric/Quilt 的 SemVer 谓词（`>=1.20 <1.21`、`~1.20.1`、`1.20.x`、`||`）。
fn range_allows(range: &str, mc: &str) -> bool {
    let target = version_key(mc);
    if target.is_empty() {
        return true;
    }
    let expr = range.trim();
    if expr.is_empty() {
        return true;
    }
    expr.split("||").any(|alternative| {
        let alternative = alternative.trim();
        if alternative.is_empty() {
            return true;
        }
        if alternative.starts_with('[') || alternative.starts_with('(') {
            maven_range_allows(alternative, &target)
        } else {
            alternative
                .split(|character: char| character.is_whitespace() || character == ',')
                .filter(|part| !part.is_empty())
                .all(|part| predicate_allows(part.trim(), &target))
        }
    })
}

fn maven_range_allows(expr: &str, target: &[u32]) -> bool {
    // 兼容多个区间并集：[1.18,1.19),[1.20,1.21)
    let mut rest = expr.trim();
    let mut matched = false;
    while !rest.is_empty() {
        let Some(first) = rest.chars().next() else {
            break;
        };
        if first == ',' || first.is_whitespace() {
            rest = rest[first.len_utf8()..].trim_start();
            continue;
        }
        if first != '[' && first != '(' {
            return false;
        }
        let Some(offset) = rest[1..].find(|character| character == ']' || character == ')') else {
            return false;
        };
        let end = 1 + offset;
        let group = &rest[..=end];
        let inside = &rest[1..end];
        if maven_group_allows(group, inside, target) {
            matched = true;
        }
        rest = rest[end + 1..].trim_start();
    }
    matched
}

fn maven_group_allows(group: &str, inside: &str, target: &[u32]) -> bool {
    let lower_inclusive = group.starts_with('[');
    let upper_inclusive = group.ends_with(']');
    let mut bounds = inside.splitn(2, ',');
    let low = bounds.next().unwrap_or("").trim();
    let Some(high) = bounds.next() else {
        // [1.20.1] 表示精确版本，不是前缀。
        let exact = version_key(low);
        return !exact.is_empty() && target == exact.as_slice();
    };
    let high = high.trim();
    if !low.is_empty() {
        let bound = version_key(low);
        if bound.is_empty() {
            return false;
        }
        let ordering = target.cmp(bound.as_slice());
        let allowed = if lower_inclusive {
            ordering.is_ge()
        } else {
            ordering.is_gt()
        };
        if !allowed {
            return false;
        }
    }
    if !high.is_empty() {
        let bound = version_key(high);
        if bound.is_empty() {
            return false;
        }
        let ordering = target.cmp(bound.as_slice());
        let allowed = if upper_inclusive {
            ordering.is_le()
        } else {
            ordering.is_lt()
        };
        if !allowed {
            return false;
        }
    }
    true
}

fn predicate_allows(predicate: &str, target: &[u32]) -> bool {
    let text = predicate.trim();
    if text.is_empty() || text == "*" || text.eq_ignore_ascii_case("x") {
        return true;
    }
    if let Some(rest) = text.strip_prefix(">=") {
        let bound = version_key(rest);
        return !bound.is_empty() && target >= bound.as_slice();
    }
    if let Some(rest) = text.strip_prefix("<=") {
        let bound = version_key(rest);
        return !bound.is_empty() && target <= bound.as_slice();
    }
    if let Some(rest) = text.strip_prefix('>') {
        let bound = version_key(rest);
        return !bound.is_empty() && target > bound.as_slice();
    }
    if let Some(rest) = text.strip_prefix('<') {
        let bound = version_key(rest);
        return !bound.is_empty() && target < bound.as_slice();
    }
    if let Some(rest) = text.strip_prefix('=') {
        return wildcard_matches(rest.trim(), target);
    }
    if let Some(rest) = text.strip_prefix('~') {
        let base = version_key(rest);
        if base.is_empty() {
            return false;
        }
        let upper = if base.len() >= 2 {
            vec![base[0], base[1] + 1]
        } else {
            vec![base[0] + 1]
        };
        return target >= base.as_slice() && target < upper.as_slice();
    }
    if let Some(rest) = text.strip_prefix('^') {
        let base = version_key(rest);
        if base.is_empty() {
            return false;
        }
        let upper = if base[0] > 0 {
            vec![base[0] + 1]
        } else if base.len() >= 2 {
            vec![0, base[1] + 1]
        } else {
            vec![1]
        };
        return target >= base.as_slice() && target < upper.as_slice();
    }
    wildcard_matches(text, target)
}

fn wildcard_matches(pattern: &str, target: &[u32]) -> bool {
    let text = pattern.trim().trim_start_matches(['v', 'V']);
    if text.is_empty() {
        return false;
    }
    let parts: Vec<&str> = text.split('.').collect();
    let wildcard = parts
        .iter()
        .any(|part| *part == "x" || *part == "X" || *part == "*");
    if wildcard {
        for (index, part) in parts.iter().enumerate() {
            if *part == "x" || *part == "X" || *part == "*" {
                continue;
            }
            let Ok(wanted) = part.parse::<u32>() else {
                return false;
            };
            if target.get(index).copied().unwrap_or(0) != wanted {
                return false;
            }
        }
        return true;
    }
    let exact = version_key(text);
    !exact.is_empty() && target == exact.as_slice()
}

fn toml_value(line: &str) -> String {
    line.split('=')
        .nth(1)
        .map(|value| {
            value
                .split('#')
                .next()
                .unwrap_or(value)
                .trim()
                .trim_matches('"')
                .to_owned()
        })
        .unwrap_or_default()
}

fn mc_range(text: &str) -> String {
    let mut inside = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("[[") {
            inside = false;
            continue;
        }
        if trimmed.starts_with("modId") {
            inside = toml_value(trimmed) == "minecraft";
            continue;
        }
        if inside && trimmed.starts_with("versionRange") {
            return toml_value(trimmed);
        }
    }
    String::new()
}

fn jar_metadata(path: &Path) -> JarMeta {
    let modified = fs::metadata(path)
        .ok()
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs())
        .unwrap_or(0);
    let key = (path.to_path_buf(), modified);
    let cache =
        JAR_META_CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    if let Some(hit) = cache
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .get(&key)
        .cloned()
    {
        return hit;
    }
    let value = read_jar_metadata(path);
    cache
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .insert(key, value.clone());
    value
}

static JAR_META_CACHE: std::sync::OnceLock<
    std::sync::Mutex<std::collections::HashMap<(std::path::PathBuf, u64), JarMeta>>,
> = std::sync::OnceLock::new();

/// Fabric：`depends.minecraft` 是版本谓词字符串（少数写成字符串数组，按「或」处理）。
fn fabric_mc_range(value: &Value) -> String {
    match value.pointer("/depends/minecraft") {
        Some(Value::String(text)) => text.trim().to_owned(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join(" || "),
        _ => String::new(),
    }
}

/// Quilt：`quilt_loader.depends` 中 `id == "minecraft"` 的条目，约束字段是 `versions`。
fn quilt_mc_range(value: &Value) -> String {
    let Some(depends) = value.pointer("/quilt_loader/depends") else {
        return String::new();
    };
    let constraint = |item: &Value| -> Option<String> {
        if item.get("id").and_then(Value::as_str) != Some("minecraft") {
            return None;
        }
        item.get("versions")
            .or_else(|| item.get("version"))
            .and_then(Value::as_str)
            .map(|text| text.trim().to_owned())
            .filter(|text| !text.is_empty())
    };
    match depends {
        Value::Array(items) => items.iter().find_map(constraint).unwrap_or_default(),
        Value::Object(map) => map
            .get("minecraft")
            .and_then(Value::as_str)
            .map(|text| text.trim().to_owned())
            .unwrap_or_default(),
        _ => String::new(),
    }
}

fn read_jar_metadata(path: &Path) -> JarMeta {
    let Ok(file) = fs::File::open(path) else {
        return JarMeta::default();
    };
    let Ok(mut archive) = zip::ZipArchive::new(file) else {
        return JarMeta::default();
    };
    for name in [
        "fabric.mod.json",
        "quilt.mod.json",
        "META-INF/mods.toml",
        "META-INF/neoforge.mods.toml",
        "mcmod.info",
        "pack.mcmeta",
    ] {
        let Ok(mut entry) = archive.by_name(name) else {
            continue;
        };
        let mut text = String::new();
        if std::io::Read::read_to_string(&mut entry, &mut text).is_err() {
            continue;
        }
        if name.ends_with(".toml") {
            let version = text
                .lines()
                .find(|line| line.trim_start().starts_with("version="))
                .map(|line| toml_value(line.trim()))
                .unwrap_or_default();
            return JarMeta {
                version,
                description: String::new(),
                mc_range: mc_range(&text),
                kind: if name.contains("neoforge") {
                    "neoforge"
                } else {
                    "forge"
                },
            };
        }
        if let Ok(value) = serde_json::from_str::<Value>(&text) {
            let version = value
                .get("version")
                .and_then(Value::as_str)
                .or_else(|| value.pointer("/mods/0/version").and_then(Value::as_str))
                .or_else(|| {
                    value
                        .pointer("/quilt_loader/version")
                        .and_then(Value::as_str)
                })
                .or_else(|| {
                    value
                        .pointer("/pack/pack_format")
                        .and_then(Value::as_i64)
                        .map(|_| "")
                })
                .unwrap_or_default()
                .to_owned();
            let description = value
                .get("description")
                .and_then(Value::as_str)
                .or_else(|| value.pointer("/pack/description").and_then(Value::as_str))
                .unwrap_or_default()
                .to_owned();
            let kind = match name {
                "fabric.mod.json" => "fabric",
                "quilt.mod.json" => "quilt",
                _ => "",
            };
            let mc_range = match name {
                "fabric.mod.json" => fabric_mc_range(&value),
                "quilt.mod.json" => quilt_mc_range(&value),
                _ => String::new(),
            };
            return JarMeta {
                version,
                description,
                mc_range,
                kind,
            };
        }
    }
    JarMeta::default()
}

fn worlds(game_dir: &Path) -> Vec<WorldInfo> {
    let dir = game_dir.join("saves");
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut result = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            if !path.is_dir() || !path.join("level.dat").is_file() {
                return None;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            Some(WorldInfo {
                id: name.clone(),
                name,
                path: path.to_string_lossy().into_owned(),
                size: dir_size(&path),
                modified: modified(&path.join("level.dat")),
                mode: "本地世界".to_owned(),
                version: String::new(),
            })
        })
        .collect::<Vec<_>>();
    result.sort_by(|a, b| b.modified.cmp(&a.modified));
    result
}

fn logs(game_dir: &Path) -> Vec<String> {
    let path = game_dir.join("logs").join("latest.log");
    let text = fs::read_to_string(path).unwrap_or_default();
    let lines = text.lines().map(str::to_owned).collect::<Vec<_>>();
    let start = lines.len().saturating_sub(1000);
    lines[start..].to_vec()
}

fn options(game_dir: &Path) -> BTreeMap<String, String> {
    let text = fs::read_to_string(game_dir.join("options.txt")).unwrap_or_default();
    text.lines()
        .filter_map(|line| line.split_once(':'))
        .map(|(key, value)| (key.to_owned(), value.to_owned()))
        .collect()
}

pub fn resources(game_dir: &Path, version_id: &str) -> InstanceResources {
    let json = version_json(game_dir, version_id);
    let mc = mc_version(&json, version_id);
    let loader = crate::download::loader_of(game_dir, version_id, &json);
    // 隔离实例从自己的目录读资源，未隔离走全局 .minecraft。
    let root = game_root(game_dir, version_id).unwrap_or_else(|| game_dir.to_path_buf());
    let mut result = InstanceResources {
        mods: resources_in(
            &root.join(ResourceKind::Mod.dir()),
            ResourceKind::Mod,
            &mc,
            &loader,
        ),
        resourcepacks: resources_in(
            &root.join(ResourceKind::ResourcePack.dir()),
            ResourceKind::ResourcePack,
            "",
            "",
        ),
        shaders: resources_in(
            &root.join(ResourceKind::Shader.dir()),
            ResourceKind::Shader,
            "",
            "",
        ),
        datapacks: resources_in(
            &root.join(ResourceKind::Datapack.dir()),
            ResourceKind::Datapack,
            "",
            "",
        ),
        worlds: worlds(&root),
        logs: logs(&root),
        options: options(&root),
    };
    let icons = resource_icons(game_dir, version_id);
    if !icons.is_empty() {
        for file in result
            .mods
            .iter_mut()
            .chain(result.resourcepacks.iter_mut())
            .chain(result.shaders.iter_mut())
            .chain(result.datapacks.iter_mut())
        {
            // 文件自带的图标优先；没有时才用资源中心安装时记录的图标。
            if file.icon_url.is_none() {
                if let Some(url) = icons.get(&file.name) {
                    file.icon_url = Some(url.clone());
                }
            }
        }
    }
    result
}

/// 读取实例 `turf.json` 中的资源图标映射：文件名 → 项目图标 URL。
fn resource_icons(game_dir: &Path, version_id: &str) -> std::collections::HashMap<String, String> {
    instance_path(game_dir, version_id)
        .map(|dir| dir.join(INSTANCE_META))
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .and_then(|json| {
            json.get("resourceIcons")
                .and_then(serde_json::Value::as_object)
                .cloned()
        })
        .map(|object| {
            object
                .into_iter()
                .filter_map(|(name, value)| value.as_str().map(|url| (name, url.to_owned())))
                .collect()
        })
        .unwrap_or_default()
}

/// 记录资源安装时的项目图标；url 为空时删除该项。
pub fn set_resource_icon(
    game_dir: &Path,
    version_id: &str,
    file_name: &str,
    url: Option<&str>,
) -> Result<(), String> {
    let dir = instance_path(game_dir, version_id).ok_or("实例名无效")?;
    if !dir.is_dir() {
        return Err("实例不存在".to_owned());
    }
    let path = dir.join(INSTANCE_META);
    let mut json = fs::read_to_string(&path)
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
        .unwrap_or_else(|| serde_json::Value::Object(Default::default()));
    let object = json
        .as_object_mut()
        .ok_or("实例配置文件损坏，无法写入资源图标")?;
    let mut icons = object
        .get("resourceIcons")
        .and_then(serde_json::Value::as_object)
        .cloned()
        .unwrap_or_default();
    match url.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => {
            icons.insert(
                file_name.to_owned(),
                serde_json::Value::String(value.to_owned()),
            );
        }
        None => {
            icons.remove(file_name);
        }
    }
    if icons.is_empty() {
        object.remove("resourceIcons");
    } else {
        object.insert("resourceIcons".to_owned(), serde_json::Value::Object(icons));
    }
    let text = serde_json::to_string_pretty(&json)
        .map_err(|error| format!("序列化实例配置失败：{error}"))?;
    fs::write(&path, text).map_err(|error| format!("写入实例配置失败：{error}"))
}

pub fn set_enabled(path: &str, enabled: bool) -> Result<String, String> {
    let source = PathBuf::from(path);
    let name = source
        .file_name()
        .ok_or("文件名无效")?
        .to_string_lossy()
        .into_owned();
    let currently_enabled = !name.to_lowercase().ends_with(".disabled");
    if currently_enabled == enabled {
        return Ok(path.to_owned());
    }
    let target_name = if enabled {
        name.strip_suffix(".disabled").unwrap_or(&name).to_owned()
    } else {
        format!("{name}.disabled")
    };
    let target = source.with_file_name(target_name);
    fs::rename(&source, &target).map_err(|error| format!("切换启用状态失败：{error}"))?;
    Ok(target.to_string_lossy().into_owned())
}

pub fn delete_file(path: &str) -> Result<(), String> {
    fs::remove_file(path).map_err(|error| format!("删除文件失败：{error}"))
}

pub fn delete_instance(game_dir: &Path, version_id: &str) -> Result<(), String> {
    let dir = game_dir.join("versions").join(safe_component(version_id)?);
    if !dir.is_dir() {
        return Err("实例目录不存在".to_owned());
    }
    let dependents = inheriting_instances(game_dir, version_id);
    if !dependents.is_empty() {
        return Err(format!(
            "实例 {version_id} 被 {} 继承，请先删除这些实例：{}",
            dependents.len(),
            dependents.join("、")
        ));
    }
    fs::remove_dir_all(dir).map_err(|error| format!("删除实例失败：{error}"))
}

fn inheriting_instances(game_dir: &Path, version_id: &str) -> Vec<String> {
    let mut dependents = Vec::new();
    let Ok(entries) = fs::read_dir(game_dir.join("versions")) else {
        return dependents;
    };
    for entry in entries.flatten() {
        let id = entry.file_name().to_string_lossy().into_owned();
        if id == version_id || !entry.path().is_dir() {
            continue;
        }
        let Ok(text) = fs::read_to_string(entry.path().join(format!("{id}.json"))) else {
            continue;
        };
        let parent = serde_json::from_str::<Value>(&text).ok().and_then(|json| {
            json.get("inheritsFrom")
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
        if parent.as_deref() == Some(version_id) {
            dependents.push(id);
        }
    }
    dependents.sort();
    dependents
}

/// 实例目录里跟随实例名的三处标识：版本档案文件名、客户端 jar 文件名、档案内的 `id` 字段。
/// 改实例名必须三处一起改，否则 `installed_versions` 扫不到实例、启动时找不到版本文件。
fn sync_version_identity(dir: &Path, old_id: &str, new_id: &str) -> Result<(), String> {
    let old_json = dir.join(format!("{old_id}.json"));
    let new_json = dir.join(format!("{new_id}.json"));
    let old_jar = dir.join(format!("{old_id}.jar"));
    let new_jar = dir.join(format!("{new_id}.jar"));
    if old_json.is_file() && new_json.exists() {
        return Err(format!("版本档案 {new_id}.json 已存在"));
    }
    if old_jar.is_file() && new_jar.exists() {
        return Err(format!("客户端 jar {new_id}.jar 已存在"));
    }
    if old_json.is_file() {
        let text =
            fs::read_to_string(&old_json).map_err(|error| format!("读取版本档案失败：{error}"))?;
        let mut json: Value =
            serde_json::from_str(&text).map_err(|error| format!("版本档案解析失败：{error}"))?;
        if let Some(object) = json.as_object_mut() {
            object.insert("id".to_owned(), Value::String(new_id.to_owned()));
        }
        let text = serde_json::to_string_pretty(&json)
            .map_err(|error| format!("序列化版本档案失败：{error}"))?;
        fs::write(&old_json, text).map_err(|error| format!("写入版本档案失败：{error}"))?;
        fs::rename(&old_json, &new_json).map_err(|error| format!("重命名版本档案失败：{error}"))?;
    }
    if old_jar.is_file() {
        fs::rename(&old_jar, &new_jar)
            .map_err(|error| format!("重命名客户端 jar 失败：{error}"))?;
    }
    Ok(())
}

/// 其他实例的 `inheritsFrom` 可能指向被改名的实例；不同步会让子实例启动时读不到父版本。
fn repoint_inheritors(game_dir: &Path, old_id: &str, new_id: &str) -> Result<(), String> {
    let Ok(entries) = fs::read_dir(game_dir.join("versions")) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        if !entry.path().is_dir() {
            continue;
        }
        let id = entry.file_name().to_string_lossy().into_owned();
        if id == old_id || id == new_id {
            continue;
        }
        let path = entry.path().join(format!("{id}.json"));
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(mut json) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        let Some(object) = json.as_object_mut() else {
            continue;
        };
        if object.get("inheritsFrom").and_then(Value::as_str) != Some(old_id) {
            continue;
        }
        object.insert("inheritsFrom".to_owned(), Value::String(new_id.to_owned()));
        let text = serde_json::to_string_pretty(&json)
            .map_err(|error| format!("序列化版本档案失败：{error}"))?;
        fs::write(&path, text).map_err(|error| format!("更新继承关系失败：{error}"))?;
    }
    Ok(())
}

/// 重命名实例：目录、版本档案、客户端 jar 与档案 `id` 一起改，继承它的子实例同步指向新名。
/// 目录已改但同步失败时整体改回，避免留下半改名的实例。
pub fn rename_instance(
    game_dir: &Path,
    version_id: &str,
    new_name: &str,
) -> Result<String, String> {
    let versions = game_dir.join("versions");
    let old_id = safe_component(version_id)?.to_owned();
    let new_id = crate::download::sanitize_instance(new_name)?;
    if old_id == new_id {
        return Ok(new_id);
    }
    let old_dir = versions.join(&old_id);
    if !old_dir.is_dir() {
        return Err("实例目录不存在".to_owned());
    }
    let new_dir = versions.join(&new_id);
    if new_dir.exists() {
        return Err(format!("实例 {new_id} 已存在"));
    }

    fs::rename(&old_dir, &new_dir).map_err(|error| format!("重命名实例失败：{error}"))?;
    if let Err(error) = sync_version_identity(&new_dir, &old_id, &new_id)
        .and_then(|()| repoint_inheritors(game_dir, &old_id, &new_id))
    {
        let _ = sync_version_identity(&new_dir, &new_id, &old_id);
        let _ = repoint_inheritors(game_dir, &new_id, &old_id);
        let _ = fs::rename(&new_dir, &old_dir);
        return Err(error);
    }
    Ok(new_id)
}

fn copy_dir_all(source: &Path, target: &Path) -> Result<(), String> {
    fs::create_dir_all(target).map_err(|error| format!("创建实例目录失败：{error}"))?;
    let entries = fs::read_dir(source).map_err(|error| format!("读取实例目录失败：{error}"))?;
    for entry in entries {
        let entry = entry.map_err(|error| format!("读取实例目录失败：{error}"))?;
        let path = entry.path();
        let dest = target.join(entry.file_name());
        if path.is_dir() {
            copy_dir_all(&path, &dest)?;
        } else {
            fs::copy(&path, &dest).map_err(|error| format!("复制文件失败：{error}"))?;
        }
    }
    Ok(())
}

/// 复制实例：整目录拷贝后把副本的版本档案、jar 与 `id` 改成新名。副本失败时整体删除，不留残缺实例。
pub fn duplicate_instance(
    game_dir: &Path,
    version_id: &str,
    new_name: &str,
) -> Result<String, String> {
    let versions = game_dir.join("versions");
    let source_id = safe_component(version_id)?.to_owned();
    let new_id = crate::download::sanitize_instance(new_name)?;
    let source = versions.join(&source_id);
    if !source.is_dir() {
        return Err("实例目录不存在".to_owned());
    }
    let target = versions.join(&new_id);
    if target.exists() {
        return Err(format!("实例 {new_id} 已存在"));
    }

    if let Err(error) = copy_dir_all(&source, &target) {
        let _ = fs::remove_dir_all(&target);
        return Err(error);
    }
    if let Err(error) = sync_version_identity(&target, &source_id, &new_id) {
        let _ = fs::remove_dir_all(&target);
        return Err(error);
    }
    Ok(new_id)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportReport {
    pub path: String,
    pub size_bytes: u64,
    pub files: u64,
}

fn zip_dir<W: std::io::Write + std::io::Seek>(
    writer: &mut zip::ZipWriter<W>,
    dir: &Path,
    prefix: &str,
    options: zip::write::FileOptions<'_, ()>,
    files: &mut u64,
) -> Result<(), String> {
    let entries = fs::read_dir(dir).map_err(|error| format!("读取实例目录失败：{error}"))?;
    for entry in entries {
        let entry = entry.map_err(|error| format!("读取实例目录失败：{error}"))?;
        let path = entry.path();
        let name = format!("{prefix}/{}", entry.file_name().to_string_lossy());
        if path.is_dir() {
            writer
                .add_directory(format!("{name}/"), options)
                .map_err(|error| format!("写入压缩包失败：{error}"))?;
            zip_dir(writer, &path, &name, options, files)?;
        } else {
            let mut file =
                fs::File::open(&path).map_err(|error| format!("读取文件失败：{error}"))?;
            writer
                .start_file(name, options)
                .map_err(|error| format!("写入压缩包失败：{error}"))?;
            std::io::copy(&mut file, writer).map_err(|error| format!("写入压缩包失败：{error}"))?;
            *files += 1;
        }
    }
    Ok(())
}

/// 导出实例为 zip 备份：整目录原样打包，顶层目录名保持实例名。
pub fn export_instance(
    game_dir: &Path,
    version_id: &str,
    dest: &Path,
) -> Result<ExportReport, String> {
    let id = safe_component(version_id)?;
    let dir = game_dir.join("versions").join(id);
    if !dir.is_dir() {
        return Err("实例目录不存在".to_owned());
    }
    let file = fs::File::create(dest).map_err(|error| format!("无法创建导出文件：{error}"))?;
    let mut writer = zip::ZipWriter::new(file);
    let options: zip::write::FileOptions<'_, ()> = zip::write::FileOptions::default();
    let mut files = 0u64;
    zip_dir(&mut writer, &dir, id, options, &mut files)?;
    writer
        .finish()
        .map_err(|error| format!("写入压缩包失败：{error}"))?;
    let size_bytes = fs::metadata(dest).map(|meta| meta.len()).unwrap_or(0);
    Ok(ExportReport {
        path: dest.to_string_lossy().into_owned(),
        size_bytes,
        files,
    })
}

pub fn read_log(game_dir: &Path, name: &str) -> Result<Vec<String>, String> {
    let name = safe_component(name)?;
    // 游戏日志可能夹带非 UTF-8 字节，按有损解码避免整份日志读不出来。
    let bytes = fs::read(game_dir.join("logs").join(name))
        .map_err(|error| format!("读取日志失败：{error}"))?;
    Ok(String::from_utf8_lossy(&bytes)
        .lines()
        .map(str::to_owned)
        .collect())
}

pub fn process_memory(pid: u32) -> Option<u64> {
    #[cfg(target_os = "windows")]
    {
        use std::mem::{size_of, zeroed};
        #[link(name = "kernel32")]
        extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
            fn CloseHandle(handle: isize) -> i32;
        }
        #[link(name = "psapi")]
        extern "system" {
            fn GetProcessMemoryInfo(
                process: isize,
                counters: *mut ProcessMemoryCounters,
                size: u32,
            ) -> i32;
        }
        #[repr(C)]
        struct ProcessMemoryCounters {
            cb: u32,
            page_fault_count: u32,
            peak_working_set_size: usize,
            working_set_size: usize,
            quota_peak_paged_pool_usage: usize,
            quota_paged_pool_usage: usize,
            quota_peak_non_paged_pool_usage: usize,
            quota_non_paged_pool_usage: usize,
            pagefile_usage: usize,
            peak_pagefile_usage: usize,
        }
        unsafe {
            let handle = OpenProcess(0x1000, 0, pid);
            if handle == 0 {
                return None;
            }
            let mut counters: ProcessMemoryCounters = zeroed();
            counters.cb = size_of::<ProcessMemoryCounters>() as u32;
            let ok = GetProcessMemoryInfo(handle, &mut counters, counters.cb);
            CloseHandle(handle);
            if ok != 0 {
                return Some(counters.working_set_size as u64);
            }
        }
    }
    let _ = pid;
    None
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessStats {
    pub pid: u32,
    pub working_set: u64,
    pub peak_working_set: u64,
    pub private_bytes: u64,
    pub cpu_percent: Option<f64>,
    pub handles: u32,
}

/// 运行中进程的实时指标：工作集 / 峰值 / 提交内存、占整机 CPU 百分比与句柄数。
/// CPU 需要两次采样求差，第一次调用返回 `None`；采样缓存按 pid 保存最近一次 CPU 时间与时刻。
pub fn process_stats(pid: u32) -> Option<ProcessStats> {
    #[cfg(target_os = "windows")]
    {
        use std::mem::{size_of, zeroed};
        use std::sync::{Mutex, OnceLock};
        use std::time::Instant;

        #[repr(C)]
        #[derive(Clone, Copy, Default)]
        struct FileTime {
            low: u32,
            high: u32,
        }
        impl FileTime {
            /// FILETIME 以 100ns 为单位；这里换算成毫秒供 CPU 差值计算。
            fn millis(self) -> u64 {
                (((self.high as u64) << 32) | self.low as u64) / 10_000
            }
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn OpenProcess(access: u32, inherit: i32, pid: u32) -> isize;
            fn CloseHandle(handle: isize) -> i32;
            fn GetProcessTimes(
                process: isize,
                creation: *mut FileTime,
                exit: *mut FileTime,
                kernel: *mut FileTime,
                user: *mut FileTime,
            ) -> i32;
            fn GetProcessHandleCount(process: isize, count: *mut u32) -> i32;
        }
        #[link(name = "psapi")]
        extern "system" {
            fn GetProcessMemoryInfo(
                process: isize,
                counters: *mut ProcessMemoryCounters,
                size: u32,
            ) -> i32;
        }
        #[repr(C)]
        struct ProcessMemoryCounters {
            cb: u32,
            page_fault_count: u32,
            peak_working_set_size: usize,
            working_set_size: usize,
            quota_peak_paged_pool_usage: usize,
            quota_paged_pool_usage: usize,
            quota_peak_non_paged_pool_usage: usize,
            quota_non_paged_pool_usage: usize,
            pagefile_usage: usize,
            peak_pagefile_usage: usize,
        }

        static CPU_SAMPLES: OnceLock<Mutex<std::collections::HashMap<u32, (Instant, u64)>>> =
            OnceLock::new();

        unsafe {
            // PROCESS_QUERY_LIMITED_INFORMATION：读取内存、CPU 时间与句柄计数所需的最小权限。
            let handle = OpenProcess(0x1000, 0, pid);
            if handle == 0 {
                return None;
            }
            let mut counters: ProcessMemoryCounters = zeroed();
            counters.cb = size_of::<ProcessMemoryCounters>() as u32;
            if GetProcessMemoryInfo(handle, &mut counters, counters.cb) == 0 {
                CloseHandle(handle);
                return None;
            }
            let mut creation = FileTime::default();
            let mut exit = FileTime::default();
            let mut kernel = FileTime::default();
            let mut user = FileTime::default();
            let times_ok =
                GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) != 0;
            let mut handles = 0u32;
            let handles_ok = GetProcessHandleCount(handle, &mut handles) != 0;
            CloseHandle(handle);

            let cpu_percent = if times_ok {
                let cpu_ms = kernel.millis().saturating_add(user.millis());
                let now = Instant::now();
                let samples =
                    CPU_SAMPLES.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
                let mut map = samples.lock().unwrap_or_else(|error| error.into_inner());
                map.retain(|_, (at, _)| now.duration_since(*at).as_secs() < 300);
                let reading = map.get(&pid).and_then(|(at, previous)| {
                    let wall_ms = now.duration_since(*at).as_secs_f64() * 1000.0;
                    if wall_ms <= 0.0 {
                        return None;
                    }
                    let cores = std::thread::available_parallelism()
                        .map(|count| count.get())
                        .unwrap_or(1) as f64;
                    let percent = ((cpu_ms.saturating_sub(*previous) as f64 / wall_ms) * 100.0
                        / cores)
                        .clamp(0.0, 100.0);
                    Some((percent * 10.0).round() / 10.0)
                });
                map.insert(pid, (now, cpu_ms));
                reading
            } else {
                None
            };

            Some(ProcessStats {
                pid,
                working_set: counters.working_set_size as u64,
                peak_working_set: counters.peak_working_set_size as u64,
                private_bytes: counters.pagefile_usage as u64,
                cpu_percent,
                handles: if handles_ok { handles } else { 0 },
            })
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = pid;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_root() -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("turf-isolation-{stamp}"));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn isolated_flag_roundtrip() {
        let root = temp_root();
        let instance = root.join("versions").join("1.21.11-fabric-0.20.1");
        fs::create_dir_all(&instance).expect("create instance");

        assert!(!is_isolated(&root, "1.21.11-fabric-0.20.1"));
        assert_eq!(
            game_root(&root, "1.21.11-fabric-0.20.1"),
            Some(instance.clone()),
            "所有实例固定使用版本独立目录"
        );

        set_isolated(&root, "1.21.11-fabric-0.20.1", true).expect("enable isolation");
        assert!(is_isolated(&root, "1.21.11-fabric-0.20.1"));
        assert_eq!(
            game_root(&root, "1.21.11-fabric-0.20.1"),
            Some(instance.clone())
        );
        assert!(instance.join("turf.json").is_file());

        set_isolated(&root, "1.21.11-fabric-0.20.1", false).expect("disable isolation");
        assert!(!is_isolated(&root, "1.21.11-fabric-0.20.1"));
        assert_eq!(
            game_root(&root, "1.21.11-fabric-0.20.1"),
            Some(root.clone()),
            "旧版显式未隔离实例继续使用全局游戏目录"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn isolation_rejects_missing_instance() {
        let root = temp_root();
        assert!(set_isolated(&root, "not-installed", true).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resource_dir_rejects_unknown_kind_and_missing_instance() {
        let root = temp_root();
        assert!(resource_dir(&root, "1.20.1", "nope").is_err());
        assert!(resource_dir(&root, "not-installed", "mod").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resource_dir_follows_isolation() {
        let root = temp_root();
        let id = "1.20.1";
        let instance = root.join("versions").join(id);
        fs::create_dir_all(&instance).expect("create instance");

        let before = resource_dir(&root, id, "mod").expect("instance dir before toggle");
        assert_eq!(before, instance.join("mods"));
        assert!(before.is_dir());

        set_isolated(&root, id, true).expect("isolate");
        let isolated = resource_dir(&root, id, "resourcepack").expect("isolated dir");
        assert_eq!(isolated, instance.join("resourcepacks"));
        assert!(isolated.is_dir());
        // 探针文件用完即删，不留在用户目录里。
        assert!(!isolated.join(".turf-write-probe").exists());
        set_isolated(&root, id, false).expect("legacy shared mode");
        let legacy = resource_dir(&root, id, "resourcepack").expect("legacy dir");
        assert_eq!(legacy, root.join("resourcepacks"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn override_reads_settings_block() {
        let root = temp_root();
        let dir = root.join("versions").join("1.20.1");
        fs::create_dir_all(&dir).expect("dir");
        fs::write(
            dir.join(INSTANCE_META),
            r#"{"isolated":true,"settings":{"memoryMb":6144,"javaArgs":"-Dfoo=1"}}"#,
        )
        .expect("write");

        let value = override_of(&root, "1.20.1");
        assert_eq!(value.memory_mb, Some(6144));
        assert_eq!(value.java_args.as_deref(), Some("-Dfoo=1"));
        assert!(value.java_path.is_none(), "未写的字段不算覆盖");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn override_roundtrip_keeps_isolation() {
        let root = temp_root();
        let dir = root.join("versions").join("1.20.1");
        fs::create_dir_all(&dir).expect("dir");
        fs::write(dir.join(INSTANCE_META), r#"{"isolated":true}"#).expect("write");

        set_override(
            &root,
            "1.20.1",
            &InstanceOverride {
                memory_mb: Some(6144),
                java_path: Some(" C:/jdk/bin/java.exe ".to_owned()),
                java_args: None,
            },
        )
        .expect("set");

        assert!(is_isolated(&root, "1.20.1"), "写设置不能丢掉隔离标记");
        let value = override_of(&root, "1.20.1");
        assert_eq!(value.memory_mb, Some(6144));
        assert_eq!(value.java_path.as_deref(), Some("C:/jdk/bin/java.exe"));
        assert!(value.java_args.is_none());

        set_override(&root, "1.20.1", &InstanceOverride::default()).expect("clear");
        let cleared = fs::read_to_string(dir.join(INSTANCE_META)).expect("read");
        assert!(!cleared.contains("\"settings\""), "空覆盖应移除设置块");
        assert!(cleared.contains("\"isolated\": true"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resource_kinds_own_their_directories() {
        assert_eq!(ResourceKind::Mod.dir(), "mods");
        assert_eq!(ResourceKind::ResourcePack.dir(), "resourcepacks");
        assert_eq!(ResourceKind::Shader.dir(), "shaderpacks");
        assert_eq!(ResourceKind::Datapack.dir(), "datapacks");

        assert!(ResourceKind::Mod.checks_compat(), "只有 mod 需要版本过滤");
        assert!(!ResourceKind::Shader.checks_compat());
    }

    /// 造一个带版本档案与客户端 jar 的实例，模拟 `installed_versions` 能扫到的最小形态。
    fn seed_instance(root: &Path, id: &str, parent: Option<&str>) -> PathBuf {
        let dir = root.join("versions").join(id);
        fs::create_dir_all(&dir).expect("create instance");
        let mut json = serde_json::json!({ "id": id });
        if let Some(parent) = parent {
            json["inheritsFrom"] = Value::String(parent.to_owned());
        }
        fs::write(
            dir.join(format!("{id}.json")),
            serde_json::to_string(&json).expect("serialize"),
        )
        .expect("write json");
        fs::write(dir.join(format!("{id}.jar")), b"jar").expect("write jar");
        dir
    }

    fn json_of(dir: &Path, id: &str) -> Value {
        let text = fs::read_to_string(dir.join(format!("{id}.json"))).expect("read json");
        serde_json::from_str(&text).expect("parse json")
    }

    #[test]
    fn rename_moves_dir_json_jar_and_id() {
        let root = temp_root();
        seed_instance(&root, "1.20.1", None);

        let new_id = rename_instance(&root, "1.20.1", "我的整合包").expect("rename");
        assert_eq!(new_id, "我的整合包");

        let dir = root.join("versions").join("我的整合包");
        assert!(dir.is_dir(), "目录应改名");
        assert!(!root.join("versions").join("1.20.1").exists());
        assert!(dir.join("我的整合包.json").is_file(), "档案应跟着改名");
        assert!(
            dir.join("我的整合包.jar").is_file(),
            "客户端 jar 应跟着改名"
        );
        assert!(!dir.join("1.20.1.json").exists());
        assert_eq!(
            json_of(&dir, "我的整合包")
                .get("id")
                .and_then(Value::as_str),
            Some("我的整合包"),
            "档案内的 id 应同步"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_repoints_inheritors() {
        let root = temp_root();
        seed_instance(&root, "1.20.1", None);
        let child = seed_instance(&root, "fabric-loader-1.20.1", Some("1.20.1"));

        rename_instance(&root, "1.20.1", "base").expect("rename");

        assert_eq!(
            json_of(&child, "fabric-loader-1.20.1")
                .get("inheritsFrom")
                .and_then(Value::as_str),
            Some("base"),
            "子实例的 inheritsFrom 应指向新名"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_rejects_existing_and_invalid_names() {
        let root = temp_root();
        seed_instance(&root, "1.20.1", None);
        seed_instance(&root, "taken", None);

        assert!(
            rename_instance(&root, "1.20.1", "taken").is_err(),
            "撞名应拒绝"
        );
        assert!(
            rename_instance(&root, "1.20.1", "a/b").is_err(),
            "路径符号应拒绝"
        );
        assert!(rename_instance(&root, "1.20.1", "").is_err(), "空名应拒绝");
        assert!(
            root.join("versions")
                .join("1.20.1")
                .join("1.20.1.json")
                .is_file(),
            "失败的改名不能动原实例"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn rename_failure_restores_identity_and_inheritance() {
        let root = temp_root();
        let source = seed_instance(&root, "1.20.1", None);
        let child = seed_instance(&root, "fabric-loader-1.20.1", Some("1.20.1"));
        fs::write(source.join("renamed.jar"), b"occupied").expect("blocking jar");

        assert!(rename_instance(&root, "1.20.1", "renamed").is_err());

        assert!(root.join("versions").join("1.20.1").is_dir());
        assert!(!root.join("versions").join("renamed").exists());
        assert_eq!(
            json_of(&source, "1.20.1").get("id").and_then(Value::as_str),
            Some("1.20.1")
        );
        assert_eq!(
            json_of(&child, "fabric-loader-1.20.1")
                .get("inheritsFrom")
                .and_then(Value::as_str),
            Some("1.20.1")
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn delete_rejects_parent_with_inheriting_instance() {
        let root = temp_root();
        seed_instance(&root, "1.20.1", None);
        seed_instance(&root, "fabric-loader-1.20.1", Some("1.20.1"));

        let error = delete_instance(&root, "1.20.1").expect_err("inherited parent must be kept");
        assert!(error.contains("fabric-loader-1.20.1"));
        assert!(root.join("versions").join("1.20.1").is_dir());

        delete_instance(&root, "fabric-loader-1.20.1").expect("leaf instance can be deleted");
        delete_instance(&root, "1.20.1").expect("parent can be deleted after children");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn duplicate_copies_with_new_identity_and_keeps_source() {
        let root = temp_root();
        let source = seed_instance(&root, "1.20.1", None);
        fs::create_dir_all(source.join("mods")).expect("mods");
        fs::write(source.join("mods").join("a.jar"), b"mod").expect("mod");

        let new_id = duplicate_instance(&root, "1.20.1", "1.20.1 副本").expect("duplicate");
        assert_eq!(new_id, "1.20.1 副本");

        let copy = root.join("versions").join("1.20.1 副本");
        assert!(copy.join("1.20.1 副本.json").is_file());
        assert!(copy.join("1.20.1 副本.jar").is_file());
        assert!(copy.join("mods").join("a.jar").is_file(), "资源应一并复制");
        assert_eq!(
            json_of(&copy, "1.20.1 副本")
                .get("id")
                .and_then(Value::as_str),
            Some("1.20.1 副本")
        );
        assert!(source.join("1.20.1.json").is_file(), "源实例不能被改动");
        assert_eq!(
            json_of(&source, "1.20.1").get("id").and_then(Value::as_str),
            Some("1.20.1")
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn duplicate_rejects_existing_name() {
        let root = temp_root();
        seed_instance(&root, "1.20.1", None);
        seed_instance(&root, "taken", None);

        assert!(duplicate_instance(&root, "1.20.1", "taken").is_err());
        assert!(
            root.join("versions")
                .join("1.20.1")
                .join("1.20.1.json")
                .is_file(),
            "失败的复制不能动源实例"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn export_writes_zip_with_instance_as_root_folder() {
        let root = temp_root();
        let source = seed_instance(&root, "1.20.1", None);
        fs::create_dir_all(source.join("mods")).expect("mods");
        fs::write(source.join("mods").join("a.jar"), b"mod").expect("mod");

        let dest = root.join("backup.zip");
        let report = export_instance(&root, "1.20.1", &dest).expect("export");
        assert_eq!(report.files, 3, "版本档案、jar 与一个 mod");
        assert!(report.size_bytes > 0);
        assert!(dest.is_file());

        let file = fs::File::open(&dest).expect("open zip");
        let archive = zip::ZipArchive::new(file).expect("read zip");
        let mut names: Vec<String> = archive.file_names().map(str::to_owned).collect();
        names.sort();
        assert!(names.contains(&"1.20.1/1.20.1.json".to_owned()));
        assert!(names.contains(&"1.20.1/1.20.1.jar".to_owned()));
        assert!(names.contains(&"1.20.1/mods/a.jar".to_owned()));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn export_rejects_missing_instance() {
        let root = temp_root();
        fs::create_dir_all(root.join("versions")).expect("versions");
        assert!(export_instance(&root, "nope", &root.join("out.zip")).is_err());
        assert!(!root.join("out.zip").exists(), "失败时不应留下空压缩包");
        let _ = fs::remove_dir_all(&root);
    }

    fn write_jar(path: &Path, entries: &[(&str, &str)]) {
        use std::io::Write;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent");
        }
        let file = fs::File::create(path).expect("create jar");
        let mut writer = zip::ZipWriter::new(file);
        let options: zip::write::FileOptions<'_, ()> = zip::write::FileOptions::default();
        for (name, text) in entries {
            writer
                .start_file((*name).to_string(), options)
                .expect("start file");
            writer.write_all(text.as_bytes()).expect("write entry");
        }
        writer.finish().expect("finish jar");
    }

    #[test]
    fn version_ranges_cover_forge_and_fabric_forms() {
        let cases = [
            ("[1.20.1,1.21)", "1.20.1", true),
            ("[1.20.1,1.21)", "1.20.4", true),
            ("[1.20.1,1.21)", "1.21", false),
            ("[1.20.1,1.21)", "1.19.4", false),
            ("[1.20.1]", "1.20.1", true),
            ("[1.20.1]", "1.20.2", false),
            ("(1.20.1,1.21]", "1.20.1", false),
            ("(1.20.1,1.21]", "1.21", true),
            ("[1.20.1,)", "26.4", true),
            ("(,1.21)", "1.20.4", true),
            ("(,1.21)", "1.21", false),
            ("[1.18,1.19),[1.20,1.21)", "1.20.4", true),
            ("[1.18,1.19),[1.20,1.21)", "1.19.4", false),
            (">=1.20 <1.21", "1.20.4", true),
            (">=1.20 <1.21", "1.21", false),
            ("~1.20.1", "1.20.4", true),
            ("~1.20.1", "1.21", false),
            ("^1.20.1", "1.21", true),
            ("^1.20.1", "2.0", false),
            ("1.20.x", "1.20.4", true),
            ("1.20.x", "1.21", false),
            ("*", "26.4", true),
            ("1.20.1 || 1.21", "1.21", true),
            ("1.20.1 || 1.21", "1.20.2", false),
            (">=1.20.1 <1.21 || >=1.21.1", "1.21.1", true),
            ("=1.20.1", "1.20.1", true),
            ("1.20", "1.20.0", true),
        ];
        for (range, mc, expected) in cases {
            assert_eq!(range_allows(range, mc), expected, "range={range} mc={mc}");
        }
    }

    #[test]
    fn fabric_metadata_exposes_minecraft_range() {
        let dir = temp_root();
        let jar = dir.join("fabric.jar");
        write_jar(
            &jar,
            &[(
                "fabric.mod.json",
                r#"{"schemaVersion":1,"id":"example","version":"1.0.0","depends":{"fabricloader":">=0.15","minecraft":">=1.20 <1.21"}}"#,
            )],
        );
        let meta = read_jar_metadata(&jar);
        assert_eq!(meta.kind, "fabric");
        assert_eq!(meta.mc_range, ">=1.20 <1.21");
        assert!(meta.compatible("1.20.4", "Fabric"));
        assert!(!meta.compatible("1.21", "Fabric"), "1.21 不在 <1.21 内");
        assert!(!meta.compatible("1.20.4", "Forge"), "加载器不一致");
        assert!(!meta.compatible("1.20.4", "原版"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn quilt_metadata_exposes_minecraft_range() {
        let dir = temp_root();
        let jar = dir.join("quilt.jar");
        write_jar(
            &jar,
            &[(
                "quilt.mod.json",
                r#"{"schema_version":1,"quilt_loader":{"group":"com.example","id":"example","version":"1.0.0","depends":[{"id":"quilt_loader","versions":">=0.23"},{"id":"minecraft","versions":">=1.20.1 <1.21"}]}}"#,
            )],
        );
        let meta = read_jar_metadata(&jar);
        assert_eq!(meta.kind, "quilt");
        assert_eq!(meta.mc_range, ">=1.20.1 <1.21");
        assert!(meta.compatible("1.20.4", "Quilt"));
        assert!(!meta.compatible("1.21", "Quilt"));
        assert!(!meta.compatible("1.20.4", "Fabric"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn forge_metadata_exposes_minecraft_range() {
        let dir = temp_root();
        let jar = dir.join("forge.jar");
        let toml = "modLoader=\"javafml\"\nloaderVersion=\"[47,)\"\nlicense=\"MIT\"\n[[mods]]\nmodId=\"example\"\nversion=\"1.0.0\"\n[[dependencies.example]]\nmodId=\"forge\"\nmandatory=true\nversionRange=\"[47,)\"\nordering=\"NONE\"\nside=\"BOTH\"\n[[dependencies.example]]\nmodId=\"minecraft\"\nmandatory=true\nversionRange=\"[1.20.1,1.21)\"\nordering=\"NONE\"\nside=\"BOTH\"\n";
        write_jar(&jar, &[("META-INF/mods.toml", toml)]);
        let meta = read_jar_metadata(&jar);
        assert_eq!(meta.kind, "forge");
        assert_eq!(meta.mc_range, "[1.20.1,1.21)");
        assert!(meta.compatible("1.20.4", "Forge"));
        assert!(!meta.compatible("1.21", "Forge"));
        assert!(!meta.compatible("1.20.4", "Fabric"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resources_only_mark_supported_mods_compatible() {
        let root = temp_root();
        let mods = root.join("versions").join("test-instance").join("mods");
        write_jar(
            &mods.join("good.jar"),
            &[(
                "fabric.mod.json",
                r#"{"id":"good","version":"1.0.0","depends":{"minecraft":">=1.20 <1.21"}}"#,
            )],
        );
        write_jar(
            &mods.join("too-new.jar"),
            &[(
                "fabric.mod.json",
                r#"{"id":"too-new","version":"1.0.0","depends":{"minecraft":">=1.21 <1.22"}}"#,
            )],
        );
        write_jar(
            &mods.join("wrong-loader.jar"),
            &[(
                "META-INF/mods.toml",
                "[[dependencies.example]]\nmodId=\"minecraft\"\nversionRange=\"[1.20,1.21)\"\n",
            )],
        );
        let files = resources_in(&mods, ResourceKind::Mod, "1.20.1", "Fabric");
        let compatible = |name: &str| {
            files
                .iter()
                .find(|file| file.name == name)
                .unwrap_or_else(|| panic!("missing {name}"))
                .compatible
        };
        assert!(compatible("good.jar"), "版本与加载器都匹配");
        assert!(!compatible("too-new.jar"), "版本不匹配");
        assert!(!compatible("wrong-loader.jar"), "加载器不匹配");
        assert_eq!(
            files.len(),
            3,
            "被判定不兼容的文件仍由后端返回，由前端决定隐藏"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn mc_version_falls_back_to_version_token_in_directory_name() {
        let json = serde_json::json!({ "id": "fabric-loader-0.16.9-1.20.1" });
        assert_eq!(mc_version(&json, "fabric-loader-0.16.9-1.20.1"), "1.20.1");
        let parent = serde_json::json!({ "id": "26.4", "inheritsFrom": "26.4" });
        assert_eq!(mc_version(&parent, "custom-name"), "26.4");
        let manual = serde_json::json!({ "id": "1.20.2-改名测试" });
        assert_eq!(mc_version(&manual, "1.20.2-改名测试"), "1.20.2");
    }
}
