#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if let Some(code) = myagent_desktop_lib::maybe_run_relaunch_helper() {
        std::process::exit(code);
    }
    myagent_desktop_lib::run()
}
