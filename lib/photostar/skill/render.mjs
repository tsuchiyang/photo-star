import { randomUUID } from 'node:crypto';
import { link, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { collectImage, readImageAttempts, reserveImage } from './image.mjs';
import { createResult } from './result.mjs';
import { readPrepared } from './run.mjs';
import { readSkillContext, verifyCurrentOriginals } from './sources.mjs';

/** Reserve the prepared host arguments after re-reading the current per-original rights. */
export async function dispatchPrepared(runDir) {
  const { job, request, pack } = await readPrepared(runDir);
  if (job.status !== 'prepared') throw new Error('Image dispatch is unavailable for this preparation: ' + job.status);
  const { maxCandidates, maxRetries } = request;
  return reserveImage(runDir, pack.hostArgs, { maxCandidates, maxRetries, shotId: job.requestId }, {
    renderer: request.renderer, expectedOrdinal: 1, orderedAssets: pack.orderedAssets,
    verifyAttachments: async assets => verifyCurrentOriginals(assets, request, await readSkillContext(job.contextFile)),
  });
}

export async function atomicWrite(path, data, { ifAbsent = false } = {}) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, data, { flag: 'wx', flush: true });
    if (ifAbsent) {
      try { await link(temporary, path); }
      catch (error) { if (error.code === 'EEXIST') return false; throw error; }
    } else await rename(temporary, path);
    return true;
  } finally {
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

async function existingResult(path) {
  try { return createResult(JSON.parse(await readFile(path, 'utf8'))); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

const errorText = receipt => typeof receipt.error === 'string' ? receipt.error : receipt.error.message;

function reportFor(result) {
  const lines = ['# ' + result.requestId, '', result.status === 'candidate' ? '原片已收取，等待看片。' : '最近一次 Image 调用未返回可用候选。', ''];
  for (const receipt of result.render.receipts) {
    if (receipt.execution === 'synthetic') lines.push('此候选为离线程序合成的测试图。');
    if (receipt.media) {
      const { path, width, height } = receipt.media;
      const name = basename(path);
      lines.push('- 第 ' + receipt.ordinal + ' 次调用返回 ' + width + ' × ' + height + ' 像素。[' + name + '](raw/' + name + ')');
    } else {
      lines.push('- 第 ' + receipt.ordinal + ' 次调用失败。' + errorText(receipt));
    }
  }
  return lines.join('\n') + '\n';
}

/** Persist the observed host return and the request's §16 result. Recollecting preserves subsequent selection. */
export async function collectPrepared(runDir, observation) {
  const { job, intent, retrieval, layout } = await readPrepared(runDir);
  const receipt = await collectImage(runDir, observation);
  const attempts = (await readImageAttempts(runDir)).filter(step => step.receipt);
  const latest = attempts.at(-1);
  const receipts = attempts.map(step => step.receipt);
  const render = { receipts, artifacts: receipts.filter(row => row.media).map(row => row.media.path) };
  const file = join(layout.root, 'result.json');
  const prior = await existingResult(file);
  if (prior?.requestId === job.requestId && isDeepStrictEqual(prior.render, render)) return { receipt, result: prior };

  const failed = latest.receipt.status === 'failed';
  const result = createResult({
    requestId: job.requestId, status: failed ? 'failed' : 'candidate', intent, retrieval, render,
    referencePack: { orderedAssets: latest.permit.orderedAssets, prompt: latest.permit.args.prompt },
    critique: prior?.critique ?? [], report: layout.report, ...(failed ? { failureReason: errorText(latest.receipt) } : {}),
  });
  await atomicWrite(layout.report, reportFor(result));
  await atomicWrite(file, JSON.stringify(result, null, 2) + '\n');
  return { receipt, result };
}
