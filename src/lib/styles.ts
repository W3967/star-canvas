// P015-②：风格快捷标签。
//
// 对照 TapNow 的分类标签（动画 / 广告 / 游戏）做的：让用户不用在提示词里
// 手打风格词，点一下就带上。风格词放在这里集中维护，输入条和对话抽屉共用。
export interface StylePreset {
  id: string;
  label: string;
  /** 拼进提示词的后缀；空串表示不追加 */
  suffix: string;
}

export const STYLE_PRESETS: StylePreset[] = [
  { id: "none", label: "不指定", suffix: "" },
  { id: "illustration", label: "插画", suffix: "扁平插画风" },
  { id: "anime", label: "二次元", suffix: "日系二次元风格" },
  { id: "watercolor", label: "水彩", suffix: "水彩画风" },
  { id: "realistic", label: "写实", suffix: "写实摄影风格" },
  { id: "render3d", label: "3D", suffix: "3D 渲染风格" },
  { id: "pixel", label: "像素", suffix: "像素艺术风格" },
  { id: "lineart", label: "线稿", suffix: "干净线稿" },
];

/** 把风格后缀并进提示词（已经在里面就不重复加）。 */
export function applyStyle(prompt: string, styleId: string): string {
  const preset = STYLE_PRESETS.find((s) => s.id === styleId);
  if (!preset || !preset.suffix) return prompt;
  const body = prompt.replace(/[，,、。.；;\s]+$/u, "");
  if (!body) return preset.suffix;
  if (body.includes(preset.suffix)) return body;
  return `${body}，${preset.suffix}`;
}

export function styleLabel(styleId: string): string {
  return STYLE_PRESETS.find((s) => s.id === styleId)?.label ?? "不指定";
}
