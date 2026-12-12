// P014：豆包客户端生图通道（CDP 驱动本机的豆包电脑版）。
//
// 为什么要这条通道：帝君的会员权益与免费额度在**客户端**上，API 那条（doubao.rs）
// 是按量计费。所以让应用直接驱动客户端出图，等于白嫖已有权益。
//
// 做法（2026-12-12 实测跑通的那套）：
//   1. 客户端必须带 --remote-debugging-port=<port> 启动（实测它不拦这个参数）
//   2. 连它的 DevTools 协议，找到 doubao-chat/chat 那个页面
//   3. 往 ProseMirror 富文本输入框里写提示词（Input.insertText，走真实输入事件）
//   4. 参考图用 Input.dispatchDragEvent 拖进输入框（大图要先压缩，实测 2.3MB 拖不进去）
//   5. 点 [aria-label="发送"]
//   6. 轮询 DOM，等出现新的 rc_gen_image 图片；拿到 CDN URL
//   7. 直接用 ureq 下载 URL（带签名，不需要额外鉴权）
//
// 已知代价：客户端得开着；它一更新 DOM 变了这条就可能断；自动化操作客户端的合规性
// 由使用者自己判断（代码里不隐藏这一点）。
use crate::media;
use base64::Engine as _;
use serde_json::{json, Value};
use std::io::Read;
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// 默认调试端口。和常见的 9222 错开，免得和别的 Electron 应用撞。
pub const DEFAULT_CDP_PORT: u16 = 9333;

/// 客户端常见安装位置（找不到就让用户配环境变量）。
const CANDIDATE_EXES: &[&str] = &[
    r"D:\LenovoSoftstore\Install\doubao\app\Doubao.exe",
    r"C:\Program Files\Doubao\Doubao.exe",
    r"C:\Program Files (x86)\Doubao\Doubao.exe",
];

pub struct DoubaoAppConfig {
    pub port: u16,
    pub exe: Option<PathBuf>,
    /// 一次生成最多等多久（实测 36–80 秒）
    pub timeout: Duration,
    /// 参考图压缩后的上限（字节）。实测 2.3MB 拖不进去，压到 500KB 以内稳
    pub max_upload_bytes: usize,
}

impl DoubaoAppConfig {
    pub fn from_env() -> Self {
        let port = std::env::var("STAR_CANVAS_DOUBAO_PORT")
            .ok()
            .and_then(|v| v.parse::<u16>().ok())
            .unwrap_or(DEFAULT_CDP_PORT);
        let exe = std::env::var("STAR_CANVAS_DOUBAO_EXE")
            .ok()
            .map(PathBuf::from)
            .or_else(|| {
                CANDIDATE_EXES
                    .iter()
                    .map(PathBuf::from)
                    .find(|p| p.exists())
            });
        let timeout_secs = std::env::var("STAR_CANVAS_DOUBAO_TIMEOUT")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(180);
        Self {
            port,
            exe,
            timeout: Duration::from_secs(timeout_secs),
            max_upload_bytes: 500 * 1024,
        }
    }
}

pub struct DoubaoAppRequest {
    pub prompt: String,
    /// 参考图字节（会被压缩后再拖进去）
    pub ref_images: Vec<(String, Vec<u8>)>,
}

pub struct DoubaoAppImage {
    pub bytes: Vec<u8>,
    pub mime: String,
}

// --- 最小 CDP 客户端 --------------------------------------------------------

struct Cdp {
    socket: tungstenite::WebSocket<TcpStream>,
    next_id: u64,
}

impl Cdp {
    /// 连上豆包客户端的 chat 页面。
    fn connect(port: u16) -> Result<Self, String> {
        let json_url = format!("http://127.0.0.1:{port}/json");
        let body = ureq::get(&json_url)
            .timeout(Duration::from_secs(5))
            .call()
            .map_err(|e| format!("读不到豆包的调试页面列表（{json_url}）: {e}"))?
            .into_string()
            .map_err(|e| format!("读调试页面列表失败: {e}"))?;
        let pages: Value =
            serde_json::from_str(&body).map_err(|e| format!("调试页面列表不是 JSON: {e}"))?;
        let page = pages
            .as_array()
            .and_then(|list| {
                list.iter()
                    .find(|p| {
                        p.get("url")
                            .and_then(|u| u.as_str())
                            .map(|u| u.contains("doubao-chat/chat"))
                            .unwrap_or(false)
                    })
                    // 退一步：任何 page 类型的都行
                    .or_else(|| {
                        list.iter().find(|p| {
                            p.get("type").and_then(|t| t.as_str()) == Some("page")
                                && p.get("webSocketDebuggerUrl").is_some()
                        })
                    })
            })
            .ok_or_else(|| "没找到豆包的聊天页面（客户端可能还没打开到主界面）".to_string())?;
        let ws_url = page
            .get("webSocketDebuggerUrl")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "聊天页面没有 webSocketDebuggerUrl".to_string())?
            .to_string();

        let addr = ("127.0.0.1", port)
            .to_socket_addrs()
            .map_err(|e| format!("解析调试端口失败: {e}"))?
            .next()
            .ok_or_else(|| "调试端口不可用".to_string())?;
        let stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5))
            .map_err(|e| format!("连豆包调试端口失败: {e}"))?;
        let read_timeout = Duration::from_secs(30);
        stream
            .set_read_timeout(Some(read_timeout))
            .map_err(|e| format!("设置读超时失败: {e}"))?;
        stream
            .set_write_timeout(Some(Duration::from_secs(10)))
            .map_err(|e| format!("设置写超时失败: {e}"))?;

        let (socket, _resp) = tungstenite::client(ws_url.as_str(), stream)
            .map_err(|e| format!("建立 CDP 连接失败: {e}"))?;
        Ok(Self { socket, next_id: 1 })
    }

    /// 发一条 CDP 命令，等它自己的响应（事件一律丢掉）。
    fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let payload = json!({ "id": id, "method": method, "params": params }).to_string();
        self.socket
            .send(tungstenite::Message::text(payload))
            .map_err(|e| format!("发 CDP 命令失败: {e}"))?;
        loop {
            let msg = self
                .socket
                .read()
                .map_err(|e| format!("读 CDP 响应失败: {e}"))?;
            let text = match msg {
                tungstenite::Message::Text(t) => t.to_string(),
                tungstenite::Message::Binary(_) => continue,
                tungstenite::Message::Close(_) => return Err("CDP 连接被关闭".into()),
                _ => continue,
            };
            let value: Value = match serde_json::from_str(&text) {
                Ok(v) => v,
                Err(_) => continue,
            };
            // 只认自己那条的响应
            if value.get("id").and_then(|v| v.as_u64()) != Some(id) {
                continue;
            }
            if let Some(err) = value.get("error") {
                return Err(format!("CDP 报错: {}", err));
            }
            return Ok(value.get("result").cloned().unwrap_or(Value::Null));
        }
    }

    /// 在页面里跑一段表达式，拿返回值（by value）。
    fn eval(&mut self, expression: &str) -> Result<Value, String> {
        let result = self.call(
            "Runtime.evaluate",
            json!({ "expression": expression, "returnByValue": true, "awaitPromise": true }),
        )?;
        if let Some(exc) = result.get("exceptionDetails") {
            return Err(format!("页面里执行失败: {exc}"));
        }
        Ok(result.get("result").and_then(|r| r.get("value")).cloned().unwrap_or(Value::Null))
    }
}

// --- 端口 / 启动客户端 ------------------------------------------------------

fn port_open(port: u16) -> bool {
    let addr = match ("127.0.0.1", port).to_socket_addrs() {
        Ok(mut it) => match it.next() {
            Some(a) => a,
            None => return false,
        },
        Err(_) => return false,
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(600)).is_ok()
}

/// 客户端没开调试端口时，用带参数的命令把它拉起来。
fn ensure_running(config: &DoubaoAppConfig) -> Result<(), String> {
    if port_open(config.port) {
        return Ok(());
    }
    let exe = config.exe.as_ref().ok_or_else(|| {
        "没找到豆包客户端。请手动把它打开，或用 STAR_CANVAS_DOUBAO_EXE 指定 Doubao.exe 的路径"
            .to_string()
    })?;
    if !exe.exists() {
        return Err(format!("豆包客户端路径不存在: {}", exe.display()));
    }
    std::process::Command::new(exe)
        .arg(format!("--remote-debugging-port={}", config.port))
        .arg("--remote-allow-origins=*")
        .spawn()
        .map_err(|e| format!("启动豆包客户端失败: {e}"))?;

    // 等它把调试端口开起来
    for _ in 0..40 {
        std::thread::sleep(Duration::from_millis(500));
        if port_open(config.port) {
            return Ok(());
        }
    }
    Err(format!(
        "豆包客户端没能在端口 {} 上开调试口。可能是它已经在运行（单实例会吞掉启动参数）——\
         请先退出豆包，再点一次生成，我们会用带调试端口的方式把它拉起来",
        config.port
    ))
}

// --- 参考图压缩 -------------------------------------------------------------

/// 压到能拖进输入框的尺寸/体积。
///
/// 实测：2.3MB 的原图通过 CDP 拖放进不去，39KB 的能进去。
/// 所以上传前统一缩到最长边 1024、JPEG q85，并保证不超过 max_bytes。
fn compress_for_upload(bytes: &[u8], max_side: u32, max_bytes: usize) -> Result<Vec<u8>, String> {
    if bytes.len() <= max_bytes {
        // 已经够小：看一眼尺寸，超了还是要缩
        if let Ok(img) = image::load_from_memory(bytes) {
            if img.width() <= max_side && img.height() <= max_side {
                return Ok(bytes.to_vec());
            }
        }
    }
    let img = image::load_from_memory(bytes).map_err(|e| format!("参考图解码失败: {e}"))?;
    let mut side = max_side.max(256);
    loop {
        let scaled = if img.width() > side || img.height() > side {
            img.thumbnail(side, side)
        } else {
            img.clone()
        };
        let rgb = scaled.to_rgb8();
        let mut out = Vec::new();
        let mut cursor = std::io::Cursor::new(&mut out);
        let quality = 85u8;
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut cursor, quality);
        encoder
            .encode_image(&rgb)
            .map_err(|e| format!("参考图压缩失败: {e}"))?;
        if out.len() <= max_bytes || side <= 320 {
            return Ok(out);
        }
        side = (side * 3) / 4;
    }
}

// --- 页面脚本 ---------------------------------------------------------------

/// 记录发送前页面上的生成图 URL（之后用差集找新图）。
const SCRIPT_SNAPSHOT_IMGS: &str = r#"
JSON.stringify([...document.querySelectorAll('img')]
  .map((i) => String(i.src || ''))
  .filter((s) => s.includes('rc_gen_image') || s.includes('byteimg.com')))
"#;

/// 生成图判定（排除 UI 静态资源 / 头像 / 占位 svg）。
const SCRIPT_GEN_IMGS: &str = r#"
JSON.stringify([...document.querySelectorAll('img')]
  .map((i) => ({ src: String(i.src || ''), w: i.naturalWidth }))
  .filter((x) => x.w >= 300
    && !x.src.startsWith('chrome://')
    && !x.src.includes('/static/')
    && !x.src.includes('byteacctimg')
    && !x.src.startsWith('data:image/svg')))
"#;

const SCRIPT_FOCUS_EDITOR: &str = r#"
(() => {
  const ed = document.querySelector('div.tiptap.ProseMirror');
  if (!ed) return 'no-editor';
  ed.focus();
  const sel = window.getSelection();
  const range = document.createRange();
  range.selectNodeContents(ed);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
  return 'ok';
})()
"#;

const SCRIPT_SEND_BTN: &str = r#"
(() => {
  const btn = document.querySelector('[aria-label="发送"]');
  if (!btn) return null;
  const r = btn.getBoundingClientRect();
  return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
})()
"#;

const SCRIPT_EDITOR_BOX: &str = r#"
(() => {
  const ed = document.querySelector('div.tiptap.ProseMirror');
  if (!ed) return null;
  const r = ed.getBoundingClientRect();
  return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
})()
"#;

// --- 主流程 -----------------------------------------------------------------

/// 让豆包客户端生成一组图，返回图片字节。
pub fn generate(config: &DoubaoAppConfig, req: &DoubaoAppRequest) -> Result<Vec<DoubaoAppImage>, String> {
    ensure_running(config)?;
    let mut cdp = Cdp::connect(config.port)?;

    // 发送前快照，用来做差集
    let before_raw = cdp.eval(SCRIPT_SNAPSHOT_IMGS)?;
    let before: Vec<String> = before_raw
        .as_str()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();

    // 聚焦输入框
    let focused = cdp.eval(SCRIPT_FOCUS_EDITOR)?;
    if focused.as_str() != Some("ok") {
        return Err("找不到豆包的输入框（客户端界面可能变了）".into());
    }
    let box_pos = cdp.eval(SCRIPT_EDITOR_BOX)?;
    let (drop_x, drop_y) = match box_pos.as_array() {
        Some(a) if a.len() == 2 => (a[0].as_i64().unwrap_or(820), a[1].as_i64().unwrap_or(741)),
        _ => (820, 741),
    };

    // 参考图：压缩后用真实拖放事件塞进去
    for (idx, (name, bytes)) in req.ref_images.iter().enumerate().take(4) {
        let compressed = match compress_for_upload(bytes, 1024, config.max_upload_bytes) {
            Ok(b) => b,
            Err(err) => {
                eprintln!("[doubao-app] 参考图 {name} 压缩失败，跳过: {err}");
                continue;
            }
        };
        let b64 = base64::engine::general_purpose::STANDARD.encode(&compressed);
        let drag = json!({
            "items": [{ "mimeType": "image/jpeg", "data": b64, "base64": true, "title": format!("ref{}.jpg", idx + 1) }],
            "dragOperationsMask": 1
        });
        for ty in ["dragEnter", "dragOver", "drop"] {
            let _ = cdp.call(
                "Input.dispatchDragEvent",
                json!({ "type": ty, "x": drop_x, "y": drop_y, "data": drag }),
            );
            std::thread::sleep(Duration::from_millis(400));
        }
        std::thread::sleep(Duration::from_millis(1200));
    }

    // 写提示词（走真实输入事件，ProseMirror 才认）
    cdp.call("Input.insertText", json!({ "text": req.prompt }))
        .map_err(|e| format!("往豆包输入框写提示词失败: {e}"))?;
    std::thread::sleep(Duration::from_millis(800));

    // 点发送
    let btn = cdp.eval(SCRIPT_SEND_BTN)?;
    let (bx, by) = match btn.as_array() {
        Some(a) if a.len() == 2 => (a[0].as_i64().unwrap_or(0), a[1].as_i64().unwrap_or(0)),
        _ => return Err("找不到豆包的发送按钮（客户端界面可能变了）".into()),
    };
    for ty in ["mouseMoved", "mousePressed", "mouseReleased"] {
        let mut params = json!({ "type": ty, "x": bx, "y": by, "pointerType": "mouse" });
        if ty != "mouseMoved" {
            params["button"] = json!("left");
            params["clickCount"] = json!(1);
        }
        cdp.call("Input.dispatchMouseEvent", params)
            .map_err(|e| format!("点发送失败: {e}"))?;
        std::thread::sleep(Duration::from_millis(80));
    }

    // 等新图出现
    let deadline = Instant::now() + config.timeout;
    let found: Vec<String> = loop {
        if Instant::now() > deadline {
            return Err(format!(
                "等豆包出图超时（{} 秒）。客户端可能还在生成，或者这次它没走生图",
                config.timeout.as_secs()
            ));
        }
        std::thread::sleep(Duration::from_secs(3));
        let raw = match cdp.eval(SCRIPT_GEN_IMGS) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let imgs: Vec<Value> = raw
            .as_str()
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_default();
        let fresh: Vec<String> = imgs
            .iter()
            .filter_map(|i| i.get("src").and_then(|s| s.as_str()).map(str::to_string))
            .filter(|s| !before.contains(s))
            .collect();
        if !fresh.is_empty() {
            break fresh;
        }
    };

    // 下载
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(120))
        .build();
    let mut out = Vec::new();
    for url in &found {
        let response = agent
            .get(url)
            .call()
            .map_err(|e| format!("下载豆包结果图失败: {e}"))?;
        let mut bytes = Vec::new();
        response
            .into_reader()
            .read_to_end(&mut bytes)
            .map_err(|e| format!("读豆包结果图失败: {e}"))?;
        if bytes.is_empty() {
            continue;
        }
        let mime = media::sniff_image_mime(&bytes).to_string();
        out.push(DoubaoAppImage { bytes, mime });
    }
    if out.is_empty() {
        return Err("豆包出了图，但一张都没下载下来".into());
    }
    Ok(out)
}

/// 给命令层/前端用：客户端现在能不能用（端口开着 + 能找到聊天页）。
pub fn probe(config: &DoubaoAppConfig) -> Value {
    let running = port_open(config.port);
    let mut chat_page = false;
    if running {
        if let Ok(resp) = ureq::get(&format!("http://127.0.0.1:{}/json", config.port))
            .timeout(Duration::from_secs(3))
            .call()
        {
            if let Ok(body) = resp.into_string() {
                chat_page = body.contains("doubao-chat/chat");
            }
        }
    }
    json!({
        "port": config.port,
        "running": running,
        "chatPage": chat_page,
        "exe": config.exe.as_ref().map(|p| p.display().to_string()),
    })
}
