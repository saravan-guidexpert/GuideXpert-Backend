'use strict';

/**
 * Ingest the allow-listed local validation executions. This command does not
 * load the application environment, does not read provider credentials, and
 * does not call a provider. Pass --apply to write. The default is a dry run.
 *
 *   UGC_VALIDATION_DATABASE=ugc_validation node scripts/ugcIngestExecutions.js
 *   UGC_VALIDATION_DATABASE=ugc_validation node scripts/ugcIngestExecutions.js --apply
 */
const mongoose = require('mongoose');
require('../config/mongooseSafety');
const UgcProviderExecution = require('../models/UgcProviderExecution');
const UgcContent = require('../models/UgcContent');
const UgcContentAssociation = require('../models/UgcContentAssociation');
const UgcAccountMetricSnapshot = require('../models/UgcAccountMetricSnapshot');
const UgcContentMetricSnapshot = require('../models/UgcContentMetricSnapshot');
const UgcIngestion = require('../models/UgcIngestion');
const { assertIngestionTarget } = require('../services/ugc/ingestion/target');
const { ingestExecutions } = require('../services/ugc/ingestion/orchestrator');
const { verifyRequiredIndexes } = require('../services/ugc/validation/indexes');
const { validationConnectOptions } = require('../services/ugc/validation/connectValidationDb');

function executionIds() {
  const ids = [];
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] === '--execution' && process.argv[index + 1]) ids.push(process.argv[index + 1]);
  }
  return ids;
}

function previewRow(id, row) {
  if (!row) return { id, missing: true };
  const content = row.result && Array.isArray(row.result.content) ? row.result.content : [];
  return {
    id,
    operation: row.operation,
    executionStatus: row.status,
    profileObservedAt: row.result && row.result.profile ? row.result.profile.retrievedAt || null : null,
    contentCount: content.length,
    contentObservedAt: content[0] ? content[0].retrievedAt || null : null,
  };
}

function publicResult(result) {
  return {
    ok: result.ok,
    status: result.status || null,
    replayed: Boolean(result.replayed),
    code: result.code || (result.ingestion && result.ingestion.error ? result.ingestion.error.code : null),
  };
}

async function main() {
  process.env.UGC_VALIDATION_DATABASE = process.env.UGC_VALIDATION_DATABASE || 'ugc_validation';
  const target = assertIngestionTarget(process.env, executionIds());
  const apply = process.argv.includes('--apply');
  await mongoose.connect(target.uri, validationConnectOptions());
  try {
    if (mongoose.connection.name !== 'ugc_validation') {
      throw Object.assign(new Error('Refusing a database that is not ugc_validation.'), { code: 'database_mismatch' });
    }
    const indexes = await verifyRequiredIndexes(mongoose.connection.db);
    if (!indexes.ok) {
      process.stdout.write(`${JSON.stringify({ ok: false, stage: 'indexes', missing: indexes.missing })}\n`);
      process.exitCode = 2;
      return;
    }
    const rows = await UgcProviderExecution.find({ _id: { $in: target.executionIds } }).lean();
    const preview = target.executionIds.map((id) => previewRow(id, rows.find((row) => String(row._id) === id)));
    if (!apply) {
      process.stdout.write(`${JSON.stringify({ ok: preview.every((row) => !row.missing), mode: 'dry-run', preview }, null, 2)}\n`);
      if (preview.some((row) => row.missing)) process.exitCode = 2;
      return;
    }
    const ingested = await ingestExecutions(target.executionIds, {
      workerId: 'ugc-backfill',
      limit: target.executionIds.length,
    });
    const counts = {
      accountSnapshots: await UgcAccountMetricSnapshot.countDocuments(),
      instagramContent: await UgcContent.countDocuments({ platform: 'instagram' }),
      youtubeContent: await UgcContent.countDocuments({ platform: 'youtube' }),
      associations: await UgcContentAssociation.countDocuments(),
      contentSnapshots: await UgcContentMetricSnapshot.countDocuments(),
      completedIngestions: await UgcIngestion.countDocuments({ status: 'completed' }),
    };
    process.stdout.write(`${JSON.stringify({
      ok: ingested.ok,
      mode: 'apply',
      results: ingested.results.map(publicResult),
      counts,
    }, null, 2)}\n`);
    if (!ingested.ok) process.exitCode = 2;
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch((err) => {
    process.stderr.write(`${err && err.code ? err.code : 'ingestion_failed'}\n`);
    process.exit(2);
  });
}
