use std::{
    fs,
    path::Path,
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};

use serde::Deserialize;
use serde_json::{json, Value};

use crate::{
    download::{self, DownloadLimits, Job, JobError, TaskHandle},
    mirror::{Mirror, Source},
    settings::Settings,
};

use super::{InstallSpec, LoaderVersion};

const OPTIFINE_API: &str = "https://bmclapi2.bangbang93.com/optifine";
const OPTIFINE_OFFICIAL: &str = "https://optifine.net/download";
const LAUNCHWRAPPER_PATH: &str = "net/minecraft/launchwrapper/1.12/launchwrapper-1.12.jar";
const LAUNCHWRAPPER_URL: &str =
    "https://libraries.minecraft.net/net/minecraft/launchwrapper/1.12/launchwrapper-1.12.jar";
const LAUNCHWRAPPER_FALLBACK: &str =
    "https://repo.spongepowered.org/maven/net/minecraft/launchwrapper/1.12/launchwrapper-1.12.jar";
const LAUNCHWRAPPER_OF_DIR: &str = "optifine/launchwrapper-of";
const TWEAK_CLASS: &str = "optifine.OptiFineTweaker";
const LAUNCH_CLASS: &str = "net.minecraft.launchwrapper.Launch";

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub(crate) struct OptiFineEntry {
    #[serde(rename = "mcversion", default)]
    pub mc_version: String,
    /// HD_U、HD_U_I5 等分支类型。
    #[serde(rename = "type", default)]
    pub kind: String,
    /// I6、C5、pre4 等补丁号。
    #[serde(default)]
    pub patch: String,
    #[serde(default)]
    pub filename: String,
    #[serde(default)]
    pub forge: String,
}

impl OptiFineEntry {
    /// 前端/实例使用的稳定版本串：`<type>-<patch>`，例如 `HD_U-I6`、`HD_U_I5-pre4`。
    pub fn version_key(&self) -> String {
        format!("{}-{}", self.kind, self.patch)
    }

    pub fn library_coordinate(&self) -> String {
        format!(
            "optifine:OptiFine:{}_{}_{}",
            self.mc_version, self.kind, self.patch
        )
    }

    pub fn library_path(&self) -> String {
        format!(
            "optifine/OptiFine/{mc}_{kind}_{patch}/OptiFine-{mc}_{kind}_{patch}.jar",
            mc = self.mc_version,
            kind = self.kind,
            patch = self.patch
        )
    }

    pub fn is_stable(&self) -> bool {
        !self.patch.to_ascii_lowercase().contains("pre")
            && !self.kind.to_ascii_lowercase().contains("pre")
    }
}

/// 从 `HD_U_I5-pre4` 这类版本串中解析分支与补丁号；补丁号本身可能含连字符时取最后一个。
pub(crate) fn parse_version_key(key: &str) -> Result<(String, String), String> {
    let key = key.trim();
    let Some(index) = key.rfind('-') else {
        return Err(format!(
            "OptiFine 版本格式无效：{key}（应为 <类型>-<补丁>）"
        ));
    };
    let kind = key[..index].trim();
    let patch = key[index + 1..].trim();
    if kind.is_empty() || patch.is_empty() {
        return Err(format!(
            "OptiFine 版本格式无效：{key}（应为 <类型>-<补丁>）"
        ));
    }
    Ok((kind.to_owned(), patch.to_owned()))
}

fn patch_rank(patch: &str) -> (u32, u32) {
    let lower = patch.to_ascii_lowercase();
    let (release, preview) = match lower.split_once("pre") {
        Some((head, tail)) => (head, tail.parse::<u32>().unwrap_or(0)),
        None => (lower.as_str(), u32::MAX),
    };
    let release_no = release
        .chars()
        .skip_while(|ch| !ch.is_ascii_digit())
        .take_while(|ch| ch.is_ascii_digit())
        .collect::<String>();
    (
        release_no.parse::<u32>().unwrap_or(0),
        if preview == u32::MAX {
            u32::MAX
        } else {
            preview
        },
    )
}

pub(crate) fn sort_versions_entries(entries: &mut [OptiFineEntry]) {
    entries.sort_by(|left, right| {
        patch_rank(&right.patch)
            .cmp(&patch_rank(&left.patch))
            .then_with(|| right.patch.cmp(&left.patch))
            .then_with(|| right.kind.cmp(&left.kind))
    });
}

async fn fetch_entries(
    http: &reqwest::Client,
    minecraft_version: &str,
) -> Result<Vec<OptiFineEntry>, String> {
    let url = format!("{OPTIFINE_API}/{}", minecraft_version.trim());
    let response = http
        .get(&url)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(|error| format!("获取 OptiFine 版本列表失败：{error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "获取 OptiFine 版本列表失败：HTTP {}",
            response.status()
        ));
    }
    let mut entries: Vec<OptiFineEntry> = response
        .json()
        .await
        .map_err(|error| format!("解析 OptiFine 版本列表失败：{error}"))?;
    sort_versions_entries(&mut entries);
    Ok(entries)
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
    let entries = fetch_entries(http, mc).await?;
    Ok(entries
        .into_iter()
        .map(|entry| LoaderVersion {
            version: entry.version_key(),
            stable: entry.is_stable(),
        })
        .collect())
}

/// 构造独立 OptiFine 子版本 JSON。父版本为旧版 `minecraftArguments` 时沿用旧格式，
/// 现代版本则在 `arguments.game` 追加 tweaker，mainClass 固定为 launchwrapper。
/// 兼容旧调用方/单测的默认入口；实际安装走 [`build_version_json_with_wrapper`]。
#[allow(dead_code)]
pub(crate) fn build_version_json(
    version_id: &str,
    entry: &OptiFineEntry,
    base_manifest: &Value,
) -> Value {
    build_version_json_with_wrapper(version_id, entry, base_manifest, None)
}

/// `launchwrapper_of` 非空时使用 OptiFine 安装包自带的 `launchwrapper-of-<ver>.jar`；
/// 现代 OptiFine（1.13+）在 Java 9+ 上必须用它，通用 `launchwrapper:1.12` 会在
/// `Launch.<init>` 把系统 AppClassLoader 强转 URLClassLoader 而失败。
pub(crate) fn build_version_json_with_wrapper(
    version_id: &str,
    entry: &OptiFineEntry,
    base_manifest: &Value,
    launchwrapper_of: Option<&str>,
) -> Value {
    let has_modern_game = base_manifest
        .pointer("/arguments/game")
        .and_then(Value::as_array)
        .is_some();
    let wrapper_library = match launchwrapper_of {
        Some(version) => json!({
            "name": format!("optifine:launchwrapper-of:{version}"),
            "downloads": {
                "artifact": {
                    "path": launchwrapper_of_path(version),
                    "url": ""
                }
            }
        }),
        None => json!({
            "name": "net.minecraft:launchwrapper:1.12",
            "downloads": {
                "artifact": {
                    "path": LAUNCHWRAPPER_PATH,
                    "url": LAUNCHWRAPPER_URL,
                    "sha1": ""
                }
            }
        }),
    };
    let mut version = json!({
        "id": version_id,
        "inheritsFrom": entry.mc_version,
        "type": base_manifest.get("type").and_then(Value::as_str).unwrap_or("release"),
        "mainClass": LAUNCH_CLASS,
        "libraries": [
            {
                "name": entry.library_coordinate(),
                "downloads": {
                    "artifact": {
                        "path": entry.library_path(),
                        "url": ""
                    }
                }
            }
            ,
            wrapper_library
        ]
    });
    if has_modern_game {
        version["arguments"] = json!({ "game": ["--tweakClass", TWEAK_CLASS] });
    } else {
        let parent_args = base_manifest
            .get("minecraftArguments")
            .and_then(Value::as_str)
            .unwrap_or("");
        version["minecraftArguments"] = Value::String(
            format!("{parent_args} --tweakClass {TWEAK_CLASS}")
                .trim()
                .to_owned(),
        );
    }
    version
}

pub(crate) fn launchwrapper_of_path(version: &str) -> String {
    format!("{LAUNCHWRAPPER_OF_DIR}/{version}/launchwrapper-of-{version}.jar")
}

fn valid_wrapper_version(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 32
        && version.chars().all(|ch| ch.is_ascii_digit() || ch == '.')
        && version.chars().any(|ch| ch.is_ascii_digit())
}

/// 从 OptiFine Patcher 产物中取出内嵌的 `launchwrapper-of-<ver>.jar` 并写入共享库目录。
/// 旧版（如 1.12.2）产物不含该文件，返回 `Ok(None)` 继续使用 launchwrapper 1.12。
fn extract_launchwrapper_of(
    patched: &Path,
    libraries_dir: &Path,
) -> Result<Option<String>, String> {
    let file = fs::File::open(patched)
        .map_err(|error| format!("读取 OptiFine 产物失败（{}）：{error}", patched.display()))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|error| format!("OptiFine 产物不是有效 ZIP：{error}"))?;
    let version = match archive.by_name("launchwrapper-of.txt") {
        Ok(mut entry) => {
            let mut text = String::new();
            std::io::Read::read_to_string(&mut entry, &mut text)
                .map_err(|error| format!("读取 launchwrapper-of 版本失败：{error}"))?;
            text.trim().to_owned()
        }
        Err(_) => return Ok(None),
    };
    if !valid_wrapper_version(&version) {
        return Err(format!("OptiFine 内嵌 launchwrapper 版本无效：{version}"));
    }
    let nested_name = format!("launchwrapper-of-{version}.jar");
    let mut nested = archive
        .by_name(&nested_name)
        .map_err(|_| format!("OptiFine 产物声明了 {nested_name} 但缺少该文件"))?;
    let mut bytes = Vec::with_capacity(nested.size() as usize);
    std::io::Read::read_to_end(&mut nested, &mut bytes)
        .map_err(|error| format!("读取内嵌 {nested_name} 失败：{error}"))?;
    if bytes.len() < 4 || &bytes[..2] != b"PK" {
        return Err(format!("内嵌 {nested_name} 不是有效 JAR"));
    }
    let target = libraries_dir.join(launchwrapper_of_path(&version));
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("创建 launchwrapper-of 目录失败：{error}"))?;
    }
    let temp = target.with_extension(format!("tmp-{}", std::process::id()));
    fs::write(&temp, &bytes).map_err(|error| format!("写入 launchwrapper-of 失败：{error}"))?;
    fs::rename(&temp, &target).map_err(|error| format!("保存 launchwrapper-of 失败：{error}"))?;
    Ok(Some(version))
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

fn child_output(command: &mut Command, label: &str) -> Result<(), String> {
    let output = command
        .stdin(Stdio::null())
        .output()
        .map_err(|error| format!("启动{label}失败：{error}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    let detail = if stderr.trim().is_empty() {
        stdout
    } else {
        stderr
    };
    let tail: String = detail
        .chars()
        .rev()
        .take(600)
        .collect::<String>()
        .chars()
        .rev()
        .collect();
    Err(format!(
        "{label}失败（退出码 {:?}）：{}",
        output.status.code(),
        tail.trim()
    ))
}

fn validate_jar(path: &Path, label: &str) -> Result<(), String> {
    let bytes = fs::read(path).map_err(|error| format!("读取{label}失败：{error}"))?;
    if bytes.len() < 4 || &bytes[..2] != b"PK" {
        return Err(format!("{label}不是有效的 jar 文件：{}", path.display()));
    }
    Ok(())
}

pub(crate) async fn install(
    http: &reqwest::Client,
    mirror: &Mirror,
    settings: &Settings,
    spec: &InstallSpec,
    task: &Arc<TaskHandle>,
) -> Result<String, String> {
    let (kind, patch) = parse_version_key(&spec.loader_version)?;
    task.set_phase_without_app(
        "download",
        &format!("正在获取 OptiFine {kind}-{patch} 元数据"),
    );
    let entries = fetch_entries(http, &spec.game_version).await?;
    let entry = entries
        .into_iter()
        .find(|entry| entry.kind == kind && entry.patch == patch)
        .ok_or_else(|| {
            format!(
                "找不到 OptiFine {kind}-{patch}（Minecraft {}）",
                spec.game_version
            )
        })?;

    let game_dir = Path::new(&settings.game_dir);
    super::require_parent(game_dir, &spec.game_version)?;
    let base_dir = game_dir.join("versions").join(&spec.game_version);
    let base_manifest_path = base_dir.join(format!("{}.json", spec.game_version));
    let base_manifest_text = fs::read_to_string(&base_manifest_path).map_err(|error| {
        format!(
            "读取基础版本 JSON 失败（{}）：{error}",
            base_manifest_path.display()
        )
    })?;
    let base_manifest: Value = serde_json::from_str(&base_manifest_text)
        .map_err(|error| format!("解析基础版本 JSON 失败：{error}"))?;
    let vanilla_jar = base_dir.join(format!("{}.jar", spec.game_version));
    if !vanilla_jar.is_file() {
        return Err(format!(
            "基础 Minecraft 客户端 JAR 不存在：{}",
            vanilla_jar.display()
        ));
    }

    let version_id = match spec
        .instance_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        Some(name) => download::sanitize_instance(name)?,
        None => format!("{}-OptiFine_{kind}_{patch}", spec.game_version),
    };
    let required_java = super::required_java_from_parent(game_dir, &spec.game_version);
    let java = crate::java::pick(&settings.java_path, required_java)?;
    let version_dir = game_dir.join("versions").join(&version_id);
    // 只有本次安装新建的实例目录才允许失败时清理，避免误删用户已有实例。
    let created_instance_dir = !version_dir.exists();

    let staging = game_dir
        .join("turf-optifine")
        .join(format!("{kind}-{patch}"));
    fs::create_dir_all(&staging).map_err(|error| format!("创建 OptiFine 临时目录失败：{error}"))?;
    let patcher = staging.join("OptiFine-installer.jar");
    let mut urls = vec![format!(
        "{OPTIFINE_API}/{}/{kind}/{patch}",
        spec.game_version
    )];
    if !entry.filename.trim().is_empty() {
        urls.push(format!("{OPTIFINE_OFFICIAL}?f={}", entry.filename.trim()));
    }
    task.restart_phase("download", "正在下载 OptiFine 安装包与启动包装器", 0, 2);
    let result = async {
        download_to(
            http,
            mirror,
            settings,
            task,
            &urls,
            &patcher,
            " OptiFine 安装包",
        )
        .await?;
        validate_jar(&patcher, " OptiFine 安装包")?;
        let launchwrapper = game_dir.join("libraries").join(LAUNCHWRAPPER_PATH);
        let wrapper_urls = vec![
            LAUNCHWRAPPER_URL.to_owned(),
            LAUNCHWRAPPER_FALLBACK.to_owned(),
        ];
        download_to(
            http,
            mirror,
            settings,
            task,
            &wrapper_urls,
            &launchwrapper,
            " launchwrapper",
        )
        .await?;
        validate_jar(&launchwrapper, " launchwrapper")?;
        if !task.wants_run() {
            return Err(download::interrupted_reason(task).to_owned());
        }

        task.restart_phase("install", "正在执行 OptiFine Patcher", 0, 0);
        fs::create_dir_all(&version_dir)
            .map_err(|error| format!("创建 OptiFine 实例目录失败：{error}"))?;
        let library = game_dir.join("libraries").join(entry.library_path());
        if let Some(parent) = library.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("创建 OptiFine 库目录失败：{error}"))?;
        }
        let temp_output = library.with_extension(format!("tmp-{}.jar", std::process::id()));
        let _ = fs::remove_file(&temp_output);
        let mut command = Command::new(&java.path);
        command
            .current_dir(game_dir)
            .arg("-cp")
            .arg(&patcher)
            .arg("optifine.Patcher")
            .arg(&vanilla_jar)
            .arg(&patcher)
            .arg(&temp_output);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        if let Err(error) = child_output(&mut command, " OptiFine Patcher") {
            let _ = fs::remove_file(&temp_output);
            return Err(error);
        }
        if let Err(error) = validate_jar(&temp_output, " OptiFine 补丁产物") {
            let _ = fs::remove_file(&temp_output);
            return Err(error);
        }
        let libraries_dir = game_dir.join("libraries");
        let launchwrapper_of = extract_launchwrapper_of(&temp_output, &libraries_dir)?;
        if library.exists() {
            fs::remove_file(&library).map_err(|error| format!("替换 OptiFine 库失败：{error}"))?;
        }
        fs::rename(&temp_output, &library)
            .map_err(|error| format!("写入 OptiFine 库失败：{error}"))?;
        fs::copy(&vanilla_jar, version_dir.join(format!("{version_id}.jar")))
            .map_err(|error| format!("复制 OptiFine 实例客户端 JAR 失败：{error}"))?;
        let json = build_version_json_with_wrapper(
            &version_id,
            &entry,
            &base_manifest,
            launchwrapper_of.as_deref(),
        );
        let json_path = version_dir.join(format!("{version_id}.json"));
        let text = serde_json::to_string_pretty(&json)
            .map_err(|error| format!("序列化 OptiFine 版本 JSON 失败：{error}"))?;
        let temp_json = json_path.with_extension("json.tmp");
        fs::write(&temp_json, text)
            .map_err(|error| format!("写入 OptiFine 版本 JSON 失败：{error}"))?;
        fs::rename(&temp_json, &json_path)
            .map_err(|error| format!("保存 OptiFine 版本 JSON 失败：{error}"))?;
        Ok(version_id.clone())
    }
    .await;
    let _ = fs::remove_dir_all(&staging);
    let _ = fs::remove_dir(game_dir.join("turf-optifine"));
    if result.is_err() && created_instance_dir {
        // 仅在本次新建且无其它内容时清理半成品实例目录，避免误删已有实例。
        if version_dir.is_dir() {
            let _ = fs::remove_dir_all(&version_dir);
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(kind: &str, patch: &str) -> OptiFineEntry {
        OptiFineEntry {
            mc_version: "1.20.1".to_owned(),
            kind: kind.to_owned(),
            patch: patch.to_owned(),
            filename: format!("OptiFine_1.20.1_{kind}_{patch}.jar"),
            forge: String::new(),
        }
    }

    #[test]
    fn version_keys_parse_and_roundtrip() {
        for (kind, patch) in [("HD_U", "I6"), ("HD_U_I5", "pre4"), ("HD_U", "C5")] {
            let entry = entry(kind, patch);
            assert_eq!(entry.version_key(), format!("{kind}-{patch}"));
            assert_eq!(
                parse_version_key(&entry.version_key()).unwrap(),
                (kind.to_owned(), patch.to_owned())
            );
        }
        assert!(parse_version_key("HD_U").is_err());
        assert!(parse_version_key("-I6").is_err());
        assert!(parse_version_key("HD_U-").is_err());
    }

    #[test]
    fn entries_sort_stable_patches_before_previews_and_newer_first() {
        let mut entries = vec![
            entry("HD_U", "I5"),
            entry("HD_U_I5", "pre4"),
            entry("HD_U", "I6"),
            entry("HD_U", "I10"),
        ];
        sort_versions_entries(&mut entries);
        let keys: Vec<String> = entries.iter().map(OptiFineEntry::version_key).collect();
        assert_eq!(keys, vec!["HD_U-I10", "HD_U-I6", "HD_U-I5", "HD_U_I5-pre4"]);
        assert!(entry("HD_U", "I6").is_stable());
        assert!(!entry("HD_U_I5", "pre4").is_stable());
    }

    #[test]
    fn version_json_uses_legacy_arguments_for_legacy_parent_and_modern_for_modern_parent() {
        let entry = entry("HD_U", "I6");
        let legacy =
            json!({"minecraftArguments": "--username ${auth_player_name}", "type": "release"});
        let built = build_version_json("1.12.2-OptiFine_HD_U_I6", &entry, &legacy);
        assert_eq!(built["mainClass"], LAUNCH_CLASS);
        assert_eq!(
            built["minecraftArguments"],
            "--username ${auth_player_name} --tweakClass optifine.OptiFineTweaker"
        );
        assert!(built.get("arguments").is_none());
        let modern = json!({"arguments": {"game": ["--username", "${auth_player_name}"]}});
        let built = build_version_json("1.20.1-OptiFine_HD_U_I6", &entry, &modern);
        assert_eq!(
            built["arguments"]["game"],
            json!(["--tweakClass", TWEAK_CLASS])
        );
        assert!(built.get("minecraftArguments").is_none());
        let libs = built["libraries"].as_array().unwrap();
        assert_eq!(libs[0]["name"], "optifine:OptiFine:1.20.1_HD_U_I6");
        assert_eq!(
            libs[0]["downloads"]["artifact"]["path"],
            entry.library_path()
        );
        assert_eq!(libs[1]["name"], "net.minecraft:launchwrapper:1.12");
    }

    #[test]
    fn version_json_prefers_bundled_launchwrapper_of_when_present() {
        let entry = entry("HD_U", "I6");
        let modern = json!({"arguments": {"game": ["--username", "x"]}});
        let built = build_version_json_with_wrapper(
            "1.20.1-OptiFine_HD_U_I6",
            &entry,
            &modern,
            Some("2.3"),
        );
        let libs = built["libraries"].as_array().unwrap();
        assert_eq!(libs.len(), 2);
        assert_eq!(libs[1]["name"], "optifine:launchwrapper-of:2.3");
        assert_eq!(
            libs[1]["downloads"]["artifact"]["path"],
            "optifine/launchwrapper-of/2.3/launchwrapper-of-2.3.jar"
        );
        assert_eq!(built["mainClass"], LAUNCH_CLASS);
        assert_eq!(
            built["arguments"]["game"],
            json!(["--tweakClass", TWEAK_CLASS])
        );
    }

    #[test]
    fn wrapper_version_validation_rejects_path_and_non_versions() {
        assert!(valid_wrapper_version("2.3"));
        assert!(valid_wrapper_version("2.3.1"));
        assert!(!valid_wrapper_version(""));
        assert!(!valid_wrapper_version("../2.3"));
        assert!(!valid_wrapper_version("2.3/evil"));
        assert!(!valid_wrapper_version("abc"));
    }

    #[test]
    fn extraction_reads_only_embedded_wrapper_without_touching_existing_jars() {
        use std::io::Write as _;

        let root = std::env::temp_dir().join(format!(
            "flint-of-wrapper-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&root).unwrap();
        let patched = root.join("patched.jar");
        {
            let mut writer = zip::ZipWriter::new(fs::File::create(&patched).unwrap());
            let options: zip::write::FileOptions<'_, ()> = zip::write::FileOptions::default();
            writer.start_file("launchwrapper-of.txt", options).unwrap();
            writer.write_all(b"2.3\n").unwrap();
            writer
                .start_file("launchwrapper-of-2.3.jar", options)
                .unwrap();
            writer.write_all(b"PK\x03\x04nested").unwrap();
            writer.start_file("unrelated.txt", options).unwrap();
            writer.write_all(b"x").unwrap();
            writer.finish().unwrap();
        }
        let libraries = root.join("libraries");
        let version = extract_launchwrapper_of(&patched, &libraries)
            .expect("extract")
            .expect("version");
        assert_eq!(version, "2.3");
        let target = libraries.join("optifine/launchwrapper-of/2.3/launchwrapper-of-2.3.jar");
        assert_eq!(fs::read(&target).unwrap(), b"PK\x03\x04nested");

        // 不含 launchwrapper-of 的旧版产物：返回 None，不报错、不写文件。
        let legacy = root.join("legacy.jar");
        {
            let mut writer = zip::ZipWriter::new(fs::File::create(&legacy).unwrap());
            let options: zip::write::FileOptions<'_, ()> = zip::write::FileOptions::default();
            writer
                .start_file("optifine/OptiFineTweaker.class", options)
                .unwrap();
            writer.write_all(b"fake").unwrap();
            writer.finish().unwrap();
        }
        // 旧版产物：缺少 launchwrapper-of.txt 时直接返回 None。
        let legacy_libs = root.join("legacy-libraries");
        assert_eq!(
            extract_launchwrapper_of(&legacy, &legacy_libs).unwrap(),
            None
        );
        assert!(!legacy_libs.exists());
        let _ = fs::remove_dir_all(&root);
    }
}
