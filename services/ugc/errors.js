'use strict';

class UgcError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = 'UgcError';
    this.code = code;
    this.status = status;
  }
}

module.exports = { UgcError };
