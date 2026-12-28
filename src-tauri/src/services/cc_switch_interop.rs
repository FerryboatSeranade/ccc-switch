//! CodexSwitch 独立数据目录（`~/.codex-switch`）与原版 CC Switch（`~/.cc-switch`）之间的
//! 首次无缝迁移与显式双向互通模块。
//!
//! 设计原则：
//! 1. **默认彻底隔离**：CodexSwitch 使用 `~/.codex-switch`，绝不与原版 `~/.cc-switch` 共用同一份
//!    SQLite 库，从根源消灭上游升级 `SCHEMA_VERSION` 导致的「数据库版本过新」启动互锁。
//! 2. **只读不写原库（迁移 & 拉取）**：首次自动迁移和手动「从原版导入」均严格以
//!    `SQLITE_OPEN_READ_ONLY` + `PRAGMA query_only = ON` 打开原版库，绝不修改 `~/.cc-switch`。
//! 3. **未来高版本前瞻降级**：当 `~/.cc-switch/cc-switch.db` 的 `user_version > SCHEMA_VERSION`
//!    （例如未来 v33+）时，通过 `PRAGMA table_info(...)` 动态探测公共兼容列安全提取配置，
//!    绝不锁死启动。
//! 4. **安全写回守卫（手动同步到原版）**：仅由用户显式点击触发；若原版库版本高于当前支持版本，
//!    严格拒绝写入；若原版正在运行锁库，明确提示退出原版；写入前强制在 `~/.cc-switch/backups/`
//!    创建完整在线备份，并在单事务内按目标实际列做非破坏性合并（不删原版无关数据、不升原版 Schema）。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::Duration;

use rusqlite::types::Value as SqlValue;
use rusqlite::{params_from_iter, Connection, OpenFlags};
use serde::{Deserialize, Serialize};

use crate::config::{
    get_app_config_dir, get_default_app_config_dir, get_legacy_cc_switch_dir,
};
use crate::database::{lock_conn, Database, SCHEMA_VERSION};
use crate::error::AppError;
use crate::init_status::LegacyCcSwitchMigrationNotice;

const DB_FILENAME: &str = "cc-switch.db";
const MIGRATION_MARKER_FILENAME: &str = ".migrated-from-cc-switch";

const COMPANION_FILES: &[(&str, bool)] = &[
    ("settings.json", false),
    ("codex-login-stash.json", true),
    ("codex-official-models.json", false),
    ("grok-login-stash.json", true),
    ("model-pricing.json", false),
];

const PROVIDER_COLUMNS: &[&str] = &[
    "id",
    "app_type",
    "name",
    "settings_config",
    "website_url",
    "category",
    "created_at",
    "sort_index",
    "notes",
    "icon",
    "icon_color",
    "meta",
    "is_current",
    "in_failover_queue",
];

const MCP_COLUMNS: &[&str] = &[
    "id",
    "name",
    "server_config",
    "description",
    "homepage",
    "docs",
    "tags",
    "enabled_claude",
    "enabled_codex",
    "enabled_gemini",
    "enabled_grokbuild",
    "enabled_opencode",
    "enabled_mcode",
    "enabled_agy",
    "enabled_kimi",
    "enabled_dsh",
    "enabled_copilot",
    "enabled_workbuddy",
    "enabled_codebuddy",
    "enabled_hermes",
    "enabled_pi",
    "enabled_omp",
    "enabled_zcode",
    "enabled_qoder",
    "enabled_stepcode",
];

const PROMPT_COLUMNS: &[&str] = &[
    "id",
    "app_type",
    "name",
    "content",
    "description",
    "enabled",
    "created_at",
    "updated_at",
];

const SKILL_COLUMNS: &[&str] = &[
    "id",
    "name",
    "description",
    "directory",
    "repo_owner",
    "repo_name",
    "repo_branch",
    "readme_url",
    "enabled_claude",
    "enabled_codex",
    "enabled_gemini",
    "enabled_grokbuild",
    "enabled_opencode",
    "enabled_mcode",
    "enabled_agy",
    "enabled_kimi",
    "enabled_dsh",
    "enabled_copilot",
    "enabled_workbuddy",
    "enabled_codebuddy",
    "enabled_zcode",
    "enabled_qoder",
    "enabled_stepcode",
    "enabled_hermes",
    "installed_at",
    "content_hash",
    "updated_at",
    "repo_host",
];

const SKILL_REPO_COLUMNS: &[&str] = &["owner", "name", "branch", "enabled", "host"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ConflictMode {
    #[default]
    SkipExisting,
    Overwrite,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InteropContentSummary {
    pub total_providers: usize,
    pub providers_by_app: BTreeMap<String, usize>,
    pub mcp_servers: usize,
    pub prompts: usize,
    pub skills: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CcSwitchInteropStatus {
    pub current_data_dir: String,
    pub legacy_dir: String,
    pub legacy_db_path: String,
    pub is_same_dir: bool,
    pub legacy_db_exists: bool,
    pub legacy_schema_version: Option<i32>,
    pub supported_schema_version: i32,
    pub legacy_is_newer: bool,
    pub can_import: bool,
    pub can_sync_back: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legacy_summary: Option<InteropContentSummary>,
    pub local_summary: InteropContentSummary,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CcSwitchImportOptions {
    #[serde(default)]
    pub conflict_mode: ConflictMode,
    #[serde(default = "default_true")]
    pub include_providers: bool,
    #[serde(default = "default_true")]
    pub include_mcp: bool,
    #[serde(default = "default_true")]
    pub include_prompts: bool,
    #[serde(default = "default_true")]
    pub include_skills: bool,
}

impl Default for CcSwitchImportOptions {
    fn default() -> Self {
        Self {
            conflict_mode: ConflictMode::SkipExisting,
            include_providers: true,
            include_mcp: true,
            include_prompts: true,
            include_skills: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CcSwitchSyncOptions {
    #[serde(default)]
    pub conflict_mode: ConflictMode,
    #[serde(default = "default_true")]
    pub include_providers: bool,
    #[serde(default = "default_true")]
    pub include_mcp: bool,
    #[serde(default = "default_true")]
    pub include_prompts: bool,
    #[serde(default = "default_true")]
    pub include_skills: bool,
}

impl Default for CcSwitchSyncOptions {
    fn default() -> Self {
        Self {
            conflict_mode: ConflictMode::SkipExisting,
            include_providers: true,
            include_mcp: true,
            include_prompts: true,
            include_skills: true,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CcSwitchTransferResult {
    pub added_providers: usize,
    pub updated_providers: usize,
    pub skipped_providers: usize,
    pub added_mcp: usize,
    pub updated_mcp: usize,
    pub skipped_mcp: usize,
    pub added_prompts: usize,
    pub updated_prompts: usize,
    pub skipped_prompts: usize,
    pub added_skills: usize,
    pub updated_skills: usize,
    pub skipped_skills: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_version: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_version: Option<i32>,
    pub used_compat_mode: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup_path: Option<String>,
    pub created_target_db: bool,
}

#[derive(Debug, Default)]
struct TableCounts {
    added: usize,
    updated: usize,
    skipped: usize,
}

fn paths_refer_to_same_dir(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => false,
    }
}

fn set_private_file_permissions(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = fs::set_permissions(path, fs::Permissions::from_mode(0o600)) {
            log::warn!("Failed to set 0600 permissions on {}: {e}", path.display());
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
}

fn ensure_private_dir(dir: &Path) -> Result<(), AppError> {
    #[cfg(unix)]
    {
        crate::config::ensure_private_default_app_config_dir(dir)
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir).map_err(|e| AppError::io(dir, e))
    }
}

/// 严格只读打开 SQLite 数据库（不写入、不建新文件），兼容 WAL 模式读取。
fn open_readonly(path: &Path) -> Result<Connection, AppError> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| AppError::Database(format!("只读打开数据库失败 ({}): {e}", path.display())))?;
    conn.execute_batch("PRAGMA query_only = ON; PRAGMA busy_timeout = 3000;")
        .map_err(|e| AppError::Database(format!("配置只读连接失败: {e}")))?;
    Ok(conn)
}

/// 使用 SQLite Online Backup API 从已有连接生成一份完整、自包含的快照（含 WAL 中未刷盘页），
/// 先落盘到同目录临时文件再原子替换目标文件。
fn sqlite_online_backup(src_conn: &Connection, dst_path: &Path) -> Result<(), AppError> {
    let parent = dst_path
        .parent()
        .ok_or_else(|| AppError::Config(format!("无效的目标路径: {}", dst_path.display())))?;
    fs::create_dir_all(parent).map_err(|e| AppError::io(parent, e))?;

    let tmp_name = format!(
        ".{}.tmp-{}",
        dst_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("sqlite"),
        uuid::Uuid::new_v4()
    );
    let tmp_path = parent.join(tmp_name);

    let backup_result = (|| -> Result<(), AppError> {
        let mut dst_conn = Connection::open(&tmp_path)
            .map_err(|e| AppError::Database(format!("创建备份目标文件失败: {e}")))?;
        let backup = rusqlite::backup::Backup::new(src_conn, &mut dst_conn)
            .map_err(|e| AppError::Database(format!("初始化 SQLite 在线备份失败: {e}")))?;
        backup
            .run_to_completion(256, Duration::from_millis(5), None)
            .map_err(|e| AppError::Database(format!("执行 SQLite 在线备份失败: {e}")))?;
        Ok(())
    })();

    if let Err(err) = backup_result {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    set_private_file_permissions(&tmp_path);
    if let Err(e) = fs::rename(&tmp_path, dst_path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(AppError::io(dst_path, e));
    }
    Ok(())
}

fn read_table_columns(conn: &Connection, table: &str) -> Result<HashSet<String>, AppError> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info(\"{table}\")"))
        .map_err(|e| AppError::Database(format!("探测表 {table} 字段失败: {e}")))?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(1))
        .map_err(|e| AppError::Database(format!("读取表 {table} 字段失败: {e}")))?;
    let mut cols = HashSet::new();
    for col in rows {
        cols.insert(col.map_err(|e| AppError::Database(e.to_string()))?);
    }
    Ok(cols)
}

fn select_common_columns<'a>(
    src_cols: &HashSet<String>,
    dst_cols: &HashSet<String>,
    allowed: &[&'a str],
) -> Vec<&'a str> {
    allowed
        .iter()
        .copied()
        .filter(|col| src_cols.contains(*col) && dst_cols.contains(*col))
        .collect()
}

fn canonicalize_json_value(value: &serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut sorted = serde_json::Map::new();
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            for k in keys {
                sorted.insert(k.clone(), canonicalize_json_value(&map[k]));
            }
            serde_json::Value::Object(sorted)
        }
        serde_json::Value::Array(arr) => {
            serde_json::Value::Array(arr.iter().map(canonicalize_json_value).collect())
        }
        other => other.clone(),
    }
}

fn canonical_json_str(raw: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(raw) {
        Ok(v) => serde_json::to_string(&canonicalize_json_value(&v))
            .unwrap_or_else(|_| raw.trim().to_string()),
        Err(_) => raw.trim().to_string(),
    }
}

fn sql_val_to_string(val: &SqlValue) -> String {
    match val {
        SqlValue::Text(s) => s.clone(),
        SqlValue::Integer(i) => i.to_string(),
        SqlValue::Real(r) => r.to_string(),
        SqlValue::Null => String::new(),
        SqlValue::Blob(b) => String::from_utf8_lossy(b).into_owned(),
    }
}

fn sql_val_is_truthy(val: &SqlValue) -> bool {
    match val {
        SqlValue::Integer(i) => *i != 0,
        SqlValue::Text(s) => s == "1" || s.eq_ignore_ascii_case("true"),
        _ => false,
    }
}

fn read_content_summary(conn: &Connection) -> Result<InteropContentSummary, AppError> {
    let mut summary = InteropContentSummary::default();

    let provider_cols = read_table_columns(conn, "providers")?;
    if provider_cols.contains("app_type") {
        let mut stmt = conn
            .prepare("SELECT app_type, COUNT(*) FROM providers GROUP BY app_type")
            .map_err(|e| AppError::Database(e.to_string()))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .map_err(|e| AppError::Database(e.to_string()))?;
        for item in rows {
            let (app, count) = item.map_err(|e| AppError::Database(e.to_string()))?;
            let count = usize::try_from(count).unwrap_or(0);
            summary.total_providers += count;
            summary.providers_by_app.insert(app, count);
        }
    }

    let count_table = |table: &str| -> Result<usize, AppError> {
        let cols = read_table_columns(conn, table)?;
        if cols.is_empty() {
            return Ok(0);
        }
        let n: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM \"{table}\""), [], |r| {
                r.get(0)
            })
            .unwrap_or(0);
        Ok(usize::try_from(n).unwrap_or(0))
    };

    summary.mcp_servers = count_table("mcp_servers")?;
    summary.prompts = count_table("prompts")?;
    summary.skills = count_table("skills")?;
    Ok(summary)
}

fn merge_providers(
    src_conn: &Connection,
    dst_conn: &Connection,
    mode: ConflictMode,
) -> Result<TableCounts, AppError> {
    let mut counts = TableCounts::default();
    let src_cols = read_table_columns(src_conn, "providers")?;
    let dst_cols = read_table_columns(dst_conn, "providers")?;
    let common = select_common_columns(&src_cols, &dst_cols, PROVIDER_COLUMNS);

    if !common.contains(&"id")
        || !common.contains(&"app_type")
        || !common.contains(&"name")
        || !common.contains(&"settings_config")
    {
        return Ok(counts);
    }

    let id_idx = common.iter().position(|c| *c == "id").unwrap();
    let app_idx = common.iter().position(|c| *c == "app_type").unwrap();
    let name_idx = common.iter().position(|c| *c == "name").unwrap();
    let cfg_idx = common.iter().position(|c| *c == "settings_config").unwrap();
    let current_idx = common.iter().position(|c| *c == "is_current");

    // 收集目标库现有主键、指纹以及每个 app_type 是否已有 is_current=1 的记录
    let mut existing_pks: HashSet<(String, String)> = HashSet::new();
    let mut existing_fingerprints: HashSet<(String, String, String)> = HashSet::new();
    let mut apps_with_current: HashSet<String> = HashSet::new();
    {
        let has_current = dst_cols.contains("is_current");
        let sql = if has_current {
            "SELECT id, app_type, name, settings_config, is_current FROM providers"
        } else {
            "SELECT id, app_type, name, settings_config, 0 FROM providers"
        };
        let mut stmt = dst_conn
            .prepare(sql)
            .map_err(|e| AppError::Database(e.to_string()))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4).unwrap_or(0),
                ))
            })
            .map_err(|e| AppError::Database(e.to_string()))?;
        for r in rows {
            let (id, app, name, cfg, is_curr) = r.map_err(|e| AppError::Database(e.to_string()))?;
            existing_pks.insert((id, app.clone()));
            existing_fingerprints.insert((app.clone(), name, canonical_json_str(&cfg)));
            if is_curr != 0 {
                apps_with_current.insert(app);
            }
        }
    }

    let select_sql = format!("SELECT {} FROM providers", common.join(", "));
    let mut src_stmt = src_conn
        .prepare(&select_sql)
        .map_err(|e| AppError::Database(e.to_string()))?;
    let col_count = common.len();
    let src_rows: Vec<Vec<SqlValue>> = src_stmt
        .query_map([], |row| {
            let mut vals = Vec::with_capacity(col_count);
            for i in 0..col_count {
                vals.push(row.get::<_, SqlValue>(i)?);
            }
            Ok(vals)
        })
        .map_err(|e| AppError::Database(e.to_string()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::Database(e.to_string()))?;

    let placeholders = vec!["?"; col_count].join(", ");
    let insert_sql = format!(
        "INSERT INTO providers ({}) VALUES ({})",
        common.join(", "),
        placeholders
    );

    // Overwrite 时不覆盖 is_current，避免静默切换用户正在使用的供应商
    let update_cols: Vec<(usize, &str)> = common
        .iter()
        .enumerate()
        .filter(|(_, c)| **c != "id" && **c != "app_type" && **c != "is_current")
        .map(|(i, c)| (i, *c))
        .collect();
    let update_sql = if !update_cols.is_empty() {
        let assignments = update_cols
            .iter()
            .map(|(_, c)| format!("{c} = ?"))
            .collect::<Vec<_>>()
            .join(", ");
        Some(format!(
            "UPDATE providers SET {assignments} WHERE id = ? AND app_type = ?"
        ))
    } else {
        None
    };

    for mut row in src_rows {
        let id = sql_val_to_string(&row[id_idx]);
        let app = sql_val_to_string(&row[app_idx]);
        let name = sql_val_to_string(&row[name_idx]);
        let cfg = sql_val_to_string(&row[cfg_idx]);
        let pk = (id.clone(), app.clone());
        let fp = (app.clone(), name, canonical_json_str(&cfg));

        if existing_pks.contains(&pk) {
            match mode {
                ConflictMode::SkipExisting => {
                    counts.skipped += 1;
                }
                ConflictMode::Overwrite => {
                    if let Some(ref sql) = update_sql {
                        let mut params: Vec<SqlValue> = update_cols
                            .iter()
                            .map(|(idx, _)| row[*idx].clone())
                            .collect();
                        params.push(SqlValue::Text(id));
                        params.push(SqlValue::Text(app));
                        dst_conn
                            .execute(sql, params_from_iter(params))
                            .map_err(|e| AppError::Database(e.to_string()))?;
                        counts.updated += 1;
                    } else {
                        counts.skipped += 1;
                    }
                }
            }
            continue;
        }

        // 同名且配置完全一致时去重，避免重复卡片
        if existing_fingerprints.contains(&fp) {
            counts.skipped += 1;
            continue;
        }

        if let Some(c_idx) = current_idx {
            if apps_with_current.contains(&app) {
                row[c_idx] = SqlValue::Integer(0);
            } else if sql_val_is_truthy(&row[c_idx]) {
                apps_with_current.insert(app.clone());
            }
        }

        dst_conn
            .execute(&insert_sql, params_from_iter(row))
            .map_err(|e| AppError::Database(e.to_string()))?;
        existing_pks.insert(pk);
        existing_fingerprints.insert(fp);
        counts.added += 1;
    }

    // 同步 provider_endpoints（按 (provider_id, app_type, url) 去重）
    let _ = merge_provider_endpoints(src_conn, dst_conn);

    Ok(counts)
}

fn merge_provider_endpoints(src_conn: &Connection, dst_conn: &Connection) -> Result<(), AppError> {
    let src_cols = read_table_columns(src_conn, "provider_endpoints")?;
    let dst_cols = read_table_columns(dst_conn, "provider_endpoints")?;
    if !src_cols.contains("provider_id")
        || !src_cols.contains("app_type")
        || !src_cols.contains("url")
        || !dst_cols.contains("provider_id")
        || !dst_cols.contains("app_type")
        || !dst_cols.contains("url")
    {
        return Ok(());
    }

    let mut dst_providers: HashSet<(String, String)> = HashSet::new();
    {
        let mut stmt = dst_conn
            .prepare("SELECT id, app_type FROM providers")
            .map_err(|e| AppError::Database(e.to_string()))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| AppError::Database(e.to_string()))?;
        for r in rows {
            dst_providers.insert(r.map_err(|e| AppError::Database(e.to_string()))?);
        }
    }

    let mut existing: HashSet<(String, String, String)> = HashSet::new();
    {
        let mut stmt = dst_conn
            .prepare("SELECT provider_id, app_type, url FROM provider_endpoints")
            .map_err(|e| AppError::Database(e.to_string()))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| AppError::Database(e.to_string()))?;
        for r in rows {
            existing.insert(r.map_err(|e| AppError::Database(e.to_string()))?);
        }
    }

    let has_added_at = src_cols.contains("added_at") && dst_cols.contains("added_at");
    let sql = if has_added_at {
        "SELECT provider_id, app_type, url, added_at FROM provider_endpoints"
    } else {
        "SELECT provider_id, app_type, url, NULL FROM provider_endpoints"
    };
    let mut stmt = src_conn
        .prepare(sql)
        .map_err(|e| AppError::Database(e.to_string()))?;
    let rows = stmt
        .query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<i64>>(3)?,
            ))
        })
        .map_err(|e| AppError::Database(e.to_string()))?;

    for item in rows {
        let (pid, app, url, added_at) = item.map_err(|e| AppError::Database(e.to_string()))?;
        if !dst_providers.contains(&(pid.clone(), app.clone())) {
            continue;
        }
        let key = (pid.clone(), app.clone(), url.clone());
        if existing.contains(&key) {
            continue;
        }
        if has_added_at {
            dst_conn
                .execute(
                    "INSERT INTO provider_endpoints (provider_id, app_type, url, added_at) VALUES (?, ?, ?, ?)",
                    rusqlite::params![pid, app, url, added_at],
                )
                .map_err(|e| AppError::Database(e.to_string()))?;
        } else {
            dst_conn
                .execute(
                    "INSERT INTO provider_endpoints (provider_id, app_type, url) VALUES (?, ?, ?)",
                    rusqlite::params![pid, app, url],
                )
                .map_err(|e| AppError::Database(e.to_string()))?;
        }
        existing.insert(key);
    }
    Ok(())
}

fn merge_mcp_servers(
    src_conn: &Connection,
    dst_conn: &Connection,
    mode: ConflictMode,
) -> Result<TableCounts, AppError> {
    let mut counts = TableCounts::default();
    let src_cols = read_table_columns(src_conn, "mcp_servers")?;
    let dst_cols = read_table_columns(dst_conn, "mcp_servers")?;
    let common = select_common_columns(&src_cols, &dst_cols, MCP_COLUMNS);

    if !common.contains(&"id") || !common.contains(&"name") || !common.contains(&"server_config") {
        return Ok(counts);
    }

    let id_idx = common.iter().position(|c| *c == "id").unwrap();
    let name_idx = common.iter().position(|c| *c == "name").unwrap();
    let cfg_idx = common.iter().position(|c| *c == "server_config").unwrap();

    let mut existing_ids: HashSet<String> = HashSet::new();
    let mut existing_fps: HashSet<(String, String)> = HashSet::new();
    {
        let mut stmt = dst_conn
            .prepare("SELECT id, name, server_config FROM mcp_servers")
            .map_err(|e| AppError::Database(e.to_string()))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                ))
            })
            .map_err(|e| AppError::Database(e.to_string()))?;
        for r in rows {
            let (id, name, cfg) = r.map_err(|e| AppError::Database(e.to_string()))?;
            existing_ids.insert(id);
            existing_fps.insert((name, canonical_json_str(&cfg)));
        }
    }

    let col_count = common.len();
    let mut src_stmt = src_conn
        .prepare(&format!("SELECT {} FROM mcp_servers", common.join(", ")))
        .map_err(|e| AppError::Database(e.to_string()))?;
    let src_rows: Vec<Vec<SqlValue>> = src_stmt
        .query_map([], |row| {
            let mut vals = Vec::with_capacity(col_count);
            for i in 0..col_count {
                vals.push(row.get::<_, SqlValue>(i)?);
            }
            Ok(vals)
        })
        .map_err(|e| AppError::Database(e.to_string()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::Database(e.to_string()))?;

    let placeholders = vec!["?"; col_count].join(", ");
    let insert_sql = format!(
        "INSERT INTO mcp_servers ({}) VALUES ({})",
        common.join(", "),
        placeholders
    );
    let update_cols: Vec<(usize, &str)> = common
        .iter()
        .enumerate()
        .filter(|(_, c)| **c != "id")
        .map(|(i, c)| (i, *c))
        .collect();
    let update_sql = if !update_cols.is_empty() {
        let assignments = update_cols
            .iter()
            .map(|(_, c)| format!("{c} = ?"))
            .collect::<Vec<_>>()
            .join(", ");
        Some(format!("UPDATE mcp_servers SET {assignments} WHERE id = ?"))
    } else {
        None
    };

    for row in src_rows {
        let id = sql_val_to_string(&row[id_idx]);
        let name = sql_val_to_string(&row[name_idx]);
        let cfg = sql_val_to_string(&row[cfg_idx]);
        let fp = (name, canonical_json_str(&cfg));

        if existing_ids.contains(&id) {
            match mode {
                ConflictMode::SkipExisting => counts.skipped += 1,
                ConflictMode::Overwrite => {
                    if let Some(ref sql) = update_sql {
                        let mut params: Vec<SqlValue> = update_cols
                            .iter()
                            .map(|(idx, _)| row[*idx].clone())
                            .collect();
                        params.push(SqlValue::Text(id));
                        dst_conn
                            .execute(sql, params_from_iter(params))
                            .map_err(|e| AppError::Database(e.to_string()))?;
                        counts.updated += 1;
                    } else {
                        counts.skipped += 1;
                    }
                }
            }
            continue;
        }

        if existing_fps.contains(&fp) {
            counts.skipped += 1;
            continue;
        }

        dst_conn
            .execute(&insert_sql, params_from_iter(row))
            .map_err(|e| AppError::Database(e.to_string()))?;
        existing_ids.insert(id);
        existing_fps.insert(fp);
        counts.added += 1;
    }

    Ok(counts)
}

fn merge_prompts(
    src_conn: &Connection,
    dst_conn: &Connection,
    mode: ConflictMode,
) -> Result<TableCounts, AppError> {
    let mut counts = TableCounts::default();
    let src_cols = read_table_columns(src_conn, "prompts")?;
    let dst_cols = read_table_columns(dst_conn, "prompts")?;
    let common = select_common_columns(&src_cols, &dst_cols, PROMPT_COLUMNS);

    if !common.contains(&"id")
        || !common.contains(&"app_type")
        || !common.contains(&"name")
        || !common.contains(&"content")
    {
        return Ok(counts);
    }

    let id_idx = common.iter().position(|c| *c == "id").unwrap();
    let app_idx = common.iter().position(|c| *c == "app_type").unwrap();
    let name_idx = common.iter().position(|c| *c == "name").unwrap();
    let content_idx = common.iter().position(|c| *c == "content").unwrap();

    let mut existing_pks: HashSet<(String, String)> = HashSet::new();
    let mut existing_fps: HashSet<(String, String, String)> = HashSet::new();
    {
        let mut stmt = dst_conn
            .prepare("SELECT id, app_type, name, content FROM prompts")
            .map_err(|e| AppError::Database(e.to_string()))?;
        let rows = stmt
            .query_map([], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                ))
            })
            .map_err(|e| AppError::Database(e.to_string()))?;
        for r in rows {
            let (id, app, name, content) = r.map_err(|e| AppError::Database(e.to_string()))?;
            existing_pks.insert((id, app.clone()));
            existing_fps.insert((app, name, content));
        }
    }

    let col_count = common.len();
    let mut src_stmt = src_conn
        .prepare(&format!("SELECT {} FROM prompts", common.join(", ")))
        .map_err(|e| AppError::Database(e.to_string()))?;
    let src_rows: Vec<Vec<SqlValue>> = src_stmt
        .query_map([], |row| {
            let mut vals = Vec::with_capacity(col_count);
            for i in 0..col_count {
                vals.push(row.get::<_, SqlValue>(i)?);
            }
            Ok(vals)
        })
        .map_err(|e| AppError::Database(e.to_string()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::Database(e.to_string()))?;

    let placeholders = vec!["?"; col_count].join(", ");
    let insert_sql = format!(
        "INSERT INTO prompts ({}) VALUES ({})",
        common.join(", "),
        placeholders
    );
    let update_cols: Vec<(usize, &str)> = common
        .iter()
        .enumerate()
        .filter(|(_, c)| **c != "id" && **c != "app_type")
        .map(|(i, c)| (i, *c))
        .collect();
    let update_sql = if !update_cols.is_empty() {
        let assignments = update_cols
            .iter()
            .map(|(_, c)| format!("{c} = ?"))
            .collect::<Vec<_>>()
            .join(", ");
        Some(format!(
            "UPDATE prompts SET {assignments} WHERE id = ? AND app_type = ?"
        ))
    } else {
        None
    };

    for row in src_rows {
        let id = sql_val_to_string(&row[id_idx]);
        let app = sql_val_to_string(&row[app_idx]);
        let name = sql_val_to_string(&row[name_idx]);
        let content = sql_val_to_string(&row[content_idx]);
        let pk = (id.clone(), app.clone());
        let fp = (app.clone(), name, content);

        if existing_pks.contains(&pk) {
            match mode {
                ConflictMode::SkipExisting => counts.skipped += 1,
                ConflictMode::Overwrite => {
                    if let Some(ref sql) = update_sql {
                        let mut params: Vec<SqlValue> = update_cols
                            .iter()
                            .map(|(idx, _)| row[*idx].clone())
                            .collect();
                        params.push(SqlValue::Text(id));
                        params.push(SqlValue::Text(app));
                        dst_conn
                            .execute(sql, params_from_iter(params))
                            .map_err(|e| AppError::Database(e.to_string()))?;
                        counts.updated += 1;
                    } else {
                        counts.skipped += 1;
                    }
                }
            }
            continue;
        }

        if existing_fps.contains(&fp) {
            counts.skipped += 1;
            continue;
        }

        dst_conn
            .execute(&insert_sql, params_from_iter(row))
            .map_err(|e| AppError::Database(e.to_string()))?;
        existing_pks.insert(pk);
        existing_fps.insert(fp);
        counts.added += 1;
    }

    Ok(counts)
}

fn merge_skills(
    src_conn: &Connection,
    dst_conn: &Connection,
    mode: ConflictMode,
    src_root_dir: Option<&Path>,
    dst_root_dir: Option<&Path>,
) -> Result<TableCounts, AppError> {
    let mut counts = TableCounts::default();
    let src_cols = read_table_columns(src_conn, "skills")?;
    let dst_cols = read_table_columns(dst_conn, "skills")?;
    let common = select_common_columns(&src_cols, &dst_cols, SKILL_COLUMNS);

    if !common.contains(&"id") || !common.contains(&"name") || !common.contains(&"directory") {
        return Ok(counts);
    }

    let id_idx = common.iter().position(|c| *c == "id").unwrap();
    let dir_idx = common.iter().position(|c| *c == "directory").unwrap();

    let mut existing_ids: HashMap<String, String> = HashMap::new();
    {
        let mut stmt = dst_conn
            .prepare("SELECT id, directory FROM skills")
            .map_err(|e| AppError::Database(e.to_string()))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
            .map_err(|e| AppError::Database(e.to_string()))?;
        for r in rows {
            let (id, dir) = r.map_err(|e| AppError::Database(e.to_string()))?;
            existing_ids.insert(id, dir);
        }
    }

    let col_count = common.len();
    let mut src_stmt = src_conn
        .prepare(&format!("SELECT {} FROM skills", common.join(", ")))
        .map_err(|e| AppError::Database(e.to_string()))?;
    let src_rows: Vec<Vec<SqlValue>> = src_stmt
        .query_map([], |row| {
            let mut vals = Vec::with_capacity(col_count);
            for i in 0..col_count {
                vals.push(row.get::<_, SqlValue>(i)?);
            }
            Ok(vals)
        })
        .map_err(|e| AppError::Database(e.to_string()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::Database(e.to_string()))?;

    let placeholders = vec!["?"; col_count].join(", ");
    let insert_sql = format!(
        "INSERT INTO skills ({}) VALUES ({})",
        common.join(", "),
        placeholders
    );
    let update_cols: Vec<(usize, &str)> = common
        .iter()
        .enumerate()
        .filter(|(_, c)| **c != "id")
        .map(|(i, c)| (i, *c))
        .collect();
    let update_sql = if !update_cols.is_empty() {
        let assignments = update_cols
            .iter()
            .map(|(_, c)| format!("{c} = ?"))
            .collect::<Vec<_>>()
            .join(", ");
        Some(format!("UPDATE skills SET {assignments} WHERE id = ?"))
    } else {
        None
    };

    let mut dirs_to_copy: Vec<(String, bool)> = Vec::new();

    for row in src_rows {
        let id = sql_val_to_string(&row[id_idx]);
        let dir = sql_val_to_string(&row[dir_idx]);

        if existing_ids.contains_key(&id) {
            match mode {
                ConflictMode::SkipExisting => counts.skipped += 1,
                ConflictMode::Overwrite => {
                    if let Some(ref sql) = update_sql {
                        let mut params: Vec<SqlValue> = update_cols
                            .iter()
                            .map(|(idx, _)| row[*idx].clone())
                            .collect();
                        params.push(SqlValue::Text(id));
                        dst_conn
                            .execute(sql, params_from_iter(params))
                            .map_err(|e| AppError::Database(e.to_string()))?;
                        counts.updated += 1;
                        dirs_to_copy.push((dir, true));
                    } else {
                        counts.skipped += 1;
                    }
                }
            }
            continue;
        }

        dst_conn
            .execute(&insert_sql, params_from_iter(row))
            .map_err(|e| AppError::Database(e.to_string()))?;
        existing_ids.insert(id, dir.clone());
        counts.added += 1;
        dirs_to_copy.push((dir, false));
    }

    if let (Some(src_root), Some(dst_root)) = (src_root_dir, dst_root_dir) {
        let src_skills = src_root.join("skills");
        let dst_skills = dst_root.join("skills");
        for (dir_name, overwrite) in dirs_to_copy {
            if dir_name.is_empty()
                || dir_name.contains("..")
                || dir_name.contains('/')
                || dir_name.contains('\\')
            {
                continue;
            }
            let src_dir = src_skills.join(&dir_name);
            let dst_dir = dst_skills.join(&dir_name);
            if src_dir.is_dir() && (overwrite || !dst_dir.exists()) {
                if let Err(e) = copy_dir_recursive(&src_dir, &dst_dir, overwrite) {
                    log::warn!(
                        "复制 Skill 目录失败 ({} -> {}): {e}",
                        src_dir.display(),
                        dst_dir.display()
                    );
                }
            }
        }
    }

    Ok(counts)
}

fn merge_skill_repos(src_conn: &Connection, dst_conn: &Connection) -> Result<(), AppError> {
    let src_cols = read_table_columns(src_conn, "skill_repos")?;
    let dst_cols = read_table_columns(dst_conn, "skill_repos")?;
    let common = select_common_columns(&src_cols, &dst_cols, SKILL_REPO_COLUMNS);
    if !common.contains(&"owner") || !common.contains(&"name") {
        return Ok(());
    }
    let col_count = common.len();
    let mut stmt = src_conn
        .prepare(&format!("SELECT {} FROM skill_repos", common.join(", ")))
        .map_err(|e| AppError::Database(e.to_string()))?;
    let rows: Vec<Vec<SqlValue>> = stmt
        .query_map([], |row| {
            let mut vals = Vec::with_capacity(col_count);
            for i in 0..col_count {
                vals.push(row.get::<_, SqlValue>(i)?);
            }
            Ok(vals)
        })
        .map_err(|e| AppError::Database(e.to_string()))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| AppError::Database(e.to_string()))?;

    let placeholders = vec!["?"; col_count].join(", ");
    let insert_sql = format!(
        "INSERT OR IGNORE INTO skill_repos ({}) VALUES ({})",
        common.join(", "),
        placeholders
    );
    for row in rows {
        dst_conn
            .execute(&insert_sql, params_from_iter(row))
            .map_err(|e| AppError::Database(e.to_string()))?;
    }
    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path, overwrite: bool) -> Result<(), AppError> {
    fs::create_dir_all(dst).map_err(|e| AppError::io(dst, e))?;
    let entries = fs::read_dir(src).map_err(|e| AppError::io(src, e))?;
    for entry in entries {
        let entry = entry.map_err(|e| AppError::io(src, e))?;
        let file_type = entry.file_type().map_err(|e| AppError::io(src, e))?;
        if file_type.is_symlink() {
            continue;
        }
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&from, &to, overwrite)?;
        } else if file_type.is_file() && (overwrite || !to.exists()) {
            fs::copy(&from, &to).map_err(|e| AppError::io(&to, e))?;
        }
    }
    Ok(())
}

fn copy_companion_files_if_missing(source_dir: &Path, target_dir: &Path) -> bool {
    let device_dir = get_default_app_config_dir();
    let mut copied_settings = false;
    for &(name, private) in COMPANION_FILES {
        let src = source_dir.join(name);
        if !src.is_file() {
            continue;
        }
        // settings.json 与设备暂存文件属于本机默认目录（~/.codex-switch）
        let dst = if name == "settings.json"
            || name == "codex-login-stash.json"
            || name == "grok-login-stash.json"
        {
            device_dir.join(name)
        } else {
            target_dir.join(name)
        };
        if dst.exists() {
            continue;
        }
        if let Some(parent) = dst.parent() {
            let _ = ensure_private_dir(parent);
        }
        match fs::copy(&src, &dst) {
            Ok(_) => {
                if private {
                    set_private_file_permissions(&dst);
                }
                if name == "settings.json" {
                    copied_settings = true;
                }
            }
            Err(e) => {
                log::warn!(
                    "首次迁移复制伴随文件失败 ({} -> {}): {e}",
                    src.display(),
                    dst.display()
                );
            }
        }
    }

    let src_skills = source_dir.join("skills");
    let dst_skills = target_dir.join("skills");
    if src_skills.is_dir() && !dst_skills.exists() {
        if let Err(e) = copy_dir_recursive(&src_skills, &dst_skills, false) {
            log::warn!(
                "首次迁移复制 skills 目录失败 ({} -> {}): {e}",
                src_skills.display(),
                dst_skills.display()
            );
        }
    }

    copied_settings
}

fn write_migration_marker(
    marker_path: &Path,
    mode: &str,
    source_version: Option<i32>,
    warning: Option<&str>,
) {
    let payload = serde_json::json!({
        "mode": mode,
        "sourceVersion": source_version,
        "supportedVersion": SCHEMA_VERSION,
        "migratedAt": chrono::Utc::now().to_rfc3339(),
        "warning": warning,
    });
    if let Ok(bytes) = serde_json::to_vec_pretty(&payload) {
        if let Err(e) = fs::write(marker_path, bytes) {
            log::warn!("写入迁移完成标记失败 ({}): {e}", marker_path.display());
        }
    }
}

/// 启动阶段一次性安全迁移：当 `~/.codex-switch/cc-switch.db` 不存在、尚未写入迁移标记，
/// 且原版 `~/.cc-switch/cc-switch.db` 存在时触发。
///
/// - **绝不修改原版 `~/.cc-switch/cc-switch.db`**；
/// - 兼容版本（`user_version <= SCHEMA_VERSION`）：使用 SQLite Online Backup API 完整只读拷贝；
/// - 未来超高版本（`user_version > SCHEMA_VERSION`）：新建标准库并用动态列探测尽力提取配置；
/// - 损坏/无法读取：记录友好提示并优雅降级，让后续正常初始化全新独立库（绝不阻断启动）。
pub fn maybe_migrate_from_cc_switch_on_startup() -> Option<LegacyCcSwitchMigrationNotice> {
    let target_dir = get_app_config_dir();
    let source_dir = get_legacy_cc_switch_dir();
    if paths_refer_to_same_dir(&target_dir, &source_dir) {
        return None;
    }

    let target_db = target_dir.join(DB_FILENAME);
    let marker_path = target_dir.join(MIGRATION_MARKER_FILENAME);
    let source_db = source_dir.join(DB_FILENAME);

    if marker_path.exists() {
        return None;
    }

    if target_db.exists() {
        // 独立目录已有库：写标记防止以后用户主动清空库时误触发旧目录迁移
        write_migration_marker(&marker_path, "already_initialized", None, None);
        return None;
    }

    if !source_db.exists() {
        return None;
    }

    if let Err(e) = ensure_private_dir(&target_dir) {
        log::warn!("创建独立配置目录失败 ({}): {e}", target_dir.display());
        return None;
    }

    log::info!(
        "检测到原版 CC Switch 数据库 ({})，开始一次性只读迁移至独立目录 ({})...",
        source_db.display(),
        target_dir.display()
    );

    let src_conn = match open_readonly(&source_db) {
        Ok(conn) => conn,
        Err(err) => {
            let warn = format!(
                "已切换至独立数据目录（~/.codex-switch），但读取原版配置库失败（{err}），已改为初始化全新配置库并自动检测本机当前配置。"
            );
            log::warn!("{warn}");
            write_migration_marker(&marker_path, "degraded_fresh", None, Some(&warn));
            return Some(LegacyCcSwitchMigrationNotice {
                mode: "degraded_fresh".to_string(),
                source_version: None,
                supported_version: SCHEMA_VERSION,
                providers_imported: 0,
                mcp_imported: 0,
                prompts_imported: 0,
                skills_imported: 0,
                warning: Some(warn),
            });
        }
    };

    let source_version = match Database::get_user_version(&src_conn) {
        Ok(v) => v,
        Err(err) => {
            let warn = format!(
                "已切换至独立数据目录（~/.codex-switch），但原版数据库损坏或不可读（{err}），已改为初始化全新配置库。"
            );
            log::warn!("{warn}");
            write_migration_marker(&marker_path, "degraded_fresh", None, Some(&warn));
            return Some(LegacyCcSwitchMigrationNotice {
                mode: "degraded_fresh".to_string(),
                source_version: None,
                supported_version: SCHEMA_VERSION,
                providers_imported: 0,
                mcp_imported: 0,
                prompts_imported: 0,
                skills_imported: 0,
                warning: Some(warn),
            });
        }
    };

    if source_version <= SCHEMA_VERSION {
        // 情况 A：兼容版本，只读在线备份完整拷贝到 ~/.codex-switch/cc-switch.db
        match sqlite_online_backup(&src_conn, &target_db) {
            Ok(()) => {
                let summary = read_content_summary(&src_conn).unwrap_or_default();
                let copied_settings = copy_companion_files_if_missing(&source_dir, &target_dir);
                if copied_settings {
                    let _ = crate::settings::reload_settings();
                }
                write_migration_marker(&marker_path, "full_copy", Some(source_version), None);
                log::info!(
                    "✓ 已从原版 CC Switch (v{source_version}) 无损只读迁移至独立目录：providers={}, mcp={}, prompts={}, skills={}",
                    summary.total_providers,
                    summary.mcp_servers,
                    summary.prompts,
                    summary.skills
                );
                return Some(LegacyCcSwitchMigrationNotice {
                    mode: "full_copy".to_string(),
                    source_version: Some(source_version),
                    supported_version: SCHEMA_VERSION,
                    providers_imported: summary.total_providers,
                    mcp_imported: summary.mcp_servers,
                    prompts_imported: summary.prompts,
                    skills_imported: summary.skills,
                    warning: None,
                });
            }
            Err(err) => {
                let warn = format!(
                    "已切换至独立数据目录（~/.codex-switch），但复制原版数据库失败（{err}），已改为初始化全新配置库。"
                );
                log::warn!("{warn}");
                write_migration_marker(
                    &marker_path,
                    "degraded_fresh",
                    Some(source_version),
                    Some(&warn),
                );
                return Some(LegacyCcSwitchMigrationNotice {
                    mode: "degraded_fresh".to_string(),
                    source_version: Some(source_version),
                    supported_version: SCHEMA_VERSION,
                    providers_imported: 0,
                    mcp_imported: 0,
                    prompts_imported: 0,
                    skills_imported: 0,
                    warning: Some(warn),
                });
            }
        }
    }

    // 情况 B：未来更高版本（user_version > SCHEMA_VERSION），新建独立库并动态探测公共列安全提取
    log::warn!(
        "原版 CC Switch 数据库版本（v{source_version}）高于当前支持版本（v{SCHEMA_VERSION}），启用只读兼容提取模式初始化独立库"
    );
    let tmp_path = target_dir.join(format!(".compat-migrate-{}.db", uuid::Uuid::new_v4()));
    let compat_result = (|| -> Result<(usize, usize, usize, usize), AppError> {
        let dst_conn = Connection::open(&tmp_path)
            .map_err(|e| AppError::Database(format!("创建兼容迁移目标库失败: {e}")))?;
        dst_conn
            .execute_batch(
                "PRAGMA foreign_keys = ON;
                 PRAGMA auto_vacuum = INCREMENTAL;
                 PRAGMA journal_mode = WAL;",
            )
            .map_err(|e| AppError::Database(e.to_string()))?;
        Database::create_tables_on_conn(&dst_conn)?;
        Database::set_user_version(&dst_conn, SCHEMA_VERSION)?;

        let p = merge_providers(&src_conn, &dst_conn, ConflictMode::SkipExisting)
            .unwrap_or_else(|e| {
                log::warn!("兼容提取 providers 时遇到部分问题: {e}");
                TableCounts::default()
            });
        let m = merge_mcp_servers(&src_conn, &dst_conn, ConflictMode::SkipExisting)
            .unwrap_or_else(|e| {
                log::warn!("兼容提取 mcp_servers 时遇到部分问题: {e}");
                TableCounts::default()
            });
        let pr = merge_prompts(&src_conn, &dst_conn, ConflictMode::SkipExisting)
            .unwrap_or_else(|e| {
                log::warn!("兼容提取 prompts 时遇到部分问题: {e}");
                TableCounts::default()
            });
        let s = merge_skills(
            &src_conn,
            &dst_conn,
            ConflictMode::SkipExisting,
            Some(&source_dir),
            Some(&target_dir),
        )
        .unwrap_or_else(|e| {
            log::warn!("兼容提取 skills 时遇到部分问题: {e}");
            TableCounts::default()
        });
        if let Err(e) = merge_skill_repos(&src_conn, &dst_conn) {
            log::warn!("兼容提取 skill_repos 时跳过: {e}");
        }
        // 在关闭前刷盘 WAL，确保 rename 后目标文件完整自包含
        let _ = dst_conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
        drop(dst_conn);

        // 清理可能伴随临时文件产生的 -wal/-shm
        let _ = fs::remove_file(format!("{}-wal", tmp_path.display()));
        let _ = fs::remove_file(format!("{}-shm", tmp_path.display()));
        set_private_file_permissions(&tmp_path);
        fs::rename(&tmp_path, &target_db).map_err(|e| AppError::io(&target_db, e))?;
        Ok((p.added, m.added, pr.added, s.added))
    })();

    match compat_result {
        Ok((providers, mcp, prompts, skills)) => {
            let copied_settings = copy_companion_files_if_missing(&source_dir, &target_dir);
            if copied_settings {
                let _ = crate::settings::reload_settings();
            }
            write_migration_marker(&marker_path, "compat_extract", Some(source_version), None);
            log::info!(
                "✓ 已从更高版本原版库 (v{source_version} > v{SCHEMA_VERSION}) 兼容提取配置至独立目录：providers={providers}, mcp={mcp}, prompts={prompts}, skills={skills}"
            );
            Some(LegacyCcSwitchMigrationNotice {
                mode: "compat_extract".to_string(),
                source_version: Some(source_version),
                supported_version: SCHEMA_VERSION,
                providers_imported: providers,
                mcp_imported: mcp,
                prompts_imported: prompts,
                skills_imported: skills,
                warning: None,
            })
        }
        Err(err) => {
            let _ = fs::remove_file(&tmp_path);
            let _ = fs::remove_file(format!("{}-wal", tmp_path.display()));
            let _ = fs::remove_file(format!("{}-shm", tmp_path.display()));
            let warn = format!(
                "已切换至独立数据目录（~/.codex-switch），尝试从新版原版库（v{source_version}）提取配置时遇到异常（{err}），已降级为初始化全新配置库。"
            );
            log::warn!("{warn}");
            write_migration_marker(
                &marker_path,
                "degraded_fresh",
                Some(source_version),
                Some(&warn),
            );
            Some(LegacyCcSwitchMigrationNotice {
                mode: "degraded_fresh".to_string(),
                source_version: Some(source_version),
                supported_version: SCHEMA_VERSION,
                providers_imported: 0,
                mcp_imported: 0,
                prompts_imported: 0,
                skills_imported: 0,
                warning: Some(warn),
            })
        }
    }
}

/// 只读检测原版 `~/.cc-switch` 与当前独立目录的互通状态（供设置页展示）。
pub fn inspect_cc_switch_interop(db: &Database) -> Result<CcSwitchInteropStatus, AppError> {
    let current_dir = get_app_config_dir();
    let legacy_dir = get_legacy_cc_switch_dir();
    let legacy_db = legacy_dir.join(DB_FILENAME);
    let is_same_dir = paths_refer_to_same_dir(&current_dir, &legacy_dir);
    let legacy_db_exists = legacy_db.exists();

    let local_summary = {
        let conn = lock_conn!(db.conn);
        read_content_summary(&conn)?
    };

    let mut legacy_schema_version = None;
    let mut legacy_summary = None;
    let mut read_error = None;

    if legacy_db_exists && !is_same_dir {
        match open_readonly(&legacy_db) {
            Ok(conn) => {
                match Database::get_user_version(&conn) {
                    Ok(v) => legacy_schema_version = Some(v),
                    Err(e) => read_error = Some(format!("读取原版数据库版本失败: {e}")),
                }
                if read_error.is_none() {
                    match read_content_summary(&conn) {
                        Ok(s) => legacy_summary = Some(s),
                        Err(e) => read_error = Some(format!("读取原版数据库摘要失败: {e}")),
                    }
                }
            }
            Err(e) => {
                read_error = Some(e.to_string());
            }
        }
    }

    let legacy_is_newer = legacy_schema_version.is_some_and(|v| v > SCHEMA_VERSION);
    let can_import = !is_same_dir && legacy_db_exists && read_error.is_none();
    let can_sync_back = !is_same_dir && !legacy_is_newer;

    Ok(CcSwitchInteropStatus {
        current_data_dir: current_dir.display().to_string(),
        legacy_dir: legacy_dir.display().to_string(),
        legacy_db_path: legacy_db.display().to_string(),
        is_same_dir,
        legacy_db_exists,
        legacy_schema_version,
        supported_schema_version: SCHEMA_VERSION,
        legacy_is_newer,
        can_import,
        can_sync_back,
        read_error,
        legacy_summary,
        local_summary,
    })
}

/// 手动从原版 `~/.cc-switch/cc-switch.db` 只读拉取配置并合并到当前独立库。
/// 兼容原版库 `user_version > SCHEMA_VERSION`，永不写入原版库。
pub fn import_from_cc_switch(
    db: &Database,
    options: &CcSwitchImportOptions,
) -> Result<CcSwitchTransferResult, AppError> {
    let current_dir = get_app_config_dir();
    let legacy_dir = get_legacy_cc_switch_dir();
    if paths_refer_to_same_dir(&current_dir, &legacy_dir) {
        return Err(AppError::Config(
            "当前数据目录与原版 CC Switch 目录相同，无需导入。".to_string(),
        ));
    }

    let legacy_db = legacy_dir.join(DB_FILENAME);
    if !legacy_db.exists() {
        return Err(AppError::Config(format!(
            "未检测到原版 CC Switch 数据库（{}）。",
            legacy_db.display()
        )));
    }

    let src_conn = open_readonly(&legacy_db)?;
    let source_version = Database::get_user_version(&src_conn)?;
    let used_compat_mode = source_version > SCHEMA_VERSION;

    let mut result = CcSwitchTransferResult {
        source_version: Some(source_version),
        target_version: Some(SCHEMA_VERSION),
        used_compat_mode,
        ..Default::default()
    };

    let dst_conn = lock_conn!(db.conn);
    Database::in_savepoint(&dst_conn, "import_from_cc_switch", || {
        if options.include_providers {
            let c = merge_providers(&src_conn, &dst_conn, options.conflict_mode)?;
            result.added_providers = c.added;
            result.updated_providers = c.updated;
            result.skipped_providers = c.skipped;
        }
        if options.include_mcp {
            let c = merge_mcp_servers(&src_conn, &dst_conn, options.conflict_mode)?;
            result.added_mcp = c.added;
            result.updated_mcp = c.updated;
            result.skipped_mcp = c.skipped;
        }
        if options.include_prompts {
            let c = merge_prompts(&src_conn, &dst_conn, options.conflict_mode)?;
            result.added_prompts = c.added;
            result.updated_prompts = c.updated;
            result.skipped_prompts = c.skipped;
        }
        if options.include_skills {
            let c = merge_skills(
                &src_conn,
                &dst_conn,
                options.conflict_mode,
                Some(&legacy_dir),
                Some(&current_dir),
            )?;
            result.added_skills = c.added;
            result.updated_skills = c.updated;
            result.skipped_skills = c.skipped;
        }
        Ok(())
    })?;

    Ok(result)
}

/// 手动将当前 CodexSwitch 配置安全合并回原版 `~/.cc-switch/cc-switch.db`。
///
/// 安全守卫：
/// 1. 若原版库 `user_version > SCHEMA_VERSION`，严禁直接写入并给出友好提示；
/// 2. 短超时检测写锁，若原版正在运行/锁库，明确提示退出原版后重试；
/// 3. 写入前强制在 `~/.cc-switch/backups/` 创建完整带时间戳的 SQLite 在线备份；
/// 4. 仅按目标库实际存在的列执行非破坏性合并（不删无关数据、不升级目标库 Schema）。
pub fn sync_to_cc_switch(
    db: &Database,
    options: &CcSwitchSyncOptions,
) -> Result<CcSwitchTransferResult, AppError> {
    let current_dir = get_app_config_dir();
    let legacy_dir = get_legacy_cc_switch_dir();
    if paths_refer_to_same_dir(&current_dir, &legacy_dir) {
        return Err(AppError::Config(
            "当前数据目录与原版 CC Switch 目录相同，无需同步。".to_string(),
        ));
    }

    let legacy_db = legacy_dir.join(DB_FILENAME);
    let legacy_exists = legacy_db.exists();

    // 守卫 1：若原版库已存在，先只读检查 user_version，高于当前支持版本直接拒绝
    if legacy_exists {
        let ro_conn = open_readonly(&legacy_db)?;
        let target_version = Database::get_user_version(&ro_conn)?;
        drop(ro_conn);
        if target_version > SCHEMA_VERSION {
            return Err(AppError::Config(format!(
                "原版 CC Switch 数据库版本（v{target_version}）高于当前 CodexSwitch 支持的版本（v{SCHEMA_VERSION}），为防止损坏原版数据已禁止直接写入；你可以使用「导出配置」生成标准备份文件在原版中导入，或等待 CodexSwitch 更新后再同步。"
            )));
        }
    }

    ensure_private_dir(&legacy_dir)?;

    let mut created_target_db = false;
    let mut backup_path_str: Option<String> = None;

    let mut target_conn = if legacy_exists {
        let conn = Connection::open_with_flags(
            &legacy_db,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| {
            AppError::Database(format!("打开原版 CC Switch 数据库失败: {e}"))
        })?;
        conn.execute_batch("PRAGMA busy_timeout = 1500; PRAGMA foreign_keys = ON;")
            .map_err(|e| AppError::Database(e.to_string()))?;

        // 守卫 2：短超时探测写锁，检测原版是否正在运行占锁
        if let Err(err) = conn.execute_batch("BEGIN IMMEDIATE; ROLLBACK;") {
            if is_sqlite_busy_or_locked(&err) {
                return Err(AppError::Config(
                    "检测到原版 CC Switch 数据库正被占用（可能正在运行），请先完全退出原版 CC Switch 后再点击同步。".to_string(),
                ));
            }
            return Err(AppError::Database(format!(
                "无法获取原版数据库写锁: {err}"
            )));
        }

        // 守卫 3：写入前强制创建带时间戳的完整备份，备份失败则立即中止
        let backup_dir = legacy_dir.join("backups");
        fs::create_dir_all(&backup_dir).map_err(|e| AppError::io(&backup_dir, e))?;
        let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S");
        let backup_file = backup_dir.join(format!("pre-codexswitch-sync-{stamp}.db"));
        sqlite_online_backup(&conn, &backup_file).map_err(|e| {
            AppError::Config(format!(
                "写入前备份原版数据库失败，已中止同步以保护原版数据: {e}"
            ))
        })?;
        backup_path_str = Some(backup_file.display().to_string());
        conn
    } else {
        // 原版库尚不存在时按标准 Schema 初始化，方便用户后续安装原版时直接识别
        let conn = Connection::open(&legacy_db)
            .map_err(|e| AppError::Database(format!("初始化原版数据库失败: {e}")))?;
        set_private_file_permissions(&legacy_db);
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             PRAGMA auto_vacuum = INCREMENTAL;
             PRAGMA busy_timeout = 3000;
             PRAGMA journal_mode = WAL;",
        )
        .map_err(|e| AppError::Database(e.to_string()))?;
        Database::create_tables_on_conn(&conn)?;
        Database::set_user_version(&conn, SCHEMA_VERSION)?;
        created_target_db = true;
        conn
    };

    let target_version = Database::get_user_version(&target_conn)?;

    let mut result = CcSwitchTransferResult {
        source_version: Some(SCHEMA_VERSION),
        target_version: Some(target_version),
        used_compat_mode: target_version < SCHEMA_VERSION,
        backup_path: backup_path_str,
        created_target_db,
        ..Default::default()
    };

    let src_conn = lock_conn!(db.conn);
    let tx = target_conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| {
            if is_sqlite_busy_or_locked(&err) {
                AppError::Config(
                    "检测到原版 CC Switch 数据库正被占用（可能正在运行），请先完全退出原版 CC Switch 后再点击同步。".to_string(),
                )
            } else {
                AppError::Database(format!("开启原版数据库事务失败: {err}"))
            }
        })?;

    if options.include_providers {
        let c = merge_providers(&src_conn, &tx, options.conflict_mode)?;
        result.added_providers = c.added;
        result.updated_providers = c.updated;
        result.skipped_providers = c.skipped;
    }
    if options.include_mcp {
        let c = merge_mcp_servers(&src_conn, &tx, options.conflict_mode)?;
        result.added_mcp = c.added;
        result.updated_mcp = c.updated;
        result.skipped_mcp = c.skipped;
    }
    if options.include_prompts {
        let c = merge_prompts(&src_conn, &tx, options.conflict_mode)?;
        result.added_prompts = c.added;
        result.updated_prompts = c.updated;
        result.skipped_prompts = c.skipped;
    }
    if options.include_skills {
        let c = merge_skills(
            &src_conn,
            &tx,
            options.conflict_mode,
            Some(&current_dir),
            Some(&legacy_dir),
        )?;
        result.added_skills = c.added;
        result.updated_skills = c.updated;
        result.skipped_skills = c.skipped;
    }

    tx.commit()
        .map_err(|e| AppError::Database(format!("提交原版数据库同步事务失败: {e}")))?;

    Ok(result)
}

fn is_sqlite_busy_or_locked(err: &rusqlite::Error) -> bool {
    matches!(
        err.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{EnvVars, TestHome};
    use sha2::{Digest, Sha256};
    use std::path::PathBuf;

    fn file_sha256(path: &Path) -> String {
        let bytes = fs::read(path).expect("read file for sha256");
        Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    fn seed_legacy_db(path: &Path, version: i32) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let conn = Connection::open(path).unwrap();
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;")
            .unwrap();
        Database::create_tables_on_conn(&conn).unwrap();
        Database::set_user_version(&conn, version).unwrap();
        conn.execute(
            "INSERT INTO providers (id, app_type, name, settings_config, is_current)
             VALUES ('ix-1', 'codex', 'IX Relay', '{\"__ccSwitchProviderType\":\"ix_gogoai\",\"apiKey\":\"sk-ix-1\"}', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO providers (id, app_type, name, settings_config, is_current)
             VALUES ('claude-1', 'claude', 'Claude Relay', '{\"env\":{\"ANTHROPIC_AUTH_TOKEN\":\"sk-c-1\"}}', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO mcp_servers (id, name, server_config, enabled_codex)
             VALUES ('mcp-1', 'Filesystem', '{\"command\":\"npx\"}', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO prompts (id, app_type, name, content, enabled)
             VALUES ('p-1', 'codex', 'Default Prompt', 'Be concise', 1)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO skills (id, name, directory, enabled_codex, installed_at)
             VALUES ('local:s1', 's1', 's1', 1, 100)",
            [],
        )
        .unwrap();
        conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
            .unwrap();
    }

    #[test]
    #[serial_test::serial]
    fn default_app_config_dir_is_isolated_from_legacy_cc_switch() {
        let home = TestHome::new();
        assert_eq!(get_app_config_dir(), home.path().join(".codex-switch"));
        assert_eq!(get_legacy_cc_switch_dir(), home.path().join(".cc-switch"));
        assert_ne!(get_app_config_dir(), get_legacy_cc_switch_dir());

        let custom = home.path().join("custom-codex-switch");
        let _env = EnvVars::new().set("CODEX_SWITCH_CONFIG_DIR", &custom);
        assert_eq!(get_app_config_dir(), custom);
    }

    #[test]
    #[serial_test::serial]
    fn first_run_migration_from_v31_and_v32_is_lossless_and_readonly_on_legacy_db() {
        for legacy_ver in [31, SCHEMA_VERSION] {
            let home = TestHome::new();
            let legacy_dir = home.path().join(".cc-switch");
            let legacy_db = legacy_dir.join(DB_FILENAME);
            seed_legacy_db(&legacy_db, legacy_ver);
            fs::write(
                legacy_dir.join("settings.json"),
                r#"{"language":"zh","launchOnStartup":true}"#,
            )
            .unwrap();
            fs::create_dir_all(legacy_dir.join("skills/s1")).unwrap();
            fs::write(legacy_dir.join("skills/s1/SKILL.md"), "# s1").unwrap();

            let before_hash = file_sha256(&legacy_db);

            let notice = maybe_migrate_from_cc_switch_on_startup()
                .expect("should migrate on first run");
            assert_eq!(notice.mode, "full_copy");
            assert_eq!(notice.source_version, Some(legacy_ver));
            assert_eq!(notice.providers_imported, 2);
            assert_eq!(notice.mcp_imported, 1);
            assert_eq!(notice.prompts_imported, 1);
            assert_eq!(notice.skills_imported, 1);

            // 原版库必须字节级未改动
            assert_eq!(file_sha256(&legacy_db), before_hash);

            // 新独立库可正常通过 Database::init()（含 v31 -> v32 升级）
            let db = Database::init().expect("Database::init should succeed on migrated db");
            let codex_providers = db.get_all_providers(&crate::app_config::AppType::Codex).unwrap();
            assert!(codex_providers.contains_key("ix-1"));
            assert!(home.path().join(".codex-switch/settings.json").exists());
            assert!(home.path().join(".codex-switch/skills/s1/SKILL.md").exists());
            assert!(home.path().join(".codex-switch/.migrated-from-cc-switch").exists());

            // 删除独立库后再次调用，因已有迁移标记，不应重复迁移
            drop(db);
            fs::remove_file(home.path().join(".codex-switch/cc-switch.db")).unwrap();
            assert!(maybe_migrate_from_cc_switch_on_startup().is_none());
        }
    }

    #[test]
    #[serial_test::serial]
    fn first_run_migration_from_future_v99_db_degrades_gracefully_without_lockout() {
        let home = TestHome::new();
        let legacy_dir = home.path().join(".cc-switch");
        let legacy_db = legacy_dir.join(DB_FILENAME);
        seed_legacy_db(&legacy_db, 99);
        // 模拟未来 v99 库新增未知列并删掉非核心表
        {
            let conn = Connection::open(&legacy_db).unwrap();
            conn.execute_batch(
                "ALTER TABLE providers ADD COLUMN future_ai_score INTEGER DEFAULT 42;
                 ALTER TABLE mcp_servers ADD COLUMN enabled_future_ide BOOLEAN DEFAULT 1;
                 DROP TABLE skill_repos;
                 PRAGMA wal_checkpoint(TRUNCATE);",
            )
            .unwrap();
        }
        let before_hash = file_sha256(&legacy_db);

        let notice = maybe_migrate_from_cc_switch_on_startup()
            .expect("should perform compat extract on v99 legacy db");
        assert_eq!(notice.mode, "compat_extract");
        assert_eq!(notice.source_version, Some(99));
        assert_eq!(notice.providers_imported, 2);
        assert_eq!(notice.mcp_imported, 1);
        assert_eq!(notice.prompts_imported, 1);
        assert_eq!(notice.skills_imported, 1);
        assert!(notice.warning.is_none());

        // 原版 v99 库完全未改动
        assert_eq!(file_sha256(&legacy_db), before_hash);

        // 独立库正常启动，不会被“数据库版本过新”锁死
        let db = Database::init().expect("Database::init must not be locked out");
        let codex_providers = db.get_all_providers(&crate::app_config::AppType::Codex).unwrap();
        assert!(codex_providers.contains_key("ix-1"));
        assert_eq!(
            Database::get_user_version(&db.conn.lock().unwrap()).unwrap(),
            SCHEMA_VERSION
        );
    }

    #[test]
    #[serial_test::serial]
    fn first_run_migration_from_corrupt_legacy_db_falls_back_to_fresh_db() {
        let home = TestHome::new();
        let legacy_dir = home.path().join(".cc-switch");
        fs::create_dir_all(&legacy_dir).unwrap();
        fs::write(legacy_dir.join(DB_FILENAME), b"not-a-valid-sqlite-file").unwrap();

        let notice = maybe_migrate_from_cc_switch_on_startup()
            .expect("should emit degraded notice");
        assert_eq!(notice.mode, "degraded_fresh");
        assert!(notice.warning.is_some());

        // 随后正常初始化全新独立库，绝不阻断启动
        let db = Database::init().expect("fresh db init should succeed");
        assert!(db.is_providers_empty().unwrap());
    }

    #[test]
    #[serial_test::serial]
    fn manual_import_from_cc_switch_deduplicates_and_supports_v99_readonly() {
        let home = TestHome::new();
        let legacy_dir = home.path().join(".cc-switch");
        let legacy_db = legacy_dir.join(DB_FILENAME);
        seed_legacy_db(&legacy_db, 99);
        let before_hash = file_sha256(&legacy_db);

        // 先写迁移标记，初始化独立库并放入当前用户的 IX Key
        let target_dir = home.path().join(".codex-switch");
        fs::create_dir_all(&target_dir).unwrap();
        write_migration_marker(
            &target_dir.join(MIGRATION_MARKER_FILENAME),
            "already_initialized",
            None,
            None,
        );
        let db = Database::init().unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO providers (id, app_type, name, settings_config, is_current)
                 VALUES ('my-ix', 'codex', 'My Local IX', '{\"apiKey\":\"sk-local\"}', 1)",
                [],
            )
            .unwrap();
            // 同名同配置但不同 id 的记录，用于验证内容去重
            conn.execute(
                "INSERT INTO providers (id, app_type, name, settings_config, is_current)
                 VALUES ('claude-dup', 'claude', 'Claude Relay', '{\"env\":{\"ANTHROPIC_AUTH_TOKEN\":\"sk-c-1\"}}', 0)",
                [],
            )
            .unwrap();
        }

        let status = inspect_cc_switch_interop(&db).unwrap();
        assert!(status.legacy_db_exists);
        assert!(status.legacy_is_newer);
        assert!(status.can_import);
        assert!(!status.can_sync_back);
        assert_eq!(status.legacy_schema_version, Some(99));

        // 仅补充缺失项导入
        let res = import_from_cc_switch(&db, &CcSwitchImportOptions::default()).unwrap();
        assert!(res.used_compat_mode);
        assert_eq!(res.added_providers, 1); // ix-1 新增，claude-1 因内容重复跳过
        assert_eq!(res.skipped_providers, 1);
        assert_eq!(res.added_mcp, 1);
        assert_eq!(res.added_prompts, 1);
        assert_eq!(res.added_skills, 1);

        // 不能顶掉本地当前激活的 my-ix
        assert_eq!(
            db.get_current_provider(&crate::app_config::AppType::Codex)
                .unwrap()
                .as_deref(),
            Some("my-ix")
        );
        // 原版 v99 库仍字节级未改动
        assert_eq!(file_sha256(&legacy_db), before_hash);
    }

    #[test]
    #[serial_test::serial]
    fn manual_sync_to_cc_switch_backs_up_merges_without_deleting_and_guards_v99() {
        let home = TestHome::new();
        let legacy_dir = home.path().join(".cc-switch");
        let legacy_db = legacy_dir.join(DB_FILENAME);

        // 1. 先准备一个 v31 原版库（含一个 CodexSwitch 里没有的供应商）
        seed_legacy_db(&legacy_db, 31);
        {
            let conn = Connection::open(&legacy_db).unwrap();
            conn.execute(
                "INSERT INTO providers (id, app_type, name, settings_config, is_current)
                 VALUES ('legacy-only', 'gemini', 'Legacy Gemini', '{}', 1)",
                [],
            )
            .unwrap();
        }

        // 初始化 CodexSwitch 独立库并写入一个新的 IX 供应商
        let target_dir = home.path().join(".codex-switch");
        fs::create_dir_all(&target_dir).unwrap();
        write_migration_marker(
            &target_dir.join(MIGRATION_MARKER_FILENAME),
            "already_initialized",
            None,
            None,
        );
        let db = Database::init().unwrap();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO providers (id, app_type, name, settings_config, is_current)
                 VALUES ('new-ix', 'codex', 'New Codex IX', '{\"apiKey\":\"sk-new\"}', 1)",
                [],
            )
            .unwrap();
        }

        let sync_res = sync_to_cc_switch(&db, &CcSwitchSyncOptions::default()).unwrap();
        assert_eq!(sync_res.added_providers, 1);
        assert!(sync_res.backup_path.is_some());
        let backup_file = PathBuf::from(sync_res.backup_path.unwrap());
        assert!(backup_file.exists(), "同步前必须生成备份文件");
        assert!(backup_file
            .starts_with(legacy_dir.join("backups")));

        // 验证原版库：新增了 new-ix，保留了 legacy-only，且原版 user_version 保持 31 不被强升
        {
            let ro = open_readonly(&legacy_db).unwrap();
            assert_eq!(Database::get_user_version(&ro).unwrap(), 31);
            let count: i64 = ro
                .query_row(
                    "SELECT COUNT(*) FROM providers WHERE id IN ('legacy-only', 'new-ix')",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(count, 2);
        }

        // 2. 将原版库升级为 v99，验证写回守卫严格拒绝且不改动任何字节
        {
            let conn = Connection::open(&legacy_db).unwrap();
            Database::set_user_version(&conn, 99).unwrap();
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
                .unwrap();
        }
        let v99_hash = file_sha256(&legacy_db);
        let err = sync_to_cc_switch(&db, &CcSwitchSyncOptions::default())
            .expect_err("sync to v99 must be rejected");
        assert!(
            err.to_string().contains("v99") && err.to_string().contains("禁止直接写入"),
            "unexpected error: {err}"
        );
        assert_eq!(file_sha256(&legacy_db), v99_hash);

        // 3. 原版库不存在时，允许按当前标准 Schema 初始化后写入
        fs::remove_dir_all(&legacy_dir).unwrap();
        let fresh_sync = sync_to_cc_switch(&db, &CcSwitchSyncOptions::default()).unwrap();
        assert!(fresh_sync.created_target_db);
        assert_eq!(fresh_sync.added_providers, 1);
        assert!(legacy_db.exists());
    }
}
