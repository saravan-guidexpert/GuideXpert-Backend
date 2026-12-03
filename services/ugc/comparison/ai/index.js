'use strict';

const budget = require('./budget');
const evidence = require('./evidence');
const fingerprint = require('./fingerprint');
const lifecycle = require('./lifecycle');
const prompt = require('./prompt');
const provider = require('./provider');
const request = require('./request');
const schema = require('./schema');
const validate = require('./validate');

module.exports = {
  ...budget,
  ...evidence,
  ...fingerprint,
  ...lifecycle,
  ...prompt,
  ...provider,
  ...request,
  ...schema,
  ...validate,
};
