import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { isObject, presentText } from './common.mjs';
import { canSendOriginal } from './request.mjs';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export async function readDocument(file) {
  return JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
}

const roles = new Set(['pose', 'composition', 'lighting', 'photo_look', 'lens']);
const subjects = new Set(['person', 'group', 'hands', 'object', 'scene']);
const isId = value => typeof value === 'string' && /^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(value);
const hex = /^[0-9a-f]{64}$/;

function normalizeObservations(observations = {}) {
  if (!isObject(observations)) throw new TypeError('observations must map photographic roles to observed features');
  const axes = {};
  for (const [role, cues] of Object.entries(observations)) {
    if (!roles.has(role) || !Array.isArray(cues)) throw new TypeError('Unknown reference role or invalid observation array: ' + role);
    axes[role] = cues.map(cue => {
      if (!isObject(cue) || !isId(cue.tag) || !presentText(cue.instruction)) throw new TypeError('An observation needs a tag and a description of the transferable feature');
      return {tag:cue.tag, instruction:cue.instruction.trim(), origin:'local_observation'};
    });
  }
  return axes;
}

/** All supplied paths are relative to the caller's JSON file unless explicitly absolute. */
export async function readSkillContext(file) {
  if (!file) return {assets:[],contextDigest:null};
  const input = await readDocument(file);
  if (!isObject(input) || !Array.isArray(input.assets)) throw new TypeError('The context must contain an assets array');
  const ids = new Set();
  const assets = input.assets.map(row => {
    if (!isObject(row) || !isId(row.id) || ids.has(row.id) || !presentText(row.path)) throw new TypeError('Each local asset needs a unique ID and path');
    ids.add(row.id);
    if (row.sha256 !== undefined && !hex.test(row.sha256)) throw new TypeError('Invalid SHA-256 for ' + row.id);
    if (row.allowRendererInput !== undefined && typeof row.allowRendererInput !== 'boolean') throw new TypeError('allowRendererInput must be a boolean');
    if (row.subject !== undefined && !subjects.has(row.subject)) throw new TypeError('Unknown subject category: ' + row.id);
    for (const key of ['characterId','wardrobeLookId','duplicateCluster']) {
      if (row[key] !== undefined && !isId(row[key])) throw new TypeError('Invalid ' + key + ' for ' + row.id);
    }
    return {
      assetId:row.id, sourceId:row.id, path:resolve(dirname(resolve(file)),row.path),
      expectedSha256:row.sha256, allowRendererInput:row.allowRendererInput === true,
      subject:row.subject ?? 'object', axes:normalizeObservations(row.observations),
      ...(row.characterId ? {characterId:row.characterId} : {}),
      ...(row.wardrobeLookId ? {wardrobeLookId:row.wardrobeLookId} : {}),
      ...(row.duplicateCluster ? {duplicateCluster:row.duplicateCluster} : {}),
    };
  });
  return {assets,contextDigest:sha256(JSON.stringify(input))};
}

async function resolveAsset(row) {
  if (!row || !row.allowRendererInput) throw new Error('The requested asset has no current renderer permission');
  const hash = sha256(await readFile(row.path));
  if (row.expectedSha256 && row.expectedSha256 !== hash) throw new Error('Reference bytes changed: ' + row.assetId);
  const {expectedSha256, allowRendererInput, ...description} = row;
  const rightsRecordId = 'permission:' + row.assetId;
  const grant = {assetId:row.assetId, rightsRecordId, sha256:hash, path:row.path, allowRendererInput:true};
  return {...description, sha256:hash, rightsRecordId, grant};
}

export async function loadSkillSources(context) {
  const references = context.assets.filter(row => row.allowRendererInput && Object.values(row.axes).some(notes => notes.length));
  return Promise.all(references.map(resolveAsset));
}

export async function resolveProjectAssets(request, context) {
  const ids = {identity:new Set(request.identityRefs), wardrobe:new Set(request.wardrobeRefs)};
  for (const [field,role] of [['characterId','identity'],['wardrobeLookId','wardrobe']]) {
    if (!request[field]) continue;
    const matches = context.assets.filter(row => row[field] === request[field]);
    if (!matches.length) throw new Error('No local assets for ' + field + ' ' + request[field]);
    for (const row of matches) ids[role].add(row.assetId);
  }
  const required = [...new Set([...ids.identity,...ids.wardrobe])];
  if (required.length > 3) throw new RangeError('At most three project originals may be attached');
  const assets = await Promise.all(required.map(async id => {
    const row = context.assets.find(asset => asset.assetId === id);
    if (!row) throw new Error('Unknown project asset: ' + id);
    const asset = await resolveAsset(row);
    const roles = Object.keys(ids).filter(role => ids[role].has(id));
    return {...asset, roles, source:'project'};
  }));
  const lock = request.characterId || request.wardrobeLookId ? {
    characterId:request.characterId ?? null, wardrobeLookId:request.wardrobeLookId ?? null,
    originals:assets.map(({assetId,sha256}) => ({assetId,sha256})),
  } : null;
  return {assets,lock};
}

export async function verifyCurrentOriginals(ordered, request, context) {
  return Promise.all(ordered.map(async attached => {
    const row = context.assets.find(asset => asset.assetId === attached.assetId);
    const current = await resolveAsset(row);
    if (attached.path !== current.path || !canSendOriginal(attached,current.grant)) {
      throw new Error('Original or permission changed for ' + attached.assetId);
    }
    if (attached.kind === 'reference') {
      const observations = attached.observations ?? [];
      if (!observations.length || observations.some(note => !current.axes[note.role]?.some(cue =>
        cue.tag === note.tag && cue.instruction === note.instruction))) throw new Error('The assigned observation changed for ' + attached.assetId);
    } else if (attached.kind === 'project') {
      const permittedRoles = {
        identity:request.identityRefs.includes(row.assetId) || Boolean(request.characterId && request.characterId === row.characterId),
        wardrobe:request.wardrobeRefs.includes(row.assetId) || Boolean(request.wardrobeLookId && request.wardrobeLookId === row.wardrobeLookId),
      };
      if (!attached.roles.every(role=>permittedRoles[role])) throw new Error('The project binding changed for ' + attached.assetId);
    }
    return current.grant;
  }));
}
