export type RiskLevel = "low" | "medium" | "high";

export type ApprovalAction =
  | "create_file"
  | "overwrite_file"
  | "shell_write"
  | "store_memory"
  | "custom";

export interface ApprovalRequest {
  toolName: string;
  action: ApprovalAction;
  args: Record<string, unknown>;
  riskLevel: RiskLevel;
  summary?: string;
}

export interface ApprovalDecision {
  approved: boolean;
  reason?: string;
}

export type ApprovalPrompter = (request: ApprovalRequest) => Promise<boolean | ApprovalDecision>;

export interface ApprovalGateOptions {
  prompter: ApprovalPrompter;
  autoApproveLowRisk?: boolean;
}

export interface ApprovalAuditEntry {
  request: ApprovalRequest;
  decision: ApprovalDecision;
  timestamp: string;
}

export interface ApprovalRule {
  match: (request: ApprovalRequest) => boolean;
  decision: boolean | ApprovalDecision;
}

function normalizeDecision(raw: boolean | ApprovalDecision): ApprovalDecision {
  if (typeof raw === "boolean") {
    return raw ? { approved: true } : { approved: false, reason: "Denied by approval gate" };
  }
  if (!raw.approved && raw.reason === undefined) {
    return { approved: false, reason: "Denied by approval gate" };
  }
  return raw;
}

export class ApprovalGate {
  private readonly prompter: ApprovalPrompter;
  private readonly autoApproveLowRisk: boolean;
  private readonly history: ApprovalAuditEntry[] = [];
  private tail: Promise<void> = Promise.resolve();

  constructor(optionsOrPrompter: ApprovalGateOptions | ApprovalPrompter) {
    if (typeof optionsOrPrompter === "function") {
      this.prompter = optionsOrPrompter;
      this.autoApproveLowRisk = false;
    } else {
      this.prompter = optionsOrPrompter.prompter;
      this.autoApproveLowRisk = optionsOrPrompter.autoApproveLowRisk ?? false;
    }
  }

  requestApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
    const run = async (): Promise<ApprovalDecision> => {
      let decision: ApprovalDecision;
      if (this.autoApproveLowRisk && request.riskLevel === "low") {
        decision = { approved: true };
      } else {
        const raw = await this.prompter(request);
        decision = normalizeDecision(raw);
      }

      this.history.push({
        request,
        decision,
        timestamp: new Date().toISOString(),
      });

      return decision;
    };

    const resultPromise = this.tail.then(run, run);
    // Keep the queue alive even if an individual prompter rejects
    this.tail = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  }

  getHistory(): ReadonlyArray<ApprovalAuditEntry> {
    return [...this.history];
  }

  clearHistory(): void {
    this.history.length = 0;
  }
}

export function createAutoApproveGate(): ApprovalGate {
  return new ApprovalGate(async () => ({ approved: true }));
}

export function createDenyAllGate(reason = "Denied by policy"): ApprovalGate {
  return new ApprovalGate(async () => ({ approved: false, reason }));
}

export function createRuleBasedGate(
  rules: ReadonlyArray<ApprovalRule>,
  defaultDecision: boolean | ApprovalDecision = { approved: false, reason: "No matching approval rule" },
): ApprovalGate {
  return new ApprovalGate(async (request) => {
    for (const rule of rules) {
      if (rule.match(request)) {
        return rule.decision;
      }
    }
    return defaultDecision;
  });
}
