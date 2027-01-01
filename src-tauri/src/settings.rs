use std::{fs, path::PathBuf, sync::OnceLock};

use serde::{Deserialize, Serialize};

/// 便携布局的配置目录名，对应 PCL2 的 `PCL` 文件夹。
const PORTABLE_CONFIG_DIR: &str = "Turf";
/// 便携布局的实例目录名，对应 PCL2 的 `.minecraft` 文件夹。
const PORTABLE_GAME_DIR: &str = ".minecraft";
/// 自建更新服务的默认地址；换到正式服务器时改这里，或在设置里覆盖。
const DEFAULT_UPDATE_URL: &str = "https://api.shenv.top";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub game_dir: String,
    pub mirror: String,
    pub custom_mirror: String,
    pub auto_mirror: bool,
    pub connections: u32,
    pub verify_files: bool,
    pub java_path: String,
    pub username: String,
    pub memory_mb: u32,
    /// `paged` 分页翻页，`infinite` 滚动到底自动追加。
    pub list_mode: String,
    pub language: String,
    /// `mymemory` / `google` / `bing` / `youdao`，都是免密钥接口。
    pub translate_api: String,
    pub error_report: bool,
    pub telemetry: bool,
    /// `error` / `warn` / `info` / `debug`，决定写入启动日志的详细程度。
    pub log_level: String,
    /// 自动模式下按实例与机器内存推荐分配值，自定义模式才用 `memory_mb`。
    pub memory_auto: bool,
    /// `auto` 优先采用版本 JSON 的 default-user-jvm；`g1gc` / `zgc` / `zgc-generational` 强制模板；`none` 不注入 GC 参数。
    pub jvm_gc: String,
    /// 追加到启动命令的额外 JVM 参数，按空白切分。
    pub java_args: String,
    /// `auto` 自动探测本地代理端口，`direct` 强制直连，`manual` 使用 proxy_url。
    pub proxy_mode: String,
    /// 手动模式下生效，例如 `http://127.0.0.1:7897`。
    pub proxy_url: String,
    /// CurseForge 官方 API 需要 key，留空时资源搜索只走 Modrinth。
    pub curseforge_api_key: String,
    pub microsoft_client_id: String,
    /// 新安装实例是否使用独立游戏目录，安装入口不再单独询问。
    pub isolated: bool,
    /// 自建更新服务的根地址，例如 http://192.168.184.100:8090。
    pub update_url: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            game_dir: default_game_dir().to_string_lossy().into_owned(),
            mirror: "bmclapi".to_owned(),
            custom_mirror: String::new(),
            auto_mirror: true,
            connections: 32,
            verify_files: false,
            java_path: String::new(),
            username: "Player".to_owned(),
            memory_mb: 4096,
            list_mode: "paged".to_owned(),
            language: "zh".to_owned(),
            translate_api: "mymemory".to_owned(),
            error_report: true,
            telemetry: false,
            log_level: "info".to_owned(),
            memory_auto: true,
            jvm_gc: "auto".to_owned(),
            java_args: String::new(),
            proxy_mode: "auto".to_owned(),
            proxy_url: String::new(),
            curseforge_api_key: String::new(),
            microsoft_client_id: String::new(),
            isolated: true,
            update_url: DEFAULT_UPDATE_URL.to_owned(),
        }
    }
}

impl Settings {
    pub fn microsoft_app_id(&self) -> Result<&str, String> {
        let id = self.microsoft_client_id.trim();
        let id = if id.is_empty() {
            option_env!("GLIMMER_MICROSOFT_CLIENT_ID")
                .unwrap_or_default()
                .trim()
        } else {
            id
        };
        if id.is_empty() {
            return Err(
                "请先在「设置 → 启动器设置」填写微软登录应用 ID，注册步骤见 README。".to_owned(),
            );
        }
        if id.len() != 36
            || !id.bytes().enumerate().all(|(index, byte)| match index {
                8 | 13 | 18 | 23 => byte == b'-',
                _ => byte.is_ascii_hexdigit(),
            })
            || id.bytes().all(|byte| matches!(byte, b'0' | b'-'))
        {
            return Err(
                "微软登录应用 ID 格式无效，请填写应用程序（客户端）ID，不要填写密钥。".to_owned(),
            );
        }
        Ok(id)
    }

    /// 三层设置：全局预设 + 实例覆盖 = 只读 Effective。
    ///
    /// 覆盖只作用于明确给出的字段；内存覆盖会关闭 `memory_auto`，否则自动分配会把
    /// 用户填的值再算回去。
    pub fn effective(&self, instance: &crate::instance::InstanceOverride) -> Settings {
        let mut out = self.clone();
        if let Some(memory) = instance.memory_mb {
            out.memory_mb = memory.clamp(512, 32768);
            out.memory_auto = false;
        }
        if let Some(path) = instance
            .java_path
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            out.java_path = path.to_owned();
        }
        if let Some(args) = instance.java_args.as_deref() {
            out.java_args = args.trim().chars().take(4096).collect();
        }
        out
    }

    /// 自动模式按可用物理内存的一半分配，收敛到 1 GiB 整数倍与 2–16 GiB；读取失败回退 4 GiB。
    pub fn resolved_memory_with(&self, memory: &crate::system::MemoryInfo) -> u32 {
        if !self.memory_auto {
            return self.memory_mb.clamp(512, 32768);
        }
        auto_memory_mb(memory)
    }

    pub fn resolved_memory_mb(&self) -> u32 {
        self.resolved_memory_with(&crate::system::memory())
    }

    /// 启动、预检和设置展示共用的只读运行时视图：内存已解析成最终传给 JVM 的 MB。
    pub fn runtime(&self, instance: &crate::instance::InstanceOverride) -> Settings {
        self.runtime_with(instance, &crate::system::memory())
    }

    pub fn runtime_with(
        &self,
        instance: &crate::instance::InstanceOverride,
        memory: &crate::system::MemoryInfo,
    ) -> Settings {
        let mut out = self.effective(instance);
        out.memory_mb = out.resolved_memory_with(memory);
        out
    }

    pub fn sanitized(mut self) -> Self {
        self.connections = self.connections.clamp(1, 128);
        self.memory_mb = self.memory_mb.clamp(512, 32768);
        self.username = self.username.trim().to_owned();
        if self.username.is_empty() {
            self.username = "Player".to_owned();
        }
        if self.game_dir.trim().is_empty() {
            self.game_dir = default_game_dir().to_string_lossy().into_owned();
        }
        if self.list_mode != "infinite" {
            self.list_mode = "paged".to_owned();
        }
        if self.language != "en" {
            self.language = "zh".to_owned();
        }
        if !matches!(self.translate_api.as_str(), "google" | "bing" | "youdao") {
            self.translate_api = "mymemory".to_owned();
        }
        if !matches!(self.log_level.as_str(), "error" | "warn" | "debug") {
            self.log_level = "info".to_owned();
        }
        if !matches!(
            self.jvm_gc.as_str(),
            "auto" | "g1gc" | "zgc" | "zgc-generational" | "none"
        ) {
            self.jvm_gc = "auto".to_owned();
        }
        self.java_args = self.java_args.trim().chars().take(4096).collect();
        if !matches!(self.proxy_mode.as_str(), "direct" | "manual") {
            self.proxy_mode = "auto".to_owned();
        }
        self.proxy_url = self.proxy_url.trim().chars().take(200).collect();
        self.curseforge_api_key = self.curseforge_api_key.trim().chars().take(200).collect();
        self.microsoft_client_id = self.microsoft_client_id.trim().to_ascii_lowercase();
        // 更新入口固定为正式服务，避免客户端被改到失效或第三方地址。
        self.update_url = DEFAULT_UPDATE_URL.to_owned();
        self
    }
}

pub fn auto_memory_mb(memory: &crate::system::MemoryInfo) -> u32 {
    if memory.total_mb == 0 {
        return 4096;
    }
    let half_gib = memory.available_mb / 2 / 1024;
    (half_gib * 1024).clamp(2048, 16384) as u32
}

/// 启动器的目录布局。可执行文件同级存在 `Turf` 或 `.minecraft` 时按便携布局运行。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Layout {
    pub base_dir: String,
    pub config_dir: String,
    pub game_dir: String,
    pub portable_config: bool,
    pub portable_game: bool,
}

static LAYOUT: OnceLock<Layout> = OnceLock::new();

/// 进程内只检测一次：首次调用发生在 `AppState::new()`，即启动阶段。
pub fn layout() -> &'static Layout {
    LAYOUT.get_or_init(detect_layout)
}

fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(PathBuf::from))
        .unwrap_or_else(|| PathBuf::from("."))
}

/// 便携与漫游的取舍只看三件事：同级 `Turf` 是否存在、同级 `.minecraft` 是否存在、
/// 漫游目录里是否已有 `settings.json`。
///
/// 已存在的同级目录始终优先；两者都不存在时只有首次启动才在可执行文件旁创建。
/// 已有配置的老用户保持漫游布局，避免升级后配置与实例「消失」。
fn use_portable(portable_dir: &std::path::Path, roaming_settings: &std::path::Path) -> bool {
    portable_dir.is_dir()
        || (!roaming_settings.is_file() && fs::create_dir_all(portable_dir).is_ok())
}

fn detect_layout() -> Layout {
    let base_dir = exe_dir();
    let portable_config_dir = base_dir.join(PORTABLE_CONFIG_DIR);
    let portable_game_dir = base_dir.join(PORTABLE_GAME_DIR);
    let roaming_config = roaming_config_dir();
    let roaming_settings = roaming_config.join("settings.json");

    let portable_config = use_portable(&portable_config_dir, &roaming_settings);
    let portable_game = use_portable(&portable_game_dir, &roaming_settings);

    let config_dir = if portable_config {
        portable_config_dir
    } else {
        roaming_config
    };
    let game_dir = if portable_game {
        portable_game_dir
    } else {
        roaming_game_dir()
    };

    Layout {
        base_dir: base_dir.to_string_lossy().into_owned(),
        config_dir: config_dir.to_string_lossy().into_owned(),
        game_dir: game_dir.to_string_lossy().into_owned(),
        portable_config,
        portable_game,
    }
}

fn roaming_game_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    if let Ok(appdata) = std::env::var("APPDATA") {
        return PathBuf::from(appdata).join(".minecraft");
    }
    if let Ok(home) = std::env::var("HOME") {
        return PathBuf::from(home).join(".minecraft");
    }
    PathBuf::from(".minecraft")
}

fn roaming_config_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    if let Ok(appdata) = std::env::var("APPDATA") {
        return PathBuf::from(appdata).join("Turf Launcher");
    }
    if let Ok(home) = std::env::var("HOME") {
        return PathBuf::from(home).join(".config").join("turf-launcher");
    }
    PathBuf::from(".")
}

pub fn default_game_dir() -> PathBuf {
    PathBuf::from(&layout().game_dir)
}

pub fn config_dir() -> PathBuf {
    PathBuf::from(&layout().config_dir)
}

pub fn config_file() -> PathBuf {
    config_dir().join("settings.json")
}

pub fn load() -> Settings {
    fs::read_to_string(config_file())
        .ok()
        .and_then(|text| serde_json::from_str::<Settings>(&text).ok())
        .map(Settings::sanitized)
        .unwrap_or_default()
}

pub fn save(settings: &Settings) -> Result<(), String> {
    fs::create_dir_all(config_dir()).map_err(|error| format!("无法创建配置目录：{error}"))?;
    let text = serde_json::to_string_pretty(settings)
        .map_err(|error| format!("配置序列化失败：{error}"))?;
    fs::write(config_file(), text).map_err(|error| format!("配置写入失败：{error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn microsoft_application_id_is_optional_and_validated() {
        let mut settings: Settings = serde_json::from_str("{}").unwrap();
        assert!(settings.microsoft_client_id.is_empty());
        for invalid in [
            "invalid",
            "00000000-0000-0000-0000-000000000000",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ] {
            settings.microsoft_client_id = invalid.to_owned();
            assert!(settings.microsoft_app_id().is_err());
        }
        settings.microsoft_client_id = "  AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE  ".to_owned();
        let settings = settings.sanitized();
        assert_eq!(
            settings.microsoft_app_id().unwrap(),
            "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
        );
    }

    #[test]
    fn compiled_microsoft_application_id_is_used_as_fallback() {
        let Some(id) = option_env!("GLIMMER_MICROSOFT_CLIENT_ID")
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            return;
        };
        let settings = Settings::default();
        assert_eq!(settings.microsoft_app_id().unwrap(), id);
    }

    fn temp_root() -> PathBuf {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("turf-layout-{stamp}"));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn creates_portable_dirs_on_first_run() {
        let root = temp_root();
        let portable = root.join("Turf");
        let roaming = root.join("roaming").join("settings.json");

        assert!(use_portable(&portable, &roaming));
        assert!(portable.is_dir());
    }

    #[test]
    fn keeps_roaming_layout_when_settings_exist() {
        let root = temp_root();
        let portable = root.join("Turf");
        let roaming = root.join("settings.json");
        fs::write(&roaming, "{}").expect("write settings");

        assert!(!use_portable(&portable, &roaming));
        assert!(!portable.exists());
    }

    #[test]
    fn reuses_existing_portable_dir() {
        let root = temp_root();
        let portable = root.join(".minecraft");
        fs::create_dir_all(&portable).expect("create portable dir");
        let roaming = root.join("settings.json");
        fs::write(&roaming, "{}").expect("write settings");

        assert!(use_portable(&portable, &roaming));
    }

    #[test]
    fn effective_applies_instance_override_only_when_present() {
        let base = Settings::default();
        let instance = crate::instance::InstanceOverride {
            memory_mb: Some(8192),
            java_path: Some("   ".to_owned()),
            java_args: Some(" -Xmx1G ".to_owned()),
        };
        let effective = base.effective(&instance);
        assert_eq!(effective.memory_mb, 8192);
        assert!(!effective.memory_auto, "内存覆盖要关闭自动分配");
        assert_eq!(effective.java_path, base.java_path, "空白路径不算覆盖");
        assert_eq!(effective.java_args, "-Xmx1G");

        let untouched = base.effective(&crate::instance::InstanceOverride::default());
        assert_eq!(untouched.memory_mb, base.memory_mb);
        assert!(untouched.memory_auto);
    }

    #[test]
    fn auto_memory_uses_half_available_memory_with_bounds() {
        let memory = |total_mb, available_mb| crate::system::MemoryInfo {
            total_mb,
            available_mb,
        };
        assert_eq!(auto_memory_mb(&memory(0, 0)), 4096);
        assert_eq!(auto_memory_mb(&memory(32768, 16384)), 8192);
        assert_eq!(auto_memory_mb(&memory(32768, 2000)), 2048);
        assert_eq!(auto_memory_mb(&memory(65536, 49152)), 16384);
        assert_eq!(auto_memory_mb(&memory(16384, 5120)), 2048);
    }

    #[test]
    fn runtime_resolves_auto_memory_and_respects_instance_override() {
        let memory = crate::system::MemoryInfo {
            total_mb: 32768,
            available_mb: 16384,
        };
        let base = Settings::default();
        let automatic = base.runtime_with(&crate::instance::InstanceOverride::default(), &memory);
        assert_eq!(automatic.memory_mb, 8192);
        assert!(automatic.memory_auto);

        let overridden = base.runtime_with(
            &crate::instance::InstanceOverride {
                memory_mb: Some(6144),
                ..crate::instance::InstanceOverride::default()
            },
            &memory,
        );
        assert_eq!(overridden.memory_mb, 6144);
        assert!(!overridden.memory_auto);

        let custom = Settings {
            memory_auto: false,
            memory_mb: 3072,
            ..Settings::default()
        };
        assert_eq!(
            custom
                .runtime_with(&crate::instance::InstanceOverride::default(), &memory)
                .memory_mb,
            3072
        );
    }

    #[test]
    fn layout_names_match_pcl2_style() {
        assert_eq!(PORTABLE_CONFIG_DIR, "Turf");
        assert_eq!(PORTABLE_GAME_DIR, ".minecraft");
    }

    #[test]
    fn forces_public_update_service() {
        let settings = Settings {
            update_url: "http://127.0.0.1:8090".to_owned(),
            ..Settings::default()
        };
        assert_eq!(settings.sanitized().update_url, DEFAULT_UPDATE_URL);
    }

    #[test]
    fn sanitized_validates_gc_mode_and_allows_longer_quoted_args() {
        let args = format!("-Dfoo=\"{}\"", "x".repeat(500));
        let settings = Settings {
            jvm_gc: "invalid".to_owned(),
            java_args: args.clone(),
            ..Settings::default()
        }
        .sanitized();
        assert_eq!(settings.jvm_gc, "auto");
        assert_eq!(settings.java_args, args);
        assert!(settings.java_args.len() > 400);
    }
}
