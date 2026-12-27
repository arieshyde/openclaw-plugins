import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import {
  createFeatureClient,
  type FeatureClientContract,
} from "openclaw/plugin-sdk/feature-contract";
import type { contract } from "../contract.js";
import { createProposalStore } from "./state.js";

// 浏览器包只携带路由元数据；输入、输出 schema 仍由后端规范契约提供。
const browserContract = {
  pluginId: "question-enhancer",
  operations: {
    enhance: { kind: "action" },
  },
} satisfies FeatureClientContract<typeof contract>;

// 当前打开的全文对话框关闭器；新一轮增强开始时关闭旧对话框，避免残留上一轮全文。
let closeActiveFulltextDialog: (() => void) | undefined;
// 当前打开的欢迎页审阅对话框关闭器；新一轮增强开始时放弃旧审阅，保证同一时刻只有一个审阅框。
let closeActiveReviewDialog: (() => void) | undefined;

const DIALOG_STYLE = "--openclaw-modal-width: 760px;";
// 审阅对话框宽度为视口一半（CN 2026-12-07 定案）；宿主基础规则 width:min(变量, 100vw-48px) 保证窄屏不溢出。
const REVIEW_MODAL_STYLE = "--openclaw-modal-width: 50vw;";
// 审阅对话框类名：配合注入的作用域样式把对话框钉在视口上半屏。
const REVIEW_MODAL_CLASS = "question-enhancer-review-modal";
// 宿主模态默认 inset:0 + margin:auto 垂直居中；覆盖为顶边距 clamp(96px, 15dvh, 160px)
// （Material 弹窗距视口边缘不小于 24dp，桌面弹窗常用 15vh 顶部偏移，取 8px 网格下限 96px）、
// 高度不超过半屏，让输入框留在下半屏可见。light DOM 原生 dialog，外部选择器可达。
const REVIEW_MODAL_CSS = `openclaw-modal-dialog.${REVIEW_MODAL_CLASS} .oc-modal-dialog{inset:clamp(96px, 15dvh, 160px) 0 auto 0;margin:0 auto;max-height:50dvh;}`;

// 宿主图标库 pencilSparkles 的路径数据（lucide pencil-sparkles），欢迎页桥接按钮内联使用。
const PENCIL_SPARKLES_PATHS = [
  "M10 3H8",
  "m15.007 5.008 3.987 3.986",
  "M20 15v4",
  "M21.174 6.813a2.82 2.82 0 0 0-3.986-3.987L3.842 16.175a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z",
  "M22 17h-4",
  "M4 5v4",
  "M6 7H2",
  "M9 2v2",
];

function buildTextPanel(
  text: string,
  maxHeight = "60vh",
  accessibleLabel = "增强后的提示词",
): HTMLElement {
  const fullText = document.createElement("div");
  fullText.textContent = text;
  fullText.tabIndex = 0;
  fullText.setAttribute("role", "region");
  fullText.setAttribute("aria-label", accessibleLabel);
  fullText.style.whiteSpace = "pre-wrap";
  // 滚动条轨道常显：内容不足时原生呈禁用态，超出时启用可滚动。
  fullText.style.overflowY = "scroll";
  fullText.style.maxHeight = maxHeight;
  fullText.style.overflowWrap = "anywhere";
  fullText.style.margin = "0";
  // 圆角外框＋文字与外框的内边距，配色跟随宿主主题变量。
  fullText.style.border = "1px solid var(--border)";
  fullText.style.borderRadius = "12px";
  fullText.style.padding = "16px";
  fullText.style.background = "var(--bg-elevated)";
  fullText.style.color = "var(--text)";
  fullText.style.lineHeight = "1.6";
  return fullText;
}

function buildDialogShell(): {
  container: HTMLElement;
  content: HTMLElement;
  actions: HTMLElement;
} {
  const container = document.createElement("div");
  const content = document.createElement("div");
  content.style.display = "flex";
  content.style.flexDirection = "column";
  // 弹窗内容四周留白 24px（Material 对话框内容边距），底部收至 20px。
  content.style.gap = "16px";
  content.style.padding = "24px 24px 20px";
  content.style.boxSizing = "border-box";
  const actions = document.createElement("div");
  actions.style.display = "flex";
  actions.style.justifyContent = "flex-end";
  actions.style.gap = "8px";
  return { container, content, actions };
}

function buildDialogTitle(text: string): HTMLElement {
  const title = document.createElement("h2");
  title.textContent = text;
  title.style.margin = "0";
  title.style.fontSize = "16px";
  title.style.fontWeight = "600";
  title.style.lineHeight = "1.4";
  title.style.color = "var(--text)";
  return title;
}

function makeButton(label: string, ghost = false): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = ghost ? "btn btn--sm btn--ghost" : "btn btn--sm";
  button.textContent = label;
  return button;
}

const ENHANCER_TASK_TITLES = ["正在增强提示词", "增强后的提示词（审阅后发送）"];

// 宿主任务卡没有对外 dismiss 接口；发送时点击卡片的取消/放弃按钮结束任务。
function dismissEnhancerTaskCard(): void {
  for (const card of document.querySelectorAll<HTMLElement>(
    ".agent-chat__composer-task",
  )) {
    if (card.getClientRects().length === 0) {
      continue;
    }
    const text = card.textContent ?? "";
    if (!ENHANCER_TASK_TITLES.some((title) => text.includes(title))) {
      continue;
    }
    const button = card.querySelector<HTMLButtonElement>("button.btn--ghost");
    if (button && !button.disabled) {
      button.click();
      return;
    }
  }
}

// 发送消息时无论任务卡处于生成中、待审阅还是失败状态，都将其关闭。
function installTaskCardSendDismiss(): () => void {
  const onSendClick = (event: MouseEvent) => {
    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }
    const button = target.closest<HTMLButtonElement>("button.chat-send-btn");
    if (
      !button ||
      button.classList.contains("chat-send-btn--stop") ||
      button.disabled
    ) {
      return;
    }
    dismissEnhancerTaskCard();
  };
  const onSendKeydown = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) {
      return;
    }
    const target = event.target;
    if (
      !(target instanceof HTMLTextAreaElement) ||
      !target.value.trim()
    ) {
      return;
    }
    dismissEnhancerTaskCard();
  };
  document.addEventListener("click", onSendClick, true);
  document.addEventListener("keydown", onSendKeydown, true);
  return () => {
    document.removeEventListener("click", onSendClick, true);
    document.removeEventListener("keydown", onSendKeydown, true);
  };
}

// 全文对话框：会话页「全文」动作使用（欢迎页审阅对话框自带滚动面板，不再复用）。
function openFulltextDialog(
  host: Parameters<Parameters<typeof defineControlUiPlugin>[0]["activate"]>[0],
  text: string,
  signal: AbortSignal,
): void {
  if (!text.trim() || signal.aborted) {
    return;
  }
  // 重复点击「全文」时先关旧框，保证同一时刻只有一个全文对话框。
  closeActiveFulltextDialog?.();

  const { container, content, actions } = buildDialogShell();
  const fullText = buildTextPanel(text, "60vh", "增强后的提示词全文");

  const copyStatus = document.createElement("div");
  copyStatus.setAttribute("role", "status");
  copyStatus.style.minHeight = "1.5em";

  const copyButton = makeButton("复制");
  copyButton.addEventListener("click", () => {
    void (async () => {
      try {
        await navigator.clipboard.writeText(text);
        copyStatus.textContent = "已复制。";
      } catch {
        copyStatus.textContent = "复制失败，请手动选择文本复制。";
      }
    })();
  });

  const closeButton = makeButton("关闭");
  actions.append(copyButton, closeButton);
  content.append(buildDialogTitle("增强后的提示词"), fullText, copyStatus, actions);
  document.body.append(container);

  let closed = false;
  let dialog: ReturnType<typeof host.components.mountDialog> | undefined;
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    if (closeActiveFulltextDialog === close) {
      closeActiveFulltextDialog = undefined;
    }
    signal.removeEventListener("abort", close);
    dialog?.dispose();
    dialog = undefined;
    container.remove();
  };
  closeButton.addEventListener("click", close);
  signal.addEventListener("abort", close, { once: true });
  dialog = host.components.mountDialog(container, {
    label: "增强全文",
    description: "查看并复制最近一次增强结果。",
    style: DIALOG_STYLE,
    content,
    onCancel: close,
  });
  closeActiveFulltextDialog = close;
}

// 欢迎页提案对话框：宿主新建对话页不挂载任务卡，审阅改由对话框承载。
function openReviewDialog(
  host: Parameters<Parameters<typeof defineControlUiPlugin>[0]["activate"]>[0],
  text: string,
  onUse: (text: string) => void,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const { container, content, actions } = buildDialogShell();
    const useButton = makeButton("使用");
    const dismissButton = makeButton("放弃", true);
    actions.append(dismissButton, useButton);
    // 面板限高扣除标题、间距与操作区，对话框总高半屏以内，长文本面板内滚动，操作区始终可见。
    content.append(
      buildDialogTitle("增强后的提示词"),
      buildTextPanel(text, "calc(50dvh - 150px)", "增强后的提示词预览"),
      actions,
    );
    document.body.append(container);

    let closed = false;
    let dialog: ReturnType<typeof host.components.mountDialog> | undefined;
    const close = (used: boolean) => {
      if (closed) {
        return;
      }
      closed = true;
      if (closeActiveReviewDialog === closeAsDismiss) {
        closeActiveReviewDialog = undefined;
      }
      signal.removeEventListener("abort", onAbort);
      dialog?.dispose();
      dialog = undefined;
      container.remove();
      if (used) {
        onUse(text);
      }
      resolve();
    };
    const closeAsDismiss = () => close(false);
    const onAbort = closeAsDismiss;
    useButton.addEventListener("click", () => close(true));
    dismissButton.addEventListener("click", closeAsDismiss);
    signal.addEventListener("abort", onAbort, { once: true });
    dialog = host.components.mountDialog(container, {
      label: "增强后的提示词（审阅后发送）",
      description: "接受则替换草稿，放弃则保留原草稿；不会自动发送。",
      style: REVIEW_MODAL_STYLE,
      className: REVIEW_MODAL_CLASS,
      content,
      onCancel: closeAsDismiss,
    });
    // 审阅期间底层页面不可操作（CN 2026-12-13 定案）：宿主在原生 dialog 上以捕获阶段
    // mousedown 监听背景点击（e.target===dialog）并关闭对话框，导致点底层即弃审阅。
    // 在容器捕获阶段先拦截背景点击，对话框保持打开，仅 使用/放弃/Esc 可关闭。
    // 容器先于 dialog 存在，监听器挂在容器上按事件时查询 dialog，规避宿主懒加载升级时序。
    const swallowBackdropClick = (event: MouseEvent) => {
      const nativeDialog = container.querySelector("dialog");
      if (nativeDialog && event.target === nativeDialog) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    container.addEventListener("mousedown", swallowBackdropClick, true);
    container.addEventListener("click", swallowBackdropClick, true);
    closeActiveReviewDialog = closeAsDismiss;
  });
}

function openErrorDialog(
  host: Parameters<Parameters<typeof defineControlUiPlugin>[0]["activate"]>[0],
  message: string,
  signal: AbortSignal,
): void {
  if (signal.aborted) {
    return;
  }
  const { container, content, actions } = buildDialogShell();
  const body = document.createElement("div");
  body.textContent = message;
  body.style.color = "var(--text)";
  const closeButton = makeButton("关闭");
  actions.append(closeButton);
  content.append(buildDialogTitle("提示词增强"), body, actions);
  document.body.append(container);
  let closed = false;
  let dialog: ReturnType<typeof host.components.mountDialog> | undefined;
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    signal.removeEventListener("abort", close);
    dialog?.dispose();
    dialog = undefined;
    container.remove();
  };
  closeButton.addEventListener("click", close);
  signal.addEventListener("abort", close, { once: true });
  dialog = host.components.mountDialog(container, {
    label: "提示词增强",
    description: "本次增强未完成。",
    style: DIALOG_STYLE,
    content,
    onCancel: close,
  });
}

// 受控输入框写回：原生 setter 绕过框架值追踪，再派发 input 事件让宿主状态同步。
function setTextareaDraft(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  )?.set;
  if (setter) {
    setter.call(textarea, value);
  } else {
    textarea.value = value;
  }
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.focus();
}

function readableError(error: unknown): string {
  const message = error instanceof Error ? error.message.trim() : "";
  // 后端模型错误已脱敏；空消息使用通用提示。
  return message || "提示词增强失败，请稍后重试。";
}

function makeWelcomeButton(label: string): {
  root: HTMLElement;
  button: HTMLButtonElement;
} {
  // 宿主贡献按钮同款外壳与类名，样式随宿主主题。
  const root = document.createElement("openclaw-tooltip");
  root.setAttribute("data-question-enhancer-bridge", "1");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "agent-chat__input-btn agent-chat__composer-action";
  button.setAttribute("aria-label", label);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of PENCIL_SPARKLES_PATHS) {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  button.append(svg);
  root.append(button);
  return { root, button };
}

type WelcomeBridge = {
  composer: HTMLElement;
  textarea: HTMLTextAreaElement;
  controller: AbortController;
  sync: () => void;
  roots: HTMLElement[];
};

// 宿主新建对话页不渲染 composer 插件贡献（上游 issue #181590，已关闭 not planned），
// 故在插件侧桥接：观察欢迎页输入框出现，注入「增强」按钮；全文查看由审阅对话框内置滚动面板承担。
function installWelcomeBridge(
  host: Parameters<Parameters<typeof defineControlUiPlugin>[0]["activate"]>[0],
  feature: ReturnType<typeof createFeatureClient<typeof contract>>,
): () => void {
  let bridge: WelcomeBridge | undefined;
  let disposed = false;
  // 显式「新建会话」即放弃未提交草稿（CN 2026-12-07 定案）：
  // 宿主把草稿持久化在 IndexedDB composerDrafts，刷新/再新建均回填；
  // 点击时先清当前输入框，挂接新输入框时再清一次回填值，两侧都经 input 事件同步宿主。
  let pendingClearDraft = false;
  const onNewSessionClick = (event: MouseEvent) => {
    const target = event.target;
    // 链接内可能点中 SVG 图标，须用 Element 而非 HTMLElement 判定。
    if (!(target instanceof Element)) {
      return;
    }
    if (!target.closest('a[href^="/new"]')) {
      return;
    }
    pendingClearDraft = true;
    const ta = document.querySelector<HTMLTextAreaElement>(
      "textarea.new-session-page__message",
    );
    if (ta?.value) {
      setTextareaDraft(ta, "");
    }
  };
  document.addEventListener("click", onNewSessionClick, true);

  const detach = () => {
    if (!bridge) {
      return;
    }
    bridge.controller.abort();
    // 必须移除注入节点：宿主热重载会废弃旧激活但保留页面 DOM，
    // 不移除则新激活在同一 composer 上再注入一套，出现双按钮。
    for (const root of bridge.roots) {
      root.remove();
    }
    bridge = undefined;
  };

  const attach = (composer: HTMLElement) => {
    const lead = composer.querySelector<HTMLElement>(
      ".agent-chat__composer-lead",
    );
    const textarea = composer.querySelector<HTMLTextAreaElement>(
      "textarea.new-session-page__message",
    );
    if (!lead || !textarea) {
      return;
    }
    const controller = new AbortController();
    const signal = controller.signal;
    // 清理桥接残留：欢迎页 lead 槽位宿主不原生渲染贡献按钮，
    // 凡在其中的贡献按钮节点均为桥接残留（含无标记的历史版本），一并清除。
    for (const stale of lead.querySelectorAll(".agent-chat__composer-action")) {
      (stale.closest("openclaw-tooltip") ?? stale).remove();
    }
    // 三态：生成中禁用「增强」；审阅与空闲按草稿非空判定。审阅对话框为模态，工具栏不可点。
    let phase: "idle" | "working" | "review" = "idle";
    let runSeq = 0;

    const enhance = makeWelcomeButton("增强");
    const setTip = (root: HTMLElement, label: string) => {
      (root as HTMLElement & { content?: string }).content = label;
    };
    setTip(
      enhance.root,
      "增强：完整草稿将发送给增强模型并消耗一次模型调用；不会自动发送",
    );

    const sync = () => {
      const draftReady = textarea.value.trim().length > 0;
      enhance.button.disabled = phase === "working" || !draftReady;
      enhance.button.setAttribute("aria-busy", phase === "working" ? "true" : "false");
    };

    enhance.button.addEventListener("click", () => {
      void (async () => {
        if (phase === "working" || signal.aborted) {
          return;
        }
        const draft = textarea.value.trim();
        if (!draft) {
          return;
        }
        const myRun = ++runSeq;
        // 审阅中再增强：放弃旧审阅，避免双对话框与状态串轮。
        closeActiveReviewDialog?.();
        phase = "working";
        closeActiveFulltextDialog?.();
        sync();
        try {
          const result = await feature.invoke("enhance", { text: draft });
          if (signal.aborted || myRun !== runSeq) {
            return;
          }
          phase = "review";
          sync();
          await openReviewDialog(
            host,
            result.text,
            (text) => setTextareaDraft(textarea, text),
            signal,
          );
        } catch (error) {
          if (!signal.aborted && myRun === runSeq) {
            openErrorDialog(host, readableError(error), signal);
          }
        } finally {
          if (myRun === runSeq) {
            phase = "idle";
            if (!signal.aborted) {
              sync();
            }
          }
        }
      })();
    });

    textarea.addEventListener("input", sync);
    lead.append(enhance.root);
    sync();
    if (pendingClearDraft) {
      pendingClearDraft = false;
      if (textarea.value) {
        setTextareaDraft(textarea, "");
      }
      sync();
    }
    bridge = { composer, textarea, controller, sync, roots: [enhance.root] };
  };

  const scan = () => {
    if (disposed) {
      return;
    }
    const composer = document.querySelector<HTMLElement>(
      ".new-session-page__composer",
    );
    if (!composer) {
      detach();
      return;
    }
    // 除 composer 外还须比对输入框节点：宿主重渲染可能保留 composer 但替换 textarea，
    // 旧监听器随之失效，输入不再解锁按钮；发现替换即重新挂接。
    const textarea = composer.querySelector<HTMLTextAreaElement>(
      "textarea.new-session-page__message",
    );
    if (bridge?.composer === composer && bridge.textarea === textarea) {
      return;
    }
    detach();
    attach(composer);
  };

  const observer = new MutationObserver(scan);
  observer.observe(document.body, { childList: true, subtree: true });
  scan();
  // 宿主从 IndexedDB 回填草稿不派发 input 事件，attach 可能早于回填读到空值，
  // 按钮会卡在置灰（CN 2026-12-13 报障）；周期兜底同步，草稿就绪即解锁。
  const syncTimer = setInterval(() => {
    scan();
    bridge?.sync();
  }, 500);

  return () => {
    disposed = true;
    clearInterval(syncTimer);
    observer.disconnect();
    document.removeEventListener("click", onNewSessionClick, true);
    detach();
  };
}

export default defineControlUiPlugin({
  id: "question-enhancer",
  activate(host) {
    // 每次激活独立持有存储，旧激活的迟到任务不能触碰新激活的同序号运行。
    // 欢迎页使用局部审阅状态，不写入此存储。
    const proposals = createProposalStore();
    const feature = createFeatureClient<typeof contract>(browserContract, host);
    closeActiveFulltextDialog?.();
    closeActiveReviewDialog?.();

    host.ui.registerAction({
      id: "enhance-draft",
      label: "增强",
      icon: "pencilSparkles",
      placement: "composer",
      resolve({ draft, sessionKey, agentId }) {
        return {
          disabled:
            !(draft ?? "").trim() || proposals.isWorking({ sessionKey, agentId }),
        };
      },
      async run({ composer, sessionKey, agentId }) {
        if (!composer) {
          return;
        }
        const scope = { sessionKey, agentId };
        const draft = composer.draft.trim();
        if (!draft || proposals.isWorking(scope)) {
          return;
        }

        closeActiveFulltextDialog?.();
        const task = composer.startTask({ title: "正在增强提示词" });
        const run = proposals.begin(scope);
        host.ui.invalidate();
        const finish = () => {
          proposals.finish(scope, run);
          host.ui.invalidate();
        };
        // 功能契约暂不传递调用方取消信号；取消后立即释放界面状态，迟到结果由序号与 signal 拒绝。
        task.signal.addEventListener("abort", finish, { once: true });
        try {
          task.update({
            steps: [
              { label: "读取当前草稿", state: "done" },
              { label: "生成结构化提示词", state: "running" },
            ],
            summary: "完整草稿将发送给增强模型并消耗一次模型调用；完成后可审阅，不会自动发送。",
          });
          const result = await feature.invoke(
            "enhance",
            { text: draft },
            { sessionKey, agentId },
          );
          task.signal.throwIfAborted();
          const proposal = { text: result.text };
          if (!proposals.publish(scope, run, proposal)) {
            return;
          }
          host.ui.invalidate();
          task.update({
            steps: [
              { label: "读取当前草稿", state: "done" },
              { label: "生成结构化提示词", state: "done" },
            ],
          });

          await task.propose(result.text, {
            title: "增强后的提示词（审阅后发送）",
          });
        } catch (error) {
          if (!task.signal.aborted) {
            task.fail(readableError(error));
          }
        } finally {
          task.signal.removeEventListener("abort", finish);
          finish();
        }
      },
    });

    host.ui.registerAction({
      id: "question-enhancer.fulltext",
      label: "全文",
      placement: "composer",
      resolve({ sessionKey, agentId }) {
        const proposal = proposals.get({ sessionKey, agentId });
        return { disabled: !proposal?.text.trim() };
      },
      run({ signal, sessionKey, agentId }) {
        const proposal = proposals.get({ sessionKey, agentId });
        if (proposal) {
          openFulltextDialog(host, proposal.text, signal);
        }
      },
    });

    // 作用域样式：审阅对话框钉顶、限高半屏；随激活生命周期挂载与移除。
    for (const stale of document.querySelectorAll(
      "style[data-question-enhancer-styles]",
    )) {
      stale.remove();
    }
    const styleEl = document.createElement("style");
    styleEl.setAttribute("data-question-enhancer-styles", "1");
    styleEl.textContent = REVIEW_MODAL_CSS;
    document.head.append(styleEl);
    const disposeBridge = installWelcomeBridge(host, feature);
    const disposeTaskDismiss = installTaskCardSendDismiss();
    return () => {
      disposeBridge();
      disposeTaskDismiss();
      proposals.clear();
      closeActiveFulltextDialog?.();
      closeActiveReviewDialog?.();
      styleEl.remove();
    };
  },
});