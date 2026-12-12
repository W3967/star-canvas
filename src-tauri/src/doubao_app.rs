// P014：豆包客户端生图通道（CDP 驱动本机的豆包电脑版）。
//
// 为什么要这条通道：帝君的会员权益与免费额度在**客户端**上，API 那条（doubao.rs）
// 是按量计费。所以让应用直接驱动客户端出图，等于白嫖已有权益。
//
// 做法（实测跑通的那套）：
//   1. 客户端必须带 --remote-debugging-port=<port> 启动（实测它不拦这个参数）
//   2. 连它的 DevTools 协议，找到 doubao-chat/chat 那个页面
//   3. 往 ProseMirror 富文本输入框里写提示词（Input.insertText，走真实输入事件）
//   4. 参考图用 Input.dispatchDragEvent 拖进输入框（大图要先压缩，实测 2.3MB 拖不进去）
//   5. 点发送按钮
//   6. 轮询 DOM，等出现新的生成图；拿到 CDN URL
//   7. 直接用 ureq 下载 URL（带签名，不需要额外鉴权）
//
// 抗更新设计：所有页面选择器都是**候选列表 + 外置配置**（见 Selectors）。
// 客户端小改版时，改 <dataDir>/doubao-app.json 就行，不用重编译。
// 真大改版仍然会断 —— 这一点没有银弹，失败时会明确报"哪一步找不到了"。
//
// 已知代价：客户端得开着；生成期间键盘鼠标会被短暂接管；自动化操作客户端的合规性
// 由使用者自己判断（代码里不隐藏这一点）。
use crate::media;
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::Read;
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// 默认调试端口。和常见的 9222 错开，免得和别的 Electron 应用撞。
pub const DEFAULT_CDP_PORT: u16 = 9333;

/// 客户端常见安装位置（找不到就让用户配环境变量）。
const CANDIDATE_EXES: &[&str] = &[
    r"D:\LenovoSoftstore\Install\doubao\app\Doubao.exe",
    r"C:\Program Files\Doubao\Doubao.exe",
    r"C:\Program Files (x86)\Doubao\Doubao.exe",
];

/// 页面选择器（候选列表，按顺序找第一个命中的）。
///
/// 客户端更新时优先改 `<dataDir>/doubao-app.json`，格式：
/// ```json
/// { "editor": ["div.tiptap.ProseMirror"], "send_button": ["[aria-label=\"发送\"]"] }
/// ```
/// 只写要覆盖的字段即可，没写的用默认值。
#[derive(Debug, Clone, Deserialize)]
pub struct Selectors {
    /// 输入框（要能 focus + 接收 insertText）
    #[serde(default = "default_editor")]
    pub editor: Vec<String>,
    /// 发送按钮（要能拿到 bounding rect 去点）
    #[serde(default = "default_send_button")]
    pub send_button: Vec<String>,
    /// 生成结果的 URL 特征（命中任一即认为是生成图）
    #[serde(default = "default_gen_marks")]
    pub gen_image_marks: Vec<String>,
    /// 要排除的图片特征（UI 图标 / 头像 / 占位 svg）
    #[serde(default = "default_exclude_marks")]
    pub exclude_image_marks: Vec<String>,
}

fn default_editor() -> Vec<String> {
    vec![
        "div.tiptap.ProseMirror".into(),
        "[contenteditable=\"true\"][role=\"textbox\"]".into(),
        "[contenteditable=\"true\"]".into(),
        "textarea".into(),
    ]
}
fn default_send_button() -> Vec<String> {
    vec![
        "[aria-label=\"发送\"]".into(),
        "[aria-label*=\"发送\"]".into(),
        "[title*=\"发送\"]".into(),
    ]
}
fn default_gen_marks() -> Vec<String> {
    // 只认生成图的专有路径。
    // 早先还写了 "byteimg.com"（豆包通用 CDN），结果把页面上的 UI 图标
    // 当成生成结果下载了下来（实测抓到一张 320×320 的聊天气泡图标当"作品"）。
    vec!["rc_gen_image".into()]
}
fn default_exclude_marks() -> Vec<String> {
    vec![
        "chrome://".into(),
        "/static/".into(),
        "byteacctimg".into(),
        "data:image/svg".into(),
    ]
}

impl Default for Selectors {
    fn default() -> Self {
        Self {
            editor: default_editor(),
            send_button: default_send_button(),
            gen_image_marks: default_gen_marks(),
            exclude_image_marks: default_exclude_marks(),
        }
    }
}

impl Selectors {
    /// 读 `<dataDir>/doubao-app.json`（可选）；读坏/不存在就用默认值。
    pub fn load(data_dir: &Path) -> Self {
        let path = data_dir.join("doubao-app.json");
        let Ok(text) = std::fs::read_to_string(&path) else {
            return Self::default();
        };
        let defaults = Self::default();
        match serde_json::from_str::<Selectors>(&text) {
            Ok(mut s) => {
                if s.editor.is_empty() {
                    s.editor = defaults.editor;
                }
                if s.send_button.is_empty() {
                    s.send_button = defaults.send_button;
                }
                if s.gen_image_marks.is_empty() {
                    s.gen_image_marks = defaults.gen_image_marks;
                }
                if s.exclude_image_marks.is_empty() {
                    s.exclude_image_marks = defaults.exclude_image_marks;
                }
                s
            }
            Err(err) => {
                eprintln!("[doubao-app] doubao-app.json 解析失败，用默认选择器: {err}");
                defaults
            }
        }
    }
}

pub struct DoubaoAppConfig {
    pub port: u16,
    pub exe: Option<PathBuf>,
    /// 单张图最多等多久。默认 15 分钟 —— 客户端界面上能看到进度，不用急着判失败。
    pub timeout: Duration,
    /// 参考图压缩后的上限（字节）
    pub max_upload_bytes: usize,
    /// 数据目录（参考图要落成临时文件才能拖进去）
    pub data_dir: PathBuf,
    pub selectors: Selectors,
}

impl DoubaoAppConfig {
    pub fn from_env(data_dir: &Path) -> Self {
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
            .unwrap_or(900);
        Self {
            port,
            exe,
            timeout: Duration::from_secs(timeout_secs),
            max_upload_bytes: 500 * 1024,
            data_dir: data_dir.to_path_buf(),
            selectors: Selectors::load(data_dir),
        }
    }
}

pub struct DoubaoAppRequest {
    pub prompt: String,
    /// 参考图字节（会被压缩后再拖进去）
    pub ref_images: Vec<(String, Vec<u8>)>,
    /// 想要几张。客户端一次只出一张，所以这是**连续跑几次**，每张都算一次额度。
    pub count: i64,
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
        stream
            .set_read_timeout(Some(Duration::from_secs(30)))
            .map_err(|e| format!("设置读超时失败: {e}"))?;
        stream
            .set_write_timeout(Some(Duration::from_secs(10)))
            .map_err(|e| format!("设置写超时失败: {e}"))?;

        let (socket, _resp) = tungstenite::client(ws_url.as_str(), stream)
            .map_err(|e| format!("建立 CDP 连接失败: {e}"))?;
        Ok(Self { socket, next_id: 1 })
    }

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
            if value.get("id").and_then(|v| v.as_u64()) != Some(id) {
                continue;
            }
            if let Some(err) = value.get("error") {
                return Err(format!("CDP 报错: {}", err));
            }
            return Ok(value.get("result").cloned().unwrap_or(Value::Null));
        }
    }

    fn eval(&mut self, expression: &str) -> Result<Value, String> {
        let result = self.call(
            "Runtime.evaluate",
            json!({ "expression": expression, "returnByValue": true, "awaitPromise": true }),
        )?;
        if let Some(exc) = result.get("exceptionDetails") {
            return Err(format!("页面里执行失败: {exc}"));
        }
        Ok(result
            .get("result")
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null))
    }
}

// --- 由选择器生成的页面脚本 ------------------------------------------------

fn js_str_list(v: &[String]) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "[]".into())
}

/// focus 输入框，返回 "ok" 或 "no-editor"。
fn script_focus_editor(s: &Selectors) -> String {
    format!(
        r#"(() => {{
  const sels = {sels};
  for (const s of sels) {{
    let el = null;
    try {{ el = document.querySelector(s); }} catch (e) {{ continue; }}
    if (!el) continue;
    el.focus();
    const sel = window.getSelection();
    if (sel) {{
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    }}
    return 'ok';
  }}
  return 'no-editor';
}})()"#,
        sels = js_str_list(&s.editor)
    )
}

/// 输入框中心点（参考图拖放用）。
fn script_editor_box(s: &Selectors) -> String {
    format!(
        r#"(() => {{
  const sels = {sels};
  for (const s of sels) {{
    let el = null;
    try {{ el = document.querySelector(s); }} catch (e) {{ continue; }}
    if (!el) continue;
    const r = el.getBoundingClientRect();
    return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
  }}
  return null;
}})()"#,
        sels = js_str_list(&s.editor)
    )
}

/// 发送按钮中心点。
fn script_send_btn(s: &Selectors) -> String {
    format!(
        r#"(() => {{
  const sels = {sels};
  for (const s of sels) {{
    let el = null;
    try {{ el = document.querySelector(s); }} catch (e) {{ continue; }}
    if (!el) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
  }}
  return null;
}})()"#,
        sels = js_str_list(&s.send_button)
    )
}

/// 列出页面上的图片（按 URL 特征认定生成图，**不看加载状态** ——
/// 懒加载的 img 的 naturalWidth 是 0，早先按尺寸过滤会漏掉同批里的其他张）。
fn script_list_imgs(s: &Selectors) -> String {
    format!(
        r#"JSON.stringify(Array.from(document.querySelectorAll('img'))
  .map(function (i) {{ return {{ src: String(i.src || ''), w: i.naturalWidth }}; }})
  .filter(function (x) {{ return {marks}.some(function (m) {{ return x.src.indexOf(m) >= 0; }}); }}))"#,
        marks = js_str_list(&s.gen_image_marks)
    )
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
    // 必须把客户端的 stdout/stderr 丢掉：
    // 豆包是 Electron 应用，启动后会把大量内部 ERROR 打到 stderr，
    // 如果继承我们的管道，会把画布自己的日志整个淹掉（实测刷了几十万字节）。
    std::process::Command::new(exe)
        .arg(format!("--remote-debugging-port={}", config.port))
        .arg("--remote-allow-origins=*")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .stdin(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("启动豆包客户端失败: {e}"))?;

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

/// 压到能拖进输入框的尺寸/体积（实测 2.3MB 拖不进去、39KB 可以）。
fn compress_for_upload(bytes: &[u8], max_side: u32, max_bytes: usize) -> Result<Vec<u8>, String> {
    if bytes.len() <= max_bytes {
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
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut cursor, 85);
        encoder
            .encode_image(&rgb)
            .map_err(|e| format!("参考图压缩失败: {e}"))?;
        if out.len() <= max_bytes || side <= 320 {
            return Ok(out);
        }
        side = (side * 3) / 4;
    }
}

// --- 一次生成 ---------------------------------------------------------------

/// 输入框里已有几个附件（blob 缩略图）。用来做两件事：
/// 生成前判断有没有残留、拖放后确认真的进去了。
const SCRIPT_COUNT_BLOBS: &str =
    "(() => [...document.querySelectorAll('img')]\
       .filter((i) => String(i.src || '').startsWith('blob:')).length)()";

fn count_blobs(cdp: &mut Cdp) -> usize {
    cdp.eval(SCRIPT_COUNT_BLOBS)
        .ok()
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as usize
}

/// 从生成图 URL 里取出**稳定的图片 id**。
///
/// 为什么需要它：豆包返回的 CDN URL 带签名参数（`rcl`、`x-signature`、`x-expires`），
/// 页面重新加载后同一张图的 URL 会变，直接拿整串 URL 做差集会把**旧图当成新图**
/// 下载下来（实测踩过：提示词没发出去，却"成功"拿到一张几十分钟前的马克杯）。
/// 只比 `id` 这一段，签名怎么变都还是同一张。
fn gen_image_id(url: &str) -> String {
    match url.split("/rc_gen_image/").nth(1) {
        Some(rest) => rest
            .split(['~', '?'])
            .next()
            .unwrap_or(rest)
            .to_string(),
        None => url.to_string(),
    }
}

/// 等聊天界面真的渲染出来（输入框在 + 页面加载完）。
///
/// 只等"端口通了"是不够的：客户端刚启动、或者刚刷新时，端口早就开了但界面还在白屏，
/// 这时候去查输入框必然找不到。实测踩过 —— 客户端关着时发任务，3 秒就报"找不到输入框"。
fn wait_editor_ready(cdp: &mut Cdp, s: &Selectors, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(700));
        let state = cdp
            .eval("document.readyState")
            .ok()
            .and_then(|v| v.as_str().map(str::to_string))
            .unwrap_or_default();
        if state != "complete" {
            continue;
        }
        if cdp
            .eval(&script_editor_box(s))
            .map(|v| v.is_array())
            .unwrap_or(false)
        {
            return true;
        }
    }
    false
}

/// 发一次提示词，等出图，下载下来。
fn generate_once(
    cdp: &mut Cdp,
    config: &DoubaoAppConfig,
    prompt: &str,
    ref_images: &[(String, Vec<u8>)],
) -> Result<Vec<DoubaoAppImage>, String> {
    let s = &config.selectors;

    // 生成前把输入框清干净。
    // 上一次超时/失败时附件会留在输入框里，如果不处理，它们会被当成这次的参考图一起发出去
    // —— 生成的图跟着错，而且没人看得出为什么。
    let stale = count_blobs(cdp);
    if stale > 0 {
        eprintln!("[doubao-app] 输入框里有 {stale} 个残留附件，先刷新页面清掉");
        let _ = cdp.call("Page.enable", json!({}));
        let _ = cdp.call("Page.reload", json!({}));
        // 豆包是重应用，reload 之后要等它真的重新渲染出输入框再往下走。
        // 只按固定次数等会踩坑：早先等 20 秒就往下走，结果页面还没画好，
        // 直接报"找不到输入框"（自己把自己坑了一次）。
        if !wait_editor_ready(cdp, s, Duration::from_secs(60)) {
            return Err(
                "刷新豆包页面后 60 秒没能恢复输入框。\
                 请在豆包客户端里手动清掉输入框里的附件，再点一次生成"
                    .into(),
            );
        }
        // 刷新之后附件应该被清空了，再确认一次
        if count_blobs(cdp) > 0 {
            eprintln!("[doubao-app] 刷新后输入框里还有附件，继续（可能被带进这次生成）");
        }
    }

    let before_raw = cdp.eval(&script_list_imgs(s))?;
    let before: Vec<Value> = before_raw
        .as_str()
        .and_then(|t| serde_json::from_str(t).ok())
        .unwrap_or_default();
    // 用**稳定的图片 id** 做差集：URL 的签名参数每次加载都会变，
    // 整串比对会把同一张旧图当成新图（见 gen_image_id 的注释）。
    let before_ids: Vec<String> = before
        .iter()
        .filter_map(|i| i.get("src").and_then(|v| v.as_str()).map(gen_image_id))
        .collect();

    let focused = cdp.eval(&script_focus_editor(s))?;
    if focused.as_str() != Some("ok") {
        return Err(format!(
            "找不到豆包的输入框。候选选择器都没命中：{:?}。\
             客户端可能更新了 —— 改 <数据目录>/doubao-app.json 里的 editor 即可",
            s.editor
        ));
    }
    let (drop_x, drop_y) = match cdp.eval(&script_editor_box(s))?.as_array() {
        Some(a) if a.len() == 2 => (
            a[0].as_i64().unwrap_or(820),
            a[1].as_i64().unwrap_or(741),
        ),
        _ => (820, 741),
    };

    // 参考图：压缩 → 落成临时文件 → 用**真实文件路径**一次拖进输入框。
    //
    // 这里的做法是实测出来的（2026-12-12）：
    //   - `items` 里传 base64：豆包**不认**，输入框根本不进图（偶尔碰巧成功一次，
    //     所以早先误判成"能用"，导致参考图实际没生效、生成的图和参考图无关）
    //   - `files` 里传本地文件路径：可靠，而且一次能传多张
    let upload_dir = config.data_dir.join("uploads-tmp");
    let mut uploaded: Vec<PathBuf> = Vec::new();
    if !ref_images.is_empty() {
        if let Err(err) = std::fs::create_dir_all(&upload_dir) {
            eprintln!("[doubao-app] 建上传临时目录失败: {err}");
        }
        for (idx, (name, bytes)) in ref_images.iter().enumerate().take(10) {
            let compressed = match compress_for_upload(bytes, 1024, config.max_upload_bytes) {
                Ok(b) => b,
                Err(err) => {
                    eprintln!("[doubao-app] 参考图 {name} 压缩失败，跳过: {err}");
                    continue;
                }
            };
            let path = upload_dir.join(format!("ref-{}.jpg", idx + 1));
            match std::fs::write(&path, &compressed) {
                Ok(()) => uploaded.push(path),
                Err(err) => eprintln!("[doubao-app] 写参考图 {name} 失败: {err}"),
            }
        }
    }

    if !uploaded.is_empty() {
        let files: Vec<String> = uploaded.iter().map(|p| p.display().to_string()).collect();
        let want = files.len();
        // 拖之前先数一下输入框里已有的附件。刚清过所以通常是 0，
        // 但清空失败（比如 reload 没生效）时这里能把误判挡掉：
        // 要求「已有 + 这次的」，而不是「总数 >= want」就算成功。
        let baseline = count_blobs(cdp);
        let drag = json!({ "items": [], "files": files, "dragOperationsMask": 1 });
        for ty in ["dragEnter", "dragOver", "drop"] {
            let _ = cdp.call(
                "Input.dispatchDragEvent",
                json!({ "type": ty, "x": drop_x, "y": drop_y, "data": drag }),
            );
            std::thread::sleep(Duration::from_millis(600));
        }

        // 等它们真的进了输入框，最多等 30 秒。
        // 这一步不能省：拖放是"发了命令就返回"，不确认的话后面发消息可能一张图都没带上。
        let deadline = Instant::now() + Duration::from_secs(30);
        let got: usize = loop {
            std::thread::sleep(Duration::from_millis(800));
            let n = count_blobs(cdp);
            if n >= baseline + want || Instant::now() > deadline {
                break n.saturating_sub(baseline);
            }
        };
        if got < want {
            eprintln!("[doubao-app] 参考图只进去 {got}/{want} 张，用进去的那部分继续");
        }
        // 拖完了就能删临时文件（Chromium 已经读过内容）
        for path in &uploaded {
            let _ = std::fs::remove_file(path);
        }
        if got == 0 {
            return Err(
                "参考图一张都没能上传到豆包输入框。客户端界面变了？\
                 （上传靠把本地文件拖进输入框，选择器见 doubao-app.json）"
                    .into(),
            );
        }
    }

    cdp.call("Input.insertText", json!({ "text": prompt }))
        .map_err(|e| format!("往豆包输入框写提示词失败: {e}"))?;
    std::thread::sleep(Duration::from_millis(800));

    let btn = cdp.eval(&script_send_btn(s))?;
    let (bx, by) = match btn.as_array() {
        Some(a) if a.len() == 2 => (a[0].as_i64().unwrap_or(0), a[1].as_i64().unwrap_or(0)),
        _ => {
            return Err(format!(
                "找不到豆包的发送按钮。候选选择器都没命中：{:?}。\
                 客户端可能更新了 —— 改 <数据目录>/doubao-app.json 里的 send_button 即可",
                s.send_button
            ))
        }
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

    // 等图出现，并且**等数量稳定下来**再收。
    //
    // 踩过的坑（2026-12-12）：豆包一次可以出多张（要求"四张"时它真给了 4 张，
    // 横排在同一个 image-wrapper 里）。早先的实现只按 `naturalWidth >= 300` 过滤、
    // 并且在第一张出现时就 break —— 结果是懒加载还没加载的那几张全被漏掉，
    // 只抓到 1 张。所以这里改成：
    //   ① 只按 URL 特征认图（不看加载状态，未加载的 img 也有 src）
    //   ② 连续 3 轮（9 秒）数量不再增长才认为出完了
    let deadline = Instant::now() + config.timeout;
    let mut collected: Vec<String> = Vec::new();
    let mut stable_rounds = 0u32;
    loop {
        if Instant::now() > deadline {
            if collected.is_empty() {
                return Err(format!(
                    "等豆包出图超时（{} 秒）。客户端可能还在生成（界面上能看到进度），\
                     也可能是这次它没走生图 —— 再点一次生成试试",
                    config.timeout.as_secs()
                ));
            }
            break;
        }
        std::thread::sleep(Duration::from_secs(3));
        let raw = match cdp.eval(&script_list_imgs(s)) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let imgs: Vec<Value> = raw
            .as_str()
            .and_then(|t| serde_json::from_str(t).ok())
            .unwrap_or_default();
        let fresh: Vec<String> = imgs
            .iter()
            .filter_map(|i| i.get("src").and_then(|v| v.as_str()).map(str::to_string))
            .filter(|u| !before_ids.contains(&gen_image_id(u)))
            .collect();
        if fresh.len() > collected.len() {
            collected = fresh;
            stable_rounds = 0;
        } else if !collected.is_empty() {
            stable_rounds += 1;
            if stable_rounds >= 3 {
                break;
            }
        }
    }
    let found = collected;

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
        out.push(DoubaoAppImage {
            mime: media::sniff_image_mime(&bytes).to_string(),
            bytes,
        });
    }
    if out.is_empty() {
        return Err("豆包出了图，但一张都没下载下来".into());
    }
    Ok(out)
}

/// 让豆包客户端生成图片。
///
/// `count` 是**理想张数**，不是"必须跑几次"：
/// 豆包一次请求本身就可能出多张（要求"四张"时它给过 4 张），所以策略是
/// **发一次 → 收全部 → 够数就停；不够才补发**，最多补到 count 轮。
/// 这样要 4 张、它一次给 4 张时，只花 1 次额度。
pub fn generate(
    config: &DoubaoAppConfig,
    req: &DoubaoAppRequest,
) -> Result<Vec<DoubaoAppImage>, String> {
    ensure_running(config)?;
    let mut cdp = Cdp::connect(config.port)?;
    // 端口通了不等于界面好了：客户端刚被拉起来时会有一段白屏期，先等它渲染出输入框。
    if !wait_editor_ready(&mut cdp, &config.selectors, Duration::from_secs(60)) {
        return Err(
            "豆包客户端连上了，但聊天界面一直没准备好（可能停在登录页或引导页）。\
             请手动打开豆包进到对话界面再点一次生成"
                .into(),
        );
    }

    let want = req.count.clamp(1, 8) as usize;
    let mut out: Vec<DoubaoAppImage> = Vec::new();
    let mut round = 0usize;
    while out.len() < want && round < want {
        let prompt = if round == 0 {
            req.prompt.clone()
        } else {
            let still = want.saturating_sub(out.len());
            format!(
                "{}（再画 {} 张，换个构图和角度，保持本体一致）",
                req.prompt, still
            )
        };
        match generate_once(&mut cdp, config, &prompt, &req.ref_images) {
            Ok(mut imgs) => out.append(&mut imgs),
            Err(err) => {
                if out.is_empty() {
                    return Err(err);
                }
                eprintln!(
                    "[doubao-app] 第 {} 轮失败，返回已拿到的 {} 张: {err}",
                    round + 1,
                    out.len()
                );
                break;
            }
        }
        round += 1;
        if out.len() < want {
            // 给客户端一点时间收尾（界面上还有"已完成"的动画）
            std::thread::sleep(Duration::from_secs(2));
        }
    }
    // 一次请求有时会比要求的更多，按用户要的数量截断
    out.truncate(want);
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
