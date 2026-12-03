'use strict';

const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('crypto');

const KEY_VERSION = 1;
const ALGORITHM = 'aes-256-gcm';
const CONTEXT = 'ugc-media-handoff-v1';

function resolveSecret(env = process.env) {
  const dedicated = String(env.UGC_MEDIA_HANDOFF_SECRET || '').trim();
  if (dedicated) return dedicated;
  const admin = String(env.ADMIN_JWT_SECRET || '').trim();
  if (admin) return admin;
  return null;
}

function deriveKey(env = process.env) {
  const secret = resolveSecret(env);
  if (!secret) {
    const err = new Error('No encryption secret available for durable media handoffs.');
    err.code = 'media_handoff_secret_missing';
    throw err;
  }
  return createHash('sha256').update(`${secret}:${CONTEXT}`).digest();
}

function encryptPayload(payload, env = process.env) {
  const key = deriveKey(env);
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    keyVersion: KEY_VERSION,
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function decryptPayload(envelope, env = process.env) {
  if (!envelope || !envelope.ciphertext || !envelope.iv || !envelope.authTag) {
    const err = new Error('Encrypted media handoff envelope is incomplete.');
    err.code = 'media_handoff_envelope_invalid';
    throw err;
  }
  if (Number(envelope.keyVersion) !== KEY_VERSION) {
    const err = new Error('Unsupported media handoff key version.');
    err.code = 'media_handoff_key_version';
    throw err;
  }
  const key = deriveKey(env);
  const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64'));
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
  return JSON.parse(plaintext);
}

function encryptionAvailable(env = process.env) {
  return Boolean(resolveSecret(env));
}

module.exports = {
  KEY_VERSION,
  CONTEXT,
  resolveSecret,
  encryptionAvailable,
  encryptPayload,
  decryptPayload,
};
