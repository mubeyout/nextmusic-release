// licenseEntitlement.js —— 权益/档位/端型两层门控(1125h 四档填实)
// 口径:免费=纯洛雪(lxmusic)形态播放器,phone/desktop/web 本地受限;付费档开放 hd/tv/car 与后台服务。
// 两层门控:① 端型能否登录 ② 端内功能是否开放。骨架期不硬拦截现有端点,仅提供判定与查询。
"use strict";

const CLIENT_TYPES = ["phone", "desktop", "hd", "tv", "car", "web"];

// 与客户端 licenseCore.ts TIER_FEATURES 对齐的功能码(落地产品化时再定对外文案)
const FEATURE_CODES = [
  "eq_custom", "lyrics_deep", "webdav_backup", "offline_batch",
  "progress_roam", "tv_pack", "carlink", "theme_store", "share_group",
  "api_webhook", "commercial_license", "priority_support",
];

// Pro 基础功能码(tier2/3/4 共有);share_group 家庭/商业;tier4 专属商用与支持。
const PRO_BASE_FEATURES = [
  "eq_custom", "lyrics_deep", "webdav_backup", "offline_batch",
  "progress_roam", "theme_store", "tv_pack", "carlink",
];
const FAMILY_FEATURES = ["share_group"];
const COMMERCIAL_FEATURES = ["api_webhook", "commercial_license", "priority_support"];

// 四档:价格/端型/设备位/配额按 4.10 表 A/B/C 填实。-1 = 不限(按席位)。
// billing: lifetime=买断终身。shopUrl=爱发电该档下单链接(公开商品链接,非敏感)。
const AF_PLAN = '528f3c58bb2111f1aab25254001e7c00';
function afOrderUrl(skuId) {
  return 'https://afdian.com/order/create?product_type=1&plan_id=' + AF_PLAN +
    '&sku=' + encodeURIComponent(JSON.stringify([{ sku_id: skuId, count: 1 }])) + '&viokrz_ex=0';
}
const DEFAULT_TIERS = {
  free: {
    id: "free", name: "免费版", price: 1.00, currency: "CNY",
    clientTypes: ["phone", "desktop", "web"],
    features: ["local_play", "local_source", "basic_playlist", "basic_eq_preset", "basic_lyric", "manual_offline"],
    devicesByType: { phone: 0, desktop: 0, hd: 0, tv: 0, car: 0, web: 0 },
    quotas: {
      maxInstances: 0, maxUsers: 1, migrations: 0,
      libraryConnections: 2, cloudQuotaMB: 0, cacheMB: 2000, snapshotNum: 10, parallel: 1,
    },
    backend: false,
    shopUrl: afOrderUrl('5297094cbb2111f19daf5254001e7c00'),
  },
  tier2: {
    id: "tier2", name: "Pro 个人终身版", price: 29.90, currency: "CNY", billing: "lifetime",
    clientTypes: ["phone", "desktop", "hd", "tv", "car", "web"],
    features: PRO_BASE_FEATURES.slice(),
    devicesByType: { phone: 1, desktop: 1, hd: 1, tv: 1, car: 1, web: 1 },
    quotas: {
      maxInstances: 1, maxUsers: 1, migrations: 2,
      libraryConnections: 5, cloudQuotaMB: 1024, cacheMB: 5000, snapshotNum: 20, parallel: 2,
    },
    backend: true,
    shopUrl: afOrderUrl('529e3ceebb2111f184435254001e7c00'),
  },
  tier3: {
    id: "tier3", name: "Pro 家庭终身版", price: 119.00, currency: "CNY", billing: "lifetime",
    clientTypes: ["phone", "desktop", "hd", "tv", "car", "web"],
    features: PRO_BASE_FEATURES.concat(FAMILY_FEATURES),
    devicesByType: { phone: 5, desktop: 5, hd: 5, tv: 5, car: 1, web: 1 },
    quotas: {
      maxInstances: 1, maxUsers: 5, migrations: 5,
      libraryConnections: 10, cloudQuotaMB: 5120, cacheMB: 10000, snapshotNum: 50, parallel: 3,
    },
    backend: true,
    shopUrl: afOrderUrl('00786666bb4311f19f185254001e7c00'),
  },
  tier4: {
    id: "tier4", name: "Pro 商业版", price: 299.90, currency: "CNY", billing: "lifetime",
    clientTypes: ["phone", "desktop", "hd", "tv", "car", "web"],
    features: PRO_BASE_FEATURES.concat(FAMILY_FEATURES, COMMERCIAL_FEATURES),
    devicesByType: { phone: -1, desktop: -1, hd: -1, tv: -1, car: -1, web: 1 },
    quotas: {
      maxInstances: 1, maxUsers: 15, migrations: -1,
      libraryConnections: -1, cloudQuotaMB: -1, cacheMB: -1, snapshotNum: -1, parallel: 5,
    },
    backend: true,
    shopUrl: afOrderUrl('007fae08bb4311f1af445254001e7c00'),
  },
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
  const devicesByType = Object.assign({}, tier.devicesByType || {});
  return {
    plan, expired, expireAt,
    tier: { id: tier.id, name: tier.name, price: tier.price, currency: tier.currency, backend: !!tier.backend, placeholder: !!tier._placeholder },
    clientTypes, features, devicesByType,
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

// 端型设备位上限;-1/undefined 不限;0 = 该端不开放。hd/tv 共享档位额,读同一份配置。
function getDeviceCap(ent, clientType) {
  if (!ent || !clientType) return 0;
  const map = ent.devicesByType || {};
  if (!(clientType in map)) return 0;
  const v = Number(map[clientType]);
  if (Number.isNaN(v)) return 0;
  return v < 0 ? -1 : v;
}

function getQuota(ent, key, fallback) {
  if (!ent || !ent.quotas || !(key in ent.quotas)) return fallback;
  return ent.quotas[key];
}

// 配额项对外文案(服务端拦截提示用)
const QUOTA_LABEL = {
  maxUsers: '账号数', maxInstances: '后台实例位', migrations: '换机次数',
  libraryConnections: '媒体库连接', cloudQuotaMB: '云空间',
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
    return { id: t.id, name: t.name, price: t.price, currency: t.currency, billing: t.billing || '', clientTypes: t.clientTypes, features: t.features, devicesByType: t.devicesByType, quotas: t.quotas, backend: !!t.backend, placeholder: !!t._placeholder, shopUrl: t.shopUrl || '' };
  });
}

// 按爱发电 SKU(及 plan_id)映射内部档位;未命中 / plan_id 不符返回 null。映射表来自 config.license.afdian.skuMap。
function resolveTierBySku(config, skuId, planId) {
  const af = (config && config.license && config.license.afdian) || {};
  if (af.planId && planId && String(planId) !== String(af.planId)) return null;
  const skuMap = af.skuMap || {};
  const sid = String(skuId || '');
  if (sid && skuMap[sid] && TIER_IDS.includes(skuMap[sid])) return skuMap[sid];
  return null;
}

module.exports = {
  CLIENT_TYPES, FEATURE_CODES, TIER_IDS, QUOTA_LABEL,
  loadTiers, resolveEntitlement, canAccessClient, canUseFeature, getQuota, getDeviceCap,
  quotaCheck, limitCheck, tierSummary, resolveTierBySku,
};
