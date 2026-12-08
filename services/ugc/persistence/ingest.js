'use strict';

/**
 * Persist normalized provider results. This module does not call a provider
 * and does not read or write the budget ledger. Snapshot identity is the
 * source execution, so a later charge revision does not create another
 * observation and does not require the charge to be final.
 */
const { isExpired } = require('../policy/retention');
const { retiredVideoId } = require('../policy/youtubeRetainedIdentity');
const { withAccountWrite } = require('../accountWriteGate');
const UgcCreatorAccount = require('../../../models/UgcCreatorAccount');
const UgcProviderExecution = require('../../../models/UgcProviderExecution');
const UgcContent = require('../../../models/UgcContent');
const UgcContentAssociation = require('../../../models/UgcContentAssociation');
const UgcAccountMetricSnapshot = require('../../../models/UgcAccountMetricSnapshot');
const UgcContentMetricSnapshot = require('../../../models/UgcContentMetricSnapshot');
const { isMongoDuplicateKeyError } = require('../../../utils/mongoDuplicateKey');
const { SCHEMA_VERSION } = require('./schema');
const { validateContent, validateProfile } = require('./validate');
const { isUsablePermalink, validatePermalink } = require('../permalink');

const PROFILE_OPERATIONS = new Set(['instagram_profile', 'youtube_channel', 'youtube_metadata']);
const CONTENT_OPERATIONS = new Set(['instagram_content', 'instagram_content_history', 'youtube_uploads', 'youtube_metadata']);
const HISTORICAL_OPERATION = 'instagram_content_history';

function failure(code, message) {
  return { ok: false, code, message };
}

function availabilityMap(fields) {
  return Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, field.availability]));
}

async function loadContext(input, expected) {
  if (!input || !input.accountId || !input.sourceExecutionId) return failure('invalid_request', 'An account and source execution are required.');
  const observedAt = new Date(input.observedAt);
  if (Number.isNaN(observedAt.getTime())) return failure('invalid_timestamp', 'The observation time is not a valid timestamp.');
  const account = await UgcCreatorAccount.findById(input.accountId).lean();
  if (!account) return failure('account_unavailable', 'The tracked account is not active.');
  const execution = await UgcProviderExecution.findById(input.sourceExecutionId).lean();
  if (!execution) return failure('execution_not_found', 'The source execution does not exist.');
  if (String(execution.accountId) !== String(account._id) || execution.platform !== account.platform) {
    return failure('execution_mismatch', 'The source execution belongs to a different account.');
  }
  if (account.deletionStatus) return failure('account_deletion_in_progress', 'Data for this account is being removed.');
  const archivedBeforeExecution = account.status === 'archived'
    && account.archivedAt
    && execution.createdAt
    && new Date(execution.createdAt).getTime() <= new Date(account.archivedAt).getTime();
  if (account.status !== 'active' && !archivedBeforeExecution) return failure('account_unavailable', 'The tracked account is not active.');
  if (execution.status !== 'succeeded') return failure('execution_not_succeeded', 'Only a succeeded execution can be persisted.');
  if (!expected.has(execution.operation)) return failure('operation_mismatch', 'This execution operation does not produce that record.');
  return { ok: true, account, execution, observedAt };
}

async function insertSnapshot(model, filter, doc, session) {
  const existing = await model.findOne(filter).session(session).lean();
  if (existing) return { created: false, snapshot: existing };
  try {
    const [snapshot] = await model.create([doc], { session });
    return { created: true, snapshot: snapshot.toObject() };
  } catch (err) {
    if (session || !isMongoDuplicateKeyError(err)) throw err;
    return { created: false, snapshot: await model.findOne(filter).session(session).lean() };
  }
}

/**
 * A permanent link is only ever replaced by another valid link.
 *
 *  - An incoming null, empty or unavailable permalink changes nothing.
 *  - A usable stored link is kept when the provider omits it, and when the
 *    incoming link was only rebuilt from an identifier.
 *  - A provider-supplied link replaces a usable stored link only when it comes
 *    from the newest observation and differs from it.
 *  - A stored link that is missing or no longer validates is replaced by any
 *    valid incoming link.
 */
function permalinkUpdate(existing, spec, newest) {
  const incoming = spec.fields.permalink;
  if (!incoming || incoming.availability !== 'present' || typeof incoming.value !== 'string' || !incoming.value) return {};
  const context = { platform: existing.platform, platformContentId: existing.platformContentId };
  if (!validatePermalink(incoming.value, context).ok) return {};
  const source = spec.permalinkSource || null;
  const current = existing.permalink;
  const currentUsable = isUsablePermalink(current, context);
  if (!currentUsable) return { permalink: incoming, permalinkSource: source };
  if (current.value === incoming.value) return existing.permalinkSource || !source ? {} : { permalinkSource: source };
  if (newest && source === 'provider') return { permalink: incoming, permalinkSource: source };
  return {};
}

async function saveContent(spec, session) {
  const ids = spec.platform === 'youtube' ? [spec.platformContentId, retiredVideoId(spec.platformContentId)] : [spec.platformContentId];
  const filter = { platform: spec.platform, platformContentId: { $in: ids } };
  const existing = await UgcContent.findOne(filter).session(session);
  if (!existing) {
    try {
      const [created] = await UgcContent.create([spec.insert], { session });
      return { created: true, content: created.toObject() };
    } catch (err) {
      if (session || !isMongoDuplicateKeyError(err)) throw err;
      return saveContent(spec);
    }
  }
  if (existing.ownerPlatformAccountId && spec.ownerPlatformAccountId && existing.ownerPlatformAccountId !== spec.ownerPlatformAccountId) {
    return { conflict: true, content: existing.toObject() };
  }
  if (existing.deletionLockRef) return { conflict: true, contentDeleting: true, content: existing.toObject() };
  const set = {};
  const retired = spec.platform === 'youtube' && existing.youtubeMetadataRedactedAt;
  if (retired && isExpired(spec.observedAt, retired, 'metadata')) return { conflict: true, contentDeleting: true, content: existing.toObject() };
  if (retired) set.platformContentId = spec.platformContentId;
  const observed = spec.observedAt.getTime();
  if (!existing.ownerPlatformAccountId && spec.ownerPlatformAccountId) set.ownerPlatformAccountId = spec.ownerPlatformAccountId;
  if (observed < new Date(existing.firstDiscoveredAt).getTime()) {
    set.firstDiscoveredAt = spec.observedAt;
    set.firstSourceExecutionId = spec.sourceExecutionId;
  }
  const newest = observed >= new Date(existing.lastObservedAt).getTime();
  if (newest) {
    set.lastObservedAt = spec.observedAt;
    set.lastSourceExecutionId = spec.sourceExecutionId;
    if (spec.insert.officialCategory) set.officialCategory = spec.insert.officialCategory;
    if (spec.insert.nativeMetadata) set.nativeMetadata = spec.insert.nativeMetadata;
  }
  Object.assign(set, permalinkUpdate(existing, spec, newest));
  for (const name of ['title', 'caption', 'description', 'durationSeconds']) {
    const incoming = spec.fields[name];
    const current = existing[name];
    const incomingKnown = incoming.availability === 'present' || incoming.availability === 'zero';
    const currentKnown = current && (current.availability === 'present' || current.availability === 'zero');
    if (incomingKnown && (newest || !currentKnown)) set[name] = incoming;
  }
  if (spec.published.availability === 'present' && (newest || existing.publishedAtAvailability !== 'present')) {
    set.publishedAt = spec.published.value;
    set.publishedAtAvailability = 'present';
  }
  if (spec.kind.contentTypeAvailability === 'present' && (newest || existing.contentTypeAvailability !== 'present')) {
    set.contentType = spec.kind.contentType;
    set.contentTypeAvailability = 'present';
  }
  if (Object.keys(set).length > 0) {
    set.fieldAvailability = availabilityMap({
      title: set.title || existing.title,
      caption: set.caption || existing.caption,
      description: set.description || existing.description,
      permalink: set.permalink || existing.permalink,
      publishedAt: { availability: set.publishedAtAvailability || existing.publishedAtAvailability },
      durationSeconds: set.durationSeconds || existing.durationSeconds,
      contentType: { availability: set.contentTypeAvailability || existing.contentTypeAvailability },
      shortsClassification: existing.shortsClassification,
    });
    await UgcContent.updateOne({ _id: existing._id, deletionLockRef: null }, {
      $set: set, $inc: { associationRevision: 1 },
      ...(retired ? { $unset: { youtubeMetadataRedactedAt: 1 } } : {}),
    }, { session });
  }
  return { created: false, content: await UgcContent.findById(existing._id).session(session).lean() };
}

async function saveAssociation(spec, session) {
  const filter = { accountId: spec.accountId, contentId: spec.contentId };
  const linkPermit = await UgcContent.findOneAndUpdate(
    { _id: spec.contentId, deletionLockRef: null },
    { $inc: { associationRevision: 1 } },
    { new: true, session },
  ).select('_id').lean();
  if (!linkPermit) return { conflict: true, contentDeleting: true };
  const existing = await UgcContentAssociation.findOne(filter).session(session).lean();
  if (existing) {
    if (existing.relationship !== spec.relationship) return { conflict: true, association: existing };
    const set = {};
    if (spec.observedAt.getTime() < new Date(existing.firstObservedAt).getTime()) {
      set.firstObservedAt = spec.observedAt;
      set.firstSourceExecutionId = spec.sourceExecutionId;
    }
    if (spec.observedAt.getTime() >= new Date(existing.lastObservedAt).getTime()) {
      set.lastObservedAt = spec.observedAt;
      set.lastSourceExecutionId = spec.sourceExecutionId;
      if (spec.publishedAt) set.publishedAt = spec.publishedAt;
      if (spec.platform === 'youtube') set.trackedPlatformAccountId = spec.trackedPlatformAccountId;
    }
    if (Object.keys(set).length > 0) await UgcContentAssociation.updateOne({ _id: existing._id }, { $set: set }, { session });
    return { created: false, association: await UgcContentAssociation.findById(existing._id).session(session).lean() };
  }
  try {
    const [created] = await UgcContentAssociation.create([{
      accountId: spec.accountId,
      creatorId: spec.creatorId,
      contentId: spec.contentId,
      platform: spec.platform,
      trackedPlatformAccountId: spec.trackedPlatformAccountId,
      relationship: spec.relationship,
      collaboratorOwned: spec.collaboratorOwned,
      relationshipEvidence: spec.relationship === 'owned'
        ? 'owner_id_matches_tracked_account'
        : spec.relationship === 'collaborator'
          ? 'owner_id_differs_from_tracked_account'
          : 'owner_id_absent',
      publishedAt: spec.publishedAt,
      firstObservedAt: spec.observedAt,
      lastObservedAt: spec.observedAt,
      firstSourceExecutionId: spec.sourceExecutionId,
      lastSourceExecutionId: spec.sourceExecutionId,
    }], { session });
    return { created: true, association: created.toObject() };
  } catch (err) {
    if (session || !isMongoDuplicateKeyError(err)) throw err;
    return saveAssociation(spec);
  }
}

async function youtubePayloadCurrent(context, session) {
  if (context.account.platform !== 'youtube') return true;
  const account = await UgcCreatorAccount.findById(context.account._id)
    .select('youtubeMetadataRedactedAt').session(session).lean();
  if (account?.youtubeMetadataRedactedAt && isExpired(context.observedAt, account.youtubeMetadataRedactedAt, 'metadata')) return false;
  return UgcProviderExecution.exists({ _id: context.execution._id, youtubePayloadRedactedAt: null }).session(session);
}

async function persistAccountMetrics(input) {
  const context = await loadContext(input, PROFILE_OPERATIONS);
  if (!context.ok) return context;
  const validated = validateProfile(input.profile, context.account);
  if (!validated.ok) return validated;
  const saved = await withAccountWrite(context.account._id, async (session) => {
    if (!(await youtubePayloadCurrent(context, session))) return null;
    const stored = await insertSnapshot(
      UgcAccountMetricSnapshot,
      { sourceExecutionId: context.execution._id, accountId: context.account._id },
      {
        schemaVersion: SCHEMA_VERSION,
        accountId: context.account._id,
        creatorId: context.account.creatorId,
        platform: context.account.platform,
        platformAccountId: context.account.platformAccountId,
        provider: input.profile.provider,
        observedAt: context.observedAt,
        sourceExecutionId: context.execution._id,
        ...validated.metrics,
      },
      session,
    );
    if (context.account.platform === 'youtube') {
      await UgcCreatorAccount.updateOne({ _id: context.account._id }, { $max: { youtubeProfileObservedAt: context.observedAt } }, { session });
    }
    return stored;
  }, { allowArchived: context.account.platform !== 'youtube' });
  if (!saved) return failure('account_deletion_in_progress', 'Data for this account is being removed.');
  return { ok: true, created: saved.created, replayed: !saved.created, snapshot: saved.snapshot };
}

async function persistContentItem(input) {
  const context = await loadContext(input, CONTENT_OPERATIONS);
  if (!context.ok) return context;
  const validated = validateContent(input.content, context.account);
  if (!validated.ok) return validated;
  // A historical import is tagged on first discovery. It is queued for video classification and is not caption-classified here.
  const historical = context.execution.operation === HISTORICAL_OPERATION;
  const fields = {
    title: validated.title,
    caption: validated.caption,
    description: validated.description,
    permalink: validated.permalink,
    durationSeconds: validated.duration,
  };
  const persist = () => withAccountWrite(context.account._id, async (session) => {
    if (!(await youtubePayloadCurrent(context, session))) return null;
    const saved = await saveContent({
      platform: context.account.platform,
      platformContentId: validated.platformContentId,
      ownerPlatformAccountId: validated.ownerPlatformAccountId,
      observedAt: context.observedAt,
      sourceExecutionId: context.execution._id,
      kind: validated.kind,
      fields,
      permalinkSource: validated.permalinkSource,
      published: validated.published,
      insert: {
        schemaVersion: SCHEMA_VERSION,
        platform: context.account.platform,
        platformContentId: validated.platformContentId,
        ...(context.account.platform === 'youtube' && input.content.officialCategory ? { officialCategory: input.content.officialCategory } : {}),
        ...(context.account.platform === 'youtube' && input.content.nativeMetadata ? { nativeMetadata: input.content.nativeMetadata } : {}),
        ownerPlatformAccountId: validated.ownerPlatformAccountId,
        contentType: validated.kind.contentType,
        contentTypeAvailability: validated.kind.contentTypeAvailability,
        shortsClassification: validated.kind.shortsClassification,
        title: validated.title,
        caption: validated.caption,
        description: validated.description,
        permalink: validated.permalink,
        permalinkSource: validated.permalinkSource,
        publishedAt: validated.published.value,
        publishedAtAvailability: validated.published.availability,
        durationSeconds: validated.duration,
        firstDiscoveredAt: context.observedAt,
        lastObservedAt: context.observedAt,
        provider: input.content.provider,
        collectionSource: historical ? 'historical_backfill' : null,
        firstSourceExecutionId: context.execution._id,
        lastSourceExecutionId: context.execution._id,
        fieldAvailability: availabilityMap({
          title: validated.title,
          caption: validated.caption,
          description: validated.description,
          permalink: validated.permalink,
          publishedAt: validated.published,
          durationSeconds: validated.duration,
          contentType: { availability: validated.kind.contentTypeAvailability },
          shortsClassification: validated.kind.shortsClassification,
        }),
      },
    }, session);
    if (saved.conflict) return failure(saved.contentDeleting ? 'content_deletion_in_progress' : 'identity_conflict', saved.contentDeleting ? 'The post is being removed and cannot be linked.' : 'The stored content owner does not match this observation.');
    if (input.interruptAfter === 'content') {
      throw Object.assign(new Error('Persistence stopped after the content record.'), { code: 'interrupted' });
    }
    const associated = await saveAssociation({
      accountId: context.account._id,
      creatorId: context.account.creatorId,
      contentId: saved.content._id,
      platform: context.account.platform,
      trackedPlatformAccountId: context.account.platformAccountId,
      relationship: validated.relationship,
      collaboratorOwned: validated.collaboratorOwned,
      publishedAt: saved.content.publishedAt,
      observedAt: context.observedAt,
      sourceExecutionId: context.execution._id,
    }, session);
    if (associated.conflict) return failure(associated.contentDeleting ? 'content_deletion_in_progress' : 'ownership_conflict', associated.contentDeleting ? 'The post is being removed and cannot be linked.' : 'The stored account relationship does not match this observation.');
    if (input.interruptAfter === 'association') {
      throw Object.assign(new Error('Persistence stopped after the account association.'), { code: 'interrupted' });
    }
    const snapshot = await insertSnapshot(
      UgcContentMetricSnapshot,
      { sourceExecutionId: context.execution._id, contentId: saved.content._id },
      {
        schemaVersion: SCHEMA_VERSION,
        contentId: saved.content._id,
        accountId: context.account._id,
        creatorId: context.account.creatorId,
        observedAt: context.observedAt,
        sourceExecutionId: context.execution._id,
        ...validated.metrics,
      },
      session,
    );
    if (input.interruptAfter === 'snapshot') {
      throw Object.assign(new Error('Persistence stopped after the metric snapshot.'), { code: 'interrupted' });
    }
    return {
      ok: true,
      created: snapshot.created,
      replayed: !snapshot.created,
      contentCreated: saved.created === true,
      content: saved.content,
      association: associated.association,
      snapshot: snapshot.snapshot,
    };
  }, { allowArchived: context.account.platform !== 'youtube' });
  let result;
  try {
    result = await persist();
  } catch (error) {
    // Another account may have inserted the same shared post in a concurrent transaction.
    if (!isMongoDuplicateKeyError(error)) throw error;
    result = await persist();
  }
  if (!result) return failure('account_deletion_in_progress', 'Data for this account is being removed.');
  if (!result.ok) return result;
  const saved = { created: result.contentCreated, content: result.content };
  if (historical || (saved.content && saved.content.collectionSource === 'historical_backfill')) {
    const { collectionAllowsQueue } = require('../classification/historicalQueue');
    if (historical && !(await collectionAllowsQueue(context.execution))) {
      // The administrator confirmed this collection without automatic classification. The post is stored only.
      result.classificationEligibility = {
        ok: true,
        eligible: false,
        recorded: false,
        reason: 'historical_classification_not_requested',
        liveSubmission: 'disabled',
      };
    } else if (saved.created === true && saved.content) {
      try {
        const { enqueueHistoricalClassification } = require('../classification/historicalQueue');
        result.classificationEligibility = await enqueueHistoricalClassification(saved.content);
      } catch (err) {
        result.classificationEligibility = { ok: false, eligible: false, recorded: false, code: 'eligibility_not_recorded', liveSubmission: 'disabled' };
      }
    } else if (saved.content && saved.content.platform === 'instagram') {
      // The post was stored before this collection (for example by a latest-posts fetch). Queueing is idempotent on
      // content id, so a post that already has an attempt keeps it and a post that never got one joins the queue now.
      try {
        const { enqueueHistoricalClassification } = require('../classification/historicalQueue');
        result.classificationEligibility = await enqueueHistoricalClassification(saved.content);
      } catch (err) {
        result.classificationEligibility = { ok: false, eligible: false, recorded: false, code: 'eligibility_not_recorded', liveSubmission: 'disabled' };
      }
    } else {
      result.classificationEligibility = {
        ok: true,
        eligible: false,
        recorded: false,
        reason: 'historical_video_queue',
        state: 'queued',
        liveSubmission: 'disabled',
      };
    }
  } else if (saved.content && ['instagram', 'youtube'].includes(saved.content.platform)) {
    try {
      const { noteIngestedContent } = require('../classification/eligibility');
      result.classificationEligibility = await noteIngestedContent(saved.content);
    } catch (err) {
      result.classificationEligibility = { ok: false, eligible: false, recorded: false, code: 'eligibility_not_recorded', liveSubmission: 'disabled' };
    }
  }
  return result;
}

async function persistNormalizedResult(input) {
  const content = Array.isArray(input && input.content) ? input.content : [];
  let accountSnapshot = null;
  if (input && input.profile) {
    accountSnapshot = await persistAccountMetrics(input);
    if (!accountSnapshot.ok) return accountSnapshot;
  }
  const contentResults = [];
  for (const item of content) {
    contentResults.push(await persistContentItem({ ...input, content: item }));
  }
  const failed = contentResults.find((result) => !result.ok);
  if (failed && !accountSnapshot) return { ...failed, contentResults };
  return {
    ok: contentResults.every((result) => result.ok),
    accountSnapshot,
    contentResults,
  };
}

module.exports = {
  persistAccountMetrics,
  persistContentItem,
  persistNormalizedResult,
};
