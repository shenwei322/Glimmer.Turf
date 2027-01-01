use std::{sync::Mutex, time::Duration};

use reqwest::{Client, RequestBuilder, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::{
    sync::oneshot,
    time::{self, Instant},
};

use super::{
    file, merge_device_account, normalize_uuid, now, AccountInfo, AccountRecord, AccountStore,
};

#[cfg(test)]
mod tests;

const SCOPE: &str = "XboxLive.signin offline_access";
const CANCELLED: &str = "已取消微软登录";
const EXPIRED: &str = "验证码已过期，请重新获取";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceCode {
    session_id: String,
    user_code: String,
    verification_uri: String,
    expires_in: u64,
}

#[derive(Deserialize)]
struct DeviceResponse {
    user_code: String,
    verification_uri: String,
    device_code: String,
    expires_in: u32,
    interval: Option<u32>,
}

struct Pending {
    client_id: String,
    device_code: String,
    deadline: Instant,
    interval: Duration,
}

#[derive(Default)]
struct Session {
    generation: u64,
    pending: Option<Pending>,
    cancel: Option<oneshot::Sender<()>>,
}

impl Session {
    fn reset(&mut self) -> String {
        self.generation = self.generation.wrapping_add(1);
        self.pending = None;
        self.cancel = None;
        self.generation.to_string()
    }

    fn check(&self, id: &str) -> Result<(), String> {
        if self.generation.to_string() == id {
            Ok(())
        } else {
            Err(CANCELLED.to_owned())
        }
    }
}

#[derive(Default)]
pub struct MicrosoftLogin {
    session: Mutex<Session>,
    services: Services,
}

impl MicrosoftLogin {
    fn lock(&self) -> std::sync::MutexGuard<'_, Session> {
        self.session
            .lock()
            .unwrap_or_else(|error| error.into_inner())
    }

    pub async fn start(&self, http: &Client, client_id: &str) -> Result<DeviceCode, String> {
        let session_id = self.lock().reset();
        let request = http
            .post(format!("{}/devicecode", self.services.oauth))
            .form(&[("client_id", client_id), ("scope", SCOPE)]);
        let response: DeviceResponse =
            serde_json::from_value(send(request, "申请微软验证码").await?)
                .map_err(|_| "微软未返回完整的设备授权信息")?;
        if !matches!(
            response.verification_uri.trim_end_matches('/'),
            "https://www.microsoft.com/link"
                | "https://microsoft.com/link"
                | "https://microsoft.com/devicelogin"
                | "https://www.microsoft.com/devicelogin"
                | "https://aka.ms/devicelogin"
        ) {
            return Err("微软授权页面地址异常，已停止登录".to_owned());
        }
        if response.user_code.trim().is_empty()
            || response.device_code.trim().is_empty()
            || response.expires_in == 0
        {
            return Err("微软未返回有效的登录验证码".to_owned());
        }
        let expires_in = u64::from(response.expires_in);
        let mut session = self.lock();
        session.check(&session_id)?;
        session.pending = Some(Pending {
            client_id: client_id.to_owned(),
            device_code: response.device_code,
            deadline: Instant::now() + Duration::from_secs(expires_in),
            interval: Duration::from_secs(u64::from(response.interval.unwrap_or(5).max(1))),
        });
        Ok(DeviceCode {
            session_id,
            user_code: response.user_code,
            verification_uri: response.verification_uri,
            expires_in,
        })
    }

    pub fn cancel(&self, session_id: &str) {
        let mut session = self.lock();
        if session.check(session_id).is_ok() {
            session.reset();
        }
    }

    pub async fn finish(
        &self,
        http: &Client,
        session_id: &str,
        accounts: &Mutex<AccountStore>,
    ) -> Result<AccountInfo, String> {
        self.complete(http, session_id, |record| {
            let mut store = accounts.lock().unwrap_or_else(|error| error.into_inner());
            merge_device_account(&mut store, record, &file())
        })
        .await
    }

    async fn complete(
        &self,
        http: &Client,
        session_id: &str,
        commit: impl FnOnce(AccountRecord) -> Result<AccountInfo, String>,
    ) -> Result<AccountInfo, String> {
        let (sender, cancelled) = oneshot::channel();
        let pending = {
            let mut session = self.lock();
            session.check(session_id)?;
            let pending = session.pending.take().ok_or("此验证码已在使用或已经失效")?;
            session.cancel = Some(sender);
            pending
        };
        let result = tokio::select! {
            _ = cancelled => return Err(CANCELLED.to_owned()),
            result = async {
                let token = time::timeout_at(pending.deadline, self.services.poll(http, &pending))
                    .await.map_err(|_| EXPIRED)??;
                self.services.account(http, token).await
            } => result,
        };
        // 取消与网络响应可能同时就绪，提交账户前必须在同一把锁内再次确认会话。
        let mut session = self.lock();
        session.check(session_id)?;
        session.reset();
        commit(result?)
    }
}

pub(super) struct Services {
    oauth: String,
    xbox: String,
    xsts: String,
    minecraft: String,
}

impl Default for Services {
    fn default() -> Self {
        Self {
            oauth: "https://login.microsoftonline.com/consumers/oauth2/v2.0".to_owned(),
            xbox: "https://user.auth.xboxlive.com/user/authenticate".to_owned(),
            xsts: "https://xsts.auth.xboxlive.com/xsts/authorize".to_owned(),
            minecraft: "https://api.minecraftservices.com".to_owned(),
        }
    }
}

#[derive(Deserialize)]
pub(super) struct OAuthToken {
    access_token: String,
    pub(super) refresh_token: Option<String>,
}

fn auth_error(status: StatusCode, body: &Value, stage: &str) -> String {
    match body["error"].as_str() {
        Some("invalid_client")
            if body["error_codes"].as_array().is_some_and(|codes| {
                codes
                    .iter()
                    .any(|code| matches!(code.as_u64(), Some(70002 | 7000218)))
            }) =>
        {
            return "微软要求此应用启用“允许公共客户端流”。请在 Entra 应用的身份验证 → 高级设置中设为“是”并保存，无需创建客户端密钥。"
                .to_owned()
        }
        Some("unauthorized_client" | "invalid_client" | "invalid_scope") => {
            return "微软拒绝了应用配置，请核对微软登录应用 ID、个人账户支持和公共客户端流。"
                .to_owned()
        }
        Some("authorization_declined" | "access_denied") => {
            return "已拒绝微软授权，请重新登录".to_owned()
        }
        Some("expired_token" | "bad_verification_code") => return EXPIRED.to_owned(),
        Some("invalid_grant" | "interaction_required") if stage == "微软授权" => {
            return "微软登录授权已失效，请重新获取验证码".to_owned()
        }
        Some("invalid_grant" | "interaction_required") => {
            return "微软授权已失效，请在账户管理中重新登录".to_owned()
        }
        _ => {}
    }
    match body["XErr"].as_u64() {
        Some(2148916233) => {
            return "该微软账户尚无 Xbox 档案，请先登录 Xbox 创建玩家档案。".to_owned()
        }
        Some(2148916235) => return "当前账户所在地区不支持 Xbox Live。".to_owned(),
        Some(2148916236 | 2148916237) => return "请先在 Xbox 完成账户年龄验证。".to_owned(),
        Some(2148916238) => {
            return "该账户需要家庭组织者在微软家庭设置中允许使用 Xbox Live。".to_owned()
        }
        _ => {}
    }
    match (stage, status) {
        ("读取 Minecraft 档案", StatusCode::NOT_FOUND) => {
            "找不到 Minecraft Java 版档案，请确认游戏所有权或有效订阅，并在官方启动器创建角色。"
                .to_owned()
        }
        ("Minecraft 登录" | "读取 Minecraft 档案", StatusCode::FORBIDDEN) => {
            "Minecraft 服务拒绝访问，请确认应用 ID 已获准访问 Minecraft 服务，并检查账户权限。"
                .to_owned()
        }
        (_, StatusCode::TOO_MANY_REQUESTS) => format!("{stage}请求过于频繁，请稍后重试"),
        _ => format!("{stage}失败（HTTP {}），请稍后重试", status.as_u16()),
    }
}

async fn response_json(
    request: RequestBuilder,
    stage: &str,
) -> Result<(StatusCode, Value), String> {
    let response = request
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|_| format!("{stage}连接失败，请检查网络或代理设置"))?;
    let status = response.status();
    let body = match response.json::<Value>().await {
        Ok(value) => value,
        Err(_) if !status.is_success() => Value::Null,
        Err(_) => return Err(format!("{stage}响应格式错误")),
    };
    Ok((status, body))
}

async fn send(request: RequestBuilder, stage: &str) -> Result<Value, String> {
    let (status, body) = response_json(request, stage).await?;
    if !status.is_success() {
        return Err(auth_error(status, &body, stage));
    }
    Ok(body)
}

fn oauth_token(body: Value) -> Result<OAuthToken, String> {
    serde_json::from_value::<OAuthToken>(body)
        .ok()
        .filter(|token| !token.access_token.trim().is_empty())
        .ok_or_else(|| "微软未返回有效的访问令牌".to_owned())
}

fn required<'a>(field: &'a Value, message: &str) -> Result<&'a str, String> {
    field
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| message.to_owned())
}

impl Services {
    async fn poll(&self, http: &Client, pending: &Pending) -> Result<OAuthToken, String> {
        let mut interval = pending.interval;
        loop {
            time::sleep(interval).await;
            if Instant::now() >= pending.deadline {
                return Err(EXPIRED.to_owned());
            }
            let request = http.post(format!("{}/token", self.oauth)).form(&[
                ("client_id", pending.client_id.as_str()),
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                ("device_code", &pending.device_code),
            ]);
            let (status, body) = response_json(request, "等待微软授权").await?;
            if status.is_success() {
                return oauth_token(body);
            }
            match body["error"].as_str() {
                Some("authorization_pending") => {}
                Some("slow_down") => interval += Duration::from_secs(5),
                _ => return Err(auth_error(status, &body, "微软授权")),
            }
        }
    }

    pub(super) async fn refresh(
        &self,
        http: &Client,
        client_id: &str,
        refresh_token: &str,
    ) -> Result<OAuthToken, String> {
        let request = http.post(format!("{}/token", self.oauth)).form(&[
            ("client_id", client_id),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
            ("scope", SCOPE),
        ]);
        oauth_token(send(request, "刷新微软授权").await?)
    }

    pub(super) async fn account(
        &self,
        http: &Client,
        token: OAuthToken,
    ) -> Result<AccountRecord, String> {
        let xbox = send(
            http.post(&self.xbox).json(&json!({
                "Properties": {
                    "AuthMethod": "RPS",
                    "SiteName": "user.auth.xboxlive.com",
                    "RpsTicket": format!("d={}", token.access_token)
                },
                "RelyingParty": "http://auth.xboxlive.com",
                "TokenType": "JWT"
            })),
            "Xbox Live 登录",
        )
        .await?;
        let xbox_token = required(&xbox["Token"], "Xbox Live 未返回令牌")?;
        let xsts = send(
            http.post(&self.xsts).json(&json!({
                "Properties": { "SandboxId": "RETAIL", "UserTokens": [xbox_token] },
                "RelyingParty": "rp://api.minecraftservices.com/",
                "TokenType": "JWT"
            })),
            "Xbox XSTS 验证",
        )
        .await?;
        let xsts_token = required(&xsts["Token"], "XSTS 未返回令牌")?;
        let uhs = required(
            &xsts["DisplayClaims"]["xui"][0]["uhs"],
            "XSTS 未返回用户标识",
        )?;
        let minecraft = send(
            http.post(format!("{}/authentication/login_with_xbox", self.minecraft))
                .json(&json!({ "identityToken": format!("XBL3.0 x={uhs};{xsts_token}") })),
            "Minecraft 登录",
        )
        .await?;
        let access_token = required(&minecraft["access_token"], "Minecraft 未返回访问令牌")?;
        let expires_at = minecraft["expires_in"]
            .as_u64()
            .filter(|seconds| *seconds > 0)
            .and_then(|seconds| now().checked_add(seconds))
            .ok_or("Minecraft 未返回有效的令牌期限")?;
        let profile = send(
            http.get(format!("{}/minecraft/profile", self.minecraft))
                .bearer_auth(access_token),
            "读取 Minecraft 档案",
        )
        .await?;
        let username = required(&profile["name"], "该账户没有 Minecraft 档案")?;
        let uuid = normalize_uuid(required(&profile["id"], "Minecraft 档案缺少 UUID")?)?;
        Ok(AccountRecord {
            info: AccountInfo {
                id: format!("microsoft:{uuid}"),
                username: username.to_owned(),
                uuid,
                account_type: "微软账户".to_owned(),
                expires_at,
            },
            access_token: access_token.to_owned(),
            refresh_token: token.refresh_token.unwrap_or_default(),
            ..AccountRecord::default()
        })
    }
}
