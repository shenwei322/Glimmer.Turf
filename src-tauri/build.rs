use std::{env, fs, path::PathBuf, process::Command};

/// 把 git 短哈希注入编译产物，供「关于」页显示构建来源；
/// 没有 git 或不在仓库里时保持 `unknown`，不阻断构建。
fn build_hash() -> String {
    Command::new("git")
        .args(["rev-parse", "--short", "HEAD"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty())
        .unwrap_or_else(|| "unknown".to_owned())
}

fn main() {
    println!("cargo:rustc-env=GLIMMER_BUILD_HASH={}", build_hash());
    println!("cargo:rerun-if-changed=../.git/HEAD");
    println!("cargo:rerun-if-env-changed=GLIMMER_MICROSOFT_CLIENT_ID");
    #[cfg(target_os = "windows")]
    embed_manifest();
    // 清单由 embed_manifest 统一写入所有目标；保留 tauri-build 的图标与版本资源，
    // 但不让它再写默认清单，否则 GNU ld 会报多个非默认清单冲突。
    let attributes = tauri_build::Attributes::new()
        .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}

/// tauri-build 只把应用清单写入 bin；单元测试和集成测试同样链接依赖
/// Common Controls v6 的代码，缺少清单会在测试框架启动前加载失败。
#[cfg(target_os = "windows")]
fn embed_manifest() {
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"))
        .join("windows.manifest");
    println!("cargo:rerun-if-changed={}", manifest.display());
    let rc = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR")).join("app-manifest.rc");
    let manifest = manifest.to_string_lossy().replace('\\', "/");
    fs::write(&rc, format!("1 24 \"{manifest}\"\n")).expect("write app manifest resource");
    embed_resource::compile_for_everything(&rc, embed_resource::NONE)
        .manifest_required()
        .expect("embed app manifest");
}
