use serde::{Deserialize, Serialize};
#[cfg(not(target_os = "windows"))]
use std::fs;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvConflict {
    pub var_name: String,
    pub var_value: String,
    pub source_type: String, // "system" | "file"
    pub source_path: String, // Registry path or file path
}

#[cfg(target_os = "windows")]
use winreg::enums::*;
#[cfg(target_os = "windows")]
use winreg::RegKey;

/// Check environment variables for conflicts
pub fn check_env_conflicts(app: &str) -> Result<Vec<EnvConflict>, String> {
    let keywords = get_keywords_for_app(app);
    let mut conflicts = Vec::new();

    // Check system environment variables (Windows Registry)
    #[cfg(target_os = "windows")]
    conflicts.extend(check_system_env(&keywords)?);

    // Check shell configuration files (Unix only). The process environment is
    // deliberately not scanned here: it is inherited from whatever launched
    // CC Switch (e.g. Claude Desktop injects ANTHROPIC_BASE_URL into the
    // terminals it spawns, so `pnpm dev` started there always "conflicts"),
    // and such variables cannot be removed from inside the app anyway.
    #[cfg(not(target_os = "windows"))]
    conflicts.extend(check_shell_configs(&keywords)?);

    // On macOS, GUI apps (such as ChatGPT.app) inherit variables configured via
    // `launchctl setenv` even when they do not source `.zshrc`. Check key Codex
    // variables there outside isolated test homes.
    #[cfg(target_os = "macos")]
    if app.eq_ignore_ascii_case("codex") && std::env::var_os("CC_SWITCH_TEST_HOME").is_none() {
        conflicts.extend(check_macos_launchctl_env(&keywords));
    }

    Ok(conflicts)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EnvKeyword {
    Exact(&'static str),
    Prefix(&'static str),
}

/// Get relevant keywords for each app
fn get_keywords_for_app(app: &str) -> Vec<EnvKeyword> {
    match app.to_lowercase().as_str() {
        "claude" => vec![EnvKeyword::Prefix("ANTHROPIC")],
        "codex" => vec![
            EnvKeyword::Prefix("OPENAI"),
            EnvKeyword::Exact("CODEX_API_KEY"),
            EnvKeyword::Exact("CODEX_HOME"),
            EnvKeyword::Exact("CHATGPT_BASE_URL"),
        ],
        "gemini" => vec![
            EnvKeyword::Prefix("GEMINI"),
            EnvKeyword::Prefix("GOOGLE_GEMINI"),
        ],
        "grokbuild" | "grok" => vec![
            EnvKeyword::Exact("XAI_API_KEY"),
            EnvKeyword::Exact("GROK_DEFAULT_MODEL"),
        ],
        _ => vec![],
    }
}

fn matches_env_keyword(name: &str, keywords: &[EnvKeyword]) -> bool {
    let upper_name = name.to_uppercase();
    keywords.iter().any(|keyword| match keyword {
        EnvKeyword::Exact(name) => upper_name == *name,
        EnvKeyword::Prefix(prefix) => upper_name.starts_with(prefix),
    })
}

/// Check system environment variables (Windows Registry)
#[cfg(target_os = "windows")]
fn check_system_env(keywords: &[EnvKeyword]) -> Result<Vec<EnvConflict>, String> {
    let mut conflicts = Vec::new();

    // Check HKEY_CURRENT_USER\Environment
    if let Ok(hkcu) = RegKey::predef(HKEY_CURRENT_USER).open_subkey("Environment") {
        for (name, value) in hkcu.enum_values().filter_map(Result::ok) {
            if matches_env_keyword(&name, keywords) {
                conflicts.push(EnvConflict {
                    var_name: name.clone(),
                    var_value: value.to_string(),
                    source_type: "system".to_string(),
                    source_path: "HKEY_CURRENT_USER\\Environment".to_string(),
                });
            }
        }
    }

    // Check HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Session Manager\Environment
    if let Ok(hklm) = RegKey::predef(HKEY_LOCAL_MACHINE)
        .open_subkey("SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment")
    {
        for (name, value) in hklm.enum_values().filter_map(Result::ok) {
            if matches_env_keyword(&name, keywords) {
                conflicts.push(EnvConflict {
                    var_name: name.clone(),
                    var_value: value.to_string(),
                    source_type: "system".to_string(),
                    source_path: "HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment".to_string(),
                });
            }
        }
    }

    Ok(conflicts)
}

/// Check shell configuration files for environment variable exports (Unix only)
#[cfg(not(target_os = "windows"))]
fn check_shell_configs(keywords: &[EnvKeyword]) -> Result<Vec<EnvConflict>, String> {
    let mut conflicts = Vec::new();

    let home = crate::config::get_home_dir();
    let home = home.display();
    let config_files = vec![
        format!("{home}/.bashrc"),
        format!("{home}/.bash_profile"),
        format!("{home}/.zshrc"),
        format!("{home}/.zprofile"),
        format!("{home}/.zshenv"),
        format!("{home}/.profile"),
        format!("{home}/.config/fish/config.fish"),
        "/etc/profile".to_string(),
        "/etc/bashrc".to_string(),
    ];

    for file_path in config_files {
        let is_fish = file_path.ends_with(".fish");
        if let Ok(content) = fs::read_to_string(&file_path) {
            // Parse lines for export / fish `set -gx` statements
            for (line_num, line) in content.lines().enumerate() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }

                if is_fish {
                    if let Some((var_name, var_value)) = parse_fish_set_line(trimmed) {
                        if matches_env_keyword(var_name, keywords) {
                            conflicts.push(EnvConflict {
                                var_name: var_name.to_string(),
                                var_value: var_value
                                    .trim_matches('"')
                                    .trim_matches('\'')
                                    .to_string(),
                                source_type: "file".to_string(),
                                source_path: format!("{}:{}", file_path, line_num + 1),
                            });
                        }
                    }
                    continue;
                }

                // Match patterns like: export VAR=value or VAR=value
                if trimmed.starts_with("export ") || trimmed.contains('=') {
                    let export_line = trimmed.strip_prefix("export ").unwrap_or(trimmed);

                    if let Some(eq_pos) = export_line.find('=') {
                        let var_name = export_line[..eq_pos].trim();
                        let var_value = export_line[eq_pos + 1..].trim();

                        // Check if variable name contains any keyword
                        if matches_env_keyword(var_name, keywords) {
                            conflicts.push(EnvConflict {
                                var_name: var_name.to_string(),
                                var_value: var_value
                                    .trim_matches('"')
                                    .trim_matches('\'')
                                    .to_string(),
                                source_type: "file".to_string(),
                                source_path: format!("{}:{}", file_path, line_num + 1),
                            });
                        }
                    }
                }
            }
        }
    }

    Ok(conflicts)
}

#[cfg(not(target_os = "windows"))]
fn parse_fish_set_line(line: &str) -> Option<(&str, &str)> {
    let rest = line.strip_prefix("set ")?;
    let mut tokens = rest.split_whitespace();
    let mut exported = false;
    let mut var_name = None;
    for token in &mut tokens {
        if token.starts_with('-') {
            if token.contains('x') {
                exported = true;
            }
            continue;
        }
        var_name = Some(token);
        break;
    }
    if !exported {
        return None;
    }
    let var_name = var_name?;
    let value = tokens.next().unwrap_or("");
    Some((var_name, value))
}

#[cfg(target_os = "macos")]
fn check_macos_launchctl_env(keywords: &[EnvKeyword]) -> Vec<EnvConflict> {
    const CODEX_LAUNCHCTL_VARS: &[&str] = &[
        "OPENAI_API_KEY",
        "OPENAI_BASE_URL",
        "CODEX_API_KEY",
        "CODEX_HOME",
        "CHATGPT_BASE_URL",
    ];
    let mut conflicts = Vec::new();
    for var_name in CODEX_LAUNCHCTL_VARS {
        if !matches_env_keyword(var_name, keywords) {
            continue;
        }
        let Ok(output) = std::process::Command::new("launchctl")
            .args(["getenv", var_name])
            .output()
        else {
            continue;
        };
        if !output.status.success() {
            continue;
        }
        let val = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !val.is_empty() {
            conflicts.push(EnvConflict {
                var_name: (*var_name).to_string(),
                var_value: val,
                source_type: "system".to_string(),
                source_path: "launchctl".to_string(),
            });
        }
    }
    conflicts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_get_keywords() {
        assert_eq!(
            get_keywords_for_app("claude"),
            vec![EnvKeyword::Prefix("ANTHROPIC")]
        );
        assert_eq!(
            get_keywords_for_app("codex"),
            vec![
                EnvKeyword::Prefix("OPENAI"),
                EnvKeyword::Exact("CODEX_API_KEY"),
                EnvKeyword::Exact("CODEX_HOME"),
                EnvKeyword::Exact("CHATGPT_BASE_URL"),
            ]
        );
        assert_eq!(
            get_keywords_for_app("gemini"),
            vec![
                EnvKeyword::Prefix("GEMINI"),
                EnvKeyword::Prefix("GOOGLE_GEMINI")
            ]
        );
        assert_eq!(
            get_keywords_for_app("grokbuild"),
            vec![
                EnvKeyword::Exact("XAI_API_KEY"),
                EnvKeyword::Exact("GROK_DEFAULT_MODEL")
            ]
        );
        assert_eq!(
            get_keywords_for_app("grok"),
            get_keywords_for_app("grokbuild")
        );
        assert_eq!(get_keywords_for_app("unknown"), Vec::<EnvKeyword>::new());
    }

    #[test]
    fn grok_keywords_only_match_credentials() {
        let keywords = get_keywords_for_app("grokbuild");

        assert!(matches_env_keyword("XAI_API_KEY", &keywords));
        assert!(matches_env_keyword("xai_api_key", &keywords));
        assert!(matches_env_keyword("GROK_DEFAULT_MODEL", &keywords));
        assert!(matches_env_keyword("grok_default_model", &keywords));
        assert!(!matches_env_keyword("MY_XAI_API_KEY", &keywords));
        assert!(!matches_env_keyword("XAI_API_KEY_BACKUP", &keywords));
        assert!(!matches_env_keyword("MY_GROK_DEFAULT_MODEL", &keywords));
        assert!(!matches_env_keyword("GROK_DEFAULT_MODEL_BACKUP", &keywords));
        assert!(!matches_env_keyword("GROK_BIN_DIR", &keywords));
        assert!(!matches_env_keyword("GROK_HOME", &keywords));
    }

    #[test]
    fn broad_app_keywords_match_only_at_the_start() {
        let keywords = get_keywords_for_app("claude");

        assert!(matches_env_keyword("ANTHROPIC_API_KEY", &keywords));
        assert!(matches_env_keyword("anthropic_base_url", &keywords));
        assert!(!matches_env_keyword("MY_ANTHROPIC_API_KEY", &keywords));
        assert!(!matches_env_keyword("NOT_ANTHROPIC", &keywords));
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    #[serial_test::serial]
    fn codex_env_checker_detects_zshenv_fish_and_codex_vars() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        fs::write(
            home.join(".zshenv"),
            "export CODEX_API_KEY=\"sk-from-zshenv\"\nexport CODEX_HOME=\"/tmp/other-codex\"\n",
        )
        .unwrap();
        fs::create_dir_all(home.join(".config/fish")).unwrap();
        fs::write(
            home.join(".config/fish/config.fish"),
            "set -gx CHATGPT_BASE_URL https://custom.chatgpt.example\nset -l IGNORED_VAR foo\n",
        )
        .unwrap();

        let _env = crate::test_support::EnvVars::new()
            .set("CC_SWITCH_TEST_HOME", home)
            .set("HOME", home);
        let conflicts = check_env_conflicts("codex").expect("check codex");
        let names: Vec<&str> = conflicts.iter().map(|c| c.var_name.as_str()).collect();
        assert!(names.contains(&"CODEX_API_KEY"), "{names:?}");
        assert!(names.contains(&"CODEX_HOME"), "{names:?}");
        assert!(names.contains(&"CHATGPT_BASE_URL"), "{names:?}");
    }

    #[cfg(not(target_os = "windows"))]
    #[test]
    fn inherited_process_env_is_not_reported_on_unix() {
        const VAR: &str = "ANTHROPIC_CC_SWITCH_INHERITED_PROBE";
        std::env::set_var(VAR, "https://api.anthropic.com");
        let conflicts = check_env_conflicts("claude");
        std::env::remove_var(VAR);

        let conflicts = conflicts.expect("check should succeed");
        assert!(conflicts.iter().all(|c| c.source_type == "file"));
        assert!(!conflicts.iter().any(|c| c.var_name == VAR));
    }
}
