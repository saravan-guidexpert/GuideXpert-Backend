'use strict';

// Speech availability must come from several independent measurements, never mean volume alone, and
// anything not clearly silent must reach the transcription model. No network, provider or model access.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const fs = require('fs');
const os = require('os');

const { assessSpeechAvailability, extractAudio } = require('../services/ugc/media/process');
const { createJob, removeJob } = require('../services/ugc/media');

const DETECT_ACTIVE = [
  '[silencedetect @ 0x1] silence_start: 0',
  '[silencedetect @ 0x1] silence_end: 1.2 | silence_duration: 1.2',
  '[Parsed_volumedetect_0 @ 0x2] mean_volume: -31.0 dB',
  '[Parsed_volumedetect_0 @ 0x2] max_volume: -6.0 dB',
].join('\n');

describe('speech availability assessment', () => {
  test('true silence is silent only when level, peak and active time all agree', () => {
    const result = assessSpeechAvailability({
      detectStderr: [
        '[silencedetect @ 0x1] silence_start: 0',
        '[silencedetect @ 0x1] silence_end: 29.9 | silence_duration: 29.9',
        'mean_volume: -91.0 dB',
        'max_volume: -80.0 dB',
      ].join('\n'),
      bandStderr: 'mean_volume: -91.0 dB',
      durationSeconds: 30,
    });
    assert.equal(result.silent, true);
    assert.equal(result.speechLikely, false);
    assert.equal(result.assessment, 'silent');
    assert.equal(result.signals.decidedBy, 'level_peak_and_active_time_agree');
  });

  test('quiet speech is not silence: a low mean volume with real active time is speech-possible', () => {
    const result = assessSpeechAvailability({
      detectStderr: [
        '[silencedetect @ 0x1] silence_start: 0',
        '[silencedetect @ 0x1] silence_end: 5 | silence_duration: 5',
        'mean_volume: -55.0 dB',
        'max_volume: -20.0 dB',
      ].join('\n'),
      bandStderr: 'mean_volume: -52.0 dB',
      durationSeconds: 30,
    });
    assert.equal(result.silent, false);
    assert.equal(result.speechLikely, true);
    assert.equal(result.assessment, 'low_level_audio_speech_possible');
    assert.ok(result.nonSilentRatio > 0.5);
  });

  test('a very low mean with one loud peak is still treated as possible speech', () => {
    const result = assessSpeechAvailability({
      detectStderr: ['mean_volume: -60.0 dB', 'max_volume: -10.0 dB'].join('\n'),
      bandStderr: '',
      durationSeconds: 30,
    });
    assert.equal(result.silent, false);
    assert.equal(result.speechLikely, true);
  });

  test('ordinary speech is speech-possible and records every signal', () => {
    const result = assessSpeechAvailability({ detectStderr: DETECT_ACTIVE, bandStderr: 'mean_volume: -29.0 dB', durationSeconds: 30 });
    assert.equal(result.silent, false);
    assert.equal(result.speechLikely, true);
    assert.equal(result.assessment, 'speech_possible');
    assert.equal(result.meanVolume, -31);
    assert.equal(result.maxVolume, -6);
    assert.equal(result.speechBandMeanVolume, -29);
    assert.equal(result.signals.speechBandDeltaDb, 2);
    assert.equal(result.nonSilentRatio, 0.96);
  });

  test('unmeasured audio is never declared silent', () => {
    for (const input of [{}, { detectStderr: '', bandStderr: '', durationSeconds: 30 }, { detectStderr: 'garbled output' }]) {
      const result = assessSpeechAvailability(input);
      assert.equal(result.silent, false);
      assert.equal(result.speechLikely, true);
    }
  });

  test('an open-ended trailing silence cannot be used to claim there was no speech earlier', () => {
    const result = assessSpeechAvailability({
      detectStderr: ['[silencedetect @ 0x1] silence_start: 20', 'mean_volume: -52.0 dB', 'max_volume: -30.0 dB'].join('\n'),
      bandStderr: '',
      durationSeconds: 30,
    });
    assert.equal(result.nonSilentRatio, null);
    // The loud peak alone keeps this from being called silent.
    assert.equal(result.silent, false);
    assert.equal(result.signals.quietPeak, false);
  });
});

describe('audio extraction uses the assessment', () => {
  function fakeRunner(stderrByPass) {
    return (binary, args) => {
      const output = args[args.length - 1];
      if (typeof output === 'string' && output.endsWith('.mp3')) fs.writeFileSync(output, Buffer.from('ID3'));
      if (args.includes('-af')) {
        const filter = args[args.indexOf('-af') + 1];
        return Promise.resolve({ code: 0, stdout: '', stderr: filter.startsWith('highpass') ? stderrByPass.band : stderrByPass.detect });
      }
      return Promise.resolve({ code: 0, stdout: '', stderr: '' });
    };
  }

  async function extract(stderrByPass) {
    const created = createJob();
    const directory = created.directory || created;
    try {
      return await extractAudio('/nonexistent/source.mp4', directory, { hasAudio: true, durationSeconds: 30 }, { runner: fakeRunner(stderrByPass) });
    } finally {
      removeJob(directory);
    }
  }

  test('quiet but active audio is flagged speech-likely so it is transcribed', async () => {
    const audio = await extract({
      detect: ['[silencedetect @ 0x1] silence_start: 0', '[silencedetect @ 0x1] silence_end: 4 | silence_duration: 4', 'mean_volume: -56.0 dB', 'max_volume: -22.0 dB'].join('\n'),
      band: 'mean_volume: -54.0 dB',
    });
    assert.equal(audio.ok, true);
    assert.equal(audio.speechLikely, true);
    assert.equal(audio.nearSilence, false);
    assert.equal(audio.speechAssessment, 'low_level_audio_speech_possible');
    assert.equal(audio.reason, 'audio_present_speech_unconfirmed');
  });

  test('genuinely silent audio is reported as near silence', async () => {
    const audio = await extract({
      detect: ['[silencedetect @ 0x1] silence_start: 0', '[silencedetect @ 0x1] silence_end: 30 | silence_duration: 30', 'mean_volume: -90.0 dB', 'max_volume: -75.0 dB'].join('\n'),
      band: 'mean_volume: -91.0 dB',
    });
    assert.equal(audio.speechLikely, false);
    assert.equal(audio.nearSilence, true);
    assert.equal(audio.reason, 'near_silence');
  });

  test('a video without an audio stream is reported without inventing audio', async () => {
    const audio = await extractAudio('/nonexistent/source.mp4', os.tmpdir(), { hasAudio: false }, {});
    assert.equal(audio.present, false);
    assert.equal(audio.reason, 'audio_stream_missing');
  });
});
