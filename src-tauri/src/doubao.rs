// P007B：豆包（火山方舟 Ark）生图通道。
//
// ⚠️ 重要：这段代码**没有用真实 Key 实测过**。火山方舟的文档站点正文是 JS 渲染，
// 抓不到接口细节，所以按 Ark 的 OpenAI 兼容通用格式实现：
//   POST {base}/images/generations
//   Authorization: Bearer <ARK_API_KEY>
//   { model, prompt, size, response_format: "b64_json" | "url", image? }
//
// 拿到真实 Key 后要核对三处：
//   1. 模型 ID（不同账号开通的型号不一样，用 STAR_CANVAS_ARK_MODEL 覆盖）
//   2. 参考图参数名（`image`）是否接受 base64 data URI
//   3. 响应结构（`data[].b64_json` 还是 `data[].url`）
// 任何一处不符，改本文件的 `build_request` / `parse_response` 即可，其余不动。
use crate::secrets;
use base64::Engine as _;
use serde_json::{json, Value};
use std::time::Duration;

pub struct DoubaoConfig {
    pub base_url: String,
    pub model: String,
    pub timeout: Duration,
}

impl DoubaoConfig {
    pub fn from_env() -> Self {
        Self {
            base_url: std::env::var("STAR_CANVAS_ARK_BASE")
                .unwrap_or_else(|_| "https://ark.cn-beijing.volces.com/api/v3".into())
                .trim_end_matches('/')
                .to_string(),
            // 账号实际开通的是 flash（2026-12-12 探得：5-5 / 5-0-pro 均 ModelNotOpen）。
            // 账号开通的模型可能变，用环境变量覆盖。
            model: std::env::var("STAR_CANVAS_ARK_MODEL")
                .unwrap_or_else(|_| "doubao-seedream-5-0-flash-260915".into()),
            timeout: Duration::from_secs(180),
        }
    }
}

pub struct DoubaoRequest {
    pub prompt: String,
    pub ratio: String,
    /// 参考图原始字节。官方 `image` 参数接受 `string | string[]`，
    /// 所以这里可以给多张（Seedream 5.0 系列标称 2–10 张，4.0 是 2–14）。
    pub ref_images: Vec<(String, Vec<u8>)>,
    /// 一次想要几张（组图）。1 = 单张，走普通同步生图。
    pub count: i64,
}

pub struct DoubaoImage {
    pub bytes: Vec<u8>,
    pub mime: String,
}

/// 比例 → Ark 的 size 字符串。
pub fn size_for_ratio(ratio: &str) -> String {
    match ratio {
        "3:4" => "896x1152",
        "4:3" => "1152x896",
        "9:16" => "768x1360",
        "16:9" => "1360x768",
        "21:9" => "1536x656",
        _ => "1024x1024",
    }
    .to_string()
}

/// 生成一张图。
pub fn generate(data_dir: &std::path::Path, config: &DoubaoConfig, req: &DoubaoRequest) -> Result<Vec<DoubaoImage>, String> {
    let key = secrets::open_ark(data_dir)?
        .ok_or_else(|| "还没有配置豆包（火山方舟）密钥".to_string())?;

    let mut body = json!({
        "model": config.model,
        "prompt": req.prompt,
        "size": size_for_ratio(&req.ratio),
        // 先要 base64，省一次下载；服务端不支持时再退 url
        "response_format": "b64_json",
        "watermark": false,
    });

    // 参考图：官方 `image` 参数接受 string | string[] ——
    // 单张给字符串，多张给数组。这是 P013 之后对着官方文档改的：
    // 之前只取 `ref_images.first()`，等于白白浪费了模型的参考图能力。
    // 官方的档位（见 docs/P013 之后的记录）：5.0 pro/flash 多图生图 2–10 张，4.0 是 2–14。
    // 取保守上限 10，多的截掉（截掉时在 stderr 说一声，不假装全用上了）。
    const MAX_REFS: usize = 10;
    let mut refs: Vec<Value> = Vec::new();
    for (_, bytes) in req.ref_images.iter().take(MAX_REFS) {
        let b64 = base64::engine::general_purpose::STANDARD.encode(bytes);
        refs.push(json!(format!("data:image/png;base64,{b64}")));
    }
    if req.ref_images.len() > MAX_REFS {
        eprintln!(
            "[doubao] 参考图 {} 张，只送前 {MAX_REFS} 张（模型上限）",
            req.ref_images.len()
        );
    }
    match refs.len() {
        0 => {}
        1 => body["image"] = refs[0].clone(),
        _ => body["image"] = json!(refs),
    }

    // 组图（一次生成一组内容关联的图）。默认**关闭**：
    // `sequential_image_generation` 不是每个模型/账号都接受，贸然开会把整单打成 400。
    // 实测通过后用 STAR_CANVAS_ARK_SEQUENTIAL=1 打开。
    let sequential_on = std::env::var("STAR_CANVAS_ARK_SEQUENTIAL")
        .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
        .unwrap_or(false);
    if sequential_on && req.count > 1 {
        body["sequential_image_generation"] = json!("auto");
        body["sequential_image_generation_options"] =
            json!({ "max_images": req.count.clamp(2, 14) });
    }

    let url = format!("{}/images/generations", config.base_url);
    let agent = ureq::AgentBuilder::new().timeout(config.timeout).build();
    let response = agent
        .post(&url)
        .set("Authorization", &format!("Bearer {key}"))
        .set("Content-Type", "application/json")
        .send_string(&body.to_string());

    let response = match response {
        Ok(r) => r,
        Err(ureq::Error::Status(code, resp)) => {
            let snippet = resp.into_string().unwrap_or_default();
            return Err(describe_error(code, &snippet));
        }
        Err(ureq::Error::Transport(err)) => {
            let text = err.to_string();
            if text.to_ascii_lowercase().contains("timed") || text.contains("timeout") {
                return Err("豆包生图超时".into());
            }
            return Err(format!("豆包请求失败: {}", clip(&text, 200)));
        }
    };

    let text = response
        .into_string()
        .map_err(|e| format!("读豆包响应失败: {e}"))?;
    let parsed: Value =
        serde_json::from_str(&text).map_err(|_| format!("豆包响应不是 JSON: {}", clip(&text, 200)))?;

    // 有些错误是 HTTP 200 但带 error 字段
    if let Some(err) = parsed.get("error") {
        let msg = err
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("未知错误");
        return Err(format!("豆包返回错误: {msg}"));
    }

    let mut out = Vec::new();
    if let Some(items) = parsed.get("data").and_then(|v| v.as_array()) {
        for item in items {
            if let Some(b64) = item.get("b64_json").and_then(|v| v.as_str()) {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(b64)
                    .map_err(|e| format!("豆包图片 base64 解码失败: {e}"))?;
                // 实测 Seedream 返回的是 JPEG（b64_json 里没有格式字段），
                // 按字节嗅探，别写死 png
                let mime = crate::media::sniff_image_mime(&bytes).to_string();
                out.push(DoubaoImage { bytes, mime });
            } else if let Some(raw_url) = item.get("url").and_then(|v| v.as_str()) {
                // 服务端只给了 URL：再下载一次
                let bytes = download(&agent, raw_url)?;
                let mime = crate::media::sniff_image_mime(&bytes).to_string();
                out.push(DoubaoImage { bytes, mime });
            }
        }
    }

    if out.is_empty() {
        return Err(format!("豆包没有返回图片: {}", clip(&text, 240)));
    }
    Ok(out)
}

fn download(agent: &ureq::Agent, url: &str) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let response = agent.get(url).call().map_err(|e| format!("下载豆包结果失败: {e}"))?;
    let mut bytes = Vec::new();
    response
        .into_reader()
        .read_to_end(&mut bytes)
        .map_err(|e| format!("读豆包结果失败: {e}"))?;
    if bytes.is_empty() {
        return Err("豆包结果图是空的".into());
    }
    Ok(bytes)
}

/// 把常见 HTTP 错误翻成能看懂的话（原文仍然保留）。
fn describe_error(code: u16, body: &str) -> String {
    let hint = match code {
        401 => "（API Key 无效或没配置）",
        403 => "（没有该模型的权限，或未开通）",
        429 => "（限流或余额不足）",
        400 => "（请求参数不被接受，可能模型 ID 或参考图格式不对）",
        _ => "",
    };
    format!("豆包返回 {code}{hint}: {}", clip(body, 300))
}

fn clip(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    text.chars().take(max_chars).collect()
}
