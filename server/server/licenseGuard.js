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
  const boundAt = Number(rec.boundAt) > 0 ? Number(rec.boundAt) : Date.now();
  const lastSeenAt = Number(rec.lastSeenAt) > 0 ? Number(rec.lastSeenAt) : boundAt;
  return { licenseKey, username, deviceId, clientType, boundAt, lastSeenAt };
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

// 统计某 licenseKey 已绑定设备数(后续席位/设备数校验用,骨架期不强制)。
function countBindings(licenseKey, bindingsList) {
  if (!licenseKey || !Array.isArray(bindingsList)) return 0;
  return bindingsList.filter((b) => b && b.licenseKey === licenseKey).length;
}

// 查某 licenseKey + deviceId 的绑定记录。
function findBinding(bindingsList, licenseKey, deviceId) {
  if (!Array.isArray(bindingsList)) return null;
  return bindingsList.find((b) => b && b.licenseKey === licenseKey && b.deviceId === deviceId) || null;
}

module.exports = {
  REVOKE_KINDS,
  normalizeBinding, normalizeRevoked,
  isRevoked, countBindings, findBinding,
};
