/**
 * 领域时钟。所有业务日期均按场馆当地自然日（本项目合成资料为 UTC+8）计算，
 * 不依赖运行容器的时区。测试可通过 TICKET_NOW 固定"现场当下"，
 * 业务代码统一从这里取时刻，避免不同模块各自调用 Date 造成日期错位。
 */
const OFFSET_MS = 8 * 60 * 60_000;

export const VENUE_TIME_ZONE = '+08:00';

export function now() {
  const override = process.env.TICKET_NOW;
  if (override) {
    const parsed = new Date(override);
    if (Number.isNaN(parsed.getTime())) throw new Error('TICKET_NOW 无效');
    return parsed;
  }
  return new Date();
}

export function nowIso() {
  return now().toISOString();
}

export function toDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

export function localDate(value) {
  const date = toDate(value);
  if (!date) return null;
  return new Date(date.getTime() + OFFSET_MS).toISOString().slice(0, 10);
}

export function localIso(value) {
  const date = toDate(value);
  if (!date) return null;
  return new Date(date.getTime() + OFFSET_MS).toISOString().replace(/\.\d{3}Z$/, '+08:00');
}

export function today() {
  return localDate(now());
}

export function isDateText(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return localDate(value + 'T00:00:00' + VENUE_TIME_ZONE) === value;
}

export function isPastDate(dateText) {
  return dateText < today();
}

export function coversDate(validFrom, validTo, dateText) {
  if (!isDateText(validFrom) || !isDateText(validTo) || !isDateText(dateText)) return false;
  return validFrom <= dateText && dateText <= validTo;
}
