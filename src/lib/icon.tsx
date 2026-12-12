// 手绘描边图标集（无外部依赖）。
//
// P012a 从 App.tsx 抽出来：侧边栏（Sidebar.tsx）和画布要用同一套图标，
// 复制一份会出现两套描边粗细不一致的问题。这里只搬，不改任何已有路径。

const ICON_PATHS: Record<string, string[]> = {
  plus: ["M12 5v14", "M5 12h14"],
  minus: ["M5 12h14"],
  x: ["M18 6 6 18", "M6 6l12 12"],
  download: ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "M7 10l5 5 5-5", "M12 15V3"],
  trash: [
    "M3 6h18",
    "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2",
    "M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6",
  ],
  pencil: ["M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"],
  eye: ["M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"],
  maximize: [
    "M8 3H5a2 2 0 0 0-2 2v3",
    "M16 3h3a2 2 0 0 1 2 2v3",
    "M8 21H5a2 2 0 0 1-2-2v-3",
    "M16 21h3a2 2 0 0 0 2-2v-3",
  ],
  image: ["M21 15l-5-5L5 21"],
  type: ["M4 7V4h16v3", "M9 20h6", "M12 4v16"],
  help: ["M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3", "M12 17h.01"],
  check: ["M20 6 9 17l-5-5"],
  star: ["M12 3l1.9 5.7 5.6 1.3-5.6 1.9L12 17.5l-1.9-5.6L4.5 10l5.6-1.3Z"],
  cursor: ["M4 3l7.5 18 2.4-7.4L21 11z"],
  hand: [
    "M8 12V5.5a1.5 1.5 0 0 1 3 0V11m0-6.5v-1a1.5 1.5 0 0 1 3 0V11m0-6.5a1.5 1.5 0 0 1 3 0V12m0-5.5a1.5 1.5 0 0 1 3 0v7a7 7 0 0 1-7 7h-1.6a7 7 0 0 1-5.9-3.2L3.6 14a1.6 1.6 0 0 1 2.6-1.8L8 14",
  ],
  layout: [
    "M4 4h7v16H4z",
    "M14 4h6v7h-6z",
    "M14 14h6v6h-6z",
  ],
  map: ["M9 4 3 6v14l6-2 6 2 6-2V4l-6 2-6-2z", "M9 4v14", "M15 6v14"],
  search: ["M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12z", "M20 20l-3.8-3.8"],
  magnet: ["M6 3v8a6 6 0 0 0 12 0V3", "M6 3h4v5H6z", "M14 3h4v5h-4z"],
  keyboard: [
    "M3 7h18v10H3z",
    "M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10",
  ],
  copy: ["M9 9h11v11H9z", "M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"],
  layers: ["M12 3l9 5-9 5-9-5z", "M3 13l9 5 9-5"],
  group: ["M4 4h16v16H4z", "M4 9h16"],
  lock: ["M6 11h12v10H6z", "M9 11V7a3 3 0 0 1 6 0v4"],
  unlock: ["M6 11h12v10H6z", "M9 11V7a3 3 0 0 1 5.8-1"],
  pin: ["M12 21s-6-5.5-6-10a6 6 0 0 1 12 0c0 4.5-6 10-6 10z"],
  undo: ["M8 5 4 9l4 4", "M4 9h10a6 6 0 0 1 0 12h-3"],
  redo: ["M16 5l4 4-4 4", "M20 9H10a6 6 0 0 0 0 12h3"],
  upload: ["M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4", "M17 8l-5-5-5 5", "M12 3v12"],
  ungroup: ["M4 4h16v16H4z", "M9 4v16", "M15 4v16"],
  chat: ["M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"],
  film: ["M4 4h16v16H4z", "M4 9h16", "M4 15h16", "M9 4v16", "M15 4v16"],
  play: ["M6 4l14 8-14 8z"],
  pause: ["M7 4h4v16H7z", "M13 4h4v16h-4z"],
  check2: ["M20 6 9 17l-5-5"],
  // P012a：侧边栏用
  "chevron-left": ["M15 5l-7 7 7 7"],
  "chevron-right": ["M9 5l7 7-7 7"],
  folder: ["M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"],
  gear: [
    "M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z",
    "M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21",
    "M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M18.4 5.6l-1.8 1.8M7.4 16.6l-1.8 1.8",
  ],
  sparkles: [
    "M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6z",
    "M18 15l.8 2.2L21 18l-2.2.8L18 21l-.8-2.2L15 18l2.2-.8z",
  ],
};

export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths = ICON_PATHS[name] ?? [];
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      {name === "eye" && <circle cx="12" cy="12" r="3" />}
      {name === "image" && (
        <>
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <circle cx="9" cy="9" r="2" />
        </>
      )}
      {name === "help" && <circle cx="12" cy="12" r="10" />}
      {name === "pin" && <circle cx="12" cy="11" r="2.4" />}
      {paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
