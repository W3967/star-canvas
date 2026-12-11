// 发送后要不要清空输入框。只在人还停在同一块板、而且没改过发出去的那句话和引用时清空。

export function shouldClearComposer(input: {
  currentBoardId: string | null;
  sentBoardId: string;
  currentText: string;
  sentText: string;
  currentRefs: readonly string[];
  sentRefs: readonly string[];
}): boolean {
  if (input.currentBoardId !== input.sentBoardId) return false;
  if (input.currentText !== input.sentText) return false;
  if (input.currentRefs.length !== input.sentRefs.length) return false;
  return input.currentRefs.every((id, index) => id === input.sentRefs[index]);
}
