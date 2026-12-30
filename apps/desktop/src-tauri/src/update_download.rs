// The updater owns both the checked manifest and signature verification. Only
// change transport for the public GitHub asset, never take a URL from the UI.
use futures_util::{stream, StreamExt, TryStreamExt};
use reqwest::{
    header::{ACCEPT_ENCODING, CONTENT_RANGE, ETAG, IF_RANGE, RANGE},
    Client, StatusCode, Url,
};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{ipc::Channel, AppHandle, Manager, ResourceId, Webview};
use tauri_plugin_updater::Update;

const CONNECTIONS: usize = 4;
const PART: usize = 8 * 1024 * 1024;
const MAX_SIZE: usize = 512 * 1024 * 1024;

#[tauri::command]
pub async fn install_desktop_update(
    app: AppHandle,
    webview: Webview,
    rid: ResourceId,
    progress: Channel<(usize, Option<u64>)>,
) -> Result<(), String> {
    if webview.label() != "main" {
        return Err("Only the main window can install updates".into());
    }
    let update = webview
        .resources_table()
        .get::<Update>(rid)
        .map_err(|e| e.to_string())?;
    let url = &update.download_url;
    if url.scheme() == "https"
        && url.host_str() == Some("github.com")
        && url.path().starts_with("/hwx-1/ocira/releases/download/")
        && update.headers.is_empty()
        && update.proxy.is_none()
        && !update.no_proxy
    {
        // Separate HTTP/1.1 connections avoid sharing a single throttled HTTP/2 stream.
        if let Ok(client) = Client::builder()
            .https_only(true)
            .http1_only()
            .user_agent("Ocira-Updater")
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(20))
            .build()
        {
            let state = Mutex::new((0, Instant::now()));
            let report = |n, total| {
                let mut state = state.lock().unwrap();
                state.0 += n;
                if n == 0 || state.0 == total || state.1.elapsed() >= Duration::from_millis(120) {
                    let _ = progress.send((state.0, Some(total as u64)));
                    state.1 = Instant::now();
                }
            };
            if let Some(bytes) = parallel_download(&client, url, &report).await {
                // Update::install verifies the signature before installing. Never
                // retry installation or suppress a verification error.
                update.install(bytes).map_err(|e| e.to_string())?;
                let launch_ctx = app.state::<crate::app_relaunch::LaunchContext>();
                crate::app_relaunch::refresh_installed_bundle(&launch_ctx);
                return Ok(());
            }
        }
    }
    // Mirrors, missing range support, or exhausted retries use Tauri's original path.
    let _ = progress.send((0, None));
    let mut done = 0;
    update
        .download_and_install(
            |n, total| {
                done += n;
                let _ = progress.send((done, total));
            },
            || {},
        )
        .await
        .map_err(|e| e.to_string())?;
    let launch_ctx = app.state::<crate::app_relaunch::LaunchContext>();
    crate::app_relaunch::refresh_installed_bundle(&launch_ctx);
    Ok(())
}

type Report<'a> = dyn Fn(usize, usize) + Sync + 'a;

async fn parallel_download(client: &Client, url: &Url, report: &Report<'_>) -> Option<Vec<u8>> {
    let probe = client
        .get(url.clone())
        .header(ACCEPT_ENCODING, "identity")
        .header(RANGE, "bytes=0-0")
        .send()
        .await
        .ok()?;
    if probe.status() != StatusCode::PARTIAL_CONTENT || probe.content_length() != Some(1) {
        return None;
    }
    let total: usize = probe
        .headers()
        .get(CONTENT_RANGE)?
        .to_str()
        .ok()?
        .strip_prefix("bytes 0-0/")?
        .parse()
        .ok()?;
    let etag = probe.headers().get(ETAG)?.to_str().ok()?.to_owned();
    if !(PART..=MAX_SIZE).contains(&total) || !etag.starts_with('"') || !etag.ends_with('"') {
        return None;
    }
    // Reuse the resolved asset URL so each part does not repeat GitHub's redirect.
    let asset = probe.url().clone();
    let first = *probe.bytes().await.ok()?.first()?;
    let mut bytes = vec![0; total];
    bytes[0] = first;
    report(0, total);
    report(1, total);
    let size = PART.min((total - 1).div_ceil(CONNECTIONS));
    let source = Source {
        client,
        asset,
        etag,
        total,
        report,
    };
    let requests: Vec<_> = bytes[1..]
        .chunks_mut(size)
        .enumerate()
        .map(|(i, part)| source.fill(1 + i * size, part))
        .collect();
    stream::iter(requests)
        .buffer_unordered(CONNECTIONS)
        .try_collect::<Vec<_>>()
        .await
        .ok()?;
    Some(bytes)
}

struct Source<'a> {
    client: &'a Client,
    asset: Url,
    etag: String,
    total: usize,
    report: &'a Report<'a>,
}

impl Source<'_> {
    async fn fill(&self, mut start: usize, mut part: &mut [u8]) -> Result<(), ()> {
        let end = start + part.len() - 1;
        // Retry only the unread suffix. No duplicate bytes in the buffer or progress.
        for attempt in 0..3 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(300 * attempt)).await;
            }
            let Ok(mut response) = self
                .client
                .get(self.asset.clone())
                .header(ACCEPT_ENCODING, "identity")
                .header(RANGE, format!("bytes={start}-{end}"))
                .header(IF_RANGE, &self.etag)
                .send()
                .await
            else {
                continue;
            };
            if response.status().is_server_error() {
                continue;
            }
            let expected = format!("bytes {start}-{end}/{}", self.total);
            if response.status() != StatusCode::PARTIAL_CONTENT
                || response
                    .headers()
                    .get(CONTENT_RANGE)
                    .and_then(|h| h.to_str().ok())
                    != Some(&expected)
                || response.headers().get(ETAG).and_then(|h| h.to_str().ok()) != Some(&self.etag)
                || response.content_length() != Some(part.len() as u64)
            {
                return Err(());
            }
            while let Ok(Some(chunk)) = response.chunk().await {
                if chunk.len() > part.len() {
                    return Err(());
                }
                let (target, rest) = part.split_at_mut(chunk.len());
                target.copy_from_slice(&chunk);
                part = rest;
                start += chunk.len();
                (self.report)(chunk.len(), self.total);
                if part.is_empty() {
                    return Ok(());
                }
            }
        }
        Err(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        net::{TcpListener, TcpStream},
        sync::atomic::{AtomicUsize, Ordering},
        thread,
    };

    fn fixture(serve: impl FnOnce(TcpListener) + Send + 'static) -> Option<Vec<u8>> {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://{}/asset", listener.local_addr().unwrap())).unwrap();
        thread::spawn(move || serve(listener));
        // Match the updater's provider for this loopback HTTP fixture.
        #[allow(deprecated)]
        let _ = rustls::crypto::ring::default_provider().install_default();
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let done = AtomicUsize::new(0);
        let result =
            tauri::async_runtime::block_on(parallel_download(&client, &url, &|n, total| {
                assert!(done.fetch_add(n, Ordering::Relaxed) + n <= total);
            }));
        if let Some(ref bytes) = result {
            assert_eq!(done.load(Ordering::Relaxed), bytes.len());
        }
        result
    }

    fn request(listener: &TcpListener) -> (TcpStream, usize, usize) {
        let (socket, _) = listener.accept().unwrap();
        let lines: Vec<_> = BufReader::new(&socket)
            .lines()
            .map(Result::unwrap)
            .take_while(|line| !line.is_empty())
            .collect();
        let (a, b) = lines
            .iter()
            .find_map(|line| line.strip_prefix("range: bytes="))
            .unwrap()
            .split_once('-')
            .unwrap();
        if a != "0" {
            assert!(lines.iter().any(|line| line == "if-range: \"v1\""));
        }
        (socket, a.parse().unwrap(), b.parse().unwrap())
    }

    fn respond((mut socket, start, end): (TcpStream, usize, usize), etag: &str, limit: usize) {
        let len = end - start + 1;
        write!(socket, "HTTP/1.1 206 Partial Content\r\nContent-Length: {len}\r\nContent-Range: bytes {start}-{end}/{PART}\r\nETag: \"{etag}\"\r\nConnection: close\r\n\r\n").unwrap();
        let bytes: Vec<_> = (start..start + len.min(limit))
            .map(|i| (i % 251) as u8)
            .collect();
        socket.write_all(&bytes).unwrap();
    }

    #[test]
    fn concurrent_out_of_order_parts_resume_without_double_counting() {
        let bytes = fixture(|listener| {
            respond(request(&listener), "v1", 1);
            // Do not answer a single range until all four are in flight.
            let mut parts: Vec<_> = (0..CONNECTIONS).map(|_| request(&listener)).collect();
            parts.sort_by_key(|p| p.1);
            let first = parts.remove(0);
            let end = first.2;
            for part in parts.into_iter().rev() {
                respond(part, "v1", PART);
            }
            respond(first, "v1", 4096);
            let retry = request(&listener);
            assert_eq!((retry.1, retry.2), (4097, end));
            respond(retry, "v1", PART);
        })
        .unwrap();
        assert_eq!(bytes.len(), PART);
        assert!(bytes.iter().enumerate().all(|(i, b)| *b == (i % 251) as u8));
    }

    #[test]
    fn falls_back_when_ranges_are_ignored_or_the_asset_changes() {
        assert!(fixture(|listener| {
            let (mut socket, _, _) = request(&listener);
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: 1\r\n\r\na").unwrap();
        })
        .is_none());
        assert!(fixture(|listener| {
            respond(request(&listener), "v1", 1);
            respond(request(&listener), "v2", 1);
        })
        .is_none());
    }
}
