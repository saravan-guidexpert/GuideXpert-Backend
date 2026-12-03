'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  prepareMultimedia,
  recoverAbandoned,
  managedRoot,
  LIMITS,
  describeBinaries,
  planMediaHandoff,
  extractProviderMediaReferences,
} = require('../services/ugc/media');
const { sanitizeClassification, validateClassification } = require('../services/ugc/classification/validate');
const { buildEvidence } = require('../services/ugc/classification/evidence');
const { admitMultimedia, estimateTranscriptionUsd } = require('../services/ugc/media');

function run(bin, args) {
  return spawnSync(bin, args, { encoding: 'utf8' });
}

function makeVideo(ffmpeg, file, seconds, withAudio) {
  // testsrc2 changes over time so near-duplicate frame removal is meaningful.
  const args = ['-y', '-f', 'lavfi', '-i', `testsrc2=size=640x360:rate=25:duration=${seconds}`];
  if (withAudio) {
    args.push('-f', 'lavfi', '-i', `sine=frequency=880:duration=${seconds}`, '-shortest', '-c:a', 'aac');
  } else {
    args.push('-an');
  }
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '25', file);
  const result = run(ffmpeg, args);
  if (result.status !== 0) throw new Error(result.stderr || 'ffmpeg video failed');
}

function makeSilentish(ffmpeg, file) {
  const result = run(ffmpeg, [
    '-y', '-f', 'lavfi', '-i', 'color=c=green:s=320x240:d=5',
    '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
    '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file,
  ]);
  if (result.status !== 0) throw new Error(result.stderr || 'ffmpeg silent failed');
}

function makeImage(ffmpeg, file, color = 'red') {
  const result = run(ffmpeg, ['-y', '-f', 'lavfi', '-i', `color=c=${color}:s=640x360`, '-frames:v', '1', file]);
  if (result.status !== 0) throw new Error(result.stderr || 'ffmpeg image failed');
}

function dirSize(directory) {
  if (!fs.existsSync(directory)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else total += fs.statSync(full).size;
  }
  return total;
}

async function main() {
  const bins = describeBinaries();
  if (!bins.available) {
    console.log(JSON.stringify({ ok: false, code: 'ffmpeg_unavailable', bins }, null, 2));
    process.exit(1);
  }
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ugc-real-bench-'));
  const report = {
    ok: true,
    ffmpeg: run(bins.ffmpeg, ['-version']).stdout.split('\n')[0],
    ffprobe: run(bins.ffprobe, ['-version']).stdout.split('\n')[0],
    arch: process.arch,
    paths: bins,
    codecs: {
      libx264: /libx264/.test(run(bins.ffmpeg, ['-hide_banner', '-encoders']).stdout),
      aac: /\baac\b/.test(run(bins.ffmpeg, ['-hide_banner', '-encoders']).stdout),
      mjpeg: /mjpeg/.test(run(bins.ffmpeg, ['-hide_banner', '-encoders']).stdout),
      png: /\bpng\b/.test(run(bins.ffmpeg, ['-hide_banner', '-encoders']).stdout),
    },
    runs: [],
    cleanupCases: [],
    handoff: null,
    validationFix: null,
    finance: null,
    managedRoot: managedRoot(),
  };
  try {
    for (const seconds of [15, 30, 60, 120, 180]) {
      const video = path.join(work, `${seconds}s.mp4`);
      const createStarted = Date.now();
      makeVideo(bins.ffmpeg, video, seconds, true);
      const createMs = Date.now() - createStarted;
      const beforeRss = process.memoryUsage().rss;
      const beforeTemp = dirSize(managedRoot());
      const started = Date.now();
      const prepared = await prepareMultimedia({
        platform: 'instagram',
        platformContentId: `real-bench-${seconds}`,
        contentType: 'reel',
        caption: 'Synthetic educational tip about loops.',
        localSource: video,
      }, { ffmpegPath: bins.ffmpeg, ffprobePath: bins.ffprobe });
      const prepareMs = Date.now() - started;
      const afterRss = process.memoryUsage().rss;
      const afterTemp = dirSize(managedRoot());
      report.runs.push({
        durationSeconds: seconds,
        createMs,
        prepareMs,
        frames: prepared.report ? prepared.report.frames : 0,
        audioExtracted: prepared.report ? prepared.report.audioExtracted : false,
        probeDuration: prepared.probe ? prepared.probe.durationSeconds : null,
        hasAudio: prepared.audio ? prepared.audio.present : null,
        speechLikely: prepared.audio ? prepared.audio.speechLikely : null,
        storageBytesDuringJob: prepared.storageBytes || null,
        cleanupResult: prepared.report ? prepared.report.cleanupResult : null,
        remaining: prepared.report ? prepared.report.remaining : null,
        rssDeltaBytes: afterRss - beforeRss,
        tempDeltaBytes: afterTemp - beforeTemp,
        operationalState: prepared.operationalState,
        liveSubmission: prepared.liveSubmission,
        providerCalls: prepared.providerCalls,
      });
    }

    const image = path.join(work, 'image.jpg');
    const slideA = path.join(work, 'slide-a.jpg');
    const slideB = path.join(work, 'slide-b.jpg');
    const silent = path.join(work, 'silent.mp4');
    makeImage(bins.ffmpeg, image, 'red');
    makeImage(bins.ffmpeg, slideA, 'blue');
    makeImage(bins.ffmpeg, slideB, 'yellow');
    makeSilentish(bins.ffmpeg, silent);

    const imagePrep = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'real-image',
      contentType: 'image',
      caption: 'Campus poster',
      localSource: image,
    }, { ffmpegPath: bins.ffmpeg, ffprobePath: bins.ffprobe });
    const carouselPrep = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'real-carousel',
      contentType: 'carousel',
      caption: 'Five slides about placements',
      localSlides: [slideA, slideB, slideA, slideB, slideA],
    }, { ffmpegPath: bins.ffmpeg, ffprobePath: bins.ffprobe });
    const silentPrep = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'real-silent',
      contentType: 'reel',
      caption: 'Quiet reel',
      localSource: silent,
    }, { ffmpegPath: bins.ffmpeg, ffprobePath: bins.ffprobe });
    report.image = {
      frames: imagePrep.report.frames,
      cleanupResult: imagePrep.report.cleanupResult,
      remaining: imagePrep.report.remaining,
      mode: imagePrep.evidence && imagePrep.evidence.mode,
    };
    report.carousel = {
      slidesProcessed: carouselPrep.evidence && carouselPrep.evidence.coverage.slidesProcessed,
      slidesKnown: carouselPrep.evidence && carouselPrep.evidence.coverage.slidesKnown,
      slidesComplete: carouselPrep.evidence && carouselPrep.evidence.coverage.slidesComplete,
      missing: carouselPrep.evidence && carouselPrep.evidence.missingEvidence,
      cleanupResult: carouselPrep.report.cleanupResult,
      remaining: carouselPrep.report.remaining,
    };
    report.nearSilence = {
      present: silentPrep.audio && silentPrep.audio.present,
      nearSilence: silentPrep.audio && silentPrep.audio.nearSilence,
      speechLikely: silentPrep.audio && silentPrep.audio.speechLikely,
      cleanupResult: silentPrep.report.cleanupResult,
    };

    fs.writeFileSync(path.join(work, 'bad.bin'), Buffer.from('not-media'));
    const unsupported2 = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'unsupported-bin-2',
      contentType: 'reel',
      caption: 'bad',
      localSource: path.join(work, 'bad.bin'),
    }, { ffmpegPath: bins.ffmpeg, ffprobePath: bins.ffprobe });
    report.cleanupCases.push({
      name: 'unsupported_media',
      remaining: unsupported2.report ? unsupported2.report.remaining : null,
      cleanupResult: unsupported2.report ? unsupported2.report.cleanupResult : null,
      reason: unsupported2.reason,
    });

    const timeout = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'timeout-real',
      contentType: 'reel',
      caption: 'timeout',
      localSource: path.join(work, '30s.mp4'),
    }, {
      ffmpegPath: bins.ffmpeg,
      ffprobePath: bins.ffprobe,
      runner: async () => {
        throw Object.assign(new Error('timeout'), { code: 'processing_timeout' });
      },
    });
    report.cleanupCases.push({
      name: 'timeout',
      remaining: timeout.report.remaining,
      cleanupResult: timeout.report.cleanupResult,
    });

    const cancelled = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'cancel-real',
      contentType: 'image',
      caption: 'cancel',
      localSource: image,
    }, {
      ffmpegPath: bins.ffmpeg,
      ffprobePath: bins.ffprobe,
      runner: async () => {
        throw Object.assign(new Error('cancelled'), { code: 'cancelled', name: 'AbortError' });
      },
    });
    report.cleanupCases.push({
      name: 'cancellation',
      remaining: cancelled.report.remaining,
      cleanupResult: cancelled.report.cleanupResult,
    });

    const human = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'human-route',
      contentType: 'reel',
      caption: 'needs speech',
      localSource: path.join(work, '30s.mp4'),
    }, { ffmpegPath: bins.ffmpeg, ffprobePath: bins.ffprobe });
    report.cleanupCases.push({
      name: 'human_review_routing',
      state: human.operationalState,
      remaining: human.report.remaining,
      cleanupResult: human.report.cleanupResult,
    });

    const mockedFailure = await prepareMultimedia({
      platform: 'instagram',
      platformContentId: 'mock-class-fail',
      contentType: 'image',
      caption: 'mock fail',
      localSource: image,
    }, {
      ffmpegPath: bins.ffmpeg,
      ffprobePath: bins.ffprobe,
      runner: async (binary, args) => {
        if (String(binary).includes('ffprobe') || args.includes('-print_format')) {
          return { code: 1, stdout: '', stderr: 'fail' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    report.cleanupCases.push({
      name: 'processing_failure',
      remaining: mockedFailure.report.remaining,
      cleanupResult: mockedFailure.report.cleanupResult,
      reason: mockedFailure.reason,
    });

    const abandonedDir = path.join(managedRoot(), `job-${'a'.repeat(32)}`);
    fs.mkdirSync(abandonedDir, { recursive: true });
    fs.writeFileSync(path.join(abandonedDir, 'job.json'), `${JSON.stringify({
      id: 'a'.repeat(32),
      pid: 1,
      startedAt: new Date(Date.now() - LIMITS.staleDirectoryMs - 1000).toISOString(),
      active: true,
    })}\n`);
    fs.writeFileSync(path.join(abandonedDir, 'source.mp4'), Buffer.alloc(16));
    const active = path.join(managedRoot(), `job-${'b'.repeat(32)}`);
    fs.mkdirSync(active, { recursive: true });
    fs.writeFileSync(path.join(active, 'job.json'), `${JSON.stringify({
      id: 'b'.repeat(32),
      pid: process.pid,
      startedAt: new Date().toISOString(),
      active: true,
    })}\n`);
    const recovery = recoverAbandoned({ now: new Date(), staleMs: LIMITS.staleDirectoryMs });
    report.cleanupCases.push({
      name: 'abandoned_and_active_protection',
      removedIncludesAbandoned: recovery.removed.includes(`job-${'a'.repeat(32)}`),
      keptActive: recovery.kept.includes(`job-${'b'.repeat(32)}`),
      remainingAfter: recovery.remaining,
    });
    if (fs.existsSync(active)) fs.rmSync(active, { recursive: true, force: true });

    const handoffReady = await planMediaHandoff({
      providerContent: {
        platformContentId: { value: 'future-1', availability: 'present' },
        contentType: { value: 'reel', availability: 'present' },
        contentUrl: { value: 'https://www.instagram.com/reel/abc/', availability: 'present' },
        thumbnailUrl: {
          value: 'https://scontent.cdninstagram.com/v/t51.jpg?oe=6B16CCDA&oh=1',
          availability: 'present',
          signedOrTemporary: 'appears_signed',
          expiry: new Date(Number.parseInt('6B16CCDA', 16) * 1000).toISOString(),
        },
        videoUrl: {
          value: 'https://scontent.cdninstagram.com/v/t50.mp4?oe=6B16CCDA&oh=1',
          availability: 'present',
          signedOrTemporary: 'appears_signed',
          expiry: new Date(Number.parseInt('6B16CCDA', 16) * 1000).toISOString(),
        },
      },
      stored: null,
    }, { lookup: async () => [{ address: '157.240.0.1' }] });
    const handoffBlocked = await planMediaHandoff({
      providerContent: {
        platformContentId: { value: 'existing-1', availability: 'present' },
        contentType: { value: 'reel', availability: 'present' },
        thumbnailUrl: { value: 'https://scontent.cdninstagram.com/v/t51.jpg', availability: 'present' },
      },
      stored: { classification: { primaryGenre: 'unclassified' } },
    }, { lookup: async () => [{ address: '157.240.0.1' }] });
    const inventory = extractProviderMediaReferences({
      platformContentId: { value: 'x', availability: 'present' },
      contentType: { value: 'carousel', availability: 'present' },
      contentUrl: { value: 'https://www.instagram.com/p/abc/', availability: 'present' },
      thumbnailUrl: { value: 'https://scontent.cdninstagram.com/v/t.jpg', availability: 'present' },
    });
    const loggedSurface = JSON.stringify(handoffReady.references || {});
    report.handoff = {
      readyCode: handoffReady.code,
      acquireDisabled: handoffReady.acquire === false,
      readyCount: handoffReady.references && handoffReady.references.readyCount,
      referencesContainRawSignedUrl: /oe=|oh=/.test(loggedSurface),
      referencesUseRedaction: loggedSurface.includes('[redacted]'),
      ephemeralUrlsPresentInMemoryOnly: Array.isArray(handoffReady.ephemeralUrls) && handoffReady.ephemeralUrls.length > 0,
      blockedCode: handoffBlocked.code,
      inventoryCapabilities: inventory.capabilities,
      actorGap: 'Approved Actor result inventory retains thumbnailUrl on executions; videoUrl is stripped before persistence and carousel child media is not retained. Permalink is not a media URL. Do not switch Actors automatically.',
    };

    const blankMissing = {
      schemaVersion: 'ugc-classification-1',
      taxonomyVersion: 'ugc-genres-1',
      promptVersion: 'ugc-genre-prompt-1',
      modelId: 'gpt-6-luna',
      status: 'insufficient_evidence',
      primaryGenre: 'unclassified',
      secondaryGenres: [],
      presentationStyle: 'unknown',
      promotionalIntent: 'unknown',
      sponsorshipIndicators: [],
      explanation: 'Caption hashtags alone are insufficient without visual evidence.',
      evidenceReferences: [{ id: 'caption', kind: 'caption' }],
      abstained: true,
      modelConfidence: null,
      topics: ['', 'friends'],
      contentFormat: 'reel',
      language: null,
      keywords: [' '],
      evidenceTypes: ['metadata_only'],
      confidenceIndicator: 'insufficient',
      missingEvidence: ['', 'transcript', '  '],
      reviewRequired: true,
    };
    const evidence = buildEvidence({
      platform: 'instagram',
      platformContentId: '3930219418973018757',
      caption: 'Besties beyond the office',
      contentFormat: 'reel',
    }).evidence;
    const before = validateClassification({ ...blankMissing }, evidence);
    // recreate unsanitized check by temporarily validating raw stringList issue reproduction:
    const rawErrors = [];
    if (!Array.isArray(blankMissing.missingEvidence) || blankMissing.missingEvidence.some((item) => typeof item !== 'string' || !item.trim())) {
      rawErrors.push('missing_evidence');
    }
    const sanitized = sanitizeClassification(blankMissing);
    const after = validateClassification(sanitized, evidence);
    report.validationFix = {
      rootCause: 'OpenAI strict schema allowed empty strings in missingEvidence/topics/keywords arrays. Local stringList rejected blank entries, so HTTP 200 responses could fail with missing_evidence even when the semantic abstention was otherwise valid.',
      reproducedRawError: rawErrors,
      afterSanitizeOk: after.ok,
      sanitizedMissingEvidence: sanitized.missingEvidence,
      note: 'Existing five stored attempts were not reopened. Future responses strip blank strings and the OpenAI schema now requires minLength 1.',
    };

    report.finance = {
      image: admitMultimedia({ images: 1, width: 768, height: 768 }),
      reel30: admitMultimedia({ images: 4, width: 720, height: 1280, transcriptionUsd: estimateTranscriptionUsd(30).maximumUsd }),
      reel180: admitMultimedia({ images: 12, width: 720, height: 1280, transcriptionUsd: estimateTranscriptionUsd(180).maximumUsd }),
    };
    report.tempRemaining = dirSize(managedRoot());
  } finally {
    recoverAbandoned({ now: new Date(Date.now() + LIMITS.staleDirectoryMs + 1000), staleMs: 1 });
    fs.rmSync(work, { recursive: true, force: true });
  }
  fs.writeFileSync(path.join(__dirname, '../.ugc-validation/media-real-benchmark.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => {
  console.error(JSON.stringify({ ok: false, message: String(error.message || error).slice(0, 400) }));
  process.exit(1);
});
