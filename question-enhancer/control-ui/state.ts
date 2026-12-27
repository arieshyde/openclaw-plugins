export type ProposalScope = {
  sessionKey?: string;
  agentId?: string;
};

export type Proposal = Readonly<{
  text: string;
}>;

type ProposalEntry = {
  run: number;
  phase: "working" | "review";
  proposal?: Proposal;
};

function scopeKey(scope: ProposalScope): string {
  return JSON.stringify([scope.agentId ?? "", scope.sessionKey ?? ""]);
}

/** 按会话和智能体隔离提案；运行序号使旧任务无法清除或覆盖新任务。 */
export function createProposalStore() {
  const entries = new Map<string, ProposalEntry>();
  let nextRun = 0;

  return {
    begin(scope: ProposalScope): number {
      const key = scopeKey(scope);
      // finish/clear 会删除条目，序号必须独立单调递增，避免取消后重试复用旧序号。
      const run = ++nextRun;
      entries.set(key, { run, phase: "working" });
      return run;
    },

    isWorking(scope: ProposalScope): boolean {
      return entries.get(scopeKey(scope))?.phase === "working";
    },

    publish(scope: ProposalScope, run: number, proposal: Proposal): boolean {
      const key = scopeKey(scope);
      const entry = entries.get(key);
      if (!entry || entry.run !== run || entry.phase !== "working") {
        return false;
      }
      entries.set(key, { run, phase: "review", proposal });
      return true;
    },

    get(scope: ProposalScope): Proposal | undefined {
      return entries.get(scopeKey(scope))?.proposal;
    },

    finish(scope: ProposalScope, run: number): void {
      const key = scopeKey(scope);
      if (entries.get(key)?.run === run) {
        entries.delete(key);
      }
    },

    clear(): void {
      entries.clear();
    },
  };
}
