// Shared balance helpers for the player site.
//
// Every mutation that moves money (top-up, bet, claim, QR send) returns
// the caller's new balances. Writing those straight into the React Query
// cache makes every balance on screen — the dashboard Deposit/Winning
// cards, the Wallet tab, the session user — update the instant the
// mutation succeeds, instead of waiting for the next poll or refetch
// to land. That wait is what left the Deposit card showing ₹0 after a
// top-up even though the success message and TOTAL DEPOSITED had
// already updated: those two read different queries, and the getState
// refetch is what the card was waiting on. The callers still invalidate
// the same queries afterwards, so the server truth re-syncs on top of
// the instant update; this is only the immediate, server-confirmed
// value, never a guess.
import type { QueryClient } from "@tanstack/react-query";

export type BalanceResult = {
  balance: number;
  depositBalance: number;
  winningBalance: number;
};

export function applyBalances(
  queryClient: QueryClient,
  token: string,
  res: BalanceResult,
): void {
  // getState feeds the dashboard Deposit/Winning cards.
  queryClient.setQueryData(["state", token], (old: unknown) =>
    old && typeof old === "object"
      ? {
          ...(old as Record<string, unknown>),
          myDepositBalance: res.depositBalance,
          myWinningBalance: res.winningBalance,
          myBalance: res.balance,
        }
      : old,
  );
  // getWallet feeds the Wallet tab and My Stats.
  queryClient.setQueryData(["wallet", token], (old: unknown) =>
    old && typeof old === "object"
      ? {
          ...(old as Record<string, unknown>),
          balance: res.balance,
          depositBalance: res.depositBalance,
          winningBalance: res.winningBalance,
        }
      : old,
  );
  // getSession feeds the logged-in user object the cards fall back to.
  queryClient.setQueryData(["session", token], (old: unknown) => {
    if (!old || typeof old !== "object") return old;
    const o = old as { user?: Record<string, unknown> | null };
    if (!o.user) return old;
    return {
      ...o,
      user: {
        ...o.user,
        balance: res.balance,
        depositBalance: res.depositBalance,
        winningBalance: res.winningBalance,
      },
    };
  });
}

// QR sends only return the sender's new Deposit Amount (the recipient's
// side is a different user). Update the Deposit Amount in place and
// recompute the total from the cached Winning Amount.
export function applyDepositBalance(
  queryClient: QueryClient,
  token: string,
  depositBalance: number,
): void {
  queryClient.setQueryData(["state", token], (old: unknown) => {
    if (!old || typeof old !== "object") return old;
    const o = old as Record<string, unknown>;
    const winning = typeof o.myWinningBalance === "number" ? o.myWinningBalance : 0;
    return { ...o, myDepositBalance: depositBalance, myBalance: depositBalance + winning };
  });
  queryClient.setQueryData(["wallet", token], (old: unknown) => {
    if (!old || typeof old !== "object") return old;
    const o = old as Record<string, unknown>;
    const winning = typeof o.winningBalance === "number" ? o.winningBalance : 0;
    return { ...o, depositBalance, balance: depositBalance + winning };
  });
  queryClient.setQueryData(["session", token], (old: unknown) => {
    if (!old || typeof old !== "object") return old;
    const o = old as { user?: Record<string, unknown> | null };
    if (!o.user) return old;
    const winning = typeof o.user.winningBalance === "number" ? o.user.winningBalance : 0;
    return {
      ...o,
      user: { ...o.user, depositBalance, balance: depositBalance + winning },
    };
  });
}
