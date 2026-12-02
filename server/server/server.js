"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.removeDevice = exports.getDevices = exports.getStatus = exports.startServer = exports.verifyUserAuth = void 0;
const node_http_1 = __importDefault(require("node:http"));
const node_fs_1 = __importDefault(require("node:fs"));
const node_os_1 = __importDefault(require("node:os"));
const node_path_1 = __importDefault(require("node:path"));
const node_url_1 = __importDefault(require("node:url"));
const ws_1 = require("ws");
const sync_1 = require("./sync");
const auth_1 = require("./auth");
const tools_1 = require("../utils/tools");
const log4js_1 = require("../utils/log4js");
const constants_1 = require("../constants");
const user_1 = require("../user");
const message2call_1 = require("message2call");
const elfinderConnector_1 = require("./elfinderConnector");
const formidable_1 = __importDefault(require("formidable"));
// @ts-ignore
const index_js_1 = __importDefault(require("../modules/utils/musicSdk/index.js"));
const musicSdk = index_js_1.default;
const userApi_1 = require("./userApi");
const customSourceHandlers = __importStar(require("./customSourceHandlers"));
const fileCache = __importStar(require("./fileCache"));
const customMusicManager = __importStar(require("./customMusicManager"));
const libraryAgg = __importStar(require("./libraryAgg")); // [v3.0 ⑧] 云曲库上传链路:传完即上墙(聚合失效+统计)
const publicLibrary = __importStar(require("./publicLibrary")); // 公共曲库 v2(feature/public-library):吸收合并旧 sharedLib
const coverProxy = require("./coverProxy"); // 封面直链代理透传(缓存/限流/重试/降级)
const licenseEntitlement = __importStar(require("./licenseEntitlement")); // 权益/档位/端型两层门控骨架(1124 商业化)
const licenseGuard = __importStar(require("./licenseGuard")); // 本地离线校验层:设备绑定/吊销名单(1124 商业化,不在线验签/不独立服务)
const serverDownloadQueue = __importStar(require("./serverDownloadQueue"));
const remasterQueue = __importStar(require("./remasterQueue"));
const downloadQuality_1 = require("./downloadQuality");
const node_crypto_1 = __importDefault(require("node:crypto"));
const needle_1 = __importDefault(require("needle"));
const { MusicTagger, MetaPicture } = require('music-tag-native');
const createGateway = require("./client-gateway.cjs");
// ===== Player Session Store =====
const playerSessions = new Map();
const SESSION_TTL = 24 * 60 * 60 * 1000; // 24小时
const SESSION_COOKIE_NAME = 'lx_player_session';
/** 生成随机 sessionId */
const generateSessionId = () => node_crypto_1.default.randomBytes(32).toString('hex');
/** 解析 Cookie 字符串 */
const parseCookies = (cookieHeader) => {
    if (!cookieHeader)
        return {};
    return Object.fromEntries(cookieHeader.split(';').map(c => {
        const [k, ...v] = c.trim().split('=');
        return [k.trim(), decodeURIComponent(v.join('='))];
    }));
};
/** 检查请求是否携带有效的 Player Session Cookie */
const checkPlayerAuth = (req) => {
    if (!global.lx.config['player.enableAuth'])
        return true; // 未开启认证，直接放行
    const cookies = parseCookies(req.headers['cookie']);
    const sessionId = cookies[SESSION_COOKIE_NAME];
    if (!sessionId)
        return false;
    const session = playerSessions.get(sessionId);
    if (!session)
        return false;
    if (Date.now() - session.createdAt > SESSION_TTL) {
        playerSessions.delete(sessionId);
        return false;
    }
    return true;
};
/** 定期清理过期 Session（每小时） */
setInterval(() => {
    const now = Date.now();
    for (const [id, session] of playerSessions) {
        if (now - session.createdAt > SESSION_TTL)
            playerSessions.delete(id);
    }
}, 60 * 60 * 1000);
/** 用户 Token 存储：token → { username, createdAt } */
const userSessions = new Map();
const USER_SESSION_TTL = 7 * 24 * 60 * 60 * 1000; // 7天
// 会话落盘:避免容器重启/重建后内存会话清空导致 Web 端被迫重新登录
const sessionsPath = () => node_path_1.default.join(global.lx.dataPath, 'sessions.json');
const persistSessions = () => {
  try {
    const out = {};
    const now = Date.now();
    for (const [tk, sess] of userSessions) {
      if (now - sess.createdAt <= USER_SESSION_TTL) out[tk] = sess;
    }
    node_fs_1.default.writeFileSync(sessionsPath(), JSON.stringify(out));
  } catch (e) { console.error('[Session] 写盘失败:', e); }
};
const restoreSessions = () => {
  try {
    if (!node_fs_1.default.existsSync(sessionsPath())) return;
    const raw = JSON.parse(node_fs_1.default.readFileSync(sessionsPath(), 'utf8') || '{}');
    const now = Date.now();
    for (const [tk, sess] of Object.entries(raw || {})) {
      if (sess && sess.username && now - sess.createdAt <= USER_SESSION_TTL) userSessions.set(tk, sess);
    }
  } catch (e) { console.error('[Session] 恢复失败:', e); }
};
/** 持久化 Token 快速查找缓存：token → username */
const persistentTokens = new Map();
/** 持久化 Token 元数据缓存：token → token 对象（含 disabled/expiresAt/lastUsed）*/
const persistentTokenMeta = new Map();
/** lastUsed 防抖写盘队列：username → debounce timer */
const persistentTokenSaveQueue = new Map();
/** 触发防抖写盘，10s 内的高频更新只写一次 */
const scheduleSaveTokenConfig = (username) => {
    if (persistentTokenSaveQueue.has(username))
        clearTimeout(persistentTokenSaveQueue.get(username));
    const timer = setTimeout(() => {
        persistentTokenSaveQueue.delete(username);
        // 从内存重建完整 config 并写盘
        const tokens = [];
        for (const [, meta] of persistentTokenMeta) {
            if (persistentTokens.get(meta.token) === username) {
                tokens.push({ ...meta });
            }
        }
        // 同时保留已过期/禁用的 token（从文件读取合并）
        const existing = getUserTokenConfig(username);
        const existingNonActive = existing.tokens.filter(t => !persistentTokenMeta.has(t.token));
        const merged = [...existingNonActive, ...tokens];
        const config = { ...existing, tokens: merged };
        const userDirname = (0, user_1.getUserDirname)(username);
        const userPath = node_path_1.default.join(global.lx.userPath, userDirname);
        const tokenPath = node_path_1.default.join(userPath, constants_1.File.userTokensJSON);
        if (!node_fs_1.default.existsSync(userPath))
            node_fs_1.default.mkdirSync(userPath, { recursive: true });
        node_fs_1.default.writeFile(tokenPath, JSON.stringify(config, null, 2), 'utf8', (err) => {
            if (err)
                console.error('[Token] 写盘失败:', err);
        });
    }, 10_000);
    persistentTokenSaveQueue.set(username, timer);
};
const getUserTokenConfig = (username) => {
    const userDirname = (0, user_1.getUserDirname)(username);
    const userPath = node_path_1.default.join(global.lx.userPath, userDirname);
    const tokenPath = node_path_1.default.join(userPath, constants_1.File.userTokensJSON);
    if (node_fs_1.default.existsSync(tokenPath)) {
        try {
            return JSON.parse(node_fs_1.default.readFileSync(tokenPath, 'utf8'));
        }
        catch (e) {
            return { enabled: false, tokens: [] };
        }
    }
    return { enabled: false, tokens: [] };
};
const saveUserTokenConfig = (username, config) => {
    const userDirname = (0, user_1.getUserDirname)(username);
    const userPath = node_path_1.default.join(global.lx.userPath, userDirname);
    const tokenPath = node_path_1.default.join(userPath, constants_1.File.userTokensJSON);
    if (!node_fs_1.default.existsSync(userPath))
        node_fs_1.default.mkdirSync(userPath, { recursive: true });
    node_fs_1.default.writeFileSync(tokenPath, JSON.stringify(config, null, 2), 'utf8');
    // 更新内存缓存（清理该用户旧条目）
    for (const [tk, name] of persistentTokens.entries()) {
        if (name === username) {
            persistentTokens.delete(tk);
            persistentTokenMeta.delete(tk);
        }
    }
    // 写入新的有效 token
    if (config.enabled) {
        for (const t of config.tokens) {
            if (!t.expiresAt || t.expiresAt > Date.now()) {
                persistentTokens.set(t.token, username);
                persistentTokenMeta.set(t.token, {
                    name: t.name,
                    token: t.token,
                    disabled: t.disabled ?? false,
                    expiresAt: t.expiresAt ?? undefined,
                    lastUsed: t.lastUsed,
                });
            }
        }
    }
};
// 初始化加载所有用户的持久化 Token
setTimeout(() => {
    restoreSessions();
    if (global.lx.config && global.lx.config.users) {
        global.lx.config.users.forEach((u) => saveUserTokenConfig(u.name, getUserTokenConfig(u.name)));
    }
}, 5000);
/**
 * 验证请求中的用户 Token（x-user-token header）。
 * 1. 优先验证内存 Session Token（网页登陆产生）
 * 2. 其次验证持久化 API Token（管理面板产生，需开启账户 Token 功能）
 * 返回已验证的用户名，或 null 表示未认证。
 */
// [lx173] 音源健康检测:搜索+取链端到端;连续失败计数(内存),达阈值自动禁用并记日志;恢复成功清零。
// 定时:每 6 小时全量检测(与每日自动更新错开)。手动检测同一核心。
// [lx173b] 自动更新总开关:config['source.autoUpdate'](默认 true);单源可用 autoUpdate:false 退出。
const SOURCE_HEALTH_FAIL_LIMIT = 3; // 连续 3 次失败 → 自动禁用
const sourceHealthFails = new Map(); // id -> 连续失败次数
async function runSourceHealthCheck(onlyId) {
    const dataPath0 = process.env.DATA_PATH || node_path_1.default.join(process.cwd(), 'data');
    const metaP = node_path_1.default.join(dataPath0, 'users', 'source', '_open', 'sources.json');
    const report = [];
    if (!node_fs_1.default.existsSync(metaP)) return report;
    let metas = [];
    try { metas = JSON.parse(node_fs_1.default.readFileSync(metaP, 'utf-8')); } catch (e) { return report; }
    let changed = false;
    for (const m of metas) {
        if (onlyId && m.id !== onlyId) continue;
        if (!m.enabled) { report.push({ id: m.id, name: m.name, ok: null, detail: '已禁用(跳过)' }); continue; }
        const item = { id: m.id, name: m.name, ok: false, detail: '' };
        try {
            // 端到端:平台搜索 晴天 → 走共享源取链通道
            const songs = await new Promise(resolve => {
                const wyMod = musicSdk['wy'] && musicSdk['wy'].musicSearch; // wy 索引上 musicSearch 是模块对象
                const searchFn = (wyMod && typeof wyMod.search === 'function') ? wyMod.search : (typeof wyMod === 'function' ? wyMod : null);
                if (!searchFn) { resolve([]); return; }
                let settled = false;
                const done = v => { if (!settled) { settled = true; resolve(v); } };
                setTimeout(() => done([]), 15000);
                void Promise.resolve(searchFn.call(wyMod, '晴天 周杰伦', 1, 5)).then(r => done(Array.isArray(r === null || r === void 0 ? void 0 : r.list) ? r.list : [])).catch(() => done([]));
            });
            const song = songs[0];
            if (!song) throw new Error('搜索无结果(平台侧)');
            const url = await (0, userApi_1.callUserApiGetMusicUrl)('wy', song, '128k', 'mubey', undefined, false);
            if (url) { item.ok = true; item.detail = `可用 · 《${song.name}》取链成功`; }
            else throw new Error('取链返回空');
        }
        catch (e2) {
            item.ok = false;
            item.detail = String((e2 && e2.message) || e2).slice(0, 120);
        }
        if (item.ok) {
            if (sourceHealthFails.has(m.id)) sourceHealthFails.delete(m.id);
        }
        else {
            const n = (sourceHealthFails.get(m.id) || 0) + 1;
            sourceHealthFails.set(m.id, n);
            item.detail += ` (连续失败 ${n}/${SOURCE_HEALTH_FAIL_LIMIT})`;
            if (n >= SOURCE_HEALTH_FAIL_LIMIT) {
                m.enabled = false; changed = true;
                sourceHealthFails.delete(m.id);
                item.detail += ` → 已自动禁用`;
                console.warn(`[SourceHealth] ${m.name} 连续 ${n} 次检测失败,已自动禁用`);
            }
        }
        report.push(item);
    }
    if (changed) { try { node_fs_1.default.writeFileSync(metaP, JSON.stringify(metas, null, 2), 'utf-8'); } catch (e3) { /* ignore */ } }
    return report;
}
function scheduleSourceHealthCheck() {
    const RUN_MS = 6 * 60 * 60 * 1000;
    const run = () => void runSourceHealthCheck(null).then(r => {
        const fails = r.filter(x => x.ok === false).length;
        if (fails) console.log(`[SourceHealth] 定时检测: ${fails}/${r.length} 个源不可用`);
    }).catch(() => { });
    setTimeout(() => void run(), 10 * 60 * 1000); // 启动 10 分钟后首跑(与更新任务 5min 错开)
    setInterval(run, RUN_MS);
}
// [lx172] 音源更新辅助:代拉脚本文本(跟随重定向≤5,12s 超时,5MB 上限) + 版本比较 + 每日自动更新
function isNewerVer(remote, local) {
    if (!remote) return false;
    if (!local) return true;
    const rd = String(remote).replace(/[^0-9.]/g, '').split('.').map(n => parseInt(n, 10) || 0);
    const ld = String(local).replace(/[^0-9.]/g, '').split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < Math.max(rd.length, ld.length); i++) {
        const rv = rd[i] || 0, lv = ld[i] || 0;
        if (rv > lv) return true;
        if (rv < lv) return false;
    }
    return false;
}
function fetchScriptTextForUpdate(targetUrl) {
    return new Promise((resolve, reject) => {
        const attempt = (u, depth) => {
            if (depth > 5) { reject(new Error('重定向过深')); return; }
            const up = new URL(u);
            const lib = up.protocol === 'https:' ? require('https') : require('http');
            const req = lib.get(up, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' }, timeout: 12000 }, cres => {
                if (cres.statusCode >= 300 && cres.statusCode < 400 && cres.headers.location) {
                    attempt(new URL(cres.headers.location, up).toString(), depth + 1);
                    return;
                }
                if (cres.statusCode !== 200) { reject(new Error('HTTP ' + cres.statusCode)); return; }
                const chunks = [];
                let size = 0;
                cres.on('data', c => { size += c.length; if (size > 5 * 1024 * 1024) { req.destroy(); reject(new Error('脚本过大')); } else chunks.push(c); });
                cres.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
            });
            req.on('timeout', () => { req.destroy(); reject(new Error('超时')); });
            req.on('error', reject);
        };
        attempt(targetUrl, 0);
    });
}
// 每日自动更新共享源(逐源:拉→比版本→试加载→覆盖;单源失败只记日志不动旧版;autoUpdate:false 跳过)
function scheduleSourceAutoUpdate() {
    const RUN_MS = 24 * 60 * 60 * 1000;
    const run = async () => {
        try {
            const dataPath0 = process.env.DATA_PATH || node_path_1.default.join(process.cwd(), 'data');
            const metaP = node_path_1.default.join(dataPath0, 'users', 'source', '_open', 'sources.json');
            if (!node_fs_1.default.existsSync(metaP)) return;
            let metas = [];
            try { metas = JSON.parse(node_fs_1.default.readFileSync(metaP, 'utf-8')); } catch (e) { return; }
            for (const m of metas) {
                if (m.autoUpdate === false) continue;
                if (!m.sourceUrl) continue;
                try {
                    const script = await fetchScriptTextForUpdate(m.sourceUrl);
                    if (!script || script.length < 50) continue;
                    const meta = (0, userApi_1.extractMetadata)(script);
                    if (!isNewerVer(meta.version || '', m.version)) continue;
                    const r = await new Promise(resolve2 => {
                        void (0, userApi_1.loadUserApi)({ id: 'temp_auto_update_' + m.id, script, enabled: false, name: meta.name || m.name, version: meta.version || '1.0.0', author: meta.author || '', description: meta.description || '', allowUnsafeVM: false, owner: 'temp' })
                            .then(x => resolve2(x)).catch(e2 => resolve2({ success: false, error: String(e2) }));
                    });
                    if (!r || !r.success) { console.warn(`[SourceAutoUpdate] ${m.name} 新版试加载失败,保留旧版:`, r && r.error); continue; }
                    const scriptP = node_path_1.default.join(dataPath0, 'users', 'source', '_open', m.id);
                    node_fs_1.default.writeFileSync(scriptP, script, 'utf-8');
                    m.version = meta.version || m.version;
                    if (meta.name) m.name = meta.name;
                    if (meta.description) m.description = meta.description;
                    m.size = Buffer.byteLength(script, 'utf-8');
                    m.uploadTime = new Date().toISOString();
                    console.log(`[SourceAutoUpdate] ${m.name} 已更新到 ${m.version}`);
                }
                catch (e3) {
                    console.warn(`[SourceAutoUpdate] ${m.name} 更新检查失败(保留旧版):`, (e3 && e3.message) || e3);
                }
            }
            // 统一写回(仅当有变更;避免无谓触发 watcher)
            try { node_fs_1.default.writeFileSync(metaP, JSON.stringify(metas, null, 2), 'utf-8'); } catch (e4) { /* ignore */ }
        }
        catch (e5) { console.warn('[SourceAutoUpdate] 运行异常:', (e5 && e5.message) || e5); }
    };
    const enabled = () => global.lx.config['source.autoUpdate'] !== false; // [lx173b] 总开关,默认开
    const gated = () => { if (enabled()) return run(); return Promise.resolve(); };
    setTimeout(() => void gated(), 5 * 60 * 1000); // 启动 5 分钟后首跑(避开启动高峰)
    setInterval(() => void gated(), RUN_MS);
}
const NM_MUSIC_AUTH_PATHS = new Set([
    '/api/music/quality/size',
    '/api/music/download',
]); // [老板 1127] 取链 /api/music/url 匿名放行:访客可直接播放,登录仅用于多端同步;download 保留 mediaLibAnon 防任意 URL 代理/SSRF。浏览(search/歌单/榜单/评论/歌词)本就全放开。
// [v3.0 ⑧ 账号管理] 上次活跃(内存态:鉴权成功即刷新;重启清零,不做落盘)
const userLastActive = new Map();
// [1124 防无限使用] 注册频率节流(内存滑动窗口;重启清零;管理员直注册不参与)
const registerAttempts = new Map();
const registerClientKey = (req) => {
    // [1125 B6] 优先取可信反代头(proxy.header,默认 x-real-ip);回落 XFF 首段,再 socket 地址。XFF 可伪造,仅在无可信反代头时使用
    const proxyHeader = String((global.lx.config && global.lx.config['proxy.header']) || 'x-real-ip').toLowerCase();
    const ph = req.headers[proxyHeader];
    if (typeof ph === 'string' && ph.trim()) return 'ip:' + ph.trim();
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) return 'ip:' + xff.split(',')[0].trim();
    const addr = req.socket && req.socket.remoteAddress;
    return addr ? 'ip:' + addr : 'ip:unknown';
};
const registerRateHit = (req, cfg) => {
    if (!cfg || !cfg.enabled) return { ok: true, limited: false };
    const now = Date.now();
    const windowMs = Math.max(Number(cfg.windowSec) || 60, 1) * 1000;
    const max = Math.max(parseInt(cfg.maxAttempts, 10) || 5, 1);
    const key = registerClientKey(req);
    const hits = (registerAttempts.get(key) || []).filter(t => now - t < windowMs);
    if (hits.length >= max) return { ok: false, limited: true, key, message: '注册过于频繁，请稍后再试' };
    hits.push(now);
    registerAttempts.set(key, hits);
    return { ok: true, limited: false, remaining: max - hits.length };
};
// [1125 B5] 鉴权链路吊销拦截:已签发会话后续请求离线比对吊销名单,命中视为未鉴权;名单为空/比对异常不阻断存量
const revokedDenied = (username) => {
    if (!username) return false;
    try {
        const user = (global.lx.config.users || []).find(u => u.name === username);
        const licenseKey = (user && user.licenseKey) || '';
        return licenseGuard.isRevoked(loadRevoked(), { username, licenseKey });
    } catch (e) { return false; }
};
const verifyUserAuth = (req, tokenOverride) => {
    const token = tokenOverride || req.headers['x-user-token'];
    if (token) {
        // 1. Session Token 验证
        const session = userSessions.get(token);
        if (session && Date.now() - session.createdAt <= USER_SESSION_TTL) {
            userLastActive.set(session.username, Date.now());
            return revokedDenied(session.username) ? null : session.username;
        }
        // 2. 持久化 API Token 验证（全程走内存，不读磁盘）
        const persistentUsername = persistentTokens.get(token);
        if (persistentUsername) {
            const meta = persistentTokenMeta.get(token);
            if (meta) {
                // 检查是否被禁用
                if (meta.disabled) {
                    log4js_1.tokenLog.warn(`User ${persistentUsername} attempted to use DISABLED token: ${meta.name}`);
                    return null;
                }
                // 检查有效期
                if (!meta.expiresAt || meta.expiresAt > Date.now()) {
                    // 仅更新内存中的 lastUsed，通过防抖延迟批量写盘
                    meta.lastUsed = Date.now();
                    scheduleSaveTokenConfig(persistentUsername);
                    // 记录 Token 日志
                    const ip = (0, tools_1.getIP)(req);
                    const masked = `${meta.token.slice(0, 6)}...${meta.token.slice(-4)}`;
                    log4js_1.tokenLog.info(`API Token [${meta.name}] (${masked}) used by ${persistentUsername} from ${ip} to access ${req.url}`);
                    userLastActive.set(persistentUsername, Date.now());
                    return revokedDenied(persistentUsername) ? null : persistentUsername;
                }
                else {
                    // 已过期，从内存缓存移除
                    persistentTokens.delete(token);
                    persistentTokenMeta.delete(token);
                }
            }
        }
        return null; // Token 存在但无效/过期
    }
    // 后端所有用户名密码明文校验逻辑
    /*
    const username = req.headers['x-user-name'] as string
    const password = req.headers['x-user-password'] as string
    if (username && password) {
      const user = global.lx.config.users.find((u: any) => u.name === username && u.password === password)
      if (user) return username
    }
    */
    return null;
};
exports.verifyUserAuth = verifyUserAuth;
const getCacheRequestUsername = (req) => {
    const requested = req.headers['x-user-name'] || '';
    if (!requested || requested === 'default' || requested === 'open' || requested === '_open')
        return '_open';
    return (0, exports.verifyUserAuth)(req);
};
/** 定期清理过期用户 Token（每小时） */
setInterval(() => {
    const now = Date.now();
    // 清理内存 Session
    for (const [token, session] of userSessions) {
        if (now - session.createdAt > USER_SESSION_TTL)
            userSessions.delete(token);
    }
    // 清理加载到内存的过期 API Token（直接走内存 meta，不读磁盘）
    for (const [token, meta] of persistentTokenMeta) {
        if (meta.expiresAt && meta.expiresAt <= now) {
            persistentTokens.delete(token);
            persistentTokenMeta.delete(token);
        }
    }
}, 60 * 60 * 1000);
// ===== End User Session Token Store =====
const getMime = (filename) => {
    const ext = node_path_1.default.extname(filename).toLowerCase();
    const mimeTypes = {
        '.txt': 'text/plain',
        '.js': 'application/javascript',
        '.json': 'application/json',
        '.html': 'text/html',
        '.css': 'text/css',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.png': 'image/png',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.pdf': 'application/pdf',
        '.zip': 'application/zip',
        '.mp3': 'audio/mpeg',
        '.mp4': 'video/mp4',
    };
    return mimeTypes[ext] || 'application/octet-stream';
};
/**
 * 规范化歌曲信息，确保收藏列表中的 meta 属性在根节点也可用
 * 解决 SDK 无法识别收藏歌曲音质的问题
 */
const normalizeSongInfo = (songInfo) => {
    if (!songInfo)
        return songInfo;
    const meta = songInfo.meta || {};
    // 1. 处理音质信息 (types / _types)
    if (!songInfo.types && meta) {
        songInfo.types = meta.qualitys || meta.types;
    }
    if (!songInfo._types && meta) {
        songInfo._types = meta._qualitys || meta._types;
    }
    // 2. 处理基础字段备用根节点映射
    if (!songInfo.albumName && meta.albumName)
        songInfo.albumName = meta.albumName;
    if (!songInfo.albumId && meta.albumId)
        songInfo.albumId = meta.albumId;
    if (!songInfo.img && meta.picUrl)
        songInfo.img = meta.picUrl;
    if (!songInfo.name && meta.name)
        songInfo.name = meta.name;
    if (!songInfo.singer && meta.singer)
        songInfo.singer = meta.singer;
    if (!songInfo.source && meta.source)
        songInfo.source = meta.source;
    if (!songInfo.interval && meta.interval)
        songInfo.interval = meta.interval;
    // 3. 处理通用 ID 转换 (id -> songmid)
    if (!songInfo.songmid) {
        if (meta.songId) {
            songInfo.songmid = meta.songId;
        }
        else if (songInfo.id) {
            const sourcePrefix = `${songInfo.source}_`;
            if (typeof songInfo.id === 'string' && songInfo.id.startsWith(sourcePrefix)) {
                songInfo.songmid = songInfo.id.slice(sourcePrefix.length);
            }
            else {
                songInfo.songmid = songInfo.id;
            }
        }
    }
    // 4. 针对各平台 SDK 所需的特定字段进行补全
    switch (songInfo.source) {
        case 'wy': // 网易
            if (!songInfo.id && meta.songId)
                songInfo.id = Number(meta.songId);
            if (!songInfo.songmid && songInfo.id)
                songInfo.songmid = String(songInfo.id);
            break;
        case 'kg': // 酷狗
            if (!songInfo.hash && meta.hash)
                songInfo.hash = meta.hash;
            // 兼容某些 SDK 可能需要的 songmid 格式 (数字_哈希 或 仅哈Hash)
            break;
        case 'tx': // 腾讯
            if (!songInfo.strMediaMid && meta.strMediaMid)
                songInfo.strMediaMid = meta.strMediaMid;
            if (!songInfo.albumMid && meta.albumMid)
                songInfo.albumMid = meta.albumMid;
            // 只有当 meta 中的 songId 是纯数字时才回填至 root.songId，否则保持 undefined 触发 SDK 自动获取
            const metaSongId = String(meta.songId || '');
            if (/^\d+$/.test(metaSongId)) {
                songInfo.songId = metaSongId;
            }
            break;
        case 'mg': // 咪咕
            if (!songInfo.copyrightId && meta.copyrightId)
                songInfo.copyrightId = meta.copyrightId;
            if (!songInfo.lrcUrl && meta.lrcUrl)
                songInfo.lrcUrl = meta.lrcUrl;
            if (!songInfo.songId)
                songInfo.songId = songInfo.songmid;
            break;
        case 'kw': // 酷我
            // 已在步骤 3 中通用处理
            break;
    }
    return songInfo;
};
let status = {
    status: false,
    message: '',
    address: [],
    // code: '',
    devices: [],
};
let host = 'http://localhost';
const sseClients = new Set();
// 音乐解析进度 SSE 专属通道: requestId -> response
const musicProgressClients = new Map();
// const codeTools: {
//   timeout: NodeJS.Timer | null
//   start: () => void
//   stop: () => void
// } = {
//   timeout: null,
//   start() {
//     this.stop()
//     this.timeout = setInterval(() => {
//       void generateCode()
//     }, 60 * 3 * 1000)
//   },
//   stop() {
//     if (!this.timeout) return
//     clearInterval(this.timeout)
//     this.timeout = null
//   },
// }
const checkDuplicateClient = (newSocket) => {
    for (const client of [...wss.clients]) {
        if (client === newSocket || client.keyInfo.clientId != newSocket.keyInfo.clientId)
            continue;
        log4js_1.syncLog.info('duplicate client', client.userInfo.name, client.keyInfo.deviceName);
        client.isReady = false;
        for (const name of Object.keys(client.moduleReadys)) {
            client.moduleReadys[name] = false;
        }
        client.close(constants_1.SYNC_CLOSE_CODE.normal);
    }
};
const handleConnection = async (socket, request) => {
    const queryData = new URL(request.url, host).searchParams;
    const clientId = queryData.get('i');
    //   // if (typeof socket.handshake.query.i != 'string') return socket.disconnect(true)
    const userName = (0, user_1.getUserName)(clientId);
    if (!userName) {
        socket.close(constants_1.SYNC_CLOSE_CODE.failed);
        return;
    }
    const userSpace = (0, user_1.getUserSpace)(userName);
    const keyInfo = userSpace.dataManage.getClientKeyInfo(clientId);
    if (!keyInfo) {
        socket.close(constants_1.SYNC_CLOSE_CODE.failed);
        return;
    }
    const user = global.lx.config.users.find(u => u.name == userName);
    if (!user) {
        socket.close(constants_1.SYNC_CLOSE_CODE.failed);
        return;
    }
    keyInfo.lastConnectDate = Date.now();
    userSpace.dataManage.saveClientKeyInfo(keyInfo);
    //   // socket.lx_keyInfo = keyInfo
    socket.keyInfo = keyInfo;
    socket.userInfo = user;
    checkDuplicateClient(socket);
    try {
        await (0, sync_1.sync)(socket);
    }
    catch (err) {
        // console.log(err)
        log4js_1.syncLog.warn(err);
        socket.close(constants_1.SYNC_CLOSE_CODE.failed);
        return;
    }
    status.devices.push(keyInfo);
    // handleConnection(io, socket)
    (0, tools_1.sendStatus)(status);
    socket.onClose(() => {
        status.devices.splice(status.devices.findIndex(k => k.clientId == keyInfo.clientId), 1);
        (0, tools_1.sendStatus)(status);
    });
    // console.log('connection', keyInfo.deviceName)
    log4js_1.accessLog.info('connection', user.name, keyInfo.deviceName);
    // console.log(socket.handshake.query)
    socket.isReady = true;
};
const handleUnconnection = (userName) => {
    // console.log('unconnection')
    (0, user_1.releaseUserSpace)(userName);
};
const authConnection = (req, callback) => {
    // console.log(req.headers)
    // // console.log(req.auth)
    // console.log(req._query.authCode)
    (0, auth_1.authConnect)(req).then(() => {
        callback(null, true);
    }).catch(err => {
        // console.log('WebSocket auth failed:', err.message)
        callback(null, false); // <--- 修改为传递 null, false
    });
};
let wss;
function noop() { }
function onSocketError(err) {
    console.error(err);
}
const saveUsers = () => {
    const usersJsonPath = node_path_1.default.join(global.lx.dataPath, 'users.json');
    try {
        node_fs_1.default.writeFileSync(usersJsonPath, JSON.stringify(global.lx.config.users.map(u => ({
            name: u.name,
            password: u.password,
            maxSnapshotNum: u.maxSnapshotNum,
            'list.addMusicLocationType': u['list.addMusicLocationType'],
            enableCustomMusicDir: u.enableCustomMusicDir,
            customMusicDir: u.customMusicDir,
            allowOperateCustomMusicDir: u.allowOperateCustomMusicDir,
            avatar: u.avatar || '',
            // 商业化权益字段(1124 骨架;缺省=free,旧用户无损兼容)
            plan: u.plan || 'free',
            planExpireAt: u.planExpireAt || null,
            entitlements: Array.isArray(u.entitlements) ? u.entitlements : [],
            clientTypes: Array.isArray(u.clientTypes) ? u.clientTypes : [],
            licenseKey: u.licenseKey || '',
            orderRef: u.orderRef || '',
        })), null, 2));
        return true;
    }
    catch (err) {
        console.error('Failed to save users.json', err);
        return false;
    }
};
// ── 注册授权码:存 dataPath/invite-codes.json(预留后续自动发货/支付回调写入) ──
const inviteCodesPath = () => node_path_1.default.join(global.lx.dataPath, 'invite-codes.json');
let inviteCodesCache = null;
const loadInviteCodes = () => {
  if (inviteCodesCache) return inviteCodesCache;
  try {
    if (node_fs_1.default.existsSync(inviteCodesPath())) {
      const raw = JSON.parse(node_fs_1.default.readFileSync(inviteCodesPath(), 'utf-8'));
      inviteCodesCache = Array.isArray(raw && raw.codes) ? raw.codes : [];
    } else inviteCodesCache = [];
  } catch (e) { inviteCodesCache = []; }
  return inviteCodesCache;
};
const saveInviteCodes = () => {
  try { node_fs_1.default.writeFileSync(inviteCodesPath(), JSON.stringify({ codes: inviteCodesCache || [] }, null, 2)); }
  catch (e) { console.error('Failed to save invite-codes.json', e); }
};

// ── 本地离线校验层:设备绑定表/吊销名单(1124 商业化;不在线验签/不独立服务,存 dataPath 本地 JSON) ──
const bindingsPath = () => node_path_1.default.join(global.lx.dataPath, 'license-bindings.json');
const revokedPath = () => node_path_1.default.join(global.lx.dataPath, 'license-revoked.json');
// [1125] NM- 码 Ed25519 验签(node:crypto, 与 RN licenseCore 字节级同径: body.sig 均为 b64url)
const licenseActivateVerify = (code, pubkeyB64) => {
    try {
        const parts = String(code).trim().split('.');
        if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
        const bodyBuf = Buffer.from(parts[0], 'base64url');
        const sigBuf = Buffer.from(parts[1], 'base64url');
        const raw = Buffer.from(String(pubkeyB64), 'base64');
        if (raw.length !== 32) return null;
        const spki = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw]);
        const pub = node_crypto_1.default.createPublicKey({ key: spki, format: 'der', type: 'spki' });
        if (!node_crypto_1.default.verify(null, bodyBuf, pub, sigBuf)) return null;
        return JSON.parse(bodyBuf.toString('utf-8'));
    } catch (e) { return null; }
};
let bindingsCache = null;
let revokedCache = null;
const loadBindings = () => {
  if (bindingsCache) return bindingsCache;
  try {
    if (node_fs_1.default.existsSync(bindingsPath())) {
      const raw = JSON.parse(node_fs_1.default.readFileSync(bindingsPath(), 'utf-8'));
      bindingsCache = (Array.isArray(raw && raw.bindings) ? raw.bindings : [])
        .map(licenseGuard.normalizeBinding).filter(Boolean);
    } else bindingsCache = [];
  } catch (e) { bindingsCache = []; }
  return bindingsCache;
};
const saveBindings = () => {
  try { node_fs_1.default.writeFileSync(bindingsPath(), JSON.stringify({ bindings: bindingsCache || [] }, null, 2)); }
  catch (e) { console.error('Failed to save license-bindings.json', e); }
};
const loadRevoked = () => {
  if (revokedCache) return revokedCache;
  try {
    if (node_fs_1.default.existsSync(revokedPath())) {
      const raw = JSON.parse(node_fs_1.default.readFileSync(revokedPath(), 'utf-8'));
      revokedCache = (Array.isArray(raw && raw.revoked) ? raw.revoked : [])
        .map(licenseGuard.normalizeRevoked).filter(Boolean);
    } else revokedCache = [];
  } catch (e) { revokedCache = []; }
  return revokedCache;
};
const saveRevoked = () => {
  try { node_fs_1.default.writeFileSync(revokedPath(), JSON.stringify({ revoked: revokedCache || [] }, null, 2)); }
  catch (e) { console.error('Failed to save license-revoked.json', e); }
};

// ── [1125 轨1] 实例级 license 数据层骨架:服务级授权落本地 data,离线比对吊销名单;enforce 默认关,不挂强制门控 ──
const instancePath = () => node_path_1.default.join(global.lx.dataPath, 'license-instance.json');
let instanceCache = undefined;
// 实例指纹:主机名 + 数据目录路径哈希;同数据目录重部署可复认(重部署特例口径,4.9.5 第6条)。
const instanceFingerprint = () => {
  const h = node_crypto_1.default.createHash('sha256');
  h.update([node_os_1.default.hostname(), global.lx.dataPath || ''].join('|'));
  return h.digest('hex').slice(0, 32);
};
const loadInstance = () => {
  if (instanceCache !== undefined) return instanceCache;
  try {
    if (node_fs_1.default.existsSync(instancePath())) {
      const raw = JSON.parse(node_fs_1.default.readFileSync(instancePath(), 'utf-8'));
      instanceCache = raw && typeof raw === 'object' ? raw : null;
    } else instanceCache = null;
  } catch (e) { instanceCache = null; }
  return instanceCache;
};
const saveInstance = () => {
  try {
    if (instanceCache == null) {
      if (node_fs_1.default.existsSync(instancePath())) node_fs_1.default.unlinkSync(instancePath());
      return;
    }
    node_fs_1.default.writeFileSync(instancePath(), JSON.stringify(instanceCache, null, 2));
  } catch (e) { console.error('Failed to save license-instance.json', e); }
};
// 解析实例权益:无实例记录返回 null;吊销名单离线比对命中置 revoked=true(骨架期仅标注,不强制拒绝)。
const resolveInstanceEntitlement = () => {
  const inst = loadInstance();
  if (!inst || !inst.licenseKey) return null;
  const revoked = licenseGuard.isRevoked(loadRevoked(), { licenseKey: inst.licenseKey, username: '__instance__' });
  const ent = licenseEntitlement.resolveEntitlement(inst, global.lx.config);
  return Object.assign({}, ent, {
    instanceId: inst.instanceId || '',
    fingerprint: inst.fingerprint || instanceFingerprint(),
    revoked,
    boundAt: inst.boundAt || null,
    source: 'instance',
  });
};
// 实例激活离线校验落库:HTTP 端点与启动环境变量自动激活共用。
// 返回 {ok, status, reason, ent};status 为建议 HTTP 状态码。
const activateInstanceByKey = (codeRaw, deviceName) => {
  const codeStr = String(codeRaw || '').trim().replace(/^NM-/i, '');
  if (!codeStr || codeStr.length < 10) return { ok: false, status: 400, reason: '参数不完整' };
  const pubkeyB64 = String(global.lx.config['license.pubkey'] || 'HyIqRVL7ag6xZtKb8+ZKFXuzokVjL3jBPt6ppzt/4qU=');
  const payload = licenseActivateVerify(codeStr, pubkeyB64);
  if (!payload) return { ok: false, status: 401, reason: '兑换码无效（签名校验未通过）' };
  const tier = licenseEntitlement.TIER_IDS.includes(payload.tier) ? payload.tier : 'free';
  const expMs = Number(payload.exp) || 0;
  if (expMs > 0 && expMs <= Date.now()) return { ok: false, status: 401, reason: '兑换码已过期' };
  if (licenseGuard.isRevoked(loadRevoked(), { licenseKey: codeStr, username: '__instance__' }))
    return { ok: false, status: 403, reason: '该授权码已被吊销' };
  const featPool = licenseEntitlement.FEATURE_CODES;
  instanceCache = {
    licenseKey: codeStr,
    plan: tier,
    planExpireAt: expMs > 0 ? expMs : null,
    entitlements: Array.isArray(payload.entitlements) ? payload.entitlements.filter(f => typeof f === 'string' && featPool.includes(f)).slice(0, 50) : [],
    clientTypes: Array.isArray(payload.clientTypes) ? payload.clientTypes.filter(x => licenseEntitlement.CLIENT_TYPES.includes(x)) : [],
    instanceId: String(payload.instanceId || ''),
    fingerprint: instanceFingerprint(),
    deviceName: String(deviceName || '').slice(0, 60),
    boundAt: Date.now(),
    orderRef: String(payload.orderRef || ''),
  };
  saveInstance();
  writeAudit('license.instance.activate', 'instance', '__instance__', { plan: tier, licenseKey: codeStr, fingerprint: instanceCache.fingerprint });
  const instEnt = resolveInstanceEntitlement();
  return { ok: true, ent: Object.assign({}, instEnt, { active: !instEnt.revoked }) };
};
// ── [1125 B17] 权益变更审计日志(本地 JSON 离线留痕;不联网;仅管理员只读) ──
const auditPath = () => node_path_1.default.join(global.lx.dataPath, 'license-audit.json');
let auditCache = null;
const AUDIT_MAX = 500;
const loadAudit = () => {
  if (auditCache) return auditCache;
  try {
    if (node_fs_1.default.existsSync(auditPath())) {
      const raw = JSON.parse(node_fs_1.default.readFileSync(auditPath(), 'utf-8'));
      auditCache = Array.isArray(raw && raw.events) ? raw.events : [];
    } else auditCache = [];
  } catch (e) { auditCache = []; }
  return auditCache;
};
const saveAudit = () => {
  try { node_fs_1.default.writeFileSync(auditPath(), JSON.stringify({ events: auditCache || [] }, null, 2)); }
  catch (e) { console.error('Failed to save license-audit.json', e); }
};
// 写一条审计;任何异常不阻断主业务流程
const writeAudit = (action, actor, username, detail) => {
  try {
    const events = loadAudit();
    events.push({
      id: node_crypto_1.default.randomUUID ? node_crypto_1.default.randomUUID() : String(Date.now()) + '-' + events.length,
      at: Date.now(),
      action: String(action || '').slice(0, 40),
      actor: String(actor || '').slice(0, 60),
      username: String(username || '').slice(0, 60),
      detail: detail == null ? '' : (typeof detail === 'string' ? detail.slice(0, 300) : JSON.stringify(detail).slice(0, 300)),
    });
    if (events.length > AUDIT_MAX) events.splice(0, events.length - AUDIT_MAX);
    auditCache = events;
    saveAudit();
  } catch (e) { console.error('writeAudit failed', e); }
};
const genInviteCode = () => {
  const ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < 12; i++) {
    out += ABC[Math.floor(Math.random() * ABC.length)];
    if (i === 3 || i === 7) out += '-';
  }
  return out;
};
const findValidInvite = (code) => {
  if (!code) return null;
  const list = loadInviteCodes();
  return list.find(c => c.code === code && !c.revoked && (c.uses || []).length < (c.maxUses || 1)) || null;
};
// 按码精确查记录(不过滤 revoked/uses 已满),供兑换端点区分「已在本账号激活(409)」与「码已用完(401)」。
const lookupInviteByCode = (code) => {
  if (!code) return null;
  const list = loadInviteCodes();
  return list.find(c => c.code === code) || null;
};
// ── 个人配额当前用量采集(1124;拿不到的项回 null,前端回退上限展示) ──
const ACTIVE_TASK_STATUS = ['waiting', 'downloading', 'tagging'];
const collectUsage = async (username) => {
  const usage = { libraryConnections: null, snapshotNum: null, parallel: null, cacheMB: null, cloudQuotaMB: null };
  if (!username) return usage;
  try {
    const dir = node_path_1.default.join(global.lx.userPath, (0, user_1.getUserDirname)(username));
    const provFile = node_path_1.default.join(dir, 'providers.json');
    if (node_fs_1.default.existsSync(provFile)) {
      const parsed = JSON.parse(node_fs_1.default.readFileSync(provFile, 'utf-8'));
      usage.libraryConnections = Array.isArray(parsed) ? parsed.length : 0;
    } else usage.libraryConnections = 0;
  } catch (e) { usage.libraryConnections = null; }
  try {
    const us = (0, user_1.getUserSpace)(username);
    const snaps = await us.listManage.getSnapshotList();
    usage.snapshotNum = Array.isArray(snaps) ? snaps.length : 0;
  } catch (e) { usage.snapshotNum = null; }
  try {
    const tasks = serverDownloadQueue.list(username) || [];
    usage.parallel = tasks.filter(t => t && ACTIVE_TASK_STATUS.includes(t.status)).length;
  } catch (e) { usage.parallel = null; }
  try {
    const stats = fileCache.getCacheStats(username);
    usage.cacheMB = stats && stats.totalSize ? Math.round(stats.totalSize / 1024 / 1024) : 0;
  } catch (e) { usage.cacheMB = null; }
  // [1125 B23] 云空间已用 MB:接 publicLibrary.quotaInfo 已用字节折 MB;失败回 null 不阻断
  try {
    const qi = publicLibrary.quotaInfo(username);
    usage.cloudQuotaMB = qi && qi.usedBytes != null ? Math.round(qi.usedBytes / 1024 / 1024) : 0;
  } catch (e) { usage.cloudQuotaMB = null; }
  return usage;
};
// ── 用户头像:文件存 dataPath/avatars,用户配置内只留文件名 ──
const AVATAR_MIME = { png: 'image/png', jpeg: 'image/jpeg', jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const AVATAR_MAX_BYTES = 1024 * 1024;
const avatarDir = () => node_path_1.default.join(global.lx.dataPath, 'avatars');
const avatarPathOf = (username) => {
    const user = (global.lx.config.users || []).find(u => u.name === username);
    if (!user || !user.avatar) return null;
    return node_path_1.default.join(avatarDir(), user.avatar);
};
const avatarSafeName = (username, ext) =>
    'avatar_' + String(username).replace(/[^a-zA-Z0-9_-]/g, '_') + '.' + ext;
/** 头像访问 URL(带时间戳防缓存) */
const avatarUrlOf = (username) => {
    const user = (global.lx.config.users || []).find(u => u.name === username);
    return user && user.avatar ? '/api/user/avatar?t=' + Date.now() : null;
};
/** [1125 B22] 配置深合并:嵌套对象递归补齐默认,数组/标量直接覆盖;避免实例 config.js 整段冲掉 license.enforce 等子段默认 */
const isPlainConfigObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const deepMergeConfig = (base, override) => {
    if (isPlainConfigObj(base) && isPlainConfigObj(override)) {
        const out = { ...base };
        for (const k of Object.keys(override)) {
            out[k] = deepMergeConfig(base[k], override[k]);
        }
        return out;
    }
    return override;
};
/** [新增] 服务器内部热重载数据 */
const reloadServerData = async () => {
    log4js_1.startupLog.info('Hot-reloading server data (users and config)...');
    // 1. 重新加载 config.js (必须先加载基础配置)
    const configPath = process.env.CONFIG_PATH || node_path_1.default.join(process.cwd(), 'config.js');
    if (node_fs_1.default.existsSync(configPath)) {
        try {
            delete require.cache[require.resolve(configPath)];
            const rootConfig = require(configPath);
            // 合并除 users 以外的配置项(嵌套对象深合并,保留未覆盖子段默认)
            for (const key of Object.keys(rootConfig)) {
                if (key !== 'users') {
                    global.lx.config[key] = deepMergeConfig(global.lx.config[key], rootConfig[key]);
                }
            }
            // 如果有 WebDAV 同步实例，手动同步其配置
            if (global.lx.webdavSync) {
                global.lx.webdavSync.updateConfig({
                    url: global.lx.config['webdav.url'],
                    username: global.lx.config['webdav.username'],
                    password: global.lx.config['webdav.password'],
                    syncPath: global.lx.config['webdav.syncPath'],
                    backupPath: global.lx.config['webdav.backupPath'],
                    interval: global.lx.config['sync.interval'],
                    backupInterval: global.lx.config['sync.backupInterval'],
                });
            }
            log4js_1.startupLog.info('Config.js re-loaded and merged.');
        }
        catch (err) {
            log4js_1.startupLog.error('Failed to reload config.js:', err.message);
        }
    }
    // 2. 重新加载 users.json (users.json 权重更高，会覆盖 config.js 中的 users)
    const usersJsonPath = node_path_1.default.join(global.lx.dataPath, 'users.json');
    if (node_fs_1.default.existsSync(usersJsonPath)) {
        try {
            const usersRaw = node_fs_1.default.readFileSync(usersJsonPath, 'utf-8');
            const users = JSON.parse(usersRaw);
            if (Array.isArray(users)) {
                global.lx.config.users = users.map(u => ({
                    ...u,
                    dataPath: node_path_1.default.join(global.lx.userPath, (0, user_1.getUserDirname)(u.name))
                }));
                // 确保新加载的所有用户目录存在
                for (const user of global.lx.config.users) {
                    if (!node_fs_1.default.existsSync(user.dataPath)) {
                        node_fs_1.default.mkdirSync(user.dataPath, { recursive: true });
                    }
                }
                log4js_1.startupLog.info(`Reloaded ${global.lx.config.users.length} users from users.json`);
            }
        }
        catch (err) {
            log4js_1.startupLog.error('Failed to reload users.json:', err.message);
        }
    }
    // 3. 重新初始化 User APIs (解决脚本源实时生效问题)
    try {
        await (0, userApi_1.initUserApis)();
        log4js_1.startupLog.info('User APIs re-initialized.');
    }
    catch (err) {
        log4js_1.startupLog.error('Failed to re-init user APIs:', err.message);
    }
    return true;
};
const checkAndCreateDir = (p) => {
    try {
        if (!node_fs_1.default.existsSync(p)) {
            node_fs_1.default.mkdirSync(p, { recursive: true });
        }
    }
    catch (e) {
        if (e.code !== 'EEXIST') {
            console.error(`Could not create directory ${p}:`, e.message);
        }
    }
};
const readBody = async (req) => await new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => { chunks.push(chunk); });
    req.on('end', () => {
        resolve(Buffer.concat(chunks).toString('utf-8'));
    });
    req.on('error', reject);
});
const formatBytes = (bytes) => {
    if (!Number.isFinite(bytes) || bytes <= 0)
        return '';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / Math.pow(1024, index)).toFixed(2)} ${units[index]}`;
};
const getHeaderValue = (headers, key) => {
    const value = headers[key] ?? headers[key.toLowerCase()];
    if (Array.isArray(value))
        return value[0];
    return value == null ? undefined : String(value);
};
const parseContentLength = (headers) => {
    const range = getHeaderValue(headers, 'content-range');
    const total = range?.match(/\/(\d+)$/)?.[1];
    if (total) {
        const parsed = Number(total);
        if (Number.isFinite(parsed) && parsed > 0)
            return parsed;
    }
    const length = Number(getHeaderValue(headers, 'content-length'));
    if (Number.isFinite(length) && length > 0)
        return length;
    return null;
};
const getAudioRemoteSize = async (audioUrl) => {
    if (!/^https?:\/\//i.test(audioUrl))
        return null;
    const urlObj = new URL(audioUrl);
    const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': urlObj.origin,
    };
    const options = {
        follow_max: 5,
        response_timeout: 8000,
        read_timeout: 8000,
        headers,
    };
    try {
        const resp = await (0, needle_1.default)('head', audioUrl, null, options);
        const size = parseContentLength(resp.headers || {});
        if (size)
            return size;
    }
    catch (e) {
        console.warn(`[QualitySize] HEAD failed: ${e.message}`);
    }
    try {
        const resp = await (0, needle_1.default)('get', audioUrl, null, {
            ...options,
            headers: {
                ...headers,
                Range: 'bytes=0-0',
            },
        });
        return parseContentLength(resp.headers || {});
    }
    catch (e) {
        console.warn(`[QualitySize] Range probe failed: ${e.message}`);
    }
    return null;
};
const AUTO_SOURCE_ORDER = ['wy', 'tx', 'kw', 'kg', 'mg'];
const SOURCE_MATCH_CACHE_TTL = 60_000;
const sourceMatchCache = new Map();
const normalizeSongMatchText = (value) => String(value || '')
    .toLowerCase()
    .replace(/[（(\[].*?[）)\]]/g, '')
    .replace(/[\s\p{P}\p{S}]/gu, '');
const normalizeSongNameText = (value) => String(value || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '');
const splitSingerNames = (value) => String(value || '')
    .toLowerCase()
    .split(/[、，,&；;|/+]/)
    .map(normalizeSongMatchText)
    .filter(Boolean);
const isSingerMatch = (candidateSinger, targetSinger) => {
    const candidateText = normalizeSongMatchText(candidateSinger);
    const targetText = normalizeSongMatchText(targetSinger);
    if (!targetText)
        return true;
    if (!candidateText)
        return false;
    if (candidateText.includes(targetText) || targetText.includes(candidateText))
        return true;
    const candidateParts = splitSingerNames(candidateSinger);
    const targetParts = splitSingerNames(targetSinger);
    return candidateParts.some(candidatePart => targetParts.some(targetPart => (candidatePart.includes(targetPart) || targetPart.includes(candidatePart))));
};
const getSongDurationSeconds = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value > 10000 ? Math.round(value / 1000) : Math.round(value);
    }
    const text = String(value || '').trim();
    if (!text)
        return 0;
    if (/^\d+(?:\.\d+)?$/.test(text)) {
        const parsed = Number(text);
        return parsed > 10000 ? Math.round(parsed / 1000) : Math.round(parsed);
    }
    const parts = text.split(':').map(Number);
    if (parts.some(part => !Number.isFinite(part)))
        return 0;
    if (parts.length === 2)
        return Math.round(parts[0] * 60 + parts[1]);
    if (parts.length === 3)
        return Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
    return 0;
};
const getSongMatchScore = (candidate, target) => {
    const candidateName = normalizeSongNameText(candidate?.name);
    const targetName = normalizeSongNameText(target?.name);
    if (!candidateName || !targetName)
        return -1;
    if (!candidateName.includes(targetName) && !targetName.includes(candidateName))
        return -1;
    if (!isSingerMatch(candidate?.singer, target?.singer))
        return -1;
    const candidateDuration = getSongDurationSeconds(candidate?.interval);
    const targetDuration = getSongDurationSeconds(target?.interval);
    let durationScore = 0;
    if (candidateDuration > 0 && targetDuration > 0) {
        const durationDiff = Math.abs(candidateDuration - targetDuration);
        if (durationDiff > 8)
            return -1;
        durationScore = 8 - durationDiff;
    }
    const nameScore = candidateName === targetName ? 20 : 10;
    const candidateAlbum = normalizeSongMatchText(candidate?.albumName);
    const targetAlbum = normalizeSongMatchText(target?.albumName);
    const albumScore = candidateAlbum && targetAlbum && candidateAlbum === targetAlbum ? 3 : 0;
    return nameScore + durationScore + albumScore;
};
const findServerSourceMatches = async (songInfo, username) => {
    if (!songInfo?.name || !songInfo?.singer)
        return [];
    const cacheKey = [
        username,
        songInfo.source,
        normalizeSongMatchText(songInfo.name),
        normalizeSongMatchText(songInfo.singer),
        getSongDurationSeconds(songInfo.interval),
    ].join(':');
    const now = Date.now();
    const cached = sourceMatchCache.get(cacheKey);
    if (cached && cached.expiresAt > now)
        return cached.promise;
    for (const [key, value] of sourceMatchCache) {
        if (value.expiresAt <= now)
            sourceMatchCache.delete(key);
    }
    const searchSources = AUTO_SOURCE_ORDER.filter(source => (source !== songInfo.source && (0, userApi_1.isSourceSupported)(source, username) && musicSdk[source]?.musicSearch?.search));
    const query = `${songInfo.name} ${songInfo.singer}`;
    const promise = Promise.all(searchSources.map(async (source) => {
        try {
            const searchData = await musicSdk[source].musicSearch.search(query, 1, 20);
            const list = Array.isArray(searchData?.list) ? searchData.list : [];
            return list.map((item) => ({ ...item, source }));
        }
        catch (err) {
            console.warn(`[ServerAutoSource] Search failed for ${source}: ${err?.message || err}`);
            return [];
        }
    })).then(resultGroups => resultGroups.flat()
        .map(candidate => ({ candidate, score: getSongMatchScore(candidate, songInfo) }))
        .filter(item => item.score >= 0)
        .sort((a, b) => b.score - a.score)
        .map(item => item.candidate));
    sourceMatchCache.set(cacheKey, { expiresAt: now + SOURCE_MATCH_CACHE_TTL, promise });
    return promise;
};
const resolveServerSong = async (rawSongInfo, requestedQuality, username, allowQualityFallback) => {
    const originalSong = normalizeSongInfo({ ...rawSongInfo });
    if (!originalSong?.source)
        throw new Error('Missing song source');
    const qualities = allowQualityFallback
        ? (0, downloadQuality_1.getDownloadQualityCandidates)(requestedQuality)
        : [requestedQuality];
    const errors = [];
    const tryCandidates = async (quality, rawCandidates) => {
        for (const rawCandidate of rawCandidates) {
            const candidate = normalizeSongInfo({ ...rawCandidate });
            const source = candidate?.source;
            if (!source || !(0, userApi_1.isSourceSupported)(source, username))
                continue;
            try {
                const result = await (0, userApi_1.callUserApiGetMusicUrl)(source, candidate, quality, username, undefined, true);
                if (!result?.url)
                    throw new Error('audio source returned no URL');
                return {
                    url: result.url,
                    quality: result.type || quality,
                    songInfo: candidate,
                    requestedSource: originalSong.source,
                    downloadSource: fileCache.detectDownloadSource(result.url, source),
                    sourceName: result.sourceName,
                };
            }
            catch (err) {
                errors.push(`${source}/${quality}: ${err?.message || 'resolve failed'}`);
            }
        }
        return null;
    };
    const originalResult = await tryCandidates(requestedQuality, [originalSong]);
    if (originalResult)
        return originalResult;
    const matches = await findServerSourceMatches(originalSong, username);
    const switchedResult = await tryCandidates(requestedQuality, matches);
    if (switchedResult)
        return switchedResult;
    for (const quality of qualities.slice(1)) {
        const fallbackResult = await tryCandidates(quality, [originalSong, ...matches]);
        if (fallbackResult)
            return fallbackResult;
    }
    throw new Error(`No downloadable source found (${errors.join('; ')})`);
};
const isPathInside = (child, parent) => {
    const resolvedParent = node_path_1.default.resolve(parent);
    const resolvedChild = node_path_1.default.resolve(child);
    if (resolvedChild === resolvedParent)
        return true;
    const withSep = resolvedParent.endsWith(node_path_1.default.sep) ? resolvedParent : resolvedParent + node_path_1.default.sep;
    return resolvedChild.startsWith(withSep);
};
const serveStatic = (req, res, filePath) => {
    // Prevent path traversal: ensure the resolved file path stays within staticPath
    if (!isPathInside(filePath, global.lx.staticPath)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
    }
    const contentType = getMime(filePath);
    try {
        const stats = node_fs_1.default.statSync(filePath);
        const mtime = stats.mtime.getTime();
        const etag = `W/"${stats.size}-${mtime}"`;
        const lastModified = stats.mtime.toUTCString();
        // Check Cache Validity (Conditional Requests)
        if (req.headers['if-none-match'] === etag || req.headers['if-modified-since'] === lastModified) {
            res.writeHead(304);
            res.end();
            return;
        }
        node_fs_1.default.readFile(filePath, (err, content) => {
            if (err) {
                if (err.code === 'ENOENT') {
                    res.writeHead(404);
                    res.end('Not Found');
                }
                else {
                    res.writeHead(500);
                    res.end('Server Error');
                }
            }
            else {
                res.writeHead(200, {
                    'Content-Type': contentType,
                    'ETag': etag,
                    'Last-Modified': lastModified,
                    'Cache-Control': 'no-cache, must-revalidate', // Force browser to revalidate every time
                    'Pragma': 'no-cache',
                    'Expires': '0',
                });
                res.end(content, 'utf-8');
            }
        });
    }
    catch (err) {
        if (err.code === 'ENOENT') {
            res.writeHead(404);
            res.end('Not Found');
        }
        else {
            res.writeHead(500);
            res.end('Server Error');
        }
    }
};
const handleStartServer = async (port = 9527, ip = '127.0.0.1') => await new Promise((resolve, reject) => {
    const providerGateway = createGateway((req) => verifyUserAuth(req));
    const httpServer = node_http_1.default.createServer(async (req, res) => {
        // CORS 跨域处理
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', '*');
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
        if (req.method === 'OPTIONS') {
            res.writeHead(204);
            res.end();
            return;
        }
        const ip = (0, tools_1.getIP)(req);
        log4js_1.accessLog.info(`${req.method} ${req.url} from ${ip}`);
        // console.log(req.url)
        const urlObj = new URL(req.url ?? '', `http://${req.headers.host}`);
        const pathname = urlObj.pathname;
        if (pathname === '/api/user/request' || pathname === '/api/user/media' || pathname.startsWith('/api/user/media/')) {
            return providerGateway(req, res);
        }
        // [KAI 20260922] 自托管更新通道:/downloads/* 静态直出(update.json/更新清单/APK)——
        // release 仓已转私有,GitHub raw/Releases 不再匿名可达,客户端「检查更新」主源改为本路由。
        // 永久公开(不走播放器登录门:检查更新可能发生在登录前)。目录=staticPath/downloads/
        if (pathname === '/downloads' || pathname.startsWith('/downloads/')) {
            const sub = pathname.slice('/downloads'.length);
            const rel = (sub.startsWith('/') ? sub.slice(1) : sub) || 'index.html';
            const filePath = node_path_1.default.join(global.lx.staticPath, 'downloads', rel);
            if (node_fs_1.default.existsSync(filePath) && node_fs_1.default.statSync(filePath).isFile()) {
                serveStatic(req, res, filePath);
            } else {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end('Not Found');
            }
            return;
        }
        // 读取路径配置（每次请求都重新读取，保存后立刻生效）
        const normalizePath = (p) => (p || '').replace(/\/+$/, '');
        const playerPath = global.lx.config['player.path'] ?? '/';
        const adminPath = global.lx.config['admin.path'] ?? '/admin';
        // [KAI 20261105 重放 1120] 根路径按 UA 分流:移动端进手机形态,桌面进 HD 形态
        if (pathname === "/" ) {
            const ua0 = String(req.headers['user-agent'] || '');
            res.writeHead(301, { Location: (/Mobile|Android|iPhone/i.test(ua0) && !/iPad/i.test(ua0)) ? "/music-phone/" : "/music/" });
            res.end(); return;
        }
        // 映射播放器逻辑 (无论是自定义路径还是前端硬编码的 /music/)
        const isPlayerRequest = (playerPath === '/' || playerPath === '')
            ? (pathname === '/' || (!pathname.startsWith('/api/') && !pathname.startsWith('/rest/') && (adminPath === '' || (pathname !== adminPath && !pathname.startsWith(adminPath + '/')))))
            : (pathname.startsWith(playerPath + '/') || pathname === playerPath
                // [KAI 20260927] 双形态手机版与 playerPath 解耦:player.path=/music 时 /music-phone 也进播放器分支(此前仅 '/' 生效)
                || pathname === '/music-phone' || pathname.startsWith('/music-phone/'));
        // [新增] 映射管理后台逻辑
        const isAdminRequest = adminPath && (pathname.startsWith(adminPath + '/') || pathname === adminPath);
        if (isAdminRequest) {
            if (pathname === adminPath) {
                res.writeHead(301, { 'Location': pathname + '/' });
                res.end();
                return;
            }
            const subPath = pathname.slice(adminPath.length);
            let targetPath = '';
            if (subPath === '/' || subPath === '') {
                targetPath = 'index.html';
            }
            else {
                targetPath = subPath.startsWith('/') ? subPath.slice(1) : subPath;
            }
            const filePath = node_path_1.default.join(global.lx.staticPath, targetPath);
            if (node_fs_1.default.existsSync(filePath) && node_fs_1.default.statSync(filePath).isFile()) {
                serveStatic(req, res, filePath);
                return;
            }
        }
        // [KAI 20261105 重放 1120] 手机 UA 自动进手机形态:形态入口的移动端访问 302 /music-phone/(iPad 不拦)
        const playerEntry = (playerPath === '/' || playerPath === '') ? '' : playerPath.replace(/\/+$/, '');
        const isEntryHit = pathname === '/' || pathname === '/index.html' || pathname === '/music/' || pathname === '/music/index.html' || pathname === playerEntry || pathname === playerEntry + '/' || pathname === playerEntry + '/index.html';
        if (isPlayerRequest && isEntryHit) {
            const ua = String(req.headers['user-agent'] || '');
            if (/Mobile|Android|iPhone/i.test(ua) && !/iPad/i.test(ua)) {
                res.writeHead(302, { 'Location': '/music-phone/' });
                res.end(); return;
            }
        }
        const isLegacyPlayerAsset = playerPath !== '/music' && (pathname.startsWith('/music/assets/') ||
            pathname.startsWith('/music/css/') ||
            pathname.startsWith('/music/js/') ||
            pathname.startsWith('/music/fonts/') ||
            pathname.startsWith('/music/img/') ||
            pathname === '/music/manifest.json' ||
            pathname === '/music/sw.js');
        if (isPlayerRequest || isLegacyPlayerAsset) {
            const activePrefix = isPlayerRequest ? playerPath : '/music';
            const normalizedPrefix = (activePrefix === '/' || activePrefix === '') ? '' : activePrefix.replace(/\/+$/, '');
            // 白名单：登录页、静态资源无需认证
            const isLoginPage = pathname === `${normalizedPrefix}/login` || pathname === `${normalizedPrefix}/login.html`;
            const isPublicAsset = pathname.startsWith(`${normalizedPrefix}/assets/`) ||
                pathname.startsWith(`${normalizedPrefix}/css/`) ||
                pathname.startsWith(`${normalizedPrefix}/js/`) ||
                pathname.startsWith(`${normalizedPrefix}/fonts/`) ||
                pathname.startsWith(`${normalizedPrefix}/img/`) ||
                pathname === `${normalizedPrefix}/manifest.json` ||
                pathname === `${normalizedPrefix}/sw.js` ||
                // [v3.31 2026-09-21] 双形态 phone 播放器资产白名单:开密码门后 /music-phone/assets 等
                // 不在旧 legacy 白名单内被 302 到 /login → phone web 全白屏;补齐(与前缀无关,路径固定)
                pathname.startsWith('/music-phone/assets/') ||
                pathname.startsWith('/music-phone/css/') ||
                pathname.startsWith('/music-phone/js/') ||
                pathname.startsWith('/music-phone/fonts/') ||
                pathname.startsWith('/music-phone/img/') ||
                pathname === '/music-phone/manifest.json' ||
                pathname === '/music-phone/sw.js' ||
                isLegacyPlayerAsset;
            // 认证检查
            if (!isLoginPage && !isPublicAsset && global.lx.config['player.enableAuth']) {
                if (!checkPlayerAuth(req)) {
                    res.writeHead(302, { 'Location': `${normalizedPrefix}/login` });
                    res.end();
                    return;
                }
            }
            // 规范化物理路径
            let targetPath = pathname;
            // 将请求路径中的前缀映射到真实的 /music 物理目录
            if (pathname === activePrefix && activePrefix !== '/') {
                res.writeHead(301, { 'Location': pathname + '/' });
                res.end();
                return;
            }
            // [PWA 适配] 动态生成播放器的 manifest.json，自动匹配当前 playerPath
            if (pathname === `${normalizedPrefix}/manifest.json` || (isLegacyPlayerAsset && pathname === '/music/manifest.json')) {
                const manifestFilePath = node_path_1.default.join(global.lx.staticPath, 'music', 'manifest.json');
                try {
                    const raw = node_fs_1.default.readFileSync(manifestFilePath, 'utf-8');
                    const manifest = JSON.parse(raw);
                    // 规范化当前播放器的 base URL（必须以 / 结尾）
                    const effectivePlayerBase = (playerPath === '/' || playerPath === '') ? '/' : `${playerPath.replace(/\/+$/, '')}/`;
                    manifest.start_url = effectivePlayerBase;
                    manifest.scope = effectivePlayerBase;
                    // 图标使用相对于当前有效根路径或者播放器物理路径的地址
                    if (Array.isArray(manifest.icons)) {
                        manifest.icons = manifest.icons.map((icon) => ({
                            ...icon,
                            src: icon.src ? (icon.src.startsWith('http') ? icon.src : `${effectivePlayerBase}${icon.src.replace(/^\.\//, '')}`) : icon.src
                        }));
                    }
                    res.writeHead(200, {
                        'Content-Type': 'application/manifest+json; charset=utf-8',
                        'Cache-Control': 'no-cache, no-store, must-revalidate',
                    });
                    res.end(JSON.stringify(manifest, null, 2));
                    return;
                }
                catch { }
            }
            // [KAI 20260927] 双形态手机版与 playerPath 解耦:phone 请求先剥自身前缀,不依赖 normalizedPrefix
            const isPhonePlayerPath = pathname === '/music-phone' || pathname.startsWith('/music-phone/');
            const subPath = isPhonePlayerPath ? (pathname.slice('/music-phone'.length) || '/') : pathname.slice(normalizedPrefix.length);
            if (!isPhonePlayerPath && (subPath === '/' || subPath === '')) {
                targetPath = 'music/index.html';
            }
            else if (isLoginPage) {
                targetPath = 'music/login.html';
            }
            else {
                // [优化] 如果根路径是播放器，且请求已经包含 /music/ 前缀，则不再重复叠加
                if (isPhonePlayerPath) {
                    // [KAI 20260919] 双形态手机版 web(/music-phone/):独立目录直serve,目录 URL 解析 index.html(修 404);
                    // 走播放器分支=与 HD 同享登录门(原先经通用兜底绕过了门)
                    targetPath = (subPath === '/' || subPath === '') ? 'music-phone/index.html' : 'music-phone' + subPath;
                }
                else if ((activePrefix === '/' || activePrefix === '') && subPath.startsWith('/music/')) {
                    targetPath = subPath.slice(1);
                }
                else {
                    targetPath = node_path_1.default.posix.join('music', subPath.startsWith('/') ? subPath.slice(1) : subPath);
                }
            }
            const filePath = node_path_1.default.join(global.lx.staticPath, targetPath);
            if (node_fs_1.default.existsSync(filePath) && node_fs_1.default.statSync(filePath).isFile()) {
                serveStatic(req, res, filePath);
                return;
            }
        }
        // [动态配置注入] 优先拦截 /js/config.js 请求，确保后端配置能注入到前端 window.CONFIG
        if (pathname === '/js/config.js') {
            // 从静态文件读取版本号和构建哈希
            const staticConfigPath = node_path_1.default.join(global.lx.staticPath, 'js', 'config.js');
            let version = 'v1.0.0';
            let buildHash = 'unknown';
            try {
                const content = node_fs_1.default.readFileSync(staticConfigPath, 'utf-8');
                const matchVersion = content.match(/version:\s*['"]([^'"]+)['"]/);
                if (matchVersion)
                    version = matchVersion[1];
                const matchHash = content.match(/buildHash:\s*['"]([^'"]+)['"]/);
                if (matchHash)
                    buildHash = matchHash[1];
            }
            catch { }
            // 构造前端配置 暴露给前端
            const frontendConfig = {
                version,
                buildHash,
                serverName: global.lx.config.serverName,
                disableTelemetry: global.lx.config.disableTelemetry || false,
                'proxy.enabled': global.lx.config['proxy.enabled'],
                'user.enablePath': global.lx.config['user.enablePath'],
                'user.enableRoot': global.lx.config['user.enableRoot'],
                'user.enablePublicRestriction': global.lx.config['user.enablePublicRestriction'] || false,
                'user.enablePublicNonAdminBrowserDownload': global.lx.config['user.enablePublicNonAdminBrowserDownload'] ?? true,
                'user.enablePublicNonAdminServerCache': global.lx.config['user.enablePublicNonAdminServerCache'] ?? false,
                'user.enableLoginCacheRestriction': global.lx.config['user.enableLoginCacheRestriction'] || false,
                'user.enableCacheSizeLimit': global.lx.config['user.enableCacheSizeLimit'] || false,
                'user.cacheSizeLimit': global.lx.config['user.cacheSizeLimit'] || 2000,
                maxSnapshotNum: global.lx.config.maxSnapshotNum,
                'list.addMusicLocationType': global.lx.config['list.addMusicLocationType'],
                'player.enableAuth': global.lx.config['player.enableAuth'] || false,
                port: global.lx.config.port,
                bindIP: global.lx.config.bindIP,
                'admin.path': global.lx.config['admin.path'] ?? '/admin',
                'player.path': global.lx.config['player.path'] ?? '/',
            };
            const configJs = `window.CONFIG = ${JSON.stringify(frontendConfig, null, 2)};`;
            res.writeHead(200, {
                'Content-Type': 'application/javascript; charset=utf-8',
                'Cache-Control': 'no-cache, no-store, must-revalidate',
            });
            res.end(configJs);
            return;
        }
        // [管理界面]
        const effectiveAdminPath = adminPath || '/';
        const isAdminPath = (pathname === effectiveAdminPath || pathname === effectiveAdminPath + '/' || pathname === effectiveAdminPath + '/index.html');
        if (isAdminPath) {
            const rootHtmlPath = node_path_1.default.join(global.lx.staticPath, 'index.html');
            if (node_fs_1.default.existsSync(rootHtmlPath)) {
                serveStatic(req, res, rootHtmlPath);
                return;
            }
        }
        // 注意：如果设置了 adminPath，则不允许通过 / 直接访问后台资源文件，除非它是公共资源
        if (!pathname.startsWith('/api/')) {
            const generalFilePath = node_path_1.default.join(global.lx.staticPath, pathname);
            // 禁止绕过 adminPath 直接访问后台 index.html
            if (pathname === '/' || pathname === '/index.html') {
                if (adminPath !== '' && playerPath !== '/') {
                    res.writeHead(404);
                    res.end('Not Found');
                    return;
                }
            }
            if (node_fs_1.default.existsSync(generalFilePath) && node_fs_1.default.statSync(generalFilePath).isFile()) {
                serveStatic(req, res, generalFilePath);
                return;
            }
        }
        // [Subsonic API]
        const subsonicEnable = global.lx.config['subsonic.enable'];
        const subsonicPath = normalizePath(global.lx.config['subsonic.path'] || '/rest');
        if (subsonicEnable && (pathname.startsWith(subsonicPath + '/') || pathname === subsonicPath)) {
            const { subsonicHandler } = require('./subsonic');
            return subsonicHandler.handleRequest(req, res, urlObj);
        }
        if (pathname.startsWith('/api/')) {
            if (pathname === '/api/login' && req.method === 'POST') {
                void readBody(req).then(body => {
                    try {
                        const { password } = JSON.parse(body);
                        if (password === global.lx.config['frontend.password']) {
                            log4js_1.loginLog.info(`Admin login success from ${ip}`);
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: true }));
                        }
                        else {
                            log4js_1.loginLog.warn(`Admin login failed from ${ip}`);
                            res.writeHead(401, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false }));
                        }
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end('Bad Request');
                    }
                });
                return;
            }
            // [新增] 获取服务器状态
            if (pathname === '/api/status' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                const totalMem = node_os_1.default.totalmem();
                const freeMem = node_os_1.default.freemem();
                // 重新实现更准确的 CPU 使用率计算（支持 Windows）
                const getSystemCpuUsage = () => {
                    const cpus = node_os_1.default.cpus();
                    let idle = 0;
                    let total = 0;
                    cpus.forEach(cpu => {
                        for (const type in cpu.times) {
                            total += cpu.times[type];
                        }
                        idle += cpu.times.idle;
                    });
                    const last = global.lx.lastCpuSample || { idle: 0, total: 0 };
                    const deltaIdle = idle - last.idle;
                    const deltaTotal = total - last.total;
                    global.lx.lastCpuSample = { idle, total };
                    if (deltaTotal === 0)
                        return '0.00';
                    return (100 * (1 - deltaIdle / deltaTotal)).toFixed(2);
                };
                const getProcessCpuUsage = () => {
                    const currentUsage = process.cpuUsage();
                    const currentTime = Date.now();
                    const last = global.lx.lastProcessSample || { cpu: process.cpuUsage(), time: Date.now() - 100 };
                    const deltaUsage = {
                        user: currentUsage.user - last.cpu.user,
                        system: currentUsage.system - last.cpu.system,
                    };
                    const deltaTime = (currentTime - last.time) * 1000; // microseconds
                    global.lx.lastProcessSample = { cpu: currentUsage, time: currentTime };
                    if (deltaTime === 0)
                        return '0.00';
                    return ((deltaUsage.user + deltaUsage.system) / deltaTime / node_os_1.default.cpus().length * 100).toFixed(2);
                };
                const status = {
                    users: global.lx.config.users.length,
                    devices: wss?.clients.size ?? 0,
                    uptime: process.uptime(),
                    memory: process.memoryUsage().rss,
                    totalMemory: totalMem,
                    freeMemory: freeMem,
                    systemMemoryUsage: ((totalMem - freeMem) / totalMem * 100).toFixed(2),
                    processMemoryUsage: (process.memoryUsage().rss / totalMem * 100).toFixed(2),
                    cpuUsage: getSystemCpuUsage(),
                    processCpuUsage: getProcessCpuUsage(),
                    osUptime: node_os_1.default.uptime(),
                    cpus: node_os_1.default.cpus().length,
                    cpuModel: node_os_1.default.cpus()[0]?.model || 'Unknown',
                    cpuSpeed: node_os_1.default.cpus()[0]?.speed || 0,
                    isWebDAVConfigured: !!(global.lx.config['webdav.url'] && global.lx.config['webdav.url'].trim() !== ''),
                };
                res.writeHead(200, {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'no-cache, no-store, must-revalidate',
                    'Pragma': 'no-cache',
                    'Expires': '0'
                });
                res.end(JSON.stringify(status));
                return;
            }
            if (pathname === '/api/users') {
                const auth = req.headers['x-frontend-auth'];
                const __isAdminAuth = auth === global.lx.config['frontend.password'];
                if (req.method !== 'POST' && !__isAdminAuth) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                if (req.method === 'GET') {
                    // 修改：返回包含密码及自定义目录配置的用户列表
                    // [v3.0 ⑧ 账号管理合并] user 对象扩展:公共库授权/云曲库配额/禁用/格式白名单/活跃/留痕(复用 public-library+cloudLibrary 数据拼装)
                    const pubLibCfg = publicLibrary.readConfig();
                    const cloudLibCfg = publicLibrary.readCloudConfig();
                    const users = global.lx.config.users.map((u, i) => {
                        let createdAt = 0;
                        try {
                            if (u.dataPath)
                                createdAt = Math.round(node_fs_1.default.statSync(u.dataPath).birthtimeMs || 0);
                        }
                        catch (_a) { /* 目录缺失=未知 */ }
                        return {
                            name: u.name,
                            avatar: u.avatar || '',
                            password: u.password,
                            enableCustomMusicDir: u.enableCustomMusicDir ?? false,
                            customMusicDir: u.customMusicDir || '',
                            allowOperateCustomMusicDir: u.allowOperateCustomMusicDir ?? false,
                            allowWriteCustomMusicDir: u.allowWriteCustomMusicDir ?? false,
                            role: i === 0 ? 'owner' : 'member', // 首个账号=主账号(显示派生,无权限语义)
                            // [1124 商业化] 后台视图带出套餐权益,便于管理端核对档位/端型/订单
                            plan: u.plan || 'free',
                            planExpireAt: u.planExpireAt || null,
                            entitlements: Array.isArray(u.entitlements) ? u.entitlements : [],
                            clientTypes: Array.isArray(u.clientTypes) ? u.clientTypes : [],
                            licenseKey: u.licenseKey || '',
                            orderRef: u.orderRef || '',
                            createdAt,
                            lastActiveAt: userLastActive.get(u.name) || 0,
                            publicLibGranted: (Array.isArray(pubLibCfg.authorizedUsers) ? pubLibCfg.authorizedUsers : []).includes(u.name),
                            cloudQuota: publicLibrary.quotaInfo(u.name),
                            cloudQuotaOverrideMB: (cloudLibCfg.userQuotaMB && Number(cloudLibCfg.userQuotaMB[u.name]) > 0) ? Number(cloudLibCfg.userQuotaMB[u.name]) : null,
                            cloudDefaultQuotaMB: cloudLibCfg.defaultQuotaMB || 10240,
                            cloudDisabled: publicLibrary.isCloudDisabled(u.name),
                            cloudFormats: publicLibrary.getUserFormats(u.name),
                            audit: publicLibrary.listUserAudit(u.name, 20),
                        };
                    });
                    if (global.lx.config['user.enablePublicFavorites']) {
                        users.unshift({ name: '_open', password: '', enableCustomMusicDir: false, customMusicDir: '', allowOperateCustomMusicDir: false, allowWriteCustomMusicDir: false });
                    }
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Cache-Control': 'no-cache, no-store, must-revalidate'
                    });
                    res.end(JSON.stringify(users));
                    return;
                }
                if (req.method === 'POST') {
                    const __invite = __isAdminAuth ? null : findValidInvite(auth);
                    if (!__isAdminAuth && !__invite) {
                        res.writeHead(401);
                        res.end('Unauthorized: 授权码无效或已使用');
                        return;
                    }
                    void readBody(req).then(body => {
                        try {
                            const { name, password } = JSON.parse(body);
                            if (!name || !password) {
                                res.writeHead(400);
                                res.end('Missing name or password');
                                return;
                            }
                            if (!/^[A-Za-z0-9_-]{2,20}$/.test(String(name).trim())) {
                                res.writeHead(400);
                                res.end('用户名需为 2-20 位字母/数字/下划线/中划线');
                                return;
                            }
                            if (global.lx.config.users.some(u => u.name === name)) {
                                res.writeHead(409);
                                res.end('User already exists');
                                return;
                            }
                            // [1124 防无限使用] 实例级账号总数上限;enforce.enabled 关闭时只判定不拦截
                            const licEnforce = (global.lx.config.license && global.lx.config.license.enforce) || {};
                            if (licEnforce.enabled) {
                                const uc = licenseEntitlement.limitCheck('maxUsers', (global.lx.config.users || []).length, licEnforce.maxUsers);
                                if (!uc.ok) {
                                    res.writeHead(403, { 'Content-Type': 'application/json' });
                                    res.end(JSON.stringify({ success: false, code: 'QUOTA_EXCEEDED', message: uc.message }));
                                    return;
                                }
                            }
                            // [1124 防无限使用] 注册频率节流;管理员直注册不参与;registerRate.enabled 关闭时不计数不拦截
                            if (!__isAdminAuth) {
                                const rr = registerRateHit(req, licEnforce.registerRate);
                                if (!rr.ok) {
                                    res.writeHead(429, { 'Content-Type': 'application/json' });
                                    res.end(JSON.stringify({ success: false, code: 'RATE_LIMITED', message: rr.message }));
                                    return;
                                }
                            }
                            // eslint-disable-next-line @typescript-eslint/no-var-requires
                            const { getUserDirname } = require('../user');
                            const dataPath = node_path_1.default.join(global.lx.userPath, getUserDirname(name));
                            checkAndCreateDir(dataPath);
                            // [1124 商业化] 授权码可携带权益(付费码);旧码/无字段回落 free;非法 plan 由判定层兜底
                            const codePlan = (__invite && licenseEntitlement.TIER_IDS.includes(__invite.plan)) ? __invite.plan : 'free';
                            const codeExpireAt = (__invite && Number(__invite.planExpireAt)) || null;
                            const codeEntitlements = (__invite && Array.isArray(__invite.entitlements)) ? __invite.entitlements.filter(f => typeof f === 'string' && licenseEntitlement.FEATURE_CODES.includes(f)).slice(0, 50) : [];
                            const codeClientTypes = (__invite && Array.isArray(__invite.clientTypes)) ? __invite.clientTypes.filter(x => licenseEntitlement.CLIENT_TYPES.includes(x)) : [];
                            const codeOrderRef = (__invite && String(__invite.orderRef || '')) || '';
                            global.lx.config.users.push({
                                name,
                                password,
                                dataPath,
                                plan: codePlan,
                                planExpireAt: codeExpireAt,
                                entitlements: codeEntitlements,
                                clientTypes: codeClientTypes,
                                licenseKey: '',
                                orderRef: codeOrderRef,
                            });
                            saveUsers();
                            if (__invite) {
                                __invite.uses = __invite.uses || [];
                                __invite.uses.push({ username: name, at: Date.now() });
                                saveInviteCodes();
                            }
                            res.writeHead(200);
                            res.end(JSON.stringify({ success: true }));
                        }
                        catch (e) {
                            res.writeHead(500);
                            res.end('Server Error');
                        }
                    });
                    return;
                }
                if (req.method === 'PUT') {
                    void readBody(req).then(body => {
                        try {
                            const { name, newName, password, enableCustomMusicDir, customMusicDir, allowOperateCustomMusicDir, allowWriteCustomMusicDir } = JSON.parse(body);
                            if (!name) {
                                res.writeHead(400);
                                res.end('Missing required fields');
                                return;
                            }
                            const userIdx = global.lx.config.users.findIndex(u => u.name === name);
                            if (userIdx === -1) {
                                res.writeHead(404);
                                res.end('User not found');
                                return;
                            }
                            const user = global.lx.config.users[userIdx];
                            const handleFinalUpdate = () => {
                                if (password)
                                    user.password = password;
                                if (enableCustomMusicDir !== undefined)
                                    user.enableCustomMusicDir = !!enableCustomMusicDir;
                                if (customMusicDir !== undefined)
                                    user.customMusicDir = String(customMusicDir).trim();
                                if (allowOperateCustomMusicDir !== undefined)
                                    user.allowOperateCustomMusicDir = !!allowOperateCustomMusicDir;
                                if (allowWriteCustomMusicDir !== undefined)
                                    user.allowWriteCustomMusicDir = !!allowWriteCustomMusicDir;
                                saveUsers();
                                res.writeHead(200);
                                res.end(JSON.stringify({ success: true }));
                            };
                            if (newName && newName !== name) {
                                if (global.lx.config.users.some(u => u.name === newName)) {
                                    res.writeHead(409);
                                    res.end('New username already exists');
                                    return;
                                }
                                console.log(`[RenameUser] Renaming ${name} to ${newName}...`);
                                // 1. 断开该用户的连接
                                if (wss) {
                                    for (const client of wss.clients) {
                                        if (client.userInfo?.name === name)
                                            client.close(constants_1.SYNC_CLOSE_CODE.normal);
                                    }
                                }
                                // 2. 释放内存中的用户空间 (清除缓存) 并锁定，防止重命名期间被重新初始化
                                (0, user_1.renameUserSpace)(name);
                                // 3. 稍作延迟等待 Socket 释放和可能的异步操作完成 (Windows 友好)
                                // 增加到 500ms 以确保稳定性
                                setTimeout(() => {
                                    try {
                                        // 4. 迁移物理数据
                                        (0, user_1.migrateUserData)(name, newName);
                                        // 5. 更新内存中的用户信息 (全局配置)
                                        user.name = newName;
                                        handleFinalUpdate();
                                    }
                                    catch (err) {
                                        console.error(`[RenameUser] Failed to migrate data: ${err.message}`);
                                        res.writeHead(500);
                                        res.end(err.message || 'Data Migration Failed');
                                    }
                                    finally {
                                        // 无论成功失败，都解除锁定
                                        (0, user_1.finishRenameUserSpace)(name);
                                    }
                                }, 500);
                            }
                            else {
                                handleFinalUpdate();
                            }
                        }
                        catch (e) {
                            console.error('[RenameUser] Error:', e);
                            res.writeHead(500);
                            res.end('Server Error');
                        }
                    });
                    return;
                }
                if (req.method === 'DELETE') {
                    void readBody(req).then(body => {
                        try {
                            // 修改：同时支持单个 name 和批量 names，以及 deleteData 参数
                            const { name, names, deleteData } = JSON.parse(body);
                            const targets = names || (name ? [name] : []);
                            if (targets.length === 0) {
                                res.writeHead(400);
                                res.end('Missing name or names');
                                return;
                            }
                            let deletedCount = 0;
                            const deletedUsers = [];
                            for (const targetName of targets) {
                                const idx = global.lx.config.users.findIndex(u => u.name === targetName);
                                if (idx !== -1) {
                                    const user = global.lx.config.users[idx];
                                    // 保存用户数据路径（如果需要删除）
                                    console.log(`[DeleteUser] deleteData: ${deleteData}, user.dataPath: ${user.dataPath}`);
                                    if (deleteData && user.dataPath) {
                                        deletedUsers.push({ name: targetName, dataPath: user.dataPath });
                                    }
                                    else {
                                        console.log(`[DeleteUser] Skipping data deletion for ${targetName}. deleteData=${deleteData}, hasDataPath=${!!user.dataPath}`);
                                    }
                                    // 断开该用户的连接
                                    if (wss) {
                                        for (const client of wss.clients) {
                                            if (client.userInfo?.name === targetName)
                                                client.close(constants_1.SYNC_CLOSE_CODE.normal);
                                        }
                                    }
                                    global.lx.config.users.splice(idx, 1);
                                    deletedCount++;
                                }
                            }
                            if (deletedCount > 0) {
                                saveUsers();
                                // 如果需要删除数据文件夹
                                if (deleteData && deletedUsers.length > 0) {
                                    console.log(`[DeleteUser] Processing ${deletedUsers.length} data folders deletion...`);
                                    for (const user of deletedUsers) {
                                        try {
                                            console.log(`[DeleteUser] Checking path: ${user.dataPath}`);
                                            if (node_fs_1.default.existsSync(user.dataPath)) {
                                                node_fs_1.default.rmSync(user.dataPath, { recursive: true, force: true });
                                                console.log(`Deleted user data folder: ${user.dataPath}`);
                                            }
                                            else {
                                                console.log(`[DeleteUser] Path not found: ${user.dataPath}`);
                                            }
                                        }
                                        catch (err) {
                                            console.error(`Failed to delete user data folder for ${user.name}:`, err);
                                            // 继续删除其他用户，不中断流程
                                        }
                                    }
                                }
                                else {
                                    console.log('[DeleteUser] No data folders to delete (or deleteData is false)');
                                }
                                res.writeHead(200);
                                res.end(JSON.stringify({ success: true, deletedCount }));
                            }
                            else {
                                res.writeHead(404);
                                res.end('User not found');
                            }
                        }
                        catch (e) {
                            res.writeHead(500);
                            res.end('Server Error');
                        }
                    });
                    return;
                }
            }
            if (pathname === '/api/data' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'];
                const isAdminAuth = auth === global.lx.config['frontend.password'];
                const userParam = urlObj.searchParams.get('user');
                if (!userParam) {
                    res.writeHead(400);
                    res.end('Missing user param');
                    return;
                }
                // 鉴权逻辑：管理员 或 公共用户 或 具名用户(需 Token)
                let verifiedUser = null;
                if (isAdminAuth) {
                    verifiedUser = userParam; // 管理员信任 userParam
                }
                else if (userParam === 'default' || userParam === '_open') {
                    verifiedUser = '_open';
                }
                else {
                    verifiedUser = (0, exports.verifyUserAuth)(req);
                    if (!verifiedUser || verifiedUser !== userParam) {
                        res.writeHead(403);
                        res.end('Forbidden: User mismatch or unauthorized');
                        return;
                    }
                }
                const userSpace = (0, user_1.getUserSpace)(verifiedUser);
                void userSpace.listManage.getListData().then(async (data) => {
                    let albums = [];
                    let artists = [];
                    try {
                        const userDirname = (0, user_1.getUserDirname)(verifiedUser);
                        const libraryPath = node_path_1.default.join(global.lx.userPath, userDirname, 'library');
                        const albumsPath = node_path_1.default.join(libraryPath, 'albums.json');
                        const artistsPath = node_path_1.default.join(libraryPath, 'artists.json');
                        if (await node_fs_1.default.promises.stat(albumsPath).then(() => true).catch(() => false)) {
                            albums = JSON.parse(await node_fs_1.default.promises.readFile(albumsPath, 'utf8'));
                        }
                        if (await node_fs_1.default.promises.stat(artistsPath).then(() => true).catch(() => false)) {
                            artists = JSON.parse(await node_fs_1.default.promises.readFile(artistsPath, 'utf8'));
                        }
                    }
                    catch (err) {
                        console.error(err);
                    }
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Cache-Control': 'no-cache, no-store, must-revalidate'
                    });
                    res.end(JSON.stringify({ ...data, albums, artists }));
                }).catch(err => {
                    res.writeHead(500);
                    res.end(err.message);
                });
                return;
            }
            // [新增] 后台:按用户统计歌单/专辑/歌手/歌曲数量 + 全站合计
            if (pathname === '/api/admin/users-stats' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end('Unauthorized');
                    return;
                }
                const readArr = async (uname, f) => {
                    const p = node_path_1.default.join(global.lx.userPath, (0, user_1.getUserDirname)(uname), 'library', f);
                    const exists = await node_fs_1.default.promises.stat(p).then(() => true).catch(() => false);
                    if (!exists) return [];
                    return JSON.parse(await node_fs_1.default.promises.readFile(p, 'utf8'));
                };
                const out = [];
                for (const name of (global.lx.config.users || []).map(u => u.name)) {
                    let playlists = 0, albums = 0, artists = 0, songs = 0;
                    let lists = [], albumsArr = [], artistsArr = [];
                    try {
                        const userSpace = (0, user_1.getUserSpace)(name);
                        const data = await userSpace.listManage.getListData();
                        lists = data.userList || [];
                        playlists = lists.length;
                        lists.forEach(l => { songs += (l.list || []).length; });
                        songs += (data.defaultList || []).length + (data.loveList || []).length;
                        albumsArr = await readArr(name, 'albums.json');
                        artistsArr = await readArr(name, 'artists.json');
                        albums = albumsArr.length;
                        artists = artistsArr.length;
                    } catch (e) {
                        console.error('[stats] 统计失败', name, e);
                    }
                    const pl = lists[0] && lists[0].list && lists[0].list[0];
                    const art = artistsArr[0];
                    const alb = albumsArr[0];
                    out.push({ name, playlists, albums, artists, songs, covers: { playlist: pl && pl.img || '', artist: art && art.img || '', album: alb && alb.img || '' } });
                }
                const total = out.reduce((a, x) => ({
                    playlists: a.playlists + x.playlists,
                    albums: a.albums + x.albums,
                    artists: a.artists + x.artists,
                    songs: a.songs + x.songs
                }), { playlists: 0, albums: 0, artists: 0, songs: 0 });
                res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
                res.end(JSON.stringify({ users: out, total }));
                return;
            }
            // [新增] 后台:管理员鉴权直读任意用户头像(后台 <img> 无法携带用户 token)
            if (pathname === '/api/admin/avatar' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'] || urlObj.searchParams.get('auth');
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end('Unauthorized');
                    return;
                }
                const name = urlObj.searchParams.get('user') || '';
                const file = avatarPathOf(name);
                if (!file || !node_fs_1.default.existsSync(file)) {
                    res.writeHead(404);
                    res.end('Not Found');
                    return;
                }
                const ext = node_path_1.default.extname(file).slice(1).toLowerCase();
                res.writeHead(200, { 'Content-Type': AVATAR_MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
                res.end(node_fs_1.default.readFileSync(file));
                return;
            }
            // 获取快照列表
            if (pathname === '/api/data/snapshots' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'];
                const isAdminAuth = auth === global.lx.config['frontend.password'];
                const userParam = urlObj.searchParams.get('user');
                if (!userParam) {
                    res.writeHead(400);
                    res.end('Missing user param');
                    return;
                }
                // 鉴权逻辑
                let verifiedUser = null;
                if (isAdminAuth) {
                    verifiedUser = userParam;
                }
                else if (userParam === 'default' || userParam === '_open') {
                    verifiedUser = '_open';
                }
                else {
                    verifiedUser = (0, exports.verifyUserAuth)(req);
                    if (!verifiedUser || verifiedUser !== userParam) {
                        res.writeHead(403);
                        res.end('Forbidden');
                        return;
                    }
                }
                const userSpace = (0, user_1.getUserSpace)(verifiedUser);
                try {
                    const list = await userSpace.listManage.getSnapshotList();
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Cache-Control': 'no-cache, no-store, must-revalidate'
                    });
                    res.end(JSON.stringify(list));
                }
                catch (err) {
                    res.writeHead(500);
                    res.end(err.message);
                }
                return;
            }
            // 下载快照数据
            if (pathname === '/api/data/snapshot' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'];
                const isAdminAuth = auth === global.lx.config['frontend.password'];
                const userParam = urlObj.searchParams.get('user');
                if (!userParam) {
                    res.writeHead(400);
                    res.end('Missing user param');
                    return;
                }
                let verifiedUser = null;
                if (isAdminAuth) {
                    verifiedUser = userParam;
                }
                else if (userParam === 'default' || userParam === '_open') {
                    verifiedUser = '_open';
                }
                else {
                    verifiedUser = (0, exports.verifyUserAuth)(req);
                    if (!verifiedUser || verifiedUser !== userParam) {
                        res.writeHead(403);
                        res.end('Forbidden');
                        return;
                    }
                }
                const userSpace = (0, user_1.getUserSpace)(verifiedUser);
                const id = urlObj.searchParams.get('id');
                if (!id) {
                    res.writeHead(400);
                    res.end('Missing id');
                    return;
                }
                try {
                    const data = await userSpace.listManage.getSnapshot(id);
                    if (!data) {
                        res.writeHead(404);
                        res.end('Not Found');
                        return;
                    }
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Cache-Control': 'no-cache, no-store, must-revalidate'
                    });
                    res.end(JSON.stringify(data));
                }
                catch (err) {
                    res.writeHead(500);
                    res.end(err.message);
                }
                return;
            }
            // 恢复快照
            if (pathname === '/api/data/restore-snapshot' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                const isAdminAuth = auth === global.lx.config['frontend.password'];
                const userParam = urlObj.searchParams.get('user');
                if (!userParam) {
                    res.writeHead(400);
                    res.end('Missing user param');
                    return;
                }
                let verifiedUser = null;
                if (isAdminAuth) {
                    verifiedUser = userParam;
                }
                else if (userParam === 'default' || userParam === '_open') {
                    verifiedUser = '_open';
                }
                else {
                    verifiedUser = (0, exports.verifyUserAuth)(req);
                    if (!verifiedUser || verifiedUser !== userParam) {
                        res.writeHead(403);
                        res.end('Forbidden');
                        return;
                    }
                }
                const userSpace = (0, user_1.getUserSpace)(verifiedUser);
                try {
                    const body = await readBody(req);
                    const { id } = JSON.parse(body);
                    if (!id)
                        throw new Error('Missing id');
                    await userSpace.listManage.restoreSnapshot(id);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true }));
                }
                catch (err) {
                    res.writeHead(500);
                    res.end(err.message);
                }
                return;
            }
            // [新增] Batch Remove Songs from List (User Auth)
            if (pathname === '/api/music/user/list/remove' && req.method === 'POST') {
                const username = (0, exports.verifyUserAuth)(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '需要用户认证' }));
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { listId, songIds } = JSON.parse(body);
                        if (!listId || !Array.isArray(songIds)) {
                            res.writeHead(400);
                            res.end('参数错误:需要listId和songIds数组');
                            return;
                        }
                        console.log(`[UserAPI] 批量删除请求: 用户=${username}, 列表=${listId}, 删除歌曲数=${songIds.length}`);
                        console.log(`[UserAPI] 待删除歌曲ID:`, songIds);
                        const userSpace = (0, user_1.getUserSpace)(username);
                        // Get list before deletion
                        const listBefore = await userSpace.listManage.listDataManage.getListMusics(listId);
                        console.log(`[UserAPI] 删除前列表歌曲数: ${listBefore.length}`);
                        // Remove songs from the list
                        const affectedLists = await userSpace.listManage.listDataManage.listMusicRemove(listId, songIds);
                        console.log(`[UserAPI] 受影响的列表:`, affectedLists);
                        // Get list after deletion  
                        const listAfter = await userSpace.listManage.listDataManage.getListMusics(listId);
                        console.log(`[UserAPI] 删除后列表歌曲数: ${listAfter.length}`);
                        // Create new snapshot to persist changes
                        const newSnapshotKey = await userSpace.listManage.createSnapshot();
                        console.log(`[UserAPI] 批量删除成功,已创建新快照: ${newSnapshotKey}`);
                        res.writeHead(200);
                        res.end('删除成功');
                    }
                    catch (err) {
                        console.error('[UserAPI] 批量删除失败:', err);
                        res.writeHead(500);
                        res.end(err.message || '删除失败');
                    }
                });
                return;
            }
            // [新增] Batch Add Songs to List (User Auth)
            if (pathname === '/api/music/user/list/add' && req.method === 'POST') {
                const username = (0, exports.verifyUserAuth)(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '需要用户认证' }));
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { listId, musicInfos, location } = JSON.parse(body);
                        if (!listId || !Array.isArray(musicInfos)) {
                            res.writeHead(400);
                            res.end('参数错误:需要listId和musicInfos数组');
                            return;
                        }
                        console.log(`[UserAPI] 批量添加请求: 用户=${username}, 列表=${listId}, 添加歌曲数=${musicInfos.length}`);
                        const userSpace = (0, user_1.getUserSpace)(username);
                        // Add songs to the list
                        const addMusicLocationType = location === 'top' || location === 'bottom'
                            ? location
                            : (0, user_1.getUserConfig)(username)['list.addMusicLocationType'];
                        await userSpace.listManage.listDataManage.listMusicAdd(listId, musicInfos, addMusicLocationType);
                        // Create new snapshot to persist changes
                        const newSnapshotKey = await userSpace.listManage.createSnapshot();
                        console.log(`[UserAPI] 批量添加成功,已创建新快照: ${newSnapshotKey}`);
                        res.writeHead(200);
                        res.end('添加成功');
                    }
                    catch (err) {
                        console.error('[UserAPI] 批量添加失败:', err);
                        res.writeHead(500);
                        res.end(err.message || '添加失败');
                    }
                });
                return;
            }
            // [新增] 删除快照 API
            if (pathname === '/api/data/delete-snapshot' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                const isAdminAuth = auth === global.lx.config['frontend.password'];
                const userParam = urlObj.searchParams.get('user');
                if (!userParam) {
                    res.writeHead(400);
                    res.end('Missing user param');
                    return;
                }
                let verifiedUser = null;
                if (isAdminAuth) {
                    verifiedUser = userParam;
                }
                else if (userParam === 'default' || userParam === '_open') {
                    verifiedUser = '_open';
                }
                else {
                    verifiedUser = (0, exports.verifyUserAuth)(req);
                    if (!verifiedUser || verifiedUser !== userParam) {
                        res.writeHead(403);
                        res.end('Forbidden');
                        return;
                    }
                }
                const userSpace = (0, user_1.getUserSpace)(verifiedUser);
                try {
                    const body = await readBody(req);
                    const { id } = JSON.parse(body);
                    if (!id)
                        throw new Error('Missing id');
                    // 调用刚刚在 ListManage 中添加的方法
                    await userSpace.listManage.removeSnapshot(id);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true }));
                }
                catch (err) {
                    res.writeHead(500);
                    res.end(err.message);
                }
                return;
            }
            // [新增] 上传快照 API
            if (pathname === '/api/data/upload-snapshot' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                const isAdminAuth = auth === global.lx.config['frontend.password'];
                const userParam = urlObj.searchParams.get('user');
                const time = parseInt(urlObj.searchParams.get('time') || '0');
                const filename = urlObj.searchParams.get('filename');
                if (!userParam) {
                    res.writeHead(400);
                    res.end('Missing user param');
                    return;
                }
                let verifiedUser = null;
                if (isAdminAuth) {
                    verifiedUser = userParam;
                }
                else if (userParam === 'default' || userParam === '_open') {
                    verifiedUser = '_open';
                }
                else {
                    verifiedUser = (0, exports.verifyUserAuth)(req);
                    if (!verifiedUser || verifiedUser !== userParam) {
                        res.writeHead(403);
                        res.end('Forbidden');
                        return;
                    }
                }
                if (!filename) {
                    res.writeHead(400);
                    res.end('Missing filename param');
                    return;
                }
                const userSpace = (0, user_1.getUserSpace)(verifiedUser);
                // [1124 防无限使用] 快照数按档位校验;enforce 关闭时只判定不拦截
                const licEnforceS = (global.lx.config.license && global.lx.config.license.enforce) || {};
                const snapUser = (global.lx.config.users || []).find(u => u.name === verifiedUser) || null;
                const snapEnt = licenseEntitlement.resolveEntitlement(snapUser, global.lx.config);
                let snapCount = 0;
                try { const snapList = await userSpace.listManage.getSnapshotList(); snapCount = Array.isArray(snapList) ? snapList.length : 0; } catch (e) { snapCount = 0; }
                const snapCheck = licenseEntitlement.quotaCheck(snapEnt, 'snapshotNum', snapCount);
                if (licEnforceS.enabled && !snapCheck.ok) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, code: 'QUOTA_EXCEEDED', message: snapCheck.message }));
                    return;
                }
                try {
                    const body = await readBody(req);
                    let finalData = body;
                    // [核心兼容性修复] 检测是否为落雪音乐离线备份格式 (playList_v2)
                    try {
                        const jsonData = JSON.parse(body);
                        if (jsonData && jsonData.type === 'playList_v2' && Array.isArray(jsonData.data)) {
                            log4js_1.startupLog.info(`[Snapshot] Detected LX Music backup format for user ${verifiedUser}, converting back to internal format...`);
                            // 寻找默认列表
                            const defaultList = jsonData.data.find((l) => l.id === 'default')?.list || [];
                            // 寻找收藏列表
                            const loveList = jsonData.data.find((l) => l.id === 'love')?.list || [];
                            // 其他所有列表均作为用户列表
                            const userList = jsonData.data.filter((l) => l.id !== 'default' && l.id !== 'love');
                            // 拼装为服务器内部快照格式
                            const internalFormat = {
                                defaultList,
                                loveList,
                                userList
                            };
                            // 压缩为单行 JSON 以节省磁盘空间并保持与原生快照一致的大小
                            finalData = JSON.stringify(internalFormat);
                            log4js_1.startupLog.info(`[Snapshot] Conversion complete for user ${verifiedUser}.`);
                        }
                    }
                    catch (parseErr) {
                        // 解析失败说明不是标准的 JSON 格式或已经是原始快照，保持原样即可
                    }
                    // 处理文件名：如果以 snapshot_ 开头，则去掉（因为 saveSnapshotWithTime 会自动加）
                    // 如果不以 snapshot_ 开头，则保持原样（saveSnapshotWithTime 会自动加 snapshot_ 前缀）
                    let name = filename;
                    if (name.startsWith('snapshot_')) {
                        name = name.substring(9);
                    }
                    // 调用 ListManage 中的 saveSnapshotWithTime 方法
                    await userSpace.listManage.saveSnapshotWithTime(name, finalData, time);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true }));
                }
                catch (err) {
                    res.writeHead(500);
                    res.end(err.message);
                }
                return;
            }
            // [新增] User Login Verification
            if (pathname === '/api/user/verify' && req.method === 'POST') {
                void readBody(req).then(body => {
                    try {
                        const { username, password } = JSON.parse(body);
                        if (!username || !password) {
                            res.writeHead(400);
                            res.end('Missing username or password');
                            return;
                        }
                        const user = global.lx.config.users.find(u => u.name === username);
                        const ok = !!user && (user.password.startsWith('$2') ? require('bcryptjs').compareSync(password, user.password) : user.password === password); // [P1 安全债]bcrypt 校验,旧明文兑底
                        if (ok) {
                            log4js_1.loginLog.info(`User login success: ${username} from ${ip}`);
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: true }));
                        }
                        else {
                            log4js_1.loginLog.warn(`User login failed: ${username} from ${ip}`);
                            res.writeHead(401, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: 'Invalid credentials' }));
                        }
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end('Bad Request');
                    }
                });
                return;
            }
            // [新增] 用户登录 - 颁发 Token（替代明文密码传输）
            if (pathname === '/api/user/login' && req.method === 'POST') {
                void readBody(req).then(body => {
                    try {
                        const { username, password, clientType } = JSON.parse(body);
                        if (!username || !password) {
                            res.writeHead(400, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: 'Missing username or password' }));
                            return;
                        }
                        // [1125 会话] 端型规范化;客户端未传时留 undefined(历史兼容,归并同账号未标注会话)
                        const sessType = licenseEntitlement.CLIENT_TYPES.includes(clientType) ? clientType : undefined;
                        const user = global.lx.config.users.find((u) => u.name === username);
                        const ok = !!user && (user.password.startsWith('$2') ? require('bcryptjs').compareSync(password, user.password) : user.password === password); // [P1 安全债]bcrypt 校验,旧明文兑底
                        if (ok) {
                            // [1124 校验层] 吊销名单离线比对:命中拒签 token;名单为空不影响存量
                            if (licenseGuard.isRevoked(loadRevoked(), { username, licenseKey: user.licenseKey || '' })) {
                                log4js_1.loginLog.warn(`Revoked account denied: ${username} from ${ip}`);
                                res.writeHead(403, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: false, message: '账号已被吊销，请联系管理员' }));
                                return;
                            }
                            // [1125 会话] 并发踢旧:同账号同端型同时在线仅 1 台,新登录踢掉旧短期会话;
                            // 持久 API Token(persistentTokens)不受影响。两端型都明确且不同则保留;任一端型未标注按同型归并(待前端上报端型后严格细分)。
                            let evicted = 0;
                            for (const [tk, sess] of userSessions) {
                                if (sess.username !== username) continue;
                                const oldType = sess.clientType;
                                // [1202 修] 只有两端型都明确且相同才互踢;任一端未标注一律保留,避免刷新/多端登录互相误杀
                                if (sessType && oldType && oldType === sessType) {
                                    userSessions.delete(tk);
                                    evicted += 1;
                                }
                            }
                            const token = generateSessionId();
                            // [1125 授权来源] 用户条目持持久 licenseKey=持久授权;否则为账号会话派生的临时授权(下线收回,不替代持久设备授权)。
                            const persistentAuth = !!(user && user.licenseKey);
                            userSessions.set(token, { username, createdAt: Date.now(), clientType: sessType, persistent: persistentAuth });
                            persistSessions();
                            if (evicted > 0) log4js_1.loginLog.info(`User ${username} kicked ${evicted} old session(s) on ${sessType || 'unknown-type'} from ${ip}`);
                            log4js_1.loginLog.info(`User token issued: ${username} from ${ip}`);
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: true, token, username, avatar: avatarUrlOf(username) }));
                        }
                        else {
                            log4js_1.loginLog.warn(`User login failed: ${username} from ${ip}`);
                            res.writeHead(401, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: 'Invalid credentials' }));
                        }
                    }
                    catch (e) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Bad Request' }));
                    }
                });
                return;
            }
            // [新增] 用户登出 - 注销 Token
            if (pathname === '/api/user/logout' && req.method === 'POST') {
                const token = req.headers['x-user-token'];
                if (token) {
                    userSessions.delete(token);
                    persistSessions();
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true }));
                return;
            }
            // ---- 用户头像:读取当前登录用户头像 ----
            if (pathname === '/api/user/avatar' && req.method === 'GET') {
                const __urlToken = urlObj.searchParams.get('token');
                if (__urlToken && !req.headers['x-user-token']) { req.headers['x-user-token'] = __urlToken; }
                const username = (0, exports.verifyUserAuth)(req);
                if (!username) { res.writeHead(401); res.end('Unauthorized'); return; }
                const file = avatarPathOf(username);
                if (!file || !node_fs_1.default.existsSync(file)) { res.writeHead(404); res.end('Not Found'); return; }
                const ext = node_path_1.default.extname(file).slice(1).toLowerCase();
                res.writeHead(200, { 'Content-Type': AVATAR_MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
                try { res.end(node_fs_1.default.readFileSync(file)); }
                catch { res.writeHead(500); res.end('read error'); }
                return;
            }
            // ---- 用户头像:上传/更换(JSON base64 dataURL) ----
            if (pathname === '/api/user/avatar' && req.method === 'POST') {
                const username = (0, exports.verifyUserAuth)(req);
                if (!username) { res.writeHead(401); res.end('Unauthorized'); return; }
                void readBody(req).then(async (body) => {
                    try {
                        const { avatar } = JSON.parse(body || '{}');
                        const m = /^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i.exec(String(avatar || ''));
                        if (!m) throw new Error('头像格式不支持（仅 PNG/JPEG/WebP/GIF）');
                        const extRaw = m[1].toLowerCase();
                        const ext = extRaw === 'jpg' ? 'jpeg' : extRaw;
                        const buf = Buffer.from(m[2], 'base64');
                        if (!buf.length) throw new Error('头像内容为空');
                        if (buf.length > AVATAR_MAX_BYTES) throw new Error('头像不能超过 1 MB');
                        const user = global.lx.config.users.find(u => u.name === username);
                        if (!user) throw new Error('账号不存在');
                        const dir = avatarDir();
                        if (!node_fs_1.default.existsSync(dir)) node_fs_1.default.mkdirSync(dir, { recursive: true });
                        if (user.avatar) {
                            const old = node_path_1.default.join(dir, user.avatar);
                            try { if (node_fs_1.default.existsSync(old)) node_fs_1.default.unlinkSync(old); } catch { /* 旁路清理 */ }
                        }
                        const filename = avatarSafeName(username, ext);
                        node_fs_1.default.writeFileSync(node_path_1.default.join(dir, filename), buf);
                        user.avatar = filename;
                        saveUsers();
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, avatarUrl: '/api/user/avatar?t=' + Date.now() }));
                    } catch (e) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            // ---- 用户头像:移除 ----
            if (pathname === '/api/user/avatar' && req.method === 'DELETE') {
                const username = (0, exports.verifyUserAuth)(req);
                if (!username) { res.writeHead(401); res.end('Unauthorized'); return; }
                const user = global.lx.config.users.find(u => u.name === username);
                if (user && user.avatar) {
                    const old = node_path_1.default.join(avatarDir(), user.avatar);
                    try { if (node_fs_1.default.existsSync(old)) node_fs_1.default.unlinkSync(old); } catch { /* 旁路清理 */ }
                    delete user.avatar;
                    saveUsers();
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true }));
                return;
            }
            // [新增] Token 有效性检查
            if (pathname === '/api/user/auth/verify' && req.method === 'GET') {
                const username = (0, exports.verifyUserAuth)(req);
                const valid = !!username;
                let enableCustomMusicDir = false;
                let allowOperateCustomMusicDir = false;
                if (username) {
                    const user = global.lx.config.users.find(u => u.name === username);
                    // 全局总开关 user.enableCustomMusicDir 必须为 true，才读取用户自身配置
                    const globalSwitch = !!global.lx.config['user.enableCustomMusicDir'];
                    if (user && globalSwitch) {
                        enableCustomMusicDir = !!user.enableCustomMusicDir;
                        allowOperateCustomMusicDir = !!user.allowOperateCustomMusicDir;
                    }
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ valid, username: username || null, enableCustomMusicDir, allowOperateCustomMusicDir, avatar: avatarUrlOf(username) }));
                return;
            }
            // [新增] Get User List (User Auth)
            // [新增] Get User List (User Auth)
            // [KAI 1121] update.json 更新通道恢复
            if (pathname === '/downloads/update.json' && req.method === 'GET') {
                try {
                    const data = await node_fs_1.default.promises.readFile('/mnt/sda1/Web/downloads/update.json', 'utf8');
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
                    res.end(data);
                } catch (e) {
                    res.writeHead(404, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'update.json not found' }));
                }
                return;
            }
            if (pathname === '/api/user/list' && req.method === 'GET') {
                const targetUserParam = urlObj.searchParams.get('user');
                const reqUsername = req.headers['x-user-name'] || targetUserParam || '';
                const auth = req.headers['x-frontend-auth'];
                const isAdmin = !!(auth && auth === global.lx.config['frontend.password']);
                let username = null;
                const canAccessOpen = global.lx.config['user.enablePublicFavorites'] && (global.lx.config['user.enablePublicNonAdminAccess'] || isAdmin || !!(0, exports.verifyUserAuth)(req));
                if (targetUserParam === '_open' || reqUsername === '_open' || (!reqUsername && !(0, exports.verifyUserAuth)(req))) {
                    if (canAccessOpen) {
                        username = '_open';
                    }
                }
                if (!username) {
                    username = (0, exports.verifyUserAuth)(req);
                }
                // [KAI 1121 越权修复] 无认证 fallback 已删
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                const userSpace = (0, user_1.getUserSpace)(username);
                void userSpace.listManage.getListData().then(data => {
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Cache-Control': 'no-cache, no-store, must-revalidate'
                    });
                    res.end(JSON.stringify(data));
                }).catch(err => {
                    res.writeHead(500);
                    res.end(err.message);
                });
                return;
            }
            // [新增] Update User List (User Auth) - Full Restore/Overwrite
            if (pathname === '/api/user/list' && req.method === 'POST') {
                const targetUserParam = urlObj.searchParams.get('user');
                const reqUsername = req.headers['x-user-name'] || targetUserParam || '';
                const auth = req.headers['x-frontend-auth'];
                const isAdmin = !!(auth && auth === global.lx.config['frontend.password']);
                let username = null;
                const canAccessOpen = global.lx.config['user.enablePublicFavorites'] && (global.lx.config['user.enablePublicNonAdminAccess'] || isAdmin || !!(0, exports.verifyUserAuth)(req));
                if (targetUserParam === '_open' || reqUsername === '_open' || (!reqUsername && !(0, exports.verifyUserAuth)(req))) {
                    if (!canAccessOpen) {
                        res.writeHead(403, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, error: '权限不足：未开启公开访问。' }));
                        return;
                    }
                    if (auth !== global.lx.config['frontend.password']) {
                        res.writeHead(403, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, error: '权限不足：公共歌单修改受限，请先验证管理员身份。' }));
                        return;
                    }
                    username = '_open';
                }
                if (!username) {
                    username = (0, exports.verifyUserAuth)(req);
                }
                if (!username && reqUsername && reqUsername !== '_open') {
                    username = reqUsername;
                }
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const listData = JSON.parse(body);
                        const userSpace = (0, user_1.getUserSpace)(username);
                        // Restore ensures consistency with the provided snapshot
                        await userSpace.listManage.listDataManage.restore(listData);
                        // Create a snapshot after update
                        await userSpace.listManage.createSnapshot();
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (err) {
                        res.writeHead(500);
                        res.end(err.message);
                    }
                });
                return;
            }
            // [新增] 用户 Library API — 收藏歌手 & 收藏专辑
            const getLibUsername = (req) => {
                const url = new URL(req.url || '', 'http://localhost');
                const userParam = url.searchParams.get('user') || '';
                const reqUsername = req.headers['x-user-name'] || userParam;
                const auth = req.headers['x-frontend-auth'];
                const isAdmin = !!(auth && auth === global.lx.config['frontend.password']);
                const canAccessOpen = global.lx.config['user.enablePublicFavorites'] && (global.lx.config['user.enablePublicNonAdminAccess'] || isAdmin || !!(0, exports.verifyUserAuth)(req));
                if ((reqUsername === '_open' || userParam === '_open' || (!reqUsername && !(0, exports.verifyUserAuth)(req))) && canAccessOpen) {
                    return '_open';
                }
                let username = (0, exports.verifyUserAuth)(req);
                if (!username && reqUsername && reqUsername !== '_open') {
                    username = reqUsername;
                }
                return username || '_open';
            };
            // GET /api/user/library/artists  — 读取收藏歌手列表
            if (pathname === '/api/user/library/artists' && req.method === 'GET') {
                const username = getLibUsername(req);
                if (!username) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                const userDirname = (0, user_1.getUserDirname)(username);
                const libDir = node_path_1.default.join(global.lx.userPath, userDirname, 'library');
                if (!node_fs_1.default.existsSync(libDir))
                    node_fs_1.default.mkdirSync(libDir, { recursive: true });
                const filePath = node_path_1.default.join(libDir, 'artists.json');
                try {
                    if (!node_fs_1.default.existsSync(filePath)) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end('[]');
                        return;
                    }
                    const data = node_fs_1.default.readFileSync(filePath, 'utf-8');
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(data);
                }
                catch (e) {
                    res.writeHead(500);
                    res.end(e.message);
                }
                return;
            }
            // POST /api/user/library/artists  — 完整覆盖写入收藏歌手列表
            if (pathname === '/api/user/library/artists' && req.method === 'POST') {
                const username = getLibUsername(req);
                if (!username) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const parsed = JSON.parse(body);
                        if (!Array.isArray(parsed))
                            throw new Error('Expected an array');
                        const userDirname = (0, user_1.getUserDirname)(username);
                        const libDir = node_path_1.default.join(global.lx.userPath, userDirname, 'library');
                        if (!node_fs_1.default.existsSync(libDir))
                            node_fs_1.default.mkdirSync(libDir, { recursive: true });
                        node_fs_1.default.writeFileSync(node_path_1.default.join(libDir, 'artists.json'), JSON.stringify(parsed, null, 2), 'utf-8');
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end(e.message);
                    }
                });
                return;
            }
            // GET /api/user/library/albums  — 读取收藏专辑列表
            if (pathname === '/api/user/library/albums' && req.method === 'GET') {
                const username = getLibUsername(req);
                if (!username) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                const userDirname = (0, user_1.getUserDirname)(username);
                const libDir = node_path_1.default.join(global.lx.userPath, userDirname, 'library');
                if (!node_fs_1.default.existsSync(libDir))
                    node_fs_1.default.mkdirSync(libDir, { recursive: true });
                const filePath = node_path_1.default.join(libDir, 'albums.json');
                try {
                    if (!node_fs_1.default.existsSync(filePath)) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end('[]');
                        return;
                    }
                    const data = node_fs_1.default.readFileSync(filePath, 'utf-8');
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(data);
                }
                catch (e) {
                    res.writeHead(500);
                    res.end(e.message);
                }
                return;
            }
            // POST /api/user/library/albums  — 完整覆盖写入收藏专辑列表
            if (pathname === '/api/user/library/albums' && req.method === 'POST') {
                const username = getLibUsername(req);
                if (!username) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const parsed = JSON.parse(body);
                        if (!Array.isArray(parsed))
                            throw new Error('Expected an array');
                        const userDirname = (0, user_1.getUserDirname)(username);
                        const libDir = node_path_1.default.join(global.lx.userPath, userDirname, 'library');
                        if (!node_fs_1.default.existsSync(libDir))
                            node_fs_1.default.mkdirSync(libDir, { recursive: true });
                        node_fs_1.default.writeFileSync(node_path_1.default.join(libDir, 'albums.json'), JSON.stringify(parsed, null, 2), 'utf-8');
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end(e.message);
                    }
                });
                return;
            }
            // [新增] Get User Settings (User Auth)
            if (pathname === '/api/user/settings' && req.method === 'GET') {
                const reqUsername = req.headers['x-user-name'];
                const isPublic = !reqUsername || reqUsername === 'default';
                let resolvedUsername = null;
                if (isPublic && global.lx.config['user.enablePublicRestriction']) {
                    resolvedUsername = '_open'; // 公开受限用户允许访问 _open 空间
                }
                else {
                    resolvedUsername = (0, exports.verifyUserAuth)(req);
                    if (!resolvedUsername) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                }
                const userSpace = (0, user_1.getUserSpace)(resolvedUsername);
                const settingsPath = node_path_1.default.join(userSpace.dataManage.userDir, constants_1.File.userSettingsJSON);
                if (node_fs_1.default.existsSync(settingsPath)) {
                    const settingsData = node_fs_1.default.readFileSync(settingsPath, 'utf8');
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(settingsData);
                }
                else {
                    // Return empty object instead of 404 to avoid console error on fresh installs
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end('{}');
                }
                return;
            }
            // [新增] Update User Settings (User Auth)
            if (pathname === '/api/user/settings' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'];
                const isPublic = !reqUsername || reqUsername === 'default';
                let resolvedUsername = null;
                if (isPublic) {
                    // 公开用户：若开启了限制，需要管理员密码
                    if (global.lx.config['user.enablePublicRestriction']) {
                        const auth = req.headers['x-frontend-auth'];
                        if (auth !== global.lx.config['frontend.password']) {
                            res.writeHead(403, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, error: '权限不足：公共用户保存设置受限，请先验证管理员身份。' }));
                            return;
                        }
                    }
                    resolvedUsername = '_open';
                }
                else {
                    resolvedUsername = (0, exports.verifyUserAuth)(req);
                    if (!resolvedUsername) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                }
                void readBody(req).then(body => {
                    try {
                        const userSpace = (0, user_1.getUserSpace)(resolvedUsername);
                        const settingsPath = node_path_1.default.join(userSpace.dataManage.userDir, constants_1.File.userSettingsJSON);
                        let settings = JSON.parse(body);
                        // [核心逻辑] 如果是受限的公开用户，仅允许保存特定的 3 项设置
                        if (resolvedUsername === '_open' && global.lx.config['user.enablePublicRestriction']) {
                            const restrictedSettings = {};
                            const allowedKeys = ['enableServerCache', 'enableServerLyricCache', 'serverCacheLocation', 'serverCacheNamingPattern', 'downloadConcurrency', 'enableRemaster', 'preferredQuality', 'enableOnlyDownloadMode', 'enablePublicSources', 'embedLyricToFile', 'preferServerCache', 'cacheMode'];
                            allowedKeys.forEach(key => {
                                if (settings[key] !== undefined)
                                    restrictedSettings[key] = settings[key];
                            });
                            settings = restrictedSettings;
                        }
                        node_fs_1.default.writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
                        try { fileCache.invalidateUserBoolSettings(resolvedUsername); } catch (e) { }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (err) {
                        res.writeHead(400);
                        res.end('Invalid JSON data');
                    }
                });
                return;
            }
            // [新增] 第三方媒体库配置同步备份 /api/user/providers
            if (pathname === '/api/user/providers' && req.method === 'GET') {
                const resolvedUsername = (0, exports.verifyUserAuth)(req);
                if (!resolvedUsername) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                const userDirname = (0, user_1.getUserDirname)(resolvedUsername);
                const filePath = node_path_1.default.join(global.lx.userPath, userDirname, 'providers.json');
                try {
                    if (!node_fs_1.default.existsSync(filePath)) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end('[]');
                        return;
                    }
                    const data = node_fs_1.default.readFileSync(filePath, 'utf8');
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(data);
                }
                catch (e) {
                    res.writeHead(500);
                    res.end(e.message);
                }
                return;
            }
            if (pathname === '/api/user/providers' && req.method === 'POST') {
                const resolvedUsername = (0, exports.verifyUserAuth)(req);
                if (!resolvedUsername) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const parsed = JSON.parse(body);
                        if (!Array.isArray(parsed))
                            throw new Error('Expected an array');
                        // [1124 防无限使用] 媒体库连接数按档位校验;enforce 关闭时不拦截
                        const licEnforceP = (global.lx.config.license && global.lx.config.license.enforce) || {};
                        const parsedUser = (global.lx.config.users || []).find(u => u.name === resolvedUsername) || null;
                        const parsedEnt = licenseEntitlement.resolveEntitlement(parsedUser, global.lx.config);
                        const connLimit = licenseEntitlement.quotaCheck(parsedEnt, 'libraryConnections', parsed.length);
                        if (licEnforceP.enabled && !connLimit.ok) {
                            res.writeHead(403, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, code: 'QUOTA_EXCEEDED', message: connLimit.message }));
                            return;
                        }
                        const userDirname = (0, user_1.getUserDirname)(resolvedUsername);
                        const dir = node_path_1.default.join(global.lx.userPath, userDirname);
                        if (!node_fs_1.default.existsSync(dir))
                            node_fs_1.default.mkdirSync(dir, { recursive: true });
                        node_fs_1.default.writeFileSync(node_path_1.default.join(dir, 'providers.json'), JSON.stringify(parsed, null, 2), 'utf-8');
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end(e.message);
                    }
                });
                return;
            }
            // [核心路由记录] Token 管理相关 API
            // 1. 获取/更新 Token 配置 (开启状态及列表)
            if (pathname === '/api/user/token/config') {
                const username = (0, exports.verifyUserAuth)(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                if (req.method === 'GET') {
                    const config = getUserTokenConfig(username);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({
                        success: true,
                        config: {
                            enabled: config.enabled,
                            tokens: config.tokens
                        }
                    }));
                }
                else if (req.method === 'POST') {
                    void readBody(req).then(body => {
                        try {
                            const { enabled } = JSON.parse(body);
                            const config = getUserTokenConfig(username);
                            const newEnabled = !!enabled;
                            // 只有状态发生物理改变（从 True 到 False 或反之）时才处理
                            if (config.enabled !== newEnabled) {
                                config.enabled = newEnabled;
                                saveUserTokenConfig(username, config); // 这里内部会自动更新内存缓存逻辑
                                log4js_1.tokenLog.info(`User ${username} ${newEnabled ? 'enabled' : 'disabled'} persistent token auth`);
                            }
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: true }));
                        }
                        catch (e) {
                            res.writeHead(400);
                            res.end('Invalid Body');
                        }
                    });
                }
                return;
            }
            // 3. 生成新 Token
            if (pathname === '/api/user/token/add' && req.method === 'POST') {
                const username = (0, exports.verifyUserAuth)(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { name, expireDays, expiresAt } = JSON.parse(body);
                        const config = getUserTokenConfig(username);
                        const newTokenValue = `lx_tk_${node_crypto_1.default.randomBytes(16).toString('hex')}`;
                        const newToken = {
                            name: name || '未命名 Token',
                            token: newTokenValue,
                            createdAt: Date.now(),
                            expiresAt: (expiresAt !== undefined && expiresAt !== null) ? expiresAt : (expireDays ? Date.now() + (expireDays * 24 * 60 * 60 * 1000) : null),
                            lastUsed: undefined
                        };
                        config.tokens.push(newToken);
                        saveUserTokenConfig(username, config);
                        log4js_1.tokenLog.info(`User ${username} generated a new token: ${name}`);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, token: newTokenValue }));
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end(e.message);
                    }
                });
                return;
            }
            // 3. 删除 Token
            if (pathname === '/api/user/token/remove' && req.method === 'POST') {
                const username = (0, exports.verifyUserAuth)(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { token, tokenMasked } = JSON.parse(body);
                        // 优先使用完整 Token 删除，兼容旧的 tokenMasked
                        const target = token || tokenMasked;
                        if (!target) {
                            res.writeHead(400);
                            res.end('Missing token identifier');
                            return;
                        }
                        const config = getUserTokenConfig(username);
                        const initialCount = config.tokens.length;
                        config.tokens = config.tokens.filter(t => {
                            if (target.startsWith('lx_tk_')) {
                                return t.token !== target;
                            }
                            // 回退：使用脱敏串匹配
                            const m = `${t.token.slice(0, 6)}...${t.token.slice(-4)}`;
                            return m !== target;
                        });
                        if (config.tokens.length !== initialCount) {
                            saveUserTokenConfig(username, config);
                            log4js_1.tokenLog.info(`User ${username} removed a token identifier: ${target.length > 20 ? target.slice(0, 10) + '...' : target}`);
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: true }));
                        }
                        else {
                            // 注意：这里返回 404 表明没找到，前端会显示删除失败
                            res.writeHead(404, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: 'Token not found' }));
                        }
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end(e.message);
                    }
                });
                return;
            }
            // 4. 更新 Token 信息 (名称/有效期)
            if (pathname === '/api/user/token/update' && req.method === 'POST') {
                const username = (0, exports.verifyUserAuth)(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { tokenMasked, name, expireDays, expiresAt } = JSON.parse(body);
                        const config = getUserTokenConfig(username);
                        const tokenItem = config.tokens.find(t => {
                            const masked = `${t.token.slice(0, 6)}...${t.token.slice(-4)}`;
                            return masked === tokenMasked;
                        });
                        if (tokenItem) {
                            if (name !== undefined)
                                tokenItem.name = name;
                            if (expiresAt !== undefined) {
                                tokenItem.expiresAt = expiresAt;
                            }
                            else if (expireDays !== undefined) {
                                tokenItem.expiresAt = expireDays ? Date.now() + (expireDays * 24 * 60 * 60 * 1000) : null;
                            }
                            saveUserTokenConfig(username, config);
                            log4js_1.tokenLog.info(`User ${username} updated token config: ${tokenMasked}`);
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: true }));
                        }
                        else {
                            res.writeHead(404);
                            res.end('Token not found');
                        }
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end(e.message);
                    }
                });
                return;
            }
            // 5. 切换 Token 启用/禁用状态
            if (pathname === '/api/user/token/toggle' && req.method === 'POST') {
                const username = (0, exports.verifyUserAuth)(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { tokenMasked, disabled } = JSON.parse(body);
                        const config = getUserTokenConfig(username);
                        const tokenItem = config.tokens.find(t => {
                            const masked = `${t.token.slice(0, 6)}...${t.token.slice(-4)}`;
                            return masked === tokenMasked;
                        });
                        if (tokenItem) {
                            tokenItem.disabled = !!disabled;
                            saveUserTokenConfig(username, config);
                            log4js_1.tokenLog.info(`User ${username} ${disabled ? 'disabled' : 'enabled'} token: ${tokenMasked}`);
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: true }));
                        }
                        else {
                            res.writeHead(404, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: 'Token not found' }));
                        }
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end(e.message);
                    }
                });
                return;
            }
            // 5. 获取特定 Token 的审计日志
            if (pathname === '/api/user/token/logs' && req.method === 'GET') {
                const username = (0, exports.verifyUserAuth)(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                const tokenMaskedRaw = urlObj.searchParams.get('tokenMasked');
                const tokenMasked = tokenMaskedRaw ? decodeURIComponent(tokenMaskedRaw).trim() : '';
                if (!tokenMasked) {
                    res.writeHead(400);
                    res.end('Missing tokenMasked');
                    return;
                }
                try {
                    // [路径修正] 直接指向根目录 logs/token.log (不依赖 global.lx.dataPath 下的 logs)
                    const logPath = node_path_1.default.join(process.cwd(), 'logs', 'token.log');
                    let logs = [];
                    if (node_fs_1.default.existsSync(logPath)) {
                        const content = node_fs_1.default.readFileSync(logPath, 'utf8');
                        logs = content.split('\n')
                            .filter(line => line.trim().includes(tokenMasked))
                            .reverse()
                            .slice(0, 50);
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, logs }));
                }
                catch (e) {
                    res.writeHead(500);
                    res.end('Error reading logs');
                }
                return;
            }
            // [新增] Get User Sound Effects (User Auth)
            if (pathname === '/api/user/sound-effects' && req.method === 'GET') {
                const username = (0, exports.verifyUserAuth)(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                const userSpace = (0, user_1.getUserSpace)(username);
                const soundEffectsPath = node_path_1.default.join(userSpace.dataManage.userDir, constants_1.File.userSoundEffectsJSON);
                if (node_fs_1.default.existsSync(soundEffectsPath)) {
                    const soundEffectsData = node_fs_1.default.readFileSync(soundEffectsPath, 'utf8');
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(soundEffectsData);
                }
                else {
                    // Return empty object instead of 404 to avoid console error on fresh installs
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end('{}');
                }
                return;
            }
            // [新增] Update User Sound Effects (User Auth)
            if (pathname === '/api/user/sound-effects' && req.method === 'POST') {
                const username = (0, exports.verifyUserAuth)(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const userSpace = (0, user_1.getUserSpace)(username);
                        const soundEffectsPath = node_path_1.default.join(userSpace.dataManage.userDir, constants_1.File.userSoundEffectsJSON);
                        // Validate JSON
                        JSON.parse(body);
                        node_fs_1.default.writeFileSync(soundEffectsPath, body, 'utf8');
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (err) {
                        res.writeHead(400);
                        res.end('Invalid JSON data');
                    }
                });
                return;
            }
            // Local music remaster APIs use the same account access rules as other cache operations.
            if (pathname.startsWith('/api/music/remaster/')) {
                const username = getCacheRequestUsername(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                if (pathname === '/api/music/remaster/start' && req.method === 'POST') {
                    try {
                        const body = JSON.parse(await readBody(req));
                        const explicitIsCustomDir = body?.isCustomDir === undefined ? undefined : Boolean(body?.isCustomDir);
                        if (explicitIsCustomDir) {
                            const userCfg = (0, user_1.getUserConfig)(username);
                            if (!userCfg?.allowOperateCustomMusicDir) {
                                res.writeHead(403, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: false, message: '管理员未允许操作自定义目录中的文件' }));
                                return;
                            }
                        }
                        const data = await remasterQueue.start(username, String(body?.targetQuality || ''), body?.filenames, explicitIsCustomDir);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data }));
                    }
                    catch (err) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: err?.message || '启动洗版失败' }));
                    }
                    return;
                }
                if (pathname === '/api/music/remaster/status' && req.method === 'GET') {
                    const offset = Number(urlObj.searchParams.get('offset') || 0);
                    const limit = Number(urlObj.searchParams.get('limit') || 200);
                    const data = remasterQueue.getStatus(username, offset, limit);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data }));
                    return;
                }
                if (pathname === '/api/music/remaster/cancel' && req.method === 'POST') {
                    const cancelled = remasterQueue.cancel(username);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data: { cancelled } }));
                    return;
                }
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, message: 'Not Found' }));
                return;
            }
            // [新增] File Cache APIs
            // 1. Config Cache Location
            if (pathname === '/api/music/cache/config' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'];
                const isPublic = !reqUsername || reqUsername === 'default';
                // 具名用户必须通过 Token（或兼容密码）验证身份
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { location, namingPattern } = JSON.parse(body);
                        let updated = false;
                        if (location) {
                            if (location !== fileCache.getCacheLocation()) {
                                // 公开用户：需要管理员密码才能修改
                                if (isPublic && global.lx.config['user.enablePublicRestriction']) {
                                    const auth = req.headers['x-frontend-auth'];
                                    if (auth !== global.lx.config['frontend.password']) {
                                        res.writeHead(403, { 'Content-Type': 'application/json' });
                                        res.end(JSON.stringify({ success: false, error: '权限不足：公共用户修改缓存位置受限，请输入管理员密码。' }));
                                        return;
                                    }
                                }
                                fileCache.setCacheLocation(location);
                                updated = true;
                            }
                        }
                        if (namingPattern) {
                            const normalizedNamingPattern = fileCache.setNamingPattern(namingPattern);
                            if (global.lx.config)
                                global.lx.config['cache.namingPattern'] = normalizedNamingPattern;
                            updated = true;
                        }
                        if (updated) {
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: true }));
                        }
                        else {
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: true, message: 'No changes' }));
                        }
                    }
                    catch (e) {
                        res.writeHead(500);
                        res.end('Error');
                    }
                });
                return;
            }
            // 1.05 Get Real Cache & Download Directories
            if (pathname === '/api/music/cache/directories' && req.method === 'GET') {
                const parsedUrl = node_url_1.default.parse(req.url || '', true);
                const locationQuery = parsedUrl.query.location || undefined;
                const onlyDownloadQuery = parsedUrl.query.onlyDownload === 'true' || parsedUrl.query.onlyDownload === '1';
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                const effectiveLocation = locationQuery || fileCache.getCacheLocation();
                const cacheDir = fileCache.getCacheDir(username, false, effectiveLocation);
                const downloadDir = fileCache.getCacheDir(username, true, effectiveLocation);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    success: true,
                    data: {
                        username,
                        location: effectiveLocation,
                        isOnlyDownloadMode: onlyDownloadQuery,
                        isSameDirectory: !onlyDownloadQuery,
                        cacheDirectory: cacheDir,
                        downloadDirectory: onlyDownloadQuery ? downloadDir : cacheDir,
                        rawDownloadDirectory: downloadDir,
                        rootType: effectiveLocation === 'data' ? 'DATA_PATH (WebDAV同步)' : '运行目录 (仅本地)',
                        isWebDAVSynced: effectiveLocation === 'data'
                    }
                }));
                return;
            }
            // 1.1 Sync Cache Index
            if (pathname === '/api/music/cache/sync' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                try {
                    await fileCache.syncCacheIndex(username);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, message: 'Sync completed' }));
                }
                catch (e) {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Sync failed: ' + e.message }));
                }
                return;
            }
            // 1.1-B Get Subdirectories
            if (pathname === '/api/music/cache/subdirs' && req.method === 'GET') {
                const reqUsername = req.headers['x-user-name'] || urlObj.searchParams.get('user') || '';
                const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                const folder = urlObj.searchParams.get('folder') || 'music';
                const subdirs = fileCache.getSubDirectories(username, folder);
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, data: subdirs }));
                return;
            }
            // 1.1-C Create Subdirectory
            if (pathname === '/api/music/cache/mkdir' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                void readBody(req).then(body => {
                    try {
                        const { folder, subPath } = JSON.parse(body);
                        if (!folder || !subPath) {
                            res.writeHead(400);
                            res.end('Missing params');
                            return;
                        }
                        const success = fileCache.createSubDirectory(username, folder, subPath);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success }));
                    }
                    catch (e) {
                        res.writeHead(500);
                        res.end('Error');
                    }
                });
                return;
            }
            // 1.1-D Categorize Files
            if (pathname === '/api/music/cache/categorize' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { filenames, subPath } = JSON.parse(body);
                        if (!Array.isArray(filenames)) {
                            res.writeHead(400);
                            res.end('Missing params');
                            return;
                        }
                        const result = await fileCache.categorizeFiles(filenames, subPath, username);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, ...result }));
                    }
                    catch (e) {
                        res.writeHead(500);
                        res.end('Error');
                    }
                });
                return;
            }
            // 1.1-E Rename Subdirectory
            if (pathname === '/api/music/cache/subdirs/rename' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'] || '';
                const auth = req.headers['x-frontend-auth'];
                const isAdmin = !!(auth && auth === global.lx.config['frontend.password']);
                const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default';
                let username = '_open';
                if (isPublic) {
                    if (!isAdmin) {
                        res.writeHead(403, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: '权限不足：修改公共本地分类需要验证管理员权限。' }));
                        return;
                    }
                }
                else {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                void readBody(req).then(body => {
                    try {
                        const { folder = 'music', oldSubPath, newSubPath } = JSON.parse(body);
                        if (!oldSubPath || !newSubPath) {
                            res.writeHead(400, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: '缺少参数' }));
                            return;
                        }
                        const result = fileCache.renameSubDirectory(username, folder, oldSubPath.trim(), newSubPath.trim());
                        res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(result));
                    }
                    catch (e) {
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e?.message || 'Server error' }));
                    }
                });
                return;
            }
            // 检查文件夹是否有效
            if (pathname === '/api/utils/check-dir' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { dirPath } = JSON.parse(body);
                        if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) {
                            res.writeHead(400, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: '请输入路径' }));
                            return;
                        }
                        const absolutePath = node_path_1.default.resolve(dirPath.trim());
                        if (!node_fs_1.default.existsSync(absolutePath)) {
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: '目录不存在，请检查路径是否正确' }));
                            return;
                        }
                        const stat = node_fs_1.default.statSync(absolutePath);
                        if (!stat.isDirectory()) {
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: '指定路径不是一个有效的目录' }));
                            return;
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, message: '目录可用', path: absolutePath }));
                    }
                    catch (e) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e?.message || '检测目录发生错误' }));
                    }
                });
                return;
            }
            // 1.1-F Delete Subdirectory
            if (pathname === '/api/music/cache/subdirs/delete' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'] || '';
                const auth = req.headers['x-frontend-auth'];
                const isAdmin = !!(auth && auth === global.lx.config['frontend.password']);
                const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default';
                let username = '_open';
                if (isPublic) {
                    if (!isAdmin) {
                        res.writeHead(403, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: '权限不足：删除公共本地分类需要验证管理员权限。' }));
                        return;
                    }
                }
                else {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                void readBody(req).then(body => {
                    try {
                        const { folder = 'music', subPath, deleteSongs = false } = JSON.parse(body);
                        if (!subPath) {
                            res.writeHead(400, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: '缺少 subPath 参数' }));
                            return;
                        }
                        const result = fileCache.deleteSubDirectory(username, folder, subPath.trim(), !!deleteSongs);
                        res.writeHead(result.success ? 200 : 400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(result));
                    }
                    catch (e) {
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e?.message || 'Server error' }));
                    }
                });
                return;
            }
            // 1.2 Batch Rename Cache Files
            if (pathname === '/api/music/cache/rename' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                try {
                    const result = await fileCache.batchRenameCacheFiles(username);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(result));
                }
                catch (e) {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Rename failed: ' + e.message }));
                }
                return;
            }
            // 2. Check Cache
            if (pathname === '/api/music/cache/check' && req.method === 'GET') {
                const name = urlObj.searchParams.get('name');
                const singer = urlObj.searchParams.get('singer');
                const source = urlObj.searchParams.get('source');
                const songmid = urlObj.searchParams.get('songmid');
                const songId = urlObj.searchParams.get('songId');
                const quality = urlObj.searchParams.get('quality');
                const exactQuality = urlObj.searchParams.get('exactQuality') === '1' || urlObj.searchParams.get('exactQuality') === 'true';
                if (!name || !singer || !source || (!songmid && !songId)) {
                    res.writeHead(400);
                    res.end('Missing params');
                    return;
                }
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                const cacheMode = fileCache.getCacheMode(username);
                const result = cacheMode === 'link'
                    ? fileCache.checkLinkRecord({ name, singer, source, songmid, songId, quality, exactQuality }, username)
                    : fileCache.checkCache({ name, singer, source, songmid, songId, quality, exactQuality }, username);
                if (cacheMode !== 'link' && result && result.exists && username !== '_open' && username !== 'default') {
                    const token = req.headers['x-user-token'];
                    if (token) {
                        result.url += `&token=${encodeURIComponent(token)}`;
                    }
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify(result));
                return;
            }
            // Persistent server download queue. These tasks continue after the browser closes.
            if (pathname === '/api/music/cache/queue' && req.method === 'GET') {
                const username = getCacheRequestUsername(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, data: serverDownloadQueue.list(username) }));
                return;
            }
            if (pathname === '/api/music/cache/queue' && req.method === 'POST') {
                const username = getCacheRequestUsername(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                const auth = req.headers['x-frontend-auth'];
                const isPublic = username === '_open';
                const isAdmin = auth === global.lx.config['frontend.password'] || username === 'admin';
                const enablePublicRestriction = global.lx.config['user.enablePublicRestriction'];
                const isServerCacheAllowed = global.lx.config['user.enablePublicNonAdminServerCache'] !== false;
                if (enablePublicRestriction && !isServerCacheAllowed && isPublic && !isAdmin) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限限制：非管理员服务器缓存已被禁用' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { tasks, namingPattern, concurrency } = JSON.parse(body);
                        if (!Array.isArray(tasks) || tasks.length === 0)
                            throw new Error('Missing tasks');
                        if (concurrency !== undefined)
                            serverDownloadQueue.setConcurrency(username, concurrency);
                        if (namingPattern) {
                            const auth = req.headers['x-frontend-auth'];
                            if (auth === global.lx.config['frontend.password']) {
                                const normalizedNamingPattern = fileCache.setNamingPattern(namingPattern);
                                if (global.lx.config)
                                    global.lx.config['cache.namingPattern'] = normalizedNamingPattern;
                            }
                        }
                        const queued = serverDownloadQueue.enqueue(username, tasks);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data: queued }));
                    }
                    catch (err) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: err.message || 'Invalid queue request' }));
                    }
                });
                return;
            }
            if (pathname === '/api/music/cache/queue/concurrency' && req.method === 'POST') {
                const username = getCacheRequestUsername(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { concurrency } = JSON.parse(body);
                        // [1124 防无限使用] 并行任务数按档位校验;enforce 关闭时不拦截
                        const licEnforceC = (global.lx.config.license && global.lx.config.license.enforce) || {};
                        const concUser = (global.lx.config.users || []).find(u => u.name === username) || null;
                        const concEnt = licenseEntitlement.resolveEntitlement(concUser, global.lx.config);
                        const parCheck = licenseEntitlement.quotaCheck(concEnt, 'parallel', Number(concurrency) || 1);
                        if (licEnforceC.enabled && !parCheck.ok) {
                            res.writeHead(403, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, code: 'QUOTA_EXCEEDED', message: parCheck.message }));
                            return;
                        }
                        const savedConcurrency = serverDownloadQueue.setConcurrency(username, concurrency);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data: { concurrency: savedConcurrency } }));
                    }
                    catch (err) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: err.message || 'Invalid concurrency' }));
                    }
                });
                return;
            }
            if (pathname === '/api/music/cache/queue/resume' && req.method === 'POST') {
                const username = getCacheRequestUsername(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { id, all } = JSON.parse(body);
                        if (all !== true && !id)
                            throw new Error('Missing queue task id');
                        serverDownloadQueue.resume(username, all ? undefined : id);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (err) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: err.message }));
                    }
                });
                return;
            }
            if (pathname === '/api/music/cache/queue/remove' && req.method === 'POST') {
                const username = getCacheRequestUsername(req);
                if (!username) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const options = JSON.parse(body);
                        if (!options || (options.all !== true && options.completed !== true && !options.id))
                            throw new Error('Missing queue removal option');
                        serverDownloadQueue.remove(username, options);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (err) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: err.message }));
                    }
                });
                return;
            }
            // 3. Trigger Download
            if (pathname === '/api/music/cache/download' && req.method === 'POST') {
                void readBody(req).then(async body => {
                    try {
                        const { songInfo, url, quality, enableOnlyDownloadMode, manual, namingPattern, cacheLyric, embedLyric, requestedSource, downloadSource, sourceName } = JSON.parse(body);
                        if (!songInfo || !url) {
                            res.writeHead(400);
                            res.end('Missing params');
                            return;
                        }
                        // Fire and forget (background download) with Abort support
                        const reqUsername = req.headers['x-user-name'] || '';
                        const isPublic = !reqUsername || reqUsername === 'default';
                        let username = '_open';
                        if (!isPublic) {
                            const verified = (0, exports.verifyUserAuth)(req);
                            if (!verified) {
                                res.writeHead(401, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                                return;
                            }
                            username = verified;
                        }
                        const auth = req.headers['x-frontend-auth'];
                        const isAdmin = auth === global.lx.config['frontend.password'] || username === 'admin';
                        const enablePublicRestriction = global.lx.config['user.enablePublicRestriction'];
                        const isServerCacheAllowed = global.lx.config['user.enablePublicNonAdminServerCache'] !== false;
                        if (enablePublicRestriction && !isServerCacheAllowed && isPublic && !isAdmin) {
                            res.writeHead(403, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: '权限限制：非管理员服务器缓存已被禁用' }));
                            return;
                        }
                        if (namingPattern) {
                            const auth = req.headers['x-frontend-auth'];
                            if (auth === global.lx.config['frontend.password']) {
                                const normalizedNamingPattern = fileCache.setNamingPattern(namingPattern);
                                if (global.lx.config)
                                    global.lx.config['cache.namingPattern'] = normalizedNamingPattern;
                            }
                        }
                        // [1125 B8] 缓存档位上限判定;enforce 关闭时只判定不拦截(不锁存量);付费档配额占位为空=不限
                        const licEnforceCache = (global.lx.config.license && global.lx.config.license.enforce) || {};
                        const cacheUser = (global.lx.config.users || []).find(u => u.name === username) || null;
                        const cacheEnt = licenseEntitlement.resolveEntitlement(cacheUser, global.lx.config);
                        const cacheStatsNow = fileCache.getCacheStats(username);
                        const cacheNowMB = cacheStatsNow && cacheStatsNow.totalSize ? Math.round(cacheStatsNow.totalSize / 1024 / 1024) : 0;
                        const cacheCheck = licenseEntitlement.quotaCheck(cacheEnt, 'cacheMB', cacheNowMB);
                        if (licEnforceCache.enabled && !cacheCheck.ok) {
                            res.writeHead(403, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, code: 'QUOTA_EXCEEDED', message: cacheCheck.message }));
                            return;
                        }
                        const cacheMode = fileCache.getCacheMode(username);
                        // [1202 老板令] 手动下载(manual)必须落音频文件,不受「缓存方式=链接」影响;
                        // 缓存方式只约束播放自动缓存: link=只存取链记录, file=音频落盘。
                        const isManual = manual === true || manual === 'true';
                        if (cacheMode === 'link' && !isManual) {
                            fileCache.saveLinkRecord(username, songInfo, url, { requestedSource, downloadSource, sourceName }, null);
                            console.log('[Cache] Auto link record saved:', songInfo.name, '->', username);
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: true, mode: 'link', message: '已保存歌曲链接（缓存方式=歌曲链接，未下载音频）' }));
                            return;
                        }
                        const songKey = fileCache.normalizeSongId(songInfo) + '_' + (quality || 'unknown');
                        console.log(`[Cache] Registering active task: ${songKey} for user: "${username}"`);
                        const controller = new AbortController();
                        let userTasks = fileCache.activeTasks.get(username);
                        if (!userTasks) {
                            userTasks = [];
                            fileCache.activeTasks.set(username, userTasks);
                        }
                        userTasks.push({ songKey, controller });
                        const cacheTask = fileCache.downloadAndCache(songInfo, url, quality, username, controller.signal, !!enableOnlyDownloadMode, cacheLyric !== false, embedLyric !== false, {
                            requestedSource: requestedSource || songInfo.source,
                            downloadSource,
                            sourceName,
                        })
                            .then(() => console.log(`[Cache] Downloaded ${songInfo.name} for ${username || '_open'}`))
                            .catch((err) => {
                            if (err.message === 'Aborted') {
                                console.log(`[Cache] Task aborted for ${songInfo.name}`);
                            }
                            else {
                                console.error(`[Cache] Failed to download ${songInfo.name}:`, err);
                            }
                        })
                            .finally(() => {
                            // Cleanup active task
                            const tasks = fileCache.activeTasks.get(username);
                            if (tasks) {
                                const idx = tasks.findIndex(t => t.songKey === songKey);
                                if (idx !== -1) {
                                    tasks.splice(idx, 1);
                                    console.log(`[Cache] Cleaned up active task: ${songKey} for user: "${username}"`);
                                }
                            }
                        });
                        if (isManual) {
                            try {
                                await cacheTask;
                                console.log(`[Cache] Manual download done: ${songInfo.name} for ${username}`);
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: true, mode: 'file', message: '已缓存到云曲库' }));
                            }
                            catch (err) {
                                console.error(`[Cache] Manual download failed: ${songInfo.name}`, err.message);
                                res.writeHead(500, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: false, message: `缓存失败：${err.message || err}` }));
                            }
                            return;
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, mode: 'file', message: 'Download started' }));
                    }
                    catch (e) {
                        res.writeHead(500);
                        res.end('Error');
                    }
                });
                return;
            }
            // [New] Stop Cache Task
            if (pathname === '/api/music/cache/stop' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                void readBody(req).then(body => {
                    try {
                        const { songKey, queueId, all } = JSON.parse(body);
                        if (all) {
                            fileCache.stopUserTasks(username);
                            serverDownloadQueue.pause(username);
                            console.log(`[Cache] Stopped all tasks for user: ${username}`);
                        }
                        else if (queueId) {
                            serverDownloadQueue.pause(username, queueId);
                            console.log(`[Cache] Paused persistent queue task ${queueId} for user: ${username}`);
                        }
                        else if (songKey) {
                            fileCache.stopUserTasks(username, songKey);
                            console.log(`[Cache] Stopped task ${songKey} for user: ${username}`);
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end(e.message);
                    }
                });
                return;
            }
            // 4. Serve Cached File
            if (pathname.startsWith('/api/music/cache/file/')) {
                const parts = pathname.replace('/api/music/cache/file/', '').split('/');
                const reqUsername = parts.length > 1 ? decodeURIComponent(parts[0]) : '_open';
                const filename = parts.length > 1 ? parts[1] : parts[0];
                if (filename) {
                    let username = '_open';
                    const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default';
                    if (!isPublic) {
                        const urlToken = urlObj.searchParams.get('token');
                        if (urlToken && !req.headers['x-user-token']) {
                            req.headers['x-user-token'] = urlToken;
                        }
                        if (reqUsername && !req.headers['x-user-name']) {
                            req.headers['x-user-name'] = reqUsername;
                        }
                        const verified = (0, exports.verifyUserAuth)(req);
                        if (!verified) {
                            res.writeHead(401);
                            res.end('Unauthorized');
                            return;
                        }
                        username = verified;
                    }
                    fileCache.serveCacheFile(req, res, decodeURIComponent(filename), username);
                    return;
                }
            }
            // 5. Get Cache Statistics
            if (pathname === '/api/music/cache/stats' && req.method === 'GET') {
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                try {
                    const stats = fileCache.getCacheStats(username);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data: stats }));
                }
                catch (e) {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: e.message || 'Failed to get cache stats' }));
                }
                return;
            }
            if (pathname === '/api/music/cache/clear' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                try {
                    const result = fileCache.clearAllCache(username);
                    try { fileCache.clearLinkRecords(username); } catch (e) { }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data: result }));
                }
                catch (e) {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: e.message || 'Failed to clear cache' }));
                }
                return;
            }
            if (pathname === '/api/music/cache/lyric/clear' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                try {
                    const result = fileCache.clearLyricCache(username);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data: result }));
                }
                catch (e) {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: e.message || 'Failed to clear lyric cache' }));
                }
                return;
            }
            // 7. Get Cache Progress
            if (pathname === '/api/music/cache/progress' && req.method === 'GET') {
                const ids = urlObj.searchParams.get('ids')?.split(',') || [];
                const progress = {};
                ids.forEach(id => {
                    if (fileCache.cacheProgress.has(id)) {
                        progress[id] = fileCache.cacheProgress.get(id);
                    }
                });
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, data: progress }));
                return;
            }
            // 7. Get Detailed Cache List
            if (pathname === '/api/music/cache/links' && req.method === 'GET') {
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === 'default';
                let linkUser = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    linkUser = verified;
                }
                try {
                    const items = typeof fileCache.listLinkRecords === 'function' ? fileCache.listLinkRecords(linkUser) : [];
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, count: items.length, items }));
                }
                catch (e) {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: e.message }));
                }
                return;
            }
            if (pathname === '/api/music/cache/list' && req.method === 'GET') {
                const targetUserParam = urlObj.searchParams.get('user');
                const reqUsername = targetUserParam || req.headers['x-user-name'] || '';
                const auth = req.headers['x-frontend-auth'];
                const isAdmin = !!(auth && auth === global.lx.config['frontend.password']);
                const isPublic = !reqUsername || reqUsername === 'default' || reqUsername === '_open' || targetUserParam === '_open';
                let username = '_open';
                if (isPublic) {
                    const enablePublicNonAdminLocalMusic = !!global.lx.config['user.enablePublicNonAdminLocalMusic'];
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!enablePublicNonAdminLocalMusic && !isAdmin && !verified) {
                        res.writeHead(403, {
                            'Content-Type': 'application/json',
                            'Cache-Control': 'no-cache, no-store, must-revalidate',
                        });
                        res.end(JSON.stringify({ success: false, message: '您没有权限查看此目录，请联系管理员设置' }));
                        return;
                    }
                    username = '_open';
                }
                else {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, {
                            'Content-Type': 'application/json',
                            'Cache-Control': 'no-cache, no-store, must-revalidate',
                        });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                void fileCache.getCacheList(username).then(list => {
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Cache-Control': 'no-cache, no-store, must-revalidate',
                    });
                    res.end(JSON.stringify({ success: true, data: list }));
                }).catch(err => {
                    res.writeHead(500);
                    res.end(err.message);
                });
                return;
            }
            // 8. Get Cache Cover
            if (pathname === '/api/music/cache/cover' && req.method === 'GET') {
                const reqUsername = req.headers['x-user-name'] || urlObj.searchParams.get('user') || '';
                const isPublic = !reqUsername || reqUsername === '_open' || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    // <img src> 无法携带自定义请求头，允许从 URL ?token= 参数读取 Token 作为补偿
                    const urlToken = urlObj.searchParams.get('token');
                    if (urlToken && !req.headers['x-user-token']) {
                        req.headers['x-user-token'] = urlToken;
                    }
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401);
                        res.end('Unauthorized');
                        return;
                    }
                    username = verified;
                }
                const filename = urlObj.searchParams.get('filename');
                if (!filename) {
                    res.writeHead(400);
                    res.end('Missing filename');
                    return;
                }
                const cover = await fileCache.getCacheCover(filename, username);
                if (cover && cover.data) {
                    res.writeHead(200, {
                        'Content-Type': cover.mime || 'image/jpeg',
                        'Cache-Control': 'public, max-age=86400'
                    });
                    res.end(cover.data);
                }
                else {
                    // Fallback to logo or 404
                    res.writeHead(404);
                    res.end('Not Found');
                }
                return;
            }
            // 9. Remove Cache File (Single or Batch)
            if (pathname === '/api/music/cache/remove' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'] || '';
                const auth = req.headers['x-frontend-auth'];
                const isAdmin = !!(auth && auth === global.lx.config['frontend.password']);
                const isPublic = !reqUsername || reqUsername === 'default' || reqUsername === '_open';
                let username = '_open';
                if (isPublic) {
                    if (!isAdmin) {
                        res.writeHead(403, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: '权限不足：删除公共本地歌曲需要验证管理员权限。' }));
                        return;
                    }
                }
                else {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                void readBody(req).then(body => {
                    try {
                        const payload = JSON.parse(body);
                        const legacyFilenames = payload.filenames;
                        const rawItems = Array.isArray(payload.items)
                            ? payload.items
                            : (legacyFilenames ? (Array.isArray(legacyFilenames) ? legacyFilenames : [legacyFilenames]) : []);
                        if (rawItems.length === 0)
                            throw new Error('Missing items');
                        const deleteItems = rawItems.map((item) => {
                            if (typeof item === 'string')
                                return { filename: item };
                            if (!item || typeof item.filename !== 'string')
                                throw new Error('Invalid delete item');
                            if (item.folder !== undefined && item.folder !== 'cache' && item.folder !== 'music') {
                                throw new Error('Invalid folder');
                            }
                            return { filename: item.filename, folder: item.folder };
                        });
                        let deletedCount = 0;
                        const failures = [];
                        for (const item of deleteItems) {
                            try {
                                const result = fileCache.removeCacheFile(item.filename, username, item.folder);
                                if (result.deleted) {
                                    deletedCount++;
                                    log4js_1.accessLog.info(`music file deleted user=${username} folder=${result.folder} filename=${JSON.stringify(item.filename)}`);
                                }
                                else {
                                    failures.push({ ...item, message: 'File not found' });
                                }
                            }
                            catch (error) {
                                failures.push({ ...item, message: error?.message || 'Delete failed' });
                                log4js_1.accessLog.warn(`music file delete rejected user=${username} folder=${item.folder || 'unspecified'} filename=${JSON.stringify(item.filename)} reason=${JSON.stringify(error?.message || 'Delete failed')}`);
                            }
                        }
                        const success = failures.length === 0;
                        const statusCode = success ? 200 : (deletedCount > 0 ? 207 : 409);
                        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({
                            success,
                            deletedCount,
                            failedCount: failures.length,
                            failures,
                            message: success ? undefined : failures[0]?.message,
                        }));
                    }
                    catch (e) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            // ===== [新增] Custom Music APIs (独立于 cache/music) =====
            // A0. [v3.0 ⑧] 云曲库上传链路(自 nextmusic-release 移植) + 三重门禁:
            //   ①云曲库禁用=云端只读,整批拒传(仅个人云曲库);②逐文件格式白名单(账号级收紧,缺省不限制);③逐文件配额预检(逐首判=超限部分成功)
            // 客户端契约:multipart 字段 files[] + x-user-token 鉴权,响应 {uploaded,skipped,failed,stats,byDirSplit}(传完即上墙)
            if (pathname === '/api/music/custom/upload' && req.method === 'POST') {
                const verified = (0, exports.verifyUserAuth)(req);
                if (!verified) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                const uploadLib = urlObj.searchParams.get('lib');
                if (uploadLib === 'public') {
                    // v3.0 基线:公共曲库=多源聚合(本地目录/WebDAV/OpenList),非上传目标(作废"公共库上传入口")
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '公共曲库为多源聚合库，不支持直接上传' }));
                    return;
                }
                let upOwner = verified;
                if (uploadLib) {
                    // 旧共享库过渡兼容(403 锁卡/404 语义同流播端点)
                    const rLib = publicLibrary.resolveContentOwner(uploadLib, verified);
                    if (!rLib.ok) {
                        res.writeHead(rLib.code, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(rLib.body));
                        return;
                    }
                    upOwner = rLib.owner;
                }
                const userCfg = (0, user_1.getUserConfig)(verified);
                const customDir = customMusicManager.getCustomMusicDir(upOwner);
                if (!customDir) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '未开启或未配置自定义音乐目录（后台·账号管理可开）' }));
                    return;
                }
                if (!userCfg || userCfg.allowWriteCustomMusicDir !== true) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '后台未开启你的曲库写入权限（后台→账号管理→允许写入自定义目录）' }));
                    return;
                }
                // 门禁①[v3.0 ⑧] 云曲库禁用=云端只读,整批拒传(仅个人云曲库;旧共享库不受个人禁用约束)
                if (upOwner === verified && publicLibrary.isCloudDisabled(verified)) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '云曲库已被管理员禁用（云端只读），禁止上传' }));
                    return;
                }
                const contentType = req.headers['content-type'] || '';
                if (!contentType.includes('multipart/form-data')) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Expected multipart/form-data' }));
                    return;
                }
                const form = (0, formidable_1.default)({ multiples: true, uploadDir: node_os_1.default.tmpdir(), maxFileSize: 500 * 1024 * 1024 });
                form.parse(req, async (err, _fields, files) => {
                    if (err) {
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Upload error: ' + err.message }));
                        return;
                    }
                    const rawList = files.files || files['files[]'] || Object.values(files)[0];
                    const list = Array.isArray(rawList) ? rawList.filter(Boolean) : (rawList ? [rawList] : []);
                    const AUDIO_EXT = ['.mp3', '.flac', '.m4a', '.ogg', '.wav', '.ape'];
                    const uploaded = [];
                    const skipped = [];
                    const failed = [];
                    for (const f of list) {
                        // basename 化防穿越;原名可能带设备相对路径,取末段
                        const safeName = node_path_1.default.basename(String(f.originalFilename || f.newFilename || ''));
                        const ext = node_path_1.default.extname(safeName).toLowerCase();
                        const dest = node_path_1.default.join(customDir, safeName);
                        try {
                            if (!safeName || !AUDIO_EXT.includes(ext))
                                failed.push({ name: safeName || '(unnamed)', reason: '非音频文件(' + (ext || '无扩展名') + ')' });
                            // 门禁②[v3.0 ⑧] 逐文件格式白名单
                            else if (upOwner === verified && !publicLibrary.isFormatAllowed(verified, safeName))
                                failed.push({ name: safeName, reason: '格式不在允许白名单(' + (publicLibrary.getUserFormats(verified) || []).join('/') + ')' });
                            else if (node_fs_1.default.existsSync(dest))
                                skipped.push(safeName);
                            // 门禁③逐文件配额预检(部分成功模式:放得下的照传)
                            else if (upOwner === verified && !(publicLibrary.checkQuota(verified, f.size || 0)).ok)
                                failed.push({ name: safeName, reason: '云曲库配额不足（剩余空间不够容纳该文件）' });
                            else {
                                await node_fs_1.default.promises.copyFile(f.filepath, dest);
                                uploaded.push({ name: safeName, size: f.size || 0 });
                            }
                        }
                        catch (e2) {
                            failed.push({ name: safeName, reason: String(e2 && e2.message || e2).slice(0, 80) });
                        }
                        finally {
                            try { await node_fs_1.default.promises.unlink(f.filepath); } catch (e3) { }
                        }
                    }
                    // 有新文件则增量扫描+聚合失效:传完即出现在专辑墙
                    let stats = null;
                    let byDirSplit = null;
                    if (uploaded.length) {
                        try {
                            await customMusicManager.syncCustomIndex(upOwner);
                            libraryAgg.invalidate(upOwner);
                            stats = libraryAgg.stats(upOwner);
                            // 新上传歌曲分组归属:uploaded 名单按 filename 匹配索引,数 byDir 专辑
                            const idx = customMusicManager.customIndexManager.getAll(upOwner);
                            const byName = new Set(uploaded.map(up => up.name));
                            let id3Full = 0, byDir = 0;
                            for (const it of idx) {
                                if (!byName.has(it.filename.split('/').pop()))
                                    continue;
                                if (String(it.album || '').trim())
                                    id3Full++;
                                else
                                    byDir++;
                            }
                            byDirSplit = { id3Full, byDir };
                        }
                        catch (e4) { /* 扫描失败不影响上传结果,客户端可手动刷新 */ }
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, uploaded, skipped, failed, stats, byDirSplit }));
                });
                return;
            }
            // A. 获取自定义目录歌曲列表
            if (pathname === '/api/music/custom/list' && req.method === 'GET') {
                const verified = (0, exports.verifyUserAuth)(req);
                if (!verified) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                const userCfg = (0, user_1.getUserConfig)(verified);
                void customMusicManager.getCustomMusicList(verified).then(list => {
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Cache-Control': 'no-cache, no-store, must-revalidate',
                    });
                    res.end(JSON.stringify({
                        success: true,
                        data: list,
                        allowOperateCustomMusicDir: !!userCfg?.allowOperateCustomMusicDir,
                        allowWriteCustomMusicDir: !!userCfg?.allowWriteCustomMusicDir
                    }));
                }).catch(err => {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: err.message }));
                });
                return;
            }
            // B. 强制重新同步自定义目录
            if (pathname === '/api/music/custom/sync' && req.method === 'POST') {
                const verified = (0, exports.verifyUserAuth)(req);
                if (!verified) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void customMusicManager.syncCustomIndex(verified).then(() => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, message: 'Sync completed' }));
                }).catch(err => {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: err.message }));
                });
                return;
            }
            // C. 流式播放自定义音频文件（支持深层子目录相对路径）
            if (pathname === '/api/music/custom/file' || pathname.startsWith('/api/music/custom/file/')) {
                let rawFilename = urlObj.searchParams.get('filename');
                let reqUsername = urlObj.searchParams.get('user') || '';
                if (!rawFilename && pathname.startsWith('/api/music/custom/file/')) {
                    const rest = pathname.substring('/api/music/custom/file/'.length);
                    try {
                        rawFilename = decodeURIComponent(rest);
                    }
                    catch (e) {
                        rawFilename = rest;
                    }
                }
                if (rawFilename) {
                    const urlToken = urlObj.searchParams.get('token');
                    if (urlToken && !req.headers['x-user-token']) {
                        req.headers['x-user-token'] = urlToken;
                    }
                    if (reqUsername && !req.headers['x-user-name']) {
                        req.headers['x-user-name'] = reqUsername;
                    }
                    const verified = (0, exports.verifyUserAuth)(req);
                    // [曲库 v2] lib 路由(流播):public=公共曲库——未授权(含未登录)一律 404"完全看不见"(老板铁律);
                    // <旧共享库id>=过渡共存(沿用 401/403 锁卡语义供旧客户端);无 lib=用户本人云曲库(原逻辑)
                    const libParamF = urlObj.searchParams.get('lib');
                    if (libParamF === 'public') {
                        if (!publicLibrary.isAuthorized(verified)) {
                            res.writeHead(404, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: 'Not Found' }));
                            return;
                        }
                        // [v2.2 多源] src=<sourceId>:本地源→owner 路由(pubsrc_*/public_lib);WebDAV/OpenList→代理拉流(Range 透传);
                        // 缺省 src=旧单目录(迁移源同目录,老客户端播放不断)
                        const srcParamF = urlObj.searchParams.get('src');
                        if (srcParamF) {
                            const rsF = publicLibrary.resolveSourceStream(srcParamF);
                            if (!rsF) {
                                res.writeHead(404, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: false, message: 'Not Found' }));
                                return;
                            }
                            if (rsF.kind === 'local') {
                                customMusicManager.serveCustomFile(req, res, rawFilename, rsF.owner);
                            }
                            else {
                                void publicLibrary.proxyRemoteStream(req, res, rsF.source, rawFilename).catch(e => {
                                    if (!res.headersSent) {
                                        res.writeHead(502, { 'Content-Type': 'application/json' });
                                        res.end(JSON.stringify({ success: false, message: `远端拉流失败: ${String((e && e.message) || e).slice(0, 200)}` }));
                                    }
                                    else
                                        res.end();
                                });
                            }
                            return;
                        }
                        customMusicManager.serveCustomFile(req, res, rawFilename, publicLibrary.PUBLIC_OWNER);
                        return;
                    }
                    if (libParamF) {
                        if (!verified) {
                            res.writeHead(401);
                            res.end('Unauthorized');
                            return;
                        }
                        const rLibF = publicLibrary.resolveContentOwner(libParamF, verified);
                        if (!rLibF.ok) {
                            res.writeHead(rLibF.code, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify(rLibF.body || { success: false, message: 'Not Found' }));
                            return;
                        }
                        customMusicManager.serveCustomFile(req, res, rawFilename, rLibF.owner);
                        return;
                    }
                    if (!verified) {
                        res.writeHead(401);
                        res.end('Unauthorized');
                        return;
                    }
                    customMusicManager.serveCustomFile(req, res, rawFilename, verified);
                    return;
                }
            }
            // D. 获取自定义目录封面
            if (pathname === '/api/music/custom/cover' && req.method === 'GET') {
                const reqUsername = req.headers['x-user-name'] || urlObj.searchParams.get('user') || '';
                const urlToken = urlObj.searchParams.get('token');
                if (urlToken && !req.headers['x-user-token']) {
                    req.headers['x-user-token'] = urlToken;
                }
                if (reqUsername && !req.headers['x-user-name']) {
                    req.headers['x-user-name'] = reqUsername;
                }
                const verified = (0, exports.verifyUserAuth)(req);
                // [曲库 v2] lib 路由(封面):public=公共曲库——未授权(含未登录)一律 404"完全看不见";
                // <旧共享库id>=过渡共存(403 锁卡);无 lib=用户本人云曲库(原逻辑,仍需登录)
                const libParamC = urlObj.searchParams.get('lib');
                if (libParamC === 'public') {
                    if (!publicLibrary.isAuthorized(verified)) {
                        res.writeHead(404, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Not Found' }));
                        return;
                    }
                }
                else if (!verified) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                const filename = urlObj.searchParams.get('filename');
                if (!filename) {
                    res.writeHead(400);
                    res.end('Missing filename');
                    return;
                }
                let coverOwner = verified;
                if (libParamC === 'public') {
                    // [v2.2 多源] src=<sourceId>:本地源封面→owner 路由;远程源→先查索引已存封面直链,命中走封面代理透传,无直链→404 占位
                    const srcParamC = urlObj.searchParams.get('src');
                    if (srcParamC) {
                        const rsC = publicLibrary.resolveSourceStream(srcParamC);
                        if (!rsC) {
                            res.writeHead(404);
                            res.end('Not Found');
                            return;
                        }
                        if (rsC.kind === 'local') {
                            coverOwner = rsC.owner;
                        } else {
                            const remoteCover = publicLibrary.findRemoteCoverUrl(srcParamC, filename);
                            if (remoteCover) {
                                await coverProxy.proxyCoverImage(res, remoteCover);
                                return;
                            }
                            res.writeHead(404);
                            res.end('Not Found');
                            return;
                        }
                    }
                    else {
                        coverOwner = publicLibrary.PUBLIC_OWNER;
                    }
                }
                else if (libParamC) {
                    const rLibC = publicLibrary.resolveContentOwner(libParamC, verified);
                    if (!rLibC.ok) {
                        res.writeHead(rLibC.code, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(rLibC.body || { success: false, message: 'Not Found' }));
                        return;
                    }
                    coverOwner = rLibC.owner;
                }
                const cover = await customMusicManager.getCustomCover(filename, coverOwner);
                if (cover && cover.data) {
                    res.writeHead(200, {
                        'Content-Type': cover.mime || 'image/jpeg',
                        'Cache-Control': 'public, max-age=86400',
                    });
                    res.end(cover.data);
                }
                else {
                    res.writeHead(404);
                    res.end('Not Found');
                }
                return;
            }
            // E. 删除自定义目录中的歌曲（受 allowOperateCustomMusicDir 限制）
            if (pathname === '/api/music/custom/remove' && req.method === 'POST') {
                const verified = (0, exports.verifyUserAuth)(req);
                if (!verified) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                const userCfg = (0, user_1.getUserConfig)(verified);
                if (!userCfg?.allowOperateCustomMusicDir) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '管理员未允许操作或删除自定义目录中的文件' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const payload = JSON.parse(body);
                        const rawItems = Array.isArray(payload.items)
                            ? payload.items
                            : (payload.filenames ? (Array.isArray(payload.filenames) ? payload.filenames : [payload.filenames]) : []);
                        let deletedCount = 0;
                        for (const item of rawItems) {
                            const filename = typeof item === 'string' ? item : item?.filename;
                            if (filename && customMusicManager.removeCustomFile(filename, verified)) {
                                deletedCount++;
                            }
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, deletedCount }));
                    }
                    catch (e) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            // F. 手动关联自定义目录歌曲
            if (pathname === '/api/music/custom/link' && req.method === 'POST') {
                const verified = (0, exports.verifyUserAuth)(req);
                if (!verified) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                const userCfg = (0, user_1.getUserConfig)(verified);
                if (!userCfg?.allowWriteCustomMusicDir) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '管理员未允许操作自定义目录中的文件' }));
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { filename, songInfo } = JSON.parse(body);
                        if (!filename || !songInfo) {
                            res.writeHead(400, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: 'Missing params' }));
                            return;
                        }
                        const result = await customMusicManager.linkCustomSong(filename, songInfo, verified);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(result));
                    }
                    catch (e) {
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message || 'Linking failed' }));
                    }
                });
                return;
            }
            // G. 批量补全自定义目录元信息（封面与ID3）
            if (pathname === '/api/music/custom/updateMetadata' && req.method === 'POST') {
                const verified = (0, exports.verifyUserAuth)(req);
                if (!verified) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                const userCfg = (0, user_1.getUserConfig)(verified);
                if (!userCfg?.allowWriteCustomMusicDir) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '管理员未允许写入自定义目录中的歌曲文件' }));
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { filenames } = JSON.parse(body);
                        if (!filenames)
                            throw new Error('Missing filenames');
                        const fileList = Array.isArray(filenames) ? filenames : [filenames];
                        const result = await customMusicManager.batchUpdateMetadata(fileList, verified);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, ...result }));
                    }
                    catch (e) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            // H. 批量将歌词嵌入自定义目录音频标签 (USLT)
            if (pathname === '/api/music/custom/embedLyric' && req.method === 'POST') {
                const verified = (0, exports.verifyUserAuth)(req);
                if (!verified) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                const userCfg = (0, user_1.getUserConfig)(verified);
                if (!userCfg?.allowWriteCustomMusicDir) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '管理员未允许写入自定义目录中的歌曲文件' }));
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { filenames } = JSON.parse(body);
                        if (!filenames || !Array.isArray(filenames))
                            throw new Error('Missing filenames');
                        const result = await customMusicManager.batchEmbedLyric(filenames, verified);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, ...result }));
                    }
                    catch (e) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            // ===== [结束] Custom Music APIs =====
            // ===== [曲库体系 v2] 公共曲库 Public Library APIs(feature/public-library) =====
            // 决策基准:NextMusic-design/docs/library-system-v2-decisions.md(老板定稿)+library-system-v2-ui-spec.md(LEO)
            // 铁律:内容端点门禁=已登录+被授权;未授权(含未登录)一律 404"完全看不见"(非 403 灰置)
            // 管理端鉴权=x-frontend-auth(后台密码);用户端=x-user-token(verifyUserAuth);契约:docs/library-system-v2-api-contract.md
            // ---- 管理端:后台公共曲库管理页(目录设置/授权勾选/迁移旧库/待审批) ----
            if (pathname === '/api/admin/public-library' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                const pub = publicLibrary.readConfig();
                const dv = pub.dir ? publicLibrary.validateDir(pub.dir) : null;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    success: true,
                    data: {
                        enabled: pub.enabled, name: pub.name, dir: pub.dir,
                        dirValid: dv ? { ok: dv.ok, error: dv.error || null, audioCount: dv.audioCount || 0 } : null,
                        // [v2.2 多源] 曲源列表(曲源管理区数据:类型/状态红点/歌曲数/启停);密文已掩码
                        sources: publicLibrary.listSources(),
                        accounts: publicLibrary.listAccounts(),
                        scan: publicLibrary.scanStatus(),
                        legacy: { libs: publicLibrary.listLegacy(), pendingRequests: publicLibrary.pendingRequests() },
                        migratedFrom: pub.migratedFrom,
                    },
                }));
                return;
            }
            if (pathname === '/api/admin/public-library/config' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { enabled, name, dir } = JSON.parse(body || '{}');
                        const pub = publicLibrary.readConfig();
                        if (dir !== undefined && String(dir) !== pub.dir) {
                            const v = publicLibrary.validateDir(String(dir || ''));
                            if (!v.ok)
                                throw new Error(`目录校验失败: ${v.error}`);
                            pub.dir = String(dir);
                            // [v2.2 多源] 旧单目录端点兼容:换目录同步到迁移主本地源(owner=public_lib,源表才是真相源)
                            const primary = pub.sources.find(s => s.type === 'local' && s.owner === publicLibrary.PUBLIC_OWNER);
                            if (primary) {
                                primary.config.dir = pub.dir;
                                primary.status = 'idle';
                            }
                        }
                        if (name !== undefined)
                            pub.name = String(name || '公共曲库').slice(0, 32);
                        if (enabled !== undefined)
                            pub.enabled = !!enabled;
                        // [v2.2 多源] 源表才是真相源:无旧 dir 但已有曲源(含远端源)时允许启用;仅"无 dir 且无源"才拒绝
                        if (pub.enabled && !pub.dir && !(pub.sources || []).length)
                            throw new Error('启用前需先设置并校验服务器目录（或先添加曲源）');
                        publicLibrary.saveConfig(pub);
                        if (pub.enabled && pub.dir) {
                            void publicLibrary.startScan().catch(e2 => console.error('[publicLibrary] auto scan failed:', e2)); // 换目录/启用后自动重建索引(异步作业,GET 轮询扫描状态)
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data: { enabled: pub.enabled, name: pub.name, dir: pub.dir, scan: publicLibrary.scanStatus() } }));
                    }
                    catch (e) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            if (pathname === '/api/admin/public-library/scan' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                void publicLibrary.startScan().then(() => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data: { scan: publicLibrary.scanStatus() } }));
                }).catch(e => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: e.message }));
                });
                return;
            }
            if (pathname === '/api/admin/public-library/authorize' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { username, granted } = JSON.parse(body || '{}');
                        if (!(global.lx.config.users || []).some(u => u.name === username))
                            throw new Error('账号不存在');
                        // [1124 防无限使用] 公共库授权人数上限;仅新授权时校验,解除不占名额
                        const licEnforceG = (global.lx.config.license && global.lx.config.license.enforce) || {};
                        if (granted !== false && licEnforceG.enabled) {
                            const already = publicLibrary.isAuthorized(String(username));
                            const grantedCount = publicLibrary.listAccounts().filter(a => a.authorized).length;
                            const gCheck = licenseEntitlement.limitCheck('publicGrant', already ? grantedCount : grantedCount + 1, licEnforceG.publicGrant);
                            if (!gCheck.ok) throw new Error(gCheck.message);
                        }
                        const authorizedUsers = publicLibrary.grant(String(username), granted !== false);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data: { username, authorized: granted !== false, authorizedUsers } }));
                    }
                    catch (e) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            if (pathname === '/api/admin/public-library/approve-request' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { username, reject } = JSON.parse(body || '{}');
                        if (!username)
                            throw new Error('缺少 username');
                        // [v2.2 管理页] reject=true 拒绝申请(不授予,仅清除旧库 requests)
                        if (reject) {
                            publicLibrary.rejectRequest(String(username));
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: true, data: { username, rejected: true } }));
                        }
                        else {
                            publicLibrary.approveRequest(String(username));
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: true, data: { username, authorized: true } }));
                        }
                    }
                    catch (e) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            if (pathname === '/api/admin/public-library/migrate' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(body => publicLibrary.migrateLegacy(String((JSON.parse(body || '{}').libId) || '')))
                    .then(r => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data: r }));
                }).catch(e => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: e.message }));
                });
                return;
            }
            // ---- [v2.2 多源] 管理端:曲源管理(源表 CRUD/测试连接/立即同步/启停;授权模型不变=授权曲库整体非逐源) ----
            if (pathname === '/api/admin/public-library/source/create' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { type, name, config, syncHours } = JSON.parse(body || '{}');
                        // 远端源创建即真实探活(失败整单拒绝防呆);本地目录同步校验
                        if (type === 'webdav' || type === 'openlist') {
                            const t = await publicLibrary.testSource({ type, config });
                            if (!t.ok)
                                throw new Error(`连接测试失败: ${t.error}`);
                        }
                        const src = publicLibrary.addSource({ type, name, config, syncHours });
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data: src }));
                    }
                    catch (e) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            if (pathname === '/api/admin/public-library/source/update' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { id, name, config, enabled, syncHours } = JSON.parse(body || '{}');
                        if (!id)
                            throw new Error('缺少 id');
                        // 远端源连接配置变更→重测连接(目录变更走 validateDir 同在 updateSource 内)
                        const cur = publicLibrary.getSource(String(id));
                        if (!cur)
                            throw new Error('曲源不存在');
                        if (config && cur.type !== 'local') {
                            const t = await publicLibrary.testSource({ id: String(id), type: cur.type, config });
                            if (!t.ok)
                                throw new Error(`连接测试失败: ${t.error}`);
                        }
                        const src = publicLibrary.updateSource(String(id), { name, config, enabled, syncHours });
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data: src }));
                    }
                    catch (e) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            if (pathname === '/api/admin/public-library/source/delete' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { id } = JSON.parse(body || '{}');
                        if (!id)
                            throw new Error('缺少 id');
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data: publicLibrary.deleteSource(String(id)) }));
                    }
                    catch (e) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            if (pathname === '/api/admin/public-library/source/test' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { id, type, config } = JSON.parse(body || '{}');
                        // 表单测试:{type,config}(密文字段回传掩码=沿用存量,需常 id);存量源体检:{id}
                        const r = await publicLibrary.testSource({ id: id ? String(id) : undefined, type, config });
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data: r }));
                    }
                    catch (e) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            if (pathname === '/api/admin/public-library/source/sync' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { id } = JSON.parse(body || '{}');
                        if (!id)
                            throw new Error('缺少 id');
                        void publicLibrary.syncSource(String(id)).catch(() => { }); // 后台作业化,立即回状态(轮询 1.1 sources[].scanning)
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data: publicLibrary.getSource(String(id)) }));
                    }
                    catch (e) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            if (pathname === '/api/admin/public-library/source/openlist-tree' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { addr, token, path, depth, id } = JSON.parse(body || '{}');
                        // [v2.2 管理页] 编辑模式:token 掩码/留空时可用 id 沿用存量源密文(同 source/test 掩码规则)
                        let effAddr = addr, effToken = token;
                        if (id && (!token || token === publicLibrary.SECRET_MASK)) {
                            const src = publicLibrary.getSource(String(id));
                            if (src && src.type === 'openlist') {
                                if (!effAddr || effAddr === publicLibrary.SECRET_MASK) effAddr = src.config.addr;
                                effToken = src.config.token;
                            }
                        }
                        if (!effAddr || !effToken)
                            throw new Error('缺少 addr/token');
                        const tree = await require('./sourceConnectors').openlistTree({ addr: effAddr, token: effToken }, path || '/', Math.min(parseInt(depth) || 2, 4));
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data: tree }));
                    }
                    catch (e) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            // ---- 管理端:公共曲库歌曲级清单(按曲源/关键词检索,分页) ----
            if (pathname === '/api/admin/public-library/songs' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                const q = new URL(req.url ?? '', `http://${req.headers.host}`).searchParams;
                try {
                    const data = publicLibrary.adminListSongs({
                        sourceId: q.get('sourceId') || '',
                        keyword: q.get('keyword') || '',
                        page: q.get('page'),
                        pageSize: q.get('pageSize'),
                    });
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data }));
                } catch (e) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: e.message }));
                }
                return;
            }
            // ---- 管理端:公共曲库曲目删除(本地源删文件+索引;远端源仅清索引) ----
            if (pathname === '/api/admin/public-library/song/delete' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { sourceId, filename } = JSON.parse(body || '{}');
                        const data = publicLibrary.adminRemoveSong({ sourceId, filename });
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data }));
                    } catch (e) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            // ---- 管理端:账号云曲库曲目清单 ----
            if (pathname === '/api/admin/user/songs' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                const q = new URL(req.url ?? '', `http://${req.headers.host}`).searchParams;
                try {
                    const data = publicLibrary.adminListUserSongs(q.get('username') || '', {
                        keyword: q.get('keyword') || '',
                        page: q.get('page'),
                        pageSize: q.get('pageSize'),
                    });
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data }));
                } catch (e) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: e.message }));
                }
                return;
            }
            // ---- 管理端:账号云曲库单首删除 ----
            if (pathname === '/api/admin/user/song/delete' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { username, filename } = JSON.parse(body || '{}');
                        const data = publicLibrary.adminRemoveUserSong(String(username || ''), filename);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data }));
                    } catch (e) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            // ---- 管理端:云曲库配额(后台用量展示/逐账号限额,钩子对齐 cacheSizeLimit 模式) ----
            if (pathname === '/api/admin/cloud-quota' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                const cloud = publicLibrary.readCloudConfig();
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, data: { enableQuota: cloud.enableQuota !== false, defaultQuotaMB: cloud.defaultQuotaMB || 10240, users: publicLibrary.listUserUsage() } }));
                return;
            }
            if (pathname === '/api/admin/cloud-quota' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { username, quotaMB, defaultQuotaMB, enableQuota, cleanup, disabled, formats } = JSON.parse(body || '{}');
                        let data = null;
                        if (enableQuota !== undefined)
                            data = publicLibrary.setQuotaEnabled(enableQuota);
                        if (defaultQuotaMB !== undefined)
                            data = publicLibrary.setDefaultQuota(defaultQuotaMB);
                        if (username !== undefined) {
                            if (!(global.lx.config.users || []).some(u => u.name === username))
                                throw new Error('账号不存在');
                            // [v2.2 管理页] cleanup=true 清理云曲库(删除个人 custom_music 目录全部内容+重置索引)
                            if (cleanup)
                                data = publicLibrary.cleanupUserCloud(String(username));
                            // [v3.0 ⑧ 账号管理] 禁用云曲库(云端只读·上传拒传) / 上传格式白名单(逐账号收紧,缺省不限制)
                            else if (disabled !== undefined)
                                data = publicLibrary.setUserCloudDisabled(String(username), !!disabled);
                            else if (formats !== undefined)
                                data = publicLibrary.setUserFormats(String(username), formats);
                            else
                                data = publicLibrary.setUserQuota(String(username), quotaMB); // quotaMB=null/省略=清除覆盖回落默认
                        }
                        if (!data)
                            throw new Error('缺少可操作字段(username/cleanup/defaultQuotaMB/enableQuota)');
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data }));
                    }
                    catch (e) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            // ---- 内容端点:门禁=已登录+被授权;未授权(含未登录/曲库未启用)一律 404(完全看不见铁律) ----
            if (pathname.startsWith('/api/public-library/')) {
                const verifiedPL = (0, exports.verifyUserAuth)(req);
                if (!publicLibrary.isAuthorized(verifiedPL)) {
                    res.writeHead(404, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Not Found' }));
                    return;
                }
                if (pathname === '/api/public-library/summary' && req.method === 'GET') {
                    const pub = publicLibrary.readConfig();
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    // [v2.2 多源] 附启用的源清单(前端副行源名标注/源状态;error 源在前端隐藏)
                    res.end(JSON.stringify({ success: true, data: { name: pub.name, scan: publicLibrary.scanStatus(), sources: publicLibrary.listSources().filter(s => s.enabled) } }));
                    return;
                }
                if (pathname === '/api/public-library/stats' && req.method === 'GET') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data: publicLibrary.stats() }));
                    return;
                }
                if (pathname === '/api/public-library/albums' && req.method === 'GET') {
                    const type = urlObj.searchParams.get('type') || 'newest';
                    const size = Math.min(parseInt(urlObj.searchParams.get('size')) || 50, 200); // [v2.2] 默认 50/页(spec ④;cap 200)
                    const offset = Math.max(0, parseInt(urlObj.searchParams.get('offset')) || 0);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data: publicLibrary.listAlbums({ type, size, offset }) }));
                    return;
                }
                if (pathname === '/api/public-library/album' && req.method === 'GET') {
                    const id = urlObj.searchParams.get('id') || '';
                    const r = publicLibrary.getAlbum(id);
                    if (!r) {
                        res.writeHead(404, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Not Found' }));
                    }
                    else {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data: r }));
                    }
                    return;
                }
                if (pathname === '/api/public-library/artists' && req.method === 'GET') {
                    const offset = Math.max(0, parseInt(urlObj.searchParams.get('offset')) || 0);
                    const limitRaw = urlObj.searchParams.get('limit');
                    const limit = limitRaw === '0' ? 0 : Math.min(parseInt(limitRaw) || 50, 500); // [v2.2] 默认 50/页(spec ④);显式 limit=0=不分页全量;cap 500
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data: publicLibrary.listArtists({ offset, limit }) }));
                    return;
                }
                if (pathname === '/api/public-library/artist' && req.method === 'GET') {
                    const id = urlObj.searchParams.get('id') || '';
                    const r = publicLibrary.getArtist(id);
                    if (!r) {
                        res.writeHead(404, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Not Found' }));
                    }
                    else {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data: r }));
                    }
                    return;
                }
                if (pathname === '/api/public-library/songs' && req.method === 'GET') {
                    const type = urlObj.searchParams.get('type') || 'recent';
                    const size = Math.min(parseInt(urlObj.searchParams.get('size')) || 100, 200); // [v2.2] 默认 100/页(spec ④;cap 200)
                    const offset = Math.max(0, parseInt(urlObj.searchParams.get('offset')) || 0); // [D10] 分页偏移,打通超 200 首
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data: publicLibrary.listSongs({ type, size, offset }) }));
                    return;
                }
                // 账号设置"显示公共曲库"个人开关(仅授权账号可见该行——未授权在上方门禁已 404)
                if (pathname === '/api/public-library/prefs' && req.method === 'GET') {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data: publicLibrary.getUserPrefs(verifiedPL) }));
                    return;
                }
                if (pathname === '/api/public-library/prefs' && req.method === 'POST') {
                    void readBody(req).then(body => {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data: publicLibrary.setUserPrefs(verifiedPL, JSON.parse(body || '{}')) }));
                    }).catch(e => {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    });
                    return;
                }
                // 家族内未匹配路径同 404(对未授权者路径枚举无差别)
                res.writeHead(404, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: false, message: 'Not Found' }));
                return;
            }
            // ---- 用户端:云曲库个人配额用量(登录即可见——云曲库是账号自有空间,不依赖公共曲库授权) ----
            if (pathname === '/api/cloud-library/quota' && req.method === 'GET') {
                const verifiedQ = (0, exports.verifyUserAuth)(req);
                if (!verifiedQ) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, data: publicLibrary.quotaInfo(verifiedQ) }));
                return;
            }
            // [1124 商业化] 当前登录用户权益(档位/端型/功能/配额)——两层门控骨架,只读查询
            if (pathname === '/api/license/instance' && req.method === 'GET') {
                // 轨1 服务级实例状态:不要求用户登录;骨架期 enforce 默认关,仅回传实例权益与吊销标注。
                const instEnt = resolveInstanceEntitlement();
                const enforce = !!(global.lx.config && global.lx.config.license && global.lx.config.license.enforce && global.lx.config.license.enforce.enabled);
                const data = instEnt
                    ? Object.assign({}, instEnt, { active: !instEnt.revoked })
                    : { plan: 'free', active: false, enforce, source: 'instance', fingerprint: instanceFingerprint() };
                res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
                res.end(JSON.stringify({ success: true, data }));
                return;
            }
            // [1126 轨1] 实例激活:服务级 license 绑本机实例指纹,离线本地落库;不占设备位、不写设备绑定表。
            if (pathname === '/api/license/instance/activate' && req.method === 'POST') {
                void readBody(req).then(body => {
                    try {
                        const parsed = JSON.parse(body || '{}');
                        const r = activateInstanceByKey(parsed.key, parsed.deviceName);
                        if (!r.ok) {
                            res.writeHead(r.status || 401, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ ok: false, reason: r.reason }));
                            return;
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: true, data: r.ent }));
                    } catch (e) {
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: false, reason: e.message }));
                    }
                });
                return;
            }
            // [1126 轨1] 解绑本机实例 license(清空实例记录;不影响设备绑定表)。
            if (pathname === '/api/license/instance/deactivate' && req.method === 'POST') {
                instanceCache = null;
                saveInstance();
                writeAudit('license.instance.deactivate', 'instance', '__instance__', {});
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ ok: true }));
                return;
            }
            if (pathname === '/api/license/entitlement' && req.method === 'GET') {
                const verifiedLic = (0, exports.verifyUserAuth)(req);
                if (!verifiedLic) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                const licUser = (global.lx.config.users || []).find(u => u.name === verifiedLic) || null;
                const persistentAuth = !!(licUser && licUser.licenseKey);
                let ent = licenseEntitlement.resolveEntitlement(licUser, global.lx.config);
                // [1126 轨1 派生] 账号无持久 licenseKey 时,若当前后台实例为未吊销 Pro,账号继承实例权益。
                // 临时派生:实例解绑 / 降级 / 吊销后即收回,不写入账号条目;实例为 free 或已吊销则不继承。
                let authSource = persistentAuth ? 'persistent' : 'temporary';
                if (!persistentAuth) {
                    const instEnt = resolveInstanceEntitlement();
                    if (instEnt && !instEnt.revoked && instEnt.plan && instEnt.plan !== 'free') {
                        ent = Object.assign({}, instEnt);
                        authSource = 'instance';
                    }
                }
                ent.persistent = persistentAuth;
                ent.authSource = authSource;
                collectUsage(verifiedLic).then(usage => {
                    ent.usage = usage;
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
                    res.end(JSON.stringify({ success: true, data: ent }));
                }).catch(() => {
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
                    res.end(JSON.stringify({ success: true, data: ent }));
                });
                return;
            }
            // [1124 商业化] 已登录用户激活授权码:码携带权益写入当前用户条目(离线校验,不接在线验签)
            if (pathname === '/api/license/redeem' && req.method === 'POST') {
                const verifiedR = (0, exports.verifyUserAuth)(req);
                if (!verifiedR) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { code } = JSON.parse(body || '{}');
                        const trimmed = String(code || '').trim();
                        if (!trimmed) {
                            res.writeHead(400, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: '授权码不能为空' }));
                            return;
                        }
                        const codeRec = lookupInviteByCode(trimmed);
                        if (!codeRec) {
                            res.writeHead(401, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: '授权码无效' }));
                            return;
                        }
                        if (codeRec.revoked) {
                            res.writeHead(401, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: '该授权码已被吊销' }));
                            return;
                        }
                        const already = (codeRec.uses || []).some(u => u.username === verifiedR);
                        if (already) {
                            res.writeHead(409, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: '该授权码已在当前账号激活' }));
                            return;
                        }
                        const maxUses = codeRec.maxUses || 1;
                        if ((codeRec.uses || []).length >= maxUses) {
                            res.writeHead(401, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: '授权码已用完' }));
                            return;
                        }
                        const inv = codeRec;
                        const idx = (global.lx.config.users || []).findIndex(u => u.name === verifiedR);
                        if (idx === -1) {
                            res.writeHead(404, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: '用户不存在' }));
                            return;
                        }
                        const user = global.lx.config.users[idx];
                        const codePlan = licenseEntitlement.TIER_IDS.includes(inv.plan) ? inv.plan : 'free';
                        const codeExpireAt = Number(inv.planExpireAt) > 0 ? Number(inv.planExpireAt) : null;
                        const codeEntitlements = Array.isArray(inv.entitlements) ? inv.entitlements.filter(f => typeof f === 'string' && licenseEntitlement.FEATURE_CODES.includes(f)).slice(0, 50) : [];
                        const codeClientTypes = Array.isArray(inv.clientTypes) ? inv.clientTypes.filter(x => licenseEntitlement.CLIENT_TYPES.includes(x)) : [];
                        const codeOrderRef = String(inv.orderRef || '').slice(0, 60);
                        // 骨架期:码权益整体覆盖当前条目;叠加时长/补差升级规则待拍板
                        user.plan = codePlan;
                        user.planExpireAt = codeExpireAt;
                        user.entitlements = codeEntitlements;
                        user.clientTypes = codeClientTypes;
                        user.licenseKey = trimmed;
                        user.orderRef = codeOrderRef;
                        inv.uses = inv.uses || [];
                        inv.uses.push({ username: verifiedR, at: Date.now() });
                        saveUsers();
                        saveInviteCodes();
                        writeAudit('license.redeem', verifiedR, verifiedR, { plan: codePlan, licenseKey: trimmed, orderRef: codeOrderRef, entitlements: codeEntitlements });
                        const newEnt = licenseEntitlement.resolveEntitlement(user, global.lx.config);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, data: newEnt }));
                    } catch (e) {
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message || '激活失败' }));
                    }
                });
                return;
            }
            // [1125 商业化打通 KAI] /api/license/activate: RN 端 NM- 签名码激活(Ed25519 验签+设备绑定+吊销+写用户条目)
            if (pathname === '/api/license/activate' && req.method === 'POST') {
                void readBody(req).then(body => {
                    try {
                        const parsed = JSON.parse(body || '{}');
                        const { key, installId, deviceName, username } = parsed;
                        const codeStr = String(key || '').trim().replace(/^NM-/i, ''); // 1125 strip NM- prefix
                        const devId = String(installId || '').trim().slice(0, 64);
                        if (!codeStr || codeStr.length < 10 || !devId) {
                            res.writeHead(400, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ ok: false, reason: '参数不完整' }));
                            return;
                        }
                        // 端型枚举校验;缺省兜底 desktop(兼容旧客户端)。
                        let clientType = String(parsed.clientType || '').trim();
                        if (!licenseEntitlement.CLIENT_TYPES.includes(clientType)) clientType = 'desktop';
                        const actUser = String(username || '').trim().slice(0, 60);
                        const pubkeyB64 = String(global.lx.config['license.pubkey'] || 'HyIqRVL7ag6xZtKb8+ZKFXuzokVjL3jBPt6ppzt/4qU=');
                        const payload = licenseActivateVerify(codeStr, pubkeyB64);
                        if (!payload) {
                            res.writeHead(401, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ ok: false, reason: '兑换码无效（签名校验未通过）' }));
                            return;
                        }
                        // 对齐新四档 free/tier2/tier3/tier4;旧枚举兜底 free。
                        const tier = licenseEntitlement.TIER_IDS.includes(payload.tier) ? payload.tier : 'free';
                        const ent = licenseEntitlement.resolveEntitlement({ plan: tier }, global.lx.config);
                        if (!licenseEntitlement.canAccessClient(ent, clientType)) {
                            res.writeHead(403, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ ok: false, reason: '该端型未在当前档位开放，请升级档位' }));
                            return;
                        }
                        const expMs = Number(payload.exp) || 0;
                        if (expMs > 0 && expMs <= Date.now()) {
                            res.writeHead(401, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ ok: false, reason: '兑换码已过期' }));
                            return;
                        }
                        const revoked = loadRevoked();
                        if (licenseGuard.isRevoked(revoked, { licenseKey: codeStr, username: actUser })) {
                            res.writeHead(403, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ ok: false, reason: '该授权码已被吊销' }));
                            return;
                        }
                        const bindings = loadBindings();
                        const exist = licenseGuard.findBinding(bindings, codeStr, devId);
                        // 设备位按端型细分(hd/tv 共享池);-1=不限,0=该端不开放。
                        const cap = licenseEntitlement.getDeviceCap(ent, clientType);
                        if (!exist && cap === 0) {
                            res.writeHead(403, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ ok: false, reason: '该端型不支持设备绑定' }));
                            return;
                        }
                        if (!exist && cap > 0) {
                            const used = licenseGuard.countBindingsByType(codeStr, bindings, clientType);
                            if (used >= cap) {
                                res.writeHead(409, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ ok: false, reason: '设备数已达上限（' + cap + ' 台），请先解绑旧设备或升级档位' }));
                                return;
                            }
                        }
                        if (!exist) {
                            bindings.push(licenseGuard.normalizeBinding({
                                licenseKey: codeStr, username: actUser, deviceId: devId,
                                clientType, deviceName: String(deviceName || '').slice(0, 60),
                            }));
                            saveBindings();
                        } else {
                            exist.lastSeenAt = Date.now();
                            exist.seenCount = (Number(exist.seenCount) || 0) + 1;
                            if (clientType && !exist.clientType) exist.clientType = clientType;
                            if (actUser && !exist.username) exist.username = actUser;
                            saveBindings();
                        }
                        writeAudit('license.activate', 'rn-activate', actUser, { tier, clientType, deviceId: devId, bound: !exist });
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({
                            ok: true,
                            ent: {
                                plan: ent.plan, tier: ent.tier, clientTypes: ent.clientTypes,
                                features: ent.features, devicesByType: ent.devicesByType, quotas: ent.quotas,
                            },
                        }));
                    } catch (e) {
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ok: false, reason: e.message || '激活失败' }));
                    }
                });
                return;
            }
            // [1124 商业化] 套餐档位骨架(公开,供套餐对比;付费档为配置占位)
            if (pathname === '/api/license/tiers' && req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache, no-store, must-revalidate' });
                res.end(JSON.stringify({ success: true, data: licenseEntitlement.tierSummary(global.lx.config) }));
                return;
            }
            // [New] Batch Move Files between folders
            if (pathname === '/api/music/cache/move' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401);
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { filenames } = JSON.parse(body);
                        if (!filenames)
                            throw new Error('Missing filenames');
                        const fileList = Array.isArray(filenames) ? filenames : [filenames];
                        const result = await fileCache.switchFolder(fileList, username);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, ...result }));
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end(e.message);
                    }
                });
                return;
            }
            // [New] WebDAV/Base Location switch
            if (pathname === '/api/music/cache/switch-base' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401);
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { filenames } = JSON.parse(body);
                        if (!filenames)
                            throw new Error('Missing filenames');
                        const fileList = Array.isArray(filenames) ? filenames : [filenames];
                        const result = await fileCache.switchBaseLocation(fileList, username);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, ...result }));
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end(e.message);
                    }
                });
                return;
            }
            // 10. Update Metadata (Batch)
            if (pathname === '/api/music/cache/updateMetadata' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { filenames } = JSON.parse(body);
                        if (!filenames)
                            throw new Error('Missing filenames');
                        const fileList = Array.isArray(filenames) ? filenames : [filenames];
                        const result = await fileCache.batchUpdateMetadata(fileList, username);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, ...result }));
                    }
                    catch (e) {
                        res.writeHead(400);
                        res.end(e.message);
                    }
                });
                return;
            }
            // [新增] Embed Lyric into Audio File Tags (USLT)
            if (pathname === '/api/music/cache/embedLyric' && req.method === 'POST') {
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { filenames } = JSON.parse(body);
                        if (!filenames || !Array.isArray(filenames))
                            throw new Error('Missing filenames');
                        let successCount = 0;
                        let skippedCount = 0;
                        let failCount = 0;
                        const details = [];
                        for (const filename of filenames) {
                            let filePath = '';
                            let folder = 'cache';
                            // 在 cache 和 music 两个目录中查找文件
                            for (const f of ['cache', 'music']) {
                                const dir = fileCache.getCacheDir(username, f === 'music');
                                const candidate = node_path_1.default.join(dir, filename);
                                if (node_fs_1.default.existsSync(candidate)) {
                                    filePath = candidate;
                                    folder = f;
                                    break;
                                }
                            }
                            if (!filePath) {
                                details.push({ filename, status: 'fail', reason: '文件不存在' });
                                failCount++;
                                continue;
                            }
                            try {
                                const indexItem = fileCache.getIndexItemByFilename(filename, username);
                                if (indexItem?.metadataWritable === false) {
                                    details.push({ filename, status: 'fail', reason: indexItem.embedLyricError || indexItem.metadataError || '当前音频容器不支持嵌入歌词，外置歌词文件仍可正常使用' });
                                    failCount++;
                                    continue;
                                }
                                // 检查是否已有 USLT 歌词（已有则跳过）
                                const { MusicTagger: MT } = require('music-tag-native');
                                let checkTagger;
                                let existingLyrics = '';
                                try {
                                    checkTagger = new MT();
                                    checkTagger.loadPath(filePath);
                                    existingLyrics = checkTagger.lyrics || '';
                                }
                                catch (checkError) {
                                    const unsupportedStatus = fileCache.getAudioMetadataUnsupportedStatus(filePath);
                                    fileCache.setIndexEmbedLyric(filename, username, false, {
                                        audioContainer: unsupportedStatus.audioContainer,
                                        metadataWritable: false,
                                        metadataError: unsupportedStatus.error,
                                        embedLyricError: unsupportedStatus.error,
                                    });
                                    details.push({ filename, status: 'fail', reason: unsupportedStatus.error || '当前音频容器不支持嵌入歌词，外置歌词文件仍可正常使用' });
                                    failCount++;
                                    continue;
                                }
                                finally {
                                    try {
                                        if (checkTagger)
                                            checkTagger.dispose();
                                    }
                                    catch (e) { }
                                }
                                if (existingLyrics && existingLyrics.trim().length > 10) {
                                    details.push({ filename, status: 'skipped', reason: '已有歌词标签' });
                                    skippedCount++;
                                    continue;
                                }
                                // 从索引中获取 songInfo（索引条目本身就包含 source/songmid 等字段）
                                const songInfo = indexItem;
                                // 优先读同名 .lrc 文件
                                const ext = node_path_1.default.extname(filename);
                                const baseName = filename.slice(0, filename.length - ext.length);
                                const lrcFilename = baseName + '.lrc';
                                const dir = fileCache.getCacheDir(username, folder === 'music');
                                const lrcPath = node_path_1.default.join(dir, lrcFilename);
                                let lyricText = null;
                                if (node_fs_1.default.existsSync(lrcPath)) {
                                    lyricText = node_fs_1.default.readFileSync(lrcPath, 'utf8');
                                    console.log(`[EmbedLyric] Using local .lrc for: ${filename}`);
                                }
                                else if (songInfo && songInfo.source && songInfo.source !== 'unknown') {
                                    // 没有 .lrc 文件，尝试通过 SDK 获取
                                    const lyricFetcherFn = fileCache.getLyricFetcher();
                                    if (lyricFetcherFn) {
                                        lyricText = await lyricFetcherFn(songInfo);
                                    }
                                    if (lyricText) {
                                        console.log(`[EmbedLyric] Fetched lyric from SDK for: ${filename}`);
                                    }
                                }
                                if (!lyricText) {
                                    details.push({ filename, status: 'fail', reason: '无法获取歌词' });
                                    failCount++;
                                    continue;
                                }
                                const embedResult = fileCache.embedLyricsIntoFile(filePath, lyricText);
                                fileCache.setIndexEmbedLyric(filename, username, embedResult.hasEmbedLyric, {
                                    audioContainer: embedResult.audioContainer,
                                    metadataWritable: embedResult.metadataWritable,
                                    metadataError: embedResult.metadataWritable ? undefined : embedResult.error,
                                    embedLyricError: embedResult.error,
                                });
                                if (!embedResult.success) {
                                    details.push({ filename, status: 'fail', reason: embedResult.error || '歌词标签写入后校验失败，外置歌词文件仍可正常使用' });
                                    failCount++;
                                    continue;
                                }
                                details.push({ filename, status: 'success' });
                                successCount++;
                                console.log(`[EmbedLyric] Embedded lyric for: ${filename}`);
                            }
                            catch (itemErr) {
                                details.push({ filename, status: 'fail', reason: itemErr.message || '未知错误' });
                                failCount++;
                            }
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, successCount, skippedCount, failCount, details }));
                    }
                    catch (e) {
                        res.writeHead(400, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message }));
                    }
                });
                return;
            }
            // 11. Link Unindexed Local File
            if (pathname === '/api/music/cache/link' && req.method === 'POST') {
                const verified = (0, exports.verifyUserAuth)(req);
                if (!verified) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { filename, songInfo } = JSON.parse(body);
                        if (!filename || !songInfo) {
                            res.writeHead(400);
                            res.end('Missing params');
                            return;
                        }
                        const result = await fileCache.linkLocalFile(filename, songInfo, verified);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(result));
                    }
                    catch (e) {
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message || 'Linking failed' }));
                    }
                });
                return;
            }
            // 12. Identify Local File (AcoustID)
            if (pathname === '/api/music/identify' && req.method === 'POST') {
                const verified = (0, exports.verifyUserAuth)(req);
                if (!verified) {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { filename, folder } = JSON.parse(body);
                        if (!filename) {
                            res.writeHead(400);
                            res.end('Missing filename');
                            return;
                        }
                        const { identifyLocalSong } = require('./utils/identify');
                        const username = verified;
                        const dir = folder === 'custom'
                            ? customMusicManager.getCustomMusicDir(username)
                            : fileCache.getCacheDir(username, folder === 'music');
                        if (!dir) {
                            res.writeHead(404, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false, message: 'Directory not found' }));
                            return;
                        }
                        const filePath = node_path_1.default.join(dir, filename); // [Fix] Allow subfolders
                        if (!node_fs_1.default.existsSync(filePath)) {
                            throw new Error('文件不存在: ' + filename);
                        }
                        const results = await identifyLocalSong(filePath);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, results }));
                    }
                    catch (e) {
                        console.error('[Identify] Error:', e.message);
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: e.message || 'Identification failed' }));
                    }
                });
                return;
            }
            // [Gate 2026-09-14] 音源接口登录门:nm_auth query 兜底(audio 标签带不了 header,媒体代理专用)
            if (NM_MUSIC_AUTH_PATHS.has(pathname)) {
                const nmAuthUser = (0, exports.verifyUserAuth)(req) || (urlObj.searchParams.get('nm_auth') ? (0, exports.verifyUserAuth)(req, urlObj.searchParams.get('nm_auth')) : null);
                // [lx166 laoban 0923] 第三方媒体库不依赖服务器账号:download 匿名放行当且仅当带 h= 自有鉴权头
                // (Emby Token/WebDAV Basic 由前端携带;服务器只做转发,凭据属于用户自己的媒体库)。
                // 无 h= 的匿名 download 仍 401(防止变成任意 URL 开放代理/SSRF)。
                const mediaLibAnon = pathname === '/api/music/download' && !!urlObj.searchParams.get('h');
                if (!nmAuthUser && !mediaLibAnon) {
                    log4js_1.tokenLog.warn(`[MusicGate] 401 ${pathname} from ${(0, tools_1.getIP)(req)}`);
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '请先登录账号' }));
                    return;
                }
            }
            // [New] Fetch Lyrics
            if (pathname === '/api/music/lyric' && req.method === 'GET') {
                const source = urlObj.searchParams.get('source');
                // [Optimization] Accept multiple ID param names for better client compatibility
                let songmid = urlObj.searchParams.get('songmid') || urlObj.searchParams.get('songId') || urlObj.searchParams.get('id');
                if (!source || !songmid) {
                    res.writeHead(400);
                    res.end('Missing source or songmid');
                    return;
                }
                // [Fix] Normalize ID by stripping source prefix if present (e.g., "tx_001..." -> "001...")
                const sourcePrefix = `${source}_`;
                if (songmid.startsWith(sourcePrefix)) {
                    songmid = songmid.slice(sourcePrefix.length);
                }
                // [优化] 先检查本地 .lrc 文件缓存，命中则直接返回，无需网络请求（断网也可用）
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === 'default';
                let lyricUsername = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (verified)
                        lyricUsername = verified;
                }
                const localLyricResult = fileCache.checkLyricCache({
                    source,
                    songmid,
                    id: urlObj.searchParams.get('songId') || urlObj.searchParams.get('id') || songmid,
                    name: urlObj.searchParams.get('name') || '',
                    singer: urlObj.searchParams.get('singer') || '',
                }, lyricUsername);
                if (localLyricResult.exists && localLyricResult.content) {
                    console.log(`[Lyric] 命中本地 .lrc 缓存: ${source}_${songmid}`);
                    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=86400' });
                    res.end(JSON.stringify({ ...localLyricResult.content, _fromLocalCache: true }));
                    return;
                }
                try {
                    if (!musicSdk[source]) {
                        throw new Error('Source not supported');
                    }
                    // console.log('[Lyric] Fetching lyric for:', source, songmid)
                    // Construct complete songInfo object for SDK compatibility
                    // KuGou (kg) needs: name, hash, interval
                    // MiGu (mg) needs: copyrightId, lrcUrl, mrcUrl, trcUrl (优先，避免调用getMusicInfo API)
                    const songInfo = {
                        songmid,
                        name: urlObj.searchParams.get('name') || '',
                        singer: urlObj.searchParams.get('singer') || '',
                        hash: urlObj.searchParams.get('hash') || '',
                        interval: urlObj.searchParams.get('interval') || '',
                        copyrightId: urlObj.searchParams.get('copyrightId') || '',
                        albumId: urlObj.searchParams.get('albumId') || '',
                        lrcUrl: urlObj.searchParams.get('lrcUrl') || '',
                        mrcUrl: urlObj.searchParams.get('mrcUrl') || '',
                        trcUrl: urlObj.searchParams.get('trcUrl') || ''
                    };
                    const requestObj = musicSdk[source].getLyric(songInfo);
                    const lyricInfo = await requestObj.promise;
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Cache-Control': 'public, max-age=86400' // Cache lyrics for 1 day
                    });
                    res.end(JSON.stringify(lyricInfo));
                }
                catch (err) {
                    console.error('[Lyric] Fetch error:', source, songmid, err.message || err);
                    // [Fallback] 网络请求失败时，再次尝试本地 .lrc 文件（防止 Step2 miss 但物理文件存在的情况）
                    const fallbackResult = fileCache.checkLyricCache({
                        source,
                        songmid,
                        id: urlObj.searchParams.get('songId') || urlObj.searchParams.get('id') || songmid,
                        name: urlObj.searchParams.get('name') || '',
                        singer: urlObj.searchParams.get('singer') || '',
                    }, lyricUsername);
                    if (fallbackResult.exists && fallbackResult.content) {
                        console.log(`[Lyric] 网络失败，fallback 到本地 .lrc: ${source}_${songmid}`);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ ...fallbackResult.content, _fromLocalCache: true }));
                        return;
                    }
                    // Avoid circular structure error - only send message
                    res.writeHead(500, { 'Content-Type': 'text/plain' });
                    res.end(err.message || 'Failed to fetch lyric');
                }
                return;
            }
            // [新增] File Cache Lyric APIs
            if (pathname === '/api/music/cache/lyric' && req.method === 'GET') {
                const source = urlObj.searchParams.get('source');
                const songmid = urlObj.searchParams.get('songmid') || urlObj.searchParams.get('songId') || urlObj.searchParams.get('id');
                const songId = urlObj.searchParams.get('songId') || urlObj.searchParams.get('id');
                const reqUsername = req.headers['x-user-name'] || '';
                const isPublic = !reqUsername || reqUsername === 'default';
                let username = '_open';
                if (!isPublic) {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    username = verified;
                }
                if (!source || (!songmid && !songId)) {
                    res.writeHead(400);
                    res.end('Missing source or songmid');
                    return;
                }
                const name = urlObj.searchParams.get('name') || '';
                const singer = urlObj.searchParams.get('singer') || '';
                const result = fileCache.checkLyricCache({ source, songmid, id: songId, name, singer }, username);
                if (result.exists) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, data: result.content }));
                }
                else {
                    res.writeHead(404, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: 'Not found in cache' }));
                }
                return;
            }
            if (pathname === '/api/music/cache/lyric' && req.method === 'POST') {
                void readBody(req).then(body => {
                    try {
                        const { songInfo, lyricsObj, enableOnlyDownloadMode } = JSON.parse(body);
                        const reqUsername = req.headers['x-user-name'] || '';
                        const isPublic = !reqUsername || reqUsername === 'default';
                        let username = '_open';
                        if (!isPublic) {
                            const verified = (0, exports.verifyUserAuth)(req);
                            if (!verified) {
                                res.writeHead(401, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                                return;
                            }
                            username = verified;
                        }
                        if (!songInfo || !lyricsObj) {
                            res.writeHead(400);
                            res.end('Missing parameters');
                            return;
                        }
                        let success = false;
                        if (songInfo?.folder === 'custom') {
                            success = customMusicManager.saveCustomLyricCache(songInfo, lyricsObj, username);
                        }
                        else {
                            success = fileCache.saveLyricCache(songInfo, lyricsObj, username, !!enableOnlyDownloadMode);
                            if (!success) {
                                // 如果在常规缓存没找到，尝试在自定义目录匹配
                                success = customMusicManager.saveCustomLyricCache(songInfo, lyricsObj, username);
                            }
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success }));
                    }
                    catch (e) {
                        res.writeHead(500);
                        res.end('Server internal error');
                    }
                });
                return;
            }
            // [新增] Download Proxy API
            if (pathname === '/api/music/download' && req.method === 'GET') {
                const urlStr = urlObj.searchParams.get('url');
                const filename = urlObj.searchParams.get('filename') || 'download.mp3';
                const isInline = urlObj.searchParams.get('inline') === '1';
                if (!urlStr) {
                    res.writeHead(400);
                    res.end('Missing url param');
                    return;
                }
                try {
                    // [v3.31 2026-09-21] h= 自定义鉴权头(WebDAV Basic / Emby Token 等浏览器 audio 标签带不了的头,服务端代为转发上游)
                    // 仅放行安全键名子集;本路由已有 nm_auth 登录门,不扩大匿名面
                    let extraHeaders = null;
                    const hParam = urlObj.searchParams.get('h');
                    if (hParam) {
                        try {
                            const parsedH = JSON.parse(hParam);
                            if (parsedH && typeof parsedH === 'object' && !Array.isArray(parsedH)) {
                                extraHeaders = {};
                                for (const hk of Object.keys(parsedH)) {
                                    const hv = parsedH[hk];
                                    if (/^[A-Za-z0-9-]+$/.test(hk) && typeof hv === 'string' && hv.length < 4096) {
                                        extraHeaders[hk] = hv;
                                    }
                                }
                                if (!Object.keys(extraHeaders).length) extraHeaders = null;
                            }
                        }
                        catch { /* 非法 h 忽略,按无头处理 */ }
                    }
                    const isTaggingMode = urlObj.searchParams.get('tag') === '1';
                    const taskId = urlObj.searchParams.get('taskId');
                    console.log(`[DownloadProxy] Fetching: ${urlStr} (Tagging: ${isTaggingMode}, TaskId: ${taskId})`);
                    // 使用原生 http/https 模块以获得最高的流媒体转发性能
                    const http = require('http');
                    const https = require('https');
                    // Manual redirect handling for maximum control and stability
                    const doFetch = (targetUrl, attempt) => {
                        if (attempt > 5) {
                            console.error('[DownloadProxy] Too many redirects');
                            if (!res.headersSent) {
                                res.writeHead(502);
                                res.end('Too Many Redirects');
                            }
                            return;
                        }
                        try {
                            const parsedUrl = new URL(targetUrl);
                            const options = {
                                method: 'GET',
                                headers: {
                                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                                    'Referer': parsedUrl.origin,
                                    ...(extraHeaders || {})                                }
                            };
                            // 转发 Range 请求头，以支持播放器的快进和拖拽
                            if (req.headers['range']) {
                                options.headers['Range'] = req.headers['range'];
                            }
                            const lib = parsedUrl.protocol === 'https:' ? https : http;
                            const proxyReq = lib.request(targetUrl, options, (proxyRes) => {
                                // 处理重定向
                                if ([301, 302, 303, 307, 308].includes(proxyRes.statusCode)) {
                                    const location = proxyRes.headers.location;
                                    if (location) {
                                        const nextUrl = location.startsWith('http') ? location : new URL(location, targetUrl).href;
                                        doFetch(nextUrl, attempt + 1);
                                        return;
                                    }
                                }
                                // 处理最终响应
                                let contentType = proxyRes.headers['content-type'] || 'application/octet-stream';
                                if (contentType.includes('audio/') || contentType.includes('video/')) {
                                    contentType = contentType.split(';')[0].trim();
                                }
                                const headers = {
                                    'Content-Type': contentType,
                                    'Access-Control-Allow-Origin': '*',
                                };
                                if (proxyRes.headers['content-length'])
                                    headers['Content-Length'] = proxyRes.headers['content-length'];
                                if (proxyRes.headers['accept-ranges'])
                                    headers['Accept-Ranges'] = proxyRes.headers['accept-ranges'];
                                if (proxyRes.headers['content-range'])
                                    headers['Content-Range'] = proxyRes.headers['content-range'];
                                if (!isInline) {
                                    headers['Content-Disposition'] = `attachment; filename="${encodeURIComponent(filename)}"`;
                                }
                                // [Unified metadata] Tagging support for browser download
                                // NOTE: Local fetch from browser often sends Range: bytes=0- for full download
                                const rangeHeader = req.headers['range'];
                                const isFullRange = rangeHeader === 'bytes=0-';
                                if (isTaggingMode && (!rangeHeader || isFullRange)) {
                                    const songName = urlObj.searchParams.get('name') || '';
                                    const artist = urlObj.searchParams.get('singer') || '';
                                    const album = urlObj.searchParams.get('album') || '';
                                    const imageUrl = urlObj.searchParams.get('pic') || '';
                                    // [新增] 浏览器下载歌词嵌入参数
                                    const embedLyric = urlObj.searchParams.get('lyric') === '1';
                                    const lyricSource = urlObj.searchParams.get('source') || '';
                                    const lyricSongmid = urlObj.searchParams.get('songmid') || '';
                                    const lyricHash = urlObj.searchParams.get('hash') || '';
                                    const lyricInterval = urlObj.searchParams.get('interval') || '';
                                    const chunks = [];
                                    let received = 0;
                                    const total = parseInt(proxyRes.headers['content-length'] || '0', 10);
                                    let lastSpeedAt = Date.now();
                                    let lastSpeedBytes = 0;
                                    let currentSpeed = 0;
                                    if (taskId) {
                                        fileCache.cacheProgress.set(taskId, { progress: 0, status: 'downloading', total, received: 0, speed: 0, updatedAt: Date.now() });
                                    }
                                    proxyRes.on('data', (c) => {
                                        chunks.push(c);
                                        if (taskId) {
                                            received += c.length;
                                            const now = Date.now();
                                            if (now - lastSpeedAt >= 1000) {
                                                currentSpeed = Math.max(0, (received - lastSpeedBytes) / ((now - lastSpeedAt) / 1000));
                                                lastSpeedAt = now;
                                                lastSpeedBytes = received;
                                            }
                                            const progress = total > 0 ? Math.round((received / total) * 100) : 0;
                                            fileCache.cacheProgress.set(taskId, { progress, status: 'downloading', total, received, speed: currentSpeed, updatedAt: now });
                                        }
                                    });
                                    proxyRes.on('end', async () => {
                                        if (taskId) {
                                            fileCache.cacheProgress.set(taskId, { progress: 100, status: 'tagging', total, received, speed: 0, updatedAt: Date.now() });
                                        }
                                        const finishProgress = () => {
                                            if (!taskId)
                                                return;
                                            fileCache.cacheProgress.set(taskId, { progress: 100, status: 'finished', total: total || received, received, speed: 0, updatedAt: Date.now() });
                                            setTimeout(() => fileCache.cacheProgress.delete(taskId), 30000);
                                        };
                                        let tempPath = '';
                                        let tagger = null;
                                        try {
                                            const buffer = Buffer.concat(chunks);
                                            if (buffer.length < 100)
                                                throw new Error('File too small, possibly invalid');
                                            // Use filename extension for temp file so MusicTagger can identify container format
                                            const ext = node_path_1.default.extname(filename) || '.mp3';
                                            tempPath = node_path_1.default.join(node_os_1.default.tmpdir(), `lx_tag_${Date.now()}_${node_crypto_1.default.randomBytes(8).toString('hex')}${ext}`);
                                            node_fs_1.default.writeFileSync(tempPath, new Uint8Array(buffer));
                                            tagger = new MusicTagger();
                                            tagger.loadPath(tempPath);
                                            if (songName)
                                                tagger.title = songName;
                                            if (artist)
                                                tagger.artist = artist;
                                            if (album)
                                                tagger.album = album;
                                            if (imageUrl) {
                                                try {
                                                    let imgBuf = null;
                                                    if (imageUrl.startsWith('http')) {
                                                        const imgResp = await global.fetch(imageUrl);
                                                        if (imgResp.ok)
                                                            imgBuf = Buffer.from(await imgResp.arrayBuffer());
                                                    }
                                                    else if (imageUrl.startsWith('/api')) {
                                                        // 内部 API 请求，使用请求头中的 host
                                                        const hostLabel = req.headers.host || '127.0.0.1:2026';
                                                        const internalUrl = `http://${hostLabel}${imageUrl}`;
                                                        const imgResp = await global.fetch(internalUrl);
                                                        if (imgResp.ok)
                                                            imgBuf = Buffer.from(await imgResp.arrayBuffer());
                                                    }
                                                    if (imgBuf && imgBuf.length > 0) {
                                                        try {
                                                            // music-tag-native signature: (mime, data, type)
                                                            tagger.pictures = [new MetaPicture('image/jpeg', new Uint8Array(imgBuf), 'Cover')];
                                                        }
                                                        catch (picErr) {
                                                            console.warn('[DownloadProxy] MetaPicture creation failed:', picErr);
                                                        }
                                                    }
                                                }
                                                catch (e) {
                                                    console.warn('[DownloadProxy] Picture fetch/embed failed:', imageUrl, e.message);
                                                }
                                            }
                                            // [新增] 嵌入歌词 USLT 标签：SDK 返回 { promise, cancel }，必须 await .promise
                                            if (embedLyric && lyricSource && lyricSongmid && musicSdk[lyricSource]?.getLyric) {
                                                try {
                                                    const lyricReqObj = musicSdk[lyricSource].getLyric({
                                                        songmid: lyricSongmid,
                                                        name: songName,
                                                        singer: artist,
                                                        hash: lyricHash,
                                                        interval: lyricInterval,
                                                    });
                                                    const lyricResult = await lyricReqObj.promise;
                                                    const lyricText = lyricResult?.lyric || lyricResult?.lrc || '';
                                                    if (lyricText)
                                                        tagger.lyrics = lyricText;
                                                }
                                                catch (e) { /* 歌词获取失败不影响下载 */ }
                                            }
                                            tagger.save();
                                            console.log('[DownloadProxy] Metadata saved successfully for:', songName);
                                            tagger.dispose();
                                            tagger = null;
                                            const tagged = node_fs_1.default.readFileSync(tempPath);
                                            headers['Content-Length'] = tagged.length.toString();
                                            if (!res.headersSent) {
                                                res.writeHead(200, headers);
                                                res.end(tagged);
                                            }
                                            finishProgress();
                                        }
                                        catch (e) {
                                            if (!res.headersSent) {
                                                res.writeHead(200, headers);
                                                res.end(Buffer.concat(chunks));
                                            }
                                            finishProgress();
                                        }
                                        finally {
                                            if (tagger)
                                                tagger.dispose();
                                            if (tempPath)
                                                node_fs_1.default.unlink(tempPath, () => { });
                                        }
                                    });
                                    return;
                                }
                                if (!res.headersSent) {
                                    res.writeHead(proxyRes.statusCode || 200, headers);
                                    proxyRes.pipe(res);
                                }
                            });
                            proxyReq.on('error', (err) => {
                                console.error('[DownloadProxy] Request Error:', err);
                                if (!res.headersSent) {
                                    res.writeHead(502);
                                    res.end('Request Error');
                                }
                            });
                            // 如果客户端（浏览器）中止了请求（例如：用户拖拽进度条、切换歌曲等），应该立刻销毁上游的下载请求，防止持续占用服务器下行带宽
                            req.on('close', () => {
                                if (!proxyReq.destroyed) {
                                    proxyReq.destroy();
                                }
                            });
                            proxyReq.end();
                        }
                        catch (err) {
                            console.error('[DownloadProxy] Try Error:', err);
                            if (!res.headersSent) {
                                res.writeHead(500);
                                res.end('Internal Server Error');
                            }
                        }
                    };
                    // Start the fetch process
                    doFetch(urlStr, 0);
                }
                catch (err) {
                    console.error('[DownloadProxy] Error:', err);
                    res.writeHead(500);
                    res.end('Server Error');
                }
                return;
            }
            if (pathname === '/api/data/delete-playlist' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { username, playlistId } = JSON.parse(body);
                        // 检查用户是否存在
                        if (!global.lx.config.users.some(u => u.name === username)) {
                            res.writeHead(404);
                            res.end('User not found');
                            return;
                        }
                        const userSpace = (0, user_1.getUserSpace)(username);
                        const listManage = userSpace.listManage;
                        // 删除歌单
                        await listManage.listDataManage.userListsRemove([playlistId]);
                        // 创建快照
                        await listManage.createSnapshot();
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (err) {
                        res.writeHead(500);
                        res.end(err.message);
                    }
                });
                return;
            }
            // 删除歌曲
            if (pathname === '/api/data/delete-song' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { username, playlistId, songIndex } = JSON.parse(body);
                        // 检查用户是否存在
                        if (!global.lx.config.users.some(u => u.name === username)) {
                            res.writeHead(404);
                            res.end('User not found');
                            return;
                        }
                        const userSpace = (0, user_1.getUserSpace)(username);
                        const listManage = userSpace.listManage;
                        const listData = await listManage.getListData();
                        // 获取歌单
                        const playlist = listData.userList.find((list) => list.id === playlistId);
                        if (!playlist) {
                            res.writeHead(404);
                            res.end('Playlist not found');
                            return;
                        }
                        if (!playlist.list || songIndex >= playlist.list.length) {
                            res.writeHead(404);
                            res.end('Song not found');
                            return;
                        }
                        const songInfo = playlist.list[songIndex];
                        // 从歌单中删除歌曲
                        await listManage.listDataManage.listMusicRemove(playlistId, [songInfo.id]);
                        // 创建快照
                        await listManage.createSnapshot();
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (err) {
                        res.writeHead(500);
                        res.end(err.message);
                    }
                });
                return;
            }
            // 重命名歌单
            if (pathname === '/api/data/rename-playlist' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { username, playlistId, newName } = JSON.parse(body);
                        // 检查用户是否存在
                        if (!global.lx.config.users.some(u => u.name === username)) {
                            res.writeHead(404);
                            res.end('User not found');
                            return;
                        }
                        const userSpace = (0, user_1.getUserSpace)(username);
                        const listManage = userSpace.listManage;
                        const listData = await listManage.getListData();
                        // 查找歌单
                        const playlist = listData.userList.find((list) => list.id === playlistId);
                        if (!playlist) {
                            res.writeHead(404);
                            res.end('Playlist not found');
                            return;
                        }
                        // 更新歌单信息
                        await listManage.listDataManage.userListsUpdate([{
                                id: playlist.id,
                                name: newName,
                                source: playlist.source,
                                sourceListId: playlist.sourceListId,
                                locationUpdateTime: playlist.locationUpdateTime
                            }]);
                        // 创建快照
                        await listManage.createSnapshot();
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (err) {
                        res.writeHead(500);
                        res.end(err.message);
                    }
                });
                return;
            }
            // 批量删除歌曲
            if (pathname === '/api/data/batch-delete-songs' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { username, playlistId, songIndices } = JSON.parse(body);
                        // 检查用户是否存在
                        if (!global.lx.config.users.some(u => u.name === username)) {
                            res.writeHead(404);
                            res.end('User not found');
                            return;
                        }
                        const userSpace = (0, user_1.getUserSpace)(username);
                        const listManage = userSpace.listManage;
                        const listData = await listManage.getListData();
                        // 获取歌单
                        const playlist = listData.userList.find((list) => list.id === playlistId);
                        if (!playlist) {
                            res.writeHead(404);
                            res.end('Playlist not found');
                            return;
                        }
                        // 获取要删除的歌曲ID列表
                        const songIds = songIndices.map((index) => {
                            if (playlist.list && playlist.list[index]) {
                                const id = playlist.list[index].id;
                                return id;
                            }
                            return null;
                        }).filter((id) => id !== null);
                        if (songIds.length === 0) {
                            res.writeHead(400);
                            res.end('No valid songs selected');
                            return;
                        }
                        // 批量删除
                        await listManage.listDataManage.listMusicRemove(playlistId, songIds);
                        // 创建快照
                        await listManage.createSnapshot();
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (err) {
                        res.writeHead(500);
                        res.end(err.message);
                    }
                });
                return;
            }
            // [新增] Web播放器公共配置 API (无需鉴权)
            if (pathname === '/api/music/config' && req.method === 'GET') {
                res.writeHead(200, {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'no-cache'
                });
                res.end(JSON.stringify({
                    'player.enableAuth': global.lx.config['player.enableAuth'] || false,
                    'user.enablePublicRestriction': global.lx.config['user.enablePublicRestriction'] || false,
                    'user.enablePublicFavorites': global.lx.config['user.enablePublicFavorites'] || false,
                    'user.enablePublicNonAdminAccess': global.lx.config['user.enablePublicNonAdminAccess'] || false,
                    'user.enablePublicNonAdminLocalMusic': global.lx.config['user.enablePublicNonAdminLocalMusic'] || false,
                    'user.enablePublicNonAdminBrowserDownload': global.lx.config['user.enablePublicNonAdminBrowserDownload'] ?? true,
                    'user.enablePublicNonAdminServerCache': global.lx.config['user.enablePublicNonAdminServerCache'] ?? false,
                    'source.autoUpdate': global.lx.config['source.autoUpdate'] !== false
                }));
                return;
            }
            // [新增] Web播放器认证 API（颁发 HttpOnly Cookie Session）
            if (pathname === '/api/music/auth' && req.method === 'POST') {
                void readBody(req).then(body => {
                    try {
                        const { password } = JSON.parse(body);
                        const correctPassword = global.lx.config['player.password'] || '';
                        if (password === correctPassword) {
                            const sessionId = generateSessionId();
                            playerSessions.set(sessionId, { createdAt: Date.now() });
                            log4js_1.loginLog.info(`Player login success from ${ip}`);
                            res.writeHead(200, {
                                'Content-Type': 'application/json',
                                'Set-Cookie': `${SESSION_COOKIE_NAME}=${sessionId}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${SESSION_TTL / 1000}`
                            });
                            res.end(JSON.stringify({ success: true }));
                        }
                        else {
                            log4js_1.loginLog.warn(`Player login failed from ${ip}`);
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify({ success: false }));
                        }
                    }
                    catch (err) {
                        res.writeHead(500);
                        res.end(JSON.stringify({ success: false, error: err.message }));
                    }
                });
                return;
            }
            // [新增] Web播放器登出 API（清除 Session Cookie）
            if (pathname === '/api/music/auth/logout' && req.method === 'POST') {
                const cookies = parseCookies(req.headers['cookie']);
                const sessionId = cookies[SESSION_COOKIE_NAME];
                if (sessionId)
                    playerSessions.delete(sessionId);
                res.writeHead(200, {
                    'Content-Type': 'application/json',
                    'Set-Cookie': `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0`
                });
                res.end(JSON.stringify({ success: true }));
                return;
            }
            // [新增] Web播放器认证状态检查 API
            if (pathname === '/api/music/auth/verify' && req.method === 'GET') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ valid: checkPlayerAuth(req) }));
                return;
            }
            // [新增] 音乐搜索 API
            if (pathname === '/api/music/search' && req.method === 'GET') {
                const name = urlObj.searchParams.get('name') || '';
                const singer = urlObj.searchParams.get('singer') || '';
                const source = urlObj.searchParams.get('source') || 'kw';
                const type = urlObj.searchParams.get('type') || 'song'; // 新增 type 参数: song, singer, album, playlist
                const limit = parseInt(urlObj.searchParams.get('limit') || '20');
                const page = parseInt(urlObj.searchParams.get('page') || '1');
                const fetchPages = parseInt(urlObj.searchParams.get('pages') || '1'); // 新增：一次请求多少页
                if (!name) {
                    res.writeHead(400);
                    res.end('Missing name');
                    return;
                }
                try {
                    if (!musicSdk[source]) {
                        throw new Error(`Source ${source} is not supported`);
                    }
                    let result;
                    if (type === 'song') {
                        const PAGE_SIZE = 20;
                        let allSongs = [];
                        // 根据前端给定的起始页 (page) 和 请求量 (pages) 进行拉取
                        const startPage = page;
                        const endPage = page + fetchPages - 1;
                        for (let p = startPage; p <= endPage; p++) {
                            const searchData = await musicSdk[source].musicSearch.search(name, p, PAGE_SIZE);
                            const pageList = searchData.list || [];
                            allSongs = allSongs.concat(pageList);
                            // 如果本页返回数量小于 PAGE_SIZE，说明已经是最后页
                            if (pageList.length < PAGE_SIZE)
                                break;
                        }
                        result = allSongs;
                    }
                    else if (type === 'singer') {
                        if (!musicSdk[source].extendSearch || !musicSdk[source].extendSearch.searchSinger) {
                            throw new Error(`Source ${source} does not support singer search`);
                        }
                        const searchData = await musicSdk[source].extendSearch.searchSinger(name, page, limit);
                        result = searchData.list || [];
                    }
                    else if (type === 'album') {
                        if (!musicSdk[source].extendSearch || !musicSdk[source].extendSearch.searchAlbum) {
                            throw new Error(`Source ${source} does not support album search`);
                        }
                        const searchData = await musicSdk[source].extendSearch.searchAlbum(name, page, limit);
                        result = searchData.list || [];
                    }
                    else if (type === 'playlist') {
                        if (!musicSdk[source].extendSearch || !musicSdk[source].extendSearch.searchPlaylist) {
                            throw new Error(`Source ${source} does not support playlist search`);
                        }
                        const searchData = await musicSdk[source].extendSearch.searchPlaylist(name, page, limit);
                        result = searchData.list || [];
                    }
                    else {
                        throw new Error(`Invalid search type: ${type}`);
                    }
                    node_fs_1.default.appendFileSync(node_path_1.default.join(process.cwd(), 'debug.txt'), `[Search] Source: ${source}, Type: ${type}, Query: ${name}, StartPage: ${page}, Pages: ${fetchPages}, Result Count: ${result.length}\n`);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(result));
                }
                catch (err) {
                    node_fs_1.default.appendFileSync(node_path_1.default.join(process.cwd(), 'debug.txt'), `[Search Error] ${err.message}\n${err.stack}\n`);
                    console.error(err);
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: err.message, code: 500 }));
                }
                return;
            }
            // [新增] 搜索提示 (TipSearch) API
            if (pathname === '/api/music/tipSearch' && req.method === 'GET') {
                const name = urlObj.searchParams.get('name') || '';
                const source = urlObj.searchParams.get('source') || 'kw';
                if (!name) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end('[]');
                    return;
                }
                try {
                    if (!musicSdk[source] || !musicSdk[source].tipSearch) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end('[]');
                        return;
                    }
                    const tips = await musicSdk[source].tipSearch.search(name);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(tips || []));
                }
                catch (err) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end('[]');
                }
                return;
            }
            // [新增] 获取歌手详情 API
            if (pathname === '/api/music/artistDetail' && req.method === 'GET') {
                const id = urlObj.searchParams.get('id');
                const source = urlObj.searchParams.get('source') || 'wy';
                if (!id) {
                    res.writeHead(400);
                    res.end('Missing id');
                    return;
                }
                try {
                    const data = await musicSdk[source].extendDetail.getArtistDetail(id);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(data));
                }
                catch (err) {
                    res.writeHead(500);
                    res.end(err.message);
                }
                return;
            }
            // [新增] 获取歌手专辑列表 API
            if (pathname === '/api/music/artistAlbums' && req.method === 'GET') {
                const id = urlObj.searchParams.get('id');
                const source = urlObj.searchParams.get('source') || 'wy';
                const page = parseInt(urlObj.searchParams.get('page') || '1');
                if (!id) {
                    res.writeHead(400);
                    res.end('Missing id');
                    return;
                }
                try {
                    const data = await musicSdk[source].extendDetail.getArtistAlbums(id, page);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(data));
                }
                catch (err) {
                    res.writeHead(500);
                    res.end(err.message);
                }
                return;
            }
            // [新增] 获取歌手歌曲 API（循环拉取全部，前端分页）
            if (pathname === '/api/music/artistSongs' && req.method === 'GET') {
                const id = urlObj.searchParams.get('id');
                const source = urlObj.searchParams.get('source') || 'wy';
                const order = urlObj.searchParams.get('order') || 'hot';
                if (!id) {
                    res.writeHead(400);
                    res.end('Missing id');
                    return;
                }
                try {
                    const PAGE_SIZE = 100;
                    const configuredMaxPages = Number(global.lx.config?.['artist.maxFetchPages']);
                    const MAX_PAGES = Number.isFinite(configuredMaxPages) && configuredMaxPages > 0
                        ? Math.min(Math.floor(configuredMaxPages), 100)
                        : 20;
                    let allSongs = [];
                    for (let p = 1; p <= MAX_PAGES; p++) {
                        const data = await musicSdk[source].extendDetail.getArtistSongs(id, p, PAGE_SIZE, order);
                        const pageList = data.list || [];
                        allSongs = allSongs.concat(pageList);
                        const total = Number(data.total) || 0;
                        if (pageList.length < PAGE_SIZE || (total > 0 && allSongs.length >= total))
                            break;
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(allSongs));
                }
                catch (err) {
                    res.writeHead(500);
                    res.end(err.message);
                }
                return;
            }
            // [新增] 获取专辑歌曲 API
            if (pathname === '/api/music/albumSongs' && req.method === 'GET') {
                const id = urlObj.searchParams.get('id');
                const source = urlObj.searchParams.get('source') || 'wy';
                if (!id) {
                    res.writeHead(400);
                    res.end('Missing id');
                    return;
                }
                try {
                    const data = await musicSdk[source].extendDetail.getAlbumSongs(id);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(data));
                }
                catch (err) {
                    res.writeHead(500);
                    res.end(err.message);
                }
                return;
            }
            // [新增] 音乐解析进度 SSE 端点 (无需登录, 用 requestId 区分)
            if (pathname === '/api/music/progress' && req.method === 'GET') {
                const reqId = urlObj.searchParams.get('reqId');
                if (!reqId) {
                    res.writeHead(400);
                    res.end('Missing reqId');
                    return;
                }
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache, no-transform',
                    'Connection': 'keep-alive',
                    'Access-Control-Allow-Origin': '*',
                    'X-Accel-Buffering': 'no', // 关键：禁用 Nginx 等代理的缓冲
                });
                res.write('retry: 3000\n\n');
                musicProgressClients.set(reqId, res);
                req.on('close', () => {
                    musicProgressClients.delete(reqId);
                });
                return;
            }
            // [新增] 音乐 URL API
            if (pathname === '/api/music/url' && req.method === 'POST') {
                const clientUsername = req.headers['x-user-name'];
                // 鉴权逻辑：如果提供了具名用户，必须通过 Token 或密码验证
                // [Gate 2026-09-14] 默认身份改为 token 所属用户(登录门已挡匿名);具名用户仍需验证匹配
                let verifiedUsername = (0, exports.verifyUserAuth)(req) || 'open';
                if (clientUsername && clientUsername !== 'default' && clientUsername !== 'open' && clientUsername !== '_open') {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified || verified !== clientUsername) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    verifiedUsername = verified;
                }
                const clientId = req.headers['x-client-id'];
                const reqId = req.headers['x-req-id'];
                void readBody(req).then(async (body) => {
                    // 辅助：通过 SSE 推送进度（内置竞态重试，最多等 600ms 让 SSE 连接就绪）
                    let sseFailed = false;
                    const pushProgress = async (attempt, retries = 10) => {
                        if (!reqId || sseFailed)
                            return;
                        if (musicProgressClients.has(reqId)) {
                            musicProgressClients.get(reqId).write(`data: ${JSON.stringify(attempt)}\n\n`);
                            return;
                        }
                        if (retries > 0) {
                            await new Promise(r => setTimeout(r, 300));
                            await pushProgress(attempt, retries - 1);
                        }
                        else {
                            sseFailed = true;
                            console.warn(`[SSE] ReqId ${reqId} not found after retries (${musicProgressClients.size} clients registered)`);
                        }
                    };
                    try {
                        let { songInfo, quality, enableAutoSwitchApiSource, excludeApiSources } = JSON.parse(body);
                        songInfo = normalizeSongInfo(songInfo);
                        // console.log('[MusicUrl] Song Info:', JSON.stringify(songInfo, null, 2))
                        if (!songInfo || !songInfo.source) {
                            throw new Error('Invalid songInfo');
                        }
                        const source = songInfo.source;
                        let result;
                        let customSourceError = null;
                        let attempts = [];
                        let lastReason = null;
                        if ((0, userApi_1.isSourceSupported)(source, verifiedUsername)) {
                            try {
                                console.log(`[MusicUrl] Using custom source for: ${source} (ReqId: ${reqId || 'None'}, User: ${verifiedUsername})`);
                                const userApiResult = await (0, userApi_1.callUserApiGetMusicUrl)(source, songInfo, quality || '128k', verifiedUsername, (attempt) => { void pushProgress(attempt); }, enableAutoSwitchApiSource !== false, excludeApiSources);
                                result = userApiResult;
                                attempts = userApiResult.attempts || [];
                            }
                            catch (userApiError) {
                                console.error(`[MusicUrl] Custom source failed:`, userApiError.message);
                                customSourceError = userApiError.message;
                                attempts = userApiError.attempts || [];
                                lastReason = userApiError.reason || null;
                                // 不抛出错误，继续尝试内置源
                            }
                        }
                        else {
                            // isSourceSupported = false: 无任何自定义源支持此平台，立即通知前端
                            void pushProgress({ name: '系统', status: 'fail', message: `未找到支持 ${source} 平台的自定义源，请在设置中添加或启用相关源` });
                        }
                        // 主平台自定义源失败：按歌名+歌手+时长跨平台匹配其他音源兜底取链
                        if (!result) {
                            try {
                                const matches = await findServerSourceMatches(songInfo, verifiedUsername);
                                for (const match of matches) {
                                    if (!match?.source)
                                        continue;
                                    try {
                                        const fb = await (0, userApi_1.callUserApiGetMusicUrl)(match.source, match, quality || '128k', verifiedUsername, undefined, true);
                                        if (fb && fb.url) {
                                            result = fb;
                                            result.attempts = [...attempts, ...(fb.attempts || [])];
                                            result.switchedSource = match.source;
                                            console.log(`[MusicUrl] 跨源兜底命中: ${source} -> ${match.source} (${match.name} - ${match.singer})`);
                                            break;
                                        }
                                    }
                                    catch (fbErr) {
                                        attempts.push({ name: `${match.source}:${fbErr.sourceName || ''}`, status: 'fail', message: fbErr.message });
                                    }
                                }
                            }
                            catch (matchErr) {
                                console.warn('[MusicUrl] 跨源匹配失败:', matchErr.message);
                            }
                        }
                        if (!result) {
                            const err = new Error(customSourceError || `未找到支持 ${source} 平台的可用音源`);
                            err.attempts = attempts;
                            err.source = source;
                            err.reason = lastReason || 'upstream_unavailable';
                            throw err;
                        }
                        // 合并解析尝试记录到响应（前端可用于诊断）
                        if (attempts.length > 0)
                            result.attempts = attempts;
                        // [Fix] Server-side Mixed Content handling & Redirect Resolution
                        // If the upstream URL is HTTP, rewrite it to use our secure proxy OR resolve it if it's a redirect
                        if (result && result.url) {
                            // 1. Resolve Redirects (301, 302, 307, etc.) to get direct link
                            try {
                                // Only try to resolve if it looks like a remote URL and is not already resolved
                                if (result.url.startsWith('http')) {
                                    // console.log(`[MusicUrl] Resolving redirects for: ${songInfo.name} (${quality})`);
                                    const checkRedirect = async (u, depth = 0) => {
                                        if (depth > 3)
                                            return u; // Max depth 3
                                        try {
                                            const resp = await (0, needle_1.default)('head', u, null, {
                                                follow_max: 0,
                                                response_timeout: 4000, // Increase timeout slightly
                                                read_timeout: 4000,
                                                headers: {
                                                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                                                    'Referer': new URL(u).origin
                                                }
                                            });
                                            if (resp.statusCode && [301, 302, 303, 307, 308].includes(resp.statusCode) && resp.headers.location) {
                                                let nextUrl = resp.headers.location;
                                                if (!nextUrl.startsWith('http')) {
                                                    try {
                                                        nextUrl = new URL(nextUrl, u).href;
                                                    }
                                                    catch (e) { }
                                                }
                                                // console.log(`[MusicUrl] Resolve redirect [${resp.statusCode}]: ${u.substring(0, 50)}... -> ${nextUrl.substring(0, 50)}...`)
                                                return checkRedirect(nextUrl, depth + 1);
                                            }
                                            // If error status but not redirect, return original
                                            if (resp.statusCode !== undefined && resp.statusCode >= 400) {
                                                console.warn(`[MusicUrl] Redirect check failed with status ${resp.statusCode}, using original URL`);
                                                return u;
                                            }
                                        }
                                        catch (e) {
                                            console.warn(`[MusicUrl] head check failed: ${e.message}`);
                                        }
                                        return u;
                                    };
                                    const finalUrl = await checkRedirect(result.url);
                                    if (finalUrl !== result.url) {
                                        result.url = finalUrl;
                                    }
                                    // console.log(`[MusicUrl] Final Resolved URL: ${result.url.substring(0, 100)}...`);
                                }
                            }
                            catch (e) {
                                console.error('[MusicUrl] Resolve Error:', e);
                            }
                            // 2. Mixed Content Handling (Optional Proxy) implementation details handled by frontend now
                            // But we can keep the log for debugging
                            if (result.url.startsWith('http://')) {
                                // console.log(`[MusicUrl] Note: URL is HTTP, frontend might proxy if enabled: ${result.url}`)
                            }
                            result.requestedSource = songInfo.source;
                            result.downloadSource = fileCache.detectDownloadSource(result.url, songInfo.source);
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(result));
                    }
                    catch (err) {
                        const reason = err.reason || 'internal';
                        const statusMap = { no_source: 503, upstream_unavailable: 502, internal: 500 };
                        const status = statusMap[reason] || 500;
                        const tried = (err.attempts || []).length;
                        const message = reason === 'no_source'
                            ? `未找到支持 ${err.source || ''} 的可用音源，请在音源管理中添加或启用`
                            : reason === 'upstream_unavailable'
                                ? `音源暂不可用，已尝试 ${tried} 个音源`
                                : err.message;
                        console.error('[MusicUrl] Error:', reason, err.message);
                        res.writeHead(status, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ reason, message, error: err.message, code: status, source: err.source, attempts: err.attempts }));
                    }
                });
                return;
            }
            // [新增] 音质真实大小 API
            if (pathname === '/api/music/quality/size' && req.method === 'POST') {
                const clientUsername = req.headers['x-user-name'];
                let verifiedUsername = 'open';
                if (clientUsername && clientUsername !== 'default' && clientUsername !== 'open' && clientUsername !== '_open') {
                    const verified = (0, exports.verifyUserAuth)(req);
                    if (!verified || verified !== clientUsername) {
                        res.writeHead(401, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: 'Unauthorized' }));
                        return;
                    }
                    verifiedUsername = verified;
                }
                void readBody(req).then(async (body) => {
                    try {
                        let { songInfo, quality } = JSON.parse(body);
                        songInfo = normalizeSongInfo(songInfo);
                        if (!songInfo || !songInfo.source || !quality) {
                            throw new Error('Invalid quality size request');
                        }
                        const result = await resolveServerSong(songInfo, quality, verifiedUsername, false);
                        const bytes = await getAudioRemoteSize(result.url);
                        if (!bytes)
                            throw new Error('无法读取真实文件大小');
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({
                            success: true,
                            quality,
                            bytes,
                            size: formatBytes(bytes),
                            type: result.quality,
                            source: fileCache.detectDownloadSource(result.url, result.downloadSource || result.songInfo?.source),
                            sourceName: result.sourceName,
                        }));
                    }
                    catch (err) {
                        console.error('[QualitySize] Error:', err.message);
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, error: err.message, code: 500 }));
                    }
                });
                return;
            }
            // [新增] 歌词 API
            if (pathname === '/api/music/lyric' && req.method === 'POST') {
                void readBody(req).then(async (body) => {
                    try {
                        let { songInfo } = JSON.parse(body);
                        songInfo = normalizeSongInfo(songInfo);
                        if (!songInfo || !songInfo.source) {
                            throw new Error('Invalid songInfo');
                        }
                        const source = songInfo.source;
                        if (!musicSdk[source] || !musicSdk[source].getLyric) {
                            throw new Error(`Source ${source} not supported`);
                        }
                        const result = await musicSdk[source].getLyric(songInfo);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(result));
                    }
                    catch (err) {
                        console.error(err);
                        res.writeHead(500);
                        res.end(err.message);
                    }
                });
                return;
            }
            // [新增] 热搜 API
            if (pathname === '/api/music/hotSearch' && req.method === 'GET') {
                const source = urlObj.searchParams.get('source') || 'mg';
                try {
                    // 检查是否支持热搜
                    if (!musicSdk[source] || !musicSdk[source].hotSearch) {
                        res.writeHead(404, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: '该音源不支持热搜功能' }));
                        return;
                    }
                    // console.log(`[HotSearch] 获取热搜: source=${source}`)
                    const result = await musicSdk[source].hotSearch.getList();
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Cache-Control': 'public, max-age=300' // 5分钟缓存
                    });
                    res.end(JSON.stringify(result));
                }
                catch (err) {
                    console.error('[HotSearch] Error:', err.message);
                    // Return empty array instead of 500 to keep UI stable
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify([]));
                }
                return;
            }
            // [新增] 歌单分类标签 API
            if (pathname === '/api/music/songList/tags' && req.method === 'GET') {
                const source = urlObj.searchParams.get('source') || 'wy';
                try {
                    if (!musicSdk[source] || !musicSdk[source].songList) {
                        throw new Error(`Source ${source} does not support songList`);
                    }
                    const result = await musicSdk[source].songList.getTags();
                    const sortList = musicSdk[source].songList.sortList;
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ...result, sortList }));
                }
                catch (err) {
                    console.error(`[SongList Tags] Error:`, err);
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: err.message || '获取歌单标签失败' }));
                }
                return;
            }
            // [新增] 歌单列表 API
            if (pathname === '/api/music/songList/list' && req.method === 'GET') {
                const source = urlObj.searchParams.get('source') || 'wy';
                const tagId = urlObj.searchParams.get('tagId') || '';
                const sortId = urlObj.searchParams.get('sortId') || 'hot';
                const page = parseInt(urlObj.searchParams.get('page') || '1');
                try {
                    if (!musicSdk[source] || !musicSdk[source].songList) {
                        throw new Error(`Source ${source} does not support songList`);
                    }
                    const result = await musicSdk[source].songList.getList(sortId, tagId, page);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(result));
                }
                catch (err) {
                    console.error(`[SongList List] Error:`, err);
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: err.message || '获取歌单列表失败' }));
                }
                return;
            }
            // [新增] 歌单详情 API
            if (pathname === '/api/music/songList/detail' && req.method === 'GET') {
                const source = urlObj.searchParams.get('source') || 'wy';
                const id = urlObj.searchParams.get('id');
                const page = parseInt(urlObj.searchParams.get('page') || '1');
                if (!id) {
                    res.writeHead(400);
                    res.end('Missing id');
                    return;
                }
                try {
                    if (!musicSdk[source] || !musicSdk[source].songList) {
                        throw new Error(`Source ${source} does not support songList`);
                    }
                    const result = await musicSdk[source].songList.getListDetail(id, page);
                    if (result && result.list) {
                        result.list = result.list.map(normalizeSongInfo);
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(result));
                }
                catch (err) {
                    console.error(`[SongList Detail] Error:`, err);
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: err.message || '获取歌单详情失败' }));
                }
                return;
            }
            // [新增] 歌单搜索 API
            if (pathname === '/api/music/songList/search' && req.method === 'GET') {
                const source = urlObj.searchParams.get('source') || 'wy';
                const text = urlObj.searchParams.get('text');
                const page = parseInt(urlObj.searchParams.get('page') || '1');
                if (!text) {
                    res.writeHead(400);
                    res.end('Missing text');
                    return;
                }
                try {
                    if (!musicSdk[source] || !musicSdk[source].songList) {
                        throw new Error(`Source ${source} does not support songList`);
                    }
                    const result = await musicSdk[source].songList.search(text, page);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(result));
                }
                catch (err) {
                    console.error(`[SongList Search] Error:`, err);
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: err.message || '搜索歌单失败' }));
                }
                return;
            }
            // [新增] 获取用户歌单 API
            if (pathname === '/api/music/songList/userPlaylist' && req.method === 'GET') {
                const source = urlObj.searchParams.get('source') || 'tx';
                const uid = urlObj.searchParams.get('uid');
                const page = parseInt(urlObj.searchParams.get('page') || '1');
                if (!uid) {
                    res.writeHead(400);
                    res.end('Missing uid');
                    return;
                }
                try {
                    if (!musicSdk[source] || !musicSdk[source].userPlaylist) {
                        throw new Error(`Source ${source} does not support userPlaylist`);
                    }
                    const result = await musicSdk[source].userPlaylist.getList(uid, page);
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(result));
                }
                catch (err) {
                    console.error(`[User Playlist] Error:`, err);
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: err.message || '获取用户歌单失败' }));
                }
                return;
            }
            // [新增] 排行榜 - 获取榜单列表 API
            if (pathname === '/api/music/leaderboard/boards' && req.method === 'GET') {
                const source = urlObj.searchParams.get('source') || 'kg';
                try {
                    if (!musicSdk[source] || !musicSdk[source].leaderboard) {
                        throw new Error(`Source ${source} does not support leaderboard`);
                    }
                    const result = await musicSdk[source].leaderboard.getBoards();
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Cache-Control': 'public, max-age=600'
                    });
                    res.end(JSON.stringify(result));
                }
                catch (err) {
                    console.error(`[Leaderboard Boards] Error:`, err);
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: err.message || '获取排行榜列表失败' }));
                }
                return;
            }
            // [新增] 排行榜 - 获取榜单内歌曲 API
            if (pathname === '/api/music/leaderboard/list' && req.method === 'GET') {
                const source = urlObj.searchParams.get('source') || 'kg';
                const bangid = urlObj.searchParams.get('bangid');
                const page = parseInt(urlObj.searchParams.get('page') || '1');
                if (!bangid) {
                    res.writeHead(400);
                    res.end('Missing bangid');
                    return;
                }
                try {
                    if (!musicSdk[source] || !musicSdk[source].leaderboard) {
                        throw new Error(`Source ${source} does not support leaderboard`);
                    }
                    const result = await musicSdk[source].leaderboard.getList(bangid, page);
                    if (result && result.list) {
                        result.list = result.list.map(normalizeSongInfo);
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(result));
                }
                catch (err) {
                    console.error(`[Leaderboard List] Error:`, err);
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: err.message || '获取排行榜歌曲失败' }));
                }
                return;
            }
            // [新增] 评论 API
            if (pathname === '/api/music/comment' && req.method === 'POST') {
                void readBody(req).then(async (body) => {
                    try {
                        let { songInfo, type, page, limit } = JSON.parse(body);
                        songInfo = normalizeSongInfo(songInfo);
                        if (!songInfo || !songInfo.source) {
                            console.warn('[Comment] Invalid request body:', body);
                            throw new Error('Invalid songInfo');
                        }
                        const source = songInfo.source;
                        console.log(`[Comment] Request: ${source} - ${songInfo.name} - ${type} - page ${page}`);
                        if (!musicSdk[source] || !musicSdk[source].comment) {
                            console.warn(`[Comment] Source ${source} not supported for comments`);
                            throw new Error(`Source ${source} not supported for comments`);
                        }
                        const method = type === 'hot' ? 'getHotComment' : 'getComment';
                        console.log(`[Comment] Song: ${songInfo.name}, ID: ${songInfo.songmid}, Source: ${source}`);
                        if (!musicSdk[source].comment[method]) {
                            console.warn(`[Comment] Method ${method} not supported for source ${source}`);
                            throw new Error(`Method ${method} not supported for source ${source}`);
                        }
                        const result = await musicSdk[source].comment[method](songInfo, page, limit);
                        console.log(`[Comment] Success: ${source} - ${result.comments?.length} comments found`);
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify(result));
                    }
                    catch (err) {
                        console.error('[Comment] Error:', err.message);
                        res.writeHead(500, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ error: err.message, code: 500 }));
                    }
                });
                return;
            }
            // [新增] 封面 API (备用)
            // [新增] 自定义源管理 API
            // 注：此处不再进行全局强制鉴权，鉴权逻辑已下放到 customSourceHandlers 中，
            // 以便根据请求体中的 username 字段判断是否需要校验管理员密码。
            // [新增] 管理员身份验证接口
            if (pathname === '/api/admin/verify' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth === global.lx.config['frontend.password']) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true }));
                }
                else {
                    res.writeHead(401, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: '管理员密码验证失败' }));
                }
                return;
            }
            if (pathname === '/api/custom-source/validate' && req.method === 'POST') {
                return customSourceHandlers.handleValidate(req, res);
            }
            // 公开源(_open)增删改/排序/平台配置的管理员校验,已在各 customSourceHandlers 内部按归属判定;
            // 私有源(_local/账号目录)本人操作免登录放行。此层不再做登录一刀切拦截,避免误伤本机自定义源管理。
            // [lx171 老板 0923 03:30] 匿名脚本获取:web 端按 URL 添加音源时浏览器跨域被拦(Failed to fetch),
            // 由服务器代拉。仅放行 http(s) + 响应体走脚本元数据校验;失败原样带回状态码。
            // 风险面=SSRF:限 5MB、只 GET、不跟随凭据;匿名可用(自定义音源不依赖服务器账号,拉脚本只是下载文本)。
            if (pathname === '/api/custom-source/fetch-script' && req.method === 'GET') {
                const sUrl = urlObj.searchParams.get('url');
                if (!sUrl || !/^https?:\/\//i.test(sUrl)) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, message: '缺少或非法 URL' }));
                    return;
                }
                void (async () => {
                    try {
                        const up = new URL(sUrl);
                        const lib = up.protocol === 'https:' ? require('https') : require('http');
                        const chunks = [];
                        let size = 0;
                        const creq = lib.get(up, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36' }, timeout: 12000 }, (cres) => {
                            if (cres.statusCode >= 300 && cres.statusCode < 400 && cres.headers.location) {
                                const redir = new URL(cres.headers.location, up).toString();
                                res.writeHead(302, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: false, message: 'redirect:' + redir }));
                                return;
                            }
                            if (cres.statusCode !== 200) {
                                // lx171b:上游拒绝(如音源站改要卡密)但本地已有同一 URL 的已注册脚本 → 直接回本地副本
                                try {
                                    const dataPath2 = process.env.DATA_PATH || require('path').join(process.cwd(), 'data');
                                    const fs2 = require('fs');
                                    for (const owner of ['_open']) {
                                        const metaP = require('path').join(dataPath2, 'users', 'source', owner, 'sources.json');
                                        if (fs2.existsSync(metaP)) {
                                            const metas = JSON.parse(fs2.readFileSync(metaP, 'utf-8'));
                                            const hit = metas.find((m) => m.sourceUrl === sUrl);
                                            if (hit) {
                                                const scriptP = require('path').join(dataPath2, 'users', 'source', owner, hit.id);
                                                if (fs2.existsSync(scriptP)) {
                                                    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'X-Local-Fallback': '1' });
                                                    res.end(fs2.readFileSync(scriptP, 'utf-8'));
                                                    return;
                                                }
                                            }
                                        }
                                    }
                                }
                                catch (e4) { /* 本地兜底失败走原错误 */ }
                                res.writeHead(502, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: false, message: `上游 HTTP ${cres.statusCode}`, upstreamStatus: cres.statusCode }));
                                return;
                            }
                            cres.on('data', c => { size += c.length; if (size > 5 * 1024 * 1024) { creq.destroy(); res.writeHead(413); res.end('too large'); } else chunks.push(c); });
                            cres.on('end', () => {
                                const body = Buffer.concat(chunks).toString('utf-8');
                                res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
                                res.end(body);
                            });
                        });
                        creq.on('timeout', () => { creq.destroy(); if (!res.headersSent) { res.writeHead(504); res.end('timeout'); } });
                        creq.on('error', (e2) => { if (!res.headersSent) { res.writeHead(502); res.end(String(e2.message || e2)); } });
                    }
                    catch (e3) {
                        if (!res.headersSent) { res.writeHead(500); res.end(String(e3.message || e3)); }
                    }
                })();
                return;
            }
            // [lx172 老板 0923 03:51] 服务器音源更新机制:检查+应用(管理员);自动任务每日跑(见启动段)
            // 检查:逐源拉 sourceUrl 对比版本;应用:试加载校验→覆盖文件+元数据+热重载,失败保留旧版
            if (pathname === '/api/custom-source/check-updates' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: '权限不足：需要管理员身份。' }));
                    return;
                }
                const dataPath0 = process.env.DATA_PATH || node_path_1.default.join(process.cwd(), 'data');
                const report = [];
                const owners = ['_open'];
                const jobs = [];
                for (const owner of owners) {
                    const metaP = node_path_1.default.join(dataPath0, 'users', 'source', owner, 'sources.json');
                    if (!node_fs_1.default.existsSync(metaP)) continue;
                    let metas = [];
                    try { metas = JSON.parse(node_fs_1.default.readFileSync(metaP, 'utf-8')); } catch (e) { continue; }
                    for (const m of metas) {
                        if (!m.sourceUrl) continue;
                        jobs.push((async () => {
                            const item = { id: m.id, name: m.name, current: m.version || '?', latest: null, updatable: false, error: null };
                            try {
                                const script = await fetchScriptTextForUpdate(m.sourceUrl);
                                if (script && script.length > 50) {
                                    const meta = (0, userApi_1.extractMetadata)(script);
                                    item.latest = meta.version || '?';
                                    item.updatable = !!(meta.version && isNewerVer(meta.version, m.version));
                                    item._script = script.length < 5 * 1024 * 1024 ? script : null; // 供 apply 复用(不回传给前端,下面删)
                                }
                                else item.error = '脚本内容异常';
                            }
                            catch (e2) {
                                item.error = String((e2 && e2.message) || e2).slice(0, 120);
                            }
                            delete item._script;
                            report.push(item);
                        })());
                    }
                }
                void Promise.all(jobs).then(() => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, updates: report }));
                }).catch(e3 => {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: String(e3 && e3.message || e3) }));
                });
                return;
            }
            if (pathname === '/api/custom-source/apply-update' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(body => Promise.all([body, (async () => body)()]).then(([b]) => b)).then(body => {
                    const { id } = JSON.parse(body);
                    const dataPath0 = process.env.DATA_PATH || node_path_1.default.join(process.cwd(), 'data');
                    const owner = '_open';
                    const metaP = node_path_1.default.join(dataPath0, 'users', 'source', owner, 'sources.json');
                    if (!node_fs_1.default.existsSync(metaP)) throw new Error('无共享源');
                    const metas = JSON.parse(node_fs_1.default.readFileSync(metaP, 'utf-8'));
                    const m = metas.find(x => x.id === id);
                    if (!m) throw new Error('源不存在');
                    if (!m.sourceUrl) throw new Error('该源没有来源 URL,无法更新');
                    return fetchScriptTextForUpdate(m.sourceUrl).then(script => {
                        if (!script || script.length < 50) throw new Error('下载的新脚本内容异常');
                        const meta = (0, userApi_1.extractMetadata)(script);
                        if (!isNewerVer(meta.version || '', m.version)) throw new Error(`上游无更新(本地 ${m.version || '?'} ≥ 远端 ${meta.version || '?'})`);
                        // 试加载校验(不启 enabled)
                        return new Promise((resolve2, reject2) => {
                            void (0, userApi_1.loadUserApi)({
                                id: 'temp_update_check', script, enabled: false,
                                name: meta.name || m.name, version: meta.version || '1.0.0',
                                author: meta.author || '', description: meta.description || '',
                                allowUnsafeVM: false, owner: 'temp'
                            }).then(r => {
                                if (!r.success) { reject2(new Error('新脚本试加载失败: ' + (r.error || '未知'))); return; }
                                // 覆盖脚本文件+元数据
                                const scriptP = node_path_1.default.join(dataPath0, 'users', 'source', owner, m.id);
                                node_fs_1.default.writeFileSync(scriptP, script, 'utf-8');
                                m.version = meta.version || m.version;
                                if (meta.name) m.name = meta.name;
                                if (meta.description) m.description = meta.description;
                                m.size = Buffer.byteLength(script, 'utf-8');
                                m.uploadTime = new Date().toISOString();
                                node_fs_1.default.writeFileSync(metaP, JSON.stringify(metas, null, 2), 'utf-8');
                                resolve2({ version: m.version, name: m.name });
                            }).catch(reject2);
                        });
                    });
                }).then(r => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, ...r }));
                }).catch(e4 => {
                    if (!res.headersSent) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, error: String(e4 && e4.message || e4) }));
                    }
                });
                return;
            }
            // [lx173 老板 0923 03:55] 音源有效性检测:逐源搜索+取链端到端(管理员);配合定时自动检测+连续失败自动禁用
            if (pathname === '/api/custom-source/health-check' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(403, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: '权限不足：需要管理员身份。' }));
                    return;
                }
                void readBody(req).then(body => {
                    const { id } = JSON.parse(body || '{}');
                    return runSourceHealthCheck(id || null).then(report => {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, report }));
                    });
                }).catch(e0 => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: false, error: String((e0 && e0.message) || e0) }));
                });
                return;
            }
            if (pathname === '/api/custom-source/import' && req.method === 'POST') {
                return customSourceHandlers.handleImport(req, res);
            }
            if (pathname === '/api/custom-source/upload' && req.method === 'POST') {
                return customSourceHandlers.handleUpload(req, res);
            }
            if (pathname === '/api/custom-source/list' && req.method === 'GET') {
                const username = urlObj.searchParams.get('username') || 'default';
                // 列表只读,匿名可读公开源 + 本机 _local 本地源,不做登录拦截
                return customSourceHandlers.handleList(req, res, username);
            }
            if (pathname === '/api/custom-source/toggle' && req.method === 'POST') {
                return customSourceHandlers.handleToggle(req, res);
            }
            if (pathname === '/api/custom-source/delete' && req.method === 'POST') {
                return customSourceHandlers.handleDelete(req, res);
            }
            if (pathname === '/api/custom-source/reorder' && req.method === 'POST') {
                return customSourceHandlers.handleReorder(req, res);
            }
            if (pathname === '/api/custom-source/update-platforms' && req.method === 'POST') {
                return customSourceHandlers.handleUpdatePlatforms(req, res);
            }
            // elFinder 文件管理器连接器
            if (pathname === '/api/elfinder/connector') {
                // [修改] 优先从 Header 获取，如果没有则尝试从 URL 参数获取 (用于支持下载和预览)
                const auth = req.headers['x-frontend-auth'] || urlObj.searchParams.get('auth');
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                // 处理GET请求
                if (req.method === 'GET') {
                    void (async () => {
                        try {
                            const params = {};
                            const url = new URL(req.url || '', `http://${req.headers.host}`);
                            url.searchParams.forEach((value, key) => {
                                params[key] = value;
                            });
                            const connector = new elfinderConnector_1.ElFinderConnector((0, elfinderConnector_1.getSystemRoot)());
                            const cmd = params.cmd || 'open';
                            const result = await connector.handle(cmd, params);
                            // [新增] 处理文件下载 (file) 和 打包下载 (zipdl)
                            if ((cmd === 'file' || cmd === 'zipdl') && result.path && !result.error) {
                                if (node_fs_1.default.existsSync(result.path)) {
                                    const mime = getMime(result.path);
                                    const headers = { 'Content-Type': mime };
                                    // 如果是下载请求，或者是打包下载，强制添加附件头
                                    if (params.download === '1' || cmd === 'zipdl') {
                                        headers['Content-Disposition'] = `attachment; filename="${encodeURIComponent(node_path_1.default.basename(result.path))}"`;
                                    }
                                    res.writeHead(200, headers);
                                    node_fs_1.default.createReadStream(result.path).pipe(res);
                                    return;
                                }
                                else {
                                    res.writeHead(404);
                                    res.end('Not Found');
                                    return;
                                }
                            }
                            res.writeHead(200, { 'Content-Type': 'application/json' });
                            res.end(JSON.stringify(result));
                        }
                        catch (err) {
                            res.writeHead(500);
                            res.end(JSON.stringify({ error: [err.message] }));
                        }
                    })();
                    return;
                }
                // 处理POST请求
                if (req.method === 'POST') {
                    const contentType = req.headers['content-type'] || '';
                    // 处理文件上传
                    if (contentType.includes('multipart/form-data')) {
                        const form = (0, formidable_1.default)({ multiples: true, uploadDir: require('os').tmpdir() });
                        form.parse(req, async (err, fields, files) => {
                            if (err) {
                                res.writeHead(500);
                                res.end(JSON.stringify({ error: ['Upload error'] }));
                                return;
                            }
                            const params = { ...fields };
                            // formidable v3 返回的值可能是数组，需要转换
                            for (const key in params) {
                                if (Array.isArray(params[key]) && params[key].length === 1) {
                                    params[key] = params[key][0];
                                }
                            }
                            console.log('[ElFinder] Files received:', Object.keys(files));
                            console.log('[ElFinder] Files detail:', files);
                            try {
                                // 获取上传的文件（字段名可能是 upload, upload[] 等）
                                const uploadedFiles = files.upload || files['upload[]'] || Object.values(files)[0];
                                if (params.cmd === 'upload' && uploadedFiles) {
                                    const connector = new elfinderConnector_1.ElFinderConnector((0, elfinderConnector_1.getSystemRoot)());
                                    const uploadFiles = Array.isArray(uploadedFiles) ? uploadedFiles : [uploadedFiles];
                                    const added = [];
                                    for (const file of uploadFiles) {
                                        const target = connector.decode(params.target);
                                        const destPath = require('path').join(target, file.originalFilename || file.newFilename);
                                        await require('fs').promises.copyFile(file.filepath, destPath);
                                        await require('fs').promises.unlink(file.filepath);
                                        const fileInfo = await connector.getFileInfo(destPath);
                                        if (fileInfo)
                                            added.push(fileInfo);
                                    }
                                    res.writeHead(200, { 'Content-Type': 'application/json' });
                                    res.end(JSON.stringify({ added }));
                                }
                                else {
                                    const connector = new elfinderConnector_1.ElFinderConnector((0, elfinderConnector_1.getSystemRoot)());
                                    const cmd = params.cmd || 'open';
                                    const result = await connector.handle(cmd, params);
                                    res.writeHead(200, { 'Content-Type': 'application/json' });
                                    res.end(JSON.stringify(result));
                                }
                            }
                            catch (err) {
                                res.writeHead(500);
                                res.end(JSON.stringify({ error: [err.message] }));
                            }
                        });
                        return;
                    }
                    else {
                        // 普通POST数据
                        void readBody(req).then(async (body) => {
                            try {
                                // 修改开始：兼容 JSON 和 x-www-form-urlencoded
                                let params = {};
                                try {
                                    params = JSON.parse(body || '{}');
                                }
                                catch (e) {
                                    // 如果 JSON 解析失败，尝试解析为 URL 查询参数格式
                                    const urlParams = new URLSearchParams(body);
                                    urlParams.forEach((value, key) => {
                                        // 处理数组情况 (例如 targets[])
                                        if (params[key]) {
                                            if (Array.isArray(params[key])) {
                                                params[key].push(value);
                                            }
                                            else {
                                                params[key] = [params[key], value];
                                            }
                                        }
                                        else {
                                            params[key] = value;
                                        }
                                    });
                                }
                                // 修改结束
                                const connector = new elfinderConnector_1.ElFinderConnector((0, elfinderConnector_1.getSystemRoot)());
                                const cmd = params.cmd || 'open';
                                const result = await connector.handle(cmd, params);
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify(result));
                            }
                            catch (err) {
                                res.writeHead(500);
                                res.end(JSON.stringify({ error: [err.message] }));
                            }
                        });
                        return;
                    }
                }
                return;
            }
            // Configuration API
            if (pathname === '/api/config') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                if (req.method === 'GET') {
                    const config = {
                        serverName: global.lx.config.serverName,
                        maxSnapshotNum: global.lx.config.maxSnapshotNum,
                        'list.addMusicLocationType': global.lx.config['list.addMusicLocationType'],
                        'proxy.enabled': global.lx.config['proxy.enabled'],
                        'proxy.header': global.lx.config['proxy.header'],
                        'user.enablePath': global.lx.config['user.enablePath'],
                        'user.enableRoot': global.lx.config['user.enableRoot'],
                        'user.enablePublicRestriction': global.lx.config['user.enablePublicRestriction'],
                        'user.enablePublicNonAdminLocalMusic': global.lx.config['user.enablePublicNonAdminLocalMusic'],
                        'user.enablePublicNonAdminBrowserDownload': global.lx.config['user.enablePublicNonAdminBrowserDownload'] ?? true,
                        'user.enablePublicNonAdminServerCache': global.lx.config['user.enablePublicNonAdminServerCache'] ?? false,
                        'user.enablePublicFavorites': global.lx.config['user.enablePublicFavorites'],
                        'user.enablePublicNonAdminAccess': global.lx.config['user.enablePublicNonAdminAccess'],
                        'user.enableCustomMusicDir': global.lx.config['user.enableCustomMusicDir'] ?? false,
                        'user.enableLoginCacheRestriction': global.lx.config['user.enableLoginCacheRestriction'],
                        'user.enableCacheSizeLimit': global.lx.config['user.enableCacheSizeLimit'],
                        'user.cacheSizeLimit': global.lx.config['user.cacheSizeLimit'],
                        'cloudLibrary.enableQuota': (global.lx.config.cloudLibrary || {}).enableQuota !== false,
                        'cloudLibrary.defaultQuotaMB': (global.lx.config.cloudLibrary || {}).defaultQuotaMB || 10240,
                        'frontend.password': global.lx.config['frontend.password'],
                        'player.enableAuth': global.lx.config['player.enableAuth'] || false,
                        'player.password': global.lx.config['player.password'] || '',
                        'webdav.enable': global.lx.config['webdav.enable'] ?? false,
                        'source.autoUpdate': global.lx.config['source.autoUpdate'] !== false,
                        'webdav.url': global.lx.config['webdav.url'] || '',
                        'webdav.username': global.lx.config['webdav.username'] || '',
                        'webdav.password': global.lx.config['webdav.password'] || '',
                        'webdav.syncPath': global.lx.config['webdav.syncPath'] || '/lx-sync',
                        'webdav.backupPath': global.lx.config['webdav.backupPath'] || '/lx-sync-backups',
                        'sync.interval': global.lx.config['sync.interval'] || 60,
                        'sync.backupInterval': global.lx.config['sync.backupInterval'] || 24,
                        'proxy.all.enabled': global.lx.config['proxy.all.enabled'] || false,
                        'proxy.all.address': global.lx.config['proxy.all.address'] || '',
                        'admin.path': global.lx.config['admin.path'] ?? '/music',
                        'player.path': global.lx.config['player.path'] ?? '/',
                        'subsonic.enable': global.lx.config['subsonic.enable'] ?? true,
                        'subsonic.path': global.lx.config['subsonic.path'] ?? '/rest',
                        'subsonic.enableDebug': global.lx.config['subsonic.enableDebug'] ?? false,
                        'subsonic.onlineSearch': global.lx.config['subsonic.onlineSearch'] ?? true,
                        'subsonic.onlineSearchMode': global.lx.config['subsonic.onlineSearchMode'] ?? 'fallback',
                        'subsonic.onlineSearchSources': global.lx.config['subsonic.onlineSearchSources'] ?? 'wy,tx,kw,kg,mg',
                        'subsonic.lyricTranslation': global.lx.config['subsonic.lyricTranslation'] ?? true,
                        'singer.sourcePriority': (global.lx.config['singer.sourcePriority'] || ['tx', 'wy']).join(','),
                        'artist.maxFetchPages': global.lx.config['artist.maxFetchPages'] ?? 20,
                        'system.allowUnsafeVM': global.lx.config['system.allowUnsafeVM'] || false,
                        configFilePath: process.env.CONFIG_PATH || node_path_1.default.join(process.cwd(), 'config.js'),
                    };
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Cache-Control': 'no-cache, no-store, must-revalidate'
                    });
                    res.end(JSON.stringify(config));
                    return;
                }
                if (req.method === 'POST') {
                    void readBody(req).then(body => {
                        try {
                            const newConfig = JSON.parse(body);
                            if (newConfig.serverName !== undefined)
                                global.lx.config.serverName = newConfig.serverName;
                            if (newConfig.maxSnapshotNum !== undefined)
                                global.lx.config.maxSnapshotNum = parseInt(newConfig.maxSnapshotNum);
                            if (newConfig['list.addMusicLocationType'] !== undefined)
                                global.lx.config['list.addMusicLocationType'] = newConfig['list.addMusicLocationType'];
                            if (newConfig['proxy.enabled'] !== undefined)
                                global.lx.config['proxy.enabled'] = newConfig['proxy.enabled'];
                            if (newConfig['proxy.header'] !== undefined)
                                global.lx.config['proxy.header'] = newConfig['proxy.header'];
                            if (newConfig['user.enablePath'] !== undefined)
                                global.lx.config['user.enablePath'] = newConfig['user.enablePath'];
                            // 新增：处理 user.enableRoot
                            if (newConfig['user.enableRoot'] !== undefined)
                                global.lx.config['user.enableRoot'] = newConfig['user.enableRoot'];
                            if (newConfig['user.enablePublicRestriction'] !== undefined)
                                global.lx.config['user.enablePublicRestriction'] = newConfig['user.enablePublicRestriction'];
                            if (newConfig['user.enablePublicNonAdminLocalMusic'] !== undefined)
                                global.lx.config['user.enablePublicNonAdminLocalMusic'] = newConfig['user.enablePublicNonAdminLocalMusic'];
                            if (newConfig['user.enablePublicNonAdminBrowserDownload'] !== undefined)
                                global.lx.config['user.enablePublicNonAdminBrowserDownload'] = newConfig['user.enablePublicNonAdminBrowserDownload'];
                            if (newConfig['user.enablePublicNonAdminServerCache'] !== undefined)
                                global.lx.config['user.enablePublicNonAdminServerCache'] = newConfig['user.enablePublicNonAdminServerCache'];
                            if (newConfig['user.enablePublicFavorites'] !== undefined)
                                global.lx.config['user.enablePublicFavorites'] = newConfig['user.enablePublicFavorites'];
                            if (newConfig['user.enablePublicNonAdminAccess'] !== undefined)
                                global.lx.config['user.enablePublicNonAdminAccess'] = newConfig['user.enablePublicNonAdminAccess'];
                            if (newConfig['user.enableCustomMusicDir'] !== undefined)
                                global.lx.config['user.enableCustomMusicDir'] = newConfig['user.enableCustomMusicDir'];
                            if (newConfig['user.enableLoginCacheRestriction'] !== undefined)
                                global.lx.config['user.enableLoginCacheRestriction'] = newConfig['user.enableLoginCacheRestriction'];
                            if (newConfig['user.enableCacheSizeLimit'] !== undefined)
                                global.lx.config['user.enableCacheSizeLimit'] = newConfig['user.enableCacheSizeLimit'];
                            if (newConfig['user.cacheSizeLimit'] !== undefined)
                                global.lx.config['user.cacheSizeLimit'] = parseInt(newConfig['user.cacheSizeLimit']) || 2000;
                            // [曲库 v2] 云曲库配额(走 publicLibrary 单一写通道,立即持久化)
                            if (newConfig['cloudLibrary.enableQuota'] !== undefined)
                                publicLibrary.setQuotaEnabled(newConfig['cloudLibrary.enableQuota']);
                            if (newConfig['cloudLibrary.defaultQuotaMB'] !== undefined)
                                publicLibrary.setDefaultQuota(newConfig['cloudLibrary.defaultQuotaMB']);
                            if (newConfig['system.allowUnsafeVM'] !== undefined)
                                global.lx.config['system.allowUnsafeVM'] = newConfig['system.allowUnsafeVM'];
                            let warning = '';
                            // 校验：至少开启一种模式
                            if (!global.lx.config['user.enablePath'] && !global.lx.config['user.enableRoot']) {
                                // 如果都关闭了，强制开启根路径（或者报错，这里建议强制开启并警告）
                                global.lx.config['user.enableRoot'] = true;
                                warning = '必须至少开启一种连接方式，已自动开启“根路径”模式。';
                            }
                            // 校验：如果开启了根路径，检查密码重复
                            if (global.lx.config['user.enableRoot']) {
                                const passwords = global.lx.config.users.map(u => u.password);
                                if (new Set(passwords).size !== passwords.length) {
                                    warning = warning ? warning + '\n' : '';
                                    warning += '检测到重复密码！开启“根路径”模式要求所有用户密码唯一，否则可能导致连接错误。';
                                }
                            }
                            if (newConfig['frontend.password'] !== undefined)
                                global.lx.config['frontend.password'] = newConfig['frontend.password'];
                            // Web播放器配置
                            if (newConfig['player.enableAuth'] !== undefined)
                                global.lx.config['player.enableAuth'] = newConfig['player.enableAuth'];
                            if (newConfig['player.password'] !== undefined)
                                global.lx.config['player.password'] = newConfig['player.password'];
                            if (newConfig['source.autoUpdate'] !== undefined)
                                global.lx.config['source.autoUpdate'] = !!newConfig['source.autoUpdate'];
                            // WebDAV 配置
                            if (newConfig['webdav.enable'] !== undefined)
                                global.lx.config['webdav.enable'] = newConfig['webdav.enable'];
                            if (newConfig['webdav.url'] !== undefined)
                                global.lx.config['webdav.url'] = newConfig['webdav.url'];
                            if (newConfig['webdav.username'] !== undefined)
                                global.lx.config['webdav.username'] = newConfig['webdav.username'];
                            if (newConfig['webdav.password'] !== undefined)
                                global.lx.config['webdav.password'] = newConfig['webdav.password'];
                            if (newConfig['webdav.syncPath'] !== undefined)
                                global.lx.config['webdav.syncPath'] = newConfig['webdav.syncPath'];
                            if (newConfig['webdav.backupPath'] !== undefined)
                                global.lx.config['webdav.backupPath'] = newConfig['webdav.backupPath'];
                            if (newConfig['sync.interval'] !== undefined)
                                global.lx.config['sync.interval'] = parseInt(newConfig['sync.interval']);
                            if (newConfig['sync.backupInterval'] !== undefined)
                                global.lx.config['sync.backupInterval'] = parseInt(newConfig['sync.backupInterval']) || 24;
                            if (newConfig['proxy.all.enabled'] !== undefined)
                                global.lx.config['proxy.all.enabled'] = newConfig['proxy.all.enabled'];
                            if (newConfig['proxy.all.address'] !== undefined)
                                global.lx.config['proxy.all.address'] = newConfig['proxy.all.address'];
                            if (newConfig['admin.path'] !== undefined || newConfig['player.path'] !== undefined) {
                                const adminPath = (newConfig['admin.path'] !== undefined ? newConfig['admin.path'] : (global.lx.config['admin.path'] ?? '/admin'));
                                const playerPath = (newConfig['player.path'] !== undefined ? newConfig['player.path'] : (global.lx.config['player.path'] ?? '/'));
                                const normalizedAdmin = adminPath.replace(/\/+$/, '');
                                const normalizedPlayer = playerPath.replace(/\/+$/, '');
                                if (normalizedPlayer !== '' && !normalizedPlayer.startsWith('/')) {
                                    res.writeHead(422, { 'Content-Type': 'application/json' });
                                    res.end(JSON.stringify({ success: false, error: '播放器路径必须以 / 开头或为空（代表根路径）' }));
                                    return;
                                }
                                if (normalizedAdmin !== '' && !normalizedAdmin.startsWith('/')) {
                                    res.writeHead(422, { 'Content-Type': 'application/json' });
                                    res.end(JSON.stringify({ success: false, error: '后台路径必须以 / 开头或为空' }));
                                    return;
                                }
                                if ((normalizedAdmin || '/') === (normalizedPlayer || '/')) {
                                    res.writeHead(422, { 'Content-Type': 'application/json' });
                                    res.end(JSON.stringify({ success: false, error: '后台管理路径与播放器路径不能相同' }));
                                    return;
                                }
                                if (normalizedAdmin.startsWith('/api') || normalizedPlayer.startsWith('/api')) {
                                    res.writeHead(422, { 'Content-Type': 'application/json' });
                                    res.end(JSON.stringify({ success: false, error: '路径不能以 /api 开头' }));
                                    return;
                                }
                                global.lx.config['admin.path'] = normalizedAdmin;
                                global.lx.config['player.path'] = normalizedPlayer;
                            }
                            // 新增：Subsonic 配置保存逻辑
                            if (newConfig['subsonic.enable'] !== undefined)
                                global.lx.config['subsonic.enable'] = newConfig['subsonic.enable'];
                            if (newConfig['subsonic.path'] !== undefined) {
                                global.lx.config['subsonic.path'] = newConfig['subsonic.path'].replace(/\/+$/, '') || '/rest';
                            }
                            if (newConfig['subsonic.enableDebug'] !== undefined)
                                global.lx.config['subsonic.enableDebug'] = newConfig['subsonic.enableDebug'];
                            if (newConfig['subsonic.onlineSearch'] !== undefined)
                                global.lx.config['subsonic.onlineSearch'] = newConfig['subsonic.onlineSearch'];
                            if (newConfig['subsonic.onlineSearchMode'] !== undefined)
                                global.lx.config['subsonic.onlineSearchMode'] = newConfig['subsonic.onlineSearchMode'];
                            if (newConfig['subsonic.onlineSearchSources'] !== undefined)
                                global.lx.config['subsonic.onlineSearchSources'] = newConfig['subsonic.onlineSearchSources'];
                            if (newConfig['subsonic.lyricTranslation'] !== undefined)
                                global.lx.config['subsonic.lyricTranslation'] = newConfig['subsonic.lyricTranslation'];
                            if (newConfig['singer.sourcePriority'] !== undefined) {
                                const priority = String(newConfig['singer.sourcePriority']).split(',').filter(s => s === 'tx' || s === 'wy');
                                if (priority.length > 0)
                                    global.lx.config['singer.sourcePriority'] = priority;
                            }
                            if (newConfig['artist.maxFetchPages'] !== undefined) {
                                const maxPages = Number(newConfig['artist.maxFetchPages']);
                                global.lx.config['artist.maxFetchPages'] = Number.isFinite(maxPages) && maxPages > 0
                                    ? Math.min(Math.floor(maxPages), 100)
                                    : 20;
                            }
                            // 更新 WebDAVSync 配置
                            if (global.lx.webdavSync && (newConfig['webdav.enable'] !== undefined || newConfig['webdav.url'] || newConfig['webdav.username'] || newConfig['webdav.password'] || newConfig['webdav.syncPath'] || newConfig['webdav.backupPath'] || newConfig['sync.interval'] || newConfig['sync.backupInterval'])) {
                                global.lx.webdavSync.updateConfig({
                                    enable: global.lx.config['webdav.enable'],
                                    url: global.lx.config['webdav.url'],
                                    username: global.lx.config['webdav.username'],
                                    password: global.lx.config['webdav.password'],
                                    syncPath: global.lx.config['webdav.syncPath'],
                                    backupPath: global.lx.config['webdav.backupPath'],
                                    interval: global.lx.config['sync.interval'],
                                    backupInterval: global.lx.config['sync.backupInterval'],
                                });
                            }
                            const configPath = process.env.CONFIG_PATH || node_path_1.default.join(process.cwd(), 'config.js');
                            const configContent = `module.exports = ${JSON.stringify({
                                serverName: global.lx.config.serverName,
                                bindIP: global.lx.config.bindIP,
                                port: global.lx.config.port,
                                'proxy.enabled': global.lx.config['proxy.enabled'],
                                'proxy.header': global.lx.config['proxy.header'],
                                'user.enablePath': global.lx.config['user.enablePath'],
                                'user.enableRoot': global.lx.config['user.enableRoot'],
                                'user.enablePublicRestriction': global.lx.config['user.enablePublicRestriction'],
                                'user.enablePublicNonAdminLocalMusic': global.lx.config['user.enablePublicNonAdminLocalMusic'],
                                'user.enablePublicNonAdminBrowserDownload': global.lx.config['user.enablePublicNonAdminBrowserDownload'],
                                'user.enablePublicNonAdminServerCache': global.lx.config['user.enablePublicNonAdminServerCache'],
                                'user.enablePublicFavorites': global.lx.config['user.enablePublicFavorites'],
                                'user.enablePublicNonAdminAccess': global.lx.config['user.enablePublicNonAdminAccess'],
                                'user.enableCustomMusicDir': global.lx.config['user.enableCustomMusicDir'],
                                'user.enableLoginCacheRestriction': global.lx.config['user.enableLoginCacheRestriction'],
                                'user.enableCacheSizeLimit': global.lx.config['user.enableCacheSizeLimit'],
                                'user.cacheSizeLimit': global.lx.config['user.cacheSizeLimit'],
                                maxSnapshotNum: global.lx.config.maxSnapshotNum,
                                'list.addMusicLocationType': global.lx.config['list.addMusicLocationType'],
                                disableTelemetry: global.lx.config.disableTelemetry,
                                'frontend.password': global.lx.config['frontend.password'],
                                'player.enableAuth': global.lx.config['player.enableAuth'],
                                'player.password': global.lx.config['player.password'],
                                'webdav.enable': global.lx.config['webdav.enable'],
                                'webdav.url': global.lx.config['webdav.url'],
                                'webdav.username': global.lx.config['webdav.username'],
                                'webdav.password': global.lx.config['webdav.password'],
                                'webdav.syncPath': global.lx.config['webdav.syncPath'],
                                'webdav.backupPath': global.lx.config['webdav.backupPath'],
                                'sync.interval': global.lx.config['sync.interval'],
                                'sync.backupInterval': global.lx.config['sync.backupInterval'],
                                'proxy.all.enabled': global.lx.config['proxy.all.enabled'],
                                'proxy.all.address': global.lx.config['proxy.all.address'],
                                'admin.path': global.lx.config['admin.path'] ?? '/admin',
                                'player.path': global.lx.config['player.path'] ?? '/',
                                'subsonic.enable': global.lx.config['subsonic.enable'],
                                'subsonic.path': global.lx.config['subsonic.path'],
                                'subsonic.enableDebug': global.lx.config['subsonic.enableDebug'],
                                'subsonic.onlineSearch': global.lx.config['subsonic.onlineSearch'],
                                'subsonic.onlineSearchMode': global.lx.config['subsonic.onlineSearchMode'],
                                'subsonic.onlineSearchSources': global.lx.config['subsonic.onlineSearchSources'],
                                'subsonic.lyricTranslation': global.lx.config['subsonic.lyricTranslation'],
                                'singer.sourcePriority': global.lx.config['singer.sourcePriority'],
                                'artist.maxFetchPages': global.lx.config['artist.maxFetchPages'],
                                'cache.namingPattern': global.lx.config['cache.namingPattern'],
                                'system.allowUnsafeVM': global.lx.config['system.allowUnsafeVM'],
                                users: global.lx.config.users.map(u => ({
                                    name: u.name,
                                    password: u.password,
                                    maxSnapshotNum: u.maxSnapshotNum,
                                    'list.addMusicLocationType': u['list.addMusicLocationType'],
                                    enableCustomMusicDir: u.enableCustomMusicDir,
                                    customMusicDir: u.customMusicDir,
                                    allowOperateCustomMusicDir: u.allowOperateCustomMusicDir,
                                })),
                            }, null, 2)}`;
                            node_fs_1.default.writeFileSync(configPath, configContent);
                            if (typeof global.lx?.saveConfig === 'function') {
                                global.lx.saveConfig();
                            }
                            // 触发一次 WebDAV 同步检查（如果已配置）
                            if (global.lx.webdavSync && global.lx.webdavSync.isConfigured()) {
                                void global.lx.webdavSync.syncChangedFiles();
                            }
                            res.writeHead(200);
                            res.end(JSON.stringify({ success: true, warning }));
                        }
                        catch (e) {
                            res.writeHead(500);
                            res.end('Server Error');
                        }
                    });
                    return;
                }
            }
            // Test Proxy API
            if (pathname === '/api/config/test-proxy' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { address } = JSON.parse(body);
                        if (!address)
                            throw new Error('Missing address');
                        const url = new URL(address);
                        const options = {
                            timeout: 10000,
                            headers: {
                                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/110.0.0.0 Safari/537.36'
                            }
                        };
                        if (url.protocol === 'http:' || url.protocol === 'https:') {
                            options.proxy = address;
                        }
                        else if (url.protocol.startsWith('socks')) {
                            const { SocksProxyAgent } = await import('socks-proxy-agent');
                            options.agent = new SocksProxyAgent(address);
                        }
                        else {
                            throw new Error('Unsupported protocol: ' + url.protocol);
                        }
                        console.log(`[Proxy Test] Trying to connect to baidu.com via ${address}...`);
                        const startTime = Date.now();
                        needle_1.default.get('https://www.baidu.com', options, (err, resp) => {
                            const duration = Date.now() - startTime;
                            if (err) {
                                console.error('[Proxy Test] Failed:', err.message);
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: false, message: err.message }));
                            }
                            else {
                                console.log(`[Proxy Test] Success: ${resp.statusCode} (${duration}ms)`);
                                res.writeHead(200, { 'Content-Type': 'application/json' });
                                res.end(JSON.stringify({ success: true, message: `连接成功 (状态码: ${resp.statusCode}, 耗时: ${duration}ms)` }));
                            }
                        });
                    }
                    catch (err) {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: false, message: err.message }));
                    }
                });
                return;
            }
            // Logs API
            if (pathname === '/api/logs' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                const logType = urlObj.searchParams.get('type') || 'app';
                const lines = parseInt(urlObj.searchParams.get('lines') || '100');
                const logFile = node_path_1.default.join(global.lx.logPath, `${logType}.log`);
                node_fs_1.default.readFile(logFile, 'utf-8', (err, content) => {
                    if (err) {
                        res.writeHead(404);
                        res.end('Log file not found');
                        return;
                    }
                    const logLines = content.split('\n').slice(-lines);
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Cache-Control': 'no-cache, no-store, must-revalidate'
                    });
                    res.end(JSON.stringify({ logs: logLines }));
                });
                return;
            }
            // Stats API
            if (pathname === '/api/stats' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                const stats = {
                    users: global.lx.config.users.length,
                    connectedDevices: status.devices.length,
                    serverStatus: status.status,
                    uptime: process.uptime(),
                    memoryUsage: process.memoryUsage(),
                };
                res.writeHead(200, {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'no-cache, no-store, must-revalidate'
                });
                res.end(JSON.stringify(stats));
                return;
            }
            // WebDAV Test Connection API
            if (pathname === '/api/webdav/test' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                const webdavSync = global.lx.webdavSync;
                if (!webdavSync) {
                    res.writeHead(500);
                    res.end(JSON.stringify({ success: false, message: 'WebDAV not initialized' }));
                    return;
                }
                void webdavSync.testConnection().then((result) => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify(result));
                });
                return;
            }
            // WebDAV Sync File API
            if (pathname === '/api/webdav/sync-file' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                void readBody(req).then(async (body) => {
                    try {
                        const { action, path: filePath } = JSON.parse(body);
                        const webdavSync = global.lx.webdavSync;
                        if (!webdavSync) {
                            res.writeHead(500);
                            res.end(JSON.stringify({ success: false, message: 'WebDAV not initialized' }));
                            return;
                        }
                        let success = false;
                        if (action === 'upload') {
                            success = await webdavSync.uploadFile(filePath);
                        }
                        else if (action === 'download') {
                            success = await webdavSync.downloadFile(filePath);
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success }));
                    }
                    catch (err) {
                        res.writeHead(500);
                        res.end(JSON.stringify({ success: false, message: err.message }));
                    }
                });
                return;
            }
            // WebDAV Backup API
            if (pathname === '/api/webdav/backup' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                const webdavSync = global.lx.webdavSync;
                if (!webdavSync) {
                    res.writeHead(500);
                    res.end(JSON.stringify({ success: false, message: 'WebDAV not initialized' }));
                    return;
                }
                void readBody(req).then((body) => {
                    const { force } = JSON.parse(body || '{}');
                    void webdavSync.uploadBackup(force).then((success) => {
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success }));
                    });
                });
                return;
            }
            // WebDAV Sync All Files API
            if (pathname === '/api/webdav/sync' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                const webdavSync = global.lx.webdavSync;
                if (!webdavSync) {
                    res.writeHead(500);
                    res.end(JSON.stringify({ success: false, message: 'WebDAV not initialized' }));
                    return;
                }
                void webdavSync.syncAllFiles().then((success) => {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success }));
                });
                return;
            }
            // WebDAV Restore API
            if (pathname === '/api/webdav/restore' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                const webdavSync = global.lx.webdavSync;
                if (!webdavSync) {
                    res.writeHead(500);
                    res.end(JSON.stringify({ success: false, message: 'WebDAV not initialized' }));
                    return;
                }
                void webdavSync.restoreFromRemote().then(async (success) => {
                    if (success) {
                        await reloadServerData();
                    }
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success }));
                });
                return;
            }
            // WebDAV Logs API
            if (pathname === '/api/webdav/logs' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                const webdavSync = global.lx.webdavSync;
                if (!webdavSync) {
                    res.writeHead(404);
                    res.end(JSON.stringify({ logs: [] }));
                    return;
                }
                const logs = webdavSync.getSyncLogs();
                res.writeHead(200, {
                    'Content-Type': 'application/json',
                    'Cache-Control': 'no-cache, no-store, must-revalidate'
                });
                res.end(JSON.stringify({ logs }));
                return;
            }
            // WebDAV Progress SSE API
            if (pathname === '/api/webdav/progress' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'] || urlObj.searchParams.get('auth');
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    'Connection': 'keep-alive',
                });
                res.write('retry: 10000\\n\\n');
                const client = res;
                sseClients.add(client);
                req.on('close', () => {
                    sseClients.delete(client);
                });
                return;
            }
            // [新增] 本地备份下载 API
            if (pathname === '/api/backup/download' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'] || urlObj.searchParams.get('auth');
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                try {
                    const webdavSync = global.lx.webdavSync;
                    if (!webdavSync)
                        throw new Error('Backup system not initialized');
                    const zipName = await webdavSync.createBackup();
                    if (!zipName)
                        throw new Error('Backup creation failed');
                    const zipPath = node_path_1.default.join(global.lx.dataPath, zipName);
                    if (!node_fs_1.default.existsSync(zipPath))
                        throw new Error('ZIP file not found');
                    res.writeHead(200, {
                        'Content-Type': 'application/zip',
                        'Content-Disposition': `attachment; filename="${zipName}"`,
                    });
                    const readStream = node_fs_1.default.createReadStream(zipPath);
                    readStream.pipe(res);
                    readStream.on('finish', () => {
                        // 延时删除本地临时ZIP文件
                        setTimeout(() => {
                            if (node_fs_1.default.existsSync(zipPath))
                                node_fs_1.default.unlinkSync(zipPath);
                        }, 5000);
                    });
                }
                catch (err) {
                    res.writeHead(500);
                    res.end(err.message);
                }
                return;
            }
            // [新增] 本地备份还原 API
            if (pathname === '/api/backup/upload' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                const form = (0, formidable_1.default)({ multiples: false, uploadDir: node_os_1.default.tmpdir() });
                form.parse(req, async (err, fields, files) => {
                    if (err) {
                        res.writeHead(500);
                        res.end('Upload failed: ' + err.message);
                        return;
                    }
                    // formidable v3 字段返回可能是数组
                    let file = files.backup || files.file || Object.values(files)[0];
                    if (Array.isArray(file))
                        file = file[0];
                    if (!file || !file.filepath) {
                        res.writeHead(400);
                        res.end('No ZIP file uploaded');
                        return;
                    }
                    try {
                        const webdavSync = global.lx.webdavSync;
                        if (!webdavSync)
                            throw new Error('Restore system not initialized');
                        await webdavSync.extractZip(file.filepath, global.lx.dataPath);
                        // 删除临时上传的文件
                        if (node_fs_1.default.existsSync(file.filepath))
                            node_fs_1.default.unlinkSync(file.filepath);
                        // [新增] 还原后自动触发重载
                        await reloadServerData();
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true, message: 'Restore from local ZIP success and reloaded' }));
                    }
                    catch (restoreErr) {
                        console.error('Local Restore Error:', restoreErr);
                        res.writeHead(500);
                        res.end('Restore failed: ' + restoreErr.message);
                    }
                });
                return;
            }
            // [新增] 管理重载 API
            if (pathname === '/api/admin/reload' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                try {
                    await reloadServerData();
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ success: true, message: 'Server data reloaded from disk' }));
                }
                catch (err) {
                    res.writeHead(500);
                    res.end(err.message);
                }
                return;
            }
            // Restart Server API
            if (pathname === '/api/restart' && req.method === 'POST') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, message: 'Server restarting...' }));
                // 延迟1秒后重启
                setTimeout(() => {
                    console.log('Server restarting by admin request...');
                    // 尝试通过更新文件时间戳触发 nodemon 重启
                    const entryFile = node_path_1.default.join(process.cwd(), 'src', 'index.ts');
                    try {
                        if (node_fs_1.default.existsSync(entryFile)) {
                            const time = new Date();
                            node_fs_1.default.utimesSync(entryFile, time, time);
                        }
                        else {
                            process.exit(0);
                        }
                    }
                    catch (err) {
                        console.error('Restart failed, forcing exit:', err);
                        process.exit(0);
                    }
                }, 1000);
                return;
            }
            // File Management - List Files
            if (pathname === '/api/files' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                const dirPath = urlObj.searchParams.get('path') || '';
                const fullPath = node_path_1.default.join(global.lx.dataPath, dirPath);
                // 安全检查：确保路径在 dataPath 内
                if (!fullPath.startsWith(global.lx.dataPath)) {
                    res.writeHead(403);
                    res.end('Forbidden');
                    return;
                }
                try {
                    const items = node_fs_1.default.readdirSync(fullPath).map(name => {
                        const itemPath = node_path_1.default.join(fullPath, name);
                        const stat = node_fs_1.default.statSync(itemPath);
                        return {
                            name,
                            path: node_path_1.default.relative(global.lx.dataPath, itemPath),
                            isDirectory: stat.isDirectory(),
                            size: stat.size,
                            mtime: stat.mtime.getTime(),
                        };
                    });
                    res.writeHead(200, {
                        'Content-Type': 'application/json',
                        'Cache-Control': 'no-cache, no-store, must-revalidate'
                    });
                    res.end(JSON.stringify({ items }));
                }
                catch (err) {
                    res.writeHead(500);
                    res.end(JSON.stringify({ error: err.message }));
                }
                return;
            }
            // File Management - Download File
            if (pathname === '/api/files/download' && req.method === 'GET') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                const filePath = urlObj.searchParams.get('path') || '';
                const fullPath = node_path_1.default.join(global.lx.dataPath, filePath);
                if (!fullPath.startsWith(global.lx.dataPath)) {
                    res.writeHead(403);
                    res.end('Forbidden');
                    return;
                }
                try {
                    const content = node_fs_1.default.readFileSync(fullPath);
                    res.writeHead(200, {
                        'Content-Type': 'application/octet-stream',
                        'Content-Disposition': `attachment; filename="${node_path_1.default.basename(fullPath)}"`,
                    });
                    res.end(content);
                }
                catch (err) {
                    res.writeHead(404);
                    res.end('File not found');
                }
                return;
            }
            // File Management - Create/Update File
            if (pathname === '/api/files' && (req.method === 'POST' || req.method === 'PUT')) {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { path: filePath, content, isDirectory } = JSON.parse(body);
                        const fullPath = node_path_1.default.join(global.lx.dataPath, filePath);
                        if (!fullPath.startsWith(global.lx.dataPath)) {
                            res.writeHead(403);
                            res.end('Forbidden');
                            return;
                        }
                        if (isDirectory) {
                            node_fs_1.default.mkdirSync(fullPath, { recursive: true });
                        }
                        else {
                            const dir = node_path_1.default.dirname(fullPath);
                            if (!node_fs_1.default.existsSync(dir)) {
                                node_fs_1.default.mkdirSync(dir, { recursive: true });
                            }
                            node_fs_1.default.writeFileSync(fullPath, content || '');
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (err) {
                        res.writeHead(500);
                        res.end(JSON.stringify({ success: false, message: err.message }));
                    }
                });
                return;
            }
            // File Management - Delete File
            if (pathname === '/api/files' && req.method === 'DELETE') {
                const auth = req.headers['x-frontend-auth'];
                if (auth !== global.lx.config['frontend.password']) {
                    res.writeHead(401);
                    res.end('Unauthorized');
                    return;
                }
                void readBody(req).then(body => {
                    try {
                        const { path: filePath } = JSON.parse(body);
                        const fullPath = node_path_1.default.join(global.lx.dataPath, filePath);
                        if (!fullPath.startsWith(global.lx.dataPath)) {
                            res.writeHead(403);
                            res.end('Forbidden');
                            return;
                        }
                        const stat = node_fs_1.default.statSync(fullPath);
                        if (stat.isDirectory()) {
                            node_fs_1.default.rmSync(fullPath, { recursive: true });
                        }
                        else {
                            node_fs_1.default.unlinkSync(fullPath);
                        }
                        res.writeHead(200, { 'Content-Type': 'application/json' });
                        res.end(JSON.stringify({ success: true }));
                    }
                    catch (err) {
                        res.writeHead(500);
                        res.end(JSON.stringify({ success: false, message: err.message }));
                    }
                });
                return;
            }
        }
        const endUrl = `/${req.url?.split('/').at(-1) ?? ''}`;
        let code;
        let msg;
        switch (endUrl) {
            case '/hello':
                // 新增：如果禁用了根路径，且当前访问的是根路径 (例如 /hello 而不是 /user/hello)，则拒绝
                if (!global.lx.config['user.enableRoot']) {
                    const parts = pathname.split('/').filter(p => p);
                    // parts.length <= 1 说明没有用户名部分，只有 'hello'
                    if (parts.length <= 1) {
                        code = 403;
                        msg = 'Root access disabled';
                        break;
                    }
                }
                code = 200;
                msg = constants_1.SYNC_CODE.helloMsg;
                break;
            case '/id':
                // 新增：同上，对 /id 接口也进行同样的检查
                if (!global.lx.config['user.enableRoot']) {
                    const parts = pathname.split('/').filter(p => p);
                    if (parts.length <= 1) {
                        code = 403;
                        msg = 'Root access disabled';
                        break;
                    }
                }
                code = 200;
                msg = constants_1.SYNC_CODE.idPrefix + (0, user_1.getServerId)();
                break;
            case '/ah':
                let targetUserName;
                // 1. 尝试匹配用户路径 /<userName>/ah
                if (global.lx.config['user.enablePath']) {
                    const parts = pathname.split('/').filter(p => p);
                    // parts 应该是 ['username', 'ah']
                    if (parts.length > 1 && parts[parts.length - 1] === 'ah') {
                        targetUserName = decodeURIComponent(parts[parts.length - 2]);
                    }
                }
                // 2. 如果没有匹配到用户名（说明是访问的根路径 /ah，或者 URL 格式不对）
                if (!targetUserName) {
                    // 如果未开启根路径模式，则拒绝访问
                    if (!global.lx.config['user.enableRoot']) {
                        res.writeHead(403);
                        res.end('Access denied: Root path access is disabled. Please use /<username>/ah');
                        return;
                    }
                    // 如果开启了根路径，targetUserName 保持 undefined，authCode 会遍历尝试所有用户
                }
                // 将 targetUserName 传递给 authCode
                void (0, auth_1.authCode)(req, res, global.lx.config.users, targetUserName);
                break;
            default:
                // 如果设置了独立后台路径，兜底拦截根目录访问请求
                if (global.lx.config['admin.path'] && (pathname === '/' || pathname === '/index.html')) {
                    code = 404;
                    msg = 'Not Found';
                    break;
                }
                // Serve static files
                // If root, serve index.html
                let filePath = node_path_1.default.join(process.cwd(), 'public', pathname === '/' ? 'index.html' : pathname);
                // Prevent directory traversal
                if (!filePath.startsWith(node_path_1.default.join(process.cwd(), 'public'))) {
                    code = 403;
                    msg = 'Forbidden';
                    break;
                }
                // Check if file exists, if not fall back to 404 handled by serveStatic or check original logic
                if (node_fs_1.default.existsSync(filePath) && node_fs_1.default.statSync(filePath).isFile()) {
                    serveStatic(req, res, filePath);
                    return;
                }
                code = 404;
                msg = 'Not Found';
                break;
        }
        if (!code)
            return;
        res.writeHead(code);
        res.end(msg);
    });
    wss = new ws_1.WebSocketServer({
        noServer: true,
        perMessageDeflate: false,
    });
    // WebDAV Sync Progress Broadcast
    if (global.lx.webdavSync) {
        // 移除旧的监听器以防重复添加
        global.lx.webdavSync.removeAllListeners('progress');
        global.lx.webdavSync.on('progress', (data) => {
            // Broadcast to WebSocket clients
            if (wss) {
                const msg = JSON.stringify({ type: 'webdav_progress', data });
                for (const client of wss.clients) {
                    if (client.readyState === ws_1.WebSocket.OPEN) {
                        client.send(msg);
                    }
                }
            }
            // Broadcast to SSE clients
            const sseMsg = `data: ${JSON.stringify(data)}\n\n`;
            for (const client of sseClients) {
                client.write(sseMsg);
            }
        });
    }
    wss.on('connection', function (socket, request) {
        socket.isReady = false;
        socket.moduleReadys = {
            list: false,
            dislike: false,
        };
        socket.feature = {
            list: false,
            dislike: false,
        };
        socket.on('pong', () => {
            socket.isAlive = true;
        });
        // const events = new Map<keyof ActionsType, Array<(err: Error | null, data: LX.Sync.ActionSyncType[keyof LX.Sync.ActionSyncType]) => void>>()
        // const events = new Map<keyof LX.Sync.ActionSyncType, Array<(err: Error | null, data: LX.Sync.ActionSyncType[keyof LX.Sync.ActionSyncType]) => void>>()
        // let events: Partial<{ [K in keyof LX.Sync.ActionSyncType]: Array<(data: LX.Sync.ActionSyncType[K]) => void> }> = {}
        let closeEvents = [];
        let disconnected = false;
        const msg2call = (0, message2call_1.createMsg2call)({
            funcsObj: sync_1.callObj,
            timeout: 120 * 1000,
            sendMessage(data) {
                if (disconnected)
                    throw new Error('disconnected');
                void (0, tools_1.encryptMsg)(socket.keyInfo, JSON.stringify(data)).then((data) => {
                    // console.log('sendData', eventName)
                    socket.send(data);
                }).catch(err => {
                    log4js_1.syncLog.error('encrypt message error:', err);
                    log4js_1.syncLog.error(err.message);
                    socket.close(constants_1.SYNC_CLOSE_CODE.failed);
                });
            },
            onCallBeforeParams(rawArgs) {
                return [socket, ...rawArgs];
            },
            onError(error, path, groupName) {
                const name = groupName ?? '';
                const userName = socket.userInfo?.name ?? '';
                const deviceName = socket.keyInfo?.deviceName ?? '';
                log4js_1.syncLog.error(`sync call ${userName} ${deviceName} ${name} ${path.join('.')} error:`, error);
                // if (groupName == null) return
                // // TODO
                // socket.close(SYNC_CLOSE_CODE.failed)
            },
        });
        socket.remote = msg2call.remote;
        socket.remoteQueueList = msg2call.createQueueRemote('list');
        socket.remoteQueueDislike = msg2call.createQueueRemote('dislike');
        socket.addEventListener('message', ({ data }) => {
            if (typeof data != 'string')
                return;
            void (0, tools_1.decryptMsg)(socket.keyInfo, data).then((data) => {
                let syncData;
                try {
                    syncData = JSON.parse(data);
                }
                catch (err) {
                    log4js_1.syncLog.error('parse message error:', err);
                    socket.close(constants_1.SYNC_CLOSE_CODE.failed);
                    return;
                }
                msg2call.message(syncData);
            }).catch(err => {
                log4js_1.syncLog.error('decrypt message error:', err);
                log4js_1.syncLog.error(err.message);
                socket.close(constants_1.SYNC_CLOSE_CODE.failed);
            });
        });
        socket.addEventListener('close', () => {
            const err = new Error('closed');
            try {
                for (const handler of closeEvents)
                    void handler(err);
            }
            catch (err) {
                log4js_1.syncLog.error(err?.message);
            }
            closeEvents = [];
            disconnected = true;
            msg2call.destroy();
            if (socket.isReady) {
                log4js_1.accessLog.info('deconnection', socket.userInfo.name, socket.keyInfo.deviceName);
                // events = {}
                if (!status.devices.map(d => (0, user_1.getUserName)(d.clientId)).filter(n => n == socket.userInfo.name).length)
                    handleUnconnection(socket.userInfo.name);
            }
            else {
                const queryData = new URL(request.url, host).searchParams;
                log4js_1.accessLog.info('deconnection', queryData.get('i'));
            }
        });
        socket.onClose = function (handler) {
            closeEvents.push(handler);
            return () => {
                closeEvents.splice(closeEvents.indexOf(handler), 1);
            };
        };
        socket.broadcast = function (handler) {
            if (!wss)
                return;
            for (const client of wss.clients)
                handler(client);
        };
        void handleConnection(socket, request);
    });
    httpServer.on('upgrade', function upgrade(request, socket, head) {
        socket.addListener('error', onSocketError);
        // 调用全局定义的 authConnection (在文件顶部约113行已经定义过)
        authConnection(request, (err, success) => {
            // 如果报错或者 success 为 false，则拒绝连接
            if (err || !success) {
                // console.log('Auth failed', err)
                socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
                socket.destroy();
                return;
            }
            socket.removeListener('error', onSocketError);
            // 鉴权通过，升级协议
            // 强制删除压缩扩展头，防止 permessage-deflate 协商导致 "RSV1 must be clear" 错误
            delete request.headers['sec-websocket-extensions'];
            wss?.handleUpgrade(request, socket, head, function done(ws) {
                wss?.emit('connection', ws, request);
            });
        });
    });
    const interval = setInterval(() => {
        wss?.clients.forEach(socket => {
            if (socket.isAlive == false) {
                log4js_1.syncLog.info('alive check false:', socket.userInfo.name, socket.keyInfo.deviceName);
                socket.terminate();
                return;
            }
            socket.isAlive = false;
            socket.ping(noop);
            if (socket.keyInfo.isMobile)
                socket.send('ping', noop);
        });
    }, 30000);
    wss?.on('close', function close() {
        clearInterval(interval);
    });
    httpServer.on('error', error => {
        console.log(error);
        reject(error);
    });
    httpServer.on('listening', () => {
        const addr = httpServer.address();
        // console.log(addr)
        if (!addr) {
            reject(new Error('address is null'));
            return;
        }
        const bind = typeof addr == 'string' ? `pipe ${addr}` : `port ${addr.port}`;
        log4js_1.startupLog.info(`Listening on ${ip} ${bind}`);
        resolve(null);
        void (0, sync_1.registerLocalSyncEvent)(wss);
        // [256] 环境变量注入实例激活码:本地无有效实例记录时离线验签落库;
        // 不覆盖后台已激活/已解绑记录,失败仅告警不阻断启动。
        try {
            const envKey = process.env.NM_LICENSE_KEY || process.env.LICENSE_KEY || '';
            const existingInst = loadInstance();
            if (envKey && !(existingInst && existingInst.licenseKey)) {
                const ar = activateInstanceByKey(envKey, 'env-auto');
                if (ar.ok) log4js_1.startupLog.info(`[license] 环境变量实例激活成功: ${ar.ent && ar.ent.plan}`);
                else console.warn(`[license] 环境变量实例激活失败: ${ar.reason}`);
            }
        } catch (envActivationErr) {
            console.warn('[license] 环境变量实例激活异常:', envActivationErr && envActivationErr.message);
        }
    });
    host = `http://${ip.includes(':') ? `[${ip}]` : ip}:${port}`;
    httpServer.listen(port, ip);
    scheduleSourceAutoUpdate(); // [lx172] 每日共享源自动更新
    scheduleSourceHealthCheck(); // [lx173] 每 6h 音源有效性检测+连续失败自动禁用
});
// const handleStopServer = async() => new Promise<void>((resolve, reject) => {
//   if (!wss) return
//   for (const client of wss.clients) client.close(SYNC_CLOSE_CODE.normal)
//   unregisterLocalSyncEvent()
//   wss.close()
//   wss = null
//   httpServer.close((err) => {
//     if (err) {
//       reject(err)
//       return
//     }
//     resolve()
//   })
// })
// export const stopServer = async() => {
//   codeTools.stop()
//   if (!status.status) {
//     status.status = false
//     status.message = ''
//     status.address = []
//     status.code = ''
//     sendStatus(status)
//     return
//   }
//   console.log('stoping sync server...')
//   await handleStopServer().then(() => {
//     console.log('sync server stoped')
//     status.status = false
//     status.message = ''
//     status.address = []
//     status.code = ''
//   }).catch(err => {
//     console.log(err)
//     status.message = err.message
//   }).finally(() => {
//     sendStatus(status)
//   })
// }
const startServer = async (port, ip) => {
    // Initialize file cache settings from global config
    if (global.lx.config) {
        if (global.lx.config.serverCacheLocation)
            fileCache.setCacheLocation(global.lx.config.serverCacheLocation);
        global.lx.config['cache.namingPattern'] = fileCache.setNamingPattern(global.lx.config['cache.namingPattern']);
        // Background sync cache index for active users
        if (global.lx.config.users) {
            for (const user of global.lx.config.users) {
                void fileCache.syncCacheIndex(user.name);
            }
        }
    }
    // [新增] 注入歌词获取钩子：用于服务器缓存时自动嵌入 USLT 标签
    // SDK 的 getLyric() 返回 { promise, cancel }，必须 await .promise
    fileCache.setLyricFetcher(async (songInfo) => {
        try {
            const source = songInfo.source;
            if (!source || !musicSdk[source] || !musicSdk[source].getLyric) {
                console.log(`[LyricFetcher] Skip: source="${source}" not supported`);
                return null;
            }
            // [Fix] Strip source prefix from songmid (e.g. "tx_004bd0..." -> "004bd0...")
            let songmid = songInfo.songmid || songInfo.id || '';
            const sourcePrefix = `${source}_`;
            if (songmid.startsWith(sourcePrefix))
                songmid = songmid.slice(sourcePrefix.length);
            if (!songmid) {
                console.log(`[LyricFetcher] Skip: empty songmid`);
                return null;
            }
            console.log(`[LyricFetcher] Fetching lyric: ${source}_${songmid} (${songInfo.name})`);
            const requestObj = musicSdk[source].getLyric({
                songmid,
                name: songInfo.name || '',
                singer: songInfo.singer || '',
                hash: songInfo.hash || '',
                interval: songInfo.interval || '',
            });
            const result = await requestObj.promise;
            const lyricText = result?.lyric || result?.lrc || null;
            console.log(`[LyricFetcher] Result: ${lyricText ? lyricText.length + ' chars' : 'null'}`);
            return lyricText;
        }
        catch (e) {
            console.warn(`[LyricFetcher] Failed for "${songInfo.name}":`, e.message || e);
            return null;
        }
    });
    // if (status.status) await handleStopServer()
    log4js_1.startupLog.info(`starting sync server in ${process.env.NODE_ENV == 'production' ? 'production' : 'development'}`);
    const proxyEnabled = global.lx.config['proxy.all.enabled'];
    const proxyAddress = global.lx.config['proxy.all.address'];
    console.log(`[Proxy] Music SDK Proxy: ${proxyEnabled ? `Enabled (${proxyAddress})` : 'Disabled'}`);
    log4js_1.startupLog.info(`Music SDK Proxy: ${proxyEnabled ? `Enabled (${proxyAddress})` : 'Disabled'}`);
    try {
        await musicSdk.init();
        log4js_1.startupLog.info('musicSdk initialized');
    }
    catch (err) {
        log4js_1.startupLog.error('musicSdk init failed:', err);
    }
    // 初始化自定义源
    try {
        console.log('[Server] Initializing custom user APIs...');
        // 修改：不传参数，默认加载 open + 所有用户源
        await (0, userApi_1.initUserApis)();
        console.log('[Server] Custom user APIs initialized');
    }
    catch (err) {
        console.error('[Server] Failed to initialize user APIs:', err.message);
    }
    // [Fix] 服务启动时从 _open 用户 settings.json 读取 serverCacheLocation 并预初始化 fileCache，
    // 避免前端初始化同步时因服务端内存状态（默认 'root'）与持久化设置不一致而触发权限检查返回 403
    try {
        const openUserSpace = (0, user_1.getUserSpace)('_open');
        const settingsPath = node_path_1.default.join(openUserSpace.dataManage.userDir, constants_1.File.userSettingsJSON);
        if (node_fs_1.default.existsSync(settingsPath)) {
            const savedSettings = JSON.parse(node_fs_1.default.readFileSync(settingsPath, 'utf8'));
            if (savedSettings.serverCacheLocation) {
                fileCache.setCacheLocation(savedSettings.serverCacheLocation);
                console.log(`[Server] Restored fileCache location from settings: ${savedSettings.serverCacheLocation}`);
            }
            if (savedSettings.serverCacheNamingPattern) {
                const normalizedNamingPattern = fileCache.setNamingPattern(savedSettings.serverCacheNamingPattern);
                console.log(`[Server] Restored cache naming pattern from settings: ${normalizedNamingPattern}`);
            }
        }
    }
    catch (err) {
        console.warn('[Server] Failed to restore fileCache location:', err.message);
    }
    serverDownloadQueue.initialize(async (task) => {
        const songInfo = normalizeSongInfo(task.songInfo);
        const apiUsername = task.username === '_open' ? 'open' : task.username;
        const resolved = await resolveServerSong(songInfo, task.requestedQuality, apiUsername, true);
        return {
            url: resolved.url,
            quality: resolved.quality,
            songInfo: resolved.songInfo,
            requestedSource: resolved.requestedSource,
            downloadSource: resolved.downloadSource,
            sourceName: resolved.sourceName,
        };
    });
    remasterQueue.initialize(async (songInfo, requestedQuality, username) => {
        const apiUsername = username === '_open' ? 'open' : username;
        const resolved = await resolveServerSong(songInfo, requestedQuality, apiUsername, true);
        return {
            url: resolved.url,
            quality: resolved.quality,
        };
    });
    await handleStartServer(port, ip).then(() => {
        // console.log('sync server started')
        status.status = true;
        status.message = '';
        status.address = ip == '0.0.0.0' ? (0, tools_1.getAddress)() : [ip];
        // void generateCode()
        // codeTools.start()
    }).catch(err => {
        console.log(err);
        status.status = false;
        status.message = err.message;
        status.address = [];
        // status.code = ''
    });
    // .finally(() => {
    //   sendStatus(status)
    // })
};
exports.startServer = startServer;
const getStatus = () => status;
exports.getStatus = getStatus;
// export const generateCode = async() => {
//   status.code = handleGenerateCode()
//   sendStatus(status)
//   return status.code
// }
const getDevices = async (userName) => {
    const userSpace = (0, user_1.getUserSpace)(userName);
    return userSpace.getDecices();
};
exports.getDevices = getDevices;
const removeDevice = async (userName, clientId) => {
    if (wss) {
        for (const client of wss.clients) {
            if (client.userInfo?.name == userName && client.keyInfo?.clientId == clientId)
                client.close(constants_1.SYNC_CLOSE_CODE.normal);
        }
    }
    const userSpace = (0, user_1.getUserSpace)(userName);
    await userSpace.removeDevice(clientId);
};
exports.removeDevice = removeDevice;
