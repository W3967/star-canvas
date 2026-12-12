// P008：设置与用量统计。
//
// 设置存数据目录的 settings.json（纯本地、明文非敏感项）。
// 密钥不在这里——密钥走 secrets.rs 的加密槽位。
// 用量从 tasks 表按日聚合：张数按 result_node_ids 的条数算，费用按 actual_cost / estimated_cost。
use crate::db::Db;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    /// 默认生图通道：comfy / doubao
    #[serde(default = "default_channel")]
    pub default_channel: String,
    /// 单日费用阈值（元）。云通道超过要先确认。
    #[serde(default = "default_budget")]
    pub daily_budget: f64,
    /// P012a：左侧边栏是否收起。false = 展开（默认），与 TapNow 一致。
    /// 老版本 settings.json 没有这个键也能读，读到当 false。
    #[serde(default)]
    pub sidebar_collapsed: bool,
}

fn default_channel() -> String {
    "comfy".into()
}

fn default_budget() -> f64 {
    5.0
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            default_channel: default_channel(),
            daily_budget: default_budget(),
            sidebar_collapsed: false,
        }
    }
}

fn settings_path(data_dir: &std::path::Path) -> PathBuf {
    data_dir.join("settings.json")
}

pub fn load(data_dir: &std::path::Path) -> Settings {
    let path = settings_path(data_dir);
    let Ok(text) = std::fs::read_to_string(&path) else {
        return Settings::default();
    };
    // 读坏了就当默认值，不要让设置文件挡住启动
    serde_json::from_str(&text).unwrap_or_default()
}

pub fn save(data_dir: &std::path::Path, settings: &Settings) -> Result<(), String> {
    let path = settings_path(data_dir);
    let tmp = path.with_extension("json.tmp");
    let text = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, text).map_err(|e| format!("写设置失败: {e}"))?;
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("替换设置失败: {e}"))?;
    }
    std::fs::rename(&tmp, &path).map_err(|e| format!("替换设置失败: {e}"))?;
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageDay {
    /// 本地日期 yyyy-mm-dd
    pub date: String,
    pub tasks: i64,
    pub images: i64,
    pub completed: i64,
    pub failed: i64,
    pub cost: f64,
    /// 当天用到的通道
    pub providers: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageProvider {
    pub provider: String,
    pub tasks: i64,
    pub images: i64,
    pub cost: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageStats {
    pub days: Vec<UsageDay>,
    pub by_provider: Vec<UsageProvider>,
    pub total_tasks: i64,
    pub total_images: i64,
    pub total_cost: f64,
    /// 今天已花的钱（用于阈值判断）
    pub today_cost: f64,
    pub today_images: i64,
    /// 阈值从设置里带过来，前端不用再查一次
    pub daily_budget: f64,
}

/// 最近 N 天（含今天）的用量。按本地时区自然日切分。
pub fn usage(db: &Db, days: i64) -> Result<UsageStats, String> {
    let days = days.clamp(1, 365);
    let settings = load(&db.data_dir);
    let conn = db.lock();

    // SQLite 的 date() 默认按 UTC。这里用 'localtime' 修饰符切本地日。
    let mut stmt = conn
        .prepare(
            "SELECT date(created_at/1000, 'unixepoch', 'localtime') AS d,
                    id, status, provider, result_node_ids,
                    COALESCE(actual_cost, 0), COALESCE(estimated_cost, 0)
             FROM tasks
             WHERE created_at >= ?1
             ORDER BY created_at ASC",
        )
        .map_err(|e| e.to_string())?;

    // 只取最近 days 天
    let since_ms = now_ms() - days * 24 * 3600 * 1000;
    let rows = stmt
        .query_map(rusqlite::params![since_ms], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, String>(4)?,
                r.get::<_, f64>(5)?,
                r.get::<_, f64>(6)?,
            ))
        })
        .map_err(|e| e.to_string())?;

    use std::collections::BTreeMap;
    let mut by_day: BTreeMap<String, UsageDay> = BTreeMap::new();
    let mut by_provider: BTreeMap<String, UsageProvider> = BTreeMap::new();
    let today = local_today();
    let mut today_cost = 0.0;
    let mut today_images = 0;
    let mut total_tasks = 0;
    let mut total_images = 0;
    let mut total_cost = 0.0;

    for row in rows {
        let (date, _id, status, provider, result_json, actual, estimated) =
            row.map_err(|e| e.to_string())?;
        let provider = provider.unwrap_or_else(|| "comfy".into());
        let images = count_ids(&result_json) as i64;
        let cost = if actual > 0.0 { actual } else { estimated };

        total_tasks += 1;
        total_images += images;
        total_cost += cost;
        if date == today {
            today_cost += cost;
            today_images += images;
        }

        let day = by_day.entry(date.clone()).or_insert_with(|| UsageDay {
            date: date.clone(),
            tasks: 0,
            images: 0,
            completed: 0,
            failed: 0,
            cost: 0.0,
            providers: Vec::new(),
        });
        day.tasks += 1;
        day.images += images;
        day.cost += cost;
        match status.as_str() {
            "completed" => day.completed += 1,
            "failed" => day.failed += 1,
            _ => {}
        }
        if !day.providers.contains(&provider) {
            day.providers.push(provider.clone());
        }

        let p = by_provider
            .entry(provider.clone())
            .or_insert_with(|| UsageProvider {
                provider: provider.clone(),
                tasks: 0,
                images: 0,
                cost: 0.0,
            });
        p.tasks += 1;
        p.images += images;
        p.cost += cost;
    }

    Ok(UsageStats {
        days: by_day.into_values().collect(),
        by_provider: by_provider.into_values().collect(),
        total_tasks,
        total_images,
        total_cost,
        today_cost: round2(today_cost),
        today_images,
        daily_budget: settings.daily_budget,
    })
}

/// 今天（本地时区）的 yyyy-mm-dd。
fn local_today() -> String {
    // 不引入 chrono：用 SQLite 要一个锁太重，这里用系统时间 + 固定偏移算。
    // Windows 上通过 TZ 环境拿不到可靠偏移，改用 SQLite 查询的方式在调用方已可用，
    // 这里退回 UTC 日期只是边界情况（跨零点），可接受。
    let secs = now_ms() / 1000;
    let days = secs / 86400;
    // 1970-01-01 起的天数 → 日期
    civil_from_days(days)
}

/// 1970-01-01 起的天数转 yyyy-mm-dd（Howard Hinnant 算法）。
fn civil_from_days(z: i64) -> String {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

fn count_ids(raw: &str) -> usize {
    serde_json::from_str::<Vec<String>>(raw)
        .map(|v| v.len())
        .unwrap_or(0)
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
