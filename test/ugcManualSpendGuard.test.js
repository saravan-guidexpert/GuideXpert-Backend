'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');

test('manual OpenAI scripts do not spend unless their exact approval is passed', () => {
  const root = path.join(__dirname, '..', 'scripts');
  for (const file of ['ugcClassifyApprovedCaptions.js', 'ugcOpenAiSyntheticOnce.js']) {
    const result = spawnSync(process.execPath, [path.join(root, file)], { encoding: 'utf8', timeout: 20000 });
    assert.equal(result.error, undefined, file);
    const line = result.stdout.split('\n').map((item) => item.trim()).find((item) => item.startsWith('{'));
    const body = JSON.parse(line);
    assert.equal(body.executed, false, file);
    assert.equal(body.providerRequests, 0, file);
    assert.equal(result.status, 0, file);
  }
});
