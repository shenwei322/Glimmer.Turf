use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    thread,
};

use super::*;

const APP: &str = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const DEVICE: &str = r#"{"user_code":"SAMPLE","device_code":"internal-only","expires_in":60,"interval":1,"verification_uri":"https://www.microsoft.com/link"}"#;

fn mock_services(
    steps: Vec<(&'static str, &'static str, u16, &'static str)>,
) -> (MicrosoftLogin, Client) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    thread::spawn(move || {
        for (path, expected, status, body) in steps {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(4)))
                .unwrap();
            let mut reader = BufReader::new(&stream);
            let mut headers = String::new();
            let mut length = 0;
            loop {
                let mut line = String::new();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                if line == "\r\n" {
                    break;
                }
                if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    length = value.trim().parse().unwrap();
                }
                headers.push_str(&line);
            }
            let mut data = vec![0; length];
            reader.read_exact(&mut data).unwrap();
            assert!(headers.starts_with(path));
            assert!(
                headers.contains(expected) || String::from_utf8(data).unwrap().contains(expected)
            );
            write!(stream, "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        }
    });
    let login = MicrosoftLogin {
        services: Services {
            oauth: base.clone(),
            xbox: format!("{base}/xbox"),
            xsts: format!("{base}/xsts"),
            minecraft: base,
        },
        ..MicrosoftLogin::default()
    };
    (login, Client::builder().no_proxy().build().unwrap())
}

#[tokio::test]
async fn device_login_persists_only_game_credentials_after_authorization() {
    let (login, http) = mock_services(vec![
        ("POST /devicecode ", APP, 200, DEVICE),
        (
            "POST /token ",
            "device_code=internal-only",
            400,
            r#"{"error":"authorization_pending"}"#,
        ),
        (
            "POST /token ",
            APP,
            200,
            r#"{"access_token":"test-oauth","refresh_token":"test-refresh","expires_in":300}"#,
        ),
        (
            "POST /xbox ",
            "d=test-oauth",
            200,
            r#"{"Token":"test-xbox"}"#,
        ),
        (
            "POST /xsts ",
            "test-xbox",
            200,
            r#"{"Token":"test-xsts","DisplayClaims":{"xui":[{"uhs":"sample"}]}}"#,
        ),
        (
            "POST /authentication/login_with_xbox ",
            "XBL3.0 x=sample;test-xsts",
            200,
            r#"{"access_token":"test-game","expires_in":86400}"#,
        ),
        (
            "GET /minecraft/profile ",
            "Bearer test-game",
            200,
            r#"{"name":"PlayerTest","id":"00000000000000000000000000000001"}"#,
        ),
    ]);
    let code = login.start(&http, APP).await.unwrap();
    let public = serde_json::to_value(&code).unwrap();
    assert_eq!(public["userCode"], "SAMPLE");
    assert_eq!(public.as_object().unwrap().len(), 4);
    assert!(!public.to_string().contains("internal-only"));
    let mut store = AccountStore::default();
    let path = std::env::temp_dir().join(format!(
        "glimmer-login-{}-{}.json",
        std::process::id(),
        now()
    ));
    let info = login
        .complete(&http, &code.session_id, |record| {
            merge_device_account(&mut store, record, &path)
        })
        .await
        .unwrap();
    let loaded = super::super::load_from(&path);
    fs::remove_file(path).unwrap();
    assert_eq!(info.id, "microsoft:00000000-0000-0000-0000-000000000001");
    assert!(info.expires_at > now() + 86000);
    assert_eq!(store.active_id, info.id);
    assert_eq!(loaded.active_id, info.id);
    assert_eq!(loaded.accounts.len(), 2);
    assert_eq!(loaded.accounts[1].access_token, "test-game");
    assert_eq!(loaded.accounts[1].refresh_token, "test-refresh");
    assert!(login
        .complete(&http, &code.session_id, |_| panic!())
        .await
        .is_err());
}

#[tokio::test]
async fn newer_session_and_explicit_cancel_stop_polling() {
    let (login, http) = mock_services(vec![
        ("POST /devicecode ", APP, 200, DEVICE),
        ("POST /devicecode ", APP, 200, DEVICE),
    ]);
    let first = login.start(&http, APP).await.unwrap();
    let (old, new) = tokio::join!(
        biased;
        login.complete(&http, &first.session_id, |_| panic!()),
        login.start(&http, APP),
    );
    assert_eq!(old.unwrap_err(), CANCELLED);
    let id = new.unwrap().session_id;
    login.cancel(&first.session_id);
    let (result, ()) = tokio::join!(
        biased;
        login.complete(&http, &id, |_| panic!()),
        async {
            assert!(login.lock().cancel.is_some());
            login.cancel(&id);
            login.cancel(&id);
        },
    );
    assert_eq!(result.unwrap_err(), CANCELLED);
}

#[tokio::test]
async fn deadline_includes_time_before_polling_and_slow_down() {
    let (login, http) = mock_services(vec![
        ("POST /devicecode ", APP, 200, DEVICE),
        (
            "POST /token ",
            "device_code=",
            400,
            r#"{"error":"slow_down"}"#,
        ),
    ]);
    let code = login.start(&http, APP).await.unwrap();
    {
        let mut session = login.lock();
        let pending = session.pending.as_mut().unwrap();
        pending.deadline = Instant::now() + Duration::from_millis(400);
        pending.interval = Duration::from_millis(10);
    }
    let error = login
        .complete(&http, &code.session_id, |_| panic!())
        .await
        .unwrap_err();
    assert_eq!(error, EXPIRED);
}

#[tokio::test]
async fn rejects_untrusted_verification_page_and_declined_code() {
    let (login, http) = mock_services(vec![
        (
            "POST /devicecode ",
            APP,
            200,
            r#"{"user_code":"SAMPLE","device_code":"internal","expires_in":60,"verification_uri":"https://www.microsoft.com.example.org/link"}"#,
        ),
        ("POST /devicecode ", APP, 200, DEVICE),
        (
            "POST /token ",
            "device_code=",
            400,
            r#"{"error":"authorization_declined","error_description":"private"}"#,
        ),
    ]);
    assert!(login.start(&http, APP).await.is_err());
    assert!(login.lock().pending.is_none());
    let code = login.start(&http, APP).await.unwrap();
    let error = login
        .complete(&http, &code.session_id, |_| panic!())
        .await
        .unwrap_err();
    assert!(error.contains("拒绝"));
    assert!(!error.contains("private"));
}

#[tokio::test]
async fn refresh_uses_configured_application_and_reports_invalid_grant() {
    let (login, http) = mock_services(vec![
        (
            "POST /token ",
            APP,
            200,
            r#"{"access_token":"test-oauth","refresh_token":"rotated"}"#,
        ),
        (
            "POST /token ",
            "refresh_token=rotated",
            400,
            r#"{"error":"invalid_grant"}"#,
        ),
    ]);
    let token = login
        .services
        .refresh(&http, APP, "previous")
        .await
        .unwrap();
    let rotated = token.refresh_token.unwrap();
    assert_eq!(rotated, "rotated");
    let error = login
        .services
        .refresh(&http, APP, &rotated)
        .await
        .err()
        .unwrap();
    assert!(error.contains("重新登录"));
}

#[test]
fn login_errors_never_echo_server_payloads() {
    for (stage, status, body, hint) in [
        (
            "申请微软验证码",
            400,
            json!({"error":"unauthorized_client"}),
            "应用",
        ),
        (
            "申请微软验证码",
            401,
            json!({"error":"invalid_client","error_codes":[70002]}),
            "公共客户端流",
        ),
        (
            "申请微软验证码",
            401,
            json!({"error":"invalid_client","error_codes":[7000218]}),
            "公共客户端流",
        ),
        (
            "Xbox XSTS 验证",
            401,
            json!({"XErr":2148916233_u64}),
            "Xbox 档案",
        ),
        (
            "Xbox XSTS 验证",
            401,
            json!({"XErr":2148916238_u64}),
            "家庭",
        ),
        ("Minecraft 登录", 403, json!({}), "获准"),
        ("读取 Minecraft 档案", 404, json!({}), "Java 版档案"),
        ("微软授权", 400, json!({"error":"expired_token"}), EXPIRED),
        (
            "微软授权",
            400,
            json!({"error":"invalid_grant"}),
            "重新获取验证码",
        ),
        (
            "刷新微软授权",
            400,
            json!({"error":"invalid_grant"}),
            "重新登录",
        ),
        ("微软授权", 502, json!({"error":"private"}), "502"),
    ] {
        let message = auth_error(StatusCode::from_u16(status).unwrap(), &body, stage);
        assert!(message.contains(hint));
        assert!(!message.contains("private"));
    }
}

#[test]
fn save_failure_keeps_current_account() {
    let mut store = AccountStore::default();
    let previous = store.active_id.clone();
    let path = std::env::current_exe().unwrap().join("accounts.json");
    assert!(merge_device_account(&mut store, super::super::offline("Other"), &path).is_err());
    assert_eq!(store.active_id, previous);
    assert_eq!(store.accounts.len(), 1);
}
