"use strict";
// NextMusic 商业化管理独立服务(B 方案:进程级与 9527 Web 主服务分离,端口 9526)
// 职责:① 爱发电 Webhook 接收与订单留痕;② 订单管理查询;③ 授权码/设备绑定/吊销名单/审计/用户权益管理;
//       ④ 自动发货:已支付订单按 SKU→档位生成一次性授权码并回写订单。
// 数据文件与主服务共享同一 DATA_PATH,格式一致(离线 JSON,不接在线验签、不独立校验服务):
//   afdian-orders.json  {"orders":[]}
//   invite-codes.json   {"codes":[]}
//   license-bindings.json {"bindings":[]}
//   license-revoked.json  {"revoked":[]}
//   license-audit.json  {"events":[]}
//   users.json          [ {name,plan,planExpireAt,entitlements,clientTypes,licenseKey,orderRef} ]
// 复用 release 仓共享纯模块:
//   ../server/licenseEntitlement.js  (档位/权益/端型/SKU 映射)
//   ../server/licenseGuard.js        (绑定/吊销规范化、离线判定)
//   ../defaultConfig.js              (默认配置底)

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const licenseEntitlement = require('../server/licenseEntitlement');
const licenseGuard = require('../server/licenseGuard');
const defaultConfigMod = require('../defaultConfig');
const baseConfig = (defaultConfigMod && defaultConfigMod.default) || defaultConfigMod || {};

const PORT = parseInt(process.env.PORT || '9526', 10);
const BIND_IP = process.env.BIND_IP || '0.0.0.0';
const dataPath = process.env.DATA_PATH || path.join(process.cwd(), 'data');
const configPath = process.env.CONFIG_PATH || path.join(process.cwd(), 'config.js');

// ── 爱发电 Webhook 验签:官方固定 RSA-2048 公钥,SHA256withRSA;开关 AFDIAN_VERIFY_SIGN=false 可关闭 ──
const AFDIAN_VERIFY_SIGN = process.env.AFDIAN_VERIFY_SIGN !== 'false';
const AFDIAN_PUBLIC_KEY = [
  '-----BEGIN PUBLIC KEY-----',
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwwdaCg1Bt+UKZKs0R',
  '54ylYnuANma49IpgoOwNmk3a0rhg/PQuhUJ0EOZSowIC44l0K3+fqGns3Ygi4',
  'AfmEfS4EKbdk1ahSxu7Zkp2rHMt+R9GarQFQkwSS/5x1dYiHNVMiR8oIXDgjmv',
  'xuNes2Cr8fw9dEF0xNBKdkKgG2qAawcN1nZrdyaKWtPVT9m2Hl0ddOO9thZmV',
  'LFOb9NVzgYfjEgI+KWX6aY19Ka/ghv/L4t1IXmz9pctablN5S0CRWpJW3Cn0k6',
  'zSXgjVdKm4uN7jRlgSRaf/Ind46vMCm3N2sgwxu/g3bnooW+db0iLo13zzuvyn',
  '727Q3UDQ0MmZcEWMQIDAQAB',
  '-----END PUBLIC KEY-----',
].join('\n');

// 验签:sign_str = out_trade_no + user_id + plan_id + total_amount(报文原始文本) 依次拼接;sign 为 base64 的 SHA256withRSA 签名
function verifyAfdianSign(order, sign) {
  if (!AFDIAN_VERIFY_SIGN) return true;
  if (!order || typeof sign !== 'string' || !sign) return false;
  const signStr = [order.out_trade_no, order.user_id, order.plan_id, order.total_amount]
    .map((v) => String(v == null ? '' : v)).join('');
  try {
    return crypto.verify('RSA-SHA256', Buffer.from(signStr, 'utf8'), AFDIAN_PUBLIC_KEY, Buffer.from(sign, 'base64'));
  } catch (e) {
    console.error('[webhook] 验签异常:', e.message);
    return false;
  }
}

// ── TLS 证书:默认读 data/certs/ 下全链 + 私钥,可用 TLS_CERT/TLS_KEY 覆盖;缺证书则降级纯 HTTP ──
const certPath = process.env.TLS_CERT || path.join(dataPath, 'certs', 'nextmusic-fullchain.cer');
const keyPath = process.env.TLS_KEY || path.join(dataPath, 'certs', 'nextmusic.key');
let tlsOptions = null;
try {
  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    tlsOptions = { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
  } else {
    console.warn('[admin] 未找到 TLS 证书,以纯 HTTP 启动:', certPath, keyPath);
  }
} catch (e) {
  console.error('[admin] TLS 证书读取失败,降级 HTTP:', e.message);
  tlsOptions = null;
}

// ── 配置加载:defaultConfig 为底,config.js 深合并覆盖(嵌套对象补齐,数组/标量直接覆盖) ──
const isPlainObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
function deepMerge(base, override) {
  if (isPlainObj(base) && isPlainObj(override)) {
    const out = { ...base };
    for (const k of Object.keys(override)) out[k] = deepMerge(base[k], override[k]);
    return out;
  }
  return override;
}

let config = JSON.parse(JSON.stringify(baseConfig));
if (fs.existsSync(configPath)) {
  try {
    delete require.cache[require.resolve(configPath)];
    const rootCfg = require(configPath);
    for (const key of Object.keys(rootCfg || {})) {
      if (key !== 'users') config[key] = deepMerge(config[key], rootCfg[key]);
    }
  } catch (e) {
    console.error('[admin] 加载 config.js 失败,使用默认配置:', e.message);
  }
}

// ── 鉴权:管理员密码(与主服务同一 config['frontend.password']),离线比对 ──
function adminAuth(req, res) {
  const auth = req.headers['x-frontend-auth'];
  if (auth === config['frontend.password']) return true;
  sendJson(res, 403, { success: false, message: '权限不足' });
  return false;
}

// ── 爱发电订单留痕读写 ──
const ordersPath = () => path.join(dataPath, 'afdian-orders.json');
let ordersCache = null;
function loadOrders() {
  if (ordersCache) return ordersCache;
  try {
    if (fs.existsSync(ordersPath())) {
      const raw = JSON.parse(fs.readFileSync(ordersPath(), 'utf-8'));
      ordersCache = Array.isArray(raw && raw.orders) ? raw.orders : [];
    } else ordersCache = [];
  } catch (e) { ordersCache = []; }
  return ordersCache;
}
function saveOrders() {
  try { fs.writeFileSync(ordersPath(), JSON.stringify({ orders: ordersCache || [] }, null, 2)); }
  catch (e) { console.error('[admin] 写 afdian-orders.json 失败', e); }
}

// ── 权益变更审计读写(与主服务同格式;上限 500 条) ──
const auditPath = () => path.join(dataPath, 'license-audit.json');
let auditCache = null;
const AUDIT_MAX = 500;
function loadAudit() {
  if (auditCache) return auditCache;
  try {
    if (fs.existsSync(auditPath())) {
      const raw = JSON.parse(fs.readFileSync(auditPath(), 'utf-8'));
      auditCache = Array.isArray(raw && raw.events) ? raw.events : [];
    } else auditCache = [];
  } catch (e) { auditCache = []; }
  return auditCache;
}
function saveAudit() {
  try { fs.writeFileSync(auditPath(), JSON.stringify({ events: auditCache || [] }, null, 2)); }
  catch (e) { console.error('[admin] 写 license-audit.json 失败', e); }
}
function writeAudit(action, actor, username, detail) {
  try {
    const events = loadAudit();
    events.push({
      id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${events.length}`,
      at: Date.now(),
      action: String(action || '').slice(0, 40),
      actor: String(actor || '').slice(0, 60),
      username: String(username || '').slice(0, 60),
      detail: detail == null ? '' : (typeof detail === 'string' ? detail.slice(0, 300) : JSON.stringify(detail).slice(0, 300)),
    });
    if (events.length > AUDIT_MAX) events.splice(0, events.length - AUDIT_MAX);
    auditCache = events;
    saveAudit();
  } catch (e) { console.error('[admin] writeAudit failed', e); }
}

// ── 授权码读写 ──
const codesPath = () => path.join(dataPath, 'invite-codes.json');
let codesCache = null;
function loadCodes() {
  if (codesCache) return codesCache;
  try {
    if (fs.existsSync(codesPath())) {
      const raw = JSON.parse(fs.readFileSync(codesPath(), 'utf-8'));
      codesCache = Array.isArray(raw && raw.codes) ? raw.codes : [];
    } else codesCache = [];
  } catch (e) { codesCache = []; }
  return codesCache;
}
function saveCodes() {
  try { fs.writeFileSync(codesPath(), JSON.stringify({ codes: codesCache || [] }, null, 2)); }
  catch (e) { console.error('[admin] 写 invite-codes.json 失败', e); }
}

// ── 设备绑定读写(规范化) ──
const bindingsPath = () => path.join(dataPath, 'license-bindings.json');
let bindingsCache = null;
function loadBindings() {
  if (bindingsCache) return bindingsCache;
  try {
    if (fs.existsSync(bindingsPath())) {
      const raw = JSON.parse(fs.readFileSync(bindingsPath(), 'utf-8'));
      bindingsCache = (Array.isArray(raw && raw.bindings) ? raw.bindings : [])
        .map(licenseGuard.normalizeBinding).filter(Boolean);
    } else bindingsCache = [];
  } catch (e) { bindingsCache = []; }
  return bindingsCache;
}
function saveBindings() {
  try { fs.writeFileSync(bindingsPath(), JSON.stringify({ bindings: bindingsCache || [] }, null, 2)); }
  catch (e) { console.error('[admin] 写 license-bindings.json 失败', e); }
}

// ── 吊销名单读写(规范化) ──
const revokedPath = () => path.join(dataPath, 'license-revoked.json');
let revokedCache = null;
function loadRevoked() {
  if (revokedCache) return revokedCache;
  try {
    if (fs.existsSync(revokedPath())) {
      const raw = JSON.parse(fs.readFileSync(revokedPath(), 'utf-8'));
      revokedCache = (Array.isArray(raw && raw.revoked) ? raw.revoked : [])
        .map(licenseGuard.normalizeRevoked).filter(Boolean);
    } else revokedCache = [];
  } catch (e) { revokedCache = []; }
  return revokedCache;
}
function saveRevoked() {
  try { fs.writeFileSync(revokedPath(), JSON.stringify({ revoked: revokedCache || [] }, null, 2)); }
  catch (e) { console.error('[admin] 写 license-revoked.json 失败', e); }
}

// ── 解绑留痕读写(冷却期判定用;不随绑定删除而清除) ──
const unbindsPath = () => path.join(dataPath, 'license-unbinds.json');
let unbindsCache = null;
function loadUnbinds() {
  if (unbindsCache) return unbindsCache;
  try {
    if (fs.existsSync(unbindsPath())) {
      const raw = JSON.parse(fs.readFileSync(unbindsPath(), 'utf-8'));
      unbindsCache = (Array.isArray(raw && raw.unbinds) ? raw.unbinds : [])
        .map(licenseGuard.normalizeUnbind).filter(Boolean);
    } else unbindsCache = [];
  } catch (e) { unbindsCache = []; }
  return unbindsCache;
}
function saveUnbinds() {
  try { fs.writeFileSync(unbindsPath(), JSON.stringify({ unbinds: unbindsCache || [] }, null, 2)); }
  catch (e) { console.error('[admin] 写 license-unbinds.json 失败', e); }
}

// ── 迁移事件读写(滚动 30 天换机次数统计) ──
const migrationsPath = () => path.join(dataPath, 'license-migrations.json');
let migrationsCache = null;
function loadMigrations() {
  if (migrationsCache) return migrationsCache;
  try {
    if (fs.existsSync(migrationsPath())) {
      const raw = JSON.parse(fs.readFileSync(migrationsPath(), 'utf-8'));
      migrationsCache = (Array.isArray(raw && raw.events) ? raw.events : [])
        .map(licenseGuard.normalizeMigration).filter(Boolean);
    } else migrationsCache = [];
  } catch (e) { migrationsCache = []; }
  return migrationsCache;
}
function saveMigrations() {
  try { fs.writeFileSync(migrationsPath(), JSON.stringify({ events: migrationsCache || [] }, null, 2)); }
  catch (e) { console.error('[admin] 写 license-migrations.json 失败', e); }
}

// ── 用户权益只读视图(users.json;不写用户条目,不回传密码) ──
const usersPath = () => path.join(dataPath, 'users.json');
function loadUsersRaw() {
  try {
    if (!fs.existsSync(usersPath())) return [];
    const raw = JSON.parse(fs.readFileSync(usersPath(), 'utf-8'));
    return Array.isArray(raw) ? raw : (raw && raw.users) || [];
  } catch (e) { return []; }
}
function usersView() {
  return loadUsersRaw().map((u) => {
    const ent = licenseEntitlement.resolveEntitlement(u, config);
    return {
      name: u.name,
      avatar: u.avatar || '',
      plan: ent.plan,
      tierName: ent.tier && ent.tier.name,
      expired: ent.expired,
      planExpireAt: ent.expireAt,
      clientTypes: ent.clientTypes,
      features: ent.features,
      entitlements: Array.isArray(u.entitlements) ? u.entitlements : [],
      licenseKey: u.licenseKey || '',
      orderRef: u.orderRef || '',
    };
  });
}

// ── 授权码生成(与主服务同字符集:去易混字符,12 位 4-4-4 分段) ──
function genInviteCode() {
  const ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 12; i++) {
    out += ABC[Math.floor(Math.random() * ABC.length)];
    if (i === 3 || i === 7) out += '-';
  }
  return out;
}

// ── 自动发货:按订单命中档位生成一次性授权码,回写订单 redeemId/processed;幂等 ──
function shipOrder(rec) {
  if (!rec) return { shipped: false, reason: 'no-order' };
  if (rec.processed) return { shipped: false, reason: 'already-processed' };
  const tier = rec.mappedTier;
  if (!tier) return { shipped: false, reason: 'no-tier' };
  const tiers = licenseEntitlement.loadTiers(config);
  const t = tiers[tier];
  if (!t) return { shipped: false, reason: 'unknown-tier' };

  const list = loadCodes();
  const code = {
    code: genInviteCode(),
    createdAt: Date.now(),
    createdBy: 'afdian-webhook',
    note: `爱发电·${t.name || tier}`,
    maxUses: 1,
    uses: [],
    revoked: false,
    plan: tier,
  };
  // 年付档给 365 天到期;买断终身不设到期。
  if (t.billing === 'yearly') code.planExpireAt = Date.now() + 365 * 24 * 3600 * 1000;
  if (Array.isArray(t.features) && t.features.length) code.entitlements = t.features.slice();
  if (Array.isArray(t.clientTypes) && t.clientTypes.length) code.clientTypes = t.clientTypes.slice();
  code.orderRef = rec.outTradeNo;
  list.push(code);
  codesCache = list; saveCodes();

  rec.redeemId = code.code;
  rec.processed = true;
  ordersCache = loadOrders(); saveOrders();
  writeAudit('afdian.ship', 'afdian-webhook', '', {
    outTradeNo: rec.outTradeNo, tier, code: code.code, planExpireAt: code.planExpireAt || null,
  });
  return { shipped: true, code };
}

// ── body 读取(1MB 上限) ──
const MAX_BODY = 1 * 1024 * 1024;
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { done = true; reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!done) resolve(Buffer.concat(chunks).toString('utf-8')); });
    req.on('error', reject);
  });
}

function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}

async function handleWebhook(req, res) {
  let payload = null;
  try {
    const body = await readBody(req);
    try { payload = JSON.parse(body || '{}'); } catch (e) { payload = null; }
  } catch (e) {
    return sendJson(res, 200, { ec: 500, em: 'bad payload' });
  }
  const order = payload && payload.data && payload.data.type === 'order' ? payload.data.order : null;
  const srcIp = String(req.headers['x-real-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0] || (req.socket && req.socket.remoteAddress) || '').trim();
  if (!order || !order.out_trade_no) {
    console.warn(`[webhook] bad payload from ${srcIp}`);
    return sendJson(res, 200, { ec: 500, em: 'bad payload' });
  }

  const tradeNo = String(order.out_trade_no);
  const sign = payload && payload.data ? payload.data.sign : '';
  if (!verifyAfdianSign(order, sign)) {
    console.warn(`[webhook] 验签失败 from ${srcIp} order=${tradeNo}`);
    return sendJson(res, 200, { ec: 401, em: 'invalid sign' });
  }

  const list = loadOrders();
  const existing = list.find(o => o.outTradeNo === tradeNo);
  const skuDetail = Array.isArray(order.sku_detail) ? order.sku_detail : [];
  const skuId = String((skuDetail[0] && (skuDetail[0].sku_id || skuDetail[0].skuId)) || '');
  const mappedTier = licenseEntitlement.resolveTierBySku(config, skuId, order.plan_id) || '';
  console.log(`[webhook] order received from ${srcIp} order=${tradeNo} status=${order.status} tier=${mappedTier || '-'}`);

  const rec = {
    outTradeNo: tradeNo,
    userId: String(order.user_id || ''),
    planId: String(order.plan_id || ''),
    skuId,
    mappedTier,
    month: Number(order.month) || 0,
    totalAmount: String(order.total_amount || ''),
    showAmount: String(order.show_amount || ''),
    status: Number(order.status),
    redeemId: String(order.redeem_id || existing?.redeemId || ''),
    productType: Number(order.product_type) || 0,
    discount: String(order.discount || ''),
    remark: String(order.remark || '').slice(0, 200),
    clientIp: srcIp,
    raw: order,
    receivedAt: existing ? existing.receivedAt : Date.now(),
    processed: existing ? !!existing.processed : false,
  };

  if (existing) Object.assign(existing, rec); else list.push(rec);
  ordersCache = list; saveOrders();
  if (!existing) writeAudit('afdian.order', srcIp, '', { outTradeNo: tradeNo, planId: rec.planId, skuId, mappedTier, status: rec.status, amount: rec.totalAmount });

  // 自动发货:官方 status=2 为交易成功(目前仅推送此类型);命中档位且尚未发货才自动发货,其余留待后台人工补发。
  const target = existing || list[list.length - 1];
  if (Number(target.status) === 2 && target.mappedTier && !target.processed) {
    shipOrder(target);
  }

  return sendJson(res, 200, { ec: 200, em: '' });
}

// ── 后台静态页 ──
function serveAdminPage(req, res) {
  try {
    const html = fs.readFileSync(path.join(__dirname, 'admin.html'), 'utf-8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
  } catch (e) {
    sendJson(res, 500, { success: false, message: 'admin page missing' });
  }
}

const handler = (req, res) => {
  const urlObj = new URL(req.url ?? '', `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  if (pathname === '/healthz' && req.method === 'GET') return sendJson(res, 200, { ok: true });

  // 后台页入口
  if ((pathname === '/' || pathname === '/admin' || pathname === '/admin.html') && req.method === 'GET') {
    return serveAdminPage(req, res);
  }

  // 爱发电回调(公开接收,不做管理员鉴权;入口处按官方 RSA-SHA256 公钥验签)
  if (pathname === '/api/afdian/webhook' && req.method === 'POST') {
    return handleWebhook(req, res).catch(() => sendJson(res, 200, { ec: 500, em: 'internal error' }));
  }

  // ── 轨 2 设备级公开登记端点(零心跳:仅激活/换设备两个写动作联网;日常离线) ──
  // POST /api/license/register: 上报码+设备指纹+端型,9526 查码档/吊销/端型设备位判定并写绑定。
  if (pathname === '/api/license/register' && req.method === 'POST') {
    return readBody(req).then((body) => {
      try {
        const parsed = JSON.parse(body || '{}');
        const codeStr = String(parsed.key || '').trim().replace(/^NM-/i, '');
        const devId = String(parsed.installId || '').trim().slice(0, 64);
        if (!codeStr || codeStr.length < 10 || !devId) return sendJson(res, 400, { ok: false, reason: '参数不完整' });
        let clientType = String(parsed.clientType || '').trim();
        if (!licenseEntitlement.CLIENT_TYPES.includes(clientType)) clientType = 'desktop';
        const actUser = String(parsed.username || '').trim().slice(0, 60);

        const codeItem = loadCodes().find(c => c.code === codeStr);
        if (!codeItem) return sendJson(res, 401, { ok: false, reason: '授权码无效' });
        if (codeItem.revoked) return sendJson(res, 401, { ok: false, reason: '该授权码已被吊销' });

        if (licenseGuard.isRevoked(loadRevoked(), { licenseKey: codeStr, username: actUser })) {
          return sendJson(res, 403, { ok: false, reason: '该授权码已被吊销' });
        }

        const plan = licenseEntitlement.TIER_IDS.includes(codeItem.plan) ? codeItem.plan : 'free';
        const ent = licenseEntitlement.resolveEntitlement({ plan }, config);
        if (!licenseEntitlement.canAccessClient(ent, clientType)) {
          return sendJson(res, 403, { ok: false, reason: '该端型未在当前档位开放，请升级档位' });
        }
        const cap = licenseEntitlement.getDeviceCap(ent, clientType);
        const bindings = loadBindings();
        const exist = licenseGuard.findBinding(bindings, codeStr, devId);
        if (!exist && cap === 0) return sendJson(res, 403, { ok: false, reason: '该端型不支持设备绑定' });
        let evictedDevice = null;
        if (!exist) {
          // 规则① 冷却期:同指纹解绑后 24h 内不可重绑(管理员解绑豁免另议)
          if (licenseGuard.isCoolingDown(loadUnbinds(), codeStr, devId)) {
            return sendJson(res, 409, { ok: false, reason: '该设备处于解绑冷却期（24 小时），请稍后再试' });
          }
          // 规则② 迁移额度:滚动 30 天换机次数;-1/缺省=不限
          const migLimit = ent.quotas && 'migrations' in ent.quotas ? ent.quotas.migrations : null;
          if (migLimit != null && Number(migLimit) >= 0) {
            const migUsed = licenseGuard.countMigrations(loadMigrations(), codeStr, licenseGuard.MIGRATION_WINDOW_MS);
            if (migUsed >= Number(migLimit)) {
              return sendJson(res, 409, { ok: false, reason: '换机次数已达上限（' + migLimit + ' 次/30 天），请管理员解绑重置或升级档位' });
            }
          }
          // 规则③ 设备位:未满直接绑;位满找同端型离线(超 90 天)位顶替,无离线位则 409
          if (cap > 0) {
            const used = licenseGuard.countBindingsByType(codeStr, bindings, clientType);
            if (used >= cap) {
              const evictable = licenseGuard.findEvictable(bindings, codeStr, clientType);
              if (!evictable) return sendJson(res, 409, { ok: false, reason: '设备数已达上限（' + cap + ' 台），请先解绑旧设备或升级档位' });
              evictable.evictedAt = Date.now();
              evictedDevice = evictable.deviceId;
            }
          }
          bindings.push(licenseGuard.normalizeBinding({
            licenseKey: codeStr, username: actUser, deviceId: devId,
            clientType, deviceName: String(parsed.deviceName || '').slice(0, 60),
          }));
          // 记一次迁移事件(复用同指纹不记;首次扩容与换机口径待后续细化)
          const events = loadMigrations();
          events.push(licenseGuard.normalizeMigration({ licenseKey: codeStr, deviceId: devId, clientType, at: Date.now() }));
          migrationsCache = events; saveMigrations();
          bindingsCache = bindings; saveBindings();
        } else {
          exist.lastSeenAt = Date.now();
          exist.seenCount = (Number(exist.seenCount) || 0) + 1;
          if (clientType && !exist.clientType) exist.clientType = clientType;
          if (actUser && !exist.username) exist.username = actUser;
          bindingsCache = bindings; saveBindings();
        }
        writeAudit('license.register', 'device-' + clientType, actUser, { plan, clientType, deviceId: devId, bound: !exist, evicted: evictedDevice || undefined });
        return sendJson(res, 200, {
          ok: true,
          ent: { plan: ent.plan, tier: ent.tier, clientTypes: ent.clientTypes, features: ent.features, devicesByType: ent.devicesByType, quotas: ent.quotas },
          bound: !exist,
          evicted: evictedDevice || null,
        });
      } catch (e) { return sendJson(res, 500, { ok: false, reason: e.message }); }
    });
  }

  // POST /api/license/unbind: 自助解绑本机设备,立即释放该设备位(按码+指纹精确,不影响其他设备)。
  if (pathname === '/api/license/unbind' && req.method === 'POST') {
    return readBody(req).then((body) => {
      try {
        const parsed = JSON.parse(body || '{}');
        const codeStr = String(parsed.key || '').trim().replace(/^NM-/i, '');
        const devId = String(parsed.installId || '').trim().slice(0, 64);
        if (!codeStr || !devId) return sendJson(res, 400, { ok: false, reason: '参数不完整' });
        const list = loadBindings();
        const target = list.find(b => b.licenseKey === codeStr && b.deviceId === devId && !b.evictedAt);
        const next = list.filter(b => !(b.licenseKey === codeStr && b.deviceId === devId));
        const removed = !!target;
        bindingsCache = next; saveBindings();
        if (removed) {
          const unbinds = loadUnbinds();
          unbinds.push(licenseGuard.normalizeUnbind({ licenseKey: codeStr, deviceId: devId, clientType: target.clientType, unboundAt: Date.now() }));
          unbindsCache = unbinds; saveUnbinds();
          writeAudit('license.unbind', 'device', '', { licenseKey: codeStr, deviceId: devId, clientType: target.clientType });
        }
        return sendJson(res, 200, { ok: true, removed });
      } catch (e) { return sendJson(res, 500, { ok: false, reason: e.message }); }
    });
  }

  // ── 管理员密码校验 ──
  if (pathname === '/api/admin/verify' && req.method === 'POST') {
    const auth = req.headers['x-frontend-auth'];
    if (auth === config['frontend.password']) return sendJson(res, 200, { success: true });
    return sendJson(res, 401, { success: false, message: '管理员密码验证失败' });
  }

  // ── 订单管理 ──
  if (pathname === '/api/admin/afdian/orders' && req.method === 'GET') {
    if (!adminAuth(req, res)) return;
    return sendJson(res, 200, { success: true, data: loadOrders() });
  }
  if (pathname === '/api/admin/afdian/orders/ship' && req.method === 'POST') {
    if (!adminAuth(req, res)) return;
    return readBody(req).then((body) => {
      try {
        const { outTradeNo } = JSON.parse(body || '{}');
        const list = loadOrders();
        const rec = list.find(o => o.outTradeNo === String(outTradeNo || ''));
        if (!rec) return sendJson(res, 404, { success: false, message: '订单不存在' });
        const result = shipOrder(rec);
        return sendJson(res, 200, { success: true, data: result });
      } catch (e) { return sendJson(res, 500, { success: false, message: e.message }); }
    });
  }

  // ── 授权码管理 ──
  if (pathname === '/api/admin/invite-codes' && req.method === 'GET') {
    if (!adminAuth(req, res)) return;
    return sendJson(res, 200, { success: true, data: loadCodes() });
  }
  if (pathname === '/api/admin/invite-codes' && req.method === 'POST') {
    if (!adminAuth(req, res)) return;
    return readBody(req).then((body) => {
      try {
        const cfg = JSON.parse(body || '{}');
        const count = Math.min(Math.max(parseInt(cfg.count, 10) || 1, 1), 50);
        const maxUses = Math.max(parseInt(cfg.maxUses, 10) || 1, 1);
        const note = String(cfg.note || '').slice(0, 60);
        const codePlan = licenseEntitlement.TIER_IDS.includes(cfg.plan) ? cfg.plan : null;
        const codeExpireAt = Number(cfg.planExpireAt) > 0 ? Number(cfg.planExpireAt) : null;
        const codeEntitlements = Array.isArray(cfg.entitlements) ? cfg.entitlements.filter(f => typeof f === 'string' && licenseEntitlement.FEATURE_CODES.includes(f)).slice(0, 50) : [];
        const codeClientTypes = Array.isArray(cfg.clientTypes) ? cfg.clientTypes.filter(x => licenseEntitlement.CLIENT_TYPES.includes(x)) : [];
        const codeOrderRef = String(cfg.orderRef || '').slice(0, 60);
        const list = loadCodes();
        const created = [];
        for (let i = 0; i < count; i++) {
          const code = { code: genInviteCode(), createdAt: Date.now(), createdBy: 'admin', note, maxUses, uses: [], revoked: false };
          if (codePlan) code.plan = codePlan;
          if (codeExpireAt) code.planExpireAt = codeExpireAt;
          if (codeEntitlements.length) code.entitlements = codeEntitlements;
          if (codeClientTypes.length) code.clientTypes = codeClientTypes;
          if (codeOrderRef) code.orderRef = codeOrderRef;
          list.push(code); created.push(code);
        }
        codesCache = list; saveCodes();
        writeAudit('code.create', 'admin', '', { count, plan: codePlan, note, codes: created.map(c => c.code) });
        return sendJson(res, 200, { success: true, data: created });
      } catch (e) { return sendJson(res, 500, { success: false, message: e.message }); }
    });
  }
  if (pathname === '/api/admin/invite-codes/revoke' && req.method === 'POST') {
    if (!adminAuth(req, res)) return;
    return readBody(req).then((body) => {
      try {
        const { code } = JSON.parse(body || '{}');
        const list = loadCodes();
        const item = list.find(c => c.code === code);
        if (!item) return sendJson(res, 404, { success: false, message: '授权码不存在' });
        item.revoked = true; codesCache = list; saveCodes();
        writeAudit('code.revoke', 'admin', '', { code });
        return sendJson(res, 200, { success: true });
      } catch (e) { return sendJson(res, 500, { success: false, message: e.message }); }
    });
  }

  // ── 设备绑定 ──
  if (pathname === '/api/admin/license/bindings' && req.method === 'GET') {
    if (!adminAuth(req, res)) return;
    return sendJson(res, 200, { success: true, data: loadBindings() });
  }
  if (pathname === '/api/admin/license/bindings' && req.method === 'DELETE') {
    if (!adminAuth(req, res)) return;
    return readBody(req).then((body) => {
      try {
        const { licenseKey, deviceId } = JSON.parse(body || '{}');
        const lk = String(licenseKey || '').trim();
        const di = String(deviceId || '').trim();
        if (!lk) return sendJson(res, 400, { success: false, message: '缺少授权码标识' });
        const list = loadBindings().filter(b => !(b.licenseKey === lk && (!di || b.deviceId === di)));
        bindingsCache = list; saveBindings();
        writeAudit('binding.remove', 'admin', '', { licenseKey: lk, deviceId: di });
        return sendJson(res, 200, { success: true, data: list });
      } catch (e) { return sendJson(res, 500, { success: false, message: e.message }); }
    });
  }

  // ── 吊销名单 ──
  if (pathname === '/api/admin/license/revoked' && req.method === 'GET') {
    if (!adminAuth(req, res)) return;
    return sendJson(res, 200, { success: true, data: loadRevoked() });
  }
  if (pathname === '/api/admin/license/revoked' && req.method === 'POST') {
    if (!adminAuth(req, res)) return;
    return readBody(req).then((body) => {
      try {
        const { key, kind, reason } = JSON.parse(body || '{}');
        const rec = licenseGuard.normalizeRevoked({ key, kind, reason });
        if (!rec) return sendJson(res, 400, { success: false, message: '缺少有效吊销标识' });
        const list = loadRevoked();
        const exists = list.some(r => r.kind === rec.kind && r.key === rec.key);
        if (!exists) { list.push(rec); revokedCache = list; saveRevoked(); writeAudit('license.revoke_add', 'admin', rec.username || '', { kind: rec.kind, key: rec.key, reason: rec.reason }); }
        return sendJson(res, 200, { success: true, data: list });
      } catch (e) { return sendJson(res, 500, { success: false, message: e.message }); }
    });
  }
  if (pathname === '/api/admin/license/revoked' && req.method === 'DELETE') {
    if (!adminAuth(req, res)) return;
    return readBody(req).then((body) => {
      try {
        const { key, kind } = JSON.parse(body || '{}');
        const k = String(key || '').trim();
        if (!k) return sendJson(res, 400, { success: false, message: '缺少标识' });
        const list = loadRevoked().filter(r => !(r.key === k && (!kind || r.kind === kind)));
        revokedCache = list; saveRevoked();
        writeAudit('license.revoke_remove', 'admin', '', { key: k, kind });
        return sendJson(res, 200, { success: true, data: list });
      } catch (e) { return sendJson(res, 500, { success: false, message: e.message }); }
    });
  }

  // ── 审计日志 ──
  if (pathname === '/api/admin/license/audit' && req.method === 'GET') {
    if (!adminAuth(req, res)) return;
    return sendJson(res, 200, { success: true, data: loadAudit().slice().reverse() });
  }

  // ── 后台元数据:档位/端型/权益码 ──
  if (pathname === '/api/admin/meta' && req.method === 'GET') {
    if (!adminAuth(req, res)) return;
    return sendJson(res, 200, {
      success: true,
      data: {
        tiers: licenseEntitlement.tierSummary(config),
        clientTypes: licenseEntitlement.CLIENT_TYPES,
        featureCodes: licenseEntitlement.FEATURE_CODES,
      },
    });
  }

  // ── 用户权益只读视图 ──
  if (pathname === '/api/admin/users' && req.method === 'GET') {
    if (!adminAuth(req, res)) return;
    return sendJson(res, 200, { success: true, data: usersView() });
  }

  sendJson(res, 404, { ec: 404, em: 'not found' });
};

const server = tlsOptions
  ? https.createServer(tlsOptions, handler)
  : http.createServer(handler);

server.listen(PORT, BIND_IP, () => {
  const proto = tlsOptions ? 'https' : 'http';
  console.log(`[admin] listening on ${proto}://${BIND_IP}:${PORT} data=${dataPath}`);
});
