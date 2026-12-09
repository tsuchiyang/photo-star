import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digestOf } from './common.mjs';
import { isObject, presentText } from './common.mjs';
import { compileReferencePack } from './compiler.mjs';
import { readImageAttempts, reserveImage } from './image.mjs';
import { atomicWrite } from './render.mjs';
import { createResult } from './result.mjs';
import { retrieveReferences } from './retrieval.mjs';
import { readPrepared } from './run.mjs';
import { loadSkillSources, readDocument, readSkillContext, resolveProjectAssets, verifyCurrentOriginals } from './sources.mjs';

const axes = ['identity', 'wardrobe', 'pose', 'composition', 'lighting', 'photo_look', 'artifact'];
const labels = { identity:'人物', wardrobe:'服装', pose:'动作', composition:'构图', lighting:'光影', photo_look:'成像质感', artifact:'伪影', lens:'镜头外观' };
const states = ['pass', 'minor', 'major', 'unobservable', 'not_applicable'];
const json = value => JSON.stringify(value, null, 2) + '\n';
const reviewFile = (dir, ordinal) => join(dir, 'image-attempts', String(ordinal).padStart(2, '0') + '-review.json');

async function optionalFile(file) {
  try { return await readDocument(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function reviewerOf(reviewer) {
  if (reviewer === undefined) return { kind: 'unspecified' };
  if (!isObject(reviewer) || !['human', 'model','fixture'].includes(reviewer.kind) || !presentText(reviewer.name)) {
    throw new TypeError('A named reviewer must identify its source as human, model or fixture');
  }
  return { kind: reviewer.kind, name: reviewer.name.trim() };
}

function assess(step, request, input, protocol, lens) {
  if (input.protocol !== undefined && input.protocol !== protocol) throw new TypeError('Review protocol differs from the prepared request');
  if (input.reviewer?.kind === 'fixture' && step.receipt.execution !== 'synthetic') throw new Error('Fixture assertions apply to synthetic returns only');
  const requiredAxes = lens ? [...axes, 'lens'] : axes;
  if (!isObject(input.axes) || Object.keys(input.axes).length !== requiredAxes.length) throw new TypeError(lens ? 'Provide a lens observation and the seven photographic axes' : 'Provide all seven review axes');
  const observations = {}, issues = [], attachments = step.permit.orderedAssets;
  for (const axis of requiredAxes) {
    const row = input.axes[axis];
    if (!isObject(row) || !states.includes(row.state) || !presentText(row.note)) throw new TypeError('Missing review state or observation for ' + axis);
    if (row.referenceId !== undefined && !attachments.some(asset => asset.assetId === row.referenceId)) {
      throw new Error('Review reference is not in this candidate’s submitted attachments: ' + row.referenceId);
    }
    const identified = row.referenceId === undefined ? {} : { referenceId: row.referenceId };
    observations[axis] = { state: row.state, note: row.note.trim(), ...identified };
    if (['minor', 'major'].includes(row.state)) issues.push({ axis, severity: row.state, message: row.note.trim(), ...identified });
  }
  const major = issues.filter(issue => issue.severity === 'major');
  const identifiedPhoto = major.some(issue => attachments.some(a => a.kind === 'reference' && a.assetId === issue.referenceId));
  const visible = axis => ['pass', 'minor', 'major'].includes(observations[axis].state);
  const missing = [];
  if (lens && !visible('lens')) missing.push('lens');
  if (!visible('artifact')) missing.push('artifact');
  if (!['pose','composition','lighting','photo_look'].some(visible)) missing.push('photography');
  if ((request.characterId || request.identityRefs.length) && !visible('identity')) missing.push('identity');
  if ((request.wardrobeLookId || request.wardrobeRefs.length) && !visible('wardrobe')) missing.push('wardrobe');
  const qualityAccepted = !major.length && !missing.length;
  let nextAction = 'accept';
  if (protocol === 'product' && !qualityAccepted) {
    const retryAvailable = step.permit.ordinal === 1 && request.maxCandidates > 1 && request.maxRetries > 0;
    nextAction = !major.length || !retryAvailable ? 'stop' : identifiedPhoto ? 'replace_reference' : 'recompile_once';
  }
  return { attemptId: step.permit.attemptId, ordinal: step.permit.ordinal, candidateSha256: step.receipt.media.sha256,
    reviewer: reviewerOf(input.reviewer), protocol, axes: observations, issues, unobservableRequired: missing,
    qualityAccepted, keep: nextAction === 'accept', nextAction };
}

function reasonFor(review) {
  const issues = review.issues.filter(issue => issue.severity === 'major').map(issue => labels[issue.axis] + '项观察为「' + issue.message + '」');
  if (review.unobservableRequired.length) issues.push('无法核实 ' + review.unobservableRequired.join(', '));
  return issues.join('。');
}

/** Apply a reviewer-supplied inspection to the exact returned PNG. No vote or visual observation is synthesized. */
export async function reviewPrepared(runDir, input) {
  const { request, job, layout, intent } = await readPrepared(runDir);
  const history = await readImageAttempts(runDir);
  const matches = history.filter(({ permit, receipt }) => receipt?.media && receipt.media.sha256 === input?.candidateSha256 &&
    (input.attemptId === undefined || input.attemptId === permit.attemptId));
  if (matches.length > 1) throw new Error('Multiple attempts returned this SHA-256. Provide the specific attemptId');
  const [step] = matches;
  if (!step) throw new Error('The review needs the SHA-256 of a returned candidate PNG');
  const protocol = job.protocol ?? 'product';
  const review = assess(step, request, input, protocol, intent.lens);
  const file = reviewFile(layout.root, step.permit.ordinal);
  const latest = step === history.at(-1);
  if (!latest && !(await optionalFile(file))) throw new Error('A later attempt already superseded this candidate');
  await atomicWrite(file, json(review), { ifAbsent: true });
  if (!isDeepStrictEqual(await readDocument(file), review)) throw new Error('This candidate already has a different recorded review');
  if (!latest) return review;

  const resultFile = join(layout.root, 'result.json');
  const prior = createResult(await readDocument(resultFile));
  if (!prior.render.receipts.some(r => r.attemptId === review.attemptId && r.media?.sha256 === review.candidateSha256)) {
    throw new Error('The collected result does not contain the candidate under review');
  }
  if (prior.critique.some(item => isDeepStrictEqual(item, review))) return review;
  const critique = [...prior.critique.filter(item => item.attemptId !== review.attemptId), review];
  const { selectedCandidate, finishing, failureReason, ...base } = prior;
  const status = review.keep ? 'selected' : review.nextAction === 'stop' ? 'failed' : 'candidate';
  const result = createResult({ ...base, status, critique,
    ...(review.keep ? { selectedCandidate: step.receipt.media.path } : {}),
    ...(status === 'failed' ? { failureReason: reasonFor(review) } : {}) });
  await atomicWrite(layout.critique, json(critique));
  if (review.keep) {
    await atomicWrite(layout.selected, json({ requestId: job.requestId, attemptId: review.attemptId,
      candidateSha256: review.candidateSha256, path: step.receipt.media.path, reviewer: review.reviewer,
      selectionBasis: review.reviewer.kind === 'fixture' ? 'fixture_check' : 'technical_review',
      qualityAccepted: review.qualityAccepted }));
  }
  const lines = ['# ' + job.requestId, '', '第 ' + review.ordinal + ' 次返回原片。[' + basename(step.receipt.media.path) +
    '](raw/' + basename(step.receipt.media.path) + ')', '', '看片结果为 ' + review.nextAction + '。'];
  if (reasonFor(review)) lines.push('', reasonFor(review));
  await atomicWrite(layout.report, lines.join('\n') + '\n');
  await atomicWrite(resultFile, json(result));
  return review;
}

async function stopReplacement(layout, reason) {
  const file = join(layout.root, 'result.json');
  const prior = createResult(await readDocument(file));
  await atomicWrite(file, json(createResult({ ...prior, status: 'failed', failureReason: reason })));
  await atomicWrite(layout.report, '# ' + prior.requestId + '\n\n' + reason + '\n');
  throw new Error(reason);
}

async function replaceReferences(prepared, review, original) {
  const { job, request, intent, layout } = prepared;
  const context = await readSkillContext(job.contextFile);
  const [sources, project] = await Promise.all([loadSkillSources(context), resolveProjectAssets(request, context)]);
  const blamedIds = review.issues.filter(issue => issue.severity === 'major').map(issue => issue.referenceId);
  const blamed = original.orderedAssets.filter(a => a.kind === 'reference' && blamedIds.includes(a.assetId));
  const excluded = [...new Set([...blamed.map(a => a.assetId), ...sources.filter(member =>
    blamed.some(a => a.sha256 === member.sha256 || (a.duplicateCluster && a.duplicateCluster === member.duplicateCluster)))
    .map(member => member.assetId)])];
  const limit = Math.min(request.maxReferences, 3 - project.assets.length);
  const retrieval = await retrieveReferences(intent, sources.filter(s=>!project.assets.some(a=>a.sha256===s.sha256)), limit, { exclude: excluded });
  const newcomer = retrieval.selected.some(asset => !original.orderedAssets.some(a => a.sha256 === asset.sha256));
  const rolesToReplace = blamed.flatMap(asset => {
    const affected = review.issues.filter(issue => issue.severity === 'major' && issue.referenceId === asset.assetId &&
      asset.roles.includes(issue.axis)).map(issue => issue.axis);
    return affected.length ? affected : [asset.primaryRole];
  });
  if (!newcomer || rolesToReplace.some(role => !retrieval.selected.some(asset => asset.roles.some(item => item.role === role)))) {
    return stopReplacement(layout, 'No eligible replacement photographic reference covers the identified role. 未发送第二次请求。');
  }
  return { referencePack: compileReferencePack(request, project, retrieval), retrieval, excluded };
}

/** Prepare a distinct second request. An observed host failure alone retries the same arguments. */
export async function prepareRetry(runDir) {
  const prepared = await readPrepared(runDir), { request, layout } = prepared;
  const [first, second] = await readImageAttempts(runDir);
  if (request.maxCandidates < 2 || request.maxRetries < 1 || second?.receipt) throw new Error('The Image retry budget is exhausted');
  if (!first?.receipt) throw new Error('A retry needs the first observed host return');
  const review = first.receipt.media ? await optionalFile(reviewFile(layout.root, 1)) : null;
  if (first.receipt.media && (!review || review.attemptId !== first.permit.attemptId ||
      review.candidateSha256 !== first.receipt.media.sha256 || review.protocol !== 'product' ||
      !['replace_reference', 'recompile_once'].includes(review.nextAction))) throw new Error('There is no review decision permitting a visual retry');
  const action = review?.nextAction ?? 'retry_same_args';
  const parent = { attemptId: first.permit.attemptId, sha256: first.receipt.media?.sha256 ?? null,
    reviewDigest: review ? digestOf(review) : null };
  const file = join(layout.root, 'retry-pack.json');
  const check = record => {
    const { digest, ...body } = record;
    if (digest !== digestOf(body) || body.action !== action || !isDeepStrictEqual(body.parent, parent)) throw new Error('Retry pack differs from its recorded predecessor');
    return record;
  };
  const saved = await optionalFile(file);
  if (saved) return check(saved);

  const original = { ...prepared.pack, orderedAssets: first.permit.orderedAssets, prompt: first.permit.args.prompt, hostArgs: first.permit.args };
  let details = { referencePack: original, excluded: [] };
  if (action === 'replace_reference') details = await replaceReferences(prepared, review, original);
  if (review) {
    const pack = details.referencePack;
    const notes = review.issues.filter(issue => issue.severity === 'major').map(issue => labels[issue.axis] + '项观察为「' + issue.message + '」');
    const prompt = pack.prompt + '\n上一候选出现以下偏差。纠正这些项目，明确指定的动作、服装和构图优先于参考图中的不同细节。\n' + notes.join('\n');
    details.referencePack = { ...pack, prompt, hostArgs: { ...pack.hostArgs, prompt } };
  }
  const body = { action, parent, ...details };
  await atomicWrite(file, json({ ...body, digest: digestOf(body) }), { ifAbsent: true });
  return check(await readDocument(file));
}

export async function dispatchRetry(runDir) {
  const { referencePack } = await prepareRetry(runDir);
  const { job, request } = await readPrepared(runDir);
  return reserveImage(runDir, referencePack.hostArgs,
    { maxCandidates: request.maxCandidates, maxRetries: request.maxRetries, shotId: job.requestId }, {
      renderer: request.renderer, expectedOrdinal: 2, orderedAssets: referencePack.orderedAssets,
      verifyAttachments: async assets => verifyCurrentOriginals(assets, request, await readSkillContext(job.contextFile)),
    });
}
