// 发给「和未晞对话」一条生成任务，用来验证任务卡文案不再撒谎。
// 由 scripts/shot.mjs 以 `@scripts/actions/send-task.js` 方式加载。
(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const buttons = [...document.querySelectorAll("button")];
  const chatBtn = buttons.find(
    (b) => (b.getAttribute("aria-label") || "").indexOf("和未晞对话") === 0,
  );
  if (!chatBtn) return "NO_CHAT_BUTTON";
  chatBtn.click();
  await sleep(700);

  const ta = document.querySelector('textarea[aria-label="描述要生成的图片"]');
  if (!ta) return "NO_TEXTAREA";

  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    "value",
  ).set;
  setter.call(ta, "参考 S1 换一身冬日装");
  ta.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(300);

  // 抽屉是点开后才挂载的，按钮集合必须重新查一次。
  const sendBtn = [...document.querySelectorAll("button")].find(
    (b) => b.getAttribute("aria-label") === "发送生成任务",
  );
  if (!sendBtn) return "NO_SEND_BUTTON";
  sendBtn.click();
  await sleep(1200);

  const bodyText = document.body.innerText || "";
  const hasNotified = bodyText.indexOf("已通知未晞") >= 0;
  const hasQueued = bodyText.indexOf("任务已排队") >= 0;
  return `notified=${hasNotified} queued=${hasQueued}`;
})();
