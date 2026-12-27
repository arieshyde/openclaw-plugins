import { defineFeaturePlugin } from "openclaw/plugin-sdk/feature-plugin";
import { buildJsonPluginConfigSchema } from "openclaw/plugin-sdk/plugin-entry";
import { getToolPluginMetadata } from "openclaw/plugin-sdk/tool-plugin";
import { contract } from "./contract.js";

import {
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
  MANUAL_SYSTEM_PROMPT,
  MAX_INPUT_CHARS,
  calculateBudget,
  limitManualOutput,
  readPositiveInteger,
} from "./lib/core.js";

const CONFIG_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    model: {
      type: "string",
      default: DEFAULT_MODEL,
      description: "用于问题增强的模型引用。",
    },
    timeoutMs: {
      type: "integer",
      default: DEFAULT_TIMEOUT_MS,
      minimum: 1,
      description: "单次问题增强的基础超时时间（毫秒），实际超时随输入长度增加，最高 300000 毫秒。",
    },
  },
} as const;

type QuestionEnhancerConfig = {
  model?: unknown;
  timeoutMs?: unknown;
};

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 300);
}

const featurePlugin = defineFeaturePlugin({
  contract,
  name: "问题增强器",
  description: "提供手动提示词增强与增强全文查看。",
  setup(api) {
    const config = (api.pluginConfig ?? {}) as QuestionEnhancerConfig;
    const model =
      typeof config.model === "string" && config.model.trim().length > 0
        ? config.model.trim()
        : DEFAULT_MODEL;
    const timeoutMs = readPositiveInteger(config.timeoutMs, DEFAULT_TIMEOUT_MS);

    return {
      async enhance({ text: rawText }) {
        const text = rawText.trim();
        if (!text) {
          throw new Error("请输入要增强的提示词草稿。");
        }
        const inputLen = text.length;
        if (inputLen > MAX_INPUT_CHARS) {
          throw new Error(`草稿超过 ${MAX_INPUT_CHARS} 字符上限，请分段增强。`);
        }

        const { outputCap, maxTokens, effectiveTimeoutMs } = calculateBudget(
          inputLen,
          timeoutMs,
        );

        let timedOut = false;
        const controller = new AbortController();
        let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
        try {
          const completion = api.runtime.llm.complete({
            model,
            messages: [
              {
                role: "user",
                content: `请优化以下提示词草稿：\n${text}`,
              },
            ],
            systemPrompt: MANUAL_SYSTEM_PROMPT,
            purpose: "question-enhancer.manual",
            maxTokens,
            temperature: 0.2,
            signal: controller.signal,
          });
          const timeout = new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(() => {
              timedOut = true;
              controller.abort();
              reject(new Error(`提示词增强超时（${effectiveTimeoutMs} 毫秒）`));
            }, effectiveTimeoutMs);
          });

          let result: Awaited<typeof completion>;
          try {
            // 超时后即使模型调用稍后完成，Promise.race 也不会采纳迟到结果。
            result = await Promise.race([completion, timeout]);
          } finally {
            if (timeoutHandle !== undefined) {
              clearTimeout(timeoutHandle);
            }
          }

          if (result.stopReason === "error") {
            throw new Error("模型返回错误状态");
          }
          const enhancedText = result.text.trim();
          if (!enhancedText) {
            throw new Error("模型返回空内容");
          }
          const limitedText = limitManualOutput(enhancedText, outputCap);
          if (limitedText !== enhancedText) {
            api.logger.warn(
              `提示词增强输出已截断：原始长度=${enhancedText.length}，输出上限=${outputCap}。`,
            );
          }
          return { text: limitedText };
        } catch (error) {
          if (timedOut) {
            api.logger.warn(`手动提示词增强超时（${effectiveTimeoutMs} 毫秒）。`);
            throw new Error("提示词增强超时，请稍后重试。");
          }
          api.logger.warn(`手动提示词增强失败：${describeError(error)}`);
          throw new Error("提示词增强失败，请稍后重试。");
        }
      },
    };
  },
});

// defineFeaturePlugin 当前不接受配置架构选项；同步其公开构建元数据与运行时配置，
// 避免构建器用默认空配置覆盖模型与基础超时。
const featureMetadata = getToolPluginMetadata(featurePlugin);
if (featureMetadata) {
  featureMetadata.configSchema = CONFIG_SCHEMA;
}
Object.defineProperty(featurePlugin, "configSchema", {
  value: buildJsonPluginConfigSchema(CONFIG_SCHEMA),
  enumerable: true,
});

export default featurePlugin;
