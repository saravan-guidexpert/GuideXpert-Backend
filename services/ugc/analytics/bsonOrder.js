'use strict';

// MongoDB's comparison order for the value types analytics rows hold, so that rankings computed in memory order
// exactly as a $sort would: missing and null lowest, then numbers, strings, objects, ObjectIds, booleans, dates.

function typeRank(value) {
  if (value == null) return 0;
  if (typeof value === 'number') return 1;
  if (typeof value === 'string') return 2;
  if (typeof value === 'boolean') return 8;
  if (value instanceof Date) return 9;
  if (value && value._bsontype === 'ObjectId') return 7;
  return 3;
}

function compareValues(left, right) {
  const leftRank = typeRank(left);
  const rightRank = typeRank(right);
  if (leftRank !== rightRank) return leftRank - rightRank;
  if (leftRank === 0) return 0;
  if (leftRank === 1) return left === right ? 0 : (left < right ? -1 : 1);
  if (leftRank === 9) return left.getTime() - right.getTime();
  const leftText = String(left);
  const rightText = String(right);
  if (leftText === rightText) return 0;
  return leftText < rightText ? -1 : 1;
}

module.exports = { compareValues };
