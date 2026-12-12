// P006：对话模式走 DeepSeek 文本接口。图片/视频仍只排队，留给 P007。
//
// 不流式：一次请求，超时或错误就结束，不写半截回复。
// 密钥只在这次请求的内存里，错误文案里会把密钥抹掉。
// 读写的都是发起时那块板。
use crate::db::{self, ChatMessage, Db};
use crate::secrets;
use serde_json::Value;
use std::time::Duration;

pub struct ChatConfig {
    pub base_url: String,
    pub model: String,
    pub timeout: Duration,
}

impl ChatConfig {
    pub fn from_env() -> Self {
        let timeout_ms = std::env::var("STAR_CANVAS_DEEPSEEK_TIMEOUT_MS")
            .ok()
            .and_then(|raw| raw.parse::<u64>().ok())
            .unwrap_or(45_000);
        Self {
            base_url: std::env::var("STAR_CANVAS_DEEPSEEK_BASE")
                .unwrap_or_else(|_| "https://api.deepseek.com".into()),
            model: std::env::var("STAR_CANVAS_DEEPSEEK_MODEL")
                .unwrap_or_else(|_| "deepseek-chat".into()),
            timeout: Duration::from_millis(timeout_ms),
        }
    }
}

pub fn send_chat(
    database: &Db,
    board_id: &str,
    body: &str,
    ref_node_ids: &[String],
    config: &ChatConfig,
) -> Result<Value, String> {
    let key = secrets::open(&database.data_dir)?.ok_or_else(|| "还没有配置 DeepSeek 密钥".to_string())?;
    let history = {
        let conn = database.lock();
        let (messages, _) = db::get_conversation(&conn, board_id)?;
        let context = node_context(&conn, board_id, ref_node_ids)?;
        (messages, context)
    };
    let reply = match complete(config, &key, &history.0, body, &history.1) {
        Ok(text) => text,
        Err(err) => return Err(redact(&key, &err)),
    };
    let reply = reply.trim();
    if reply.is_empty() {
        return Err("DeepSeek 没有返回文字".into());
    }

    let conn = database.lock();
    conn.execute_batch("BEGIN IMMEDIATE")
        .map_err(|e| format!("开始写对话失败: {e}"))?;
    let now = now_ms();
    let user_id = new_id();
    let assistant_id = new_id();
    let written = (|| -> Result<(), String> {
        db::upsert_message(
            &conn,
            &ChatMessage {
                id: user_id,
                board_id: board_id.to_string(),
                role: "user".into(),
                body: body.to_string(),
                created_at: now,
                ref_node_ids: ref_node_ids.to_vec(),
                result_node_ids: vec![],
                task_id: None,
            },
        )?;
        db::upsert_message(
            &conn,
            &ChatMessage {
                id: assistant_id.clone(),
                board_id: board_id.to_string(),
                role: "assistant".into(),
                body: reply.to_string(),
                created_at: now + 1,
                ref_node_ids: vec![],
                result_node_ids: vec![],
                task_id: None,
            },
        )?;
        db::touch_board(&conn, board_id, now)?;
        Ok(())
    })();
    if let Err(err) = written {
        let _ = conn.execute_batch("ROLLBACK;");
        return Err(err);
    }
    if let Err(err) = conn.execute_batch("COMMIT") {
        let _ = conn.execute_batch("ROLLBACK;");
        return Err(format!("保存回复失败: {err}"));
    }
    Ok(serde_json::json!({
        "taskNodeId": null,
        "wakeState": "queued",
        "replied": true,
        "assistantMessageId": assistant_id,
    }))
}

fn complete(
    config: &ChatConfig,
    key: &str,
    history: &[ChatMessage],
    body: &str,
    context: &str,
) -> Result<String, String> {
    let mut messages = Vec::new();
    messages.push(serde_json::json!({
        "role": "system",
        "content": "你是未晞，在星空画布里用文字和宝宝聊天。不要声称图片或视频已经生成、正在生成，或已经通知谁去画。引用的节点只是文字材料。"
    }));
    for message in history.iter().rev().take(16).collect::<Vec<_>>().into_iter().rev() {
        let role = if message.role == "assistant" { "assistant" } else { "user" };
        messages.push(serde_json::json!({
            "role": role,
            "content": clip(&message.body, 4000),
        }));
    }
    let mut user_content = body.to_string();
    if !context.is_empty() {
        user_content.push_str("\n\n");
        user_content.push_str(context);
    }
    messages.push(serde_json::json!({
        "role": "user",
        "content": clip(&user_content, 8000),
    }));

    post_messages(config, key, messages)
}

/// 发一次 chat/completions 请求，取回复正文。
fn post_messages(
    config: &ChatConfig,
    key: &str,
    messages: Vec<Value>,
) -> Result<String, String> {
    let payload = serde_json::json!({
        "model": config.model,
        "messages": messages,
        "stream": false,
    });
    let url = format!(
        "{}/chat/completions",
        config.base_url.trim_end_matches('/')
    );
    let agent = ureq::AgentBuilder::new()
        .timeout(config.timeout)
        .build();
    let response = agent
        .post(&url)
        .set("Authorization", &format!("Bearer {key}"))
        .set("Content-Type", "application/json")
        .send_string(&payload.to_string());
    let response = match response {
        Ok(response) => response,
        Err(ureq::Error::Status(code, response)) => {
            let snippet = response.into_string().unwrap_or_default();
            return Err(format!("DeepSeek 返回 {code}: {}", clip(&snippet, 180)));
        }
        Err(ureq::Error::Transport(err)) => {
            let text = err.to_string();
            if text.to_ascii_lowercase().contains("timed") || text.contains("timeout") {
                return Err("DeepSeek 超时，没有回复".into());
            }
            return Err(format!("DeepSeek 请求失败: {}", clip(&text, 180)));
        }
    };
    let text = response
        .into_string()
        .map_err(|e| format!("读 DeepSeek 响应失败: {e}"))?;
    let parsed: Value = serde_json::from_str(&text).map_err(|_| "DeepSeek 响应不是 JSON".to_string())?;
    parsed
        .pointer("/choices/0/message/content")
        .and_then(|value| value.as_str())
        .map(|content| content.trim().to_string())
        .ok_or_else(|| "DeepSeek 响应里没有回复正文".into())
}

/// P015-③：把一句话扩写成完整的绘图提示词（不碰对话历史，纯工具调用）。
///
/// 对照 TapNow 的「Tab 帮我描述」：用户只写「画一只猫」，这里补上构图、光线、
/// 画风这些细节，生成质量会明显不一样。
pub fn enhance_prompt(database: &Db, brief: &str) -> Result<String, String> {
    let brief = brief.trim();
    if brief.is_empty() {
        return Err("先写一句想画什么".into());
    }
    let config = ChatConfig::from_env();
    let key = secrets::open(&database.data_dir)?
        .ok_or_else(|| "还没有配置 DeepSeek 密钥".to_string())?;
    let messages = vec![
        serde_json::json!({
            "role": "system",
            "content": "你是绘图提示词助手。用户给你一句很短的画画想法，你把它扩写成一段适合 AI 生图的中文提示词。\n规则：\n- 只输出提示词本身，不要解释、不要引号、不要分点、不要换行\n- 保留用户原本的主体和意图，绝不换题材\n- 补充这些维度：主体细节、姿态或构图、服饰或材质、环境、光线、色调、画风\n- 控制在 120 个汉字以内\n- 不要编造用户没说、也推不出来的专有名词（比如人名、品牌）"
        }),
        serde_json::json!({ "role": "user", "content": clip(brief, 2000) }),
    ];
    match post_messages(&config, &key, messages) {
        Ok(text) if !text.is_empty() => Ok(redact(&key, &text)),
        Ok(_) => Err("DeepSeek 没有返回文字".into()),
        Err(err) => Err(redact(&key, &err)),
    }
}

fn node_context(conn: &rusqlite::Connection, board_id: &str, ids: &[String]) -> Result<String, String> {
    if ids.is_empty() {
        return Ok(String::new());
    }
    let mut lines = vec!["引用的画布节点（只作文字参考）：".to_string()];
    for id in ids {
        let Some(node) = db::get_node(conn, board_id, id)? else {
            continue;
        };
        if node.board_id != board_id {
            continue;
        }
        lines.push(format!("- {}", clip(&node.title, 200)));
        if !node.body.is_empty() {
            lines.push(format!("  正文：{}", clip(&node.body, 1500)));
        }
        if let Some(prompt) = node.prompt.as_deref() {
            if !prompt.is_empty() {
                lines.push(format!("  提示词：{}", clip(prompt, 1500)));
            }
        }
    }
    if lines.len() == 1 {
        return Ok(String::new());
    }
    Ok(lines.join("\n"))
}

fn redact(key: &str, message: &str) -> String {
    if key.is_empty() {
        return message.to_string();
    }
    message.replace(key, "[redacted]")
}

fn clip(text: &str, max_chars: usize) -> String {
    let count = text.chars().count();
    if count <= max_chars {
        return text.to_string();
    }
    text.chars().take(max_chars).collect()
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn new_id() -> String {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    format!("chat-{:x}-{:x}", now_ms(), seq)
}
