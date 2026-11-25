// licenseEntitlement.js —— 权益/档位/端型两层门控骨架(1124 商业化,未定项配置占位)
// 口径:免费=纯洛雪(lxmusic)形态播放器,仅 phone/desktop;付费档开放 hd/tv/car/web 与后台服务。
// 两层门控:① 端型能否登录 ② 端内功能是否开放。骨架期不硬拦截现有端点,仅提供判定与查询。
"use strict";

const CLIENT_TYPES = ["phone", "desktop", "hd", "tv", "car", "web"];

// 与客户端 licenseCore.ts TIER_FEATURES 对齐的功能码(落地产品化时再定对外文案)
const FEATURE_CODES = [
  "eq_custom", "lyrics_deep", "webdav_backup", "offline_batch",
  "progress_roam", "tv_pack", "carlink", "theme_store", "share_group",
];

// 五档占位:价格为 1124 新骨架;端型/权益/配额待拍板填实。付费档 features/quotas 留空=待配置。
const DEFAULT_TIERS = {
  free: {
    id: "free", name: "免费版", price: 0, currency: "CNY",
    clientTypes: ["phone", "desktop"],
    features: ["local_play", "local_source", "basic_playlist", "basic_eq_preset", "basic_lyric", "manual_offline"],
    quotas: { maxUsers: 1, libraryConnections: 2, cloudQuotaMB: 0, cacheMB: 2000, snapshotNum: 10, parallel: 1 },
    backend: false,
  },
  tier2: { id: "tier2", name: "Pro 入门", price: 29.9, currency: "CNY", clientTypes: ["phone", "desktop", "hd", "tv", "car", "web"], features: [], quotas: {}, backend: true, _placeholder: true },
  tier3: { id: "tier3", name: "Pro 家庭", price: 119.9, currency: "CNY", clientTypes: ["phone", "desktop", "hd", "tv", "car", "web"], features: [], quotas: {}, backend: true, _placeholder: true },
  tier4: { id: "tier4", name: "Pro 旗舰", price: 299.9, currency: "CNY", clientTypes: ["phone", "desktop", "hd", "tv", "car", "web"], features: [], quotas: {}, backend: true, _placeholder: true },
  tier5: { id: "tier5", name: "商业版", price: 599.9, currency: "CNY", clientTypes: ["phone", "desktop", "hd", "tv", "car", "web"], features: [], quotas: {}, backend: true, _placeholder: true },
};

const TIER_IDS = Object.keys(DEFAULT_TIERS);

function loadTiers(config) {
  const override = (config && config.license && config.license.tiers) || {};
  const out = {};
  for (const id of TIER_IDS) out[id] = Object.assign({}, DEFAULT_TIERS[id], override[id] || {});
  return out;
}

function normalizePlan(plan) {
  return TIER_IDS.includes(plan) ? plan : "free";
}

// 解析用户权益:旧用户/缺省=free;到期回落 free;entitlements 显式追加可覆盖档默认功能。
function resolveEntitlement(user, config) {
  const tiers = loadTiers(config);
  let plan = normalizePlan((user && user.plan) || "free");
  const expireAt = (user && user.planExpireAt) || null;
  let expired = false;
  if (expireAt && Number(expireAt) <= Date.now()) { plan = "free"; expired = true; }
  const tier = tiers[plan];
  const extraFeatures = Array.isArray(user && user.entitlements) ? user.entitlements : [];
  const features = Array.from(new Set((tier.features || []).concat(extraFeatures)));
  const clientTypes = Array.isArray(user && user.clientTypes) && user.clientTypes.length
    ? user.clientTypes : (tier.clientTypes || []);
  return {
    plan, expired, expireAt,
    tier: { id: tier.id, name: tier.name, price: tier.price, currency: tier.currency, backend: !!tier.backend, placeholder: !!tier._placeholder },
    clientTypes, features,
    quotas: Object.assign({}, tier.quotas || {}),
    licenseKey: (user && user.licenseKey) || "",
    orderRef: (user && user.orderRef) || "",
  };
}

function canAccessClient(ent, clientType) {
  if (!ent || !clientType) return false;
  return (ent.clientTypes || []).includes(clientType);
}

function canUseFeature(ent, feature) {
  if (!ent || !feature) return false;
  return (ent.features || []).includes(feature);
}

function getQuota(ent, key, fallback) {
  if (!ent || !ent.quotas || !(key in ent.quotas)) return fallback;
  return ent.quotas[key];
}

// 配额项对外文案(服务端拦截提示用)
const QUOTA_LABEL = {
  maxUsers: '账号数', libraryConnections: '媒体库连接', cloudQuotaMB: '云空间',
  cacheMB: '缓存', snapshotNum: '快照', parallel: '并行任务', publicGrant: '公共库授权人数',
};

// 配额判定:limit 为 null/undefined/-1 = 不限;current 已达或超过 limit 即不允许新增。
// ent 为用户级权益(读 ent.quotas[key]);实例级配额(账号总数/授权人数)传 ent=null + fallbackLimit。
function quotaCheck(ent, key, current, fallbackLimit) {
  const label = QUOTA_LABEL[key] || key;
  let limit = ent && ent.quotas && key in ent.quotas ? ent.quotas[key] : fallbackLimit;
  const cur = Number(current) || 0;
  if (limit == null || Number(limit) < 0) return { ok: true, unlimited: true, limit: null, current: cur, key, label };
  limit = Number(limit);
  const ok = cur < limit;
  return { ok, unlimited: false, limit, current: cur, key, label, message: `已达${label}上限（${limit}），请升级档位或清理后再试` };
}

// 实例级裸限判定(不挂用户档位):limit 直接给定,-1/空=不限。
function limitCheck(key, current, limit) {
  return quotaCheck(null, key, current, limit);
}

// 对外套餐对比骨架(脱敏,不含敏感信息)
function tierSummary(config) {
  const tiers = loadTiers(config);
  return TIER_IDS.map((id) => {
    const t = tiers[id];
    return { id: t.id, name: t.name, price: t.price, currency: t.currency, clientTypes: t.clientTypes, features: t.features, backend: !!t.backend, placeholder: !!t._placeholder };
  });
}

module.exports = {
  CLIENT_TYPES, FEATURE_CODES, TIER_IDS, QUOTA_LABEL,
  loadTiers, resolveEntitlement, canAccessClient, canUseFeature, getQuota,
  quotaCheck, limitCheck, tierSummary,
};
