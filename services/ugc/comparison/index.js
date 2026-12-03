'use strict';

const contract = require('./contract');
const { compareSubjects } = require('./compare');

module.exports = {
  ...contract,
  compareSubjects,
};
