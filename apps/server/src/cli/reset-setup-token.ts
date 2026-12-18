import { loadConfig } from '../config.js';
import { createDatabase } from '../db/index.js';
import { resetSetupToken } from '../services/server-setup.js';

async function main() {
  const config = loadConfig();
  const dbHandle = createDatabase(config.databaseUrl);
  try {
    // Only ensure the 1-row server_state table exists instead of running full DDL migrations.
    await dbHandle.sql.unsafe(`
      CREATE TABLE IF NOT EXISTS server_state (
        id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        default_team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
        setup_token_hash TEXT,
        setup_token_expires_at TIMESTAMPTZ,
        setup_completed_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const { setupToken, expiresAt, adminSetupUrl } = await resetSetupToken(
      dbHandle.db,
      config,
    );
    console.log('====================================================================');
    console.log('  TBoat Single-Company Setup Token Rotated');
    console.log(`  Setup Token : ${setupToken}`);
    console.log(`  Admin URL   : ${adminSetupUrl}`);
    console.log(`  Expires At  : ${expiresAt.toISOString()}`);
    console.log('====================================================================');
  } finally {
    await dbHandle.close();
  }
}

main().catch((err) => {
  console.error(
    'Failed to reset TBoat setup token:',
    err instanceof Error ? err.message : String(err),
  );
  process.exit(1);
});
