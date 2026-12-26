fn main() {
    println!("cargo:rerun-if-changed=../dist");
    println!("cargo:rerun-if-changed=src/macos_input.m");
    println!("cargo:rerun-if-changed=src/macos_termination.m");
    println!("cargo:rerun-if-changed=src/macos_safe_replace.m");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("src/macos_input.m")
            .file("src/macos_termination.m")
            .file("src/macos_safe_replace.m")
            .flag("-fobjc-arc")
            .compile("noteweave_termination");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=CoreText");
    }
    tauri_build::build()
}
