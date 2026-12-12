// P007：ComfyUI 本机生图通道。
//
// 与 chat.rs 一样用 ureq（同步，在 spawn_blocking 里跑）。
// 流程：system_stats 探活 → /upload/image 传参考图 → /prompt 提交 →
//       /history/{id} 轮询 → /view 取图。
//
// 工作流照搬 dsh-workflow-form 的两套 Krea 2 图（已实测在 ComfyUI 0.46.0 上可用）：
//   无参考图 → krea2-txt2img；有参考图 → krea2-style（LoadImage 吃上传后的文件名）。
//
// 参考图能力边界（P007 探针实测）：保住发色/瞳色/风格，保不住发型结构。
// 所以落节点后必须挂一致性清单，靠人工核。
use crate::media;
use serde_json::{json, Value};
use std::io::Read;
use std::time::{Duration, Instant};

pub struct ComfyConfig {
    pub base_url: String,
    pub timeout: Duration,
    pub poll_interval: Duration,
}

impl ComfyConfig {
    pub fn from_env() -> Self {
        let base_url = std::env::var("STAR_CANVAS_COMFY_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:8188".into());
        let timeout_ms = std::env::var("STAR_CANVAS_COMFY_TIMEOUT_MS")
            .ok()
            .and_then(|raw| raw.parse::<u64>().ok())
            // 参考图模式实测 132s，留足余量
            .unwrap_or(300_000);
        Self {
            base_url: base_url.trim_end_matches('/').to_string(),
            timeout: Duration::from_millis(timeout_ms),
            poll_interval: Duration::from_secs(3),
        }
    }
}

pub struct ComfyRequest {
    pub prompt: String,
    pub ratio: String,
    /// 参考图原始字节，按顺序使用（当前工作流只吃第一张）
    pub ref_images: Vec<(String, Vec<u8>)>, // (filename, bytes)
    pub seed: i64,
}

pub struct GeneratedImage {
    pub bytes: Vec<u8>,
    pub mime: String,
    pub filename: String,
}

/// 比例 → 尺寸。Krea 2 是 ~100 万像素量级的模型，非 1:1 也保持这个量级。
pub fn size_for_ratio(ratio: &str) -> (i64, i64) {
    match ratio {
        "3:4" => (896, 1152),
        "4:3" => (1152, 896),
        "9:16" => (768, 1360),
        "16:9" => (1360, 768),
        "21:9" => (1536, 656),
        _ => (1024, 1024),
    }
}

fn agent(config: &ComfyConfig) -> ureq::Agent {
    ureq::AgentBuilder::new().timeout(config.timeout).build()
}

fn url(config: &ComfyConfig, path: &str) -> String {
    format!("{}{}", config.base_url, path)
}

/// ComfyUI 是否在线。不在线时调用方要给出「ComfyUI 没在运行」这种能看懂的错误。
pub fn is_online(config: &ComfyConfig) -> bool {
    let short = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(3))
        .build();
    short
        .get(&url(config, "/system_stats"))
        .call()
        .map(|r| r.status() == 200)
        .unwrap_or(false)
}

/// multipart 上传参考图，返回 ComfyUI input 目录里的文件名。
fn upload_image(config: &ComfyConfig, filename: &str, bytes: &[u8]) -> Result<String, String> {
    let boundary = "----star-canvas-boundary-7f3a";
    let mut body: Vec<u8> = Vec::new();
    body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
    body.extend_from_slice(
        format!(
            "Content-Disposition: form-data; name=\"image\"; filename=\"{filename}\"\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(b"Content-Type: application/octet-stream\r\n\r\n");
    body.extend_from_slice(bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());

    let response = agent(config)
        .post(&url(config, "/upload/image"))
        .set(
            "Content-Type",
            &format!("multipart/form-data; boundary={boundary}"),
        )
        .send_bytes(&body)
        .map_err(|err| match err {
            ureq::Error::Status(code, resp) => {
                let snippet = resp.into_string().unwrap_or_default();
                format!("上传参考图失败 {code}: {}", clip(&snippet, 180))
            }
            ureq::Error::Transport(t) => format!("上传参考图失败: {}", clip(&t.to_string(), 180)),
        })?;

    let text = response
        .into_string()
        .map_err(|e| format!("读上传响应失败: {e}"))?;
    let parsed: Value =
        serde_json::from_str(&text).map_err(|_| "ComfyUI 上传响应不是 JSON".to_string())?;
    parsed
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "ComfyUI 上传响应里没有文件名".into())
}

/// 无参考图的文生图工作流。
fn txt2img_workflow(prompt: &str, width: i64, height: i64, seed: i64) -> Value {
    json!({
        "1": {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": "krea2_turbo-Q2_K.gguf"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen3vl_4b_fp8_scaled.safetensors", "type": "krea2"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "qwen_image_vae.safetensors"}},
        "4": {"class_type": "CLIPTextEncode", "inputs": {"text": prompt, "clip": ["2", 0]}},
        "5": {"class_type": "CLIPTextEncode", "inputs": {"text": "", "clip": ["2", 0]}},
        "6": {"class_type": "EmptyLatentImage", "inputs": {"width": width, "height": height, "batch_size": 1}},
        "7": {"class_type": "ModelSamplingFlux", "inputs": {"model": ["1", 0], "max_shift": 1.15, "base_shift": 0.5, "width": width, "height": height}},
        "8": {"class_type": "KSampler", "inputs": {
            "model": ["7", 0], "positive": ["4", 0], "negative": ["5", 0], "latent_image": ["6", 0],
            "seed": seed, "steps": 8, "cfg": 1, "sampler_name": "euler", "scheduler": "simple", "denoise": 1
        }},
        "9": {"class_type": "VAEDecode", "inputs": {"samples": ["8", 0], "vae": ["3", 0]}},
        "10": {"class_type": "SaveImage", "inputs": {"images": ["9", 0], "filename_prefix": "star_canvas"}}
    })
}

/// 带参考图的风格参考工作流（只吃一张图：image1）。
fn style_workflow(prompt: &str, ref_name: &str, width: i64, height: i64, seed: i64) -> Value {
    json!({
        "1": {"class_type": "UnetLoaderGGUF", "inputs": {"unet_name": "krea2_turbo-Q2_K.gguf"}},
        "2": {"class_type": "CLIPLoader", "inputs": {"clip_name": "qwen3vl_4b_fp8_scaled.safetensors", "type": "krea2"}},
        "3": {"class_type": "VAELoader", "inputs": {"vae_name": "qwen_image_vae.safetensors"}},
        "4": {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["1", 0], "lora_name": "krea2_style_reference.safetensors", "strength_model": 1}},
        "5": {"class_type": "ModelSamplingFlux", "inputs": {"model": ["4", 0], "max_shift": 1.15, "base_shift": 0.5, "width": width, "height": height}},
        "6": {"class_type": "LoadImage", "inputs": {"image": ref_name}},
        "7": {"class_type": "TextEncodeQwenImageEditPlus", "inputs": {"clip": ["2", 0], "vae": ["3", 0], "image1": ["6", 0], "prompt": prompt}},
        "8": {"class_type": "FluxKontextMultiReferenceLatentMethod", "inputs": {"conditioning": ["7", 0], "reference_latents_method": "index_timestep_zero"}},
        "9": {"class_type": "ConditioningZeroOut", "inputs": {"conditioning": ["7", 0]}},
        "10": {"class_type": "CFGGuider", "inputs": {"model": ["5", 0], "positive": ["8", 0], "negative": ["9", 0], "cfg": 1}},
        "11": {"class_type": "KSamplerSelect", "inputs": {"sampler_name": "euler"}},
        "12": {"class_type": "BasicScheduler", "inputs": {"model": ["5", 0], "scheduler": "simple", "steps": 8, "denoise": 1}},
        "13": {"class_type": "EmptyLatentImage", "inputs": {"width": width, "height": height, "batch_size": 1}},
        "14": {"class_type": "RandomNoise", "inputs": {"noise_seed": seed}},
        "15": {"class_type": "SamplerCustomAdvanced", "inputs": {"noise": ["14", 0], "guider": ["10", 0], "sampler": ["11", 0], "sigmas": ["12", 0], "latent_image": ["13", 0]}},
        "16": {"class_type": "VAEDecode", "inputs": {"samples": ["15", 0], "vae": ["3", 0]}},
        "17": {"class_type": "SaveImage", "inputs": {"images": ["16", 0], "filename_prefix": "star_canvas_ref"}}
    })
}

/// 提交工作流，返回 prompt_id。
fn submit(config: &ComfyConfig, workflow: &Value) -> Result<String, String> {
    let payload = json!({ "prompt": workflow, "client_id": "star-canvas" });
    let response = agent(config)
        .post(&url(config, "/prompt"))
        .set("Content-Type", "application/json")
        .send_string(&payload.to_string())
        .map_err(|err| match err {
            ureq::Error::Status(code, resp) => {
                let snippet = resp.into_string().unwrap_or_default();
                // ComfyUI 的节点校验错误都在这里，原文要给用户看
                format!("ComfyUI 拒绝任务 {code}: {}", clip(&snippet, 400))
            }
            ureq::Error::Transport(t) => format!("提交到 ComfyUI 失败: {}", clip(&t.to_string(), 180)),
        })?;
    let text = response
        .into_string()
        .map_err(|e| format!("读提交响应失败: {e}"))?;
    let parsed: Value =
        serde_json::from_str(&text).map_err(|_| "ComfyUI 提交响应不是 JSON".to_string())?;
    parsed
        .get("prompt_id")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| format!("ComfyUI 没有返回 prompt_id: {}", clip(&text, 200)))
}

/// 轮询到完成，返回 history 里该 prompt 的那一段。
fn wait_history(config: &ComfyConfig, prompt_id: &str) -> Result<Value, String> {
    let start = Instant::now();
    loop {
        if start.elapsed() > config.timeout {
            return Err(format!(
                "ComfyUI 超时（{} 秒）没有出图",
                config.timeout.as_secs()
            ));
        }
        std::thread::sleep(config.poll_interval);
        let path = format!("/history/{}", prompt_id);
        let response = match agent(config).get(&url(config, &path)).call() {
            Ok(r) => r,
            Err(ureq::Error::Transport(t)) => {
                // 轮询期间的瞬时错误不直接判死，等下一轮
                if start.elapsed() > config.timeout {
                    return Err(format!("连不上 ComfyUI: {}", clip(&t.to_string(), 180)));
                }
                continue;
            }
            Err(ureq::Error::Status(code, _)) => {
                return Err(format!("查 ComfyUI 历史失败 {code}"));
            }
        };
        let text = response
            .into_string()
            .map_err(|e| format!("读历史响应失败: {e}"))?;
        let parsed: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if let Some(entry) = parsed.get(prompt_id) {
            // status.completed 为 false 时还在跑
            let completed = entry
                .pointer("/status/completed")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if completed {
                return Ok(entry.clone());
            }
        }
    }
}

/// 从 history 条目里取出所有输出图并下载。
fn collect_images(config: &ComfyConfig, entry: &Value) -> Result<Vec<GeneratedImage>, String> {
    let mut out = Vec::new();
    let Some(outputs) = entry.get("outputs").and_then(|v| v.as_object()) else {
        return Err("ComfyUI 结果里没有 outputs".into());
    };
    for node_output in outputs.values() {
        let Some(images) = node_output.get("images").and_then(|v| v.as_array()) else {
            continue;
        };
        for image in images {
            let filename = image
                .get("filename")
                .and_then(|v| v.as_str())
                .unwrap_or_default();
            let subfolder = image.get("subfolder").and_then(|v| v.as_str()).unwrap_or("");
            let kind = image.get("type").and_then(|v| v.as_str()).unwrap_or("output");
            if filename.is_empty() {
                continue;
            }
            let view_path = format!(
                "/view?filename={}&subfolder={}&type={}",
                urlencode(filename),
                urlencode(subfolder),
                kind
            );
            let response = agent(config)
                .get(&url(config, &view_path))
                .call()
                .map_err(|e| format!("下载结果图 {filename} 失败: {e}"))?;
            let mut bytes = Vec::new();
            response
                .into_reader()
                .read_to_end(&mut bytes)
                .map_err(|e| format!("读结果图失败: {e}"))?;
            if bytes.is_empty() {
                return Err(format!("结果图 {filename} 是空的"));
            }
            out.push(GeneratedImage {
                // ComfyUI 的 SaveImage 一般输出 PNG，但工作流里换了节点就未必，
                // 按字节嗅探兜住
                mime: crate::media::sniff_image_mime(&bytes).to_string(),
                bytes,
                filename: filename.to_string(),
            });
        }
    }
    if out.is_empty() {
        return Err("ComfyUI 跑完了但没输出图片".into());
    }
    Ok(out)
}

fn urlencode(raw: &str) -> String {
    raw.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            b' ' => "%20".into(),
            other => format!("%{other:02X}"),
        })
        .collect()
}

/// 跑一次生成。参考图按顺序上传，当前工作流只用第一张。
pub fn generate(config: &ComfyConfig, req: &ComfyRequest) -> Result<Vec<GeneratedImage>, String> {
    if !is_online(config) {
        return Err("ComfyUI 没在运行（127.0.0.1:8188 连不上）".into());
    }
    let (width, height) = size_for_ratio(&req.ratio);

    // 参考图：依次上传，只有第一张进工作流
    let mut uploaded: Option<String> = None;
    for (filename, bytes) in &req.ref_images {
        let safe = safe_filename(filename);
        let remote = upload_image(config, &safe, bytes)?;
        if uploaded.is_none() {
            uploaded = Some(remote);
        }
    }

    let workflow = match uploaded.as_deref() {
        Some(ref_name) => style_workflow(&req.prompt, ref_name, width, height, req.seed),
        None => txt2img_workflow(&req.prompt, width, height, req.seed),
    };

    let prompt_id = submit(config, &workflow)?;
    let entry = wait_history(config, &prompt_id)?;
    collect_images(config, &entry)
}

/// 把外部文件名收敛成 ComfyUI 能接受的 ASCII 名字（避免中文/空格带来的转义问题）。
pub fn safe_filename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw);
    let stem: String = base
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' })
        .collect();
    if stem.is_empty() {
        "reference.png".into()
    } else {
        stem
    }
}

/// 让缩略图生成复用 media 的规则（供测试与调用方统一）。
pub fn thumb_max_dim() -> u32 {
    media::THUMB_MAX_DIM
}

fn clip(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    text.chars().take(max_chars).collect()
}
