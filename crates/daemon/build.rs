use std::fs;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=web/dist");
    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let dist_dir = manifest_dir.join("web/dist");
    let index_html = dist_dir.join("index.html");
    if !index_html.exists() {
        let _ = fs::create_dir_all(&dist_dir);
        let _ = fs::write(
            &index_html,
            "<!doctype html><html><body><div id=\"root\"></div></body></html>\n",
        );
    }
    tauri_build::build();
}
