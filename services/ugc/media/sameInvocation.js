'use strict';

const fs = require('fs');
const path = require('path');
const { claimMediaHandoff, discardMediaHandoff } = require('./handoff');
const { acquireApprovedMedia } = require('./acquire');
const { prepareMultimedia } = require('./prepare');
const { admitMultimedia } = require('./cost');
const { enqueueClassification } = require('../classification/lifecycle');
const { classificationWritesBlocked } = require('../classification/writeGate');
const { createJob, jobFile, removeJob } = require('./storage');

/**
 * Same-invocation multimedia path for Vercel: claim ephemeral handoff URLs,
 * download into /tmp, prepare evidence, enqueue classification. Does not call
 * OpenAI unless a later classification pass is admitted separately.
 */
async function processSameInvocationMultimedia(content, options = {}) {
  const env = options.env || process.env;
  if (!content || content.platform !== 'instagram' || !content.platformContentId) {
    return { ok: false, code: 'content_required', processed: false };
  }
  if (classificationWritesBlocked(env, options)) {
    return { ok: false, code: 'persistent_validation_database', processed: false };
  }
  const admission = admitMultimedia({}, env);
  if (!admission.admitted) {
    return { ok: false, code: 'multimedia_not_admitted', processed: false, admission };
  }
  const claimed = claimMediaHandoff('instagram', content.platformContentId, { consume: true });
  if (!claimed.ok || !claimed.items.length) {
    return { ok: false, code: claimed.code || 'media_handoff_missing', processed: false };
  }
  const job = createJob();
  const localPaths = [];
  try {
    for (let index = 0; index < claimed.items.length; index += 1) {
      const item = claimed.items[index];
      const acquired = await acquireApprovedMedia(item.url, {
        ...options,
        env,
        approvedDownload: true,
        fetch: options.fetch,
      });
      if (!acquired.ok || !acquired.body) {
        discardMediaHandoff('instagram', content.platformContentId);
        return { ok: false, code: acquired.code || 'media_unavailable', processed: false, admission };
      }
      const name = `source-${index}${acquired.extension || '.bin'}`;
      const target = jobFile(job.directory, name);
      fs.writeFileSync(target, acquired.body);
      localPaths.push(target);
    }
    const contentType = content.contentType || claimed.contentType || 'reel';
    const prepared = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: content.platformContentId,
      contentType,
      caption: content.caption || (content.title && content.title.value) || '',
      localSource: localPaths[0],
      localSlides: contentType === 'carousel' ? localPaths : [],
      stored: options.stored,
    }, { ...options, env, approvedDownload: true, approvedTranscription: env.UGC_TRANSCRIPTION_ENABLED === 'true' });

    if (!prepared.ok || !prepared.evidence) {
      return {
        ok: false,
        code: prepared.reason || prepared.code || 'multimedia_prepare_failed',
        processed: false,
        admission,
        prepare: prepared,
      };
    }

    const enqueued = await enqueueClassification({
      contentId: content._id || content.contentId,
      platform: 'instagram',
      platformContentId: content.platformContentId,
    }, prepared.evidence, { env, approvedValidationWrite: true });

    return {
      ok: enqueued.ok !== false,
      processed: enqueued.ok !== false,
      code: enqueued.code || null,
      duplicate: enqueued.duplicate === true,
      attempt: enqueued.attempt || null,
      admission,
      prepare: {
        operationalState: prepared.operationalState,
        transcriptionSubmitted: prepared.transcriptionSubmitted === true,
      },
    };
  } finally {
    try { removeJob(job.directory); } catch { /* ignore */ }
  }
}

module.exports = {
  processSameInvocationMultimedia,
};
