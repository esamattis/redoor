//! Embeds the Tauri configuration, icons and the empty permission set into the app.

/// Runs Tauri's code generation, which the `generate_context!` macro reads at compile time.
fn main() {
    tauri_build::build();
}
