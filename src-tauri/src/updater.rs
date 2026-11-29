//! Desktop self-update from GitHub releases. The release workflow merges the updater public key
//! into the configuration, so only CI-built installers carry one. Local and test builds have an
//! empty key; they skip the updater plugin and the front end's quiet startup check simply fails.

use tauri::utils::config::PluginConfig;
use tauri::{App, Runtime};

/// Whether this build was given an updater public key to verify downloads against.
fn has_public_key(plugins: &PluginConfig) -> bool {
    plugins
        .0
        .get("updater")
        .and_then(|updater| updater.get("pubkey"))
        .and_then(|key| key.as_str())
        .is_some_and(|key| !key.trim().is_empty())
}

/// Registers the relaunch plugin and, in signed release builds, the updater plugin.
pub fn register<R: Runtime>(app: &App<R>) -> tauri::Result<()> {
    app.handle().plugin(tauri_plugin_process::init())?;
    if has_public_key(&app.config().plugins) {
        app.handle()
            .plugin(tauri_plugin_updater::Builder::new().build())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plugins(json: &str) -> PluginConfig {
        serde_json::from_str(json).expect("valid plugin config")
    }

    #[test]
    fn enables_updates_only_with_a_public_key() {
        assert!(has_public_key(&plugins(
            r#"{"updater":{"pubkey":"dW50cnVzdGVk"}}"#
        )));
        assert!(!has_public_key(&plugins(r#"{"updater":{"pubkey":"  "}}"#)));
        assert!(!has_public_key(&plugins(r#"{"updater":{"endpoints":[]}}"#)));
        assert!(!has_public_key(&plugins("{}")));
    }
}
