// Preset character-sheet assets (ranmiki-character-sheet v1.3.1).
//
// 素材由用户自选导入，不随包。
// 空间版在这里 import 了 S1–S12 无损原图（client/src/assets/*.png）与
// 缩略图（client/src/assets/thumbs/*.webp）；交接包刻意不包含任何原图 /
// 缩略图文件，模板素材也不得提交进 star-canvas 仓库（见 HANDOFF 默认决定）。
//
// Tauri 版移植时：保留下面的 PresetAsset 结构与 s1–s12 键名、filename，
// 把 thumbUrl / originalUrl 改为运行时解析——用户首次导入设定集后，
// 原图落本地媒体目录、缩略图由 Rust 侧生成，前端用 convertFileSrc
// （或等价的本地文件 URL 方案）填这两个字段。未导入时保持空字符串，
// UI 应走现有的无图状态，不要用占位图冒充素材。

export interface PresetAsset {
thumbUrl: string;
originalUrl: string;
filename: string;
}

// 占位：素材由用户自选导入，不随包（原 import 位置，逐条对应）：
// import s1Original from "./assets/S1_half.png";
// import s2Original from "./assets/S2_full.png";
// import s3Original from "./assets/S3_turnaround.png";
// import s4Original from "./assets/S4_faces.png";
// import s5Original from "./assets/S5_winter.png";
// import s6Original from "./assets/S6_indoor.png";
// import s7Original from "./assets/S7_indoor_bust.png";
// import s8Original from "./assets/S8_gothic.png";
// import s9Original from "./assets/S9_gothic_kneel.png";
// import s10Original from "./assets/S10_detail_clothing.png";
// import s11Original from "./assets/S11_detail_accessories.png";
// import s12Original from "./assets/S12_detail_eyes.png";
// import s1Thumb from "./assets/thumbs/S1_half.webp";
// import s2Thumb from "./assets/thumbs/S2_full.webp";
// import s3Thumb from "./assets/thumbs/S3_turnaround.webp";
// import s4Thumb from "./assets/thumbs/S4_faces.webp";
// import s5Thumb from "./assets/thumbs/S5_winter.webp";
// import s6Thumb from "./assets/thumbs/S6_indoor.webp";
// import s7Thumb from "./assets/thumbs/S7_indoor_bust.webp";
// import s8Thumb from "./assets/thumbs/S8_gothic.webp";
// import s9Thumb from "./assets/thumbs/S9_gothic_kneel.webp";
// import s10Thumb from "./assets/thumbs/S10_detail_clothing.webp";
// import s11Thumb from "./assets/thumbs/S11_detail_accessories.webp";
// import s12Thumb from "./assets/thumbs/S12_detail_eyes.webp";
const NOT_BUNDLED = "";

export const PRESET_ASSETS: Record<string, PresetAsset> = {
s1: { thumbUrl: NOT_BUNDLED, originalUrl: NOT_BUNDLED, filename: "S1_half.png"},
s2: { thumbUrl: NOT_BUNDLED, originalUrl: NOT_BUNDLED, filename: "S2_full.png"},
s3: { thumbUrl: NOT_BUNDLED, originalUrl: NOT_BUNDLED, filename: "S3_turnaround.png"},
s4: { thumbUrl: NOT_BUNDLED, originalUrl: NOT_BUNDLED, filename: "S4_faces.png"},
s5: { thumbUrl: NOT_BUNDLED, originalUrl: NOT_BUNDLED, filename: "S5_winter.png"},
s6: { thumbUrl: NOT_BUNDLED, originalUrl: NOT_BUNDLED, filename: "S6_indoor.png"},
s7: { thumbUrl: NOT_BUNDLED, originalUrl: NOT_BUNDLED, filename: "S7_indoor_bust.png"},
s8: { thumbUrl: NOT_BUNDLED, originalUrl: NOT_BUNDLED, filename: "S8_gothic.png"},
s9: { thumbUrl: NOT_BUNDLED, originalUrl: NOT_BUNDLED, filename: "S9_gothic_kneel.png"},
s10: { thumbUrl: NOT_BUNDLED, originalUrl: NOT_BUNDLED, filename: "S10_detail_clothing.png"},
s11: { thumbUrl: NOT_BUNDLED, originalUrl: NOT_BUNDLED, filename: "S11_detail_accessories.png"},
s12: { thumbUrl: NOT_BUNDLED, originalUrl: NOT_BUNDLED, filename: "S12_detail_eyes.png"},
};

/**
 * 运行时把本地文件的 URL 填回素材表（README「presets 素材处理」指定的做法）：
 * 用户导入设定集后，原图落本地媒体目录、缩略图由 Rust 侧生成，
 * 前端拿到 URL 后调这里回填；未导入时保持空字符串，UI 走无图状态。
 *
 * 注意：组件在**渲染时**读 PRESET_ASSETS（见 App.tsx nodeThumbUrl），
 * 所以只要在首屏 render 之前回填就生效，不需要触发重渲染。
 */
export function setPresetAssetUrls(
  urls: Partial<Record<string, { thumbUrl?: string; originalUrl?: string }>>,
): void {
  for (const [key, value] of Object.entries(urls)) {
    const asset = PRESET_ASSETS[key];
    if (!asset || !value) continue;
    if (value.thumbUrl) asset.thumbUrl = value.thumbUrl;
    if (value.originalUrl) asset.originalUrl = value.originalUrl;
  }
}
