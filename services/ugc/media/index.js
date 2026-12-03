'use strict';

const acquire = require('./acquire');
const cost = require('./cost');
const limits = require('./limits');
const prepare = require('./prepare');
const process = require('./process');
const security = require('./security');
const storage = require('./storage');
const transcribe = require('./transcribe');
const evidence = require('./packageEvidence');
const inventory = require('./inventory');
const states = require('./states');
const binaries = require('./binaries');
const handoff = require('./handoff');
const durableHandoff = require('./durableHandoff');
const budgetMs = require('./budgetMs');
const multimediaAuthorization = require('./multimediaAuthorization');
const runtimeDiagnostic = require('./runtimeDiagnostic');
const deferred = require('./deferred');
const sameInvocation = require('./sameInvocation');

module.exports = {
  ...limits,
  ...security,
  ...storage,
  ...acquire,
  ...process,
  ...transcribe,
  ...cost,
  ...evidence,
  ...prepare,
  ...inventory,
  ...states,
  ...binaries,
  ...handoff,
  ...durableHandoff,
  ...budgetMs,
  ...multimediaAuthorization,
  ...runtimeDiagnostic,
  ...deferred,
  ...sameInvocation,
};
