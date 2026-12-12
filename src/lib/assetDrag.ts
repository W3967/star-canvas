// P012b：资产库拖到画布用的 dataTransfer 类型。
//
// 侧边栏（AssetLibrary）写入、画布（App.tsx）读取。
// 单独一个文件是为了不让 App.tsx 为了一个常量去 import 组件。
export const ASSET_DRAG_TYPE = "application/x-ranmiki-asset";
