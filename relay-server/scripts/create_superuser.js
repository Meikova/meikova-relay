#!/usr/bin/env node
'use strict';

/**
 * Meikova Relay - Safe Superuser Provisioning CLI
 * Creates or updates a superuser account (role='superuser') in the active DB
 * (Turso Cloud SQLite if configured in .env, or local SQLite WAL via --db-path).
 *
 * Usage:
 *   SUPERUSER_PASSWORD="..." node relay-server/scripts/create_superuser.js --username superuser
 *   node relay-server/scripts/create_superuser.js --username superuser --password "..." --db-path ./relay-server/meikova_relay.db
 */

const path = require('path');

function parseArgs(argv) {
  const args = {
    username: process.env.SUPERUSER_USERNAME || 'superuser',
    password: process.env.SUPERUSER_PASSWORD || '',
    email: process.env.SUPERUSER_EMAIL || null,
    displayName: process.env.SUPERUSER_DISPLAY_NAME || 'Superuser',
    dbPath: null
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === '--username' && v) { args.username = v; i++; }
    else if (k === '--password' && v) { args.password = v; i++; }
    else if (k === '--email' && v) { args.email = v; i++; }
    else if (k === '--display-name' && v) { args.displayName = v; i++; }
    else if (k === '--db-path' && v) { args.dbPath = v; i++; }
  }
  return args;
}

async function main() {
  const opts = parseArgs(process.argv);
  if (!opts.password || opts.password.length < 6) {
    console.error('[ERROR] Missing password (pass --password or set SUPERUSER_PASSWORD env var, min 6 chars).');
    process.exit(1);
  }
  if (opts.dbPath) {
    process.env.DB_PATH = path.resolve(opts.dbPath);
  }
  const DB = require(path.join(__dirname, '..', 'db'));
  await DB.init(opts.dbPath ? { dbPath: path.resolve(opts.dbPath) } : undefined);
  const adapter = DB.getAdapterInfo();
  const created = await DB.ensureSuperuser({
    username: opts.username,
    password: opts.password,
    email: opts.email,
    displayName: opts.displayName
  });
  const auth = await DB.authenticateUser(opts.username, opts.password);
  if (!auth || !DB.isSuperuser(auth.user)) {
    console.error('[ERROR] Superuser verification failed after creation.');
    await DB.close();
    process.exit(1);
  }
  await DB.deleteSession(auth.token);
  console.log(`[OK] Superuser '${created.username}' (${created.updated ? 'updated' : 'created'}) in ${adapter.type} (${adapter.url}) | role=${auth.user.role}`);
  await DB.close();
}

main().catch((err) => {
  console.error('[ERROR]', err.message);
  process.exit(1);
});
