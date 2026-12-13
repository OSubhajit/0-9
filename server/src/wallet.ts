// Centralized atomic wallet service.
//
// Every balance change in the game must go through applyWalletDelta()
// inside a PostgreSQL transaction. Lock order is always:
//   idempotency key -> draw row (when applicable) -> user rows ascending.
// The conditional UPDATE also checks the exact locked before-balances and
// non-negative results, so a stale absolute balance can never overwrite a
// newer one. The immutable ledger row is inserted in the same transaction.
import { createHash, randomUUID } from "node:crypto";
import { and, eq, gte, inArray } from "drizzle-orm";
import * as schema from "./schema";

export type WalletDb = any;
export type WalletTx = any;
export type WalletUser = typeof schema.users.$inferSelect;
export type WalletKind = typeof schema.walletTxns.$inferInsert.kind;

export function newIdempotencyKey(): string {
  return randomUUID();
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(",")}}`;
}

export function requestHash(payload: unknown): string {
  return createHash("sha256").update(stableStringify(payload)).digest("hex");
}

export function actorKeyForToken(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 32);
}

function isRetryableDbError(error: unknown): boolean {
  const code = (error as { code?: string } | null)?.code;
  return code === "40001" || code === "40P01"; // serialization / deadlock
}

export async function withWalletTransaction<T>(
  db: WalletDb,
  work: (tx: WalletTx) => Promise<T>,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await db.transaction(work);
    } catch (error) {
      lastError = error;
      if (!isRetryableDbError(error) || attempt === 2) throw error;
    }
  }
  throw lastError;
}

export type IdempotencyScope =
  | "place_buy"
  | "request_withdrawal"
  | "qr_send"
  | "admin_qr_send"
  | "adjust_balance"
  | "admin_claim_action"
  | "receipt_collection"
  | "treasury_redistribution"
  | "set_override"
  | "clear_override"
  | "send_broadcast"
  | "set_claim_limit";

// Runs work exactly once for (scope, actor, key). The key row is inserted
// in the same transaction as the wallet operation and completed with the
// JSON result before commit. A concurrent duplicate waits on the unique
// index, then returns the original result. Reusing the key with another
// payload is rejected. If the client omitted a key, the server generates
// one; that request is atomic but a later retry cannot be recognised, so
// the shipped frontend always sends a key.
export async function runIdempotent<T>(
  db: WalletDb,
  options: {
    scope: IdempotencyScope;
    actorKey: string;
    idempotencyKey?: string;
    payload: unknown;
    now: number;
  },
  work: (tx: WalletTx, idempotencyKey: string) => Promise<T>,
): Promise<T> {
  const key = options.idempotencyKey?.trim() || newIdempotencyKey();
  const hash = requestHash(options.payload);
  return withWalletTransaction(db, async (tx) => {
    const inserted = await tx
      .insert(schema.idempotencyKeys)
      .values({
        scope: options.scope,
        actorKey: options.actorKey,
        key,
        requestHash: hash,
        resultJson: "",
        createdAt: options.now,
      })
      .onConflictDoNothing({
        target: [
          schema.idempotencyKeys.scope,
          schema.idempotencyKeys.actorKey,
          schema.idempotencyKeys.key,
        ],
      })
      .returning({ key: schema.idempotencyKeys.key });

    if (inserted.length === 0) {
      const rows = await tx
        .select()
        .from(schema.idempotencyKeys)
        .where(
          and(
            eq(schema.idempotencyKeys.scope, options.scope),
            eq(schema.idempotencyKeys.actorKey, options.actorKey),
            eq(schema.idempotencyKeys.key, key),
          ),
        )
        .limit(1)
        .for("update");
      const existing = rows[0];
      if (!existing) throw new Error("Idempotency record could not be loaded.");
      if (existing.requestHash !== hash) {
        throw new Error(
          "This idempotency key was already used for a different request.",
        );
      }
      if (!existing.resultJson) {
        throw new Error("The original request is still being processed.");
      }
      return JSON.parse(existing.resultJson) as T;
    }

    const result = await work(tx, key);
    await tx
      .update(schema.idempotencyKeys)
      .set({ resultJson: JSON.stringify(result) })
      .where(
        and(
          eq(schema.idempotencyKeys.scope, options.scope),
          eq(schema.idempotencyKeys.actorKey, options.actorKey),
          eq(schema.idempotencyKeys.key, key),
        ),
      );
    return result;
  });
}

export async function lockWalletUser(
  tx: WalletTx,
  userId: number,
): Promise<WalletUser | null> {
  const rows = await tx
    .select()
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1)
    .for("update");
  return rows[0] ?? null;
}

export async function lockWalletUsers(
  tx: WalletTx,
  userIds: Iterable<number>,
): Promise<Map<number, WalletUser>> {
  const ids = [...new Set(userIds)].sort((a, b) => a - b);
  const locked = new Map<number, WalletUser>();
  if (ids.length === 0) return locked;
  const rows = await tx
    .select()
    .from(schema.users)
    .where(inArray(schema.users.id, ids))
    .orderBy(schema.users.id)
    .for("update");
  for (const row of rows) locked.set(row.id, row);
  return locked;
}

export type WalletDeltaResult = {
  user: WalletUser;
  amount: number;
  depositBefore: number;
  winningBefore: number;
  balanceBefore: number;
  depositAfter: number;
  winningAfter: number;
  balanceAfter: number;
  ledgerId: number;
};

// Applies one signed Deposit/Winning delta to an already-locked user and
// inserts exactly one immutable ledger row. Callers must obtain `user`
// from lockWalletUser(s) in this same transaction.
export async function applyWalletDelta(
  tx: WalletTx,
  options: {
    user: WalletUser;
    depositDelta?: number;
    winningDelta?: number;
    kind: WalletKind;
    ref: string;
    note: string;
    now: number;
    idempotencyKey?: string;
    actorType?: string;
    actorId?: string;
    reason?: string;
    insufficientMessage?: string;
  },
): Promise<WalletDeltaResult> {
  const depositDelta = options.depositDelta ?? 0;
  const winningDelta = options.winningDelta ?? 0;
  if (!Number.isInteger(depositDelta) || !Number.isInteger(winningDelta)) {
    throw new Error("Wallet amounts must be whole rupees.");
  }
  const depositBefore = options.user.depositBalance;
  const winningBefore = options.user.winningBalance;
  const balanceBefore = depositBefore + winningBefore;
  const depositAfter = depositBefore + depositDelta;
  const winningAfter = winningBefore + winningDelta;
  const balanceAfter = depositAfter + winningAfter;
  if (depositAfter < 0 || winningAfter < 0) {
    throw new Error(options.insufficientMessage ?? "Insufficient wallet balance.");
  }

  const updated = await tx
    .update(schema.users)
    .set({
      depositBalance: depositAfter,
      winningBalance: winningAfter,
      balance: balanceAfter,
    })
    .where(
      and(
        eq(schema.users.id, options.user.id),
        eq(schema.users.depositBalance, depositBefore),
        eq(schema.users.winningBalance, winningBefore),
        gte(schema.users.depositBalance, -depositDelta),
        gte(schema.users.winningBalance, -winningDelta),
      ),
    )
    .returning();
  const user = updated[0];
  if (!user) {
    throw new Error(
      options.insufficientMessage ??
        "Wallet balance changed during this operation. Please retry.",
    );
  }

  const amount = depositDelta + winningDelta;
  const ledger = await tx
    .insert(schema.walletTxns)
    .values({
      userId: user.id,
      kind: options.kind,
      amount,
      balanceBefore,
      balanceAfter,
      depositBefore,
      depositAfter,
      winningBefore,
      winningAfter,
      direction: amount > 0 ? "credit" : amount < 0 ? "debit" : "adjustment",
      status: "completed",
      idempotencyKey: options.idempotencyKey ?? "",
      actorType: options.actorType ?? "system",
      actorId: options.actorId ?? "",
      reason: options.reason ?? "",
      ref: options.ref,
      note: options.note,
      createdAt: options.now,
    })
    .returning({ id: schema.walletTxns.id });

  return {
    user,
    amount,
    depositBefore,
    winningBefore,
    balanceBefore,
    depositAfter,
    winningAfter,
    balanceAfter,
    ledgerId: ledger[0]?.id ?? 0,
  };
}
