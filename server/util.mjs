import { createHash, randomUUID } from 'node:crypto';

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

/** 生成稳定、不含真实身份的对外标识。 */
export function newId(prefix) {
  return prefix + '-' + randomUUID().replaceAll('-', '').slice(0, 16);
}

/** 键排序后的 JSON，用于幂等指纹；字段顺序不影响结果。 */
export function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
  }
  return value;
}

export function fingerprint(value) {
  return sha256(JSON.stringify(stable(value)));
}

export const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/;

export function isId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

export function sum(values) {
  return values.reduce((total, value) => total + value, 0);
}

export function unique(values) {
  return [...new Set(values)];
}
