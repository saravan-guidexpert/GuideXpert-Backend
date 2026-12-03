'use strict';

const { TAXONOMY_VERSION, genreIds, UNCLASSIFIED } = require('./taxonomy');

const SPLITS = ['development', 'heldout'];

function safeDivide(numerator, denominator) {
  if (!denominator) return null;
  return numerator / denominator;
}

function f1(precision, recall) {
  if (precision == null || recall == null || precision + recall === 0) return null;
  return (2 * precision * recall) / (precision + recall);
}

function evaluateClassification(examples, options = {}) {
  const split = options.split || 'heldout';
  if (!SPLITS.includes(split)) return { ok: false, code: 'invalid_split' };
  const rows = (examples || []).filter((row) => row && row.split === split && row.taxonomyVersion === TAXONOMY_VERSION);
  const matrix = {};
  const labels = new Set();
  let abstentions = 0;
  let invalid = 0;
  let comparable = 0;
  let primaryHits = 0;
  let secondaryTp = 0;
  let secondaryFp = 0;
  let secondaryFn = 0;
  let latencyTotal = 0;
  let latencyCount = 0;
  let expenditure = 0;
  let expenditureCount = 0;
  const perGenre = {};

  function bump(expected, predicted) {
    if (!matrix[expected]) matrix[expected] = {};
    matrix[expected][predicted] = (matrix[expected][predicted] || 0) + 1;
    labels.add(expected);
    labels.add(predicted);
  }

  for (const row of rows) {
    if (row.prediction && Number.isFinite(row.prediction.latencyMs)) {
      latencyTotal += row.prediction.latencyMs;
      latencyCount += 1;
    }
    if (row.prediction && Number.isFinite(row.prediction.expenditureUsd)) {
      expenditure += row.prediction.expenditureUsd;
      expenditureCount += 1;
    }
    if (row.prediction && row.prediction.invalid) {
      invalid += 1;
      bump(row.expectedPrimary, 'invalid');
      continue;
    }
    const abstained = Boolean(row.prediction && (row.prediction.abstained || row.prediction.primaryGenre === UNCLASSIFIED.id));
    if (abstained) {
      abstentions += 1;
      bump(row.expectedPrimary, UNCLASSIFIED.id);
      continue;
    }
    const predicted = row.prediction ? row.prediction.primaryGenre : null;
    if (!predicted) {
      invalid += 1;
      bump(row.expectedPrimary, 'invalid');
      continue;
    }
    comparable += 1;
    bump(row.expectedPrimary, predicted);
    if (predicted === row.expectedPrimary) primaryHits += 1;
    perGenre[row.expectedPrimary] = perGenre[row.expectedPrimary] || { tp: 0, fp: 0, fn: 0 };
    perGenre[predicted] = perGenre[predicted] || { tp: 0, fp: 0, fn: 0 };
    if (predicted === row.expectedPrimary) perGenre[predicted].tp += 1;
    else {
      perGenre[predicted].fp += 1;
      perGenre[row.expectedPrimary].fn += 1;
    }
    const expectedSecondary = new Set(row.expectedSecondary || []);
    const predictedSecondary = new Set((row.prediction && row.prediction.secondaryGenres) || []);
    for (const genre of predictedSecondary) {
      if (expectedSecondary.has(genre)) secondaryTp += 1;
      else secondaryFp += 1;
    }
    for (const genre of expectedSecondary) {
      if (!predictedSecondary.has(genre)) secondaryFn += 1;
    }
  }

  const genreMetrics = {};
  const f1Scores = [];
  for (const genre of genreIds()) {
    const counts = perGenre[genre] || { tp: 0, fp: 0, fn: 0 };
    if (counts.tp === 0 && counts.fp === 0 && counts.fn === 0) continue;
    const precision = safeDivide(counts.tp, counts.tp + counts.fp);
    const recall = safeDivide(counts.tp, counts.tp + counts.fn);
    const score = f1(precision, recall);
    genreMetrics[genre] = { ...counts, precision, recall, f1: score };
    if (score != null) f1Scores.push(score);
  }
  const secondaryPrecision = safeDivide(secondaryTp, secondaryTp + secondaryFp);
  const secondaryRecall = safeDivide(secondaryTp, secondaryTp + secondaryFn);
  return {
    ok: true,
    measuredAccuracy: false,
    note: 'These figures score supplied predictions against annotations. They are not a measurement of a live model.',
    taxonomyVersion: TAXONOMY_VERSION,
    split,
    examples: rows.length,
    primaryAccuracy: safeDivide(primaryHits, comparable),
    comparable,
    perGenre: genreMetrics,
    macroF1: f1Scores.length ? f1Scores.reduce((sum, score) => sum + score, 0) / f1Scores.length : null,
    secondary: {
      precision: secondaryPrecision,
      recall: secondaryRecall,
      f1: f1(secondaryPrecision, secondaryRecall),
      truePositive: secondaryTp,
      falsePositive: secondaryFp,
      falseNegative: secondaryFn,
    },
    confusionMatrix: matrix,
    labels: [...labels],
    abstentionRate: safeDivide(abstentions, rows.length),
    coverage: safeDivide(comparable, rows.length),
    invalidResponseRate: safeDivide(invalid, rows.length),
    latencyMs: latencyCount ? latencyTotal / latencyCount : null,
    inferenceExpenditureUsd: expenditureCount === rows.length && rows.length > 0 ? expenditure : null,
  };
}

const DEVELOPMENT_EXAMPLES = [
  example('development', 'dev-en-coding', 'A Python tutorial for beginners', 'technology_ai', ['education_learning'], 'Tutorial presentation, not a genre.'),
  example('development', 'dev-te-sparse', '🔥', 'unclassified', [], 'Sparse caption. Do not guess.'),
];

const HELDOUT_EXAMPLES = [
  example('heldout', 'hold-en-music', 'A melody that owns your heart', 'music_dance', [], 'English performance caption.'),
  example('heldout', 'hold-hi-career', 'Placement के लिए resume कैसे बनाएं', 'career_placements', ['education_learning'], 'Hindi career instruction.'),
  example('heldout', 'hold-te-campus', 'Hostel lo morning routine', 'college_campus', [], 'Telugu campus life written in Latin script.'),
  example('heldout', 'hold-mixed-promo', 'Sponsored campus trip vlog #ad', 'travel', ['college_campus'], 'Promotional intent is not the genre. Mixed subject.'),
  example('heldout', 'hold-ambiguous', 'ok', 'unclassified', [], 'Ambiguous and too thin.', { ambiguous: true, evidenceSufficient: false }),
];

function example(split, id, caption, expectedPrimary, expectedSecondary, note, extra = {}) {
  return {
    split,
    id,
    taxonomyVersion: TAXONOMY_VERSION,
    evidence: { caption, language: extra.language || null },
    expectedPrimary,
    expectedSecondary,
    note,
    ambiguous: extra.ambiguous === true,
    evidenceSufficient: extra.evidenceSufficient !== false,
  };
}

module.exports = {
  evaluateClassification,
  DEVELOPMENT_EXAMPLES,
  HELDOUT_EXAMPLES,
};
