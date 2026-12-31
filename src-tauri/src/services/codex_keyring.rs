//! Cross-platform OS keyring access for OpenAI Codex `"Codex Auth"` entries.
//!
//! Codex CLI / ChatGPT Desktop stores OAuth tokens in the OS credential store
//! under service `"Codex Auth"` and account `cli|<sha256(canonical_codex_home)[..16]>`
//! when `cli_auth_credentials_store` is `"keyring"` / `"auto"` or when
//! `features.secret_auth_storage` is enabled (including ChatGPT Desktop's
//! `-c features.secret_auth_storage=true` launch flag and Windows defaults).
//!
//! This module supports stashing official credentials before switching to a
//! third-party/IX API key and restoring them losslessly when switching back to
//! `OpenAI Official`.

use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

use serde_json::Value;

use crate::sync_utils::MutexExt;

pub(crate) const CODEX_KEYRING_SERVICE: &str = "Codex Auth";

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum KeyringRead {
    Found(Value),
    Missing,
    Unavailable(String),
}

pub(crate) trait KeyringBackend: Send + Sync {
    fn read(&self, account: &str) -> KeyringRead;
    fn write(&self, account: &str, secret_json: &str) -> Result<(), String>;
    fn delete(&self, account: &str) -> Result<bool, String>;
}

fn backend_slot() -> &'static Mutex<Option<Arc<dyn KeyringBackend>>> {
    static SLOT: OnceLock<Mutex<Option<Arc<dyn KeyringBackend>>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

#[cfg(test)]
pub(crate) fn set_test_backend(backend: Arc<dyn KeyringBackend>) {
    *backend_slot().lock_recover() = Some(backend);
}

#[cfg(test)]
pub(crate) fn reset_test_backend() {
    *backend_slot().lock_recover() = None;
}

/// Canonical account name matching `codex-rs/login/src/auth/storage.rs`
/// (`cli|<first 16 hex chars of sha256(canonical_codex_home)>`).
pub(crate) fn account_for_codex_home(codex_home: &Path) -> String {
    let canonical = std::fs::canonicalize(codex_home).unwrap_or_else(|_| codex_home.to_path_buf());
    let hex = crate::live::engine::sha256_hex(canonical.to_string_lossy().as_bytes());
    format!("cli|{}", &hex[..16])
}

/// Under isolated test homes (`CC_SWITCH_TEST_HOME`), never hit the developer's
/// real OS keychain unless a test explicitly installs a mock backend.
fn in_isolated_test_home() -> bool {
    std::env::var_os("CC_SWITCH_TEST_HOME").is_some()
}

pub(crate) fn read(codex_home: &Path) -> KeyringRead {
    let account = account_for_codex_home(codex_home);
    if let Some(mock) = backend_slot().lock_recover().clone() {
        return mock.read(&account);
    }
    if in_isolated_test_home() {
        return KeyringRead::Missing;
    }
    platform::read(&account)
}

pub(crate) fn write(codex_home: &Path, auth: &Value) -> Result<(), String> {
    let account = account_for_codex_home(codex_home);
    let secret = serde_json::to_string(auth)
        .map_err(|err| format!("Failed to serialize Codex keyring payload: {err}"))?;
    if let Some(mock) = backend_slot().lock_recover().clone() {
        return mock.write(&account, &secret);
    }
    if in_isolated_test_home() {
        return Ok(());
    }
    platform::write(&account, &secret)
}

pub(crate) fn delete(codex_home: &Path) -> Result<bool, String> {
    let account = account_for_codex_home(codex_home);
    if let Some(mock) = backend_slot().lock_recover().clone() {
        return mock.delete(&account);
    }
    if in_isolated_test_home() {
        return Ok(false);
    }
    platform::delete(&account)
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{KeyringRead, CODEX_KEYRING_SERVICE};
    use std::process::{Command, Stdio};

    const SECURITY_ITEM_NOT_FOUND: i32 = 44;

    pub(super) fn read(account: &str) -> KeyringRead {
        let output = match Command::new("security")
            .args([
                "find-generic-password",
                "-s",
                CODEX_KEYRING_SERVICE,
                "-a",
                account,
                "-w",
            ])
            .stdin(Stdio::null())
            .output()
        {
            Ok(output) => output,
            Err(err) => return KeyringRead::Unavailable(format!("Failed to run security: {err}")),
        };
        if output.status.code() == Some(SECURITY_ITEM_NOT_FOUND) {
            return KeyringRead::Missing;
        }
        if !output.status.success() {
            return KeyringRead::Unavailable(format!(
                "security exited with {:?}: {}",
                output.status.code(),
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        let secret = String::from_utf8_lossy(&output.stdout);
        let secret = secret.trim();
        if secret.is_empty() {
            return KeyringRead::Missing;
        }
        match serde_json::from_str(secret) {
            Ok(value) => KeyringRead::Found(value),
            Err(_) => KeyringRead::Missing,
        }
    }

    pub(super) fn write(account: &str, secret_json: &str) -> Result<(), String> {
        let output = Command::new("security")
            .args([
                "add-generic-password",
                "-U",
                "-s",
                CODEX_KEYRING_SERVICE,
                "-a",
                account,
                "-w",
                secret_json,
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|err| format!("Failed to run security: {err}"))?;
        if !output.status.success() {
            return Err(format!(
                "security add-generic-password exited with {:?}: {}",
                output.status.code(),
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(())
    }

    pub(super) fn delete(account: &str) -> Result<bool, String> {
        let output = Command::new("security")
            .args([
                "delete-generic-password",
                "-s",
                CODEX_KEYRING_SERVICE,
                "-a",
                account,
            ])
            .stdin(Stdio::null())
            .output()
            .map_err(|err| format!("Failed to run security: {err}"))?;
        if output.status.code() == Some(SECURITY_ITEM_NOT_FOUND) {
            return Ok(false);
        }
        if !output.status.success() {
            return Err(format!(
                "security delete-generic-password exited with {:?}: {}",
                output.status.code(),
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }
        Ok(true)
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::{KeyringRead, CODEX_KEYRING_SERVICE};
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_NOT_FOUND};
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
        CRED_TYPE_GENERIC,
    };

    /// Matches `keyring` v3 (`windows-native-keyring-store`) default target format: `{user}.{service}`.
    fn target_name(account: &str) -> String {
        format!("{account}.{CODEX_KEYRING_SERVICE}")
    }

    fn wide_null(value: &str) -> Vec<u16> {
        OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub(super) fn read(account: &str) -> KeyringRead {
        let target = wide_null(&target_name(account));
        let mut cred_ptr: *mut CREDENTIALW = std::ptr::null_mut();
        // SAFETY: Win32 CredReadW writes a valid CREDENTIALW pointer on success,
        // which we immediately copy and release with CredFree.
        let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred_ptr) };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_NOT_FOUND {
                return KeyringRead::Missing;
            }
            return KeyringRead::Unavailable(format!("CredReadW failed with error code {err}"));
        }
        if cred_ptr.is_null() {
            return KeyringRead::Missing;
        }
        let bytes = unsafe {
            let cred = &*cred_ptr;
            let slice = if cred.CredentialBlob.is_null() || cred.CredentialBlobSize == 0 {
                &[]
            } else {
                std::slice::from_raw_parts(cred.CredentialBlob, cred.CredentialBlobSize as usize)
            };
            let copied = slice.to_vec();
            CredFree(cred_ptr as *const _);
            copied
        };
        if bytes.is_empty() {
            return KeyringRead::Missing;
        }
        // `keyring` v3 stores UTF-16LE for string passwords or UTF-8 bytes for binary secrets.
        let text = if let Ok(utf8) = std::str::from_utf8(&bytes) {
            if utf8.trim_start().starts_with('{') {
                utf8.trim().to_string()
            } else if bytes.len() % 2 == 0 {
                let u16s: Vec<u16> = bytes
                    .chunks_exact(2)
                    .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
                    .collect();
                String::from_utf16_lossy(&u16s)
                    .trim_end_matches('\0')
                    .trim()
                    .to_string()
            } else {
                utf8.trim().to_string()
            }
        } else if bytes.len() % 2 == 0 {
            let u16s: Vec<u16> = bytes
                .chunks_exact(2)
                .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
                .collect();
            String::from_utf16_lossy(&u16s)
                .trim_end_matches('\0')
                .trim()
                .to_string()
        } else {
            return KeyringRead::Missing;
        };
        match serde_json::from_str(&text) {
            Ok(value) => KeyringRead::Found(value),
            Err(_) => KeyringRead::Missing,
        }
    }

    pub(super) fn write(account: &str, secret_json: &str) -> Result<(), String> {
        let mut target = wide_null(&target_name(account));
        let mut user = wide_null(account);
        // `keyring` v3 writes UTF-16LE (without trailing NUL) for `set_password`.
        let mut blob: Vec<u8> = secret_json
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        let cred = CREDENTIALW {
            Flags: 0,
            Type: CRED_TYPE_GENERIC,
            TargetName: target.as_mut_ptr(),
            Comment: std::ptr::null_mut(),
            LastWritten: windows_sys::Win32::Foundation::FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            },
            CredentialBlobSize: u32::try_from(blob.len())
                .map_err(|_| "Credential payload exceeds Win32 limit".to_string())?,
            CredentialBlob: blob.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            AttributeCount: 0,
            Attributes: std::ptr::null_mut(),
            TargetAlias: std::ptr::null_mut(),
            UserName: user.as_mut_ptr(),
        };
        // SAFETY: All pointers in `cred` stay alive for the duration of CredWriteW.
        let ok = unsafe { CredWriteW(&cred, 0) };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            return Err(format!("CredWriteW failed with error code {err}"));
        }
        Ok(())
    }

    pub(super) fn delete(account: &str) -> Result<bool, String> {
        let target = wide_null(&target_name(account));
        // SAFETY: `target` is NUL-terminated UTF-16.
        let ok = unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) };
        if ok == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_NOT_FOUND {
                return Ok(false);
            }
            return Err(format!("CredDeleteW failed with error code {err}"));
        }
        Ok(true)
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::{KeyringRead, CODEX_KEYRING_SERVICE};
    use std::collections::HashMap;

    fn run_secret_service<T, F, Fut>(work: F) -> Result<T, String>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<T, String>>,
    {
        match tokio::runtime::Handle::try_current() {
            Ok(handle) => tokio::task::block_in_place(|| handle.block_on(work())),
            Err(_) => {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|err| format!("Failed to build tokio runtime for keyring: {err}"))?;
                rt.block_on(work())
            }
        }
    }

    pub(super) fn read(account: &str) -> KeyringRead {
        let account = account.to_string();
        match run_secret_service(|| async move {
            let ss = secret_service::SecretService::connect(secret_service::EncryptionType::Dh)
                .await
                .map_err(|err| format!("SecretService connect failed: {err}"))?;
            let collection = ss
                .get_default_collection()
                .await
                .map_err(|err| format!("SecretService default collection failed: {err}"))?;
            if collection.is_locked().await.unwrap_or(false) {
                collection
                    .unlock()
                    .await
                    .map_err(|err| format!("SecretService unlock failed: {err}"))?;
            }
            let attrs = HashMap::from([
                ("service", CODEX_KEYRING_SERVICE),
                ("username", account.as_str()),
            ]);
            let items = collection
                .search_items(attrs)
                .await
                .map_err(|err| format!("SecretService search failed: {err}"))?;
            let Some(item) = items.first() else {
                return Ok(None);
            };
            let secret = item
                .get_secret()
                .await
                .map_err(|err| format!("SecretService get_secret failed: {err}"))?;
            Ok(Some(String::from_utf8_lossy(&secret).trim().to_string()))
        }) {
            Ok(Some(text)) if !text.is_empty() => serde_json::from_str(&text)
                .map_or(KeyringRead::Missing, KeyringRead::Found),
            Ok(_) => KeyringRead::Missing,
            Err(err) => KeyringRead::Unavailable(err),
        }
    }

    pub(super) fn write(account: &str, secret_json: &str) -> Result<(), String> {
        let account = account.to_string();
        let secret = secret_json.as_bytes().to_vec();
        run_secret_service(|| async move {
            let ss = secret_service::SecretService::connect(secret_service::EncryptionType::Dh)
                .await
                .map_err(|err| format!("SecretService connect failed: {err}"))?;
            let collection = ss
                .get_default_collection()
                .await
                .map_err(|err| format!("SecretService default collection failed: {err}"))?;
            if collection.is_locked().await.unwrap_or(false) {
                collection
                    .unlock()
                    .await
                    .map_err(|err| format!("SecretService unlock failed: {err}"))?;
            }
            let attrs = HashMap::from([
                ("service", CODEX_KEYRING_SERVICE),
                ("username", account.as_str()),
            ]);
            collection
                .create_item(
                    &format!("Password for '{account}' on '{CODEX_KEYRING_SERVICE}'"),
                    attrs,
                    &secret,
                    true,
                    "text/plain",
                )
                .await
                .map_err(|err| format!("SecretService create_item failed: {err}"))?;
            Ok(())
        })
    }

    pub(super) fn delete(account: &str) -> Result<bool, String> {
        let account = account.to_string();
        run_secret_service(|| async move {
            let ss = secret_service::SecretService::connect(secret_service::EncryptionType::Dh)
                .await
                .map_err(|err| format!("SecretService connect failed: {err}"))?;
            let collection = ss
                .get_default_collection()
                .await
                .map_err(|err| format!("SecretService default collection failed: {err}"))?;
            if collection.is_locked().await.unwrap_or(false) {
                collection
                    .unlock()
                    .await
                    .map_err(|err| format!("SecretService unlock failed: {err}"))?;
            }
            let attrs = HashMap::from([
                ("service", CODEX_KEYRING_SERVICE),
                ("username", account.as_str()),
            ]);
            let items = collection
                .search_items(attrs)
                .await
                .map_err(|err| format!("SecretService search failed: {err}"))?;
            if items.is_empty() {
                return Ok(false);
            }
            for item in items {
                item.delete()
                    .await
                    .map_err(|err| format!("SecretService delete failed: {err}"))?;
            }
            Ok(true)
        })
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
mod platform {
    use super::KeyringRead;

    pub(super) fn read(_account: &str) -> KeyringRead {
        KeyringRead::Unavailable("OS keyring unsupported on this platform".to_string())
    }

    pub(super) fn write(_account: &str, _secret_json: &str) -> Result<(), String> {
        Err("OS keyring unsupported on this platform".to_string())
    }

    pub(super) fn delete(_account: &str) -> Result<bool, String> {
        Ok(false)
    }
}

#[cfg(test)]
#[allow(dead_code)]
pub(crate) mod test_support {
    use super::*;
    use std::collections::HashMap;

    #[derive(Default)]
    pub(crate) struct MockKeyring {
        entries: Mutex<HashMap<String, String>>,
        fail_read: Mutex<Option<String>>,
        fail_write: Mutex<Option<String>>,
        fail_delete: Mutex<Option<String>>,
    }

    impl MockKeyring {
        pub(crate) fn new() -> Arc<Self> {
            Arc::new(Self::default())
        }

        pub(crate) fn seed(&self, codex_home: &Path, auth: &Value) {
            let account = account_for_codex_home(codex_home);
            self.entries
                .lock_recover()
                .insert(account, serde_json::to_string(auth).unwrap());
        }

        pub(crate) fn get(&self, codex_home: &Path) -> Option<Value> {
            let account = account_for_codex_home(codex_home);
            self.entries
                .lock_recover()
                .get(&account)
                .and_then(|s| serde_json::from_str(s).ok())
        }

        pub(crate) fn set_fail_read(&self, msg: Option<&str>) {
            *self.fail_read.lock_recover() = msg.map(str::to_string);
        }

        pub(crate) fn set_fail_write(&self, msg: Option<&str>) {
            *self.fail_write.lock_recover() = msg.map(str::to_string);
        }

        pub(crate) fn set_fail_delete(&self, msg: Option<&str>) {
            *self.fail_delete.lock_recover() = msg.map(str::to_string);
        }
    }

    impl KeyringBackend for MockKeyring {
        fn read(&self, account: &str) -> KeyringRead {
            if let Some(msg) = self.fail_read.lock_recover().clone() {
                return KeyringRead::Unavailable(msg);
            }
            match self.entries.lock_recover().get(account) {
                Some(raw) => serde_json::from_str(raw)
                    .map_or(KeyringRead::Missing, KeyringRead::Found),
                None => KeyringRead::Missing,
            }
        }

        fn write(&self, account: &str, secret_json: &str) -> Result<(), String> {
            if let Some(msg) = self.fail_write.lock_recover().clone() {
                return Err(msg);
            }
            self.entries
                .lock_recover()
                .insert(account.to_string(), secret_json.to_string());
            Ok(())
        }

        fn delete(&self, account: &str) -> Result<bool, String> {
            if let Some(msg) = self.fail_delete.lock_recover().clone() {
                return Err(msg);
            }
            Ok(self.entries.lock_recover().remove(account).is_some())
        }
    }

    pub(crate) struct MockKeyringGuard {
        pub(crate) mock: Arc<MockKeyring>,
    }

    impl MockKeyringGuard {
        pub(crate) fn install() -> Self {
            let mock = MockKeyring::new();
            set_test_backend(mock.clone());
            Self { mock }
        }
    }

    impl Drop for MockKeyringGuard {
        fn drop(&mut self) {
            reset_test_backend();
        }
    }
}
