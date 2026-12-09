import { join, resolve } from 'node:path';
import { isObject, presentText } from './common.mjs';

function checkRequestId(id) {
  // A request ID is one portable directory name, including on Windows.
  if (typeof id !== 'string' || !/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(id) || id.endsWith('.') ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)) throw new TypeError('Invalid requestId');
}

/** Describe the request's files under the caller's outputs directory without creating any of them. */
export function outputLayout(requestId, outputsRoot = 'outputs') {
  checkRequestId(requestId);
  if (!presentText(outputsRoot)) throw new TypeError('An outputs directory is required');
  const root = resolve(outputsRoot, requestId);
  const raw = join(root, 'raw');
  const finalDir = join(root, 'final');
  return {
    root, request: join(root, 'request.json'), intent: join(root, 'intent.json'),
    retrieval: join(root, 'retrieval.json'), referencePack: join(root, 'reference-pack.json'),
    renderRequest: join(root, 'render-request.json'), raw,
    candidates: [join(raw, 'candidate-01.png'), join(raw, 'candidate-02.png')],
    critique: join(root, 'critique.json'), selected: join(root, 'selected.json'),
    finishingRecipe: join(root, 'finishing-recipe.json'), finalDir,
    final: join(finalDir, 'final.png'), report: join(root, 'report.md'),
  };
}

function requireArrays(record, keys, name) {
  if (!isObject(record) || keys.some(key => !Array.isArray(record[key]))) {
    throw new TypeError(name + ' must provide arrays for ' + keys.join(', '));
  }
}

/** A candidate can await review, be selected for finishing, or end with a recorded failure reason. */
export function createResult(input) {
  if (!isObject(input)) throw new TypeError('A Photo-Star result is required');
  const { requestId, status, intent, retrieval, referencePack, render, critique, selectedCandidate,
    failureReason, finishing, report } = input;
  checkRequestId(requestId);
  if (!['candidate', 'selected', 'failed'].includes(status)) throw new TypeError('Invalid result status');
  if (!isObject(intent) || !['single', 'series'].includes(intent.mode)) throw new TypeError('Invalid result intent');
  requireArrays(retrieval, ['queries', 'candidates', 'selected'], 'retrieval');
  requireArrays(referencePack, ['orderedAssets'], 'referencePack');
  if (!presentText(referencePack.prompt)) throw new TypeError('referencePack requires a prompt');
  requireArrays(render, ['artifacts', 'receipts'], 'render');
  const { artifacts, receipts } = render;
  if (artifacts.length > 2 || receipts.length > 2 || !Array.from(artifacts).every(presentText) ||
      new Set(artifacts).size !== artifacts.length) throw new TypeError('Invalid render candidates or attempt count');
  if (status !== 'failed' && !artifacts.length) throw new TypeError('A candidate result requires a rendered artifact');
  if (!Array.isArray(critique) || !presentText(report)) throw new TypeError('A result requires critique and report');

  if (status === 'selected') {
    if (!artifacts.includes(selectedCandidate)) throw new TypeError('selectedCandidate must be one of the rendered artifacts');
  } else if (selectedCandidate !== undefined || finishing !== undefined) {
    throw new TypeError('Selection and finishing require a selected result');
  }
  if (status === 'failed' ? !presentText(failureReason) : failureReason !== undefined) {
    throw new TypeError('Only a failed result provides a failureReason');
  }
  if (finishing !== undefined && (!isObject(finishing) ||
      ['recipe', 'preview', 'final'].some(key => finishing[key] !== undefined && !presentText(finishing[key])))) {
    throw new TypeError('Invalid finishing artifact');
  }

  return structuredClone({
    requestId, status, intent, retrieval, referencePack, render, critique, report,
    ...(selectedCandidate === undefined ? {} : { selectedCandidate }),
    ...(failureReason === undefined ? {} : { failureReason }),
    ...(finishing === undefined ? {} : { finishing }),
  });
}
