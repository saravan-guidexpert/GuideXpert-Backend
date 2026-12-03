'use strict';

/**
 * Controlled UGC validation. The default command is a dry run: a disposable
 * database, no .env load, and no provider request. `--live` stays refused
 * until every approval variable is present and the database is local.
 */
const { runDry, runLive } = require('../services/ugc/validation/runner');

async function main() {
  const result = process.argv.includes('--live') ? await runLive(process.env) : await runDry();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  process.exit(result.ok ? 0 : 2);
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`${err && err.code ? err.code : 'validation_failed'}\n`);
    process.exit(2);
  });
}
