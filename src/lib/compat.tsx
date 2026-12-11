// 空间版 `@hatch/space-sdk/client` 在本项目里的等价实现。
//
// 导出名与形状刻意和 SDK 一致（含 `OneScreen.Fill` 子组件），
// 所以 App.tsx 的 JSX 一个字都不用改 —— 只换 import 来源。
import type { CSSProperties, ReactNode } from "react";

/**
 * 空间版用 SDK 的上传工具把字节转 base64 经 action 入库。
 * Tauri 版最终改成把文件字节/路径直接交给 Rust 落媒体目录（README 耦合点 4），
 * P000 没有 Rust，先给浏览器等价实现让上传链路能跑通。
 */
export async function bytesToBase64(bytes: Uint8Array): Promise<string> {
  let binary = "";
  const chunk = 0x8000; // 分块，避免超长 apply 爆栈
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

interface OneScreenProps {
  maxWidth?: string;
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}

interface FillProps {
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
}

/**
 * 空间版全屏布局壳（OneScreen / OneScreen.Fill，安全区适配）。
 * 按移植说明换成等价的普通 div 结构：
 *   外层 h-screen flex 列，Fill 区 flex-1 min-h-0。
 * 原有 className 原样拼在后面，不覆盖调用方样式。
 */
function OneScreenRoot({ maxWidth, className, style, children }: OneScreenProps) {
  return (
    <div
      className={`flex h-screen flex-col ${className ?? ""}`}
      style={{ maxWidth, ...style }}
    >
      {children}
    </div>
  );
}

function OneScreenFill({ className, style, children }: FillProps) {
  return (
    <div className={`flex-1 min-h-0 ${className ?? ""}`} style={style}>
      {children}
    </div>
  );
}

export const OneScreen = Object.assign(OneScreenRoot, {
  Fill: OneScreenFill,
});
