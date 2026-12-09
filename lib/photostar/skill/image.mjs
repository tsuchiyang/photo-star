import { createHash, randomUUID } from 'node:crypto';
import { copyFile, link, mkdir, mkdtemp, readFile, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { verifyPng } from './png.mjs';
import { presentText } from './common.mjs';
import { canSendOriginal } from './request.mjs';

const tool = 'image_gen.imagegen';
const slots = [1, 2];
const missing = error => { if (error.code !== 'ENOENT') throw error; };
const json = value => JSON.stringify(value, null, 2) + '\n';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function files(runDir, ordinal) {
  const index = String(ordinal).padStart(2, '0');
  const attempts = join(resolve(runDir), 'image-attempts');
  const returned = join(attempts, index + '-return');
  return { attempts, request: join(attempts, index + '-request.json'), returned,
    receipt: join(returned, 'receipt.json'), staged: join(returned, 'original.png'),
    raw: join(resolve(runDir), 'raw', 'candidate-' + index + '.png') };
}

async function readRecord(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { missing(error); return null; }
}

function checkLimits(limits) {
  const { maxCandidates, maxRetries, shotId } = limits ?? {};
  if (!slots.includes(maxCandidates) || !Number.isInteger(maxRetries) ||
      maxRetries < 0 || maxRetries > maxCandidates - 1 || (shotId !== undefined && !presentText(shotId))) {
    throw new RangeError('Invalid Image candidate or retry budget');
  }
  return { maxCandidates, maxRetries, ...(shotId === undefined ? {} : { shotId }) };
}

async function verifyInputs(args, assets, resolveGrants) {
  if (!args || !presentText(args.prompt) || args.transparent_background !== false ||
      Object.keys(args).some(key => !['prompt', 'transparent_background', 'referenced_image_paths'].includes(key))) {
    throw new TypeError('Invalid native Image arguments');
  }
  if (Object.hasOwn(args, 'referenced_image_paths') &&
      (!Array.isArray(args.referenced_image_paths) || !args.referenced_image_paths.length)) {
    throw new TypeError('A text-only Image request omits the attachment argument');
  }
  const paths = args.referenced_image_paths ?? [];
  if (!Array.isArray(paths) || !Array.isArray(assets) || assets.length > 3 ||
      !isDeepStrictEqual(paths, assets.map(asset => asset?.path)) ||
      assets.some((row, i) => !row || !isAbsolute(row.path) || (row.index !== undefined && row.index !== i + 1)) ||
      new Set(assets.map(row => row.sha256)).size !== assets.length) throw new Error('Native attachment paths or order differ from the compiled assets');
  if (!paths.length) return;
  if (typeof resolveGrants !== 'function') throw new Error('Image attachments require fresh per-asset grants');
  const grants = await resolveGrants(structuredClone(assets));
  if (!Array.isArray(grants) || grants.length !== assets.length) throw new Error('Missing current attachment grants');
  await Promise.all(assets.map(async (asset, i) => {
    const grant = grants[i];
    if (!canSendOriginal(asset, grant) || typeof grant.path !== 'string' || !isAbsolute(grant.path) ||
        relative(await realpath(asset.path), await realpath(grant.path)) !== '') {
      throw new Error('Attachment path or active grant differs for ' + asset.assetId);
    }
    if (sha256(await readFile(asset.path)) !== asset.sha256) throw new Error('Attachment SHA-256 changed for ' + asset.assetId);
  }));
}

function inFlight(permit) {
  return Object.assign(new Error('An Image call was already reserved. Its host outcome is indeterminate until collected.'), {
    code: 'IMAGE_ATTEMPT_IN_FLIGHT', attemptId: permit.attemptId, ordinal: permit.ordinal,
  });
}

async function publishPermit(path, permit) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, json(permit), { flag: 'wx', flush: true });
    try { await link(temporary, path); return true; }
    catch (error) { if (error.code === 'EEXIST') return false; throw error; }
  } finally { await unlink(temporary).catch(missing); }
}

/** Return a new one-use dispatch permit. A repeated reserve never reissues a pending host call. */
export async function reserveImage(runDir, hostArgs, limits, { orderedAssets = [], verifyAttachments, expectedOrdinal, renderer = tool } = {}) {
  if (![tool,'external'].includes(renderer)) throw new Error('Unknown renderer');
  const budget = checkLimits(limits);
  const args = structuredClone(hostArgs);
  const assets = structuredClone(orderedAssets);
  for (const ordinal of slots) {
    if (ordinal > Math.min(budget.maxCandidates, 1 + budget.maxRetries)) break;
    const paths = files(runDir, ordinal);
    await mkdir(paths.attempts, { recursive: true });
    const previous = await readRecord(paths.request);
    if (previous) {
      if (!isDeepStrictEqual(previous.budget, budget)) throw new Error('Image budget or shot differs from the original reservation');
      const settled = await readRecord(paths.receipt);
      if (!settled) throw inFlight(previous);
      await publishOriginal(paths, settled);
      continue;
    }
    if (expectedOrdinal !== undefined && expectedOrdinal !== ordinal) throw new Error('A retry requires its own reviewed request');
    await verifyInputs(args, assets, verifyAttachments);
    const permit = { tool:renderer, attemptId: 'image-' + randomUUID(), ordinal, kind: ordinal === 1 ? 'generate' : 'retry',
      args, orderedAssets: assets, budget, reservedAt: new Date().toISOString() };
    if (await publishPermit(paths.request, permit)) return permit;
    throw inFlight(await readRecord(paths.request));
  }
  throw Object.assign(new Error('Image candidate or retry budget exhausted'), { code: 'IMAGE_BUDGET_EXHAUSTED' });
}

function timing(startedAt = 'unknown', finishedAt = 'unknown') {
  for (const stamp of [startedAt, finishedAt]) {
    if (stamp !== 'unknown' && (!presentText(stamp) || !Number.isFinite(Date.parse(stamp)))) throw new TypeError('Invalid host timestamp');
  }
  const elapsedMs = startedAt === 'unknown' || finishedAt === 'unknown' ? 'unknown' : Date.parse(finishedAt) - Date.parse(startedAt);
  if (elapsedMs < 0) throw new RangeError('Host return predates the call');
  return { startedAt, finishedAt, elapsedMs };
}

function observedReturn(permit, input) {
  if (!isDeepStrictEqual(permit.args, input.submittedArgs)) throw new Error('Submitted Image arguments differ from the reservation');
  const { error = null, nativePath = null, outputHint = null, execution = 'external_host' } = input;
  if (!['external_host','synthetic'].includes(execution)) throw new Error('Unknown observation execution type');
  if ((error === null) === (nativePath === null) || (error !== null && !presentText(error) && !presentText(error?.message)) ||
      (nativePath !== null && (typeof nativePath !== 'string' || !isAbsolute(nativePath))) ||
      (outputHint !== null && typeof outputHint !== 'string')) {
    throw new TypeError('The Image outcome requires one absolute nativePath or one observed error');
  }
  return { tool:permit.tool, execution, attemptId: permit.attemptId, ordinal: permit.ordinal, kind: permit.kind,
    status: error === null ? 'returned' : 'failed', submittedArgs: permit.args,
    nativePath, outputHint, error: error instanceof Error ? { name: error.name, message: error.message } : error,
    timing: timing(input.startedAt, input.finishedAt), provider: { seed: 'unknown', backendBuild: 'unknown', cost: 'unknown' } };
}

async function publishOriginal(paths, receipt) {
  if (!receipt.media) return;
  if (receipt.media.path !== paths.raw) throw new Error('Recorded candidate path changed');
  await mkdir(dirname(paths.raw), { recursive: true });
  try { await link(paths.staged, paths.raw); }
  catch (error) { if (!['ENOENT', 'EEXIST'].includes(error.code)) throw error; }
  const stored = await verifyPng(paths.raw);
  if (stored.sha256 !== receipt.media.sha256) throw new Error('Archived Image candidate digest changed');
  await unlink(paths.staged).catch(missing);
}

async function settle(paths, base) {
  // Publishing a nonempty directory commits the observed response and its verified pixels together.
  // If the process exits before the raw link is made, the next collect can finish it without the host file.
  const stage = await mkdtemp(join(paths.attempts, '.return-'));
  const pixels = join(stage, 'original.png');
  const record = join(stage, 'receipt.json');
  try {
    let media = null;
    if (base.nativePath) {
      await copyFile(base.nativePath, pixels);
      media = { ...await verifyPng(pixels), path: paths.raw };
    }
    const proposed = { ...base, media };
    await writeFile(record, json(proposed), { flag: 'wx', flush: true });
    try { await rename(stage, paths.returned); }
    catch (error) {
      const winner = await readRecord(paths.receipt);
      if (!winner) throw error;
      if (!isDeepStrictEqual(winner, proposed)) throw new Error('Image attempt already collected with a different outcome');
    }
    await publishOriginal(paths, proposed);
    return proposed;
  } finally {
    await Promise.all([unlink(pixels).catch(missing), unlink(record).catch(missing)]);
    await rmdir(stage).catch(missing);
  }
}

/** Collect the actual host observation. Replays can recover the committed original after the native file expires. */
export async function collectImage(runDir, input) {
  for (const ordinal of slots) {
    const paths = files(runDir, ordinal);
    const permit = await readRecord(paths.request);
    if (!permit || permit.attemptId !== input?.attemptId) continue;
    const base = observedReturn(permit, input);
    const previous = await readRecord(paths.receipt);
    if (!previous) return settle(paths, base);
    const { media, ...recorded } = previous;
    if (!isDeepStrictEqual(recorded, base)) throw new Error('Image attempt already collected with a different outcome');
    if (media) {
      const current = await verifyPng(base.nativePath).catch(error => { missing(error); return null; });
      if (current && current.sha256 !== media.sha256) throw new Error('Native Image return changed after collection');
    }
    await publishOriginal(paths, previous);
    return previous;
  }
  throw new Error('No Image reservation matches this attempt');
}

/** Read observed attempts in reservation order, completing an interrupted archival link when needed. */
export async function readImageAttempts(runDir) {
  const history = [];
  for (const ordinal of slots) {
    const paths = files(runDir, ordinal);
    const permit = await readRecord(paths.request);
    if (!permit) break;
    const receipt = await readRecord(paths.receipt);
    if (receipt) await publishOriginal(paths, receipt);
    history.push({ permit, receipt });
  }
  return history;
}
