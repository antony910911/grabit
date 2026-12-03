// Cloudflare D1 免費版的每日額度（整個帳號共用）用完時的判斷與等待時間

/** Cloudflare D1 的每日額度用完（每天 UTC 午夜、台灣早上 8 點重置） */
export function isD1QuotaError(e: unknown): boolean {
  const m = e instanceof Error ? e.message : String(e);
  return /exceeded D1|free tier daily|daily row (write|read) limit|rows (written|read) limit/i.test(m);
}

/** 多久之後再試：額度用完就等到 UTC 午夜過後（佇列最多只能延後 12 小時，不夠就分兩次），其他錯誤 5 分鐘後 */
export function replayDelaySeconds(e: unknown, now = Date.now()): number {
  if (!isD1QuotaError(e)) return 300;
  const d = new Date(now);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 2, 0);
  return Math.max(60, Math.min(43200, Math.ceil((midnight - now) / 1000)));
}
