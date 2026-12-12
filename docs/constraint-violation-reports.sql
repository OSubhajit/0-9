-- Read-only violation reports for staged constraint validation.
-- Run against a backup/replica first. Never delete or rewrite financial
-- history automatically; review each row and remediate by compensating
-- entry or documented owner decision, then VALIDATE CONSTRAINT.
-- Orphans (FK NOT VALID from 0010):
SELECT 'wallet_txns orphan user' AS report, count(*) FROM wallet_txns w
  LEFT JOIN users u ON u.id=w.user_id WHERE u.id IS NULL;
SELECT 'bets orphan round' AS report, count(*) FROM bets b
  LEFT JOIN rounds r ON r.id=b.round_id WHERE r.id IS NULL;
SELECT 'bets orphan user' AS report, count(*) FROM bets b
  LEFT JOIN users u ON u.id=b.user_id WHERE b.user_id IS NOT NULL AND u.id IS NULL;
SELECT 'notifications orphan user' AS report, count(*) FROM notifications n
  LEFT JOIN users u ON u.id=n.user_id WHERE u.id IS NULL;
SELECT 'withdrawals orphan user' AS report, count(*) FROM withdrawals w
  LEFT JOIN users u ON u.id=w.user_id WHERE u.id IS NULL;
SELECT 'sessions orphan user' AS report, count(*) FROM sessions s
  LEFT JOIN users u ON u.id=s.user_id WHERE u.id IS NULL;
SELECT 'override_log orphan round' AS report, count(*) FROM override_log o
  LEFT JOIN rounds r ON r.id=o.round_id WHERE r.id IS NULL;
SELECT 'balance_adjustments orphan user' AS report, count(*) FROM balance_adjustments a
  LEFT JOIN users u ON u.id=a.user_id WHERE u.id IS NULL;
SELECT 'qr_transfers orphan sender' AS report, count(*) FROM qr_transfers q
  LEFT JOIN users u ON u.id=q.sender_user_id
  WHERE q.sender_user_id IS NOT NULL AND u.id IS NULL;
SELECT 'qr_transfers orphan recipient' AS report, count(*) FROM qr_transfers q
  LEFT JOIN users u ON u.id=q.recipient_user_id WHERE u.id IS NULL;
SELECT 'claim_limit_changes orphan user' AS report, count(*) FROM claim_limit_changes c
  LEFT JOIN users u ON u.id=c.user_id WHERE u.id IS NULL;
-- CHECK violations:
SELECT 'users negative/split mismatch' AS report, count(*) FROM users
  WHERE deposit_balance<0 OR winning_balance<0
     OR balance<>deposit_balance+winning_balance;
SELECT 'bets invalid digit/stake/game' AS report, count(*) FROM bets
  WHERE digit NOT BETWEEN 0 AND 9 OR stake<=0
     OR game NOT IN ('sangam','chetak','super') OR is_crowd NOT IN (0,1);
SELECT 'rounds invalid' AS report, count(*) FROM rounds
  WHERE game NOT IN ('sangam','chetak','super')
     OR status NOT IN ('open','settled','void')
     OR total_entries<0 OR total_pool<0 OR payout_total<0
     OR ends_at<=starts_at;
SELECT 'wallet_txns split mismatch' AS report, count(*) FROM wallet_txns
  WHERE balance_after<>deposit_after+winning_after;
SELECT 'claims missing debit link' AS report, count(*) FROM withdrawals
  WHERE wallet_txn_id IS NULL AND status IN ('processing','approved','paid');
SELECT 'stuck processing claims >1h' AS report, count(*) FROM withdrawals
  WHERE status='processing'
    AND created_at < (extract(epoch from now())*1000)::bigint - 3600000;
SELECT 'overdue open rounds' AS report, count(*) FROM rounds
  WHERE status='open'
    AND result_ends_at < (extract(epoch from now())*1000)::bigint;
-- After review/remediation, validate one by one (each takes a brief
-- SHARE UPDATE EXCLUSIVE lock; run off-peak, one at a time):
-- ALTER TABLE wallet_txns VALIDATE CONSTRAINT wallet_txns_user_fk;
-- ... repeat for every NOT VALID constraint in 0005/0006/0007/0010.
SELECT conrelid::regclass AS table_name, conname
  FROM pg_constraint WHERE NOT convalidated ORDER BY 1,2;
