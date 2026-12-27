import assert from "node:assert/strict";
import test from "node:test";
import { createProposalStore } from "../control-ui/state.ts";

const sessionA = { sessionKey: "session-a", agentId: "agent-a" };
const sessionB = { sessionKey: "session-b", agentId: "agent-a" };

test("不同会话的工作状态与提案互不影响", () => {
  const store = createProposalStore();
  const runA = store.begin(sessionA);
  const runB = store.begin(sessionB);
  assert.equal(store.isWorking(sessionA), true);
  assert.equal(store.isWorking(sessionB), true);

  assert.equal(
    store.publish(sessionA, runA, { text: "会话 A 的结果" }),
    true,
  );
  assert.equal(store.isWorking(sessionA), false);
  assert.equal(store.isWorking(sessionB), true);
  assert.deepEqual(store.get(sessionA), { text: "会话 A 的结果" });
  assert.equal(store.get(sessionB), undefined);

  store.finish(sessionA, runA);
  assert.equal(store.get(sessionA), undefined);
  assert.equal(store.isWorking(sessionB), true);
});

test("同一会话的新任务使旧任务不能发布或清除新提案", () => {
  const store = createProposalStore();
  const oldRun = store.begin(sessionA);
  const newRun = store.begin(sessionA);

  assert.equal(
    store.publish(sessionA, oldRun, { text: "旧结果" }),
    false,
  );
  assert.equal(
    store.publish(sessionA, newRun, { text: "新结果" }),
    true,
  );
  store.finish(sessionA, oldRun);
  assert.deepEqual(store.get(sessionA), { text: "新结果" });

  store.finish(sessionA, newRun);
  assert.equal(store.get(sessionA), undefined);
});

test("取消清理后立即重试也不会复用旧运行序号", () => {
  const store = createProposalStore();
  const cancelledRun = store.begin(sessionA);
  store.finish(sessionA, cancelledRun);
  const retryRun = store.begin(sessionA);
  assert.notEqual(retryRun, cancelledRun);

  // 旧请求的 finally 晚于新请求开始时执行。
  store.finish(sessionA, cancelledRun);
  assert.equal(store.isWorking(sessionA), true);
  assert.equal(
    store.publish(sessionA, cancelledRun, { text: "取消请求的迟到结果" }),
    false,
  );
  assert.equal(
    store.publish(sessionA, retryRun, { text: "重试结果" }),
    true,
  );
});

test("同一 sessionKey 下不同 agentId 仍然隔离", () => {
  const store = createProposalStore();
  const otherAgent = { sessionKey: "session-a", agentId: "agent-b" };
  const run = store.begin(sessionA);
  store.publish(sessionA, run, { text: "智能体 A" });

  assert.equal(store.get(otherAgent), undefined);
  assert.deepEqual(store.get(sessionA), { text: "智能体 A" });
});

test("清理和结束只影响目标运行", () => {
  const store = createProposalStore();
  const runA = store.begin(sessionA);
  store.begin(sessionB);
  store.clear();
  assert.equal(store.isWorking(sessionA), false);
  assert.equal(store.isWorking(sessionB), false);
  assert.equal(
    store.publish(sessionA, runA, { text: "迟到结果" }),
    false,
  );
});
