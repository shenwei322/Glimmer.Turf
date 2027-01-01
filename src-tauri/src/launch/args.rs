//! 启动参数拼装。
//!
//! 关键约定：先按参数边界分组，再按需去重。朴素地按 token 去重会把 `-cp a;b` 这种
//! 多值参数拆坏（PCL 的 `ArgumentsJvm.cs` 同样踩过），所以这里只对已知的标量开关
//! 收敛为"最后一次生效"，其余参数原样保留。

use std::{collections::HashMap, path::Path};

use serde_json::Value;

use crate::{account::LaunchAccount, settings::Settings, system, version::patch::LaunchPatch};

/// 重复出现时只保留最后一次的标量开关。`-D` 与 `-X` 类按前缀识别，见 `flag_key`。
const SINGLE_KEYS: &[&str] = &[
    "-Xmx",
    "-Xms",
    "-Xss",
    "-cp",
    "-classpath",
    "-p",
    "--module-path",
    "-Djava.library.path",
];

pub(crate) fn build(
    patch: &LaunchPatch,
    settings: &Settings,
    account: &LaunchAccount,
) -> Result<Vec<String>, String> {
    let json = &patch.json;
    let game_dir = patch.game_dir.as_path();
    let game_root = patch.game_root.as_path();
    let version_id = patch.version_id.as_str();
    let jar_id = patch.jar_id.as_str();
    let main_class = json
        .get("mainClass")
        .and_then(Value::as_str)
        .ok_or("版本 JSON 缺少 mainClass")?;
    let assets_index = json
        .pointer("/assetIndex/id")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let libraries_dir = game_dir.join("libraries");
    let assets_dir = game_dir.join("assets");
    let natives_dir = patch.version_dir.join("natives");
    // Forge 用 `-p` 把 patched client 作为 minecraft 模块加载；原版 jar 留在 classpath 上会被当成
    // 自动模块 `_1._20._1`，与 minecraft 模块导出同一个包，模块解析直接抛 ResolutionException。
    let modular = patch.modular;
    let classpath = classpath(
        json,
        &libraries_dir,
        &patch.version_dir,
        jar_id,
        version_id,
        !modular,
    );
    let memory = settings.memory_mb.max(512);

    let mut jvm: Vec<String> = vec![
        "-XX:-OmitStackTraceInFastThrow".to_owned(),
        "-Dfml.ignoreInvalidMinecraftCertificates=True".to_owned(),
        "-Dfml.ignorePatchDiscrepancies=True".to_owned(),
        "-Dlog4j2.formatMsgNoLookups=true".to_owned(),
        "-Dminecraft.launcher.brand=Turf Launcher".to_owned(),
        format!("-Dminecraft.launcher.version={}", env!("CARGO_PKG_VERSION")),
        "-Dos.name=Windows 10".to_owned(),
        "-Dos.version=10.0".to_owned(),
        format!("-Xmx{memory}m"),
    ];
    let default_user_jvm = json
        .pointer("/arguments/default-user-jvm")
        .and_then(Value::as_array);
    let has_default_user_jvm = default_user_jvm.is_some_and(|entries| !entries.is_empty());
    match settings.jvm_gc.as_str() {
        "none" => {}
        "g1gc" => push_g1_defaults(&mut jvm),
        "zgc" => jvm.push("-XX:+UseZGC".to_owned()),
        "zgc-generational" => {
            jvm.push("-XX:+UseZGC".to_owned());
            jvm.push("-XX:+ZGenerational".to_owned());
        }
        _ if has_default_user_jvm => {
            if let Some(entries) = default_user_jvm {
                push_ruled_entries(&mut jvm, entries);
            }
        }
        _ => push_g1_defaults(&mut jvm),
    }

    if natives_dir.is_dir() {
        jvm.push(format!("-Djava.library.path={}", natives_dir.display()));
    }

    // 第三方 Yggdrasil：没有注入器时正版登录流程会失败，宁可启动前报错。
    if !account.server.trim().is_empty() {
        let jar = game_dir.join("authlib-injector.jar");
        jvm.push(authlib_param(&jar, &account.server)?);
    }

    let logging_path = json
        .pointer("/logging/client/file/id")
        .and_then(Value::as_str)
        .filter(|id| !id.trim().is_empty())
        .map(|id| {
            assets_dir
                .join("log_configs")
                .join(id)
                .to_string_lossy()
                .into_owned()
        })
        .unwrap_or_default();
    if let Some(argument) = json
        .pointer("/logging/client/argument")
        .and_then(Value::as_str)
        .filter(|argument| !argument.trim().is_empty() && !logging_path.is_empty())
    {
        jvm.push(argument.to_owned());
    }

    if let Some(list) = json.pointer("/arguments/jvm").and_then(Value::as_array) {
        push_ruled_entries(&mut jvm, list);
    }

    // 用户参数放最后：同样出现 `-Xmx` 时，后写入的那一份才生效。
    for extra in parse_java_args(&settings.java_args)? {
        jvm.push(extra);
    }

    let mut args = dedupe(jvm);
    if !args.iter().any(|arg| arg == "-cp" || arg == "-classpath") {
        args.push("-cp".to_owned());
        args.push(classpath.clone());
    }

    args.push(main_class.to_owned());

    if let Some(game) = json.pointer("/arguments/game").and_then(Value::as_array) {
        for entry in game {
            match entry {
                Value::String(text) => args.push(text.clone()),
                Value::Object(_) => {
                    if !rule_allows(entry.get("rules")) {
                        continue;
                    }
                    if let Some(value) = entry.get("value") {
                        push_strings(&mut args, value);
                    }
                }
                _ => {}
            }
        }
    } else if let Some(legacy) = json.get("minecraftArguments").and_then(Value::as_str) {
        args.extend(legacy.split_whitespace().map(str::to_owned));
    }

    let replacements = [
        ("${auth_player_name}", account.username.clone()),
        ("${version_name}", version_id.to_owned()),
        (
            "${game_directory}",
            game_root.to_string_lossy().into_owned(),
        ),
        ("${assets_root}", assets_dir.to_string_lossy().into_owned()),
        ("${game_assets}", assets_dir.to_string_lossy().into_owned()),
        ("${assets_index_name}", assets_index.to_owned()),
        ("${auth_uuid}", account.uuid.clone()),
        (
            "${auth_access_token}",
            if account.access_token.is_empty() {
                "0".to_owned()
            } else {
                account.access_token.clone()
            },
        ),
        (
            "${auth_session}",
            if account.access_token.is_empty() {
                "-".to_owned()
            } else {
                format!("token:{}:{}", account.access_token, account.uuid)
            },
        ),
        (
            "${user_type}",
            if account.account_type == "微软账户" {
                "msa".to_owned()
            } else {
                "legacy".to_owned()
            },
        ),
        ("${version_type}", "Turf Launcher".to_owned()),
        ("${user_properties}", "{}".to_owned()),
        (
            "${natives_directory}",
            natives_dir.to_string_lossy().into_owned(),
        ),
        ("${launcher_name}", "Turf Launcher".to_owned()),
        ("${launcher_version}", env!("CARGO_PKG_VERSION").to_owned()),
        ("${classpath_separator}", ";".to_owned()),
        ("${classpath}", classpath),
        (
            "${library_directory}",
            libraries_dir.to_string_lossy().into_owned(),
        ),
        ("${max_memory}", memory.to_string()),
        ("${authlib_injector_param}", String::new()),
        (
            "${clientid}",
            if account.account_type == "微软账户" {
                settings.microsoft_app_id().unwrap_or_default().to_owned()
            } else {
                String::new()
            },
        ),
        ("${auth_xuid}", String::new()),
        ("${path}", logging_path),
    ];

    for arg in &mut args {
        for (key, value) in &replacements {
            if arg.contains(key) {
                *arg = arg.replace(key, value);
            }
        }
    }

    Ok(args)
}

fn push_g1_defaults(target: &mut Vec<String>) {
    target.push("-XX:+UseG1GC".to_owned());
    target.push("-XX:-UseAdaptiveSizePolicy".to_owned());
}

fn push_ruled_entries(target: &mut Vec<String>, entries: &[Value]) {
    for entry in entries {
        match entry {
            Value::String(text) => target.push(text.clone()),
            Value::Object(_) => {
                if !rule_allows(entry.get("rules")) {
                    continue;
                }
                if let Some(value) = entry.get("value") {
                    push_strings(target, value);
                }
            }
            _ => {}
        }
    }
}

/// 解析宿主填写的额外 JVM 参数：空白分隔，支持单/双引号与反斜杠转义；
/// 反斜杠只有位于空白、引号或反斜杠前才作为转义，避免破坏 Windows 路径。
fn parse_java_args(input: &str) -> Result<Vec<String>, String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut started = false;
    let mut quote: Option<char> = None;
    let mut chars = input.chars().peekable();

    while let Some(ch) = chars.next() {
        match quote {
            Some(active) => {
                if ch == active {
                    quote = None;
                } else if ch == '\\' {
                    match chars.peek().copied() {
                        Some(next) if next == active || (active == '"' && next == '\\') => {
                            current.push(chars.next().unwrap_or(next));
                        }
                        _ => current.push(ch),
                    }
                } else {
                    current.push(ch);
                }
            }
            None if ch.is_whitespace() => {
                if started {
                    args.push(std::mem::take(&mut current));
                    started = false;
                }
            }
            None if ch == '"' || ch == '\'' => {
                quote = Some(ch);
                started = true;
            }
            None if ch == '\\' => {
                match chars.peek().copied() {
                    Some(next)
                        if next.is_whitespace() || next == '"' || next == '\'' || next == '\\' =>
                    {
                        current.push(chars.next().unwrap_or(next));
                    }
                    _ => current.push(ch),
                }
                started = true;
            }
            None => {
                current.push(ch);
                started = true;
            }
        }
    }
    if quote.is_some() {
        return Err("JVM 参数引号未闭合".to_owned());
    }
    if started {
        args.push(current);
    }
    Ok(args)
}

/// 一个"参数边界"：开关本身加上紧跟其后的非开关值（如 `-cp a;b`、`-p ALL-MODULE-PATH`）。
struct Group {
    key: String,
    tokens: Vec<String>,
}

fn groups(tokens: &[String]) -> Vec<Group> {
    let mut list: Vec<Group> = Vec::new();
    for token in tokens {
        if token.starts_with('-') && token.parse::<f64>().is_err() {
            list.push(Group {
                key: flag_key(token),
                tokens: vec![token.clone()],
            });
        } else if let Some(last) = list.last_mut() {
            last.tokens.push(token.clone());
        } else {
            list.push(Group {
                key: String::new(),
                tokens: vec![token.clone()],
            });
        }
    }
    list
}

/// `-Xmx4G` → `-Xmx`，`-Dfoo=bar` → `-Dfoo`，其余原样。
fn flag_key(token: &str) -> String {
    if let Some(rest) = token.strip_prefix("-D") {
        let name = rest.split('=').next().unwrap_or(rest);
        return format!("-D{name}");
    }
    if let Some(rest) = token.strip_prefix("-X") {
        let end = rest
            .find(|value: char| !value.is_ascii_alphabetic())
            .unwrap_or(rest.len());
        return format!("-X{}", &rest[..end]);
    }
    token.to_owned()
}

fn dedupe(tokens: Vec<String>) -> Vec<String> {
    let mut seen: HashMap<String, usize> = HashMap::new();
    let mut list: Vec<Group> = Vec::new();

    for group in groups(&tokens) {
        if SINGLE_KEYS.contains(&group.key.as_str()) {
            if let Some(index) = seen.get(&group.key).copied() {
                // 保留原位置、替换为最后一次的取值：classpath 仍在主类之前。
                list[index] = group;
                continue;
            }
            seen.insert(group.key.clone(), list.len());
        }
        list.push(group);
    }

    list.into_iter()
        .flat_map(|group| group.tokens)
        .collect::<Vec<_>>()
}

/// 第三方 Yggdrasil 需要 authlib-injector 作为 javaagent；jar 缺失时明确报错而不是静默用正版登录。
fn authlib_param(jar: &Path, server: &str) -> Result<String, String> {
    if !jar.is_file() {
        return Err(format!(
            "第三方账户需要 authlib-injector：把 authlib-injector.jar 放到 {}",
            jar.display()
        ));
    }
    Ok(format!("-javaagent:{}={}", jar.display(), server.trim()))
}

fn classpath(
    json: &Value,
    libraries_dir: &Path,
    version_dir: &Path,
    jar_id: &str,
    version_id: &str,
    include_client: bool,
) -> String {
    let mut entries: Vec<String> = Vec::new();

    if let Some(libraries) = json.get("libraries").and_then(Value::as_array) {
        for library in libraries {
            if !rule_allows(library.get("rules")) {
                continue;
            }
            let path = library
                .pointer("/downloads/artifact/path")
                .and_then(Value::as_str)
                .map(|value| value.to_owned())
                .or_else(|| {
                    let classifier = library
                        .get("natives")
                        .and_then(Value::as_object)
                        .and_then(|map| map.get(os_name()))
                        .and_then(Value::as_str)?
                        .replace(
                            "${arch}",
                            if cfg!(target_pointer_width = "64") {
                                "64"
                            } else {
                                "32"
                            },
                        );
                    if let Some(path) = library
                        .pointer(&format!("/downloads/classifiers/{classifier}/path"))
                        .and_then(Value::as_str)
                    {
                        return Some(path.to_owned());
                    }
                    library
                        .get("name")
                        .and_then(Value::as_str)
                        .map(|name| maven_path_with_classifier(name, &classifier))
                })
                .or_else(|| library.get("name").and_then(Value::as_str).map(maven_path));
            let Some(path) = path else {
                continue;
            };
            let entry = libraries_dir.join(path).to_string_lossy().into_owned();
            if !entries.contains(&entry) {
                entries.push(entry);
            }
        }
    }

    if include_client {
        let client_jar = if version_dir.join(format!("{version_id}.jar")).is_file() {
            version_dir.join(format!("{version_id}.jar"))
        } else {
            libraries_dir
                .parent()
                .unwrap_or(version_dir)
                .join("versions")
                .join(jar_id)
                .join(format!("{jar_id}.jar"))
        };
        entries.push(client_jar.to_string_lossy().into_owned());
    }

    entries.join(";")
}

fn maven_path(name: &str) -> String {
    let mut parts = name.split(':');
    let group = parts.next().unwrap_or_default();
    let artifact = parts.next().unwrap_or_default();
    let version = parts.next().unwrap_or_default();
    let classifier = parts.next();
    let file = match classifier {
        Some(value) if !value.is_empty() => format!("{artifact}-{version}-{value}.jar"),
        _ => format!("{artifact}-{version}.jar"),
    };
    format!(
        "{}/{}/{}/{}",
        group.replace('.', "/"),
        artifact,
        version,
        file
    )
}

fn maven_path_with_classifier(name: &str, classifier: &str) -> String {
    let base = maven_path(name);
    match base.strip_suffix(".jar") {
        Some(stem) => format!("{stem}-{classifier}.jar"),
        None => base,
    }
}

fn os_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "osx"
    } else {
        "linux"
    }
}

fn rule_allows(rules: Option<&Value>) -> bool {
    let Some(Value::Array(rules)) = rules else {
        return true;
    };
    if rules.is_empty() {
        return true;
    }

    let mut allowed = false;
    for rule in rules {
        let action = rule
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("allow");
        if rule_matches(rule) {
            allowed = action == "allow";
        }
    }

    allowed
}

fn rule_matches(rule: &Value) -> bool {
    if let Some(os) = rule.get("os") {
        if let Some(name) = os.get("name").and_then(Value::as_str) {
            if name != "windows" {
                return false;
            }
        }
        if let Some(arch) = os.get("arch").and_then(Value::as_str) {
            if arch != "x86_64" && arch != "amd64" {
                return false;
            }
        }
        if let Some(range) = os.get("versionRange").and_then(Value::as_object) {
            let Some(version) = system::os_version_number() else {
                return false;
            };
            if let Some(min) = range.get("min").and_then(Value::as_str) {
                if version_cmp(version, min) == std::cmp::Ordering::Less {
                    return false;
                }
            }
            if let Some(max) = range.get("max").and_then(Value::as_str) {
                if version_cmp(version, max) != std::cmp::Ordering::Less {
                    return false;
                }
            }
        }
    }

    if let Some(features) = rule.get("features").and_then(Value::as_object) {
        for value in features.values() {
            if value.as_bool().unwrap_or(false) {
                return false;
            }
        }
    }

    true
}

fn version_cmp(current: (u32, u32, u32), limit: &str) -> std::cmp::Ordering {
    let parts: Vec<u32> = limit
        .split('.')
        .map(|part| part.parse::<u32>().unwrap_or(0))
        .collect();
    let other = (
        parts.first().copied().unwrap_or(0),
        parts.get(1).copied().unwrap_or(0),
        parts.get(2).copied().unwrap_or(0),
    );
    (current.0, current.1, current.2).cmp(&other)
}

fn push_strings(target: &mut Vec<String>, value: &Value) {
    match value {
        Value::String(text) => target.push(text.clone()),
        Value::Array(items) => {
            for item in items {
                if let Value::String(text) = item {
                    target.push(text.clone());
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tokens(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn flag_key_cuts_value_but_keeps_name() {
        assert_eq!(flag_key("-Xmx4G"), "-Xmx");
        assert_eq!(flag_key("-Xss1m"), "-Xss");
        assert_eq!(flag_key("-Djava.library.path=C:/x"), "-Djava.library.path");
        assert_eq!(flag_key("-cp"), "-cp");
        assert_eq!(flag_key("--module-path"), "--module-path");
    }

    #[test]
    fn groups_keep_multi_value_arguments_together() {
        let list = groups(&tokens(&["-cp", "a.jar;b.jar", "-Dfoo=1", "value"]));
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].tokens, tokens(&["-cp", "a.jar;b.jar"]));
        assert_eq!(list[1].tokens, tokens(&["-Dfoo=1", "value"]));
    }

    #[test]
    fn dedupe_keeps_last_scalar_and_its_position() {
        let merged = dedupe(tokens(&[
            "-Xmx2G", "-Dfoo=1", "-Xmx8G", "-cp", "a.jar", "-Dfoo=2",
        ]));
        assert_eq!(
            merged,
            tokens(&["-Xmx8G", "-Dfoo=1", "-cp", "a.jar", "-Dfoo=2"])
        );
    }

    #[test]
    fn dedupe_collapses_classpath_as_one_unit() {
        let merged = dedupe(tokens(&["-cp", "old.jar", "-Dfoo=1", "-cp", "new.jar"]));
        assert_eq!(merged, tokens(&["-cp", "new.jar", "-Dfoo=1"]));
    }

    #[test]
    fn additive_module_flags_survive() {
        let merged = dedupe(tokens(&[
            "--add-opens",
            "java.base/a=ALL-UNNAMED",
            "--add-opens",
            "java.base/b=ALL-UNNAMED",
        ]));
        assert_eq!(merged.len(), 4);
    }

    #[test]
    fn negative_number_is_treated_as_value() {
        let merged = dedupe(tokens(&["-Dfoo=-1"]));
        assert_eq!(merged, tokens(&["-Dfoo=-1"]));
    }

    #[test]
    fn build_prefers_user_memory_and_keeps_single_classpath() {
        let json = serde_json::json!({
            "mainClass": "net.minecraft.client.main.Main",
            "arguments": {
                "jvm": ["-Xmx2G", "-DlibraryDirectory=${library_directory}"],
                "game": ["--username", "${auth_player_name}"]
            }
        });
        let settings = Settings {
            memory_mb: 4096,
            java_args: "-Xmx6G -Dcustom=1".to_owned(),
            ..Settings::default()
        };
        let account = LaunchAccount {
            username: "Steve".to_owned(),
            uuid: "0".repeat(32),
            access_token: String::new(),
            account_type: "离线账户".to_owned(),
            server: String::new(),
        };
        let patch = fixture(json, "1.20.1", "1.20.1", false);

        let args = build(&patch, &settings, &account).expect("args");

        let memories: Vec<&String> = args.iter().filter(|arg| arg.starts_with("-Xmx")).collect();
        assert_eq!(memories, vec!["-Xmx6G"]);
        assert_eq!(
            args.iter().filter(|arg| *arg == "-cp").count(),
            1,
            "classpath 只能出现一次"
        );
        assert!(args.iter().any(|arg| arg == "Steve"));
        assert!(args.iter().all(|arg| !arg.contains("${")));
        let main = args
            .iter()
            .position(|arg| arg == "net.minecraft.client.main.Main")
            .expect("main class");
        let cp = args.iter().position(|arg| arg == "-cp").expect("-cp");
        assert!(cp < main, "classpath 必须在主类之前");
    }

    #[test]
    fn build_uses_runtime_auto_memory_as_xmx() {
        let json = serde_json::json!({
            "mainClass": "net.minecraft.client.main.Main",
            "arguments": { "jvm": [], "game": [] }
        });
        let memory = crate::system::MemoryInfo {
            total_mb: 32768,
            available_mb: 16384,
        };
        let settings = Settings::default().runtime_with(&Default::default(), &memory);
        let account = LaunchAccount {
            username: "Player".to_owned(),
            uuid: "0".repeat(32),
            access_token: String::new(),
            account_type: "离线账户".to_owned(),
            server: String::new(),
        };
        let mut patch = fixture(json, "1.20.1", "1.20.1", false);
        patch.settings = settings;

        let args = build(&patch, &patch.settings, &account).expect("args");
        assert!(args.iter().any(|arg| arg == "-Xmx8192m"));
        assert!(!args.iter().any(|arg| arg == "-Xmx4096m"));
    }

    #[test]
    fn parse_java_args_keeps_quoted_and_windows_path_values() {
        let parsed = parse_java_args(
            r#"-Dfoo="bar baz" -Dpath='C:\Program Files\Java' -Dwin=C:\Games\MC -Dspace=a\ b"#,
        )
        .expect("parse");
        assert_eq!(
            parsed,
            tokens(&[
                "-Dfoo=bar baz",
                r"-Dpath=C:\Program Files\Java",
                r"-Dwin=C:\Games\MC",
                "-Dspace=a b"
            ])
        );
        assert!(parse_java_args("-Dfoo=\"unterminated").is_err());
    }

    #[test]
    fn gc_modes_official_defaults_and_logging_argument() {
        let json = serde_json::json!({
            "mainClass": "net.minecraft.client.main.Main",
            "arguments": {
                "jvm": ["-Dmanifest=1"],
                "default-user-jvm": [
                    { "value": ["-XX:+UseZGC", "-XX:OfficialOnly=1"] }
                ],
                "game": []
            },
            "logging": {
                "client": {
                    "argument": "-Dlog4j.configurationFile=${path}",
                    "file": { "id": "client-test.xml" }
                }
            }
        });
        let account = LaunchAccount {
            username: "Player".to_owned(),
            uuid: "0".repeat(32),
            access_token: String::new(),
            account_type: "离线账户".to_owned(),
            server: String::new(),
        };
        let build_with = |gc: &str| {
            let mut patch = fixture(json.clone(), "26.4.1", "26.4.1", false);
            patch.settings.jvm_gc = gc.to_owned();
            build(&patch, &patch.settings, &account).expect("args")
        };

        let automatic = build_with("auto");
        assert!(automatic.iter().any(|arg| arg == "-XX:+UseZGC"));
        assert!(automatic.iter().any(|arg| arg == "-XX:OfficialOnly=1"));
        assert!(!automatic.iter().any(|arg| arg == "-XX:+UseG1GC"));
        assert!(automatic.iter().any(|arg| {
            arg.starts_with("-Dlog4j.configurationFile=")
                && arg.contains("client-test.xml")
                && !arg.contains("${path}")
        }));

        let g1 = build_with("g1gc");
        assert!(g1.iter().any(|arg| arg == "-XX:+UseG1GC"));
        assert!(!g1.iter().any(|arg| arg == "-XX:+UseZGC"));
        assert!(!g1.iter().any(|arg| arg == "-XX:OfficialOnly=1"));

        let zgc = build_with("zgc-generational");
        assert!(zgc.iter().any(|arg| arg == "-XX:+UseZGC"));
        assert!(zgc.iter().any(|arg| arg == "-XX:+ZGenerational"));
        assert!(!zgc.iter().any(|arg| arg == "-XX:+UseG1GC"));

        let none = build_with("none");
        assert!(!none.iter().any(|arg| arg == "-XX:+UseG1GC"));
        assert!(!none.iter().any(|arg| arg == "-XX:+UseZGC"));
        assert!(!none.iter().any(|arg| arg == "-XX:OfficialOnly=1"));
    }

    #[test]
    fn version_range_comparison_handles_major_minor_build() {
        assert_eq!(
            version_cmp((10, 0, 26300), "10.0.17134"),
            std::cmp::Ordering::Greater
        );
        assert_eq!(
            version_cmp((10, 0, 17134), "10.0.17134"),
            std::cmp::Ordering::Equal
        );
        assert_eq!(version_cmp((6, 1, 7601), "10.0"), std::cmp::Ordering::Less);
    }

    #[test]
    fn authlib_param_requires_jar_and_builds_javaagent() {
        assert!(authlib_param(Path::new("Z:/missing/authlib-injector.jar"), "https://x").is_err());

        let jar = Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        let param = authlib_param(&jar, "https://littleskin.cn/api/yggdrasil").expect("param");
        assert!(param.starts_with("-javaagent:"), "{param}");
        assert!(
            param.ends_with("=https://littleskin.cn/api/yggdrasil"),
            "{param}"
        );
    }

    fn fixture(json: Value, version_id: &str, jar_id: &str, modular: bool) -> LaunchPatch {
        let game_dir = std::path::PathBuf::from("game");
        LaunchPatch {
            version_id: version_id.to_owned(),
            version_dir: game_dir.join("versions").join(version_id),
            game_dir: game_dir.clone(),
            game_root: game_dir,
            jar_id: jar_id.to_owned(),
            json,
            required_java: 17,
            modular,
            settings: Settings::default(),
        }
    }

    fn read(path: &Path) -> Value {
        serde_json::from_str(&std::fs::read_to_string(path).expect("read")).expect("json")
    }

    #[test]
    #[ignore = "依赖 ../.tmp-verify 下的真实游戏目录，缺失时静默跳过；手动运行才有意义"]
    fn merge_fabric_profile_into_parent() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../.tmp-verify/game");
        let parent = dir.join("versions/1.20.1/1.20.1.json");
        let child =
            dir.join("versions/fabric-loader-0.16.9-1.20.1/fabric-loader-0.16.9-1.20.1.json");
        if !parent.is_file() || !child.is_file() {
            return;
        }

        let merged = crate::version::manifest::merge_version(read(&parent), read(&child));
        assert_eq!(
            merged.get("mainClass").and_then(Value::as_str),
            Some("net.fabricmc.loader.impl.launch.knot.KnotClient")
        );
        let libraries = merged
            .get("libraries")
            .and_then(Value::as_array)
            .expect("libraries");
        assert!(libraries.len() > 20);

        let settings = Settings {
            game_dir: dir.to_string_lossy().into_owned(),
            ..Settings::default()
        };
        let account = LaunchAccount {
            username: "Player".to_owned(),
            uuid: "0".repeat(32),
            access_token: String::new(),
            account_type: "离线账户".to_owned(),
            server: String::new(),
        };
        let patch = fixture(merged, "fabric-loader-0.16.9-1.20.1", "1.20.1", false);
        let args = build(&patch, &settings, &account).expect("args");

        assert!(args.iter().any(|arg| arg == "-cp"));
        assert!(args
            .iter()
            .any(|arg| arg.contains("fabric-loader-0.16.9.jar")));
        assert!(args
            .iter()
            .any(|arg| arg.contains("versions\\1.20.1\\1.20.1.jar")));
        assert!(args
            .iter()
            .any(|arg| arg == "net.fabricmc.loader.impl.launch.knot.KnotClient"));
        let leftover: Vec<&String> = args.iter().filter(|arg| arg.contains("${")).collect();
        assert!(leftover.is_empty(), "未替换：{leftover:?}");
    }

    #[test]
    #[ignore = "需要 TURF_TEST_GAME_DIR 指向已装 Forge 实例的游戏目录，缺失时静默跳过"]
    fn forge_arguments_expand_module_path() {
        let Ok(game_dir) = std::env::var("TURF_TEST_GAME_DIR") else {
            return;
        };
        let dir = Path::new(&game_dir);
        let parent = dir.join("versions/1.20.1/1.20.1.json");
        let child = dir.join("versions/1.20.1-forge-47.4.0/1.20.1-forge-47.4.0.json");
        if !parent.is_file() || !child.is_file() {
            return;
        }

        let merged = crate::version::manifest::merge_version(read(&parent), read(&child));
        let settings = Settings {
            game_dir: game_dir.clone(),
            ..Settings::default()
        };
        let account = LaunchAccount {
            username: "Player".to_owned(),
            uuid: "0".repeat(32),
            access_token: String::new(),
            account_type: "离线账户".to_owned(),
            server: String::new(),
        };
        let patch = fixture(merged, "1.20.1-forge-47.4.0", "1.20.1", true);
        let args = build(&patch, &settings, &account).expect("args");

        let leftover: Vec<&String> = args.iter().filter(|arg| arg.contains("${")).collect();
        assert!(leftover.is_empty(), "未替换：{leftover:?}");
        assert!(args.iter().any(|arg| arg == "-p"), "缺少 module path");
        assert!(args.iter().any(|arg| arg == "ALL-MODULE-PATH"));
        assert!(args
            .iter()
            .any(|arg| arg.starts_with("-DlibraryDirectory=")));
        assert!(args.iter().any(|arg| arg.contains("bootstraplauncher")));
        assert!(args
            .iter()
            .any(|arg| arg == "cpw.mods.bootstraplauncher.BootstrapLauncher"));
    }

    #[test]
    fn classpath_uses_native_classifier_for_profile_libraries() {
        let classifier = if cfg!(target_os = "windows") {
            "natives-windows"
        } else if cfg!(target_os = "macos") {
            "natives-osx"
        } else {
            "natives-linux"
        };
        let json = serde_json::json!({
            "libraries": [{
                "name": "org.lwjgl.lwjgl:lwjgl-platform:2.9.4+legacyfabric.18",
                "url": "https://maven.legacyfabric.net/",
                "natives": {
                    "linux": "natives-linux",
                    "osx": "natives-osx",
                    "windows": "natives-windows"
                }
            }]
        });
        let game_dir = Path::new("C:/mc");
        let value = classpath(
            &json,
            &game_dir.join("libraries"),
            &game_dir.join("versions/instance"),
            "instance",
            "instance",
            false,
        );
        let expected = game_dir
            .join("libraries")
            .join(format!(
                "org/lwjgl/lwjgl/lwjgl-platform/2.9.4+legacyfabric.18/lwjgl-platform-2.9.4+legacyfabric.18-{classifier}.jar"
            ))
            .to_string_lossy()
            .replace('\\', "/");
        assert!(
            value
                .split(';')
                .any(|entry| entry.replace('\\', "/") == expected),
            "{value}"
        );
    }

    #[test]
    fn microsoft_launch_uses_configured_application_and_game_token() {
        let patch = fixture(
            serde_json::json!({
                "mainClass": "net.minecraft.client.main.Main",
                "arguments": {
                    "game": ["--clientId", "${clientid}", "--userType", "${user_type}", "--accessToken", "${auth_access_token}"]
                },
                "libraries": []
            }),
            "release",
            "release",
            false,
        );
        let settings = Settings {
            microsoft_client_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee".to_owned(),
            ..Settings::default()
        };
        let mut account = crate::account::active(&crate::account::AccountStore::default());
        account.account_type = "微软账户".to_owned();
        account.access_token = "test-game".to_owned();
        let args = build(&patch, &settings, &account).unwrap();
        assert!(args.ends_with(&[
            "--clientId".to_owned(),
            settings.microsoft_client_id,
            "--userType".to_owned(),
            "msa".to_owned(),
            "--accessToken".to_owned(),
            "test-game".to_owned(),
        ]));
    }

    #[test]
    fn legacy_auth_session_placeholder_uses_token_or_dash() {
        let json = serde_json::json!({
            "id": "legacy",
            "type": "release",
            "mainClass": "net.minecraft.client.main.Main",
            "arguments": {
                "jvm": ["-Djava.library.path=${natives_directory}"],
                "game": ["--session", "${auth_session}"]
            },
            "libraries": []
        });
        let mut account = LaunchAccount {
            username: "Steve".to_owned(),
            uuid: "0".repeat(32),
            access_token: String::new(),
            account_type: "离线账户".to_owned(),
            server: String::new(),
        };
        let patch = fixture(json, "legacy", "b1.7.3", false);
        let offline = build(&patch, &Settings::default(), &account).unwrap();
        let position = offline
            .iter()
            .position(|arg| arg == "--session")
            .expect("session flag");
        assert_eq!(offline[position + 1], "-");

        account.access_token = "abc".to_owned();
        account.uuid = "0123456789abcdef0123456789abcdef".to_owned();
        let online = build(&patch, &Settings::default(), &account).unwrap();
        let position = online
            .iter()
            .position(|arg| arg == "--session")
            .expect("session flag");
        assert_eq!(
            online[position + 1],
            "token:abc:0123456789abcdef0123456789abcdef"
        );
    }

    #[test]
    #[ignore = "需要 TURF_TEST_GAME_DIR 指向已安装各加载器实例的游戏目录"]
    fn installed_loader_arguments_build() {
        let Ok(game_dir) = std::env::var("TURF_TEST_GAME_DIR") else {
            return;
        };
        let settings = Settings {
            game_dir: game_dir.clone(),
            ..Settings::default()
        };
        let account = LaunchAccount {
            username: "Player".to_owned(),
            uuid: "0".repeat(32),
            access_token: String::new(),
            account_type: "离线账户".to_owned(),
            server: String::new(),
        };
        let ids = [
            "1.12.2-forge-14.23.5.2860",
            "1.7.10-forge-10.13.4.1614",
            "1.20.1-forge-47.4.0",
            "neoforge-21.1.72",
            "1.20.1-neoforge-47.1.106",
            "fabric-loader-0.16.9-1.20.1",
            "quilt-loader-0.23.1-1.20.1",
            "fabric-loader-0.20.1-1.12.2",
            "fabric-loader-0.20.1-b1.7.3",
            "1.12.2-OptiFine_HD_U_C5",
            "1.20.1-OptiFine_HD_U_I6",
            "1.12.2-LiteLoader-1.12.2-SNAPSHOT",
        ];
        for id in ids {
            let Ok(patch) = crate::version::patch::build(&settings, id) else {
                continue;
            };
            let args = build(&patch, &settings, &account)
                .unwrap_or_else(|error| panic!("{id} 构建启动参数失败：{error}"));
            let leftover: Vec<&String> = args.iter().filter(|arg| arg.contains("${")).collect();
            assert!(leftover.is_empty(), "{id} 存在未替换占位符：{leftover:?}");
            let joined = args.join(" ");
            if id.contains("OptiFine") {
                assert!(
                    joined.contains("--tweakClass optifine.OptiFineTweaker"),
                    "{id} 缺少 OptiFine tweaker：{joined}"
                );
                assert!(
                    joined.contains("OptiFine-") && joined.contains(".jar"),
                    "{id} 的 classpath 缺少 OptiFine 库：{joined}"
                );
            }
            if id.contains("LiteLoader") {
                assert!(
                    joined.contains("--tweakClass com.mumfrey.liteloader.launch.LiteLoaderTweaker"),
                    "{id} 缺少 LiteLoader tweaker：{joined}"
                );
                assert!(
                    joined.contains("liteloader-1.12.2-SNAPSHOT.jar"),
                    "{id} 的 classpath 缺少 LiteLoader 核心：{joined}"
                );
            }
            if id == "fabric-loader-0.20.1-1.12.2" || id == "fabric-loader-0.20.1-b1.7.3" {
                let suffix = format!("-{}.jar", {
                    if cfg!(target_os = "windows") {
                        "natives-windows"
                    } else if cfg!(target_os = "macos") {
                        "natives-osx"
                    } else {
                        "natives-linux"
                    }
                });
                assert!(
                    joined.contains(&format!("lwjgl-platform-2.9.4+legacyfabric.18{suffix}"))
                        || joined.contains(&format!("lwjgl-platform-2.9.4-babric.1{suffix}")),
                    "{id} 的 classpath 缺少 natives classifier：{joined}"
                );
            }
        }
    }
}
