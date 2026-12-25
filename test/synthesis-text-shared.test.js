import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = path => readFileSync(join(root, path), 'utf8');

const LOCAL_COPY = [
  ['function documentHeading', 'documentHeading'],
  ['function followupLimitations', 'followupLimitations'],
  ['function buildAbstractInput', 'buildAbstractInput'],
  ['const splitLabel', 'splitLabel'],
  ['### Document ${', 'document heading text'],
  ['## Known Limits Of This Opinion', 'follow-up limits heading'],
  ['Documents not reflected in this opinion:', 'follow-up unread-document line'],
];

function localCopies(source, path) {
  return LOCAL_COPY.filter(([needle]) => source.includes(needle)).map(([, name]) => `${path} still defines ${name}; keep it only in public/synthesis-text.js`);
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('document headings and follow-up limits have one shared source', async () => {
  const html = read('public/index.html');
  const appJs = read('public/app.js');
  const synthesisJs = read('api/_lib/synthesis.js');

  const copies = [...localCopies(appJs, 'public/app.js'), ...localCopies(synthesisJs, 'api/_lib/synthesis.js')];
  assert.deepEqual(copies, [], copies.join('\n'));

  assert.equal(existsSync(join(root, 'public/synthesis-text.js')), true, 'public/synthesis-text.js is the shared source for document headings and follow-up limits');
  const shared = read('public/synthesis-text.js');
  assert.match(html, /<script src="\/synthesis-text\.js" defer><\/script>\s*<script src="\/app\.js" defer><\/script>/);
  assert.match(synthesisJs, /import '\.\.\/\.\.\/public\/synthesis-text\.js'/);
  assert.match(shared, /globalThis\.TitleSynthesisText/);
  assert.doesNotMatch(shared, /^\s*(?:import|export)\b/m);

  await import('../public/synthesis-text.js');
  const { documentHeading, buildAbstractInput, followupLimitations, splitLabel } = globalThis.TitleSynthesisText;
  assert.equal(documentHeading({ filename: 'deed.pdf', docNumber: 4 }, 0), '### Document 4: deed.pdf');
  assert.equal(documentHeading({ filename: 'Merged (Documents 1-2)' }, 0), '### Merged (Documents 1-2)');
  assert.equal(
    buildAbstractInput([{ filename: 'deed.pdf', abstract: 'GRANTOR: A', docNumber: 2 }], 'Tract', 'Notes', 'Preamble'),
    'Preamble\n\n**Subject Tract:** Tract\n\n**Additional Context:** Notes\n\n---\n\n### Document 2: deed.pdf\n\nGRANTOR: A\n\n---\n\n',
  );
  assert.equal(splitLabel([{ docNumber: 1 }, { docNumber: 2 }], 0), 'Merged (Documents 1-2)');
  const limits = followupLimitations({
    failedDocuments: [{ filename: 'release.pdf' }],
    warnings: ['synthesis_driver:browser', 'Check the plat by hand.'],
  }, 18_000_000);
  assert.match(limits, /Documents not reflected in this opinion: release\.pdf\./);
  assert.match(limits, /Check the plat by hand\./);
  assert.doesNotMatch(limits, /synthesis_driver/);
});

for (const { name, fn } of tests) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (err) {
    process.exitCode = 1;
    console.error(`not ok - ${name}`);
    console.error(err);
  }
}
