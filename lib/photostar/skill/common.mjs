import {createHash} from 'node:crypto';

export const presentText = value => typeof value === 'string' && value.trim().length > 0;
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function ratio(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  if (!presentText(value)) return null;
  const parts = value.trim().split(/\s*[:/]\s*/);
  if (parts.length > 2 || !parts.every(p => /^\d+(?:\.\d+)?$/.test(p) && Number(p) > 0)) return null;
  const quotient = Number(parts[0]) / Number(parts[1] ?? 1);
  return Number.isFinite(quotient) && quotient > 0 ? quotient : null;
}

function sortedJson(value) {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key,sortedJson(value[key])]));
  }
  return value;
}

export function digestOf(data) {
  return createHash('sha256').update(JSON.stringify(sortedJson(data))).digest('hex');
}

