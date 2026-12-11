import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { PRESET_ASSETS, setPresetAssetUrls } from "./presets";
import "./theme.css";

// 空间版这里用的是 SDK 的 spaceQueryClient；Tauri 版自建 QueryClient。
// queryKey ["board"] / ["conversation"] 与 invalidate 逻辑原样可用。
const queryClient = new QueryClient();

// P000 对照期专用：素材放在 public/preset-assets（已 gitignore、不随包、不提交），
// 只在开发模式回填，让画布能看到 S1–S12 的真实效果。
// 正式形态是用户首次自选设定集导入（HANDOFF 默认决定），导入结果再回填这里。
if (import.meta.env.DEV) {
  setPresetAssetUrls(
    Object.fromEntries(
      Object.entries(PRESET_ASSETS).map(([key, asset]) => [
        key,
        {
          // 画布只渲染 max 720px webp 缩略图（空间版的既有分工），
          // 原图保留给看大图/下载——直接拿原图当缩略图会让首屏等几十 MB。
          thumbUrl: `/preset-assets/thumbs/${asset.filename.replace(/\.[^.]+$/, "")}.webp`,
          originalUrl: `/preset-assets/${asset.filename}`,
        },
      ]),
    ),
  );
}

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("missing #root element");
}

createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
