import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument } from 'pdf-lib';
import { processChunkAbstraction } from '../api/_lib/abstraction.js';
import { applyAbstractionClaim } from '../api/_lib/jobs.js';

for (const failurePoint of ['second-upload', 'second-insert', 'supersede']) {
  test(`abandoned PDF split ${failurePoint === 'supersede' ? 'leaves children of a reclaimed parent alone' : 'removes the orphaned children'} after ${failurePoint}`, async () => {
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 4; i++) pdf.addPage([200, 200]);
    const bytes = Buffer.from(await pdf.save());
    const parent = { id: 'parent', jobId: 'job_fixture', documentId: 'doc_fixture', chunkOrder: 0,
      originalFilename: 'fixture.pdf', mediaType: 'application/pdf', uploadStatus: 'uploaded',
      abstractionStatus: 'pending', pageStart: 1, pageEnd: 4, sizeBytes: bytes.length, fingerprint: 'fixture' };
    const chunks = new Map([[parent.id, parent]]);
    let inserts = 0, uploads = 0;
    const store = {
      async claimChunkForAbstraction(_jobId, id, options) {
        const row = applyAbstractionClaim(chunks.get(id), options); chunks.set(id, row); return row;
      },
      async createSplitChunk(jobId, documentId, input) {
        if (++inserts === 2 && failurePoint === 'second-insert') throw new Error('fixture storage unavailable');
        const row = { ...input, id: `child${inserts}`, jobId, documentId, abstractionStatus: 'pending' };
        chunks.set(row.id, row); return row;
      },
      async markChunkAbstractionSplitSuperseded(_jobId, id) {
        if (failurePoint === 'supersede') {
          chunks.get(id).abstractionWorkerId = 'worker_reclaimed';
          return null;
        }
        chunks.get(id).abstractionStatus = 'split_superseded'; return chunks.get(id);
      },
      async discardSplitChunk(_jobId, id, { splitParentChunkId, workerId }) {
        const row = chunks.get(id);
        const owner = chunks.get(splitParentChunkId);
        if (!row || row.splitParentChunkId !== splitParentChunkId || row.abstractionStatus !== 'pending') return null;
        if (owner.abstractionStatus !== 'processing' || owner.abstractionWorkerId !== workerId) return null;
        chunks.delete(id);
        return row;
      },
    };
    await processChunkAbstraction(parent, { store, workerId: 'worker_fixture', maxAttempts: 1,
      blobLoader: async () => ({ bytes, mediaType: 'application/pdf' }),
      blobWriter: async () => {
        if (++uploads === 2 && failurePoint === 'second-upload') throw new Error('fixture write failed');
        return { blobKey: 'fixture', blobUrl: 'gs://fixture/child' };
      },
      modelClient: async () => { const error = new Error('timeout'); error.status = 504; throw error; },
    });
    const children = [...chunks.values()].filter(row => row.splitParentChunkId);
    if (failurePoint === 'supersede') {
      assert(children.length > 0 && children.every(row => row.abstractionStatus === 'pending'), JSON.stringify(children));
      return;
    }
    assert.equal(children.length, 0, JSON.stringify(children));
    assert.equal([...chunks.values()].filter(row => row.splitParentChunkId && row.abstractionStatus === 'failed').length, 0, 'no child is left failed');
  });
}
