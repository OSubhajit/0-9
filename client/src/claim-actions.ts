// Pure Admin Claim UI rules. This module contains no wallet or claim
// business logic: it only decides which backend actions to offer and
// how to keep one idempotency key stable across duplicate clicks,
// network failures, retries, and page refresh reconciliation.
export type ClaimStatus =
  | "processing"
  | "approved"
  | "rejected"
  | "paid"
  | "cancelled"
  | "failed";
export type ClaimAction = "approve" | "reject" | "cancel" | "pay";

export const CLAIM_ACTIONS_BY_STATUS: Record<ClaimStatus, ClaimAction[]> = {
  processing: ["approve", "reject", "cancel"],
  approved: ["pay"],
  rejected: [],
  paid: [],
  cancelled: [],
  failed: [],
};

export function permittedClaimActions(status: string): ClaimAction[] {
  return CLAIM_ACTIONS_BY_STATUS[status as ClaimStatus] ?? [];
}

export function claimActionRequiresReason(action: ClaimAction): boolean {
  return action === "reject" || action === "cancel";
}

export function validateClaimAction(action: ClaimAction, reason: string): string | null {
  if (claimActionRequiresReason(action) && !reason.trim()) {
    return `Enter a reason before you ${action} this claim.`;
  }
  if (reason.trim().length > 200) return "Reason must be 200 characters or less.";
  return null;
}

export function claimActionLabel(action: ClaimAction): string {
  return action === "pay" ? "Mark paid" : action[0]!.toUpperCase() + action.slice(1);
}

export function claimConfirmationText(
  action: ClaimAction,
  claim: { id: number; amount: number; ref: string },
): string {
  const base = `${claimActionLabel(action)} claim #${claim.id} (${claim.ref}) for ₹${claim.amount.toLocaleString("en-IN")}?`;
  if (action === "pay") return `${base} This marks the verified claim paid and cannot be undone.`;
  if (action === "reject" || action === "cancel") {
    return `${base} The backend will return the amount to the player's Winning Amount exactly once.`;
  }
  return `${base} The claim will move to approved and can then be marked paid.`;
}

export type PendingClaimOperation = {
  withdrawalId: number;
  action: ClaimAction;
  reason: string;
  idempotencyKey: string;
};

// One operation at a time. A second click returns the existing pending
// operation instead of creating another key/request. After a network
// failure the same operation/key is retained for an explicit retry.
export class ClaimOperationGuard {
  private pending: PendingClaimOperation | null = null;
  private failed: PendingClaimOperation | null = null;

  begin(
    withdrawalId: number,
    action: ClaimAction,
    reason: string,
    makeKey: () => string = () => crypto.randomUUID(),
  ): { operation: PendingClaimOperation; duplicate: boolean } {
    if (this.pending) return { operation: this.pending, duplicate: true };
    if (
      this.failed &&
      this.failed.withdrawalId === withdrawalId &&
      this.failed.action === action &&
      this.failed.reason === reason.trim()
    ) {
      this.pending = this.failed;
      this.failed = null;
      return { operation: this.pending, duplicate: false };
    }
    this.failed = null;
    this.pending = {
      withdrawalId,
      action,
      reason: reason.trim(),
      idempotencyKey: makeKey(),
    };
    return { operation: this.pending, duplicate: false };
  }

  succeed() {
    this.pending = null;
    this.failed = null;
  }

  fail() {
    this.failed = this.pending;
    this.pending = null;
  }

  get isPending() {
    return this.pending !== null;
  }

  get retryOperation() {
    return this.failed;
  }
}

// After refresh/refetch, backend status wins. Local optimistic status is
// only a bridge until the refreshed claim arrives with that status.
export function reconcileClaimStatus(
  backendStatus: string,
  optimisticStatus: string | undefined,
): string {
  if (!optimisticStatus) return backendStatus;
  return backendStatus === optimisticStatus ? backendStatus : optimisticStatus;
}
