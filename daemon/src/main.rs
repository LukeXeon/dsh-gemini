mod api;
mod gemini;
mod types;

use std::net::SocketAddr;

use crate::api::AppState;
use crate::gemini::worker::GeminiHandle;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();

    let port: u16 = std::env::var("DSH_GEMINI_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(41936);
    let keep_hidden = std::env::var("DSH_GEMINI_KEEP_HIDDEN")
        .map(|v| v != "0" && v.to_lowercase() != "false")
        .unwrap_or(true);

    let (gemini, mut events) = GeminiHandle::spawn(false, keep_hidden);
    let state = AppState::new(gemini.clone());

    let pump_state = state.clone();
    tokio::spawn(async move {
        while let Some(ev) = events.recv().await {
            pump_state.on_driver_event(ev);
        }
    });

    let app = api::router(state);
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    log::info!("dsh-gemini-daemon listening on http://{addr}");

    let listener = tokio::net::TcpListener::bind(addr).await?;
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            log::info!("shutting down dsh-gemini-daemon...");
            gemini.shutdown(false);
        })
        .await?;
    Ok(())
}
