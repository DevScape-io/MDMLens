'use strict';

// Writes a consistent copy of the relay database for backups:
//   node lib/relay/snapshot.js        → <DATA_DIR>/relay-snapshot.sqlite
// The deploy helper runs this inside the live container before it archives
// /data, then leaves the live relay.db (and its -wal and -shm files) out of the
// archive. Exit codes: 0 written, 3 there is no relay database yet, 1 failed.

const fs = require('fs');
const path = require('path');
const store = require('./store');

if (require.main === module) {
  const dataDir = process.env.DATA_DIR || '/data';
  if (!fs.existsSync(path.join(dataDir, store.DB_FILE))) {
    console.log('[relay] No relay database yet; nothing to snapshot');
    process.exit(3);
  }
  try {
    const s = store.open({ dataDir });
    const file = s.snapshot();
    s.close();
    console.log(`[relay] Snapshot written: ${file} (${fs.statSync(file).size} bytes)`);
  } catch (err) {
    console.error(`[relay] Snapshot failed: ${err.message}`);
    process.exit(1);
  }
}
