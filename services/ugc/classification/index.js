'use strict';

const taxonomy = require('./taxonomy');
const evidence = require('./evidence');
const prompt = require('./prompt');
const validate = require('./validate');
const gemini = require('./gemini');
const openai = require('./openai');
const lifecycle = require('./lifecycle');
const review = require('./review');
const analytics = require('./analytics');
const evaluation = require('./evaluate');
const budget = require('./budget');
const intelligence = require('./intelligence');
const eligibility = require('./eligibility');
const media = require('../media');

module.exports = {
  ...taxonomy,
  ...evidence,
  ...prompt,
  ...validate,
  ...gemini,
  ...openai,
  ...lifecycle,
  ...review,
  ...analytics,
  ...evaluation,
  ...budget,
  ...intelligence,
  ...eligibility,
  ...media,
};
