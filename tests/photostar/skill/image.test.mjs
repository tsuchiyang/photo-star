import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { reserveImage, collectImage } from '../../../lib/photostar/skill/image.mjs';

import { syntheticPng } from '../../../examples/synthetic-image.mjs';
const bytes = syntheticPng(16, 12);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const args = { prompt: 'A single window-lit portrait.', transparent_background: false };
const limits = { shotId: 'shot-01', maxCandidates: 2, maxRetries: 1 };
const moduleUrl = new URL('../../../lib/photostar/skill/image.mjs', import.meta.url).href;

async function setup(t) {
  const parent = await realpath(tmpdir());
  const dir = await mkdtemp(join(parent, 'photostar-skill-image-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(dir)), parent);
    await rm(dir, { recursive: true });
  });
  const nativePath = join(dir, 'native.png');
  await writeFile(nativePath, bytes);
  return { runDir: join(dir, 'outputs', 'shot-01'), nativePath };
}

test('a reserved host call collects the unchanged original PNG, submitted arguments and available timing', async t => {
  const { runDir, nativePath } = await setup(t);
  const permit = await reserveImage(runDir, args, limits);
  assert.equal(permit.tool, 'image_gen.imagegen');
  assert.deepEqual(permit.args, args);
  assert.deepEqual(permit.orderedAssets, []);
  assert.deepEqual([permit.ordinal, permit.kind], [1, 'generate']);
  const start = new Date().toISOString();
  const finish = new Date(Date.parse(start) + 2080).toISOString();
  const observation = { attemptId: permit.attemptId, submittedArgs: args, nativePath, outputHint: 'native PNG',
    startedAt: start, finishedAt: finish };
  const receipt = await collectImage(runDir, observation);
  assert.equal(receipt.status, 'returned');
  assert.equal(receipt.outputHint, 'native PNG');
  assert.equal(receipt.nativePath, nativePath);
  assert.deepEqual(receipt.submittedArgs, args);
  assert.deepEqual(receipt.media, { path: join(runDir, 'raw', 'candidate-01.png'), sha256: sha256(bytes),
    width: 16, height: 12, bytes: bytes.length, mimeType: 'image/png' });
  assert.deepEqual(await readFile(receipt.media.path), bytes);
  assert.equal(receipt.timing.elapsedMs, 2080);
  assert.deepEqual(receipt.provider, { seed: 'unknown', backendBuild: 'unknown', cost: 'unknown' });
  assert.deepEqual(await collectImage(runDir, observation), receipt);
  await unlink(nativePath);
  assert.deepEqual(await collectImage(runDir, observation), receipt);
  await writeFile(receipt.media.path, 'changed');
  await assert.rejects(collectImage(runDir, observation), /PNG|changed|digest/i);
});

test('a fresh process sees indeterminate work, and concurrent reservations and retries spend each slot once', async t => {
  const { runDir } = await setup(t);
  const concurrent = await Promise.allSettled(Array.from({ length: 4 }, () => reserveImage(runDir, args, limits)));
  const admitted = concurrent.filter(result => result.status === 'fulfilled');
  assert.equal(admitted.length, 1);
  const first = admitted[0].value;
  for (const failure of concurrent.filter(result => result.status === 'rejected')) {
    assert.equal(failure.reason.code, 'IMAGE_ATTEMPT_IN_FLIGHT');
    assert.equal(failure.reason.attemptId, first.attemptId);
  }
  // The new process has no in-memory knowledge of the reservation.
  const child = "const [url,run,args,limits]=process.argv.slice(1); const {reserveImage}=await import(url);" +
    "try { await reserveImage(run,JSON.parse(args),JSON.parse(limits)); process.exitCode=1; }" +
    "catch (e) { console.log(JSON.stringify([e.code,e.attemptId])); }";
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', child,
    moduleUrl, runDir, JSON.stringify(args), JSON.stringify(limits)], { windowsHide: true });
  assert.deepEqual(JSON.parse(stdout), ['IMAGE_ATTEMPT_IN_FLIGHT', first.attemptId]);
  const noImage = { attemptId: first.attemptId, submittedArgs: args, error: 'Host timed out' };
  const failed = await collectImage(runDir, noImage);
  assert.deepEqual([failed.status, failed.error, failed.media, failed.timing.elapsedMs], ['failed', noImage.error, null, 'unknown']);
  assert.deepEqual(await collectImage(runDir, noImage), failed);
  const retry = await reserveImage(runDir, { ...args, prompt: 'Recompiled portrait.' }, limits);
  assert.deepEqual([retry.ordinal, retry.kind], [2, 'retry']);
  await collectImage(runDir, { attemptId: retry.attemptId, submittedArgs: retry.args, error: 'Second failure' });
  await assert.rejects(reserveImage(runDir, args, limits), { code: 'IMAGE_BUDGET_EXHAUSTED' });
  await assert.rejects(reserveImage(runDir, args, { ...limits, shotId: 'other' }), /budget|shot/i);
});

test('the original registered limits survive restart and cannot be enlarged to run a retry', async t => {
  const { runDir } = await setup(t);
  const single = { maxCandidates: 1, maxRetries: 0 };
  const first = await reserveImage(runDir, args, single);
  await collectImage(runDir, { attemptId: first.attemptId, submittedArgs: args, error: 'No output' });
  await assert.rejects(reserveImage(runDir, args, single), { code: 'IMAGE_BUDGET_EXHAUSTED' });
  await assert.rejects(reserveImage(runDir, args, { maxCandidates: 2, maxRetries: 1 }), /budget/i);
  for (const invalid of [{ maxCandidates: 3, maxRetries: 1 }, { maxCandidates: 2, maxRetries: 2 }]) {
    await assert.rejects(reserveImage(runDir, args, invalid), /budget/i);
  }
});

test('dispatch checks registered paths, fresh grants, actual byte digests and ordered attachment slots', async t => {
  const { runDir, nativePath } = await setup(t);
  const asset = { index: 1, assetId: 'test-shape', path: nativePath, sha256: sha256(bytes),
    rightsRecordId: 'test-permission-a', primaryRole: 'identity' };
  const secondPath = join(dirname(nativePath), 'other.jpg');
  const otherBytes = Buffer.from([255, 216, 255, 217]);
  await writeFile(secondPath, otherBytes);
  const other = { index: 2, assetId: 'fixture:second', path: secondPath, sha256: sha256(otherBytes), rightsRecordId: 'test-permission-b' };
  const orderedAssets = [asset, other];
  const hostArgs = { ...args, referenced_image_paths: [nativePath, secondPath] };
  const grants = orderedAssets.map(row => ({ ...row, allowRendererInput: true }));
  const verifyAttachments = async rows => {
    assert.deepEqual(rows, orderedAssets);
    return grants;
  };
  for (const [submitted, options] of [
    [hostArgs, {}], [hostArgs, { orderedAssets }], [args, { orderedAssets, verifyAttachments }],
    [{ ...hostArgs, referenced_image_paths: [secondPath, nativePath] }, { orderedAssets, verifyAttachments }],
    [hostArgs, { orderedAssets, verifyAttachments: async () => [] }],
    [hostArgs, { orderedAssets, verifyAttachments: async () => [grants[0], { ...grants[1], allowRendererInput: 'unknown' }] }],
    [hostArgs, { orderedAssets, verifyAttachments: async () => [grants[0], { ...grants[1], path: nativePath }] }],
    [hostArgs, { orderedAssets, verifyAttachments: async () => [grants[0], { ...grants[1], rightsRecordId: 'borrowed' }] }],
  ]) await assert.rejects(reserveImage(runDir, submitted, limits, options), /attachment|grant|order|path/i);
  await writeFile(secondPath, 'different bytes');
  await assert.rejects(reserveImage(runDir, hostArgs, limits, { orderedAssets, verifyAttachments }), /digest|sha-?256/i);
  await writeFile(secondPath, otherBytes);
  const permit = await reserveImage(runDir, hostArgs, limits, { orderedAssets, verifyAttachments });
  assert.deepEqual(permit.args, hostArgs);
  assert.deepEqual(permit.orderedAssets, orderedAssets);
  assert.equal(permit.ordinal, 1);
});

test('collection binds to its reservation and retains one outcome when different observations race', async t => {
  const { runDir, nativePath } = await setup(t);
  const permit = await reserveImage(runDir, args, limits);
  const input = { attemptId: permit.attemptId, submittedArgs: args, nativePath };
  await assert.rejects(collectImage(runDir, { ...input, submittedArgs: { ...args, prompt: 'unrelated' } }), /submitted|argument/i);
  await assert.rejects(collectImage(runDir, { ...input, attemptId: 'another-attempt' }), /reservation|attempt/i);
  await assert.rejects(collectImage(runDir, { ...input, error: 'conflicting outcome' }), /outcome|nativePath/i);
  await writeFile(nativePath, 'not a PNG');
  await assert.rejects(collectImage(runDir, input), /PNG/i);
  await writeFile(nativePath, bytes);
  const results = await Promise.allSettled([
    collectImage(runDir, input), collectImage(runDir, { ...input, outputHint: 'a different return' }),
  ]);
  const success = results.filter(result => result.status === 'fulfilled');
  assert.equal(success.length, 1);
  assert.match(results.find(result => result.status === 'rejected').reason.message, /different|conflict/i);
  assert.deepEqual(await readFile(success[0].value.media.path), bytes);
  await assert.rejects(collectImage(runDir, { attemptId: permit.attemptId, submittedArgs: args, error: 'different' }), /different|conflict/i);
});

test('a committed return survives interruption before its archival filename is available', async t => {
  const { runDir, nativePath } = await setup(t);
  const permit = await reserveImage(runDir, args, limits);
  const observation = { attemptId: permit.attemptId, submittedArgs: args, nativePath };
  const raw = join(runDir, 'raw', 'candidate-01.png');
  await mkdir(dirname(raw), { recursive: true });
  await writeFile(raw, 'foreign artifact');
  await assert.rejects(collectImage(runDir, observation), /PNG|digest/i);
  assert.equal(await readFile(raw, 'utf8'), 'foreign artifact');
  await unlink(raw);
  await unlink(nativePath);
  const recovered = await collectImage(runDir, observation);
  assert.equal(recovered.media.sha256, sha256(bytes));
  assert.deepEqual(await readFile(raw), bytes);
});

test('an empty attachment form or unknown host parameter never becomes a dispatchable permit', async t => {
  const { runDir } = await setup(t);
  for (const invalid of [
    { ...args, referenced_image_paths: null }, { ...args, referenced_image_paths: [] },
    { ...args, referenced_image_paths: undefined }, { ...args, seed: 123 },
    { ...args, transparent_background: true },
  ]) await assert.rejects(reserveImage(runDir, invalid, limits), /argument|attachment/i);
  const permit = await reserveImage(runDir, args, limits);
  assert.equal(permit.ordinal, 1);
});
