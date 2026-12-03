'use strict';

/**
 * Instagram operational synchronization plan.
 * The default command prints the plan. --execute and --approve both refuse
 * before a database connection, a credential read, or an Actor request.
 */
const { runCli } = require('../services/ugc/execution/instagramReconciliation');

if (require.main === module) {
  const result = runCli(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(result.body)}\n`);
  process.exit(result.exitCode);
}
