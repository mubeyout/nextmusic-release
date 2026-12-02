// licenseGuard.js —— 本地离线校验层骨架(1124 商业化)
// 已定口径:不接在线验签、不单独部署校验服务器;设备绑定/吊销名单作为本地数据
// 内嵌现有后端进程,离线比对。本模块只放纯判定与记录规范化,fs 持久化在 server.js。
"use strict";

const REVOKE_KINDS = ["licenseKey", "code", "username"];

// 规范化一条设备绑定记录;缺省字段补齐,非法项剔除。
function normalizeBinding(rec) {
  if (!rec || typeof rec !== "object") return null;
  const licenseKey = String(rec.licenseKey || "").trim();
  const username = String(rec.username || "").trim();
  const deviceId = String(rec.deviceId || "").trim();
  if (!licenseKey && !username) return null;
  const clientType = String(rec.clientType || "").trim();
  const deviceName = String(rec.deviceName || "").slice(0, 60);
  const boundAt = Number(rec.boundAt) > 0 ? Number(rec.boundAt) : Date.now();
  const lastSeenAt = Number(rec.lastSeenAt) > 0 ? Number(rec.lastSeenAt) : boundAt;
  const seenCount = Number(rec.seenCount) > 0 ? Number(rec.seenCount) : 0;
  const out = { licenseKey, username, deviceId, clientType, deviceName, boundAt, lastSeenAt, seenCount };
  if (Number(rec.evictedAt) > 0) out.evictedAt = Number(rec.evictedAt);
  return out;
}

// hd/tv 共享一位池:两端型互相并入同一额度计数。
function _isSharedPool(a, b) {
  const hdTv = (x) => x === "hd" || x === "tv";
  return hdTv(a) && hdTv(b);
}

// 规范化一条吊销记录;kind 限定白名单。
function normalizeRevoked(rec) {
  if (!rec || typeof rec !== "object") return null;
  const key = String(rec.key || "").trim();
  const kind = REVOKE_KINDS.includes(rec.kind) ? rec.kind : "licenseKey";
  if (!key) return null;
  const reason = String(rec.reason || "").slice(0, 120);
  const revokedAt = Number(rec.revokedAt) > 0 ? Number(rec.revokedAt) : Date.now();
  const revokedBy = String(rec.revokedBy || "admin").slice(0, 40);
  return { key, kind, reason, revokedAt, revokedBy };
}

// 离线判定:给定身份标识,命中任一吊销条目即视为已吊销。
// identity: { licenseKey, username, code } —— 缺省字段不参与比对。
function isRevoked(revokedList, identity) {
  if (!Array.isArray(revokedList) || !identity) return false;
  const { licenseKey, username, code } = identity;
  return revokedList.some((r) => {
    if (!r || !r.key) return false;
    if (r.kind === "licenseKey") return !!licenseKey && r.key === licenseKey;
    if (r.kind === "username") return !!username && r.key === username;
    if (r.kind === "code") return !!code && r.key === code;
    return false;
  });
}

// 活跃绑定判定:已被顶替(evictedAt)的记录不计入设备位,仅留审计。
function _isActive(b) { return !!b && !b.evictedAt; }

// 统计某 licenseKey 已绑定设备数(后续席位/设备数校验用,骨架期不强制)。
function countBindings(licenseKey, bindingsList) {
  if (!licenseKey || !Array.isArray(bindingsList)) return 0;
  return bindingsList.filter((b) => _isActive(b) && b.licenseKey === licenseKey).length;
}

// 按端型统计设备位;hd/tv 共享一位池合并计数,端型位不跨端挪用。
function countBindingsByType(licenseKey, bindingsList, clientType) {
  if (!licenseKey || !Array.isArray(bindingsList) || !clientType) return 0;
  return bindingsList.filter((b) => _isActive(b) && b.licenseKey === licenseKey &&
    (b.clientType === clientType || _isSharedPool(b.clientType, clientType))).length;
}

// 查某 licenseKey + deviceId 的活跃绑定记录(已顶替记录不参与复用判定)。
function findBinding(bindingsList, licenseKey, deviceId) {
  if (!Array.isArray(bindingsList)) return null;
  return bindingsList.find((b) => _isActive(b) && b.licenseKey === licenseKey && b.deviceId === deviceId) || null;
}

// ── 绑定规则阈值(4.10 表 D 草案):冷却 24h;离线超时 90 天;迁移窗口 30 天 ──
const COOLDOWN_MS = 24 * 3600 * 1000;
const OFFLINE_MS = 90 * 24 * 3600 * 1000;
const MIGRATION_WINDOW_MS = 30 * 24 * 3600 * 1000;

// 解绑留痕规范化(冷却期判定用;记录不随绑定删除而清除)。
function normalizeUnbind(rec) {
  if (!rec || typeof rec !== "object") return null;
  const licenseKey = String(rec.licenseKey || "").trim();
  const deviceId = String(rec.deviceId || "").trim();
  if (!licenseKey || !deviceId) return null;
  const clientType = String(rec.clientType || "").trim();
  const unboundAt = Number(rec.unboundAt) > 0 ? Number(rec.unboundAt) : Date.now();
  return { licenseKey, deviceId, clientType, unboundAt };
}

// 迁移事件规范化(滚动窗口换机次数统计用)。
function normalizeMigration(rec) {
  if (!rec || typeof rec !== "object") return null;
  const licenseKey = String(rec.licenseKey || "").trim();
  const deviceId = String(rec.deviceId || "").trim();
  if (!licenseKey) return null;
  const clientType = String(rec.clientType || "").trim();
  const at = Number(rec.at) > 0 ? Number(rec.at) : Date.now();
  return { licenseKey, deviceId, clientType, at };
}

// 冷却判定:同 licenseKey + deviceId 在冷却窗内解绑过 -> 期内不可用同一指纹重绑。
function isCoolingDown(unbinds, licenseKey, deviceId, now) {
  if (!Array.isArray(unbinds) || !licenseKey || !deviceId) return false;
  const t = now || Date.now();
  return unbinds.some((u) => u && u.licenseKey === licenseKey && u.deviceId === deviceId &&
    t - Number(u.unboundAt) >= 0 && t - Number(u.unboundAt) < COOLDOWN_MS);
}

// 是否离线:lastSeenAt 超过离线阈值(默认 90 天)。
function isOffline(binding, offlineMs, now) {
  if (!binding) return false;
  const t = now || Date.now();
  const limit = offlineMs > 0 ? offlineMs : OFFLINE_MS;
  return t - Number(binding.lastSeenAt) > limit;
}

// 找可顶替的离线位:同端型(含 hd/tv 共享池),按 lastSeenAt 最旧优先;无可顶替返回 null。
function findEvictable(bindings, licenseKey, clientType, now) {
  if (!Array.isArray(bindings) || !licenseKey || !clientType) return null;
  const t = now || Date.now();
  const candidates = bindings.filter((b) => b && b.licenseKey === licenseKey &&
    (b.clientType === clientType || _isSharedPool(b.clientType, clientType)) && isOffline(b, OFFLINE_MS, t));
  candidates.sort((a, b) => Number(a.lastSeenAt) - Number(b.lastSeenAt));
  return candidates[0] || null;
}

// 滚动窗口内迁移(换机)次数;events 为迁移事件列表。
function countMigrations(events, licenseKey, windowMs, now) {
  if (!Array.isArray(events) || !licenseKey) return 0;
  const t = now || Date.now();
  const win = windowMs > 0 ? windowMs : MIGRATION_WINDOW_MS;
  return events.filter((e) => e && e.licenseKey === licenseKey &&
    t - Number(e.at) >= 0 && t - Number(e.at) <= win).length;
}

module.exports = {
  REVOKE_KINDS,
  COOLDOWN_MS, OFFLINE_MS, MIGRATION_WINDOW_MS,
  normalizeBinding, normalizeRevoked, normalizeUnbind, normalizeMigration,
  isRevoked, countBindings, countBindingsByType, findBinding,
  isCoolingDown, isOffline, findEvictable, countMigrations,
};
