// Keep OAuth navigation out of the general-purpose browser and its URL/event history.
use crate::call_engine_rpc;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{
    webview::NewWindowResponse, AppHandle, Manager, Url, Webview, WebviewUrl, WebviewWindowBuilder,
    WindowEvent,
};
use tokio::sync::oneshot;

const LABEL: &str = "evose-lark";
const RPC_TIMEOUT: Duration = Duration::from_secs(90);

fn is_lark(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url
            .host_str()
            .is_some_and(|h| h == "larksuite.com" || h.ends_with(".larksuite.com"))
}

fn is_callback(url: &Url, redirect: &Url) -> bool {
    url.origin() == redirect.origin()
        && url.path() == redirect.path()
        && url.username().is_empty()
        && url.password().is_none()
}

#[tauri::command]
pub async fn evose_login(
    app: AppHandle,
    webview: Webview,
    options: Value,
) -> Result<Value, String> {
    if webview.label() != "main" {
        return Err("只能在 Ocira 主窗口登录".into());
    }
    if let Some(existing) = app.get_webview_window(LABEL) {
        let _ = existing.set_focus();
        return Err("请先完成或关闭已打开的 Lark 授权窗口".into());
    }
    let flow = call_engine_rpc(&app, "evose.begin", options, RPC_TIMEOUT).await?;
    if flow.get("channels").is_some() {
        return Ok(flow);
    }
    let parse = |key: &str| {
        flow[key]
            .as_str()
            .and_then(|s| Url::parse(s).ok())
            .ok_or_else(|| "EvoseAI 授权地址无效".to_string())
    };
    let start = parse("authorizeUrl")?;
    let redirect = parse("redirectUri")?;
    if !is_lark(&start) || redirect.scheme() != "https" || redirect.path() != "/login" {
        return Err("EvoseAI 授权地址无效".into());
    }

    let (sender, receiver) = oneshot::channel::<Result<String, String>>();
    let pending = Arc::new(Mutex::new(Some(sender)));
    let navigation = pending.clone();
    let window = WebviewWindowBuilder::new(&app, LABEL, WebviewUrl::External(start))
        .title("Ocira · 使用 Lark 登录 EvoseAI")
        // Lark hides the QR switch in its narrow mobile layout.
        .inner_size(1000., 720.)
        .center()
        .incognito(true)
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .on_navigation(move |url| {
            // Stop before the dashboard consumes the one-time code. The daemon validates state.
            if is_callback(url, &redirect) {
                if let Some(sender) = navigation.lock().unwrap().take() {
                    let _ = sender.send(Ok(url.to_string()));
                }
                return false;
            }
            is_lark(url)
        })
        .build()
        .map_err(|_| "无法打开 Lark 登录窗口".to_string())?;
    window.on_window_event(move |event| {
        if matches!(
            event,
            WindowEvent::Destroyed | WindowEvent::CloseRequested { .. }
        ) {
            if let Some(sender) = pending.lock().unwrap().take() {
                let _ = sender.send(Err("已取消 Lark 登录".into()));
            }
        }
    });
    let outcome = tokio::time::timeout(Duration::from_secs(300), receiver).await;
    let _ = window.destroy();
    let callback = outcome
        .map_err(|_| "Lark 登录超时，请重试")?
        .map_err(|_| "Lark 登录已中断")??;
    call_engine_rpc(
        &app,
        "evose.complete",
        json!({ "callback": callback }),
        RPC_TIMEOUT,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restrict_navigation_and_match_only_registered_return() {
        let url = |s| Url::parse(s).unwrap();
        assert!(is_lark(&url("https://accounts.larksuite.com/oauth")));
        assert!(!is_lark(&url("http://accounts.larksuite.com/oauth")));
        assert!(!is_lark(&url("https://fake-larksuite.com")));
        assert!(!is_lark(&url("https://larksuite.com.evil.example/")));
        let target = url("https://dash.example/login");
        assert!(is_callback(
            &url("https://dash.example/login?code=123"),
            &target
        ));
        assert!(!is_callback(
            &url("https://dash.example/login/next"),
            &target
        ));
        assert!(!is_callback(
            &url("https://dash.example:8888/login"),
            &target
        ));
    }
}
