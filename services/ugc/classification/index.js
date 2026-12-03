'use strict';

const taxonomy = require('./taxonomy');
const evidence = require('./evidence');
const prompt = require('./prompt');
const validate = require('./validate');
const gemini = require('./gemini');
const lifecycle = require('./lifecycle');
const review = require('./review');
const analytics = require('./analytics');
const evaluation = require('./evaluate');

module.exports = {
  ...taxonomy,
  ...evidence,
  ...prompt,
  ...validate,
  ...gemini,
  ...lifecycle,
  ...review,
  ...analytics,
  ...evaluation,
};
