#!/usr/bin/env bash
set -u
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO"
if [ ! -f /tmp/atomic-pg/run.mjs ]; then
  mkdir -p /tmp/atomic-pg/home
  cd /tmp/atomic-pg
  bun init -y >/dev/null 2>&1 || true
  bun add embedded-postgres >/tmp/atomic-pg/install.log 2>&1
  bun pm trust @embedded-postgres/linux-x64 >>/tmp/atomic-pg/install.log 2>&1
  cat > run.mjs <<'EOF'
import EmbeddedPostgres from 'embedded-postgres';
import { writeFileSync, existsSync } from 'node:fs';
const pg = new EmbeddedPostgres({databaseDir:'/tmp/atomic-pg/data',user:'postgres',password:'postgres',port:55432,persistent:false});
await pg.initialise(); await pg.start(); await pg.createDatabase('number_game_atomic_test');
writeFileSync('/tmp/atomic-pg/ready','ready');
while(!existsSync('/tmp/atomic-pg/stop')) await new Promise(r=>setTimeout(r,500));
await pg.stop();
EOF
fi
cd "$REPO"
rm -rf /tmp/atomic-pg/data /tmp/atomic-pg/ready /tmp/atomic-pg/stop
chown -R nobody:nogroup /tmp/atomic-pg
nohup su nobody -s /bin/bash -c 'cd /tmp/atomic-pg && HOME=/tmp/atomic-pg/home bun run.mjs' >/tmp/atomic-pg/runner.log 2>&1 &
for i in $(seq 1 90); do [ -f /tmp/atomic-pg/ready ] && break; sleep 1; done
if [ ! -f /tmp/atomic-pg/ready ]; then cat /tmp/atomic-pg/runner.log; exit 1; fi
DATABASE_URL='postgresql://postgres:postgres@127.0.0.1:55432/number_game_atomic_test' "$@"
code=$?
touch /tmp/atomic-pg/stop
exit $code
