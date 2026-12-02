"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const config = {
    serverName: 'lxserver', // 同步服务名称
    'proxy.enabled': false, // 是否使用代理转发请求到本服务器
    'proxy.header': 'x-real-ip', // 代理转发的请求头 原始IP
    bindIP: '0.0.0.0', // 绑定IP
    port: 9527, // 端口
    'user.enablePath': true, // 是否开启用户路径
    'user.enableRoot': false, // 是否开启根路径
    'user.enablePublicRestriction': true, // 是否启用公开用户权限限制
    'user.enablePublicNonAdminLocalMusic': false, // 是否开启非管理员访问本地音乐
    'user.enablePublicNonAdminBrowserDownload': true, // 是否开启非管理员浏览器下载
    'user.enablePublicNonAdminServerCache': false, // 是否开启非管理员服务器缓存
    'user.enablePublicFavorites': false, // 是否开启公开收藏和歌曲
    'user.enablePublicNonAdminAccess': false, // 是否开启非管理员访问公开收藏和歌曲
    'user.enableCustomMusicDir': false, // 是否启用自定义歌曲目录
    'user.enableLoginCacheRestriction': false, // 是否启用登录用户缓存限制
    'user.enableCacheSizeLimit': false, // 是否启用缓存空间限制
    'user.cacheSizeLimit': 2000, // 缓存空间限制大小 (MB)
    // [曲库体系 v2] 云曲库配额(见 server/server/publicLibrary.js;决策 5:默认 10GB 后台可改)
    'cloudLibrary.enableQuota': true, // 是否启用云曲库配额
    'cloudLibrary.defaultQuotaMB': 10240, // 云曲库默认配额 (MB);逐账号覆盖在运行时 cloudLibrary.userQuotaMB
    // [曲库体系 v2] 公共曲库(吸收合并旧 sharedLibraries,过渡共存;字段语义见 publicLibrary.js DEFAULT_PUBLIC)
    // [v2.2 多源] sources=多源源表(本地目录/WebDAV/OpenList 三型,见 normalizeSource);旧单目录 dir 自动迁移为首个本地源
    publicLibrary: { enabled: false, name: '公共曲库', dir: '', sources: [], authorizedUsers: [], userPrefs: {}, scan: { syncedAt: 0, songs: 0, albums: 0, artists: 0, totalBytes: 0 }, migratedFrom: [] },
    maxSnapshotNum: 10, // 公共最大备份快照数
    'list.addMusicLocationType': 'top', // 公共添加歌曲到我的列表时的位置 top | bottom，参考客户端的「设置 → 列表设置 → 添加歌曲到列表时的位置」
    disableTelemetry: false, // 是否禁用数据收集（仅用于开源项目改进，不含敏感信息）
    users: [
    // 用户配置例子
    // {
    //   name: 'user1', // 用户名，必须，不能与其他用户名重复
    //   password: '123.def', // 是连接密码，必须，不能与其他用户密码重复，若在外网，务必增加密码复杂度
    //   maxSnapshotNum: 10, // 可选，最大备份快照数
    //   'list.addMusicLocationType': 'top', // 可选，添加歌曲到我的列表时的位置 top | bottom，参考客户端的「设置 → 列表设置 → 添加歌曲到列表时的位置」
    //   enableCustomMusicDir: false, // 可选，是否启用此用户自定义歌曲目录
    //   customMusicDir: '', // 可选，自定义歌曲目录绝对路径
    //   allowOperateCustomMusicDir: false, // 可选，是否允许操作目录歌曲（如删除、洗版）
    //   allowWriteCustomMusicDir: false, // 可选，是否允许写入歌曲文件（如关联、更新元信息、嵌入歌词）
    // },
    ],
    'frontend.password': '123456',
    // WebDAV 配置
    'webdav.enable': false,
    'webdav.url': '',
    'webdav.username': '',
    'webdav.password': '',
    'webdav.syncPath': '/lx-sync', // 增量同步远程路径
    'webdav.backupPath': '/lx-sync-backups', // 全量备份远程路径
    'sync.interval': 60, // 同步间隔（分钟）默认1小时
    'sync.backupInterval': 24, // 全量备份间隔（小时）默认24小时
    // Web播放器配置
    'player.enableAuth': false,
    'player.password': '123456',
    // 代理配置
    'proxy.all.enabled': false,
    'proxy.all.address': '',
    // 访问路径配置
    'admin.path': '/admin', // 后台管理路径
    'player.path': '/', // 播放器路径，默认为根路径 /
    'subsonic.enable': true, // 是否启用 Subsonic 服务
    'subsonic.path': '/rest', // Subsonic 访问路径
    'subsonic.enableDebug': false, // 是否开启 Subsonic 调试日志模式
    'subsonic.onlineSearch': true, // 是否开启 Subsonic 在线全网搜索
    'subsonic.onlineSearchMode': 'fallback', // 在线搜索模式: fallback | merge | local_only
    'subsonic.onlineSearchSources': 'wy,tx,kw,kg,mg', // 在线搜索默认平台
    'subsonic.lyricTranslation': true, // 是否在 Subsonic 歌词中包含翻译
    'singer.sourcePriority': ['tx', 'wy'], // 歌手信息源优先级
    'artist.maxFetchPages': 20, // 歌手歌曲最大抓取页数
    'cache.namingPattern': 'simple', // 缓存命名规则
    'system.allowUnsafeVM': false, // 是否允许运行 VM 模式自定义源脚本
    // [1124 商业化] 权益/档位骨架:tiers 留空=用 licenseEntitlement.js 默认占位;档位端型/权益/配额待拍板后在此覆盖
    license: {
        enabled: true,
        // 配额拦截总开关:false=骨架期只判定不拒绝(不锁存量);true=超限返回 403。实例级上限 -1=不限。
        enforce: {
            enabled: false,
            maxUsers: -1,       // 后台实例允许注册的账号总数(实例级)
            publicGrant: -1,    // 公共曲库授权人数上限(实例级)
            // 注册频率限制(防批量撞码/多开):骨架期默认关;开启后同一来源在 windowSec 窗口内注册尝试超 maxAttempts 返 429。
            // 注:网关后取真实 IP 需在可信反代后解析 XFF;当前为粗粒度内存节流,重启清零。
            registerRate: { enabled: false, windowSec: 60, maxAttempts: 5 },
        },
        tiers: {},
        // [1125] 爱发电渠道:plan_id / 商品页 / SKU→档位映射(公开信息,非敏感)。
        // 凭证(userId / apiToken)仅存本地 data/afdian-credential.json,不入仓 / 前端 / 文档明文。
        // 注:SKU↔档位顺序按店铺给出顺序低→高先接,待核对店铺 SKU 名称后复核。
        afdian: {
            planId: '528f3c58bb2111f1aab25254001e7c00',
            itemUrl: 'https://afdian.com/item/528f3c58bb2111f1aab25254001e7c00',
            skuMap: {
                '5297094cbb2111f19daf5254001e7c00': 'free',
                '529e3ceebb2111f184435254001e7c00': 'tier2',
                '00786666bb4311f19f185254001e7c00': 'tier3',
                '007fae08bb4311f1af445254001e7c00': 'tier4',
            },
        },
    },
};
exports.default = config;
