//! What the user's other devices call this computer, and what they draw it as.

use tokio::process::Command;

use crate::paths::setting;

/// The account service takes names up to this length.
const LONGEST: usize = 100;

/// On a Mac the name in System Settings. The host name is a mangled copy of it, and in a container it says nothing.
pub async fn name() -> String {
    let given = match setting("COMPUTER_NAME") {
        None if cfg!(target_os = "macos") => say("/usr/sbin/scutil", &["--get", "ComputerName"]).await,
        given => given,
    };
    let name = given.unwrap_or_else(|| gethostname::gethostname().to_string_lossy().trim().to_owned());
    if name.is_empty() { "Computer".to_owned() } else { name.chars().take(LONGEST).collect() }
}

pub async fn kind() -> &'static str {
    if !cfg!(target_os = "macos") {
        return "server";
    }
    kind_of_mac(&say("/usr/sbin/system_profiler", &["SPHardwareDataType", "-json"]).await.unwrap_or_default())
}

async fn say(program: &str, args: &[&str]) -> Option<String> {
    let output = Command::new(program).args(args).kill_on_drop(true).output().await.ok()?;
    let text = String::from_utf8(output.stdout).ok()?.trim().to_owned();
    (output.status.success() && !text.is_empty()).then_some(text)
}

/// By its marketing name: the model of a newer Mac ("Mac14,15") does not say what it is any more.
fn kind_of_mac(hardware: &str) -> &'static str {
    let hardware: serde_json::Value = serde_json::from_str(hardware).unwrap_or_default();
    match hardware["SPHardwareDataType"][0]["machine_name"].as_str().unwrap_or_default() {
        name if name.starts_with("MacBook") => "laptop",
        name if name.starts_with("iMac") => "all-in-one",
        "Mac mini" | "Mac Studio" => "mini",
        "Mac Pro" => "desktop",
        _ => "server",
    }
}

#[cfg(test)]
mod tests {
    use super::kind_of_mac;

    #[test]
    fn macs_are_drawn_as_what_they_are() {
        for (name, kind) in [
            ("MacBook Air", "laptop"),
            ("MacBook Pro", "laptop"),
            ("iMac", "all-in-one"),
            ("Mac mini", "mini"),
            ("Mac Studio", "mini"),
            ("Mac Pro", "desktop"),
            ("Apple Virtual Machine 1", "server"),
        ] {
            let hardware = serde_json::json!({"SPHardwareDataType": [{"machine_name": name}]});
            assert_eq!(kind_of_mac(&hardware.to_string()), kind, "{name}");
        }
        assert_eq!(kind_of_mac("nonsense"), "server");
    }
}
