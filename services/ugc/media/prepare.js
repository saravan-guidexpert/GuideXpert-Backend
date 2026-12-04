'use strict';

const fs = require('fs');
const { LIMITS, WORST_CASE_STILL, scaledImageDimensions } = require('./limits');
const { signatureOf } = require('./security');
const { planMediaDownload } = require('./acquire');
const { createJob, jobFile, removeJob, directoryBytes } = require('./storage');
const { probeMedia, extractFrames, prepareStill, extractAudio } = require('./process');
const { transcribeAudio, estimateTranscriptionUsd } = require('./transcribe');
const { buildEvidencePackage, withinStorageLimit, readImagesForRequest } = require('./packageEvidence');
const { admitMultimedia } = require('./cost');
const { boundedTextTokens } = require('../classification/openai');

/**
 * Distinct, privacy-safe transcript states. Never contains transcript text.
 * not_applicable | not_required | not_attempted | failed | received_empty | received_text
 */
function transcriptState(audio, transcription) {
  if (!audio || !audio.present) return 'not_applicable';
  if (!audio.speechLikely) return 'not_required';
  if (!transcription || transcription.submitted !== true) return 'not_attempted';
  if (!transcription.ok) return 'failed';
  const text = typeof transcription.text === 'string' ? transcription.text.replace(/\s+/g, ' ').trim() : '';
  return text ? 'received_text' : 'received_empty';
}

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
      const durationBound = Math.min(LIMITS.maxDurationSeconds, Number(options.maxDurationSeconds) > 0 ? Number(options.maxDurationSeconds) : Infinity);
      // The bound applies before frames, audio or transcription are produced, so nothing is bought for media that will not be classified.
      if (probe.durationSeconds > durationBound) return result({ operationalState: 'human_review_required', reason: 'duration_exceeds_limit', durationSeconds: probe.durationSeconds }, report);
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
    // Bound the full request (including a transcript at its cap) before any paid transcription starts.
    const imageCount = frames.length || slides.length;
    // The request carries the worker's downscaled images, so exposure uses their size (a still of unknown size is costed as the tallest portrait).
    const requestDimensions = probe && probe.width && probe.height ? scaledImageDimensions(probe.width, probe.height) : WORST_CASE_STILL;
    let transcriptionBlocked = false;
    if (audio.speechLikely) {
      const probeEvidence = buildEvidencePackage({
        platform: input.platform,
        platformContentId: input.platformContentId,
        caption: input.caption,
        captionText: typeof input.caption === 'string' ? input.caption : input.captionText,
        contentType,
        frames,
        slides,
        slidesKnown: localSlides.length,
        transcript: null,
        audio,
      });
      if (probeEvidence.ok) {
        const pre = admitMultimedia({
          images: imageCount,
          width: requestDimensions.width,
          height: requestDimensions.height,
          textTokens: boundedTextTokens(probeEvidence.evidence, { images: imageCount, reserveTranscript: true }),
          transcriptionUsd: estimateTranscriptionUsd(probe.durationSeconds).maximumUsd,
        }, options.env || process.env);
        transcriptionBlocked = pre.maximumUsd > pre.configuredMaxExposureUsd + 1e-9;
      }
    }
    const transcription = audio.speechLikely && !transcriptionBlocked
      ? await transcribeAudio(audio.file, {
        durationSeconds: probe && probe.durationSeconds,
        approvedTranscription: options.approvedTranscription === true
          || (options.env || process.env).UGC_TRANSCRIPTION_ENABLED === 'true',
        env: options.env,
        fetch: options.fetch,
        transcribe: options.transcribe,
      })
      : { submitted: false, code: transcriptionBlocked ? 'exposure_ceiling' : (audio.present ? 'not_required' : 'audio_stream_missing') };
    const state = transcriptState(audio, transcription);
    const transcriptText = state === 'received_text'
      ? transcription.text.replace(/\s+/g, ' ').trim()
      : null;
    const packaged = buildEvidencePackage({
      platform: input.platform,
      platformContentId: input.platformContentId,
      caption: input.caption,
      captionText: typeof input.caption === 'string' ? input.caption : input.captionText,
      contentType,
      frames,
      slides,
      slidesKnown: localSlides.length,
      transcript: transcriptText,
      transcriptionState: state,
      audio,
    });
    const admission = admitMultimedia({
      images: imageCount,
      width: requestDimensions.width,
      height: requestDimensions.height,
      textTokens: boundedTextTokens(packaged.evidence, { images: imageCount }),
      transcriptionUsd: audio.speechLikely && !transcriptionBlocked ? estimateTranscriptionUsd(probe.durationSeconds).maximumUsd : 0,
    }, options.env || process.env);
    // An ok-but-empty transcription means no speech text was returned; it is not a missing transcript.
    const transcriptFailed = state === 'failed' || state === 'not_attempted';
    const needsReview = transcriptFailed || packaged.evidence.missingEvidence.length > 0;
    const images = readImagesForRequest([...frames, ...slides]);
    return result({
      operationalState: needsReview ? 'human_review_required' : 'ready_for_classification',
      reason: transcriptFailed ? 'speech_transcript_required' : null,
      evidence: packaged.evidence,
      images,
      probe,
      audio: {
        present: audio.present,
        speechLikely: Boolean(audio.speechLikely),
        nearSilence: Boolean(audio.nearSilence),
        assessment: audio.speechAssessment || null,
        meanVolume: audio.meanVolume != null ? audio.meanVolume : null,
        maxVolume: audio.maxVolume != null ? audio.maxVolume : null,
        nonSilentRatio: audio.nonSilentRatio != null ? audio.nonSilentRatio : null,
      },
      transcription,
      transcriptState: state,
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
  transcriptState,
  bypassReason,
  prepareMultimedia,
};
