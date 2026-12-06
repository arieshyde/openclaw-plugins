import { defineControlUiPlugin } from "openclaw/plugin-sdk/control-ui";
import {
  createFeatureClient,
  type FeatureClientContract,
} from "openclaw/plugin-sdk/feature-contract";
import type { contract } from "../contract.js";

// 浏览器包只携带路由元数据；输入、输出 schema 仍由后端规范契约提供。
const browserContract = {
  pluginId: "question-enhancer",
  operations: {
    enhance: { kind: "action" },
  },
} satisfies FeatureClientContract<typeof contract>;

// 仅保留当前页面最近一次成功增强的非空结果，供「全文」动作读取。
let latestEnhancedText = "";
// 当前打开的全文对话框关闭器；新一轮增强开始时关闭旧对话框，避免残留上一轮全文。
let closeActiveFulltextDialog: (() => void) | undefined;

export default defineControlUiPlugin({
  id: "question-enhancer",
  activate(host) {
    const feature = createFeatureClient<typeof contract>(browserContract, host);

    host.ui.registerAction({
      id: "enhance-draft",
      label: "增强",
      icon: "pencilSparkles",
      placement: "composer",
      resolve({ draft }) {
        return { disabled: !(draft ?? "").trim() };
      },
      async run({ composer, sessionKey, agentId }) {
        if (!composer) {
          return;
        }
        const draft = composer.draft.trim();
        if (!draft) {
          return;
        }

        // 新增强开始时清除旧结果并关闭仍开着的旧全文对话框，避免残留上一轮文本。
        latestEnhancedText = "";
        closeActiveFulltextDialog?.();
        host.ui.invalidate();
        const task = composer.startTask({ title: "正在增强提示词" });
        try {
          task.update({
            steps: [
              { label: "读取当前草稿", state: "done" },
              { label: "生成结构化提示词", state: "running" },
            ],
          });
          const result = await feature.invoke(
            "enhance",
            { text: draft },
            { sessionKey, agentId },
          );
          task.signal.throwIfAborted();
          latestEnhancedText = result.text;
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
          // 审阅结束（接受或放弃）即失效全文：回答完成后「全文」保持置灰不可点。
          latestEnhancedText = "";
          host.ui.invalidate();
        } catch {
          if (!task.signal.aborted) {
            task.fail("提示词增强失败，请稍后重试。");
          }
        }
      },
    });

    host.ui.registerAction({
      id: "question-enhancer.fulltext",
      label: "全文",
      placement: "composer",
      resolve() {
        return { disabled: !latestEnhancedText.trim() };
      },
      run({ signal }) {
        const text = latestEnhancedText;
        if (!text.trim() || signal.aborted) {
          return;
        }
        // 重复点击「全文」时先关旧框，保证同一时刻只有一个全文对话框。
        closeActiveFulltextDialog?.();

        const container = document.createElement("div");
        const content = document.createElement("div");
        content.style.display = "flex";
        content.style.flexDirection = "column";
        content.style.gap = "12px";
        content.style.padding = "4px 2px";

        const fullText = document.createElement("div");
        fullText.textContent = text;
        fullText.tabIndex = 0;
        fullText.style.whiteSpace = "pre-wrap";
        // 滚动条轨道常显：内容不足时原生呈禁用态，超出时启用可滚动。
        fullText.style.overflowY = "scroll";
        fullText.style.maxHeight = "60vh";
        fullText.style.overflowWrap = "anywhere";
        fullText.style.margin = "0";
        // 圆角外框＋文字与外框的内边距，配色跟随宿主主题变量。
        fullText.style.border = "1px solid var(--border)";
        fullText.style.borderRadius = "12px";
        fullText.style.padding = "16px";
        fullText.style.background = "var(--bg-elevated)";
        fullText.style.color = "var(--text)";
        fullText.style.lineHeight = "1.6";

        const copyStatus = document.createElement("div");
        copyStatus.setAttribute("role", "status");
        copyStatus.style.minHeight = "1.5em";

        const actions = document.createElement("div");
        actions.style.display = "flex";
        actions.style.justifyContent = "flex-end";
        actions.style.gap = "8px";

        const copyButton = document.createElement("button");
        copyButton.type = "button";
        copyButton.className = "btn";
        copyButton.textContent = "复制";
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

        const closeButton = document.createElement("button");
        closeButton.type = "button";
        closeButton.className = "btn";
        closeButton.textContent = "关闭";

        actions.append(copyButton, closeButton);
        content.append(fullText, copyStatus, actions);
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
          style: "--openclaw-modal-width: 760px; border-radius: 16px;",
          content,
          onCancel: close,
        });
        closeActiveFulltextDialog = close;
      },
    });
  },
});
