use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

#[cfg(target_os = "windows")]
use std::fmt::Write as _;

use md5::{Digest, Md5};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::Value;

const CLIENT_ID: &str = "00000000402b5328";
const LOGIN_BASE: &str = "https://login.microsoftonline.com/consumers/oauth2/v2.0";
const SECRET_PREFIX: &str = "dpapi:v1:";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountInfo {
    pub id: String,
    pub username: String,
    pub uuid: String,
    pub account_type: String,
    pub expires_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountRecord {
    #[serde(flatten)]
    pub info: AccountInfo,
    pub access_token: String,
    pub refresh_token: String,
    /// 第三方认证服务地址，仅“第三方账户”使用。
    pub server: String,
}

impl Default for AccountRecord {
    fn default() -> Self {
        Self {
            info: AccountInfo {
                id: String::new(),
                username: String::new(),
                uuid: String::new(),
                account_type: "离线账户".to_owned(),
                expires_at: 0,
            },
            access_token: String::new(),
            refresh_token: String::new(),
            server: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AccountStore {
    pub accounts: Vec<AccountRecord>,
    pub active_id: String,
}

impl Default for AccountStore {
    fn default() -> Self {
        let account = offline("Player");
        Self {
            active_id: account.info.id.clone(),
            accounts: vec![account],
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountList {
    pub accounts: Vec<AccountInfo>,
    pub active_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCode {
    pub user_code: String,
    pub verification_uri: String,
    pub device_code: String,
    pub expires_in: u64,
    pub interval: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchAccount {
    pub username: String,
    pub uuid: String,
    pub access_token: String,
    pub account_type: String,
    /// 第三方 Yggdrasil 服务根地址；非空时启动注入 authlib-injector。
    pub server: String,
}

#[derive(Clone, Deserialize)]
struct TokenResponse {
    access_token: String,
    expires_in: u64,
    refresh_token: Option<String>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs())
        .unwrap_or(0)
}

fn file() -> PathBuf {
    crate::settings::config_dir().join("accounts.json")
}

#[cfg(target_os = "windows")]
mod dpapi {
    use std::{ffi::c_void, ptr};

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            data_in: *const DataBlob,
            data_description: *const u16,
            optional_entropy: *const DataBlob,
            reserved: *mut c_void,
            prompt_struct: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
        fn CryptUnprotectData(
            data_in: *const DataBlob,
            data_description: *mut *mut u16,
            optional_entropy: *const DataBlob,
            reserved: *mut c_void,
            prompt_struct: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(memory: *mut c_void) -> *mut c_void;
    }

    fn take_output(output: DataBlob) -> Vec<u8> {
        let bytes = if output.pb_data.is_null() || output.cb_data == 0 {
            Vec::new()
        } else {
            unsafe { std::slice::from_raw_parts(output.pb_data, output.cb_data as usize) }.to_vec()
        };
        if !output.pb_data.is_null() {
            unsafe {
                LocalFree(output.pb_data as *mut c_void);
            }
        }
        bytes
    }

    pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = DataBlob {
            cb_data: data.len() as u32,
            pb_data: data.as_ptr() as *mut u8,
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &input,
                ptr::null(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err(format!(
                "DPAPI 加密失败：{}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(take_output(output))
    }

    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
        let input = DataBlob {
            cb_data: data.len() as u32,
            pb_data: data.as_ptr() as *mut u8,
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        };
        if ok == 0 {
            return Err(format!(
                "DPAPI 解密失败：{}",
                std::io::Error::last_os_error()
            ));
        }
        Ok(take_output(output))
    }
}

#[cfg(target_os = "windows")]
fn hex_encode(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(text, "{byte:02x}");
    }
    text
}

#[cfg(target_os = "windows")]
fn hex_decode(text: &str) -> Result<Vec<u8>, String> {
    if text.len() % 2 != 0 {
        return Err("加密令牌长度无效".to_owned());
    }
    let bytes = text.as_bytes();
    let mut output = Vec::with_capacity(bytes.len() / 2);
    for pair in bytes.chunks_exact(2) {
        let part = std::str::from_utf8(pair).map_err(|_| "加密令牌编码无效".to_owned())?;
        output.push(u8::from_str_radix(part, 16).map_err(|_| "加密令牌编码无效".to_owned())?);
    }
    Ok(output)
}

#[cfg(target_os = "windows")]
fn protect_secret(value: &str) -> Result<String, String> {
    if value.is_empty() {
        return Ok(String::new());
    }
    let encrypted = dpapi::protect(value.as_bytes())?;
    Ok(format!("{SECRET_PREFIX}{}", hex_encode(&encrypted)))
}

#[cfg(not(target_os = "windows"))]
fn protect_secret(value: &str) -> Result<String, String> {
    Ok(value.to_owned())
}

#[cfg(target_os = "windows")]
fn unprotect_secret(value: &str) -> Result<String, String> {
    let Some(encoded) = value.strip_prefix(SECRET_PREFIX) else {
        return Ok(value.to_owned());
    };
    let encrypted = hex_decode(encoded)?;
    let plain = dpapi::unprotect(&encrypted)?;
    String::from_utf8(plain).map_err(|_| "账户令牌解密后不是有效文本".to_owned())
}

#[cfg(not(target_os = "windows"))]
fn unprotect_secret(value: &str) -> Result<String, String> {
    Ok(value.to_owned())
}

fn encode_store(store: &AccountStore) -> Result<String, String> {
    let mut disk = store.clone();
    for account in &mut disk.accounts {
        account.access_token = protect_secret(&account.access_token)?;
        account.refresh_token = protect_secret(&account.refresh_token)?;
    }
    serde_json::to_string_pretty(&disk).map_err(|error| format!("账户序列化失败：{error}"))
}

enum SecretRead {
    Empty,
    Plain,
    Protected,
    Failed,
}

fn decode_secret(field: &mut String) -> SecretRead {
    if field.is_empty() {
        return SecretRead::Empty;
    }
    if field.starts_with(SECRET_PREFIX) {
        match unprotect_secret(field) {
            Ok(value) => {
                *field = value;
                SecretRead::Protected
            }
            Err(_) => SecretRead::Failed,
        }
    } else {
        SecretRead::Plain
    }
}

/// 返回（账户表、是否含旧明文、是否有无法解密的令牌）。
/// 单个账户解密失败只清空该账户令牌并保留元数据，不再丢弃整库或覆盖原文件。
fn decode_store(text: &str) -> Result<(AccountStore, bool, bool), String> {
    let mut store: AccountStore =
        serde_json::from_str(text).map_err(|error| format!("账户文件解析失败：{error}"))?;
    let mut legacy_plaintext = false;
    let mut decrypt_failed = false;
    for account in &mut store.accounts {
        let access = decode_secret(&mut account.access_token);
        let refresh = decode_secret(&mut account.refresh_token);
        let failed = matches!(access, SecretRead::Failed) || matches!(refresh, SecretRead::Failed);
        if failed {
            account.access_token.clear();
            account.refresh_token.clear();
            decrypt_failed = true;
        } else {
            legacy_plaintext |=
                matches!(access, SecretRead::Plain) || matches!(refresh, SecretRead::Plain);
        }
    }
    Ok((store, legacy_plaintext, decrypt_failed))
}

fn backup_corrupt(path: &Path) -> Option<PathBuf> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    let mut name = path.file_name()?.to_os_string();
    name.push(format!(".corrupt-{stamp}"));
    let backup = path.with_file_name(name);
    if fs::rename(path, &backup).is_ok() {
        return Some(backup);
    }
    fs::copy(path, &backup).ok().map(|_| backup)
}

fn load_from(path: &Path) -> AccountStore {
    let Ok(text) = fs::read_to_string(path) else {
        return AccountStore::default();
    };
    let (mut store, legacy_plaintext, decrypt_failed) = match decode_store(&text) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("[account] {error}");
            if let Some(backup) = backup_corrupt(path) {
                eprintln!("[account] 已备份损坏的账户文件到 {}", backup.display());
            }
            return AccountStore::default();
        }
    };
    store.accounts.retain(|account| !account.info.id.is_empty());
    if store.accounts.is_empty() {
        return AccountStore::default();
    }
    if !store
        .accounts
        .iter()
        .any(|account| account.info.id == store.active_id)
    {
        store.active_id = store.accounts[0].info.id.clone();
    }
    if legacy_plaintext && !decrypt_failed {
        if let Err(error) = save_to_path(path, &store) {
            eprintln!("[account] 旧账户令牌加密迁移失败：{error}");
        }
    }
    store
}

fn save_to_path(path: &Path, store: &AccountStore) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("无法创建账户目录：{error}"))?;
    }
    let text = encode_store(store)?;
    let mut tmp_name = path.file_name().unwrap_or_default().to_os_string();
    tmp_name.push(format!(".tmp-{}", std::process::id()));
    let tmp = path.with_file_name(tmp_name);
    let write_result = (|| -> Result<(), String> {
        let mut file =
            fs::File::create(&tmp).map_err(|error| format!("创建账户临时文件失败：{error}"))?;
        std::io::Write::write_all(&mut file, text.as_bytes())
            .map_err(|error| format!("写入账户临时文件失败：{error}"))?;
        file.sync_all()
            .map_err(|error| format!("同步账户临时文件失败：{error}"))?;
        drop(file);
        fs::rename(&tmp, path).map_err(|error| format!("替换账户文件失败：{error}"))
    })();
    if let Err(error) = write_result {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    Ok(())
}

pub fn load() -> AccountStore {
    load_from(&file())
}

pub fn save(store: &AccountStore) -> Result<(), String> {
    save_to_path(&file(), store)
}

pub fn offline_uuid(username: &str) -> String {
    // Java UUID.nameUUIDFromBytes 使用 MD5（不是 SHA-1），随后设置 version 3 / RFC 4122 variant。
    let mut hasher = Md5::new();
    hasher.update(format!("OfflinePlayer:{username}").as_bytes());
    let mut bytes = hasher.finalize().to_vec();
    bytes[6] = (bytes[6] & 0x0f) | 0x30;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = bytes
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

fn normalize_uuid(value: &str) -> Result<String, String> {
    let hex: String = value
        .chars()
        .filter(|char| *char != '-')
        .collect::<String>()
        .to_lowercase();
    if hex.len() != 32 || !hex.chars().all(|char| char.is_ascii_hexdigit()) {
        return Err("UUID 需为 32 位十六进制或标准 36 位格式".to_owned());
    }
    Ok(format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    ))
}

pub fn offline(username: &str) -> AccountRecord {
    let username = username.trim();
    let username = if username.is_empty() {
        "Player"
    } else {
        username
    };
    AccountRecord {
        info: AccountInfo {
            id: format!("offline:{}", offline_uuid(username)),
            username: username.to_owned(),
            uuid: offline_uuid(username),
            account_type: "离线账户".to_owned(),
            expires_at: 0,
        },
        ..AccountRecord::default()
    }
}

pub fn infos(store: &AccountStore) -> Vec<AccountInfo> {
    store
        .accounts
        .iter()
        .map(|account| account.info.clone())
        .collect()
}

pub fn add_offline(store: &mut AccountStore, username: &str) -> Result<AccountInfo, String> {
    let account = offline(username);
    if store
        .accounts
        .iter()
        .any(|entry| entry.info.id == account.info.id)
    {
        return Err("同名离线账户已存在".to_owned());
    }
    let info = account.info.clone();
    store.accounts.push(account);
    store.active_id = info.id.clone();
    save(store)?;
    Ok(info)
}

/// 离线账户改用户名时 UUID 会跟着重算（沿用 OfflinePlayer 算法），
/// 显式传入 UUID 则覆盖；正版账户的 UUID 由 Mojang 决定，只允许改本地显示名。
pub fn update(
    store: &mut AccountStore,
    id: &str,
    username: Option<&str>,
    uuid: Option<&str>,
) -> Result<AccountInfo, String> {
    let index = store
        .accounts
        .iter()
        .position(|account| account.info.id == id)
        .ok_or_else(|| "账户不存在".to_owned())?;

    let current = store.accounts[index].info.clone();
    let offline = current.account_type == "离线账户";

    let name = username
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    if let Some(value) = name.as_deref() {
        let length = value.chars().count();
        if !(3..=16).contains(&length) {
            return Err("用户名需为 3-16 个字符".to_owned());
        }
    }

    let custom = uuid
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(normalize_uuid)
        .transpose()?;
    if custom.is_some() && !offline {
        return Err("正版账户的 UUID 由 Mojang 决定，无法修改".to_owned());
    }

    let next_name = name.clone().unwrap_or_else(|| current.username.clone());
    let next_uuid = match (&custom, offline) {
        (Some(value), _) => value.clone(),
        (None, true) if name.is_some() => offline_uuid(&next_name),
        _ => current.uuid.clone(),
    };
    let next_id = if offline {
        format!("offline:{next_uuid}")
    } else {
        current.id.clone()
    };

    if store
        .accounts
        .iter()
        .any(|account| account.info.id == next_id && account.info.id != current.id)
    {
        return Err("该 UUID 已被其他账户占用".to_owned());
    }

    store.accounts[index].info.username = next_name;
    store.accounts[index].info.uuid = next_uuid;
    store.accounts[index].info.id = next_id.clone();
    if store.active_id == current.id {
        store.active_id = next_id;
    }
    save(store)?;
    Ok(store.accounts[index].info.clone())
}

pub fn select(store: &mut AccountStore, id: &str) -> Result<(), String> {
    if !store.accounts.iter().any(|account| account.info.id == id) {
        return Err("账户不存在".to_owned());
    }
    store.active_id = id.to_owned();
    save(store)
}

pub fn remove(store: &mut AccountStore, id: &str) -> Result<(), String> {
    store.accounts.retain(|account| account.info.id != id);
    if store.accounts.is_empty() {
        store.accounts.push(offline("Player"));
    }
    if store.active_id == id
        || !store
            .accounts
            .iter()
            .any(|account| account.info.id == store.active_id)
    {
        store.active_id = store.accounts[0].info.id.clone();
    }
    save(store)
}

pub fn active(store: &AccountStore) -> LaunchAccount {
    let account = store
        .accounts
        .iter()
        .find(|account| account.info.id == store.active_id)
        .or_else(|| store.accounts.first());
    match account {
        Some(account) => LaunchAccount {
            username: account.info.username.clone(),
            uuid: account.info.uuid.clone(),
            access_token: account.access_token.clone(),
            account_type: account.info.account_type.clone(),
            server: account.server.clone(),
        },
        None => LaunchAccount {
            username: "Player".to_owned(),
            uuid: offline_uuid("Player"),
            access_token: String::new(),
            account_type: "离线账户".to_owned(),
            server: String::new(),
        },
    }
}

/// 第三方 Yggdrasil：地址拼接与响应解析抽成纯函数，登录流程只做编排。
fn authlib_endpoint(server: &str, path: &str) -> String {
    format!("{}/authserver/{path}", server.trim().trim_end_matches('/'))
}

#[derive(Clone, Deserialize)]
struct AuthlibProfile {
    id: String,
    name: String,
}

#[derive(Clone, Deserialize)]
struct AuthlibToken {
    #[serde(rename = "accessToken")]
    access_token: String,
    #[serde(rename = "selectedProfile", default)]
    selected_profile: Option<AuthlibProfile>,
    #[serde(rename = "availableProfiles", default)]
    available_profiles: Vec<AuthlibProfile>,
}

fn parse_authlib(text: &str) -> Result<(String, AuthlibProfile), String> {
    let token: AuthlibToken =
        serde_json::from_str(text).map_err(|error| format!("解析认证响应失败：{error}"))?;
    let profile = token
        .selected_profile
        .clone()
        .or_else(|| token.available_profiles.first().cloned())
        .ok_or("该账户没有可用的角色")?;
    Ok((token.access_token, profile))
}

fn authlib_error(text: &str, status: reqwest::StatusCode) -> String {
    serde_json::from_str::<Value>(text)
        .ok()
        .and_then(|json| {
            json.get("errorMessage")
                .or_else(|| json.get("error"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        })
        .unwrap_or_else(|| format!("认证失败：HTTP {status}"))
}

/// 以 Yggdrasil 协议登录第三方服务；网络阶段只返回记录，不接触共享账户存储。
pub async fn authenticate_authlib(
    http: &reqwest::Client,
    server: &str,
    username: &str,
    password: &str,
) -> Result<AccountRecord, String> {
    let endpoint = authlib_endpoint(server, "authenticate");
    let body = serde_json::json!({
        "agent": { "name": "Minecraft", "version": 1 },
        "username": username,
        "password": password,
        "requestUser": false,
    });
    let response = http
        .post(&endpoint)
        .json(&body)
        .send()
        .await
        .map_err(|error| format!("连接认证服务器失败：{error}"))?;
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("读取认证响应失败：{error}"))?;
    if !status.is_success() {
        return Err(authlib_error(&text, status));
    }
    let (access_token, profile) = parse_authlib(&text)?;
    let uuid = normalize_uuid(&profile.id).unwrap_or(profile.id);
    let id = format!("authlib:{uuid}");

    Ok(AccountRecord {
        info: AccountInfo {
            id,
            username: profile.name,
            uuid,
            account_type: "第三方账户".to_owned(),
            expires_at: 0,
        },
        access_token,
        refresh_token: String::new(),
        server: server.trim().to_owned(),
    })
}

/// 把第三方登录结果合并进最新账户表；同 UUID 的旧记录被替换，其余账户与并发修改保留。
pub fn merge_authlib(
    store: &mut AccountStore,
    record: AccountRecord,
) -> Result<AccountInfo, String> {
    let id = record.info.id.clone();
    let info = record.info.clone();
    store.accounts.retain(|account| account.info.id != id);
    store.active_id = id.clone();
    store.accounts.push(record);
    save(store)?;
    Ok(info)
}

async fn json_request<T: DeserializeOwned>(
    response: reqwest::Response,
    label: &str,
) -> Result<T, String> {
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("{label}读取失败：{error}"))?;
    if !status.is_success() {
        let detail = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|value| {
                value["error_description"]
                    .as_str()
                    .or_else(|| value["error"].as_str())
                    .or_else(|| value["errorMessage"].as_str())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| text.chars().take(240).collect());
        return Err(format!("{label}失败（HTTP {status}）：{detail}"));
    }
    serde_json::from_str(&text).map_err(|error| format!("{label}响应格式错误：{error}"))
}

pub async fn start_device(http: &reqwest::Client) -> Result<DeviceCode, String> {
    #[derive(Deserialize)]
    struct Response {
        user_code: String,
        verification_uri: String,
        device_code: String,
        expires_in: u64,
        interval: u64,
    }
    let response: Response = json_request(
        http.post(format!("{LOGIN_BASE}/devicecode"))
            .form(&[
                ("client_id", CLIENT_ID),
                ("scope", "XboxLive.signin offline_access"),
            ])
            .send()
            .await
            .map_err(|error| format!("请求微软登录失败：{error}"))?,
        "请求微软登录",
    )
    .await?;
    Ok(DeviceCode {
        user_code: response.user_code,
        verification_uri: response.verification_uri,
        device_code: response.device_code,
        expires_in: response.expires_in,
        interval: response.interval.max(1),
    })
}

async fn token(http: &reqwest::Client, form: &[(&str, &str)]) -> Result<TokenResponse, String> {
    json_request(
        http.post(format!("{LOGIN_BASE}/token"))
            .form(form)
            .send()
            .await
            .map_err(|error| format!("微软令牌请求失败：{error}"))?,
        "微软令牌",
    )
    .await
}

async fn finish_device(
    http: &reqwest::Client,
    device_code: &str,
    interval: u64,
    expires_in: u64,
) -> Result<MicrosoftAccount, String> {
    let started = now();
    let mut delay = interval.max(1);
    loop {
        if now().saturating_sub(started) >= expires_in {
            return Err("登录已超时，请重新获取验证码".to_owned());
        }
        tokio::time::sleep(Duration::from_secs(delay)).await;
        let response = http
            .post(format!("{LOGIN_BASE}/token"))
            .form(&[
                ("client_id", CLIENT_ID),
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                ("device_code", device_code),
            ])
            .send()
            .await
            .map_err(|error| format!("等待微软授权失败：{error}"))?;
        let text = response
            .text()
            .await
            .map_err(|error| format!("读取授权结果失败：{error}"))?;
        if let Ok(token) = serde_json::from_str::<TokenResponse>(&text) {
            return microsoft_account(http, token).await;
        }
        let error = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|value| value["error"].as_str().map(str::to_owned))
            .unwrap_or_default();
        match error.as_str() {
            "authorization_pending" => {}
            "slow_down" => delay += 5,
            "authorization_declined" => return Err("已取消微软授权".to_owned()),
            "expired_token" => return Err("登录验证码已过期".to_owned()),
            _ => return Err(format!("微软授权失败：{error}")),
        }
    }
}

struct MicrosoftAccount {
    info: AccountInfo,
    access_token: String,
    refresh_token: String,
}

async fn microsoft_account(
    http: &reqwest::Client,
    token: TokenResponse,
) -> Result<MicrosoftAccount, String> {
    let xbox: Value = json_request(
        http.post("https://user.auth.xboxlive.com/user/authenticate")
            .json(&serde_json::json!({
                "Properties": {
                    "AuthMethod": "RPS",
                    "SiteName": "user.auth.xboxlive.com",
                    "RpsTicket": format!("d={}", token.access_token)
                },
                "RelyingParty": "http://auth.xboxlive.com",
                "TokenType": "JWT"
            }))
            .send()
            .await
            .map_err(|error| format!("Xbox Live 登录失败：{error}"))?,
        "Xbox Live 登录",
    )
    .await?;
    let xbox_token = xbox["Token"].as_str().ok_or("Xbox Live 未返回令牌")?;
    let xsts: Value = json_request(
        http.post("https://xsts.auth.xboxlive.com/xsts/authorize")
            .json(&serde_json::json!({
                "Properties": { "SandboxId": "RETAIL", "UserTokens": [xbox_token] },
                "RelyingParty": "rp://api.minecraftservices.com/",
                "TokenType": "JWT"
            }))
            .send()
            .await
            .map_err(|error| format!("Xbox XSTS 验证失败：{error}"))?,
        "Xbox XSTS 验证",
    )
    .await?;
    let xsts_token = xsts["Token"].as_str().ok_or("XSTS 未返回令牌")?;
    let uhs = xsts["DisplayClaims"]["xui"][0]["uhs"]
        .as_str()
        .ok_or("XSTS 未返回用户标识")?;
    let minecraft: Value = json_request(
        http.post("https://api.minecraftservices.com/authentication/login_with_xbox")
            .json(&serde_json::json!({ "identityToken": format!("XBL3.0 x={uhs};{xsts_token}") }))
            .send()
            .await
            .map_err(|error| format!("Minecraft 登录失败：{error}"))?,
        "Minecraft 登录",
    )
    .await?;
    let access_token = minecraft["access_token"]
        .as_str()
        .ok_or("Minecraft 未返回访问令牌")?
        .to_owned();
    let profile: Value = json_request(
        http.get("https://api.minecraftservices.com/minecraft/profile")
            .bearer_auth(&access_token)
            .send()
            .await
            .map_err(|error| format!("读取正版档案失败：{error}"))?,
        "读取正版档案",
    )
    .await?;
    let username = profile["name"]
        .as_str()
        .ok_or("该账户没有 Minecraft 档案")?;
    let uuid = profile["id"].as_str().ok_or("正版档案缺少 UUID")?;
    let uuid = if uuid.len() == 32 {
        format!(
            "{}-{}-{}-{}-{}",
            &uuid[0..8],
            &uuid[8..12],
            &uuid[12..16],
            &uuid[16..20],
            &uuid[20..32]
        )
    } else {
        uuid.to_owned()
    };
    Ok(MicrosoftAccount {
        info: AccountInfo {
            id: format!("microsoft:{uuid}"),
            username: username.to_owned(),
            uuid,
            account_type: "微软账户".to_owned(),
            expires_at: now() + token.expires_in,
        },
        access_token,
        refresh_token: token.refresh_token.unwrap_or_default(),
    })
}

enum ActivePlan {
    Ready(LaunchAccount),
    Refresh {
        target_id: String,
        refresh_token: String,
    },
}

fn plan_active(store: &AccountStore) -> Result<ActivePlan, String> {
    let Some(record) = store
        .accounts
        .iter()
        .find(|account| account.info.id == store.active_id)
        .or_else(|| store.accounts.first())
    else {
        return Ok(ActivePlan::Ready(active(store)));
    };
    if record.info.account_type == "离线账户" {
        return Ok(ActivePlan::Ready(active(store)));
    }
    if record.info.account_type == "第三方账户" {
        if record.access_token.is_empty() {
            return Err("第三方账户登录已失效，请在账户管理中重新登录".to_owned());
        }
        return Ok(ActivePlan::Ready(active(store)));
    }
    if record.info.expires_at > now() + 300 && !record.access_token.is_empty() {
        return Ok(ActivePlan::Ready(active(store)));
    }
    if record.refresh_token.is_empty() {
        return Err("微软登录已过期，请在账户管理中重新登录".to_owned());
    }
    Ok(ActivePlan::Refresh {
        target_id: record.info.id.clone(),
        refresh_token: record.refresh_token.clone(),
    })
}

/// 预检用的账户就绪判断，与 `ensure_active_live` 共用同一套计划逻辑，不发起网络请求。
pub fn launch_readiness(store: &AccountStore) -> Result<String, String> {
    match plan_active(store)? {
        ActivePlan::Ready(account) => {
            if account.username.trim().is_empty() {
                Err("没有可用账户，请先在账户页添加".to_owned())
            } else {
                Ok(format!("{} 已就绪", account.account_type))
            }
        }
        ActivePlan::Refresh { .. } => Ok("微软令牌将在启动时自动刷新".to_owned()),
    }
}

/// 只更新指定账户的令牌与到期时间；网络等待期间新增、删除、改名或切换的其他账户都保留。
fn merge_refreshed_tokens(
    store: &mut AccountStore,
    target_id: &str,
    expires_at: u64,
    access_token: String,
    refresh_token: String,
) -> bool {
    let Some(record) = store
        .accounts
        .iter_mut()
        .find(|account| account.info.id == target_id)
    else {
        return false;
    };
    record.info.expires_at = expires_at;
    record.access_token = access_token;
    record.refresh_token = refresh_token;
    true
}

fn rotated_refresh_token(current: &str, returned: Option<&str>) -> String {
    returned
        .filter(|value| !value.is_empty())
        .unwrap_or(current)
        .to_owned()
}

/// OAuth 刷新成功后立即保存轮换后的 refresh token；后续 Xbox/Minecraft 步骤失败也不能丢。
fn merge_refresh_token(store: &mut AccountStore, target_id: &str, refresh_token: &str) -> bool {
    let Some(record) = store
        .accounts
        .iter_mut()
        .find(|account| account.info.id == target_id)
    else {
        return false;
    };
    record.refresh_token = refresh_token.to_owned();
    true
}

/// 启动前解析当前活动账户：需要刷新时只在网络阶段使用快照，返回后重新加锁合并到最新账户表。
pub async fn ensure_active_live(
    http: &reqwest::Client,
    accounts: &Arc<Mutex<AccountStore>>,
) -> Result<LaunchAccount, String> {
    for _ in 0..4 {
        let plan = {
            let store = accounts.lock().unwrap_or_else(|error| error.into_inner());
            plan_active(&store)?
        };
        let (target_id, refresh_token) = match plan {
            ActivePlan::Ready(account) => return Ok(account),
            ActivePlan::Refresh {
                target_id,
                refresh_token,
            } => (target_id, refresh_token),
        };
        let token = token(
            http,
            &[
                ("client_id", CLIENT_ID),
                ("grant_type", "refresh_token"),
                ("refresh_token", &refresh_token),
                ("scope", "XboxLive.signin offline_access"),
            ],
        )
        .await?;
        let next_refresh = rotated_refresh_token(&refresh_token, token.refresh_token.as_deref());
        if next_refresh != refresh_token {
            let mut store = accounts.lock().unwrap_or_else(|error| error.into_inner());
            if merge_refresh_token(&mut store, &target_id, &next_refresh) {
                save(&store)?;
            }
        }
        let refreshed = microsoft_account(http, token).await?;
        let next_refresh = if refreshed.refresh_token.is_empty() {
            next_refresh
        } else {
            refreshed.refresh_token
        };
        let mut store = accounts.lock().unwrap_or_else(|error| error.into_inner());
        if merge_refreshed_tokens(
            &mut store,
            &target_id,
            refreshed.info.expires_at,
            refreshed.access_token,
            next_refresh,
        ) {
            save(&store)?;
        }
    }
    Err("账户状态在启动前持续变化，请重试".to_owned())
}

/// 等待微软设备码授权；网络阶段不持有账户锁，授权成功后只提交一条新记录。
pub async fn finish_device_account(
    http: &reqwest::Client,
    device: &DeviceCode,
) -> Result<AccountRecord, String> {
    let pending = finish_device(
        http,
        &device.device_code,
        device.interval,
        device.expires_in,
    )
    .await?;
    Ok(AccountRecord {
        info: pending.info,
        access_token: pending.access_token,
        refresh_token: pending.refresh_token,
        ..AccountRecord::default()
    })
}

/// 将设备码登录结果并入最新账户表；登录期间新增或切换的其他账户不会被旧快照覆盖。
fn apply_device_account(store: &mut AccountStore, record: AccountRecord) -> AccountInfo {
    let info = record.info.clone();
    store.accounts.retain(|account| account.info.id != info.id);
    store.active_id = info.id.clone();
    store.accounts.push(record);
    info
}

pub fn merge_device_account(
    store: &mut AccountStore,
    record: AccountRecord,
) -> Result<AccountInfo, String> {
    let info = apply_device_account(store, record);
    save(store)?;
    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authlib_endpoint_trims_trailing_slash() {
        assert_eq!(
            authlib_endpoint("https://littleskin.cn/api/yggdrasil/", "authenticate"),
            "https://littleskin.cn/api/yggdrasil/authserver/authenticate"
        );
        assert_eq!(
            authlib_endpoint("  https://example.com  ", "refresh"),
            "https://example.com/authserver/refresh"
        );
    }

    #[test]
    fn parse_authlib_prefers_selected_profile() {
        let text = r#"{
            "accessToken": "token",
            "selectedProfile": { "id": "abc", "name": "Steve" },
            "availableProfiles": [{ "id": "def", "name": "Alex" }]
        }"#;
        let (token, profile) = parse_authlib(text).expect("parse");
        assert_eq!(token, "token");
        assert_eq!(profile.name, "Steve");

        let fallback = r#"{"accessToken":"t","availableProfiles":[{"id":"def","name":"Alex"}]}"#;
        let (_, profile) = parse_authlib(fallback).expect("fallback");
        assert_eq!(profile.name, "Alex");

        assert!(
            parse_authlib(r#"{"accessToken":"t"}"#).is_err(),
            "没有角色应报错"
        );
    }

    #[test]
    fn authlib_error_prefers_message_field() {
        let status = reqwest::StatusCode::FORBIDDEN;
        let message = authlib_error(
            r#"{"error":"ForbiddenOperationException","errorMessage":"密码错误"}"#,
            status,
        );
        assert_eq!(message, "密码错误");
        assert_eq!(
            authlib_error("not json", status),
            "认证失败：HTTP 403 Forbidden"
        );
    }

    fn authlib_store(token: &str) -> AccountStore {
        AccountStore {
            active_id: "authlib:player".to_owned(),
            accounts: vec![AccountRecord {
                info: AccountInfo {
                    id: "authlib:player".to_owned(),
                    username: "Player".to_owned(),
                    uuid: "00000000000000000000000000000001".to_owned(),
                    account_type: "第三方账户".to_owned(),
                    expires_at: 0,
                },
                access_token: token.to_owned(),
                refresh_token: String::new(),
                server: "https://example.com/api/yggdrasil".to_owned(),
            }],
        }
    }

    #[tokio::test]
    async fn authlib_account_launches_without_microsoft_refresh() {
        let http = reqwest::Client::new();
        let accounts = Arc::new(Mutex::new(authlib_store("yggdrasil-access-token")));
        let account = ensure_active_live(&http, &accounts)
            .await
            .expect("third-party account should not enter Microsoft refresh");
        assert_eq!(account.account_type, "第三方账户");
        assert_eq!(account.access_token, "yggdrasil-access-token");
        assert_eq!(account.server, "https://example.com/api/yggdrasil");
    }

    #[tokio::test]
    async fn authlib_account_without_token_reports_third_party_expiry() {
        let http = reqwest::Client::new();
        let accounts = Arc::new(Mutex::new(authlib_store("")));
        let error = ensure_active_live(&http, &accounts)
            .await
            .expect_err("empty third-party token should be rejected");
        assert!(error.contains("第三方账户"));
    }

    #[test]
    fn refresh_merge_keeps_concurrent_account_changes() {
        let mut store = authlib_store("old");
        store.accounts[0].info.account_type = "微软账户".to_owned();
        store.accounts[0].refresh_token = "refresh-old".to_owned();
        // 网络刷新等待期间：改名、新增并切换到离线账户，再删除另一条记录。
        store.accounts[0].info.username = "LocalName".to_owned();
        let added = offline("Alex");
        let added_id = added.info.id.clone();
        store.accounts.push(added);
        store.active_id = added_id.clone();

        assert!(merge_refreshed_tokens(
            &mut store,
            "authlib:player",
            now() + 3600,
            "access-new".to_owned(),
            "refresh-new".to_owned(),
        ));
        assert_eq!(
            store.active_id, added_id,
            "刷新不能抢走用户后来切换的活动账户"
        );
        assert_eq!(store.accounts.len(), 2, "刷新不能丢掉后来新增的账户");
        assert_eq!(store.accounts[0].info.username, "LocalName");
        assert_eq!(store.accounts[0].access_token, "access-new");
        assert_eq!(store.accounts[0].refresh_token, "refresh-new");
        assert!(!merge_refreshed_tokens(
            &mut store,
            "deleted-account",
            now() + 3600,
            String::new(),
            String::new(),
        ));
    }

    #[test]
    fn device_merge_keeps_other_accounts_and_selects_new_one() {
        let mut store = authlib_store("keep");
        let added = offline("Alex");
        let added_id = added.info.id.clone();
        store.accounts.push(added);
        store.active_id = added_id.clone();
        let record = AccountRecord {
            info: AccountInfo {
                id: "microsoft:new".to_owned(),
                username: "Official".to_owned(),
                uuid: "new".to_owned(),
                account_type: "微软账户".to_owned(),
                expires_at: now() + 3600,
            },
            access_token: "ms-access".to_owned(),
            refresh_token: "ms-refresh".to_owned(),
            server: String::new(),
        };
        let info = apply_device_account(&mut store, record);
        assert_eq!(info.id, "microsoft:new");
        assert_eq!(store.active_id, "microsoft:new");
        assert_eq!(store.accounts.len(), 3, "原账户与并发新增账户都保留");
        assert!(store.accounts.iter().any(|item| item.info.id == added_id));
        assert!(store
            .accounts
            .iter()
            .any(|item| item.info.id == "authlib:player"));
    }

    #[test]
    fn refresh_token_rotation_prefers_new_value_and_keeps_other_fields() {
        assert_eq!(rotated_refresh_token("old", Some("new")), "new".to_owned());
        assert_eq!(rotated_refresh_token("old", None), "old".to_owned());
        assert_eq!(rotated_refresh_token("old", Some("")), "old".to_owned());

        let mut store = authlib_store("access-old");
        store.accounts[0].info.account_type = "微软账户".to_owned();
        store.accounts[0].info.expires_at = 123;
        store.accounts[0].refresh_token = "refresh-old".to_owned();
        assert!(merge_refresh_token(
            &mut store,
            "authlib:player",
            "refresh-new"
        ));
        assert_eq!(store.accounts[0].refresh_token, "refresh-new");
        assert_eq!(store.accounts[0].access_token, "access-old");
        assert_eq!(store.accounts[0].info.expires_at, 123);
        assert!(!merge_refresh_token(&mut store, "missing", "ignored"));
    }

    #[test]
    fn launch_readiness_matches_refresh_plan_without_network() {
        let mut store = authlib_store("token");
        assert!(launch_readiness(&store).unwrap().contains("已就绪"));
        store.accounts[0].access_token.clear();
        assert!(launch_readiness(&store).unwrap_err().contains("第三方账户"));

        let mut store = AccountStore::default();
        let mut microsoft = offline("Official");
        microsoft.info.account_type = "微软账户".to_owned();
        microsoft.info.expires_at = 0;
        microsoft.access_token = "expired".to_owned();
        microsoft.refresh_token.clear();
        store.accounts = vec![microsoft];
        store.active_id = store.accounts[0].info.id.clone();
        assert!(launch_readiness(&store)
            .unwrap_err()
            .contains("微软登录已过期"));
        store.accounts[0].refresh_token = "refresh".to_owned();
        assert!(launch_readiness(&store).unwrap().contains("自动刷新"));
    }

    #[test]
    fn account_store_encrypts_tokens_at_rest_and_roundtrips() {
        let mut store = authlib_store("access-secret");
        store.accounts[0].refresh_token = "refresh-secret".to_owned();
        let text = encode_store(&store).expect("encode store");
        #[cfg(target_os = "windows")]
        {
            assert!(text.contains(SECRET_PREFIX));
            assert!(!text.contains("access-secret"));
            assert!(!text.contains("refresh-secret"));
        }
        let (decoded, legacy, failed) = decode_store(&text).expect("decode store");
        assert!(!legacy);
        assert!(!failed);
        assert_eq!(decoded.accounts[0].access_token, "access-secret");
        assert_eq!(decoded.accounts[0].refresh_token, "refresh-secret");
    }

    #[test]
    fn legacy_plaintext_account_store_is_detected_and_decodable() {
        let store = authlib_store("legacy-access");
        let text = serde_json::to_string_pretty(&store).expect("serialize legacy");
        let (decoded, legacy, failed) = decode_store(&text).expect("decode legacy");
        assert!(legacy);
        assert!(!failed);
        assert_eq!(decoded.accounts[0].access_token, "legacy-access");
    }

    #[test]
    fn legacy_plaintext_file_is_migrated_on_load() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "turf-account-migration-{}-{stamp}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp account dir");
        let path = dir.join("accounts.json");
        let mut store = authlib_store("legacy-access-secret");
        store.accounts[0].refresh_token = "legacy-refresh-secret".to_owned();
        fs::write(&path, serde_json::to_string_pretty(&store).unwrap()).expect("write legacy");

        let loaded = load_from(&path);
        assert_eq!(loaded.accounts[0].access_token, "legacy-access-secret");
        assert_eq!(loaded.accounts[0].refresh_token, "legacy-refresh-secret");
        let disk = fs::read_to_string(&path).expect("read migrated file");
        #[cfg(target_os = "windows")]
        {
            assert!(!disk.contains("legacy-access-secret"));
            assert!(!disk.contains("legacy-refresh-secret"));
            assert!(disk.contains(SECRET_PREFIX));
            let (decoded, legacy, failed) = decode_store(&disk).expect("decode migrated file");
            assert!(!legacy);
            assert!(!failed);
            assert_eq!(decoded.accounts[0].access_token, "legacy-access-secret");
            assert_eq!(decoded.accounts[0].refresh_token, "legacy-refresh-secret");
        }
        #[cfg(not(target_os = "windows"))]
        let _ = disk;
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn undecryptable_account_keeps_metadata_and_clears_only_tokens() {
        let raw = r#"{
            "accounts": [{
                "id": "microsoft:user-1",
                "username": "Official",
                "uuid": "00000000-0000-0000-0000-000000000001",
                "accountType": "微软账户",
                "expiresAt": 9999999999,
                "accessToken": "dpapi:v1:00",
                "refreshToken": "dpapi:v1:00",
                "server": ""
            }],
            "activeId": "microsoft:user-1"
        }"#;
        let (store, legacy, failed) = decode_store(raw).expect("decode partial failure");
        assert!(failed);
        assert!(!legacy);
        assert_eq!(store.accounts.len(), 1);
        assert_eq!(store.accounts[0].info.username, "Official");
        assert_eq!(store.accounts[0].info.account_type, "微软账户");
        assert!(store.accounts[0].access_token.is_empty());
        assert!(store.accounts[0].refresh_token.is_empty());
        assert!(launch_readiness(&store).is_err());
    }

    #[test]
    fn corrupt_account_file_is_backed_up_before_default_store() {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "turf-account-corrupt-{}-{stamp}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        let path = dir.join("accounts.json");
        fs::write(&path, "{not valid json").expect("write corrupt file");
        let loaded = load_from(&path);
        assert_eq!(loaded.accounts.len(), 1);
        assert_eq!(loaded.accounts[0].info.account_type, "离线账户");
        assert!(!path.exists(), "损坏文件应被移走备份");
        let backup = fs::read_dir(&dir)
            .expect("read dir")
            .flatten()
            .find(|entry| entry.file_name().to_string_lossy().contains(".corrupt-"))
            .expect("backup file");
        assert_eq!(
            fs::read_to_string(backup.path()).expect("read backup"),
            "{not valid json"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn dpapi_roundtrip_uses_randomized_ciphertext() {
        let first = protect_secret("secret-value").expect("protect");
        let second = protect_secret("secret-value").expect("protect again");
        assert!(first.starts_with(SECRET_PREFIX));
        assert_ne!(first, second);
        assert!(!first.contains("secret-value"));
        assert_eq!(
            unprotect_secret(&first).expect("unprotect"),
            "secret-value".to_owned()
        );
    }

    #[test]
    fn offline_uuid_matches_java_name_uuid_from_bytes_vectors() {
        // Java: UUID.nameUUIDFromBytes("OfflinePlayer:Player".getBytes(UTF_8))
        assert_eq!(
            offline_uuid("Player"),
            "a01e3843-e521-3998-958a-f459800e4d11"
        );
        assert_eq!(
            offline("Steve").info.uuid,
            offline_uuid("Steve"),
            "离线账户构造必须使用同一标准算法"
        );
        assert_ne!(offline_uuid("Player"), offline_uuid("player"));
    }
}
