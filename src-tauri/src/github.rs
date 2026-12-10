// 코단스 — 깃허브 요청 통로(읽기 전용 연결): 화면은 github.com 로그인 주소를 직접 부를 수 없어(CORS) 앱이 대신 보낸다 (2026-12-07)
use base64::Engine;
use serde::Serialize;

/// 이 통로가 보낼 수 있는 곳: 로그인·API·원본 파일. 다른 주소로 새지 않게 막는다
const ALLOWED: [&str; 3] = [
  "https://github.com/login/",
  "https://api.github.com/",
  "https://raw.githubusercontent.com/",
];

#[derive(Serialize)]
pub struct GithubReply {
  status: u16,
  body: String,
}

#[tauri::command]
pub async fn github_request(
  method: String,
  url: String,
  token: Option<String>,
  body: Option<String>,
  accept: Option<String>,
  binary: Option<bool>,
) -> Result<GithubReply, String> {
  if !ALLOWED.iter().any(|prefix| url.starts_with(prefix)) {
    return Err("깃허브 주소가 아니에요".into());
  }
  // 업데이트 확인과 같은 TLS 부품을 쓴다. 암호 엔진은 처음 한 번만 정한다
  if rustls::crypto::CryptoProvider::get_default().is_none() {
    let _ = rustls::crypto::ring::default_provider().install_default();
  }

  let client = reqwest::Client::builder()
    .user_agent("HansEditor")
    .build()
    .map_err(|error| error.to_string())?;
  let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|error| error.to_string())?;
  let mut request = client
    .request(method, &url)
    .header("Accept", accept.as_deref().unwrap_or("application/json"));
  if let Some(token) = token.filter(|token| !token.is_empty()) {
    request = request.bearer_auth(token);
  }
  if let Some(body) = body.filter(|body| !body.is_empty()) {
    request = request.header("Content-Type", "application/json").body(body);
  }

  let response = request
    .send()
    .await
    .map_err(|error| format!("인터넷에 연결되지 않았어요 — {error}"))?;
  let status = response.status().as_u16();
  let bytes = response.bytes().await.map_err(|error| error.to_string())?;
  let body = if binary.unwrap_or(false) {
    base64::engine::general_purpose::STANDARD.encode(&bytes)
  } else {
    String::from_utf8_lossy(&bytes).into_owned()
  };
  Ok(GithubReply { status, body })
}
