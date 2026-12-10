'use strict';

// Large id lists are read in bounded batches so one command never carries an unbounded $in
// and a handful of batches can run side by side.
const DEFAULT_CHUNK = 4000;
const DEFAULT_CONCURRENCY = 4;

function chunk(list, size = DEFAULT_CHUNK) {
  const parts = [];
  for (let start = 0; start < list.length; start += size) parts.push(list.slice(start, start + size));
  return parts;
}

// Reads every batch, at most `concurrency` at a time, and returns the batch results flattened in order.
async function mapInChunks(list, read, { size = DEFAULT_CHUNK, concurrency = DEFAULT_CONCURRENCY } = {}) {
  const parts = chunk(list, size);
  const results = new Array(parts.length);
  let next = 0;
  async function worker() {
    while (next < parts.length) {
      const index = next;
      next += 1;
      results[index] = await read(parts[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, parts.length) }, worker));
  return results.flat();
}

module.exports = { chunk, mapInChunks, DEFAULT_CHUNK };
