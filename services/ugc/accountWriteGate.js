'use strict';

const UgcCreatorAccount = require('../../models/UgcCreatorAccount');

async function withUgcTransaction(db, work) {
  const topology = db.getClient().topology?.description;
  if (topology?.type === 'Single' && [...topology.servers.values()].every((server) => server.type === 'Standalone')) {
    // Single-server development supports ordinary UGC storage. Confirmation requires a replica set.
    return work(null);
  }
  const session = await db.startSession();
  try {
    return await session.withTransaction(() => work(session), { timeoutMS: 5000, readPreference: 'primary' });
  } finally {
    await session.endSession();
  }
}

// Lock the same document written by deletion confirmation. Merely reading it in a
// snapshot transaction would allow an account-scoped insert to commit after deletion.
async function withAccountWrite(accountId, work, { allowArchived = false } = {}) {
  const filter = { _id: accountId, deletionStatus: null, ...(allowArchived ? {} : { status: 'active' }) };
  return withUgcTransaction(UgcCreatorAccount.db, async (session) => {
    if (!session) return (await UgcCreatorAccount.exists(filter)) ? work(null) : null;
    const lock = await UgcCreatorAccount.updateOne(filter, { $inc: { workRevision: 1 } }, { session });
    return lock.matchedCount ? work(session) : null;
  });
}

module.exports = { withAccountWrite, withUgcTransaction };
