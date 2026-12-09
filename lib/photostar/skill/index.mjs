import { join } from 'node:path';
import { reviewPrepared as recordReview } from './critique.mjs';
import { applyPrepared, finishPrepared, selectedExposure } from './finishing.mjs';
import { readDocument } from './sources.mjs';

export { prepareSkillRun, normalizeRequest, outputLayout } from './run.mjs';
export { dispatchPrepared, collectPrepared } from './render.mjs';
export { prepareRetry, dispatchRetry } from './critique.mjs';
export { finishPrepared, applyPrepared };
export async function upscalePrepared(runDir,options) {
  if(options?.coverFile!==undefined && (typeof options.coverFile!=='string' || !options.coverFile.trim())) {
    throw new Error('Provide a layered coverFile');
  }
  const {upscalePrepared:render}=await import('./upscale.mjs');
  const result=await render(runDir,options);
  if(options?.coverFile===undefined)return result;
  const {selection}=await selectedExposure(runDir);
  const {finishUpscaledCover}=await import('../../../tools/photoshop-finishing/upscale-cover.mjs');
  return {...result,photoshop:await finishUpscaledCover(result,selection.path,options.coverFile)};
}

export async function editorialPrepared(runDir, options) {
  if (options?.photoshop !== undefined && typeof options.photoshop !== 'boolean') throw new TypeError('photoshop must be true or false');
  const {editorialPrepared: build} = await import('./magazine-layout.mjs');
  const edition = await build(runDir, options);
  if (options?.photoshop !== true) return edition;
  const {finishEditorialInPhotoshop} = await import('../../../tools/photoshop-finishing/magazine-layout.mjs');
  return {...edition,photoshop:await finishEditorialInPhotoshop(edition)};
}

export async function reviewPrepared(runDir, observation) {
  const review = await recordReview(runDir, observation);
  if (!review.keep) return review;
  const {photoshopFinishing} = await readDocument(join(runDir, 'request.json'));
  if (photoshopFinishing === 'recipe') return {...review, finishing:await finishPrepared(runDir)};
  if (photoshopFinishing === 'apply') return {...review, finishing:await applyPrepared(runDir)};
  return review;
}

export {parseIntent} from './intent.mjs';
export {compileReferencePack} from './compiler.mjs';
export {selectMinimalPack} from './retrieval.mjs';
export {writeBlindContactSheet} from '../selection/contact-sheet.mjs';
