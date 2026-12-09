import { isObject, presentText, ratio } from './common.mjs';
import { normalizeLens } from './lens.mjs';

const identifier = /^[\p{L}\p{N}][\p{L}\p{N}._-]*(?::[\p{L}\p{N}_-][\p{L}\p{N}._-]*)*$/u;
const uriOrFile = /^(?:[a-z]|data|file|https?|ftp|blob):|\.(?:png|jpe?g|webp|gif|tiff?|heic|avif|bmp|svg|psd)$/i;
const seriesHint = /系列|组照|一组|连续多张|\b(?:series|photo set|set of portraits)\b/iu;

function validId(value) {
  return typeof value === 'string' && identifier.test(value) && !uriOrFile.test(value) &&
    !/^(?:unknown|unavailable)$/i.test(value);
}

function projectId(value, field) {
  if (!validId(value)) throw new TypeError(field + ' must contain project or catalog IDs');
  return value;
}

function references(value, field) {
  if (!Array.isArray(value)) throw new TypeError(field + ' must be an array of project or catalog IDs');
  return [...new Set(Array.from(value, id => projectId(id, field)))];
}

function integer(value, field, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new RangeError('Invalid ' + field);
  return value;
}

/** Requests address registered assets by ID. Only the separate project or catalog resolver supplies grants. */
export function normalizeRequest(raw) {
  if (!isObject(raw) || !presentText(raw.brief)) throw new TypeError('A Photo-Star request needs a nonempty brief');
  const {
    identityRefs = [], wardrobeRefs = [], characterId, wardrobeLookId,
    aspectRatio = '4:5', outputCount = 1, maxReferences = 2, maxCandidates = 2,
    renderer = 'image_gen.imagegen', photoshopFinishing = 'off', requireReference = false,
  } = raw;
  if (typeof requireReference !== 'boolean') throw new TypeError('requireReference must be a boolean');
  if (raw.constraints !== undefined && (!Array.isArray(raw.constraints) || !raw.constraints.every(presentText))) throw new TypeError('constraints must be nonempty strings');
  const brief = raw.brief.trim();
  integer(outputCount, 'outputCount', 1);
  integer(maxReferences, 'maxReferences', 0, 3);
  integer(maxCandidates, 'maxCandidates', 1, 2);
  const { maxRetries = maxCandidates - 1 } = raw;
  integer(maxRetries, 'maxRetries', 0, maxCandidates - 1);

  const { mode = outputCount > 1 || seriesHint.test(brief) ? 'series' : 'single' } = raw;
  if (!['single', 'series'].includes(mode)) throw new TypeError('mode must be single or series');
  if (typeof aspectRatio !== 'string' || !aspectRatio.includes(':') || ratio(aspectRatio) === null) {
    throw new TypeError('aspectRatio must be a positive width:height ratio');
  }
  if (!['image_gen.imagegen','external'].includes(renderer)) throw new TypeError('Choose image_gen.imagegen or external');
  if (!['off', 'recipe', 'apply'].includes(photoshopFinishing)) throw new TypeError('Invalid photoshopFinishing');

  return {
    brief, mode, identityRefs: references(identityRefs, 'identityRefs'), wardrobeRefs: references(wardrobeRefs, 'wardrobeRefs'),
    ...(characterId === undefined ? {} : { characterId: projectId(characterId, 'characterId') }),
    ...(wardrobeLookId === undefined ? {} : { wardrobeLookId: projectId(wardrobeLookId, 'wardrobeLookId') }),
    aspectRatio: aspectRatio.trim().replace(/\s*:\s*/, ':'), outputCount,
    ...(raw.lens === undefined ? {} : {lens:normalizeLens(raw.lens)}),
    maxReferences, maxCandidates, maxRetries, renderer, photoshopFinishing, requireReference,
    ...(raw.constraints?.length ? {constraints: raw.constraints.map(t => t.trim())} : {}),
  };
}

/**
 * Both records come from the local resolver. The grant identifies the exact registered original.
 * The renderer adapter verifies the file bytes against this digest at submission.
 */
export function canSendOriginal(asset, grant) {
  if (!isObject(asset) || !isObject(grant) || grant.allowRendererInput !== true ||
      !validId(asset.assetId) || !validId(asset.rightsRecordId) ||
      typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(asset.sha256)) return false;
  if (asset.assetId !== grant.assetId || asset.sha256 !== grant.sha256 || asset.rightsRecordId !== grant.rightsRecordId) return false;

  return [asset, asset.rights, asset.rightsRecord].every(record => record === undefined || (
    isObject(record) &&
    (record.allowRendererInput === undefined || record.allowRendererInput === true) &&
    (record.rightsRecordId === undefined || record.rightsRecordId === grant.rightsRecordId) &&
    (record.rightsId === undefined || record.rightsId === grant.rightsRecordId)
  ));
}
