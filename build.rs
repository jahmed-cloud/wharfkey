// Gives the Windows program its icon and description.
fn main() {
    println!("cargo:rerun-if-changed=public/wharfkey.ico");
    if cfg!(windows) && std::env::var("CARGO_CFG_WINDOWS").is_ok() {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("public/wharfkey.ico");
        res.set("FileDescription", "Wharfkey: your containers, addresses and test logins on one page");
        res.set("ProductName", "Wharfkey");
        res.set("LegalCopyright", "Copyright (c) 2026 Junaid Ahmed. MIT licence.");
        res.compile().expect("could not add the icon");
    }
}
