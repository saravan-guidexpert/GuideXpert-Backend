'use strict';

const fs = require('fs');
const { LIMITS } = require('./limits');
const { signatureOf } = require('./security');
const { planMediaDownload } = require('./acquire');
const { createJob, jobFile, removeJob, directoryBytes } = require('./storage');
const { probeMedia, extractFrames, prepareStill, extractAudio } = require('./process');
const { transcribeAudio, estimateTranscriptionUsd } = require('./transcribe');
const { buildEvidencePackage, withinStorageLimit, readImagesForRequest } = require('./packageEvidence');
const { admitMultimedia } = require('./cost');

const inflight = new Set();
let slots = 0;

function bypassReason(stored) {
  if (!stored) return null;
  if (stored.classification) return 'stored_classification';
  if (stored.humanReviewed) return 'human_reviewed';
  if (stored.leaseActive) return 'processing_lease';
  if (stored.attempt && (stored.attempt.submissionStarted === true || stored.attempt.status !== 'pending')) return 'existing_attempt';
  return null;
}

function result(fields, report) {
  return {
    ok: true,
    downloaded: false,
    providerCalls: 0,
    attemptConsumed: false,
    transcriptionSubmitted: false,
    liveSubmission: 'disabled',
    report,
    ...fields,
  };
}

async function copyLocal(source, directory, name) {
  const header = Buffer.alloc(16);
  const handle = fs.openSync(source, 'r');
  try { fs.readSync(handle, header, 0, 16, 0); } finally { fs.closeSync(handle); }
  const signature = signatureOf(header);
  if (!signature) return { ok: false, code: 'content_type_rejected' };
  const size = fs.statSync(source).size;
  if (size > LIMITS.maxVideoBytes) return { ok: false, code: 'file_too_large', size };
  const target = jobFile(directory, name);
  fs.copyFileSync(source, target);
  return { ok: true, file: target, signature, size };
}

async function prepareMultimedia(input = {}, options = {}) {
  const reason = bypassReason(input.stored);
  if (reason) {
    return result({ bypassed: true, reason, operationalState: 'classified' }, null);
  }
  const identity = `${input.platform || 'instagram'}:${input.platformContentId || 'missing'}`;
  if (!input.platformContentId || inflight.has(identity) || slots >= LIMITS.maxConcurrentJobs) {
    return { ok: false, code: 'duplicate_job', operationalState: 'waiting_for_evidence', attemptConsumed: false, providerCalls: 0 };
  }
  slots += 1;
  inflight.add(identity);
  const job = createJob();
  const report = {
    directoryCreated: true,
    directory: job.id,
    bytesAcquired: 0,
    frames: 0,
    audioExtracted: false,
    cleanupAttempted: false,
    cleanupResult: null,
    remaining: null,
  };
  try {
    if (input.platform === 'youtube') return result({ operationalState: 'human_review_required', reason: 'youtube_not_classified' }, report);
    let localSource = input.localSource;
    let localSlides = Array.isArray(input.localSlides) ? input.localSlides.slice() : [];
    if (input.remoteUrl && !localSource) {
      const { acquireApprovedMedia } = require('./acquire');
      const plan = await planMediaDownload(input.remoteUrl, {
        ...options,
        approvedDownload: options.approvedDownload === true || admitMultimedia({}, options.env || process.env).admitted,
      });
      if (!plan.downloads) return result({ operationalState: 'media_unavailable', reason: plan.code }, report);
      const acquired = await acquireApprovedMedia(input.remoteUrl, {
        ...options,
        approvedDownload: true,
      });
      if (!acquired.ok || !acquired.body) {
        return result({ operationalState: 'media_unavailable', reason: acquired.code || 'media_unavailable' }, report);
      }
      localSource = jobFile(job.directory, `remote-source${acquired.extension || '.bin'}`);
      fs.writeFileSync(localSource, acquired.body);
      report.bytesAcquired = acquired.bytes || acquired.body.length;
    }
    if (!localSource && !localSlides.length) {
      return result({ operationalState: 'media_unavailable', reason: 'media_not_stored' }, report);
    }
    const contentType = input.contentType || 'unknown';
    let frames = [];
    let slides = [];
    let audio = { present: false };
    let probe = null;
    if (contentType === 'reel' || contentType === 'video') {
      const copied = await copyLocal(localSource, job.directory, 'source.mp4');
      if (!copied.ok) return result({ operationalState: 'human_review_required', reason: copied.code }, report);
      report.bytesAcquired = Math.max(report.bytesAcquired, copied.size);
      probe = await probeMedia(copied.file, options);
      if (!probe.valid || probe.durationSeconds == null) return result({ operationalState: 'human_review_required', reason: 'invalid_media' }, report);
      if (probe.durationSeconds > LIMITS.maxDurationSeconds) return result({ operationalState: 'human_review_required', reason: 'duration_exceeds_limit' }, report);
      const extracted = await extractFrames(copied.file, job.directory, probe, options);
      if (!extracted.ok) return result({ operationalState: 'human_review_required', reason: extracted.code }, report);
      frames = extracted.frames;
      report.frames = frames.length;
      audio = await extractAudio(copied.file, job.directory, probe, options);
      if (!audio.ok) return result({ operationalState: 'human_review_required', reason: audio.code }, report);
      report.audioExtracted = Boolean(audio.file);
    } else if (contentType === 'carousel') {
      const sources = localSlides;
      const selected = sources.slice(0, LIMITS.maxCarouselSlides);
      for (let index = 0; index < selected.length; index += 1) {
        const copied = await copyLocal(selected[index], job.directory, `slide-${index + 1}`);
        if (!copied.ok) return result({ operationalState: 'human_review_required', reason: copied.code }, report);
        const still = await prepareStill(copied.file, job.directory, `slide-${index + 1}.jpg`, options);
        if (!still.ok) return result({ operationalState: 'human_review_required', reason: still.code }, report);
        slides.push({ id: `image:${index}`, file: still.file, kind: 'image' });
        report.bytesAcquired += copied.size;
      }
      report.frames = slides.length;
    } else {
      const copied = await copyLocal(localSource, job.directory, 'source-image');
      if (!copied.ok) return result({ operationalState: 'human_review_required', reason: copied.code }, report);
      const still = await prepareStill(copied.file, job.directory, 'source-image.jpg', options);
      if (!still.ok) return result({ operationalState: 'human_review_required', reason: still.code }, report);
      slides = [{ id: 'image:0', file: still.file, kind: 'image' }];
      report.bytesAcquired = Math.max(report.bytesAcquired, copied.size);
      report.frames = 1;
    }
    const storage = withinStorageLimit(job.directory);
    if (!storage.ok) return result({ operationalState: 'human_review_required', reason: 'storage_limit' }, report);
    const transcription = audio.speechLikely
      ? await transcribeAudio(audio.file, {
        durationSeconds: probe && probe.durationSeconds,
        approvedTranscription: options.approvedTranscription === true
          || (options.env || process.env).UGC_TRANSCRIPTION_ENABLED === 'true',
        env: options.env,
        fetch: options.fetch,
        transcribe: options.transcribe,
      })
      : { submitted: false, code: audio.present ? 'not_required' : 'audio_stream_missing' };
    const packaged = buildEvidencePackage({
      platform: input.platform,
      platformContentId: input.platformContentId,
      caption: input.caption,
      captionText: typeof input.caption === 'string' ? input.caption : input.captionText,
      contentType,
      frames,
      slides,
      slidesKnown: localSlides.length,
      transcript: transcription && transcription.ok && transcription.text
        ? transcription.text
        : null,
      audio,
    });
    const admission = admitMultimedia({
      images: frames.length || slides.length,
      width: probe && probe.width,
      height: probe && probe.height,
      transcriptionUsd: audio.speechLikely ? estimateTranscriptionUsd(probe.durationSeconds).maximumUsd : 0,
    }, options.env || process.env);
    const needsReview = (Boolean(audio.speechLikely) && !(transcription && transcription.ok))
      || packaged.evidence.missingEvidence.length > 0;
    const images = readImagesForRequest([...frames, ...slides]);
    return result({
      operationalState: needsReview ? 'human_review_required' : 'ready_for_classification',
      reason: audio.speechLikely && !(transcription && transcription.ok) ? 'speech_transcript_required' : null,
      evidence: packaged.evidence,
      images,
      probe,
      audio: { present: audio.present, speechLikely: Boolean(audio.speechLikely), nearSilence: Boolean(audio.nearSilence) },
      transcription,
      transcriptionSubmitted: Boolean(transcription && transcription.submitted),
      admission,
      storageBytes: directoryBytes(job.directory),
    }, report);
  } catch (error) {
    return result({
      operationalState: 'human_review_required',
      reason: error.code || 'processing_failed',
    }, report);
  } finally {
    report.cleanupAttempted = true;
    try {
      removeJob(job.directory);
      report.cleanupResult = 'removed';
      report.operationalCleanupState = 'cleanup_completed';
    } catch {
      report.cleanupResult = 'failed';
      report.operationalCleanupState = 'cleanup_failed';
    }
    report.remaining = fs.existsSync(job.directory) ? 1 : 0;
    slots -= 1;
    inflight.delete(identity);
  }
}

module.exports = {
  bypassReason,
  prepareMultimedia,
};
