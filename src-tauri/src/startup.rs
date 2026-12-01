//! Startup hand-off: the main window stays hidden while the library loads and a splash plays on
//! desktop. The front end calls `app_ready` once its first data load settles; the main window is
//! then shown and the splash dissolves and closes. Android keeps its system launch screen.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Manager, Runtime};

/// Label of the hidden main window declared in `tauri.conf.json`.
const MAIN: &str = "main";
/// Label of the splash window created at startup on desktop.
#[cfg(desktop)]
const SPLASH: &str = "splash";
/// Length of the splash's dissolve animation (`splash.css`).
#[cfg(desktop)]
const DISSOLVE: Duration = Duration::from_millis(480);
/// Shows the main window even if the front end never reports ready.
const FALLBACK: Duration = Duration::from_secs(20);

struct Startup {
    revealed: AtomicBool,
}

/// Registers the startup state and, on desktop, opens the splash over the hidden main window.
pub fn begin<R: Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
    app.manage(Startup {
        revealed: AtomicBool::new(false),
    });
    #[cfg(desktop)]
    open_splash(app)?;
    #[cfg(mobile)]
    reveal(app.handle());
    let handle = app.handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(FALLBACK);
        reveal(&handle);
    });
    Ok(())
}

#[cfg(desktop)]
fn open_splash<R: Runtime>(app: &tauri::App<R>) -> tauri::Result<()> {
    let builder =
        tauri::WebviewWindowBuilder::new(app, SPLASH, tauri::WebviewUrl::App("splash.html".into()))
            .title("SongBookMuse")
            .inner_size(360.0, 420.0)
            .resizable(false)
            .decorations(false)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .focused(false)
            .center();
    #[cfg(not(target_os = "macos"))]
    let builder = builder.transparent(true);
    builder.build()?;
    Ok(())
}

/// Shows the main window once, then lets the splash dissolve on top of it and closes it.
fn reveal<R: Runtime>(app: &AppHandle<R>) {
    if app.state::<Startup>().revealed.swap(true, Ordering::SeqCst) {
        return;
    }
    if let Some(main) = app.get_webview_window(MAIN) {
        let _ = main.show();
        let _ = main.set_focus();
    }
    #[cfg(desktop)]
    if let Some(splash) = app.get_webview_window(SPLASH) {
        use tauri::Emitter;
        let _ = app.emit_to(SPLASH, "splash-exit", ());
        std::thread::spawn(move || {
            std::thread::sleep(DISSOLVE);
            let _ = splash.close();
        });
    }
}

/// Called by the front end when its first library and settings load has settled.
#[tauri::command]
pub async fn app_ready<R: Runtime>(app: AppHandle<R>) {
    let _ = tauri::async_runtime::spawn_blocking(move || reveal(&app)).await;
}
