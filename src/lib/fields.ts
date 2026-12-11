// 空间版这两个数组来自 `actionFields<typeof Actions>()` 宏：它把服务端
// 输入校验属性（maxLength 等）展开成 JSX 可展开的 props。实际展开点只有 4 处：
//   App.tsx        FIELDS.createTextNode.title / .body, FIELDS.createGroup.title
//   ChatDrawer.tsx FIELDS.sendMessage.body
//
// Tauri 版删掉宏，用等价常量代替（README 耦合点 3），校验规则之后在 Rust 侧再守一遍。
// 注意：这几个上限值按空间版的量级取的保守值，P006/P007 接真实通道时
// 与空间版核对一次；它们只影响输入框长度限制，不影响任何视觉。
export const FIELDS = {
  createTextNode: {
    title: { maxLength: 120 } satisfies { maxLength: number },
    body: { maxLength: 20000 } satisfies { maxLength: number },
  },
  createGroup: {
    title: { maxLength: 60 } satisfies { maxLength: number },
  },
  sendMessage: {
    body: { maxLength: 4000 } satisfies { maxLength: number },
  },
} as const;
