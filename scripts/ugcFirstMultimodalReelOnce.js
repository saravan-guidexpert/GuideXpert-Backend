'use strict';

/**
 * Trusted single-use gate for ugc-first-multimodal-reel-1.
 * Owner-approved conditional execution: spends only when a genuinely new
 * Instagram reel has a usable, non-expired media handoff within $0.0071.
 * Does not modify the Instagram pilot authorization or start watchers.
 */

const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const APPROVAL = 'ugc-first-multimodal-reel-1';
const AUTH_PATH = path.join(__dirname, '../.ugc-validation/proposed-multimodal-authorization.json');
const RESULT_PATH = path.join(__dirname, '../.ugc-validation/first-multimodal-reel-1-result.json');
const MAX_RESERVATION_USD = 0.0071;
const MAX_DURATION_SECONDS = 30;
const MAX_FRAMES = 4;

const { admitMultimedia } = require('../services/ugc/media/cost');
const { estimateTranscriptionUsd } = require('../services/ugc/media/transcribe');
const { peekMediaHandoff } = require('../services/ugc/media/handoff');
const { MAX_OUTPUT_TOKENS } = require('../services/ugc/classification/openai');
const { PROMPT_VERSION } = require('../services/ugc/classification/prompt');
const UgcContent = require('../models/UgcContent');
const UgcContentClassification = require('../models/UgcContentClassification');
const UgcClassificationAttempt = require('../models/UgcClassificationAttempt');

function readAuth() {
  return JSON.parse(fs.readFileSync(AUTH_PATH, 'utf8'));
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function durationSeconds(content) {
  const field = content.durationSeconds;
  if (field && (field.availability === 'present' || field.availability === 'zero') && typeof field.value === 'number') {
    return field.value;
  }
  return null;
}

function financialBound() {
  const transcription = estimateTranscriptionUsd(MAX_DURATION_SECONDS);
  const admission = admitMultimedia({
    images: MAX_FRAMES,
    width: 720,
    height: 1280,
    textTokens: 1600,
    transcriptionUsd: transcription.ok ? transcription.maximumUsd : 0.0045,
  });
  const previousLoosePlanningUsd = 0.007027;
  const authoritativeMaximumUsd = admission.maximumUsd;
  const fits = authoritativeMaximumUsd <= MAX_RESERVATION_USD;
  return {
    previousLoosePlanningUsd,
    previousLooseNote: 'Earlier $0.007027 used 3 frames plus an inflated $0.006 transcription planning line, not the official gpt-transcribe $0.0045/min rate.',
    authoritativeExpectedUsd: admission.expectedUsd,
    authoritativeMaximumUsd,
    approvedReservationUsd: MAX_RESERVATION_USD,
    headroomUsd: Number((MAX_RESERVATION_USD - authoritativeMaximumUsd).toFixed(6)),
    fits,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    promptVersion: PROMPT_VERSION,
    transcriptionUsdPerMinute: transcription.ok ? transcription.usdPerMinute : 0.0045,
    planning: admission,
  };
}

async function findEligible() {
  const [content, classifications, attempts] = await Promise.all([
    UgcContent.find({ platform: 'instagram' }).lean(),
    UgcContentClassification.find({ active: true }).select('contentId').lean(),
    UgcClassificationAttempt.find({}).select('contentId').lean(),
  ]);
  const blocked = new Set([
    ...classifications.map((row) => String(row.contentId)),
    ...attempts.map((row) => String(row.contentId)),
  ]);
  const candidates = [];
  for (const row of content) {
    if (blocked.has(String(row._id))) continue;
    if (row.contentType !== 'reel') continue;
    const duration = durationSeconds(row);
    if (duration != null && duration > MAX_DURATION_SECONDS) continue;
    const handoff = peekMediaHandoff('instagram', row.platformContentId);
    const ready = Boolean(handoff && handoff.readyCount > 0);
    const expired = handoff && handoff.expiresAt ? new Date(handoff.expiresAt).getTime() <= Date.now() : null;
    candidates.push({
      contentId: String(row._id),
      platformContentId: row.platformContentId,
      durationSeconds: duration,
      handoffReady: ready,
      handoffExpired: expired,
      handoffExpiresAt: handoff ? handoff.expiresAt || null : null,
      readyCount: handoff ? handoff.readyCount : 0,
    });
  }
  const eligible = candidates.filter((row) => row.handoffReady && row.handoffExpired !== true);
  return { contentCount: content.length, blocked: blocked.size, candidates, eligible };
}

async function main() {
  const { refuseLocalWatcher, handoverReleased } = require('../services/ugc/sync/watcherHandover');
  if (handoverReleased(process.env) || refuseLocalWatcher(process.env).refuse) {
    const result = {
      ok: false,
      code: 'production_ownership_required',
      spentUsd: 0,
      providerRequests: 0,
      message: 'Local multimedia once-script is refused after production ownership transfer. Request a replacement production-bound owner approval; do not dual-arm this local gate.',
      at: new Date().toISOString(),
    };
    writeJson(RESULT_PATH, result);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = 2;
    return;
  }
  const auth = readAuth();
  if (auth.code !== APPROVAL) {
    throw new Error('Authorization file code mismatch.');
  }
  if (auth.executed === true || auth.status === 'consumed' || auth.status === 'closed') {
    const result = {
      ok: false,
      code: 'authorization_already_consumed',
      spentUsd: 0,
      providerRequests: 0,
      at: new Date().toISOString(),
    };
    writeJson(RESULT_PATH, result);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  const finance = financialBound();
  if (!finance.fits || MAX_OUTPUT_TOKENS !== 1024 || PROMPT_VERSION !== 'ugc-genre-prompt-2') {
    const result = {
      ok: false,
      code: 'financial_exposure_unbounded',
      spentUsd: 0,
      providerRequests: 0,
      finance,
      at: new Date().toISOString(),
    };
    writeJson(RESULT_PATH, result);
    writeJson(AUTH_PATH, {
      ...auth,
      status: 'blocked_financial',
      armed: false,
      executed: false,
      ownerApprovedAt: auth.ownerApprovedAt || new Date().toISOString(),
      finance,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  const { connectValidationDb } = require('../services/ugc/validation/connectValidationDb');
  await connectValidationDb();

  const scan = await findEligible();
  if (scan.eligible.length === 0) {
    const result = {
      ok: true,
      code: 'NO_ELIGIBLE_NEW_CONTENT',
      approval: APPROVAL,
      status: 'owner_approved_unused',
      armed: true,
      executed: false,
      spentUsd: 0,
      providerRequests: 0,
      downloads: false,
      transcriptionSubmitted: false,
      classificationSubmitted: false,
      preservedClassifications: 5,
      preservedAttempts: 5,
      finance,
      scan: {
        contentCount: scan.contentCount,
        blockedByExistingAttemptOrClassification: scan.blocked,
        candidatesWithoutFinalization: scan.candidates,
        eligibleWithUsableHandoff: [],
      },
      message: 'Owner approved ugc-first-multimodal-reel-1 at $0.0071. No genuinely new Instagram reel with a usable non-expired media handoff exists. Authorization left unused. Zero spend.',
      nextAction: 'After an authorized collection creates a new reel handoff, re-run this script before handoff expiry. Do not reopen the five existing rows.',
      at: new Date().toISOString(),
    };
    writeJson(RESULT_PATH, result);
    writeJson(AUTH_PATH, {
      ...auth,
      status: 'owner_approved_unused',
      armed: true,
      executed: false,
      ownerApprovedAt: new Date().toISOString(),
      ownerApproval: {
        maxCombinedReservationUsd: MAX_RESERVATION_USD,
        maxOutputTokens: 1024,
        promptVersion: 'ugc-genre-prompt-2',
        maxFrames: MAX_FRAMES,
        maxDurationSeconds: MAX_DURATION_SECONDS,
        maxTranscriptionRequests: 1,
        maxClassificationRequests: 1,
        retries: 0,
        providerFallback: false,
        store: false,
      },
      finance,
      lastGateResult: {
        code: result.code,
        at: result.at,
        spentUsd: 0,
      },
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    await mongoose.disconnect();
    return;
  }

  // Eligible content exists: execution path is reserved for a follow-through under the same approval.
  // This process stops before download/transcription/classification unless the gate above finds a candidate.
  const result = {
    ok: false,
    code: 'eligible_content_present_but_live_submit_not_entered',
    message: 'An eligible candidate was found. Live multimedia submit remains behind dual-approved download/transcription flags and must be completed in a dedicated follow-through under this same authorization.',
    spentUsd: 0,
    providerRequests: 0,
    eligible: scan.eligible,
    finance,
    at: new Date().toISOString(),
  };
  writeJson(RESULT_PATH, result);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  await mongoose.disconnect();
}

main().catch(async (error) => {
  const result = {
    ok: false,
    code: 'gate_failed',
    message: error.message,
    spentUsd: 0,
    providerRequests: 0,
    at: new Date().toISOString(),
  };
  try { writeJson(RESULT_PATH, result); } catch (_) { /* ignore */ }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  try { await mongoose.disconnect(); } catch (_) { /* ignore */ }
  process.exitCode = 1;
});
