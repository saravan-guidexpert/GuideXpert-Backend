'use strict';

const TAXONOMY_VERSION = 'ugc-genres-1';
// Version 2 adds the optional subgenre field. Stored version 1 rows stay valid; subgenre is null on them.
const OUTPUT_SCHEMA_VERSION = 'ugc-classification-2';
// A stored or replayed version 1 payload still validates; it simply has no subgenre.
const ACCEPTED_SCHEMA_VERSIONS = ['ugc-classification-1', OUTPUT_SCHEMA_VERSION];

const GENRE_FIELDS = [
  'id',
  'name',
  'description',
  'inclusion',
  'exclusion',
  'examples',
  'confusedWith',
];

const GENRES = [
  genre('education_learning', 'Education and Learning', 'Teaching or explaining a subject so the viewer can learn it.', 'The content teaches a concept, skill, or school subject.', 'A tutorial whose subject is software or AI is Technology and AI first.', ['A maths derivation', 'A language lesson'], ['technology_ai', 'career_placements']),
  genre('technology_ai', 'Technology and AI', 'Software, hardware, artificial intelligence, or computing as the subject.', 'The subject is code, products, tools, or AI, including when taught as a tutorial.', 'A campus vlog that only mentions a phone is not technology.', ['A Python tutorial', 'An AI tool walkthrough'], ['education_learning', 'business_finance']),
  genre('career_placements', 'Career and Placements', 'Jobs, internships, hiring, resumes, or workplace entry.', 'The content advises on getting or doing a job.', 'A college day-in-the-life without a career subject stays campus life.', ['Resume tips', 'Placement interview advice'], ['college_campus', 'education_learning']),
  genre('college_campus', 'College and Campus Life', 'Student life on a campus, in a hostel, or around college routines.', 'The setting and subject are campus life.', 'Job-seeking advice is Career and Placements even on a campus.', ['Hostel tour', 'College fest vlog'], ['career_placements', 'lifestyle']),
  genre('entertainment_comedy', 'Entertainment and Comedy', 'Comedy, sketches, or entertainment whose point is amusement.', 'The dominant purpose is to entertain or make the viewer laugh.', 'A song or dance performance is Music and Dance.', ['A sketch', 'A standup clip'], ['music_dance', 'lifestyle']),
  genre('lifestyle', 'Lifestyle', 'Daily life, routines, or personal vlogs that are not a more specific subject.', 'Use this when daily life is the subject and no specific genre fits better.', 'Fashion, food, travel, fitness, and campus life are more specific.', ['A day-in-the-life with no narrower subject'], ['fashion_beauty', 'college_campus']),
  genre('fashion_beauty', 'Fashion and Beauty', 'Clothing, styling, makeup, skincare, or grooming as the subject.', 'The content is about appearance, outfits, or beauty products.', 'A general daily vlog is Lifestyle.', ['Get-ready-with-me', 'Outfit ideas'], ['lifestyle']),
  genre('fitness_wellness', 'Fitness and Wellness', 'Exercise, training, health habits, or physical wellness.', 'The subject is a workout, sport-adjacent training, or wellness practice.', 'A match report is Sports. A recipe is Food and Cooking.', ['A workout', 'A stretching routine'], ['sports', 'lifestyle']),
  genre('food_cooking', 'Food and Cooking', 'Cooking, recipes, restaurants, or food as the subject.', 'The content shows or discusses food preparation or eating as the point.', 'A travel vlog that only passes a meal is Travel.', ['A recipe', 'A restaurant visit'], ['travel', 'lifestyle']),
  genre('travel', 'Travel', 'Places, trips, transit, or destinations as the subject.', 'The content is about going somewhere or showing a destination.', 'A recipe filmed in a kitchen at home is not travel.', ['A city guide', 'A trip vlog'], ['food_cooking', 'lifestyle']),
  genre('music_dance', 'Music and Dance', 'A musical or dance performance, or discussion of music or dance.', 'Performance or the art form is the subject.', 'A comedy sketch is Entertainment and Comedy unless the performance itself is the point.', ['A song', 'A dance performance'], ['entertainment_comedy', 'art_creativity']),
  genre('gaming', 'Gaming', 'Playing, reviewing, or discussing video games.', 'A game is the subject.', 'A sports broadcast is Sports.', ['Gameplay', 'A game review'], ['entertainment_comedy', 'technology_ai']),
  genre('business_finance', 'Business and Finance', 'Companies, markets, money management, or entrepreneurship.', 'The subject is business or personal finance.', 'A job-application tip is Career and Placements.', ['A market explainer', 'A founder update'], ['career_placements', 'news_informational']),
  genre('motivation_self_improvement', 'Motivation and Self-Improvement', 'Encouragement or advice aimed at personal improvement without a narrower subject.', 'The point is motivation or habits of self-improvement.', 'A subject lesson is Education. A workout is Fitness.', ['A motivational talk'], ['education_learning', 'fitness_wellness']),
  genre('news_informational', 'News and Informational', 'Reporting current events or conveying news rather than teaching a skill.', 'The content reports what happened or what was announced.', 'A how-to is not news merely because it mentions facts.', ['A news update', 'An event report'], ['education_learning', 'sports']),
  genre('sports', 'Sports', 'A sport, match, athlete, or sports event as the subject.', 'The subject is competitive sport.', 'A gym routine is Fitness and Wellness.', ['Match highlights', 'An athlete profile'], ['fitness_wellness', 'news_informational']),
  genre('art_creativity', 'Art and Creativity', 'Visual art, design, crafts, or making creative work.', 'The subject is an artwork or a creative process that is not music, dance, or comedy.', 'A song is Music and Dance.', ['A painting process', 'A design critique'], ['music_dance', 'fashion_beauty']),
  genre('other', 'Other', 'A clear subject that is outside the named genres.', 'Use only when a dominant subject is clear and none of the named genres fit.', 'Do not use Other when evidence is thin. That outcome is Unclassified.', ['A subject outside this list'], ['unclassified']),
];

const UNCLASSIFIED = {
  id: 'unclassified',
  name: 'Unclassified',
  description: 'Evidence is missing, contradictory, or too thin to assign a genre.',
  inclusion: 'Use when no genre can be grounded in the supplied evidence.',
  exclusion: 'Do not use when a named genre is supported.',
  examples: ['A caption that is only emoji', 'Evidence that points at two unrelated genres with no dominant subject'],
  confusedWith: ['other'],
};

const PRESENTATION_STYLES = ['vlog', 'tutorial', 'interview', 'skit', 'review', 'commentary', 'performance', 'announcement', 'other', 'unknown'];
const PROMOTIONAL_INTENTS = ['none', 'promotional', 'sponsored', 'unknown'];
const CONTENT_INTENTS = ['educational', 'entertainment', 'informational', 'mixed', 'unknown'];
const CONTENT_FORMATS = ['image', 'carousel', 'video', 'reel', 'unknown'];
const EVIDENCE_MODES = ['metadata_only', 'visual', 'audio_text', 'multimodal'];
const CLASSIFICATION_OUTCOMES = ['classified', 'insufficient_evidence'];

const PRECEDENCE = [
  { id: 'insufficient_first', text: 'Insufficient or contradictory evidence selects Unclassified. Do not force a genre.' },
  { id: 'specific_over_other', text: 'A named genre wins over Other.' },
  { id: 'technology_over_education', text: 'Technology and AI is primary when the subject is software, computing, or AI, even if the presentation is a tutorial. Education and Learning may be secondary.' },
  { id: 'career_over_campus', text: 'Career and Placements is primary when the subject is jobs, internships, or hiring. College and Campus Life may be secondary when the setting is a campus.' },
  { id: 'music_over_comedy', text: 'Music and Dance is primary when the content is a performance. Entertainment and Comedy may be secondary only when comedy is also a real subject.' },
  { id: 'news_over_subject', text: 'News and Informational is primary when the content reports events. The subject may be secondary.' },
  { id: 'fashion_over_lifestyle', text: 'Fashion and Beauty is primary when clothing, makeup, or grooming is the subject. Lifestyle is the residual daily-life genre.' },
  { id: 'promotion_is_not_genre', text: 'Promotional intent and sponsorship are separate dimensions. They never select a genre.' },
  { id: 'format_is_not_genre', text: 'Content format and presentation style are separate dimensions. A reel, vlog, tutorial, interview, or skit is not a genre.' },
  { id: 'secondary_cap', text: 'One primary genre and at most three meaningful secondary genres. Do not add a genre because a single weak word appears.' },
];

const PRIORITY = [
  'news_informational',
  'technology_ai',
  'career_placements',
  'college_campus',
  'fashion_beauty',
  'fitness_wellness',
  'food_cooking',
  'travel',
  'music_dance',
  'gaming',
  'business_finance',
  'sports',
  'art_creativity',
  'education_learning',
  'motivation_self_improvement',
  'entertainment_comedy',
  'lifestyle',
  'other',
];

function genre(id, name, description, inclusion, exclusion, examples, confusedWith) {
  return {
    id,
    name,
    description,
    inclusion,
    exclusion,
    examples,
    confusedWith,
    taxonomyVersion: TAXONOMY_VERSION,
  };
}

function genreIds() {
  return GENRES.map((item) => item.id);
}

function isGenreId(value) {
  return genreIds().includes(value);
}

function isAssignableGenre(value) {
  return isGenreId(value) && value !== 'unclassified';
}

function genreById(id) {
  if (id === UNCLASSIFIED.id) return UNCLASSIFIED;
  return GENRES.find((item) => item.id === id) || null;
}

function assertTaxonomy() {
  const errors = [];
  const ids = genreIds();
  if (new Set(ids).size !== ids.length) errors.push('duplicate_genre');
  if (ids.includes(UNCLASSIFIED.id)) errors.push('unclassified_inside_genres');
  if (ids.length !== 18) errors.push('genre_count');
  for (const item of GENRES) {
    for (const field of GENRE_FIELDS) {
      if (item[field] == null || item[field] === '') errors.push(`missing_${item.id}_${field}`);
    }
    if (!Array.isArray(item.examples) || item.examples.length === 0) errors.push(`examples_${item.id}`);
    if (!Array.isArray(item.confusedWith)) errors.push(`confused_${item.id}`);
    if (item.taxonomyVersion !== TAXONOMY_VERSION) errors.push(`version_${item.id}`);
  }
  if (PRECEDENCE.length < 8) errors.push('precedence');
  if (PRIORITY.length !== ids.length) errors.push('priority_coverage');
  return { ok: errors.length === 0, errors, taxonomyVersion: TAXONOMY_VERSION };
}

function applyPrecedence(candidates) {
  const unique = [];
  for (const id of candidates || []) {
    if (isGenreId(id) && id !== 'other' && !unique.includes(id)) unique.push(id);
  }
  const specific = unique.filter((id) => id !== 'other');
  const pool = specific.length > 0 ? specific : unique.filter((id) => id === 'other');
  if (pool.length === 0) {
    return { primaryGenre: UNCLASSIFIED.id, secondaryGenres: [], abstained: true };
  }
  const ordered = PRIORITY.filter((id) => pool.includes(id));
  return {
    primaryGenre: ordered[0],
    secondaryGenres: ordered.slice(1, 4),
    abstained: false,
  };
}

module.exports = {
  TAXONOMY_VERSION,
  OUTPUT_SCHEMA_VERSION,
  ACCEPTED_SCHEMA_VERSIONS,
  GENRES,
  UNCLASSIFIED,
  PRESENTATION_STYLES,
  PROMOTIONAL_INTENTS,
  CONTENT_INTENTS,
  CONTENT_FORMATS,
  EVIDENCE_MODES,
  CLASSIFICATION_OUTCOMES,
  PRECEDENCE,
  PRIORITY,
  genreIds,
  isGenreId,
  isAssignableGenre,
  genreById,
  assertTaxonomy,
  applyPrecedence,
};
