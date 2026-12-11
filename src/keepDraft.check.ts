// 直接跑：node --experimental-strip-types src/keepDraft.check.ts
import { shouldClearComposer } from "./keepDraft.ts";

function check(name: string, got: boolean, want: boolean) {
  if (got !== want) {
    throw new Error(`${name}: got ${got}, want ${want}`);
  }
}

const sent = {
  currentBoardId: "board-a",
  sentBoardId: "board-a",
  currentText: "下一张画什么",
  sentText: "下一张画什么",
  currentRefs: ["s1"],
  sentRefs: ["s1"],
};

check("原样还在，清空", shouldClearComposer(sent), true);
check(
  "等待时又打了字，留下",
  shouldClearComposer({ ...sent, currentText: "下一张画什么，再加一句" }),
  false,
);
check(
  "切到另一块板后写的草稿，留下",
  shouldClearComposer({
    ...sent,
    currentBoardId: "board-b",
    currentText: "这块板的新草稿",
    currentRefs: ["other"],
  }),
  false,
);
check(
  "引用变了，留下",
  shouldClearComposer({ ...sent, currentRefs: ["s1", "s2"] }),
  false,
);
check(
  "引用顺序变了，留下",
  shouldClearComposer({ ...sent, currentRefs: ["s2"], sentRefs: ["s1"] }),
  false,
);

console.log("keepDraft checks ok");
