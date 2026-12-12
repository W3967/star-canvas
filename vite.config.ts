import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// star-canvas · P000 前端移植
// 视口状态存 localStorage（空间版行为，VIEWPORT_KEY 见 App.tsx）——Tauri WebView 同样可用。
export default defineConfig(({ command }) => ({
  plugins: [react(), tailwindcss()],
  // 关键：public/preset-assets 里放的是 S1–S12 开发期素材（23.8MB），
  // .gitignore 只挡住 git，挡不住 Vite 把 public/ 原样复制进 dist ——
  // 结果就是素材被 Tauri 嵌进 exe、安装包从 ~2MB 涨到 26MB（实测验证过）。
  // HANDOFF 红线：模板素材不随包。所以 dev 用 public，build 直接关掉。
  publicDir: command === "serve" ? "public" : false,
  clearScreen: false,
  server: {
    // Tauri dev 需固定端口；P000 阶段单独跑纯前端也用这个口
    port: 5273,
    strictPort: true,
    host: "127.0.0.1",
    watch: {
      // 编辑器原子写会在源码旁留 .<name>.<pid>.<hash>.tmpdir/ 目录，
      // Windows 上 Vite 的 fs watcher 盯到它就会 EBUSY 崩掉，直接忽略。
      // src-tauri/target 同理：cargo 重编译时在写 .dll，watcher 撞上去直接
      // EBUSY 把整个 dev 服务器带崩（2026-12-12 实测踩到过一次）。
      ignored: [
        "**/.*.tmpdir/**",
        "**/*.tmp",
        "**/node_modules/**",
        "**/dist/**",
        "**/src-tauri/target/**",
      ],
    },
  },
  build: {
    target: "chrome110",
    outDir: "dist",
    emptyOutDir: true,
  },
}));
