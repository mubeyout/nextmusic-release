"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.clearAllCache = exports.getCacheStats = exports.serveCacheFile = exports.setIndexEmbedLyric = exports.getLyricFetcher = exports.getIndexItemByFilename = exports.stopUserTasks = exports.replaceDownloadedMusicItem = exports.getDownloadedMusicItems = exports.downloadAndCache = exports.alignOrphanLyric = exports.saveLyricCache = exports.checkLyricCache = exports.readCachedEmbeddedLyrics = exports.checkCache = exports.getCacheLocation = exports.setCacheLocation = exports.removeCacheFile = exports.cleanEmptyParentDirs = exports.getCacheCover = exports.linkLocalFile = exports.batchUpdateMetadata = exports.batchRenameCacheFiles = exports.getCacheList = exports.syncCacheIndex = exports.getFileName = exports.detectDownloadSource = exports.parseDurationSeconds = exports.extractSongMetadata = exports.extractNativeIds = exports.normalizeSongId = exports.embedLyricsIntoFile = exports.getAudioMetadataUnsupportedStatus = exports.indexManager = exports.getCoverCacheDir = exports.getCacheDir = exports.setLyricFetcher = exports.activeTasks = exports.getProgressKey = exports.cacheProgress = exports.setUserCacheLocation = exports.invalidateUserCacheLocations = exports.getUserCacheLocation = exports.CACHE_ROOTS = exports.setUserNamingPattern = exports.getUserNamingPattern = exports.getNamingPattern = exports.setNamingPattern = exports.normalizeNamingPattern = exports.CACHE_NAMING_PATTERNS = void 0;
exports.deleteSubDirectory = exports.renameSubDirectory = exports.categorizeFiles = exports.createSubDirectory = exports.getSubDirectories = exports.switchBaseLocation = exports.switchFolder = exports.cleanupAllCaches = exports.checkAndCleanupCache = exports.cleanupStaleTempFiles = exports.clearLyricCache = exports.deleteOrphanLyrics = exports.listOrphanLyrics = void 0;
exports.registerOpenListCacheFile = registerOpenListCacheFile;
exports.unregisterOpenListCacheFile = unregisterOpenListCacheFile;
const node_async_hooks_1 = require("node:async_hooks");
const cacheCleanup_1 = require("./cacheCleanup");
const ratingIdentityLock_1 = require("../rating/ratingIdentityLock");
const backupPolicy_1 = require("../../utils/backupPolicy.js");
const security_1 = require("../auth/security");
const serveFile_1 = require("../http/serveFile");
const cacheBrowseLocation_1 = require("./cacheBrowseLocation");
const remasterStaging_1 = require("../task/remasterStaging");
const fs_1 = __importDefault(require("fs"));
const path_1 = __importDefault(require("path"));
const http_1 = __importDefault(require("http"));
const https_1 = __importDefault(require("https"));
const crypto_1 = __importDefault(require("crypto"));
const { MusicTagger, MetaPicture } = require('music-tag-native');
/**
 * OpenList 同步/下载回填缓存索引的对外封装。
 * 供 openlistBackup 在「下载/双向同步」把远端文件落到本地后登记为缓存条目，
 * 以及在「删除本地文件」时注销缓存条目，使应用能正确识别本地文件是否存在。
 */
function registerOpenListCacheFile(username, item, folder) {
    exports.indexManager.update(username, item, folder);
}
function unregisterOpenListCacheFile(username, songId, folder, quality) {
    exports.indexManager.remove(username, songId, folder, quality);
}
const lrcTool_1 = require("../../utils/lrcTool");
const common_1 = require("../../utils/common");
const user_1 = require("../../user");
// --- Cache Naming Patterns ---
exports.CACHE_NAMING_PATTERNS = {
    STANDARD: 'standard', // {Name}_-_{Singer}_-_{Source}_-_{ID}_-_{Quality}
    SIMPLE: 'simple', // {Name} - {Singer} - {Quality} - {Album}
    SINGER_NAME_QUALITY_ALBUM: 'singer_name_quality_album', // {Singer} - {Name} - {Quality} - {Album}
    SINGER_NAME: 'singer_name', // {Singer} - {Name}
    NAME_SINGER: 'name_singer' // {Name} - {Singer}
};
let currentNamingPattern = exports.CACHE_NAMING_PATTERNS.SIMPLE;
const userNamingPatternMap = new Map();
const normalizeNamingPattern = (pattern) => {
    if (Object.values(exports.CACHE_NAMING_PATTERNS).includes(pattern)) {
        return pattern;
    }
    return exports.CACHE_NAMING_PATTERNS.SIMPLE;
};
exports.normalizeNamingPattern = normalizeNamingPattern;
const setNamingPattern = (pattern) => {
    currentNamingPattern = (0, exports.normalizeNamingPattern)(pattern);
    // 仅更新全局回退值，清空缓存映射以使未自定义用户继承新全局值，绝不覆盖用户已保存的个性化设置
    userNamingPatternMap.clear();
    return currentNamingPattern;
};
exports.setNamingPattern = setNamingPattern;
const getNamingPattern = () => currentNamingPattern;
exports.getNamingPattern = getNamingPattern;
const getUserNamingPattern = (username) => {
    if ((0, remasterStaging_1.isRemasterStage)(username))
        return remasterStaging_1.remasterStaging.get(username).namingPattern;
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    if (userNamingPatternMap.has(normalizedUsername)) {
        return userNamingPatternMap.get(normalizedUsername);
    }
    try {
        const userSpace = (0, user_1.getUserSpace)(normalizedUsername);
        const settingsPath = path_1.default.join(userSpace.dataManage.userDir, 'settings.json');
        if (fs_1.default.existsSync(settingsPath)) {
            const settings = JSON.parse(fs_1.default.readFileSync(settingsPath, 'utf8'));
            if (settings && settings.serverCacheNamingPattern) {
                const pat = (0, exports.normalizeNamingPattern)(settings.serverCacheNamingPattern);
                userNamingPatternMap.set(normalizedUsername, pat);
                return pat;
            }
        }
    }
    catch (e) { }
    const fallback = (0, exports.normalizeNamingPattern)(global.lx?.config?.['cache.namingPattern'] || currentNamingPattern);
    userNamingPatternMap.set(normalizedUsername, fallback);
    return fallback;
};
exports.getUserNamingPattern = getUserNamingPattern;
// 通用：读取账号 settings.json 中的布尔开关；未显式设置时回退 fallback。按 账号+键 内存缓存，避免播放热路径反复读盘。
const userBoolSettingMap = new Map();
const getUserBoolSetting = (username, key, fallback) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const cacheKey = normalizedUsername + '::' + key;
    if (userBoolSettingMap.has(cacheKey)) {
        return userBoolSettingMap.get(cacheKey);
    }
    let value = fallback;
    try {
        const userSpace = (0, user_1.getUserSpace)(normalizedUsername);
        const settingsPath = path_1.default.join(userSpace.dataManage.userDir, 'settings.json');
        if (fs_1.default.existsSync(settingsPath)) {
            const settings = JSON.parse(fs_1.default.readFileSync(settingsPath, 'utf8'));
            if (settings && typeof settings[key] === 'boolean') value = settings[key];
        }
    }
    catch (e) { }
    userBoolSettingMap.set(cacheKey, value);
    return value;
};
exports.getUserBoolSetting = getUserBoolSetting;
const invalidateUserBoolSettings = (username) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const prefix = normalizedUsername + '::';
    for (const k of userBoolSettingMap.keys()) {
        if (k.indexOf(prefix) === 0) userBoolSettingMap.delete(k);
    }
    for (const k of userStrSettingMap.keys()) {
        if (k.indexOf(prefix) === 0) userStrSettingMap.delete(k);
    }
};
exports.invalidateUserBoolSettings = invalidateUserBoolSettings;
const setUserNamingPattern = (username, pattern) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const normalizedPattern = (0, exports.normalizeNamingPattern)(pattern);
    userNamingPatternMap.set(normalizedUsername, normalizedPattern);
    if (normalizedUsername === '_open') {
        currentNamingPattern = normalizedPattern;
    }
    return normalizedPattern;
};
exports.setUserNamingPattern = setUserNamingPattern;
// Define the two possible cache roots
exports.CACHE_ROOTS = {
    DATA: 'data', // inside global.lx.dataPath (synced)
    ROOT: 'root' // relative to process.cwd() (not synced)
};
let currentCacheLocation = exports.CACHE_ROOTS.ROOT;
const userCacheLocationMap = new Map();
const CACHE_LIST_SYNC_TTL = 30 * 1000;
const cacheListSyncState = new Map();
const getUserCacheLocation = (username) => {
    if ((0, remasterStaging_1.isRemasterStage)(username))
        return exports.CACHE_ROOTS.ROOT;
    const browseLocation = (0, cacheBrowseLocation_1.getCacheBrowseLocation)();
    if (browseLocation)
        return browseLocation;
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    if (userCacheLocationMap.has(normalizedUsername)) {
        return userCacheLocationMap.get(normalizedUsername);
    }
    try {
        const userSpace = (0, user_1.getUserSpace)(normalizedUsername);
        const settingsPath = path_1.default.join(userSpace.dataManage.userDir, 'settings.json');
        if (fs_1.default.existsSync(settingsPath)) {
            const settings = JSON.parse(fs_1.default.readFileSync(settingsPath, 'utf8'));
            if (settings && (settings.serverCacheLocation === exports.CACHE_ROOTS.DATA || settings.serverCacheLocation === exports.CACHE_ROOTS.ROOT)) {
                userCacheLocationMap.set(normalizedUsername, settings.serverCacheLocation);
                return settings.serverCacheLocation;
            }
        }
    }
    catch (e) { }
    const fallback = global.lx?.config?.serverCacheLocation || currentCacheLocation;
    userCacheLocationMap.set(normalizedUsername, fallback);
    return fallback;
};
exports.getUserCacheLocation = getUserCacheLocation;
const invalidateUserCacheLocations = () => {
    userCacheLocationMap.clear();
    userNamingPatternMap.clear();
    currentCacheLocation = global.lx?.config?.serverCacheLocation || exports.CACHE_ROOTS.ROOT;
    currentNamingPattern = (0, exports.normalizeNamingPattern)(global.lx?.config?.['cache.namingPattern'] || exports.CACHE_NAMING_PATTERNS.SIMPLE);
};
exports.invalidateUserCacheLocations = invalidateUserCacheLocations;
const setUserCacheLocation = (username, location) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    if (location === exports.CACHE_ROOTS.DATA || location === exports.CACHE_ROOTS.ROOT) {
        userCacheLocationMap.set(normalizedUsername, location);
        if (normalizedUsername === '_open') {
            currentCacheLocation = location;
        }
        return location;
    }
    return (0, exports.getUserCacheLocation)(normalizedUsername);
};
exports.setUserCacheLocation = setUserCacheLocation;
// Helper to get actual directory path
// [Unified Enhancement] Cache Progress Tracker
exports.cacheProgress = new Map();
const getProgressKey = (songKey, username) => JSON.stringify([username && username !== 'default' ? username : '_open', songKey]);
exports.getProgressKey = getProgressKey;
const cacheUsageGuard = new cacheCleanup_1.CacheUsageGuard();
const cacheWriteScope = new node_async_hooks_1.AsyncLocalStorage();
const protectCachePath = (file) => {
    const scope = cacheWriteScope.getStore();
    const resolved = path_1.default.resolve(file);
    if (scope && !scope.has(resolved))
        scope.set(resolved, cacheUsageGuard.acquire(file));
};
const downloadJobs = new Map();
const expireProgress = (key) => {
    const value = exports.cacheProgress.get(key);
    setTimeout(() => { if (exports.cacheProgress.get(key) === value)
        exports.cacheProgress.delete(key); }, 30000).unref();
};
// [New] Active Cache Tasks Tracker: username -> [ { songKey, controller } ]
exports.activeTasks = new Map();
let _lyricFetcher = null;
const setLyricFetcher = (fn) => { _lyricFetcher = fn; };
exports.setLyricFetcher = setLyricFetcher;
const getCacheDir = (username, isOnlyDownload, location) => {
    if ((0, remasterStaging_1.isRemasterStage)(username))
        return remasterStaging_1.remasterStaging.directory(username, isOnlyDownload ? 'music' : 'cache');
    const userDirName = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const folderName = isOnlyDownload ? 'music' : 'cache';
    const loc = location || (0, exports.getUserCacheLocation)(userDirName);
    let baseDir = '';
    if (loc === exports.CACHE_ROOTS.DATA) {
        baseDir = path_1.default.join(global.lx.dataPath, folderName);
    }
    else {
        baseDir = path_1.default.join(process.cwd(), folderName);
    }
    const fullPath = path_1.default.join(baseDir, userDirName);
    if (!fs_1.default.existsSync(fullPath)) {
        fs_1.default.mkdirSync(fullPath, { recursive: true });
    }
    return fullPath;
};
exports.getCacheDir = getCacheDir;
const getCoverCacheDir = (username) => {
    if ((0, remasterStaging_1.isRemasterStage)(username))
        return remasterStaging_1.remasterStaging.directory(username, 'covers');
    const baseDir = path_1.default.join(global.lx.dataPath, 'runtime', 'cover_cache');
    const userDirName = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const fullPath = path_1.default.join(baseDir, userDirName);
    if (!fs_1.default.existsSync(fullPath)) {
        fs_1.default.mkdirSync(fullPath, { recursive: true });
    }
    return fullPath;
};
exports.getCoverCacheDir = getCoverCacheDir;
class CacheIndexManager {
    indexes = new Map(); // "location:username:folder" -> (songId -> CacheItem)
    getIndexFile(username, folder, location) {
        const userDir = (0, exports.getCacheDir)(username, folder === 'music', location);
        const fileName = folder === 'music' ? 'music_index.json' : 'cache_index.json';
        return path_1.default.join(userDir, fileName);
    }
    getKey(username, folder, location) {
        const loc = (0, remasterStaging_1.isRemasterStage)(username) ? exports.CACHE_ROOTS.ROOT : location || (0, exports.getUserCacheLocation)(username);
        return `${loc}:${username}:${folder}`;
    }
    load(username, folder, location) {
        const loc = location || (0, exports.getUserCacheLocation)(username);
        const key = this.getKey(username, folder, loc);
        const cached = this.indexes.get(key);
        if (cached)
            return cached;
        if ((0, remasterStaging_1.isRemasterStage)(username)) {
            const index = new Map(Object.entries(remasterStaging_1.remasterStaging.readIndex(username, folder)));
            this.indexes.set(key, index);
            return index;
        }
        const file = this.getIndexFile(username, folder, loc);
        if (fs_1.default.existsSync(file)) {
            try {
                const data = JSON.parse(fs_1.default.readFileSync(file, 'utf-8'));
                this.indexes.set(key, new Map(Object.entries(data)));
            }
            catch (e) {
                this.indexes.set(key, new Map());
            }
        }
        else {
            this.indexes.set(key, new Map());
        }
        return this.indexes.get(key);
    }
    save(username, folder, location) {
        if (global.lx?.restoreMaintenance)
            return;
        const loc = location || (0, exports.getUserCacheLocation)(username);
        const key = this.getKey(username, folder, loc);
        const index = this.indexes.get(key);
        if (!index)
            return;
        if ((0, remasterStaging_1.isRemasterStage)(username)) {
            remasterStaging_1.remasterStaging.writeIndex(username, folder, Object.fromEntries(index));
            return;
        }
        const file = this.getIndexFile(username, folder, loc);
        try {
            const data = Object.fromEntries(index);
            fs_1.default.writeFileSync(file, JSON.stringify(data, null, 2));
        }
        catch (e) {
            console.error(`[缓存索引] 保存索引文件失败 (${key}):`, e);
        }
    }
    get(username, songId, folder, quality, exact = false, location) {
        const key = this.getKey(username, folder, location);
        const index = this.indexes.get(key) || this.load(username, folder, location);
        if (quality) {
            const item = index.get(`${songId}_${quality}`);
            if (item)
                return item;
            // exact 模式：精确匹配失败则不 fallback，直接返回 undefined
            if (exact)
                return undefined;
        }
        // Fallback: 非精确模式下扫描同 ID 的任意质量
        const prefix = `${songId}_`;
        for (const [k, item] of index.entries()) {
            if (k === songId || k.startsWith(prefix))
                return item;
        }
        return undefined;
    }
    update(username, item, folder, location) {
        const key = this.getKey(username, folder, location);
        const index = this.indexes.get(key) || this.load(username, folder, location);
        // Use composite key id_quality
        const itemKey = `${item.id}_${item.quality || 'unknown'}`;
        index.set(itemKey, item);
        this.save(username, folder, location);
    }
    remove(username, songId, folder, quality, location) {
        const key = this.getKey(username, folder, location);
        const index = this.indexes.get(key) || this.load(username, folder, location);
        if (quality) {
            if (index.delete(`${songId}_${quality}`)) {
                this.save(username, folder, location);
                return true;
            }
        }
        // Legacy or bulk remove by ID
        let deleted = false;
        const prefix = `${songId}_`;
        for (const k of Array.from(index.keys())) {
            if (k === songId || k.startsWith(prefix)) {
                index.delete(k);
                deleted = true;
            }
        }
        if (deleted)
            this.save(username, folder, location);
        return deleted;
    }
    getAll(username, folder, location) {
        return Array.from((this.indexes.get(this.getKey(username, folder, location)) || this.load(username, folder, location)).values());
    }
    discard(username, folder, location) {
        this.indexes.delete(this.getKey(username, folder, location));
    }
}
exports.indexManager = new CacheIndexManager();
const COVER_CHECK_VERSION = 4;
const getCoverCacheHash = (filename, stats) => {
    const version = stats ? `${stats.size}:${stats.mtimeMs}` : '';
    return crypto_1.default.createHash('md5').update(`${filename}:${version}`).digest('hex');
};
const getCoverCachePaths = (filename, username, stats) => {
    const hash = getCoverCacheHash(filename, stats);
    const coverCacheDir = (0, exports.getCoverCacheDir)(username);
    return {
        binPath: path_1.default.join(coverCacheDir, `${hash}.bin`),
        mimePath: path_1.default.join(coverCacheDir, `${hash}.mime`),
    };
};
const detectImageMime = (data) => {
    const buffer = Buffer.from(data);
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)
        return 'image/jpeg';
    if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
        return 'image/png';
    if (buffer.length >= 6 && ['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('ascii')))
        return 'image/gif';
    if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP')
        return 'image/webp';
    if (buffer.length >= 2 && buffer.subarray(0, 2).toString('ascii') === 'BM')
        return 'image/bmp';
    return null;
};
const readCoverCache = (filename, username, stats) => {
    try {
        const { binPath, mimePath } = getCoverCachePaths(filename, username, stats);
        if (!fs_1.default.existsSync(binPath) || !fs_1.default.existsSync(mimePath))
            return null;
        const data = fs_1.default.readFileSync(binPath);
        const mime = detectImageMime(data);
        if (mime)
            return { data, mime };
    }
    catch (e) { }
    return null;
};
const hasCachedCover = (filename, username, stats) => {
    return !!readCoverCache(filename, username, stats);
};
const writeCoverCache = (filename, username, data, mime, stats) => {
    const coverData = Buffer.from(data);
    const detectedMime = detectImageMime(coverData);
    if (!detectedMime)
        return false;
    const { binPath, mimePath } = getCoverCachePaths(filename, username, stats);
    fs_1.default.writeFileSync(binPath, coverData);
    fs_1.default.writeFileSync(mimePath, detectedMime || mime || 'image/jpeg');
    return true;
};
const resolveCacheRelativePath = (dir, filename) => {
    const root = path_1.default.resolve(dir);
    const resolved = path_1.default.resolve(root, filename);
    if (resolved !== root && !resolved.startsWith(root + path_1.default.sep)) {
        return null;
    }
    return resolved;
};
const hasValidPictureData = (picture) => {
    if (!picture || !picture.data)
        return false;
    try {
        return !!detectImageMime(Buffer.from(picture.data));
    }
    catch (e) {
        return false;
    }
};
const hasValidEmbeddedCover = (pictures) => {
    return Array.isArray(pictures) && pictures.some(hasValidPictureData);
};
const isPlaceholderCoverUrl = (url) => {
    return typeof url === 'string' && /\/T002R\d+x\d+M000\.jpg(?:$|\?)/.test(url);
};
const hasUsableRemoteCover = (url) => typeof url === 'string' && /^https?:\/\//i.test(url) && !isPlaceholderCoverUrl(url);
const detectAudioContainer = (filePath) => {
    try {
        const fd = fs_1.default.openSync(filePath, 'r');
        const buffer = Buffer.alloc(16);
        const bytesRead = fs_1.default.readSync(fd, buffer, 0, buffer.length, 0);
        fs_1.default.closeSync(fd);
        const head = buffer.subarray(0, bytesRead);
        if (head.subarray(0, 3).toString('ascii') === 'ID3' || (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0))
            return 'mp3';
        if (head.subarray(0, 4).toString('ascii') === 'fLaC')
            return 'flac';
        if (head.subarray(0, 4).toString('ascii') === 'OggS')
            return 'ogg';
        if (head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WAVE')
            return 'wav';
        if (head.length >= 12 && head.subarray(4, 8).toString('ascii') === 'ftyp')
            return 'mp4';
        if (head.subarray(0, 4).toString('ascii') === 'MAC ')
            return 'ape';
        if (head[0] === 0x7b)
            return 'encrypted';
        return 'unknown';
    }
    catch (e) {
        return 'unknown';
    }
};
const getMetadataUnsupportedMessage = (container) => (container === 'encrypted'
    ? '音频为加密或非标准容器，无法写入封面和歌词标签'
    : '当前音频容器不支持写入封面和歌词标签');
const getAudioMetadataUnsupportedStatus = (filePath) => {
    const audioContainer = detectAudioContainer(filePath);
    return {
        audioContainer,
        metadataWritable: false,
        error: getMetadataUnsupportedMessage(audioContainer),
    };
};
exports.getAudioMetadataUnsupportedStatus = getAudioMetadataUnsupportedStatus;
const readEmbeddedCoverState = (filePath) => {
    let tagger;
    try {
        tagger = new MusicTagger();
        tagger.loadPath(filePath);
        return hasValidEmbeddedCover(tagger.pictures);
    }
    catch (e) {
        return false;
    }
    finally {
        try {
            if (tagger)
                tagger.dispose();
        }
        catch (e) { }
    }
};
const embedLyricsIntoFile = (filePath, lyricText) => {
    const audioContainer = detectAudioContainer(filePath);
    let tagger;
    try {
        tagger = new MusicTagger();
        tagger.loadPath(filePath);
        tagger.lyrics = lyricText;
        tagger.save();
    }
    catch (e) {
        return {
            success: false,
            hasEmbedLyric: false,
            audioContainer,
            metadataWritable: false,
            error: getMetadataUnsupportedMessage(audioContainer),
        };
    }
    finally {
        try {
            if (tagger)
                tagger.dispose();
        }
        catch (e) { }
    }
    let verifyTagger;
    try {
        verifyTagger = new MusicTagger();
        verifyTagger.loadPath(filePath);
        const embeddedLyrics = verifyTagger.lyrics;
        const hasEmbedLyric = !!(embeddedLyrics && embeddedLyrics.trim().length > 10);
        return {
            success: hasEmbedLyric,
            hasEmbedLyric,
            audioContainer,
            metadataWritable: true,
            error: hasEmbedLyric ? undefined : '歌词标签写入后校验失败，已保留外置歌词文件',
        };
    }
    catch (e) {
        return {
            success: false,
            hasEmbedLyric: false,
            audioContainer,
            metadataWritable: false,
            error: getMetadataUnsupportedMessage(audioContainer),
        };
    }
    finally {
        try {
            if (verifyTagger)
                verifyTagger.dispose();
        }
        catch (e) { }
    }
};
exports.embedLyricsIntoFile = embedLyricsIntoFile;
// Ensure directory exists
const ensureDir = (username, isOnlyDownload) => {
    const dir = (0, exports.getCacheDir)(username, isOnlyDownload);
    if (!fs_1.default.existsSync(dir)) {
        fs_1.default.mkdirSync(dir, { recursive: true });
    }
    return dir;
};
// Safe rename: try rename, fall back to copy+unlink if rename fails (cross-device, permissions, etc.)
const safeRenameSync = (src, dst) => {
    try {
        fs_1.default.renameSync(src, dst);
        return true;
    }
    catch (err) {
        try {
            fs_1.default.copyFileSync(src, dst);
            fs_1.default.unlinkSync(src);
            return true;
        }
        catch (err2) {
            throw err; // keep original error context
        }
    }
};
/**
 * 规范化歌曲 ID：确保带上 source 前缀，与索引中的 Key 保持一致
 */
const normalizeSongId = (songInfo) => {
    let id = String(songInfo.songmid || songInfo.songId || songInfo.id || '');
    const source = songInfo.source || 'unknown';
    if (id && !id.includes('_') && source !== 'unknown') {
        id = `${source}_${id}`;
    }
    return id;
};
exports.normalizeSongId = normalizeSongId;
/**
 * Extract rich metadata from Lx songInfo object
 */
// 各平台解析音源时要用的原生标识字段；normalizeSongId 会把它们统一成 "source_原生ID"，
// 反向拆不出来，所以缓存/下载条目落索引时必须原样留一份
const NATIVE_ID_KEYS = ['hash', 'hashMid', 'mid', 'strMediaMid', 'songId', 'songmid', 'sid',
    'copyrightId', 'mediaMid', 'albumMid', 'albumId', 'singerId', 'otherSource'];
const extractNativeIds = (songInfo) => {
    if (!songInfo)
        return undefined;
    const meta = songInfo.meta || {};
    const out = {};
    for (const key of NATIVE_ID_KEYS) {
        const value = songInfo[key] !== undefined && songInfo[key] !== null && songInfo[key] !== ''
            ? songInfo[key]
            : (meta[key] !== undefined && meta[key] !== null && meta[key] !== '' ? meta[key] : null);
        if (value !== null)
            out[key] = String(value);
    }
    return Object.keys(out).length > 0 ? out : undefined;
};
exports.extractNativeIds = extractNativeIds;
const extractSongMetadata = (songInfo) => {
    const meta = songInfo.meta || {};
    const id = (0, exports.normalizeSongId)(songInfo);
    return {
        id: id,
        name: songInfo.name || meta.songName || 'Unknown',
        singer: songInfo.singer || meta.singerName || 'Unknown',
        album: songInfo.albumName || meta.albumName ||
            (typeof songInfo.album === 'string' ? songInfo.album : songInfo.album?.name) || '',
        albumId: String(songInfo.albumId || meta.albumId || ''),
        img: songInfo.img || meta.picUrl || '',
        interval: songInfo.interval || meta.interval || '',
        source: songInfo.source || 'unknown'
    };
};
exports.extractSongMetadata = extractSongMetadata;
/**
 * Detect quality tag from bitrate and file metadata
 */
const detectQualityFromBitrate = (bitrate, ext, tagger) => {
    const nativeQuality = String(tagger?.quality || '').toLowerCase();
    const isLossless = ext === '.flac' || ext === '.wav' || ext === '.ape' || nativeQuality === 'sq' || nativeQuality === 'hires';
    const br = bitrate || 0; // Already in kbps from music-tag-native
    if (isLossless) {
        const bitDepth = tagger?.bitDepth || 16;
        const sampleRate = tagger?.sampleRate || 44100;
        if (br > 4500 || sampleRate > 96000)
            return 'master';
        if (br > 1000 || bitDepth > 16 || sampleRate > 48000)
            return 'flac24bit';
        return 'flac';
    }
    // Lossy formats (mp3, m4a, etc.)
    if (br >= 240)
        return '320k';
    if (br >= 170)
        return '192k';
    return '128k';
};
const losslessQualitySet = new Set(['flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master', 'ape', 'wav']);
const isClearlyLossyAudio = (container, tagger) => {
    const nativeQuality = String(tagger?.quality || '').toLowerCase();
    return nativeQuality === 'hq' || container === 'mp3' || container === 'ogg';
};
const resolveInspectedQuality = (requestedQuality, detectedQuality, container, tagger) => {
    if (isClearlyLossyAudio(container, tagger))
        return detectedQuality;
    if (requestedQuality && losslessQualitySet.has(requestedQuality))
        return requestedQuality;
    return detectedQuality;
};
const needsQualityCorrection = (quality, container) => (!!quality && losslessQualitySet.has(quality) && (container === 'mp3' || container === 'ogg'));
const parseDurationSeconds = (value) => {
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
    if (parts.some(p => !Number.isFinite(p)))
        return 0;
    if (parts.length === 2)
        return Math.round(parts[0] * 60 + parts[1]);
    if (parts.length === 3)
        return Math.round(parts[0] * 3600 + parts[1] * 60 + parts[2]);
    return 0;
};
exports.parseDurationSeconds = parseDurationSeconds;
const inspectAudioFile = (filePath, requestedQuality) => {
    const audioContainer = detectAudioContainer(filePath);
    const ext = audioContainer === 'unknown' || audioContainer === 'encrypted'
        ? path_1.default.extname(filePath).toLowerCase()
        : `.${audioContainer === 'mp4' ? 'm4a' : audioContainer}`;
    let tagger;
    try {
        tagger = new MusicTagger();
        tagger.loadPath(filePath);
        const bitrate = Number(tagger.bitRate) || undefined;
        const detectedQuality = detectQualityFromBitrate(bitrate, ext, tagger);
        const duration = Number(tagger.duration) || undefined;
        return {
            audioContainer,
            extension: ext,
            quality: resolveInspectedQuality(requestedQuality, detectedQuality, audioContainer, tagger),
            bitrate,
            sampleRate: Number(tagger.sampleRate) || undefined,
            bitDepth: Number(tagger.bitDepth) || undefined,
            duration,
        };
    }
    catch (e) {
        const detectedQuality = detectQualityFromBitrate(undefined, ext);
        return {
            audioContainer,
            extension: ext,
            quality: needsQualityCorrection(requestedQuality, audioContainer) ? detectedQuality : (requestedQuality || detectedQuality),
            bitrate: undefined,
            sampleRate: undefined,
            bitDepth: undefined,
            duration: undefined,
        };
    }
    finally {
        try {
            if (tagger)
                tagger.dispose();
        }
        catch (e) { }
    }
};
const detectDownloadSource = (rawUrl, fallbackSource) => {
    let value = String(rawUrl || '').toLowerCase();
    try {
        value = decodeURIComponent(value);
    }
    catch (e) { }
    const sourcePatterns = [
        ['kw', /(?:^|[./])(?:kuwo\.cn|kuwo\.com)(?:[/:?]|$)/],
        ['wy', /(?:^|[./])(?:music\.126\.net|music\.163\.com|163yun\.com)(?:[/:?]|$)/],
        ['tx', /(?:^|[./])(?:qqmusic\.qq\.com|music\.tc\.qq\.com|stream\.qqmusic\.qq\.com)(?:[/:?]|$)/],
        ['kg', /(?:^|[./])(?:kugou\.com|kugou\.net)(?:[/:?]|$)/],
        ['mg', /(?:^|[./])(?:migu\.cn|miguvideo\.com|cmvideo\.cn)(?:[/:?]|$)/],
    ];
    for (const [source, pattern] of sourcePatterns) {
        if (pattern.test(value))
            return source;
    }
    return fallbackSource || undefined;
};
exports.detectDownloadSource = detectDownloadSource;
// Generate consistent filename based on pattern with collision handling
const getFileName = (songInfo, quality, isOnlyDownload, username, namingPattern) => {
    const sanitizeFilename = (str) => String(str || '').replace(/[\\/:*?"<>|]/g, '_');
    const id = (0, exports.normalizeSongId)(songInfo);
    const source = songInfo.source || 'unknown';
    const q = quality || songInfo.quality || 'unknown';
    const nameStr = sanitizeFilename(songInfo.name || 'Unknown');
    const singerStr = sanitizeFilename(songInfo.singer || 'Unknown');
    const albumValue = songInfo.albumName || songInfo.meta?.albumName ||
        (typeof songInfo.album === 'string' ? songInfo.album : songInfo.album?.name) ||
        'Unknown Album';
    const albumStr = sanitizeFilename(albumValue);
    const pattern = namingPattern ? (0, exports.normalizeNamingPattern)(namingPattern) : (0, exports.getUserNamingPattern)(username);
    let baseName = '';
    if (pattern === exports.CACHE_NAMING_PATTERNS.SIMPLE) {
        baseName = `${nameStr} - ${singerStr} - ${sanitizeFilename(q)} - ${albumStr}`;
    }
    else if (pattern === exports.CACHE_NAMING_PATTERNS.SINGER_NAME_QUALITY_ALBUM) {
        baseName = `${singerStr} - ${nameStr} - ${sanitizeFilename(q)} - ${albumStr}`;
    }
    else if (pattern === exports.CACHE_NAMING_PATTERNS.SINGER_NAME) {
        baseName = `${singerStr} - ${nameStr}`;
    }
    else if (pattern === exports.CACHE_NAMING_PATTERNS.NAME_SINGER) {
        baseName = `${nameStr} - ${singerStr}`;
    }
    else {
        // Default/Standard: {Name}_-_{Singer}_-_{Source}_-_{ID}_-_{Quality}
        baseName = `${nameStr}_-_${singerStr}_-_${sanitizeFilename(source)}_-_${sanitizeFilename(id)}_-_${sanitizeFilename(q)}`;
    }
    // --- Collision Handling ---
    // Only apply suffix logic if we have a username and it's not the standard pattern (which is already unique)
    if (username && pattern !== exports.CACHE_NAMING_PATTERNS.STANDARD) {
        const folder = isOnlyDownload ? 'music' : 'cache';
        const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
        const existingItems = exports.indexManager.getAll(normalizedUsername, folder);
        const normalizedName = nameStr.toLowerCase();
        const normalizedSinger = singerStr.toLowerCase();
        const normalizedQuality = sanitizeFilename(q).toLowerCase();
        const normalizedAlbum = albumStr.toLowerCase();
        // The album is part of the simple filename, so different album editions do not collide.
        const conflict = existingItems.find(item => {
            // 只要不是同一个文件（ID 不同，或者 ID 相同但音质不同），就有可能冲突
            const isDifferentFile = (0, exports.normalizeSongId)(item) !== id || item.quality !== q;
            if (!isDifferentFile)
                return false;
            const itemNormalizedName = sanitizeFilename(item.name || 'Unknown').toLowerCase();
            const itemNormalizedSinger = sanitizeFilename(item.singer || 'Unknown').toLowerCase();
            if (pattern === exports.CACHE_NAMING_PATTERNS.SINGER_NAME || pattern === exports.CACHE_NAMING_PATTERNS.NAME_SINGER) {
                // 对于仅包含“歌手-歌名”的模式，只要歌手和歌名一样，必定产生同名文件冲突
                return itemNormalizedName === normalizedName && itemNormalizedSinger === normalizedSinger;
            }
            else {
                // 对于包含音质和专辑的模式，还要判断这些字段是否也完全相同
                const itemNormalizedQuality = sanitizeFilename(item.quality || 'unknown').toLowerCase();
                const itemNormalizedAlbum = sanitizeFilename(item.album || 'Unknown Album').toLowerCase();
                return itemNormalizedName === normalizedName &&
                    itemNormalizedSinger === normalizedSinger &&
                    itemNormalizedQuality === normalizedQuality &&
                    itemNormalizedAlbum === normalizedAlbum;
            }
        });
        if (conflict) {
            // The normalized ID already includes the source prefix when needed.
            baseName += ` (${sanitizeFilename(id || source || 'duplicate')})`;
        }
    }
    if (baseName.length > 200)
        baseName = baseName.substring(0, 200);
    return baseName;
};
exports.getFileName = getFileName;
// Helper to sanitize for URL/Path
const sanitize = (str) => String(str || '').replace(/[\\/:*?"<>|]/g, '_');
// --- Public APIs ---
/**
 * Sync disk files with index database
 */
const syncCacheIndex = async (username, roots = ['cache', 'music']) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    void (0, exports.cleanupStaleTempFiles)(normalizedUsername);
    const extensions = ['.mp3', '.flac', '.m4a', '.ogg', '.wav'];
    for (const folder of roots) {
        const index = exports.indexManager.load(normalizedUsername, folder);
        let updated = false;
        const existingKeysInIndex = new Set(index.keys());
        const foundKeysOnDisk = new Set();
        // Pre-build a filename to Item map within this folder for fast lookup
        const filenameToItemMap = new Map();
        for (const [key, item] of index.entries()) {
            filenameToItemMap.set(item.filename, { key, item });
        }
        const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
        if (!fs_1.default.existsSync(dir))
            continue;
        // [Unified Enhancement] Recursive file walker (asynchronous)
        const getAllFilesAsync = async (dirPath, base = dirPath) => {
            const acc = [];
            try {
                const exists = await fs_1.default.promises.access(dirPath).then(() => true).catch(() => false);
                if (!exists)
                    return acc;
                const entries = await fs_1.default.promises.readdir(dirPath, { withFileTypes: true });
                for (const entry of entries) {
                    const fullPath = path_1.default.join(dirPath, entry.name);
                    if (entry.isDirectory()) {
                        const subFiles = await getAllFilesAsync(fullPath, base);
                        acc.push(...subFiles);
                    }
                    else {
                        acc.push(path_1.default.relative(base, fullPath).replace(/\\/g, '/'));
                    }
                }
            }
            catch (e) {
                console.error(`[文件缓存] 遍历目录失败 (${dirPath}):`, e);
            }
            return acc;
        };
        const files = await getAllFilesAsync(dir);
        for (const file of files) {
            if (file === 'cache_index.json' || file === 'music_index.json')
                continue;
            const ext = path_1.default.extname(file).toLowerCase();
            if (!extensions.includes(ext))
                continue;
            const filePath = path_1.default.join(dir, file);
            let stats;
            try {
                stats = await fs_1.default.promises.stat(filePath);
            }
            catch (error) {
                if (['ENOENT', 'ENOTDIR'].includes(error.code))
                    continue;
                throw error;
            }
            // Try to find if this file is already known in index by its filename
            let existingEntry = filenameToItemMap.get(file);
            let existing = existingEntry?.item;
            let oldKey = existingEntry?.key;
            let songId = existing?.id || '';
            let songName = existing?.name || '';
            let singer = existing?.singer || '';
            let source = existing?.source || '';
            let quality = existing?.quality || '';
            let album = existing?.album || '';
            let hasCover = existing?.hasCover || false;
            // subPath calculation: the directory part of the relative path
            const subPath = path_1.default.dirname(file) === '.' ? '' : path_1.default.dirname(file).replace(/\\/g, '/');
            const fileNameOnly = path_1.default.basename(file);
            const nameWithoutExt = path_1.default.basename(fileNameOnly, ext);
            if (!existing) {
                // 先尝试从标准防碰撞命名格式解析 (Name_-_Singer_-_Source_-_ID_-_Quality)
                const segments = nameWithoutExt.split('_-_');
                if (segments.length >= 5) {
                    songName = segments[0];
                    singer = segments[1];
                    source = segments[2];
                    songId = segments[3];
                    quality = segments[4];
                }
                else {
                    // 非标准格式（如未关联本地文件 / 简单命名），默认先标记为 local
                    source = 'local';
                    songId = nameWithoutExt;
                }
            }
            if (!songId)
                continue;
            // Normalize ID
            const normalizedId = songId.includes('_') ? songId : `${source || 'local'}_${songId}`;
            // Always check for companion lyric file
            const lrcFile = file.substring(0, file.length - ext.length) + '.lrc';
            const hasLyricOnDisk = await fs_1.default.promises.access(path_1.default.join(dir, lrcFile)).then(() => true).catch(() => false);
            let finalQuality = quality || 'unknown';
            const needsCoverCheck = !existing ||
                existing.coverCheckedVersion !== COVER_CHECK_VERSION ||
                existing.coverCheckedMtime !== stats.mtimeMs ||
                existing.coverCheckedSize !== stats.size ||
                existing.hasCover === undefined ||
                (existing.coverType === 'cached' && !hasCachedCover(file, normalizedUsername, stats));
            const currentAudioContainer = existing?.audioContainer || detectAudioContainer(filePath);
            const qualityCorrectionNeeded = !!existing && needsQualityCorrection(existing.quality, currentAudioContainer);
            // Update or add to index if anything changed (size, mtime, lyric status, or cover status)
            if (!existing || existing.size !== stats.size || existing.hasLyric !== hasLyricOnDisk || needsCoverCheck || !existing.interval || existing.quality === 'unknown' || !existing.bitrate || qualityCorrectionNeeded) {
                if (existing) {
                    existing.size = stats.size;
                    existing.mtime = stats.mtimeMs;
                    existing.hasLyric = hasLyricOnDisk;
                    existing.lyricFilename = hasLyricOnDisk ? lrcFile : undefined;
                    if (existing.subPath !== subPath) {
                        existing.subPath = subPath;
                        updated = true;
                    }
                    if (needsCoverCheck) {
                        const hasEmbeddedCover = readEmbeddedCoverState(filePath);
                        const hasExternalCover = !hasEmbeddedCover && hasCachedCover(file, normalizedUsername, stats);
                        const coverType = hasEmbeddedCover
                            ? 'embedded'
                            : hasExternalCover
                                ? 'cached'
                                : hasUsableRemoteCover(existing.img)
                                    ? 'remote'
                                    : 'none';
                        const actualHasCover = coverType !== 'none';
                        if (existing.hasCover !== actualHasCover)
                            updated = true;
                        existing.hasCover = actualHasCover;
                        existing.coverType = coverType;
                        existing.coverCheckedVersion = COVER_CHECK_VERSION;
                        existing.coverCheckedMtime = stats.mtimeMs;
                        existing.coverCheckedSize = stats.size;
                    }
                    // If interval or quality/bitrate is missing/unknown, or hasEmbedLyric not yet detected, try to extract it
                    if (!existing.interval || existing.quality === 'unknown' || !existing.bitrate || existing.hasEmbedLyric === undefined || existing.metadataWritable === undefined || qualityCorrectionNeeded) {
                        let tagger;
                        try {
                            tagger = new MusicTagger();
                            tagger.loadPath(filePath);
                            // 若为 local 未关联文件，元数据优先校准歌名歌手
                            if (existing.source === 'local' || !existing.source) {
                                if (tagger.title)
                                    existing.name = tagger.title;
                                if (tagger.artist)
                                    existing.singer = tagger.artist;
                                if (tagger.album)
                                    existing.album = tagger.album;
                            }
                            const dur = tagger.duration;
                            if (dur && !existing.interval)
                                existing.interval = (0, common_1.formatPlayTime)(dur / 1000);
                            existing.bitrate = tagger.bitRate;
                            existing.sampleRate = tagger.sampleRate;
                            existing.bitDepth = tagger.bitDepth;
                            if (!existing.quality || existing.quality === 'unknown' || qualityCorrectionNeeded) {
                                const detectedQuality = detectQualityFromBitrate(tagger.bitRate, ext, tagger);
                                existing.quality = resolveInspectedQuality(existing.quality, detectedQuality, currentAudioContainer, tagger);
                            }
                            // [新增] 检测是否已嵌入歌词 USLT 标签
                            if (existing.hasEmbedLyric === undefined) {
                                const lyricsInTag = tagger.lyrics;
                                existing.hasEmbedLyric = !!(lyricsInTag && lyricsInTag.trim().length > 10);
                            }
                            existing.audioContainer = currentAudioContainer;
                            existing.metadataWritable = true;
                            existing.metadataError = undefined;
                        }
                        catch (e) {
                            existing.audioContainer = currentAudioContainer;
                            existing.metadataWritable = false;
                            existing.metadataError = getMetadataUnsupportedMessage(existing.audioContainer);
                            existing.hasEmbedLyric = false;
                        }
                        finally {
                            try {
                                if (tagger)
                                    tagger.dispose();
                            }
                            catch (e) { }
                        }
                        updated = true;
                    }
                    if (existing.size !== stats.size || existing.hasLyric !== hasLyricOnDisk)
                        updated = true;
                    finalQuality = existing.quality;
                }
                else {
                    // (New file logic remains same but uses hasLyricOnDisk)
                    let interval = '';
                    let bitrate;
                    let sampleRate;
                    let bitDepth;
                    let hasEmbedLyric = false;
                    let metadataWritable = false;
                    let metadataError;
                    const audioContainer = detectAudioContainer(filePath);
                    try {
                        const tagger = new MusicTagger();
                        tagger.loadPath(filePath);
                        // ① 优先从 ID3 读取元数据
                        if (tagger.title)
                            songName = tagger.title;
                        if (tagger.artist)
                            singer = tagger.artist;
                        if (tagger.album)
                            album = tagger.album;
                        if (hasValidEmbeddedCover(tagger.pictures))
                            hasCover = true;
                        const dur = tagger.duration;
                        interval = dur ? (0, common_1.formatPlayTime)(dur / 1000) : '';
                        bitrate = tagger.bitRate;
                        sampleRate = tagger.sampleRate;
                        bitDepth = tagger.bitDepth;
                        finalQuality = detectQualityFromBitrate(tagger.bitRate, ext, tagger);
                        // [新增] 检测是否已嵌入歌词 USLT 标签
                        const lyricsInTag = tagger.lyrics;
                        hasEmbedLyric = !!(lyricsInTag && lyricsInTag.trim().length > 10);
                        metadataWritable = true;
                        tagger.dispose();
                    }
                    catch (e) {
                        metadataError = getMetadataUnsupportedMessage(audioContainer);
                    }
                    // ② 若 ID3 元数据缺失，尝试从文件名解析兜底
                    if (!songName || !singer) {
                        const segmentsShort = nameWithoutExt.split(' - ');
                        if (segmentsShort.length >= 2) {
                            if (!songName)
                                songName = segmentsShort[0];
                            if (!singer)
                                singer = segmentsShort[1];
                            if (!album && segmentsShort.length > 3)
                                album = segmentsShort.slice(3).join(' - ');
                        }
                    }
                    const hasExternalCover = !hasCover && hasCachedCover(file, normalizedUsername, stats);
                    if (hasExternalCover)
                        hasCover = true;
                    const coverType = hasCover && !hasExternalCover
                        ? 'embedded'
                        : hasExternalCover
                            ? 'cached'
                            : 'none';
                    hasCover = coverType !== 'none';
                    const item = {
                        id: normalizedId,
                        songmid: normalizedId,
                        name: songName || nameWithoutExt || 'Unknown',
                        singer: singer || 'Unknown',
                        album: album || '',
                        albumId: '',
                        img: '',
                        interval: interval,
                        source: source || 'local',
                        quality: finalQuality,
                        filename: file,
                        folder: folder,
                        subPath,
                        mtime: stats.mtimeMs,
                        size: stats.size,
                        lyricFilename: hasLyricOnDisk ? lrcFile : undefined,
                        ext: ext.replace('.', ''),
                        hasCover: hasCover,
                        coverType,
                        hasLyric: hasLyricOnDisk,
                        hasEmbedLyric,
                        audioContainer,
                        metadataWritable,
                        metadataError,
                        coverCheckedVersion: COVER_CHECK_VERSION,
                        coverCheckedMtime: stats.mtimeMs,
                        coverCheckedSize: stats.size,
                        bitrate: bitrate,
                        sampleRate: sampleRate,
                        bitDepth: bitDepth
                    };
                    existing = item;
                }
                updated = true;
            }
            // Cleanup may have removed this file while metadata/lyrics were being inspected.
            if (!fs_1.default.existsSync(filePath))
                continue;
            const compositeKey = `${normalizedId}_${finalQuality || 'unknown'}`;
            foundKeysOnDisk.add(compositeKey);
            if (oldKey && oldKey !== compositeKey) {
                index.delete(oldKey);
                index.set(compositeKey, existing);
                updated = true;
            }
            else if (!oldKey) {
                index.set(compositeKey, existing);
            }
            // Yield control back to Node.js event loop
            await new Promise(resolve => setImmediate(resolve));
        }
        // Remove deleted files from index
        for (const key of existingKeysInIndex) {
            if (!foundKeysOnDisk.has(key)) {
                index.delete(key);
                updated = true;
            }
        }
        if (updated) {
            exports.indexManager.save(normalizedUsername, folder);
        }
    }
    const userLoc = (0, exports.getUserCacheLocation)(normalizedUsername);
    const syncKey = `${userLoc}:${normalizedUsername}`;
    const syncState = cacheListSyncState.get(syncKey) || { lastSync: 0 };
    syncState.lastSync = Date.now();
    cacheListSyncState.set(syncKey, syncState);
};
exports.syncCacheIndex = syncCacheIndex;
/**
 * Get detailed cache list for a user (indexed)
 */
const getCacheList = async (username) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    // Keep indexed metadata aligned with disk. This also repairs stale hasCover values
    // from older indexes where the cover endpoint may already return 404.
    const cacheDir = (0, exports.getCacheDir)(normalizedUsername, false);
    const musicDir = (0, exports.getCacheDir)(normalizedUsername, true);
    const hasCacheIndex = fs_1.default.existsSync(path_1.default.join(cacheDir, 'cache_index.json'));
    const hasMusicIndex = fs_1.default.existsSync(path_1.default.join(musicDir, 'music_index.json'));
    const userLoc = (0, exports.getUserCacheLocation)(normalizedUsername);
    const syncKey = `${userLoc}:${normalizedUsername}`;
    const syncState = cacheListSyncState.get(syncKey) || { lastSync: 0 };
    const mustSync = !hasCacheIndex || !hasMusicIndex;
    const shouldSync = mustSync || Date.now() - syncState.lastSync > CACHE_LIST_SYNC_TTL;
    if (shouldSync) {
        if (!syncState.pending) {
            syncState.pending = (0, exports.syncCacheIndex)(normalizedUsername)
                .then(() => { syncState.lastSync = Date.now(); })
                .finally(() => { syncState.pending = undefined; });
            cacheListSyncState.set(syncKey, syncState);
        }
        await syncState.pending;
    }
    const cacheItems = exports.indexManager.getAll(normalizedUsername, 'cache');
    const musicItems = exports.indexManager.getAll(normalizedUsername, 'music');
    const items = [...cacheItems, ...musicItems];
    return items.map(item => ({
        ...item,
        songInfo: {
            id: item.id,
            songmid: item.songmid || item.id,
            name: item.name,
            singer: item.singer,
            source: item.source,
            quality: item.quality,
            albumName: item.album,
            albumId: item.albumId,
            img: item.img,
            interval: item.interval,
            type: item.quality, // Compatibility
            types: {} // To be filled if needed
        },
        hasLyric: item.hasLyric || !!item.lyricFilename
    }));
};
exports.getCacheList = getCacheList;
/**
 * Batch rename existing files to the user's configured naming pattern
 */
const batchRenameCacheFiles = async (username) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const folders = ['cache', 'music'];
    let successCount = 0;
    let failCount = 0;
    let skipCount = 0;
    for (const folder of folders) {
        const index = exports.indexManager.load(normalizedUsername, folder);
        const items = Array.from(index.values());
        let folderUpdated = false;
        for (const item of items) {
            const songInfo = {
                id: item.id,
                songmid: item.songmid || item.id,
                name: item.name,
                singer: item.singer,
                source: item.source,
                quality: item.quality,
                albumName: item.album,
                albumId: item.albumId,
                img: item.img,
                interval: item.interval
            };
            const newBaseName = (0, exports.getFileName)(songInfo, item.quality, folder === 'music', normalizedUsername);
            const subPath = item.subPath || '';
            const newFilename = subPath ? path_1.default.join(subPath, `${newBaseName}.${item.ext}`).replace(/\\/g, '/') : `${newBaseName}.${item.ext}`;
            if (newFilename === item.filename) {
                skipCount++;
                continue;
            }
            const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
            const oldPath = path_1.default.join(dir, item.filename);
            const newPath = path_1.default.join(dir, newFilename);
            try {
                if (fs_1.default.existsSync(oldPath)) {
                    if (!fs_1.default.existsSync(newPath)) {
                        const targetDir = path_1.default.dirname(newPath);
                        if (!fs_1.default.existsSync(targetDir))
                            fs_1.default.mkdirSync(targetDir, { recursive: true });
                        const oldStats = fs_1.default.statSync(oldPath);
                        const externalCover = readCoverCache(item.filename, normalizedUsername, oldStats);
                        fs_1.default.renameSync(oldPath, newPath);
                        if (item.lyricFilename) {
                            const oldLrcPath = path_1.default.join(dir, item.lyricFilename);
                            const newLrcFilename = subPath ? path_1.default.join(subPath, `${newBaseName}.lrc`).replace(/\\/g, '/') : `${newBaseName}.lrc`;
                            const newLrcPath = path_1.default.join(dir, newLrcFilename);
                            if (fs_1.default.existsSync(oldLrcPath)) {
                                fs_1.default.renameSync(oldLrcPath, newLrcPath);
                                item.lyricFilename = newLrcFilename;
                            }
                        }
                        item.filename = newFilename;
                        if (externalCover) {
                            writeCoverCache(newFilename, normalizedUsername, externalCover.data, externalCover.mime, fs_1.default.statSync(newPath));
                            item.coverType = 'cached';
                            item.hasCover = true;
                        }
                        successCount++;
                        folderUpdated = true;
                    }
                    else {
                        failCount++;
                    }
                }
                else {
                    failCount++;
                }
            }
            catch (e) {
                console.error(`[文件缓存] 批量重命名文件失败 (${folder}/${item.filename}):`, e);
                failCount++;
            }
        }
        if (folderUpdated) {
            exports.indexManager.save(normalizedUsername, folder);
        }
    }
    return { success: true, successCount, failCount, skipCount };
};
exports.batchRenameCacheFiles = batchRenameCacheFiles;
/**
 * Batch update ID3 metadata (title, artist, album, cover) from index to physical files
 */
const batchUpdateMetadata = async (filenames, username) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    let successCount = 0;
    let failCount = 0;
    const allItems = [
        ...exports.indexManager.getAll(normalizedUsername, 'cache'),
        ...exports.indexManager.getAll(normalizedUsername, 'music')
    ];
    for (const filename of filenames) {
        const item = allItems.find(i => i.filename === filename);
        if (!item) {
            failCount++;
            continue;
        }
        const dir = (0, exports.getCacheDir)(normalizedUsername, item.folder === 'music');
        const filePath = path_1.default.join(dir, item.filename);
        if (!fs_1.default.existsSync(filePath)) {
            failCount++;
            continue;
        }
        try {
            let imageBuffer;
            let imageMime = 'image/jpeg';
            const imageUrl = item.img;
            if (imageUrl && imageUrl.startsWith('http') && !isPlaceholderCoverUrl(imageUrl)) {
                const chunks = [];
                const p = imageUrl.startsWith('https') ? https_1.default : http_1.default;
                imageBuffer = await new Promise((resolveI, rejectI) => {
                    const req = p.get(imageUrl, ires => {
                        if ((ires.statusCode || 500) >= 400) {
                            ires.resume();
                            rejectI(new Error(`Cover status: ${ires.statusCode}`));
                            return;
                        }
                        imageMime = String(ires.headers['content-type'] || 'image/jpeg').split(';')[0];
                        ires.on('data', c => chunks.push(c));
                        ires.on('end', () => resolveI(Buffer.concat(chunks)));
                        ires.on('error', rejectI);
                    });
                    req.on('error', rejectI);
                    setTimeout(() => { req.destroy(); rejectI(new Error('Timeout')); }, 8000);
                }).catch(() => undefined);
            }
            let tagger;
            let taggerError;
            try {
                tagger = new MusicTagger();
                tagger.loadPath(filePath);
                tagger.title = item.name || 'Unknown';
                tagger.artist = item.singer || 'Unknown';
                if (item.album)
                    tagger.album = item.album;
                if (imageBuffer && imageBuffer.length > 0) {
                    tagger.pictures = [new MetaPicture(imageMime, new Uint8Array(imageBuffer), 'Cover')];
                }
                tagger.save();
            }
            catch (e) {
                taggerError = e;
            }
            finally {
                try {
                    if (tagger)
                        tagger.dispose();
                }
                catch (e) { }
            }
            const stats = fs_1.default.statSync(filePath);
            const hasEmbeddedCover = readEmbeddedCoverState(filePath);
            let hasCover = hasEmbeddedCover || hasCachedCover(item.filename, normalizedUsername, stats);
            if (!hasCover && imageBuffer?.length) {
                hasCover = writeCoverCache(item.filename, normalizedUsername, imageBuffer, imageMime, stats);
                if (taggerError) {
                    console.warn(`[文件缓存] 无法向音频写入标签信息 (${filename})，已转存为外置封面缓存`);
                }
            }
            if (taggerError && !hasCover)
                throw taggerError;
            item.hasCover = hasCover;
            item.coverType = hasEmbeddedCover ? 'embedded' : hasCover ? 'cached' : hasUsableRemoteCover(item.img) ? 'remote' : 'none';
            item.metadataWritable = !taggerError;
            item.audioContainer = detectAudioContainer(filePath);
            item.metadataError = taggerError ? getMetadataUnsupportedMessage(item.audioContainer) : undefined;
            item.coverCheckedVersion = COVER_CHECK_VERSION;
            item.coverCheckedMtime = stats.mtimeMs;
            item.coverCheckedSize = stats.size;
            item.mtime = stats.mtimeMs;
            item.size = stats.size;
            exports.indexManager.update(normalizedUsername, item, item.folder);
            successCount++;
        }
        catch (e) {
            console.error(`[文件缓存] 更新元数据标签失败 (${filename}):`, e);
            failCount++;
        }
    }
    return { successCount, failCount };
};
exports.batchUpdateMetadata = batchUpdateMetadata;
/**
 * Link an unindexed local file to a specific online song identity
 */
const linkLocalFile = (oldFilename, songInfo, username, targetFolder) => (0, ratingIdentityLock_1.withRatingIdentityLock)(username || '_open', () => linkLocalFileUnlocked(oldFilename, songInfo, username, targetFolder));
exports.linkLocalFile = linkLocalFile;
const linkLocalFileUnlocked = async (oldFilename, songInfo, username, targetFolder) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    // Find the item in all possible folders
    const allItems = [
        ...exports.indexManager.getAll(normalizedUsername, 'cache'),
        ...exports.indexManager.getAll(normalizedUsername, 'music')
    ];
    const item = allItems.find(i => i.filename === oldFilename && (!targetFolder || i.folder === targetFolder));
    if (!item)
        throw new Error('File not found in index');
    const folder = item.folder;
    const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
    const oldPath = path_1.default.join(dir, item.filename);
    if (!fs_1.default.existsSync(oldPath))
        throw new Error('Physical file not found');
    // Prepare new metadata from songInfo
    const metadata = (0, exports.extractSongMetadata)(songInfo);
    const newId = metadata.id;
    const quality = item.quality || 'unknown';
    const ext = item.ext ? `.${item.ext}` : path_1.default.extname(oldFilename);
    // Generate new filename based on pattern (preserving subPath)
    const newBaseName = (0, exports.getFileName)(songInfo, quality, folder === 'music', normalizedUsername);
    const subPath = item.subPath || '';
    const newFilename = subPath ? path_1.default.join(subPath, newBaseName + ext).replace(/\\/g, '/') : newBaseName + ext;
    const newPath = path_1.default.join(dir, newFilename);
    // Check collision
    if (newFilename !== oldFilename && fs_1.default.existsSync(newPath)) {
        throw new Error('Target filename already exists on disk');
    }
    // 1. Rename physical file
    if (newFilename !== oldFilename) {
        fs_1.default.renameSync(oldPath, newPath);
        // Also rename lyrics if exists
        if (item.lyricFilename) {
            const oldLrcPath = path_1.default.join(dir, item.lyricFilename);
            const newLrcFilename = subPath ? path_1.default.join(subPath, newBaseName + '.lrc').replace(/\\/g, '/') : newBaseName + '.lrc';
            const newLrcPath = path_1.default.join(dir, newLrcFilename);
            if (fs_1.default.existsSync(oldLrcPath)) {
                fs_1.default.renameSync(oldLrcPath, newLrcPath);
                item.lyricFilename = newLrcFilename;
            }
        }
    }
    // 2. Update Index
    // Remove old entry (keyed by old ID and quality)
    exports.indexManager.remove(normalizedUsername, item.id, folder, item.quality);
    // Update item properties
    item.id = newId;
    item.songmid = newId;
    item.name = metadata.name;
    item.singer = metadata.singer;
    item.album = metadata.album;
    item.albumId = metadata.albumId;
    item.img = metadata.img;
    item.source = metadata.source;
    item.filename = newFilename;
    item.mtime = Date.now();
    // Add back to index with new identity
    exports.indexManager.update(normalizedUsername, item, folder);
    // 3. Post-link processing: Update ID3 tags and cover
    require('./subsonicLocal').updateLocalTrackLink(normalizedUsername, dir, oldFilename, newFilename, newId);
    await (0, exports.batchUpdateMetadata)([newFilename], normalizedUsername);
    require('./subsonicLocal').invalidateLocalCatalog(normalizedUsername);
    await require('./subsonicLocal').getLocalTracks(normalizedUsername);
    return {
        success: true,
        filename: newFilename,
        id: newId,
        metadata
    };
};
const downloadCoverImage = async (imageUrl, redirects = 0) => {
    if (!hasUsableRemoteCover(imageUrl) || redirects > 3)
        return null;
    return await new Promise((resolve) => {
        const client = imageUrl.startsWith('https:') ? https_1.default : http_1.default;
        const req = client.get(imageUrl, response => {
            const statusCode = response.statusCode || 500;
            if (statusCode >= 300 && statusCode < 400 && response.headers.location) {
                response.resume();
                const redirectedUrl = new URL(response.headers.location, imageUrl).toString();
                void downloadCoverImage(redirectedUrl, redirects + 1).then(resolve);
                return;
            }
            if (statusCode >= 400) {
                response.resume();
                resolve(null);
                return;
            }
            const chunks = [];
            let received = 0;
            response.on('data', chunk => {
                const buffer = Buffer.from(chunk);
                received += buffer.length;
                if (received <= 20 * 1024 * 1024)
                    chunks.push(buffer);
            });
            response.on('end', () => {
                if (received > 20 * 1024 * 1024) {
                    resolve(null);
                    return;
                }
                const data = Buffer.concat(chunks);
                const mime = detectImageMime(data);
                resolve(mime ? { data, mime } : null);
            });
            response.on('error', () => resolve(null));
        });
        req.on('error', () => resolve(null));
        req.setTimeout(10000, () => {
            req.destroy();
            resolve(null);
        });
    });
};
const setIndexCoverState = (filename, username, coverType, stats, location) => {
    for (const folder of ['cache', 'music']) {
        const item = exports.indexManager.getAll(username, folder, location).find(candidate => candidate.filename === filename);
        if (!item)
            continue;
        item.coverType = coverType;
        item.hasCover = coverType !== 'none';
        item.coverCheckedVersion = COVER_CHECK_VERSION;
        if (stats) {
            item.coverCheckedMtime = stats.mtimeMs;
            item.coverCheckedSize = stats.size;
        }
        exports.indexManager.save(username, folder, location);
        return item;
    }
    return null;
};
/**
 * Get cover image for a cached file
 */
const getCacheCover = async (filename, username) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const userLoc = (0, exports.getUserCacheLocation)(normalizedUsername);
    const locations = [
        userLoc,
        userLoc === exports.CACHE_ROOTS.DATA ? exports.CACHE_ROOTS.ROOT : exports.CACHE_ROOTS.DATA
    ];
    const roots = ['cache', 'music'];
    for (const loc of locations) {
        for (const folder of roots) {
            const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music', loc);
            const filePath = resolveCacheRelativePath(dir, filename); // [Fix] Allow subfolders safely
            if (filePath && fs_1.default.existsSync(filePath)) {
                let stats;
                try {
                    stats = fs_1.default.statSync(filePath);
                    const cachedCover = readCoverCache(filename, normalizedUsername, stats);
                    if (cachedCover) {
                        setIndexCoverState(filename, normalizedUsername, 'cached', stats, loc);
                        return cachedCover;
                    }
                }
                catch (e) {
                    console.error(`[文件缓存] 读取封面缓存失败 (${filename}):`, e);
                }
                let tagger;
                try {
                    tagger = new MusicTagger();
                    tagger.loadPath(filePath);
                    const pics = tagger.pictures;
                    const pic = Array.isArray(pics) ? pics.find(hasValidPictureData) : null;
                    if (pic) {
                        const mime = pic.mimeType || 'image/jpeg';
                        const data = Buffer.from(pic.data);
                        writeCoverCache(filename, normalizedUsername, data, mime, stats);
                        setIndexCoverState(filename, normalizedUsername, 'embedded', stats, loc);
                        return { data, mime: detectImageMime(data) || mime };
                    }
                }
                catch (e) {
                    // console.error(`[文件缓存] 读取音频内嵌封面标签失败 (${filename}):`, e)
                }
                finally {
                    try {
                        if (tagger)
                            tagger.dispose();
                    }
                    catch (e) { }
                }
                const item = [...exports.indexManager.getAll(normalizedUsername, 'cache', loc), ...exports.indexManager.getAll(normalizedUsername, 'music', loc)]
                    .find(candidate => candidate.filename === filename);
                if (item && hasUsableRemoteCover(item.img)) {
                    const remoteCover = await downloadCoverImage(item.img);
                    if (remoteCover && writeCoverCache(filename, normalizedUsername, remoteCover.data, remoteCover.mime, stats)) {
                        setIndexCoverState(filename, normalizedUsername, 'cached', stats, loc);
                        return remoteCover;
                    }
                }
                setIndexCoverState(filename, normalizedUsername, 'none', stats, loc);
            }
        }
    }
    return null;
};
exports.getCacheCover = getCacheCover;
/**
 * 递归安全清理空文件夹（不会删除根目录 baseDir）
 */
const cleanEmptyParentDirs = (filePath, baseDir) => {
    try {
        const resolvedBase = path_1.default.resolve(baseDir);
        let currentDir = path_1.default.resolve(path_1.default.dirname(filePath));
        while (currentDir !== resolvedBase && currentDir.startsWith(resolvedBase + path_1.default.sep)) {
            if (fs_1.default.existsSync(currentDir)) {
                const entries = fs_1.default.readdirSync(currentDir);
                if (entries.length === 0) {
                    try {
                        fs_1.default.rmdirSync(currentDir);
                        if (global.lx?.config?.['debug.enabled']) {
                            console.log(`[文件缓存] [Debug] 已清理空歌单目录: ${currentDir}`);
                        }
                    }
                    catch (rmErr) {
                        break;
                    }
                }
                else {
                    // 当前目录非空，无需继续向上清理
                    break;
                }
            }
            else {
                break;
            }
            currentDir = path_1.default.dirname(currentDir);
        }
    }
    catch (e) {
        if (global.lx?.config?.['debug.enabled']) {
            console.warn(`[文件缓存] [Debug] 清理空目录失败:`, e);
        }
    }
};
exports.cleanEmptyParentDirs = cleanEmptyParentDirs;
/**
 * Remove a specific cache file
 */
const removeCacheFile = (filename, username, requestedFolder) => {
    if (!filename || typeof filename !== 'string')
        throw new Error('Invalid filename');
    if (requestedFolder && requestedFolder !== 'cache' && requestedFolder !== 'music')
        throw new Error('Invalid folder');
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const candidateFolders = requestedFolder ? [requestedFolder] : ['cache', 'music'];
    const matches = candidateFolders.map(folder => {
        const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
        const filePath = resolveCacheRelativePath(dir, filename);
        return filePath && fs_1.default.existsSync(filePath) ? { folder, dir, filePath } : null;
    }).filter((entry) => entry !== null);
    // Older clients only sent a filename. Keep that format safe when the file has
    // a unique location, but never guess if cache and download both contain it.
    if (!requestedFolder && matches.length > 1) {
        throw new Error(`Ambiguous file location for ${filename}; folder is required`);
    }
    if (matches.length === 0)
        return { deleted: false };
    const { folder, dir, filePath } = matches[0];
    let coverCacheHash = '';
    try {
        coverCacheHash = getCoverCacheHash(filename, fs_1.default.statSync(filePath));
    }
    catch (e) { }
    try {
        fs_1.default.unlinkSync(filePath);
    }
    catch (e) {
        if (e?.code !== 'ENOENT')
            throw e;
    }
    const folderName = folder === 'music' ? '下载目录(music)' : '缓存目录(cache)';
    console.log(`[文件缓存] 已从 ${folderName} 删除: ${filename}`);
    const ext = path_1.default.extname(filename);
    if (ext !== '.lrc') {
        const baseWithoutExt = filename.substring(0, filename.length - ext.length);
        const lrcPath = resolveCacheRelativePath(dir, baseWithoutExt + '.lrc');
        if (lrcPath && fs_1.default.existsSync(lrcPath)) {
            try {
                fs_1.default.unlinkSync(lrcPath);
            }
            catch (e) {
                if (e?.code !== 'ENOENT')
                    throw e;
            }
        }
    }
    // 删除音频与歌词后，清理可能变空的父级歌单分类目录
    (0, exports.cleanEmptyParentDirs)(filePath, dir);
    const items = exports.indexManager.getAll(normalizedUsername, folder);
    const item = items.find(i => i.filename === filename);
    if (item)
        exports.indexManager.remove(normalizedUsername, item.id, folder, item.quality);
    // Cover cache is shared by filename. Preserve it while the same relative file
    // still exists in the other root so deleting cache does not affect downloads.
    const otherFolder = folder === 'cache' ? 'music' : 'cache';
    const otherDir = (0, exports.getCacheDir)(normalizedUsername, otherFolder === 'music');
    const otherPath = resolveCacheRelativePath(otherDir, filename);
    const hasCounterpart = !!otherPath && fs_1.default.existsSync(otherPath);
    if (!hasCounterpart) {
        try {
            const coverCacheDir = (0, exports.getCoverCacheDir)(normalizedUsername);
            const hashes = [coverCacheHash, crypto_1.default.createHash('md5').update(filename).digest('hex')].filter(Boolean);
            for (const hash of hashes) {
                const binPath = path_1.default.join(coverCacheDir, `${hash}.bin`);
                const mimePath = path_1.default.join(coverCacheDir, `${hash}.mime`);
                if (fs_1.default.existsSync(binPath))
                    fs_1.default.unlinkSync(binPath);
                if (fs_1.default.existsSync(mimePath))
                    fs_1.default.unlinkSync(mimePath);
            }
        }
        catch (e) { }
    }
    return { deleted: true, folder };
};
exports.removeCacheFile = removeCacheFile;
const setCacheLocation = (location) => {
    if (location === exports.CACHE_ROOTS.DATA || location === exports.CACHE_ROOTS.ROOT) {
        currentCacheLocation = location;
        console.log(`[文件缓存] 基础缓存根路径设置为: ${location}`);
    }
};
exports.setCacheLocation = setCacheLocation;
const getCacheLocation = () => currentCacheLocation;
exports.getCacheLocation = getCacheLocation;
const checkCache = (songInfo, username, isLyricCheck = false) => {
    try {
        const id = (0, exports.normalizeSongId)(songInfo);
        const quality = songInfo.quality || 'unknown';
        const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
        // 1. Search by exact ID and Quality (Primary Check)
        // exactQuality=true 时：精确匹配，不允许 fallback 到不同音质
        const useExact = !!songInfo.exactQuality;
        // 同一音质的下载文件优先于缓存副本；任意音质的兜底仍保持缓存目录优先，避免高音质被降级
        const lookupOrder = [
            { folder: 'music', anyQuality: false },
            { folder: 'cache', anyQuality: false },
            { folder: 'cache', anyQuality: true },
            { folder: 'music', anyQuality: true }
        ];
        for (const { folder, anyQuality } of lookupOrder) {
            const cached = exports.indexManager.get(normalizedUsername, id, folder, quality, !anyQuality || useExact);
            if (cached) {
                // 二次校验：exactQuality 模式下确保音质匹配
                if (useExact && quality && cached.quality !== quality)
                    continue;
                const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
                const fileName = isLyricCheck ? cached.lyricFilename : cached.filename;
                if (!fileName)
                    continue;
                const filePath = path_1.default.join(dir, fileName);
                if (fs_1.default.existsSync(filePath)) {
                    // [防投毒] 如果已知期望时长 > 60s，且缓存记录的时长/文件大小明显属于试听片段，忽略并清理脏缓存
                    const expectedSec = (0, exports.parseDurationSeconds)(songInfo.interval || songInfo.meta?.interval);
                    if (expectedSec > 60 && !isLyricCheck) {
                        const cachedDurSec = (0, exports.parseDurationSeconds)(cached.interval);
                        const isCachedTeaser = (cachedDurSec > 0 && (cachedDurSec < 60 || cachedDurSec < expectedSec * 0.5)) ||
                            (cached.size && cached.size < 750 * 1024 && expectedSec > 120 && cached.quality === '128k');
                        if (isCachedTeaser) {
                            console.warn(`[文件缓存] 命中损坏的试听片段缓存 (${cached.filename})，予以忽略并剔除`);
                            exports.indexManager.remove(normalizedUsername, id, folder, cached.quality);
                            try {
                                fs_1.default.unlinkSync(filePath);
                            }
                            catch { }
                            continue;
                        }
                    }
                    return {
                        exists: true,
                        path: filePath,
                        filename: fileName,
                        foundIn: normalizedUsername,
                        quality: cached.quality,
                        folder: folder,
                        url: `/api/music/cache/file/${encodeURIComponent(normalizedUsername)}/${encodeURIComponent(fileName)}?folder=${folder}`
                    };
                }
                else {
                    // Stale index entry, cleanup
                    if (!isLyricCheck)
                        exports.indexManager.remove(normalizedUsername, id, folder, cached.quality);
                }
            }
        }
        // 2. Search for Naming Collisions (Same Name + Singer + Quality, but different ID)
        const allItems = [
            ...exports.indexManager.getAll(normalizedUsername, 'cache'),
            ...exports.indexManager.getAll(normalizedUsername, 'music')
        ];
        const collision = allItems.find(item => item.id !== id && // 排除当前正在查询的 ID 本身
            item.name.toLowerCase() === String(songInfo.name || '').toLowerCase() &&
            item.singer.toLowerCase() === String(songInfo.singer || '').toLowerCase() &&
            item.quality === quality &&
            (!isLyricCheck || item.hasLyric));
        if (collision) {
            return {
                exists: true,
                isCollision: true,
                collisionSource: collision.source,
                collisionSongmid: collision.songmid,
                filename: isLyricCheck ? collision.lyricFilename : collision.filename,
                quality: collision.quality,
                foundIn: normalizedUsername,
                folder: collision.folder
            };
        }
        // 3. Fallback for non-exact (only if requested)
        if (!songInfo.exactQuality && !isLyricCheck) {
            const folderTypes = ['cache', 'music'];
            for (const folder of folderTypes) {
                const cachedAny = exports.indexManager.get(normalizedUsername, id, folder);
                if (cachedAny) {
                    const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
                    const fileName = cachedAny.filename;
                    const filePath = path_1.default.join(dir, fileName);
                    if (fs_1.default.existsSync(filePath)) {
                        const expectedSec = (0, exports.parseDurationSeconds)(songInfo.interval || songInfo.meta?.interval);
                        if (expectedSec > 60) {
                            const cachedDurSec = (0, exports.parseDurationSeconds)(cachedAny.interval);
                            const isCachedTeaser = (cachedDurSec > 0 && (cachedDurSec < 60 || cachedDurSec < expectedSec * 0.5)) ||
                                (cachedAny.size && cachedAny.size < 750 * 1024 && expectedSec > 120 && cachedAny.quality === '128k');
                            if (isCachedTeaser) {
                                console.warn(`[文件缓存] 命中损坏的试听片段缓存 (${cachedAny.filename})，予以忽略并剔除`);
                                exports.indexManager.remove(normalizedUsername, id, folder, cachedAny.quality);
                                try {
                                    fs_1.default.unlinkSync(filePath);
                                }
                                catch { }
                                continue;
                            }
                        }
                        return {
                            exists: true,
                            path: filePath,
                            filename: fileName,
                            foundIn: normalizedUsername,
                            quality: cachedAny.quality,
                            folder: folder,
                            url: `/api/music/cache/file/${encodeURIComponent(normalizedUsername)}/${encodeURIComponent(fileName)}?folder=${folder}`
                        };
                    }
                }
            }
        }
    }
    catch (e) {
        console.error('[文件缓存] 检查缓存状态异常:', e);
    }
    return { exists: false };
};
exports.checkCache = checkCache;
const readCachedEmbeddedLyrics = (songInfo, username) => {
    const owner = username && username !== 'default' ? username : '_open';
    const id = (0, exports.normalizeSongId)(songInfo);
    for (const folder of ['cache', 'music']) {
        const item = exports.indexManager.get(owner, id, folder, songInfo.quality);
        if (!item)
            continue;
        let tagger;
        try {
            const file = (0, security_1.resolveContainedPath)((0, exports.getCacheDir)(owner, folder === 'music'), item.filename);
            tagger = new MusicTagger();
            tagger.loadPath(file);
            const lyric = tagger.lyrics;
            if (lyric?.trim())
                return { exists: true, content: (0, lrcTool_1.parseLyrics)(lyric) };
        }
        catch { /* Try the next exact-ID file. */ }
        finally {
            try {
                tagger?.dispose();
            }
            catch { }
        }
    }
    return { exists: false };
};
exports.readCachedEmbeddedLyrics = readCachedEmbeddedLyrics;
const checkLyricCache = (songInfo, username) => {
    const id = (0, exports.normalizeSongId)(songInfo);
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    // Check index first
    const folderTypes = ['cache', 'music'];
    for (const folder of folderTypes) {
        const cached = exports.indexManager.get(normalizedUsername, id, folder, songInfo.quality);
        if (cached && cached.hasLyric && cached.lyricFilename) {
            const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
            const lrcPath = path_1.default.join(dir, cached.lyricFilename);
            if (fs_1.default.existsSync(lrcPath)) {
                return {
                    exists: true,
                    path: lrcPath,
                    content: (0, lrcTool_1.parseLyrics)(fs_1.default.readFileSync(lrcPath, 'utf-8')),
                    filename: cached.lyricFilename
                };
            }
        }
    }
    // [Fix] Index-based name+singer fallback for the simple naming pattern
    // When the lrc filename does not contain a song ID, match by name + singer from the index
    if (!songInfo.strictIdentity && songInfo.name && songInfo.singer) {
        const targetName = String(songInfo.name).toLowerCase();
        const targetSinger = String(songInfo.singer).toLowerCase();
        for (const folder of folderTypes) {
            const allItems = exports.indexManager.getAll(normalizedUsername, folder);
            const matched = allItems.find(item => item.hasLyric &&
                item.lyricFilename &&
                item.name.toLowerCase() === targetName &&
                item.singer.toLowerCase() === targetSinger);
            if (matched && matched.lyricFilename) {
                const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
                const lrcPath = path_1.default.join(dir, matched.lyricFilename);
                if (fs_1.default.existsSync(lrcPath)) {
                    return {
                        exists: true,
                        path: lrcPath,
                        content: (0, lrcTool_1.parseLyrics)(fs_1.default.readFileSync(lrcPath, 'utf-8')),
                        filename: matched.lyricFilename
                    };
                }
            }
        }
    }
    // Physical scan fallback (for standard naming pattern: Name_-_Singer_-_Source_-_ID_-_Quality)
    const roots = ['cache', 'music'];
    const basePaths = roots.map(folder => (0, exports.getCacheDir)(normalizedUsername, folder === 'music'));
    // [Fix] Recursively search for lyrics if not in index
    const getAllLrcFiles = (dirPath, acc = []) => {
        if (!fs_1.default.existsSync(dirPath))
            return acc;
        const entries = fs_1.default.readdirSync(dirPath, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path_1.default.join(dirPath, entry.name);
            if (entry.isDirectory()) {
                getAllLrcFiles(fullPath, acc);
            }
            else if (entry.name.endsWith('.lrc')) {
                acc.push(fullPath);
            }
        }
        return acc;
    };
    const cleanId = (sid) => String(sid || '').replace(/^(tx|mg|wy|kg|kw|bd|mg)_/, '');
    const targetCleanId = cleanId(id);
    for (const dirPath of basePaths) {
        const lrcFiles = getAllLrcFiles(dirPath);
        for (const filePath of lrcFiles) {
            const file = path_1.default.basename(filePath);
            const fileNameWithoutExt = file.substring(0, file.lastIndexOf('.'));
            const segments = fileNameWithoutExt.split('_-_');
            if (segments.length >= 2) {
                if (songInfo.strictIdentity && segments[segments.length - 3] !== songInfo.source)
                    continue;
                const fileId = segments[segments.length - 2];
                const fileCleanId = cleanId(fileId);
                if (fileId === id || fileCleanId === id || fileId === targetCleanId || fileCleanId === targetCleanId) {
                    return {
                        exists: true,
                        path: filePath,
                        content: (0, lrcTool_1.parseLyrics)(fs_1.default.readFileSync(filePath, 'utf-8')),
                        filename: path_1.default.relative(dirPath, filePath).replace(/\\/g, '/')
                    };
                }
            }
        }
    }
    return { exists: false };
};
exports.checkLyricCache = checkLyricCache;
const saveLyricCache = (songInfo, lyricsObj, username, isOnlyDownload) => {
    try {
        let baseName;
        let quality = songInfo.quality || 'unknown';
        let dir;
        const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
        const id = (0, exports.normalizeSongId)(songInfo);
        const preferredFolders = isOnlyDownload ? ['music', 'cache'] : ['cache', 'music'];
        let audioResult = { exists: false };
        for (const folder of preferredFolders) {
            const cached = exports.indexManager.get(normalizedUsername, id, folder, songInfo.quality, false);
            if (!cached?.filename)
                continue;
            const root = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
            const filePath = path_1.default.join(root, cached.filename);
            if (fs_1.default.existsSync(filePath)) {
                audioResult = {
                    exists: true,
                    path: filePath,
                    quality: cached.quality,
                    folder,
                    filename: cached.filename
                };
                break;
            }
        }
        if (audioResult.exists && audioResult.path) {
            // If audio exists, save lyric in the same folder
            dir = path_1.default.dirname(audioResult.path);
            quality = audioResult.quality || quality;
            baseName = path_1.default.basename(audioResult.path, path_1.default.extname(audioResult.path));
        }
        else {
            // 音质尚未确定且本地无同名音频：此时写出的文件名只能兜底成 unknown，
            // 而索引配对按同名 basename 进行，这份文件永远无人引用（孤儿），故不落盘
            if (!songInfo.quality) {
                console.log(`[文件缓存] 音质未确定且音频未缓存，跳过歌词落盘: ${id}`);
                return false;
            }
            dir = ensureDir(username, isOnlyDownload);
            baseName = (0, exports.getFileName)(songInfo, songInfo.quality, isOnlyDownload, username);
        }
        const lyricFile = baseName + '.lrc';
        const finalPath = path_1.default.join(dir, lyricFile);
        const formattedLrc = (0, lrcTool_1.buildLyrics)(lyricsObj);
        if (!formattedLrc) {
            console.log(`[文件缓存] 歌词内容为空 (${baseName})，跳过保存`);
            return false;
        }
        fs_1.default.writeFileSync(finalPath, formattedLrc, { encoding: 'utf-8' });
        console.log(`[文件缓存] 歌词已成功保存至: ${finalPath}`);
        // Update index — use normalizeSongId to ensure the ID has source prefix, matching index keys
        const foldersToUpdate = isOnlyDownload ? ['music', 'cache'] : ['cache', 'music'];
        for (const folder of foldersToUpdate) {
            const existing = exports.indexManager.get(normalizedUsername, id, folder, quality);
            if (existing) {
                const root = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
                existing.lyricFilename = path_1.default.relative(root, finalPath).replace(/\\/g, '/');
                existing.hasLyric = true;
                exports.indexManager.save(normalizedUsername, folder);
                break;
            }
        }
        void (0, exports.checkAndCleanupCache)(username);
        return true;
    }
    catch (err) {
        console.error(`[文件缓存] 保存歌词缓存失败: ${err.message}`);
        return false;
    }
};
exports.saveLyricCache = saveLyricCache;
const QUALITY_TOKENS = ['flac24bit', 'atmos_plus', 'atmos', 'hires', 'master', 'ape', 'wav', 'flac', 'unknown', '192k', '320k', '128k'];
// 只把文件名里的音质段换成目标音质；其余段（歌名/歌手/源/ID/专辑）必须原本就一致
const qualitySegmentOf = (baseName) => {
    const sep = baseName.includes('_-_') ? '_-_' : ' - ';
    const found = baseName.split(sep).find(s => QUALITY_TOKENS.includes(s.trim().toLowerCase()));
    return found ? found.trim().toLowerCase() : null;
};
const swapQualitySegment = (baseName, targetQuality) => {
    const sep = baseName.includes('_-_') ? '_-_' : ' - ';
    const segments = baseName.split(sep);
    const index = segments.findIndex(s => QUALITY_TOKENS.includes(s.trim().toLowerCase()));
    if (index === -1)
        return null;
    if (segments[index].trim().toLowerCase() === targetQuality.toLowerCase())
        return null;
    segments[index] = targetQuality;
    return segments.join(sep);
};
const collectLyricFiles = (dirPath, baseDir, acc = []) => {
    if (!fs_1.default.existsSync(dirPath))
        return acc;
    for (const entry of fs_1.default.readdirSync(dirPath, { withFileTypes: true })) {
        const fullPath = path_1.default.join(dirPath, entry.name);
        if (entry.isDirectory()) {
            collectLyricFiles(fullPath, baseDir, acc);
        }
        else if (entry.name.toLowerCase().endsWith('.lrc')) {
            acc.push(path_1.default.relative(baseDir, fullPath).replace(/\\/g, '/'));
        }
    }
    return acc;
};
/**
 * 音频落盘后，把"除音质段外与音频同名且未被任何索引引用"的孤儿 .lrc 改名对齐到音频，并登记进索引。
 * 只在音频所在同一子目录内查找，避免把分类子目录里的歌词搬到根目录。
 */
const alignOrphanLyric = (username, songId, quality, folder) => {
    if (!songId || !quality)
        return false;
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const item = exports.indexManager.get(normalizedUsername, songId, folder, quality, true);
    if (!item?.filename)
        return false;
    const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
    const audioPath = resolveCacheRelativePath(dir, item.filename);
    if (!audioPath || !fs_1.default.existsSync(audioPath))
        return false;
    const targetLrcPath = path_1.default.join(path_1.default.dirname(audioPath), path_1.default.basename(audioPath, path_1.default.extname(audioPath)) + '.lrc');
    if (fs_1.default.existsSync(targetLrcPath)) {
        // 歌词先落盘、名字已对上的常见情况：这里只补登记，不做改名
        const targetRel = path_1.default.relative(dir, targetLrcPath).replace(/\\/g, '/');
        if (item.lyricFilename === targetRel && item.hasLyric)
            return false;
        item.lyricFilename = targetRel;
        item.hasLyric = true;
        exports.indexManager.save(normalizedUsername, folder);
        console.log(`[文件缓存] 已登记与音频同名的歌词: ${targetRel}`);
        return true;
    }
    const referenced = new Set(exports.indexManager.getAll(normalizedUsername, folder).map(i => i.lyricFilename).filter(Boolean));
    const waitingQualities = new Set(exports.indexManager.getAll(normalizedUsername, folder)
        .filter(i => i.id === item.id && i.quality && i.quality !== quality && !i.lyricFilename)
        .map(i => String(i.quality).toLowerCase()));
    for (const relative of collectLyricFiles(dir, dir)) {
        if (referenced.has(relative))
            continue;
        const candidatePath = resolveCacheRelativePath(dir, relative);
        if (!candidatePath || path_1.default.dirname(candidatePath) !== path_1.default.dirname(targetLrcPath))
            continue;
        const candidateQuality = qualitySegmentOf(path_1.default.basename(candidatePath, '.lrc'));
        // 同一首歌的另一音质已在该目录里且还没歌词时，那份 .lrc 归它，不抢
        if (candidateQuality && waitingQualities.has(candidateQuality))
            continue;
        if (swapQualitySegment(path_1.default.basename(candidatePath, '.lrc'), quality) !== path_1.default.basename(targetLrcPath, '.lrc'))
            continue;
        try {
            fs_1.default.renameSync(candidatePath, targetLrcPath);
        }
        catch (e) {
            continue;
        }
        item.lyricFilename = path_1.default.relative(dir, targetLrcPath).replace(/\\/g, '/');
        item.hasLyric = true;
        exports.indexManager.save(normalizedUsername, folder);
        console.log(`[文件缓存] 未引用歌词已对齐至音频: ${relative} -> ${item.lyricFilename}`);
        return true;
    }
    return false;
};
exports.alignOrphanLyric = alignOrphanLyric;
const ensureCachedLyrics = async (songInfo, quality, username, isOnlyDownload, audioPath, folder, shouldCacheLyric, shouldEmbedLyric) => {
    if ((!shouldCacheLyric && !shouldEmbedLyric) || !_lyricFetcher || !fs_1.default.existsSync(audioPath))
        return;
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const id = (0, exports.normalizeSongId)(songInfo);
    const resolvedQuality = quality || 'unknown';
    const relativeAudioPath = path_1.default.relative((0, exports.getCacheDir)(normalizedUsername, folder === 'music'), audioPath).replace(/\\/g, '/');
    const item = exports.indexManager.get(normalizedUsername, id, folder, resolvedQuality, true)
        || exports.indexManager.getAll(normalizedUsername, folder).find(candidate => candidate.filename === relativeAudioPath);
    const lyricPath = audioPath.substring(0, audioPath.length - path_1.default.extname(audioPath).length) + '.lrc';
    let hasCachedLyric = fs_1.default.existsSync(lyricPath);
    let hasEmbedLyric = item?.hasEmbedLyric === true;
    let metadataWritable = item?.metadataWritable !== false;
    let metadataError = item?.metadataError;
    let embedLyricError = item?.embedLyricError;
    const audioContainer = item?.audioContainer || detectAudioContainer(audioPath);
    if (shouldEmbedLyric && !hasEmbedLyric && metadataWritable) {
        let tagger;
        try {
            tagger = new MusicTagger();
            tagger.loadPath(audioPath);
            const lyricsInTag = tagger.lyrics;
            hasEmbedLyric = !!(lyricsInTag && lyricsInTag.trim().length > 10);
        }
        catch (e) {
            metadataWritable = false;
            metadataError = getMetadataUnsupportedMessage(audioContainer);
            embedLyricError = metadataError;
        }
        finally {
            try {
                if (tagger)
                    tagger.dispose();
            }
            catch (e) { }
        }
    }
    const embedRequirementHandled = !shouldEmbedLyric || hasEmbedLyric || !metadataWritable;
    if ((!shouldCacheLyric || hasCachedLyric) && embedRequirementHandled) {
        if (item && (item.hasLyric !== hasCachedLyric || item.hasEmbedLyric !== hasEmbedLyric || item.metadataWritable !== metadataWritable || item.embedLyricError !== embedLyricError)) {
            item.hasLyric = hasCachedLyric;
            item.lyricFilename = hasCachedLyric
                ? path_1.default.relative((0, exports.getCacheDir)(normalizedUsername, folder === 'music'), lyricPath).replace(/\\/g, '/')
                : undefined;
            item.hasEmbedLyric = hasEmbedLyric;
            item.audioContainer = audioContainer;
            item.metadataWritable = metadataWritable;
            item.metadataError = metadataError;
            item.embedLyricError = embedLyricError;
            exports.indexManager.save(normalizedUsername, folder);
        }
        return;
    }
    try {
        const lyricText = await _lyricFetcher({ ...songInfo, quality: resolvedQuality }, username);
        if (!lyricText)
            return;
        if (shouldCacheLyric && !hasCachedLyric) {
            const lyricsObj = (0, lrcTool_1.parseLyrics)(lyricText);
            hasCachedLyric = (0, exports.saveLyricCache)({ ...songInfo, quality: resolvedQuality }, lyricsObj, username, isOnlyDownload) || fs_1.default.existsSync(lyricPath);
        }
        if (shouldEmbedLyric && !hasEmbedLyric && metadataWritable) {
            const embedResult = (0, exports.embedLyricsIntoFile)(audioPath, lyricText);
            hasEmbedLyric = embedResult.hasEmbedLyric;
            metadataWritable = embedResult.metadataWritable;
            metadataError = embedResult.metadataWritable ? undefined : embedResult.error;
            embedLyricError = embedResult.error;
            if (embedResult.success) {
                console.log(`[文件缓存] 已成功嵌入 USLT 歌词标签: ${songInfo.name || songInfo.title || path_1.default.basename(audioPath)}`);
            }
            else {
                console.warn(`[文件缓存] 无法写入歌词标签 (${path_1.default.basename(audioPath)}): ${embedResult.error}`);
            }
        }
        const finalItem = exports.indexManager.get(normalizedUsername, id, folder, resolvedQuality, true) || item;
        if (finalItem) {
            if (shouldCacheLyric && hasCachedLyric) {
                finalItem.hasLyric = true;
                finalItem.lyricFilename = path_1.default.relative((0, exports.getCacheDir)(normalizedUsername, folder === 'music'), lyricPath).replace(/\\/g, '/');
            }
            if (shouldEmbedLyric) {
                finalItem.hasEmbedLyric = hasEmbedLyric;
                finalItem.audioContainer = audioContainer;
                finalItem.metadataWritable = metadataWritable;
                finalItem.metadataError = metadataError;
                finalItem.embedLyricError = embedLyricError;
            }
            exports.indexManager.save(normalizedUsername, folder);
        }
    }
    catch (err) {
        console.warn(`[文件缓存] 补全歌词缓存失败 (${path_1.default.basename(audioPath)}): ${err?.message || err}`);
    }
};
const downloadAndCache = (...args) => {
    const [song, url, quality, username, signal, onlyDownload, cacheLyric = true, embedLyric = true, provenance = {}] = args;
    if (signal?.aborted)
        return Promise.reject(new Error('Aborted'));
    const dir = provenance.customTargetDir || ensureDir(username, onlyDownload);
    const key = JSON.stringify([path_1.default.resolve(dir), (0, exports.normalizeSongId)(song), quality || 'unknown']);
    const signature = JSON.stringify([url, username, !!onlyDownload, cacheLyric, embedLyric,
        provenance.requestedSource, provenance.downloadSource, provenance.sourceName]);
    const existing = downloadJobs.get(key);
    if (existing) {
        // A joiner's cancellation ends only its wait. The creator still owns the actual transfer.
        const joined = signal ? new Promise((resolve, reject) => {
            const onAbort = () => { cleanup(); reject(new Error('Aborted')); };
            const cleanup = () => signal.removeEventListener('abort', onAbort);
            signal.addEventListener('abort', onAbort, { once: true });
            existing.promise.then(() => { cleanup(); resolve(); }, err => { cleanup(); reject(err); });
            if (signal.aborted)
                onAbort();
        }) : existing.promise;
        return joined.then(() => {
            // Serialize differing requirements through the normal cache/lyric/provenance path.
            if (existing.signature !== signature)
                return (0, exports.downloadAndCache)(...args);
        }, err => {
            // The creator may cancel, but an unaborted caller must not become paused as well.
            if (err?.message === 'Aborted' && !signal?.aborted)
                return (0, exports.downloadAndCache)(...args);
            throw err;
        });
    }
    let releaseWrite;
    try {
        releaseWrite = (0, backupPolicy_1.beginCloudBackup)();
    }
    catch (error) {
        return Promise.reject(error);
    }
    const protectedFiles = new Map();
    const cleanupLocation = (0, exports.getUserCacheLocation)(username);
    const job = cacheWriteScope.run(protectedFiles, () => downloadAndCacheImpl(...args)).finally(() => {
        for (const release of protectedFiles.values())
            release();
        // Let promise consumers open the file before it becomes eligible for eviction.
        if (!onlyDownload && !provenance.customTargetDir && !(0, remasterStaging_1.isRemasterStage)(username)) {
            setTimeout(() => void cleanupUserCache(username && username !== 'default' ? username : '_open', cleanupLocation, false).catch(error => console.error('[cache] deferred cleanup failed:', error)), 31000).unref();
        }
        releaseWrite();
        if (downloadJobs.get(key)?.promise === job)
            downloadJobs.delete(key);
    });
    // 文件成功落盘后，发一个与 openlist 无关的通用事件，供各模块（如 openlist 备份）订阅
    job.then(() => {
        const lx = globalThis.lx;
        if (lx?.fileCachedListeners?.length) {
            const info = { username, quality: quality || 'unknown', dir };
            for (const fn of lx.fileCachedListeners) {
                try {
                    fn(info);
                }
                catch (e) {
                    console.error('[fileCache] fileCached listener error:', e);
                }
            }
        }
    }).catch(() => { });
    downloadJobs.set(key, { promise: job, signature });
    return job;
};
exports.downloadAndCache = downloadAndCache;
const downloadAndCacheImpl = async (songInfo, url, quality, username, signal, isOnlyDownload, shouldCacheLyric = true, shouldEmbedLyric = true, provenance = {}) => {
    // 账号设置门控：服务器歌词缓存开关关闭时不写歌词缓存（嵌入音频标签由 embedLyricToFile 独立控制，不受此影响）
    if (!getUserBoolSetting(username, 'enableServerLyricCache', true)) shouldCacheLyric = false;
    const dir = provenance.customTargetDir || ensureDir(username, isOnlyDownload);
    const baseName = (0, exports.getFileName)(songInfo, quality, isOnlyDownload, username);
    // An aborted transfer may still have delayed cleanup; retries need a different temp file.
    const tempPath = path_1.default.join(dir, baseName + '.' + crypto_1.default.randomBytes(8).toString('hex') + '.tmp');
    const songKey = (0, exports.getProgressKey)((0, exports.normalizeSongId)(songInfo) + '_' + (quality || 'unknown'), username);
    const requestedSource = provenance.requestedSource || songInfo.requestedSource || songInfo.source || 'unknown';
    const downloadSource = (0, exports.detectDownloadSource)(url, provenance.downloadSource || songInfo.downloadSource || songInfo.source);
    const sourceName = provenance.sourceName || songInfo.sourceName;
    const result = (0, exports.checkCache)({ ...songInfo, quality, exactQuality: true }, username, false);
    if (result.path)
        protectCachePath(result.path);
    if (result.exists && !result.isCollision) {
        const targetFolder = isOnlyDownload ? 'music' : 'cache';
        if (result.folder === targetFolder && result.path) {
            (0, exports.alignOrphanLyric)(username, (0, exports.normalizeSongId)(songInfo), quality || result.quality, targetFolder);
            await ensureCachedLyrics(songInfo, quality || result.quality, username, isOnlyDownload, result.path, targetFolder, shouldCacheLyric, shouldEmbedLyric);
            console.log(`[文件缓存] 歌曲已存在于 ${targetFolder}，跳过下载: ${result.filename}`);
            // 通知前端轮询：目标目录文件已存在，视为立即完成
            exports.cacheProgress.set(songKey, { progress: 100, status: 'exists' });
            expireProgress(songKey);
            return Promise.resolve();
        }
        if (isOnlyDownload && result.folder === 'cache' && result.path) {
            const requestedOrCachedQuality = quality || result.quality || 'unknown';
            const inspection = inspectAudioFile(result.path, requestedOrCachedQuality);
            const actualQuality = inspection.quality || requestedOrCachedQuality;
            const sourceExt = path_1.default.extname(result.filename || result.path) || '.mp3';
            const ext = inspection.extension || sourceExt;
            const finalBaseName = (0, exports.getFileName)(songInfo, actualQuality, isOnlyDownload, username);
            const finalPath = path_1.default.join(dir, finalBaseName + ext);
            protectCachePath(finalPath);
            if (!fs_1.default.existsSync(finalPath)) {
                fs_1.default.copyFileSync(result.path, finalPath);
            }
            const metadata = (0, exports.extractSongMetadata)(songInfo);
            const id = metadata.id || String(songInfo.id || songInfo.songmid);
            const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
            const cachedItem = (0, exports.getIndexItemByFilename)(result.filename, normalizedUsername);
            const actualDownloadSource = cachedItem?.downloadSource || downloadSource;
            const actualSourceName = cachedItem?.sourceName || sourceName;
            const stat = fs_1.default.statSync(finalPath);
            let hasCover = false;
            let hasEmbedLyric = false;
            let metadataWritable = false;
            const audioContainer = inspection.audioContainer;
            try {
                const tagger = new MusicTagger();
                tagger.loadPath(finalPath);
                hasCover = hasValidEmbeddedCover(tagger.pictures);
                const lyricsInTag = tagger.lyrics;
                hasEmbedLyric = !!(lyricsInTag && lyricsInTag.trim().length > 10);
                metadataWritable = true;
                tagger.dispose();
            }
            catch (e) { }
            let coverType = hasCover ? 'embedded' : 'none';
            if (!hasCover) {
                const sourceCover = await (0, exports.getCacheCover)(result.filename, normalizedUsername);
                if (sourceCover?.data?.length && writeCoverCache(path_1.default.basename(finalPath), normalizedUsername, sourceCover.data, sourceCover.mime, stat)) {
                    hasCover = true;
                    coverType = 'cached';
                }
                else if (hasUsableRemoteCover(metadata.img)) {
                    hasCover = true;
                    coverType = 'remote';
                }
            }
            let lyricFilename;
            const sourceLyricPath = result.path.substring(0, result.path.length - sourceExt.length) + '.lrc';
            if (shouldCacheLyric && fs_1.default.existsSync(sourceLyricPath)) {
                const targetLyricPath = path_1.default.join(dir, finalBaseName + '.lrc');
                fs_1.default.copyFileSync(sourceLyricPath, targetLyricPath);
                lyricFilename = path_1.default.basename(targetLyricPath);
            }
            exports.indexManager.update(normalizedUsername, {
                id, songmid: id, name: metadata.name, singer: metadata.singer,
                album: metadata.album, albumId: metadata.albumId, img: metadata.img,
                interval: metadata.interval, source: metadata.source, requestedSource,
                downloadSource: actualDownloadSource, sourceName: actualSourceName,
                quality: actualQuality, filename: path_1.default.basename(finalPath),
                folder: 'music', mtime: Date.now(), size: stat.size,
                lyricFilename,
                ext: ext.replace('.', ''),
                hasCover,
                coverType,
                hasLyric: !!lyricFilename,
                hasEmbedLyric,
                audioContainer,
                bitrate: inspection.bitrate,
                sampleRate: inspection.sampleRate,
                bitDepth: inspection.bitDepth,
                metadataWritable,
                metadataError: metadataWritable ? undefined : getMetadataUnsupportedMessage(audioContainer),
                nativeIds: cachedItem?.nativeIds || (0, exports.extractNativeIds)(songInfo)
            }, 'music');
            await ensureCachedLyrics(songInfo, actualQuality, username, true, finalPath, 'music', shouldCacheLyric, shouldEmbedLyric);
            (0, exports.alignOrphanLyric)(username, id, actualQuality, 'music');
            // 音频/歌词/封面都已迁到下载目录，删除缓存副本，避免双份占盘且播放继续命中缓存
            try {
                (0, exports.removeCacheFile)(result.filename, normalizedUsername, 'cache');
                console.log(`[文件缓存] 已删除缓存副本: ${result.filename}`);
            }
            catch (e) {
                console.warn(`[文件缓存] 删除缓存副本失败: ${result.filename}`, e);
            }
            console.log(`[文件缓存] 已复制缓存歌曲至下载目录: ${path_1.default.basename(finalPath)}`);
            exports.cacheProgress.set(songKey, { progress: 100, status: 'finished', total: stat.size, received: stat.size });
            expireProgress(songKey);
            return Promise.resolve();
        }
        console.log(`[文件缓存] 歌曲已存在于 ${result.folder}，跳过下载: ${result.filename}`);
        exports.cacheProgress.set(songKey, { progress: 100, status: 'exists' });
        expireProgress(songKey);
        return Promise.resolve();
    }
    if (signal?.aborted)
        return;
    // Q1：缓存未命中时先查 OpenList 是否已有该文件的 verified 备份，有则直接取回，
    // 避免回源平台重复下载并重新上传（保留平台来源字段，仅用 origin 标记回写管道）。
    // 该路径对「原生客户端 / Web / Subsonic」等走 lx-server 的请求统一生效——
    // 因为 OpenList 上传备份本身也是全局触发（见 downloadAndCacheImpl 的 fileCachedUploadListeners），
    // 故「优先使用 OpenList 取回」不限定 Subsonic。是否启用由 openlist 自身开关（enable + 用户备份配置）决定，
    // 由 openlist.playback.enable 总开关控制；Subsonic 的入口开关不影响 Web 下载器。
    if (username) {
        const targetFolder = isOnlyDownload ? 'music' : 'cache';
        const restoreResolver = globalThis.lx?.cacheRestoreResolver;
        protectCachePath(path_1.default.join(dir, baseName + '.mp3'));
        const restored = restoreResolver ? await restoreResolver(username, targetFolder, dir, baseName, quality || 'unknown', signal) : null;
        if (restored) {
            exports.cacheProgress.set(songKey, { progress: 100, status: 'finished', total: restored.size, received: restored.size });
            expireProgress(songKey);
            return Promise.resolve();
        }
    }
    if (signal?.aborted)
        return;
    // 立即同步占坑标记下载中，关闭“拿到 200 响应前”的并发竞态窗口；
    // 后续到达的相同 songKey 请求会被上面的守卫跳过，不再重复下载。
    exports.cacheProgress.set(songKey, { progress: 0, status: 'downloading', total: 0, received: 0, speed: 0, updatedAt: Date.now() });
    console.log(`[文件缓存] 开始下载歌曲: ${baseName}`);
    return new Promise((resolve, reject) => {
        let req;
        let fileStream;
        let settled = false;
        let redirectCount = 0;
        const MAX_REDIRECTS = 10;
        const safeUnlink = (stream, filePath) => {
            if (!filePath)
                return;
            try {
                if (stream && !stream.destroyed) {
                    stream.destroy();
                }
            }
            catch { }
            setTimeout(() => {
                try {
                    if (fs_1.default.existsSync(filePath)) {
                        fs_1.default.unlink(filePath, () => { });
                    }
                }
                catch { }
            }, 50);
        };
        const fail = (err) => {
            if (settled)
                return;
            const message = err.message || 'Download failed';
            exports.cacheProgress.set(songKey, { progress: 0, status: 'error', errorMsg: message });
            settle(() => reject(err));
        };
        const settle = (fn) => {
            if (settled)
                return;
            settled = true;
            if (signal)
                signal.removeEventListener('abort', abortHandler);
            fn();
        };
        const abortHandler = () => {
            if (req)
                req.destroy();
            safeUnlink(fileStream, tempPath);
            exports.cacheProgress.delete(songKey);
            settle(() => reject(new Error('Aborted')));
        };
        if (signal)
            signal.addEventListener('abort', abortHandler);
        // 递归下载，自动跟随 3xx 重定向（浏览器会自动跟随，但 http.get 不会）
        const downloadFrom = (currentUrl) => {
            if (signal?.aborted) {
                fail(new Error('Aborted'));
                return;
            }
            const protocol = currentUrl.startsWith('https') ? https_1.default : http_1.default;
            req = protocol.get(currentUrl, (res) => {
                const status = res.statusCode || 0;
                // 处理重定向：301/302/303/307/308
                if ([301, 302, 303, 307, 308].includes(status)) {
                    const location = res.headers['location'];
                    res.resume(); // 消费响应体，避免连接挂起
                    if (!location) {
                        safeUnlink(fileStream, tempPath);
                        fail(new Error(`Status: ${status} (missing Location header)`));
                        return;
                    }
                    if (redirectCount >= MAX_REDIRECTS) {
                        safeUnlink(fileStream, tempPath);
                        fail(new Error(`Too many redirects (${MAX_REDIRECTS})`));
                        return;
                    }
                    redirectCount++;
                    let nextUrl = '';
                    try {
                        nextUrl = new URL(location, currentUrl).toString();
                    }
                    catch {
                        try {
                            nextUrl = new URL(encodeURI(location), currentUrl).toString();
                        }
                        catch (err) {
                            safeUnlink(fileStream, tempPath);
                            fail(new Error(`Invalid redirect Location URL: ${location}`));
                            return;
                        }
                    }
                    console.log(`[文件缓存] 触发重定向 ${status} -> ${nextUrl} (${redirectCount}/${MAX_REDIRECTS})`);
                    downloadFrom(nextUrl);
                    return;
                }
                if (status !== 200) {
                    safeUnlink(fileStream, tempPath);
                    fail(new Error(`Status: ${status}`));
                    return;
                }
                exports.cacheProgress.set(songKey, { progress: 0, status: 'downloading', total: 0, received: 0, speed: 0, updatedAt: Date.now() });
                const total = parseInt(res.headers['content-length'] || '0', 10);
                let received = 0;
                let lastSpeedAt = Date.now();
                let lastSpeedBytes = 0;
                let currentSpeed = 0;
                const contentType = res.headers['content-type'] || '';
                let headerExt = '.mp3';
                if (contentType.includes('audio/flac'))
                    headerExt = '.flac';
                else if (contentType.includes('audio/ogg'))
                    headerExt = '.ogg';
                else if (contentType.includes('audio/x-m4a') || contentType.includes('audio/mp4'))
                    headerExt = '.m4a';
                else if (contentType.includes('audio/wav'))
                    headerExt = '.wav';
                fileStream = fs_1.default.createWriteStream(tempPath);
                let writeFinished = false;
                res.on('data', (chunk) => {
                    received += chunk.length;
                    const now = Date.now();
                    if (now - lastSpeedAt >= 1000) {
                        currentSpeed = Math.max(0, (received - lastSpeedBytes) / ((now - lastSpeedAt) / 1000));
                        lastSpeedAt = now;
                        lastSpeedBytes = received;
                    }
                    const progress = total > 0 ? Math.round((received / total) * 100) : 0;
                    exports.cacheProgress.set(songKey, { progress, status: 'downloading', total, received, speed: currentSpeed, updatedAt: now });
                });
                res.pipe(fileStream);
                fileStream.on('finish', () => { writeFinished = true; });
                fileStream.on('close', async () => {
                    if (settled)
                        return;
                    if (!writeFinished) {
                        safeUnlink(fileStream, tempPath);
                        fail(new Error('Download stream closed before write finished'));
                        return;
                    }
                    if (total > 0 && received < total) {
                        safeUnlink(fileStream, tempPath);
                        fail(new Error(`Download incomplete: ${received}/${total}`));
                        return;
                    }
                    exports.cacheProgress.set(songKey, { progress: 100, status: 'tagging', total, received, speed: 0, updatedAt: Date.now() });
                    let ext = headerExt;
                    if (fs_1.default.existsSync(tempPath)) {
                        try {
                            const { fileTypeFromFile } = await import('file-type');
                            const type = await fileTypeFromFile(tempPath);
                            if (type)
                                ext = `.${type.ext}`;
                        }
                        catch (e) { }
                    }
                    const inspection = inspectAudioFile(tempPath, quality);
                    ext = inspection.extension || ext;
                    const actualQuality = inspection.quality || quality || 'unknown';
                    // 试听片段 / 残缺音频防御检查：
                    // 如果期望时长 > 60s，但下载到的音频时长过短（如网易云等平台返回的 30s-45s 试听片段），拒绝写入缓存
                    const expectedDurationSec = (0, exports.parseDurationSeconds)(songInfo.interval || songInfo.meta?.interval);
                    const actualDurationSec = inspection.duration ? Math.round(inspection.duration / 1000) : 0;
                    if (expectedDurationSec > 60 && actualDurationSec > 0) {
                        const isTeaser = actualDurationSec < 60 ||
                            (actualDurationSec < expectedDurationSec * 0.5) ||
                            (actualDurationSec <= 90 && (expectedDurationSec - actualDurationSec) > 45);
                        if (isTeaser) {
                            console.warn(`[文件缓存] 检测到试听片段/音频残缺 (${actualDurationSec}s vs 预期 ${expectedDurationSec}s)，拒绝写入缓存: ${songInfo.name || (0, exports.getFileName)(songInfo, actualQuality, isOnlyDownload, username)}`);
                            safeUnlink(fileStream, tempPath);
                            fail(new Error(`试听片段 (${actualDurationSec}s / 预期 ${expectedDurationSec}s)，已拒绝写入缓存`));
                            return;
                        }
                    }
                    if (expectedDurationSec > 120 && actualDurationSec === 0) {
                        const stat = fs_1.default.existsSync(tempPath) ? fs_1.default.statSync(tempPath) : null;
                        if (stat && stat.size < 300 * 1024) {
                            console.warn(`[文件缓存] 检测到异常过小音频文件 (${stat.size} bytes vs 预期时长 ${expectedDurationSec}s)，拒绝写入缓存: ${songInfo.name || (0, exports.getFileName)(songInfo, actualQuality, isOnlyDownload, username)}`);
                            safeUnlink(fileStream, tempPath);
                            fail(new Error(`音频文件过小 (${stat.size} bytes / 预期 ${expectedDurationSec}s)，已拒绝写入缓存`));
                            return;
                        }
                    }
                    const finalBaseName = (0, exports.getFileName)(songInfo, actualQuality, isOnlyDownload, username);
                    const finalPath = path_1.default.join(dir, finalBaseName + ext);
                    protectCachePath(finalPath);
                    fs_1.default.rename(tempPath, finalPath, async (err) => {
                        if (err) {
                            safeUnlink(fileStream, tempPath);
                            fail(err);
                            return;
                        }
                        let imageBuffer;
                        let imageMime = 'image/jpeg';
                        try {
                            const imageUrl = songInfo.img || (songInfo.meta && songInfo.meta.picUrl);
                            if (imageUrl && imageUrl.startsWith('http') && !isPlaceholderCoverUrl(imageUrl)) {
                                const chunks = [];
                                const p = imageUrl.startsWith('https') ? https_1.default : http_1.default;
                                imageBuffer = await new Promise((resolveI, rejectI) => {
                                    const imgReq = p.get(imageUrl, ires => {
                                        if (ires.statusCode && ires.statusCode >= 400) {
                                            ires.resume();
                                            rejectI(new Error(`Cover status: ${ires.statusCode}`));
                                            return;
                                        }
                                        imageMime = String(ires.headers['content-type'] || 'image/jpeg').split(';')[0];
                                        ires.on('data', c => chunks.push(c));
                                        ires.on('end', () => resolveI(Buffer.concat(chunks)));
                                        ires.on('error', rejectI);
                                    });
                                    imgReq.on('error', rejectI);
                                    imgReq.setTimeout(10000, () => {
                                        imgReq.destroy(new Error('Cover download timeout'));
                                    });
                                });
                            }
                        }
                        catch (e) { }
                        const metadata = (0, exports.extractSongMetadata)(songInfo);
                        const id = metadata.id || String(songInfo.id || songInfo.songmid);
                        const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
                        const folderType = isOnlyDownload ? 'music' : 'cache';
                        exports.indexManager.update(normalizedUsername, {
                            id, songmid: id, name: metadata.name, singer: metadata.singer,
                            album: metadata.album, albumId: metadata.albumId, img: metadata.img,
                            interval: metadata.interval, source: metadata.source, requestedSource,
                            downloadSource, sourceName,
                            quality: actualQuality, filename: finalBaseName + ext,
                            folder: folderType, mtime: Date.now(), size: received,
                            ext: ext.replace('.', ''), hasCover: false, hasLyric: false,
                            audioContainer: inspection.audioContainer,
                            bitrate: inspection.bitrate,
                            sampleRate: inspection.sampleRate,
                            bitDepth: inspection.bitDepth,
                            nativeIds: (0, exports.extractNativeIds)(songInfo)
                        }, folderType);
                        let tagger;
                        let metadataWritable = false;
                        try {
                            tagger = new MusicTagger();
                            tagger.loadPath(finalPath);
                            tagger.title = metadata.name;
                            tagger.artist = metadata.singer;
                            tagger.album = metadata.album;
                            if (imageBuffer && imageBuffer.length > 0)
                                tagger.pictures = [new MetaPicture(imageMime, new Uint8Array(imageBuffer), 'Cover')];
                            tagger.save();
                            metadataWritable = true;
                        }
                        catch (e) {
                        }
                        finally {
                            try {
                                if (tagger)
                                    tagger.dispose();
                            }
                            catch (e) { }
                        }
                        const taggedStats = fs_1.default.statSync(finalPath);
                        let finalHasCover = readEmbeddedCoverState(finalPath);
                        if (!finalHasCover && imageBuffer?.length) {
                            finalHasCover = writeCoverCache(finalBaseName + ext, normalizedUsername, imageBuffer, imageMime, taggedStats);
                        }
                        const taggedItem = exports.indexManager.get(normalizedUsername, id, folderType, actualQuality);
                        if (taggedItem) {
                            taggedItem.coverType = readEmbeddedCoverState(finalPath)
                                ? 'embedded'
                                : finalHasCover
                                    ? 'cached'
                                    : hasUsableRemoteCover(metadata.img)
                                        ? 'remote'
                                        : 'none';
                            taggedItem.hasCover = taggedItem.coverType !== 'none';
                            taggedItem.audioContainer = inspection.audioContainer;
                            taggedItem.metadataWritable = metadataWritable;
                            taggedItem.metadataError = metadataWritable ? undefined : getMetadataUnsupportedMessage(taggedItem.audioContainer);
                            taggedItem.coverCheckedVersion = COVER_CHECK_VERSION;
                            taggedItem.coverCheckedMtime = taggedStats.mtimeMs;
                            taggedItem.coverCheckedSize = taggedStats.size;
                            taggedItem.mtime = taggedStats.mtimeMs;
                            taggedItem.size = taggedStats.size;
                            exports.indexManager.save(normalizedUsername, folderType);
                        }
                        await ensureCachedLyrics(songInfo, actualQuality, username, isOnlyDownload, finalPath, folderType, shouldCacheLyric, shouldEmbedLyric);
                        (0, exports.alignOrphanLyric)(username, id, actualQuality, folderType);
                        // [OpenList 备份] 音频落盘后，发中性事件由 openlist 模块订阅并判定是否上传
                        const lxU = globalThis.lx;
                        if (lxU?.fileCachedUploadListeners?.length) {
                            for (const fn of lxU.fileCachedUploadListeners) {
                                try {
                                    fn({ user: normalizedUsername, folderType, localPath: finalPath, meta: { source: metadata.source, songmid: id, quality: actualQuality, origin: 'platform' } });
                                }
                                catch (e) {
                                    console.warn('[fileCache] fileCachedUpload listener error:', e);
                                }
                            }
                        }
                        exports.cacheProgress.set(songKey, { progress: 100, status: 'finished', total: total || received, received, speed: 0, updatedAt: Date.now() });
                        expireProgress(songKey);
                        settle(() => { resolve(); void (0, exports.checkAndCleanupCache)(username); });
                    });
                });
                fileStream.on('error', (err) => { safeUnlink(fileStream, tempPath); fail(err); });
            });
            req.on('error', (err) => { safeUnlink(fileStream, tempPath); fail(err); });
            req.setTimeout(30000, () => {
                safeUnlink(fileStream, tempPath);
                req.destroy(new Error('Download request timeout'));
            });
        };
        downloadFrom(url);
    });
};
const normalizeCacheUsername = (username) => (username && username !== '_open' && username !== 'default' ? username : '_open');
const resolveMusicPath = (root, relativePath) => {
    const resolvedRoot = path_1.default.resolve(root);
    const resolvedPath = path_1.default.resolve(root, relativePath);
    if (resolvedPath !== resolvedRoot && !resolvedPath.startsWith(resolvedRoot + path_1.default.sep)) {
        throw new Error('Invalid music file path');
    }
    return resolvedPath;
};
const getAvailableRemasterTarget = (root, subPath, preferredBaseName, extension, oldAudioPath, oldLyricPath, needsLyric) => {
    for (let index = 0; index < 10000; index++) {
        const suffix = index === 0 ? '' : ` (${index + 1})`;
        const baseName = preferredBaseName.substring(0, Math.max(1, 200 - suffix.length)) + suffix;
        const audioFilename = path_1.default.join(subPath, baseName + extension).replace(/\\/g, '/').replace(/^\.\//, '');
        const lyricFilename = path_1.default.join(subPath, baseName + '.lrc').replace(/\\/g, '/').replace(/^\.\//, '');
        const audioPath = resolveMusicPath(root, audioFilename);
        const lyricPath = resolveMusicPath(root, lyricFilename);
        const audioConflict = audioPath !== oldAudioPath && fs_1.default.existsSync(audioPath);
        const lyricConflict = needsLyric && lyricPath !== oldLyricPath && fs_1.default.existsSync(lyricPath);
        if (!audioConflict && !lyricConflict) {
            return { audioFilename, lyricFilename, audioPath, lyricPath };
        }
    }
    throw new Error('无法生成不冲突的目标文件名');
};
const getDownloadedMusicItems = async (username) => {
    const normalizedUsername = normalizeCacheUsername(username);
    await (0, exports.syncCacheIndex)(normalizedUsername, ['music']);
    return exports.indexManager.getAll(normalizedUsername, 'music').map(item => ({ ...item }));
};
exports.getDownloadedMusicItems = getDownloadedMusicItems;
const replaceDownloadedMusicItem = async (username, originalItem, songInfo, url, quality, signal) => {
    const normalizedUsername = normalizeCacheUsername(username);
    const root = (0, exports.getCacheDir)(normalizedUsername, true);
    const currentItem = exports.indexManager.get(normalizedUsername, originalItem.id, 'music', originalItem.quality, true);
    if (!currentItem || currentItem.filename !== originalItem.filename) {
        throw new Error('原文件已发生变化或已不存在');
    }
    if (quality === currentItem.quality)
        throw new Error('实际音质与原音质相同，无需替换');
    const oldAudioPath = resolveMusicPath(root, currentItem.filename);
    if (!fs_1.default.existsSync(oldAudioPath))
        throw new Error('原文件已不存在');
    const oldAudioSize = fs_1.default.statSync(oldAudioPath).size;
    const stageUsername = remasterStaging_1.remasterStaging.create(normalizedUsername, (0, exports.getUserNamingPattern)(normalizedUsername));
    const backupSuffix = `.remaster-${crypto_1.default.randomBytes(6).toString('hex')}.bak`;
    const oldAudioBackup = oldAudioPath + backupSuffix;
    let oldLyricPath = '';
    let oldLyricBackup = '';
    let targetAudioPath = '';
    let targetLyricPath = '';
    let replacementItem = null;
    let backedUpOldAudio = false;
    let backedUpOldLyric = false;
    let installedNewAudio = false;
    let installedNewLyric = false;
    let updatedNewIndex = false;
    let removedOldIndex = false;
    try {
        const stageRoot = (0, exports.getCacheDir)(stageUsername, true);
        await (0, exports.downloadAndCache)(songInfo, url, quality, stageUsername, signal, true, true, true);
        if (signal?.aborted)
            throw new Error('Aborted');
        const stagedItems = exports.indexManager.getAll(stageUsername, 'music');
        const targetId = (0, exports.normalizeSongId)(songInfo);
        const downloadedItem = stagedItems.find(item => item.id === targetId) || stagedItems[0];
        if (!downloadedItem)
            throw new Error('新音质文件未写入暂存索引');
        const sourceAudioPath = resolveMusicPath(stageRoot, downloadedItem.filename);
        const sourceStats = fs_1.default.existsSync(sourceAudioPath) ? fs_1.default.statSync(sourceAudioPath) : null;
        if (!sourceStats?.isFile() || sourceStats.size <= 0)
            throw new Error('新音质文件无效或为空');
        if (sourceStats.size < oldAudioSize) {
            throw new Error(`新文件（${sourceStats.size} 字节）小于原文件（${oldAudioSize} 字节），音源可能返回了低质量文件，已拒绝替换`);
        }
        const stagedHasCover = readEmbeddedCoverState(sourceAudioPath);
        const originalCover = stagedHasCover
            ? null
            : ((await (0, exports.getCacheCover)(downloadedItem.filename, stageUsername)) || (await (0, exports.getCacheCover)(currentItem.filename, normalizedUsername)));
        oldLyricPath = currentItem.lyricFilename ? resolveMusicPath(root, currentItem.lyricFilename) : '';
        oldLyricBackup = oldLyricPath ? oldLyricPath + backupSuffix : '';
        const sourceLyricPath = downloadedItem.lyricFilename
            ? resolveMusicPath(stageRoot, downloadedItem.lyricFilename)
            : '';
        const targetSubPath = currentItem.subPath || '';
        const downloadedExtension = path_1.default.extname(downloadedItem.filename) || `.${downloadedItem.ext || 'mp3'}`;
        const preferredBaseName = (0, exports.getFileName)(songInfo, quality, true, normalizedUsername);
        const target = getAvailableRemasterTarget(root, targetSubPath, preferredBaseName, downloadedExtension, oldAudioPath, oldLyricPath, !!((sourceLyricPath && fs_1.default.existsSync(sourceLyricPath)) || (oldLyricPath && fs_1.default.existsSync(oldLyricPath))));
        const targetFilename = target.audioFilename;
        const targetLyricFilename = target.lyricFilename;
        targetAudioPath = target.audioPath;
        targetLyricPath = target.lyricPath;
        fs_1.default.renameSync(oldAudioPath, oldAudioBackup);
        backedUpOldAudio = true;
        if (oldLyricPath && fs_1.default.existsSync(oldLyricPath)) {
            fs_1.default.renameSync(oldLyricPath, oldLyricBackup);
            backedUpOldLyric = true;
        }
        fs_1.default.mkdirSync(path_1.default.dirname(targetAudioPath), { recursive: true });
        safeRenameSync(sourceAudioPath, targetAudioPath);
        installedNewAudio = true;
        let finalHasCover = readEmbeddedCoverState(targetAudioPath);
        if (!finalHasCover && originalCover?.data?.length) {
            let tagger;
            try {
                tagger = new MusicTagger();
                tagger.loadPath(targetAudioPath);
                tagger.pictures = [
                    new MetaPicture(originalCover.mime || 'image/jpeg', new Uint8Array(originalCover.data), 'Cover'),
                ];
                tagger.save();
            }
            catch (e) {
                console.warn(`[文件缓存] 无法嵌入原封面 (${targetFilename})，转存为外置封面缓存`);
            }
            finally {
                try {
                    if (tagger)
                        tagger.dispose();
                }
                catch (e) { }
            }
            finalHasCover = readEmbeddedCoverState(targetAudioPath);
        }
        let finalLyricFilename;
        if (sourceLyricPath && fs_1.default.existsSync(sourceLyricPath)) {
            fs_1.default.mkdirSync(path_1.default.dirname(targetLyricPath), { recursive: true });
            if (sourceLyricPath !== targetLyricPath) {
                safeRenameSync(sourceLyricPath, targetLyricPath);
                installedNewLyric = true;
            }
            finalLyricFilename = targetLyricFilename;
        }
        else if (backedUpOldLyric && fs_1.default.existsSync(oldLyricBackup)) {
            fs_1.default.mkdirSync(path_1.default.dirname(targetLyricPath), { recursive: true });
            fs_1.default.copyFileSync(oldLyricBackup, targetLyricPath);
            installedNewLyric = true;
            finalLyricFilename = targetLyricFilename;
        }
        const finalStats = fs_1.default.statSync(targetAudioPath);
        if (!finalHasCover && originalCover?.data?.length) {
            finalHasCover = writeCoverCache(targetFilename, normalizedUsername, originalCover.data, originalCover.mime || 'image/jpeg', finalStats);
        }
        replacementItem = {
            ...downloadedItem,
            id: currentItem.id,
            songmid: currentItem.songmid || currentItem.id,
            source: currentItem.source,
            filename: targetFilename,
            folder: 'music',
            subPath: targetSubPath,
            lyricFilename: finalLyricFilename,
            hasLyric: !!finalLyricFilename,
            hasCover: finalHasCover,
            coverType: readEmbeddedCoverState(targetAudioPath) ? 'embedded' : finalHasCover ? 'cached' : hasUsableRemoteCover(downloadedItem.img) ? 'remote' : 'none',
            coverCheckedVersion: COVER_CHECK_VERSION,
            coverCheckedMtime: finalStats.mtimeMs,
            coverCheckedSize: finalStats.size,
            mtime: finalStats.mtimeMs,
            size: finalStats.size,
        };
        replacementItem.hasCover = replacementItem.coverType !== 'none';
        exports.indexManager.update(normalizedUsername, replacementItem, 'music');
        updatedNewIndex = true;
        exports.indexManager.remove(normalizedUsername, currentItem.id, 'music', currentItem.quality);
        removedOldIndex = true;
        try {
            if (backedUpOldAudio && fs_1.default.existsSync(oldAudioBackup))
                fs_1.default.unlinkSync(oldAudioBackup);
        }
        catch (cleanupError) {
            console.warn('[文件缓存] 清理重制音频备份失败:', cleanupError);
        }
        try {
            if (backedUpOldLyric && fs_1.default.existsSync(oldLyricBackup))
                fs_1.default.unlinkSync(oldLyricBackup);
        }
        catch (cleanupError) {
            console.warn('[文件缓存] 清理重制歌词备份失败:', cleanupError);
        }
        return { ...replacementItem };
    }
    catch (err) {
        try {
            if (updatedNewIndex && replacementItem) {
                exports.indexManager.remove(normalizedUsername, replacementItem.id, 'music', replacementItem.quality);
            }
            if (installedNewLyric && targetLyricPath && fs_1.default.existsSync(targetLyricPath))
                fs_1.default.unlinkSync(targetLyricPath);
            if (installedNewAudio && targetAudioPath && fs_1.default.existsSync(targetAudioPath))
                fs_1.default.unlinkSync(targetAudioPath);
            if (backedUpOldAudio && fs_1.default.existsSync(oldAudioBackup) && !fs_1.default.existsSync(oldAudioPath)) {
                fs_1.default.renameSync(oldAudioBackup, oldAudioPath);
            }
            if (backedUpOldLyric && fs_1.default.existsSync(oldLyricBackup) && !fs_1.default.existsSync(oldLyricPath)) {
                fs_1.default.renameSync(oldLyricBackup, oldLyricPath);
            }
            if (removedOldIndex || updatedNewIndex) {
                exports.indexManager.update(normalizedUsername, currentItem, 'music');
            }
        }
        catch (rollbackError) {
            console.error('[文件缓存] 回滚重制替换操作失败:', rollbackError);
        }
        throw err;
    }
    finally {
        exports.indexManager.discard(stageUsername, 'music');
        exports.indexManager.discard(stageUsername, 'cache');
        try {
            remasterStaging_1.remasterStaging.release(stageUsername);
        }
        catch (cleanupError) {
            console.warn('[文件缓存] 清理重制暂存目录失败:', cleanupError);
        }
    }
};
exports.replaceDownloadedMusicItem = replaceDownloadedMusicItem;
const stopUserTasks = (username, songKey) => {
    const tasks = exports.activeTasks.get(username);
    if (!tasks)
        return;
    if (songKey) {
        const idx = tasks.findIndex(t => t.songKey === songKey);
        if (idx !== -1) {
            tasks[idx].controller.abort();
            tasks.splice(idx, 1);
        }
    }
    else {
        tasks.forEach(t => t.controller.abort());
        exports.activeTasks.delete(username);
    }
};
exports.stopUserTasks = stopUserTasks;
// [新增] 根据文件名从索引中查找对应条目（跨 cache/music 两个目录）
const getIndexItemByFilename = (filename, username) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    for (const folder of ['cache', 'music']) {
        const items = exports.indexManager.getAll(normalizedUsername, folder);
        const found = items.find((i) => i.filename === filename);
        if (found)
            return { ...found, folder };
    }
    return null;
};
exports.getIndexItemByFilename = getIndexItemByFilename;
// [新增] 暴露 lyricFetcher 引用，供外部接口（如 embedLyric）使用
const getLyricFetcher = () => _lyricFetcher;
exports.getLyricFetcher = getLyricFetcher;
// [新增] 更新索引中指定文件的 hasEmbedLyric 状态（由 embedLyric 接口成功写入后调用）
const setIndexEmbedLyric = (filename, username, value, metadata) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    for (const folder of ['cache', 'music']) {
        const items = exports.indexManager.getAll(normalizedUsername, folder);
        const found = items.find((i) => i.filename === filename);
        if (found) {
            found.hasEmbedLyric = value;
            if (metadata)
                Object.assign(found, metadata);
            exports.indexManager.save(normalizedUsername, folder);
            return true;
        }
    }
    return false;
};
exports.setIndexEmbedLyric = setIndexEmbedLyric;
const serveCacheFile = (req, res, filename, username, folder) => {
    const owner = username && username !== 'default' ? username : '_open';
    const location = (0, exports.getUserCacheLocation)(owner);
    for (const loc of [location, location === exports.CACHE_ROOTS.DATA ? exports.CACHE_ROOTS.ROOT : exports.CACHE_ROOTS.DATA]) {
        for (const target of folder ? [folder] : ['cache', 'music']) {
            const dir = (0, exports.getCacheDir)(owner, target === 'music', loc);
            let filenamePath;
            try {
                filenamePath = (0, security_1.resolveContainedPath)(dir, filename);
            }
            catch {
                res.writeHead(403);
                res.end('Forbidden');
                return;
            }
            if (!fs_1.default.existsSync(filenamePath))
                continue;
            const mime = { '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.wav': 'audio/wav' };
            (0, serveFile_1.serveFile)(req, res, filenamePath, mime[path_1.default.extname(filenamePath).toLowerCase()] || 'application/octet-stream');
            return;
        }
    }
    res.writeHead(404);
    res.end('Not Found');
};
exports.serveCacheFile = serveCacheFile;
const getCacheStats = async (username) => {
    const roots = ['cache', 'music'];
    const result = { cache: { totalSize: 0, fileCount: 0 }, music: { totalSize: 0, fileCount: 0 }, totalSize: 0, fileCount: 0 };
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    for (const folder of roots) {
        const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
        if (!fs_1.default.existsSync(dir))
            continue;
        for (const file of await (0, cacheCleanup_1.collectCacheMediaAsync)(dir)) {
            result[folder].totalSize += file.size;
            result.totalSize += file.size;
            if (path_1.default.extname(file.path).toLowerCase() !== '.lrc') {
                result[folder].fileCount++;
                result.fileCount++;
            }
        }
    }
    return result;
};
exports.getCacheStats = getCacheStats;
const clearAllCache = (username) => {
    const roots = ['cache', 'music'];
    let deletedCount = 0;
    let freedSize = 0;
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    for (const folder of roots) {
        const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
        if (!fs_1.default.existsSync(dir))
            continue;
        const files = fs_1.default.readdirSync(dir);
        for (const file of files) {
            try {
                const stats = fs_1.default.statSync(path_1.default.join(dir, file));
                const fp = path_1.default.join(dir, file);
                fs_1.default.unlinkSync(fp);
                globalThis.lx?.softDeleteLocalFileByPath?.(fp);
                deletedCount++;
                freedSize += stats.size;
            }
            catch (e) { }
        }
        exports.indexManager.load(normalizedUsername, folder).clear();
        exports.indexManager.save(normalizedUsername, folder);
    }
    return { deletedCount, freedSize };
};
exports.clearAllCache = clearAllCache;
/**
 * 扫描磁盘上存在、但没有被任何索引条目引用的 .lrc（音质未定时写下的兜底名、改名残留等）
 */
const listOrphanLyrics = (username) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const orphans = [];
    for (const folder of ['cache', 'music']) {
        const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
        if (!fs_1.default.existsSync(dir))
            continue;
        const referenced = new Set(exports.indexManager.getAll(normalizedUsername, folder).map(i => i.lyricFilename).filter(Boolean));
        for (const relative of collectLyricFiles(dir, dir)) {
            if (referenced.has(relative))
                continue;
            const fullPath = resolveCacheRelativePath(dir, relative);
            if (!fullPath || !fs_1.default.existsSync(fullPath))
                continue;
            const stats = fs_1.default.statSync(fullPath);
            orphans.push({ filename: relative, folder, size: stats.size, mtime: stats.mtimeMs });
        }
    }
    return orphans;
};
exports.listOrphanLyrics = listOrphanLyrics;
const deleteOrphanLyrics = (items, username) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    let deletedCount = 0;
    let freedSize = 0;
    const failures = [];
    for (const item of items) {
        const filename = item.filename;
        try {
            if (!filename || typeof filename !== 'string')
                throw new Error('Invalid filename');
            if (!filename.toLowerCase().endsWith('.lrc'))
                throw new Error('只允许删除 .lrc 文件');
            const folders = item.folder ? [item.folder] : ['cache', 'music'];
            let removed = false;
            for (const folder of folders) {
                const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
                const fullPath = resolveCacheRelativePath(dir, filename);
                if (!fullPath || !fs_1.default.existsSync(fullPath))
                    continue;
                const referenced = exports.indexManager.getAll(normalizedUsername, folder).some(i => i.lyricFilename === filename);
                if (referenced)
                    throw new Error(`${filename} 仍被索引引用，请先用缓存列表删除`);
                const size = fs_1.default.statSync(fullPath).size;
                fs_1.default.unlinkSync(fullPath);
                (0, exports.cleanEmptyParentDirs)(fullPath, dir);
                freedSize += size;
                removed = true;
            }
            if (!removed)
                throw new Error('File not found');
            deletedCount++;
            console.log(`[文件缓存] 已删除未引用歌词: ${filename}`);
        }
        catch (e) {
            failures.push({ filename, message: e?.message || 'Delete failed' });
        }
    }
    return { deletedCount, freedSize, failures };
};
exports.deleteOrphanLyrics = deleteOrphanLyrics;
const clearLyricCache = (username) => {
    const roots = ['cache', 'music'];
    let deletedCount = 0;
    let freedSize = 0;
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    for (const folder of roots) {
        const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
        if (!fs_1.default.existsSync(dir))
            continue;
        const files = fs_1.default.readdirSync(dir);
        for (const file of files) {
            if (file.endsWith('.lrc')) {
                try {
                    const stats = fs_1.default.statSync(path_1.default.join(dir, file));
                    fs_1.default.unlinkSync(path_1.default.join(dir, file));
                    deletedCount++;
                    freedSize += stats.size;
                }
                catch (e) { }
            }
        }
        const items = exports.indexManager.getAll(normalizedUsername, folder);
        items.forEach(item => { if (item.hasLyric) {
            item.hasLyric = false;
            item.lyricFilename = undefined;
        } });
        exports.indexManager.save(normalizedUsername, folder);
    }
    return { deletedCount, freedSize };
};
exports.clearLyricCache = clearLyricCache;
/**
 * 清理过期的 .tmp 临时下载文件
 * @param username 用户名（可选）
 * @param maxAgeMs 最大存活时间（默认 10 分钟）
 */
const cleanupStaleTempFiles = async (username, maxAgeMs = 10 * 60 * 1000) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const roots = ['cache', 'music'];
    const now = Date.now();
    let cleanedCount = 0;
    for (const folder of roots) {
        const dir = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
        if (!fs_1.default.existsSync(dir))
            continue;
        try {
            const scanAndClean = (currentDir) => {
                if (!fs_1.default.existsSync(currentDir))
                    return;
                const entries = fs_1.default.readdirSync(currentDir, { withFileTypes: true });
                for (const entry of entries) {
                    const fullPath = path_1.default.join(currentDir, entry.name);
                    if (entry.isDirectory()) {
                        scanAndClean(fullPath);
                    }
                    else if (entry.isFile() && entry.name.endsWith('.tmp')) {
                        try {
                            const stat = fs_1.default.statSync(fullPath);
                            if (now - stat.mtimeMs > maxAgeMs) {
                                fs_1.default.unlinkSync(fullPath);
                                cleanedCount++;
                            }
                        }
                        catch { }
                    }
                }
            };
            scanAndClean(dir);
        }
        catch (e) {
            console.warn(`[文件缓存] 清理临时文件失败 (${dir}):`, e);
        }
    }
    if (cleanedCount > 0) {
        console.log(`[文件缓存] [${normalizedUsername}] 已清理 ${cleanedCount} 个遗留 .tmp 临时文件`);
    }
    return cleanedCount;
};
exports.cleanupStaleTempFiles = cleanupStaleTempFiles;
const cacheCleanupJobs = new Map();
const cleanupUserCache = (username, location, expire) => {
    const directory = (0, exports.getCacheDir)(username, false, location);
    const key = path_1.default.resolve(directory);
    const pending = cacheCleanupJobs.get(key);
    if (pending) {
        pending.expire ||= expire;
        return pending.promise;
    }
    const state = { expire, promise: Promise.resolve() };
    state.promise = Promise.resolve().then(async () => {
        do {
            const runExpiration = state.expire;
            state.expire = false;
            await runUserCacheCleanup(username, location, directory, runExpiration);
        } while (state.expire);
    }).finally(() => { cacheCleanupJobs.delete(key); });
    cacheCleanupJobs.set(key, state);
    return state.promise;
};
const runUserCacheCleanup = async (username, location, directory, expire) => {
    if (global.lx?.restoreMaintenance)
        return;
    const config = global.lx.config;
    const limit = Number(config['user.cacheSizeLimit']);
    const days = Number(config['cache.maxAgeDays'] ?? 14);
    const limitBytes = config['user.enableCacheSizeLimit'] && Number.isFinite(limit) && limit > 0 ? limit * 1024 * 1024 : undefined;
    const retentionMs = expire && Number.isFinite(days) && days > 0 ? days * 86400000 : undefined;
    if (limitBytes === undefined && retentionMs === undefined)
        return;
    const lx = globalThis.lx;
    const getProtectedPaths = () => {
        const activePaths = lx.getActiveBackupLocalPaths?.() || new Set();
        return new Set(Array.from(activePaths, file => path_1.default.resolve(file)));
    };
    const deleted = new Set();
    try {
        const result = await (0, cacheCleanup_1.cleanupCacheDirectory)(directory, {
            limitBytes, retentionMs, protectedPaths: getProtectedPaths(), refreshProtectedPaths: getProtectedPaths,
            isProtected: file => cacheUsageGuard.protects(file),
            shouldStop: () => !!global.lx?.restoreMaintenance,
            onDeleted(file) {
                deleted.add(path_1.default.relative(directory, file).replace(/\\/g, '/'));
                try {
                    lx.softDeleteLocalFileByPath?.(file);
                }
                catch (error) {
                    console.error('[cache] backup deletion notification failed:', error);
                }
            },
        });
        if (result.deletedCount)
            console.log(`[cache] ${location}/${username}: removed ${result.deletedCount} cache files`);
    }
    finally {
        // Process the shared, current index once, including entries added during asynchronous traversal.
        if (deleted.size) {
            const index = exports.indexManager.load(username, 'cache', location);
            let changed = false;
            for (const [key, item] of index) {
                if (deleted.has(item.filename) && !fs_1.default.existsSync(path_1.default.join(directory, item.filename))) {
                    index.delete(key);
                    changed = true;
                }
                else if (item.lyricFilename && deleted.has(item.lyricFilename) && !fs_1.default.existsSync(path_1.default.join(directory, item.lyricFilename))) {
                    item.lyricFilename = undefined;
                    item.hasLyric = false;
                    changed = true;
                }
            }
            if (changed)
                exports.indexManager.save(username, 'cache', location);
        }
    }
};
const checkAndCleanupCache = async (username) => {
    if ((0, remasterStaging_1.isRemasterStage)(username))
        return;
    const normalized = username && username !== 'default' ? username : '_open';
    try {
        await cleanupUserCache(normalized, (0, exports.getUserCacheLocation)(normalized), false);
    }
    catch (error) {
        console.error('[文件缓存] 空间清理失败:', error);
    }
};
exports.checkAndCleanupCache = checkAndCleanupCache;
// Sweep both locations and inactive users. Each user/location has an independent quota.
const cleanupAllCaches = async () => {
    const seen = new Set();
    for (const location of [exports.CACHE_ROOTS.ROOT, exports.CACHE_ROOTS.DATA]) {
        const root = path_1.default.resolve(location === exports.CACHE_ROOTS.DATA ? global.lx.dataPath : process.cwd(), 'cache');
        if (seen.has(root))
            continue;
        seen.add(root);
        try {
            if (!fs_1.default.existsSync(root) || fs_1.default.lstatSync(root).isSymbolicLink())
                continue;
            for (const entry of fs_1.default.readdirSync(root, { withFileTypes: true })) {
                if (!entry.isDirectory() || entry.name === 'default')
                    continue;
                try {
                    await cleanupUserCache(entry.name, location, true);
                }
                catch (error) {
                    console.error('[文件缓存] 自动清理失败:', error);
                }
            }
        }
        catch (error) {
            console.error('[文件缓存] 扫描缓存目录失败:', error);
        }
    }
};
exports.cleanupAllCaches = cleanupAllCaches;
// 启动 5 秒后自动扫描并清理系统遗留的过期 .tmp 文件
setTimeout(() => {
    try {
        void (0, exports.cleanupStaleTempFiles)();
    }
    catch { }
}, 5000);
/**
 * Switch files between 'cache' and 'music' folders
 */
const switchFolder = async (filenames, username) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    let successCount = 0;
    let failCount = 0;
    const cacheIndex = exports.indexManager.load(normalizedUsername, 'cache');
    const musicIndex = exports.indexManager.load(normalizedUsername, 'music');
    const cacheDir = (0, exports.getCacheDir)(normalizedUsername, false);
    const musicDir = (0, exports.getCacheDir)(normalizedUsername, true);
    for (const filename of filenames) {
        let sourceFolder = null;
        let item = null;
        let inMusic = undefined;
        // Find which folder it belongs to
        const inCache = Array.from(cacheIndex.values()).find(i => i.filename === filename);
        if (inCache) {
            sourceFolder = 'cache';
            item = inCache;
        }
        else {
            inMusic = Array.from(musicIndex.values()).find(i => i.filename === filename);
            if (inMusic) {
                sourceFolder = 'music';
                item = inMusic;
            }
        }
        if (!sourceFolder || !item) {
            console.log(`[文件缓存][调试] 目录切换: 索引中未找到文件`, { filename, inCache: !!inCache, inMusic: !!inMusic });
            failCount++;
            continue;
        }
        const targetFolder = sourceFolder === 'cache' ? 'music' : 'cache';
        // [Constraint] Cannot move from music subfolder to cache
        if (sourceFolder === 'music' && item.subPath && item.subPath !== '') {
            console.log(`[文件缓存] 移动已被拦截: ${filename} 位于分类子目录中，不支持直接移入缓存目录`);
            failCount++;
            continue;
        }
        const sourceDir = sourceFolder === 'music' ? musicDir : cacheDir;
        const targetDir = targetFolder === 'music' ? musicDir : cacheDir;
        const sourcePath = path_1.default.join(sourceDir, filename);
        const targetPath = path_1.default.join(targetDir, filename);
        try {
            console.log(`[文件缓存][调试] 开始切换目录`, { filename, sourceFolder, targetFolder, sourcePath, targetPath });
            const srcExists = fs_1.default.existsSync(sourcePath);
            const tgtExists = fs_1.default.existsSync(targetPath);
            console.log(`[文件缓存][调试] 文件存在性校验`, { filename, srcExists, tgtExists });
            if (srcExists) {
                // Ensure target directory exists (including any nested subfolders)
                const targetPathDir = path_1.default.dirname(targetPath);
                if (!fs_1.default.existsSync(targetPathDir))
                    fs_1.default.mkdirSync(targetPathDir, { recursive: true });
                // Check collision in target folder
                if (fs_1.default.existsSync(targetPath)) {
                    console.log(`[文件缓存] 移动冲突: ${filename} 已存在于 ${targetFolder}，跳过`);
                    failCount++;
                    continue;
                }
                // Move audio file
                try {
                    safeRenameSync(sourcePath, targetPath);
                    console.log(`[文件缓存][调试] 音频文件已移动`, { filename, sourcePath, targetPath });
                }
                catch (moveErr) {
                    const errMsg = moveErr instanceof Error ? moveErr.stack : String(moveErr);
                    console.error(`[文件缓存][错误] 移动音频文件失败 (${filename}):`, errMsg);
                    failCount++;
                    continue;
                }
                // Move lyric file if exists
                if (item.lyricFilename) {
                    const sourceLrcPath = path_1.default.join(sourceDir, item.lyricFilename);
                    const targetLrcPath = path_1.default.join(targetDir, item.lyricFilename);
                    const targetLrcDir = path_1.default.dirname(targetLrcPath);
                    if (fs_1.default.existsSync(sourceLrcPath)) {
                        if (!fs_1.default.existsSync(targetLrcDir))
                            fs_1.default.mkdirSync(targetLrcDir, { recursive: true });
                        if (fs_1.default.existsSync(targetLrcPath))
                            fs_1.default.unlinkSync(targetLrcPath);
                        try {
                            safeRenameSync(sourceLrcPath, targetLrcPath);
                            console.log(`[文件缓存][调试] 歌词文件已移动`, { filename, sourceLrcPath, targetLrcPath });
                        }
                        catch (lrErr) {
                            const errMsg = lrErr instanceof Error ? lrErr.stack : String(lrErr);
                            console.error(`[文件缓存][错误] 移动歌词文件失败 (${filename}):`, errMsg);
                        }
                    }
                    else {
                        console.log(`[文件缓存][调试] 未找到关联歌词文件`, { filename, sourceLrcPath });
                    }
                }
                // Update Index
                const removed = exports.indexManager.remove(normalizedUsername, item.id, sourceFolder, item.quality);
                console.log(`[文件缓存][调试] 索引移除结果`, { filename, removed });
                item.folder = targetFolder;
                exports.indexManager.update(normalizedUsername, item, targetFolder);
                // 清理源位置可能变空的歌单/分类目录
                (0, exports.cleanEmptyParentDirs)(sourcePath, sourceDir);
                successCount++;
            }
            else {
                console.log(`[文件缓存][调试] 源文件不存在`, { filename, sourcePath });
                failCount++;
            }
        }
        catch (e) {
            const errMsg = e instanceof Error ? e.stack : String(e);
            console.error(`[文件缓存] 移动文件失败 (${filename}):`, errMsg);
            failCount++;
        }
    }
    return { successCount, failCount };
};
exports.switchFolder = switchFolder;
const switchBaseLocation = async (filenames, username) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    let successCount = 0;
    let failCount = 0;
    const sourceLoc = (0, exports.getUserCacheLocation)(normalizedUsername);
    const targetLoc = sourceLoc === exports.CACHE_ROOTS.DATA ? exports.CACHE_ROOTS.ROOT : exports.CACHE_ROOTS.DATA;
    const folders = ['cache', 'music'];
    // Helper to get dir for a specific location
    const getLocalDir = (folder, loc) => {
        const folderName = folder === 'music' ? 'music' : 'cache';
        const base = loc === exports.CACHE_ROOTS.DATA ? global.lx.dataPath : process.cwd();
        const userDir = (username && username !== '_open' && username !== 'default') ? username : '_open';
        return path_1.default.join(base, folderName, userDir);
    };
    for (const filename of filenames) {
        let sourceFolder = null;
        let item = null;
        // Find folder in SOURCE location
        for (const folder of folders) {
            const items = exports.indexManager.getAll(normalizedUsername, folder, sourceLoc);
            const found = items.find(i => i.filename === filename);
            if (found) {
                sourceFolder = folder;
                item = found;
                break;
            }
        }
        if (!sourceFolder || !item) {
            failCount++;
            continue;
        }
        const sourceDir = getLocalDir(sourceFolder, sourceLoc);
        const targetDir = getLocalDir(sourceFolder, targetLoc);
        const sourcePath = path_1.default.join(sourceDir, filename);
        const targetPath = path_1.default.join(targetDir, filename);
        try {
            if (fs_1.default.existsSync(sourcePath)) {
                const targetPathDir = path_1.default.dirname(targetPath);
                if (!fs_1.default.existsSync(targetPathDir))
                    fs_1.default.mkdirSync(targetPathDir, { recursive: true });
                // Check collision in target location
                if (fs_1.default.existsSync(targetPath)) {
                    console.log(`[文件缓存] 根路径迁移冲突: ${filename} 已存在于目标位置 ${targetLoc}，跳过`);
                    failCount++;
                    continue;
                }
                // Move audio file
                safeRenameSync(sourcePath, targetPath);
                // Move lyrics
                if (item.lyricFilename) {
                    const sourceLrcPath = path_1.default.join(sourceDir, item.lyricFilename);
                    const targetLrcPath = path_1.default.join(targetDir, item.lyricFilename);
                    const targetLrcDir = path_1.default.dirname(targetLrcPath);
                    if (fs_1.default.existsSync(sourceLrcPath)) {
                        if (!fs_1.default.existsSync(targetLrcDir))
                            fs_1.default.mkdirSync(targetLrcDir, { recursive: true });
                        if (fs_1.default.existsSync(targetLrcPath))
                            fs_1.default.unlinkSync(targetLrcPath);
                        safeRenameSync(sourceLrcPath, targetLrcPath);
                    }
                }
                // Update Indices
                exports.indexManager.remove(normalizedUsername, item.id, sourceFolder, item.quality, sourceLoc);
                // item is now in the other location's index
                exports.indexManager.update(normalizedUsername, item, sourceFolder, targetLoc);
                // 清理源位置可能变空的歌单/分类目录
                (0, exports.cleanEmptyParentDirs)(sourcePath, sourceDir);
                successCount++;
            }
            else {
                failCount++;
            }
        }
        catch (e) {
            console.error(`[文件缓存] 迁移文件失败 (${filename} 从 ${sourceLoc} 到 ${targetLoc}):`, e);
            failCount++;
        }
    }
    return { successCount, failCount, targetLoc };
};
exports.switchBaseLocation = switchBaseLocation;
/**
 * [New] Get all subdirectories in the music/cache folders
 */
const getSubDirectories = (username, folder) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const root = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
    if (!fs_1.default.existsSync(root))
        return [];
    const dirs = new Set();
    // 1. Get from index
    const items = exports.indexManager.getAll(normalizedUsername, folder);
    items.forEach(item => { if (item.subPath)
        dirs.add(item.subPath); });
    // 2. Scan physical tree (to include empty folders)
    const scanDirs = (dirPath, base) => {
        if (!fs_1.default.existsSync(dirPath))
            return;
        const entries = fs_1.default.readdirSync(dirPath, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isDirectory()) {
                const fullPath = path_1.default.join(dirPath, entry.name);
                dirs.add(path_1.default.relative(base, fullPath).replace(/\\/g, '/'));
                scanDirs(fullPath, base);
            }
        }
    };
    scanDirs(root, root);
    return Array.from(dirs).sort();
};
exports.getSubDirectories = getSubDirectories;
/**
 * [New] Create a subdirectory
 */
const createSubDirectory = (username, folder, subPath) => {
    const root = (0, exports.getCacheDir)(username, folder === 'music');
    const target = path_1.default.join(root, subPath);
    if (!fs_1.default.existsSync(target)) {
        fs_1.default.mkdirSync(target, { recursive: true });
        return true;
    }
    return false;
};
exports.createSubDirectory = createSubDirectory;
/**
 * [New] Categorize multiple files into a subdirectory
 */
const categorizeFiles = async (filenames, targetSubPath, username) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const folder = 'music'; // Categorization is primarily for music folder
    const root = (0, exports.getCacheDir)(normalizedUsername, true);
    const targetDir = path_1.default.join(root, targetSubPath);
    if (targetSubPath && !fs_1.default.existsSync(targetDir)) {
        fs_1.default.mkdirSync(targetDir, { recursive: true });
    }
    const allItems = exports.indexManager.getAll(normalizedUsername, folder);
    let successCount = 0;
    let failCount = 0;
    for (const filename of filenames) {
        const item = allItems.find(i => i.filename === filename);
        if (!item) {
            console.warn(`[文件缓存] 分类归档: 未在索引中找到歌曲 ${filename}`);
            failCount++;
            continue;
        }
        const oldPath = path_1.default.join(root, filename);
        const newFilename = targetSubPath ? path_1.default.join(targetSubPath, path_1.default.basename(filename)).replace(/\\/g, '/') : path_1.default.basename(filename);
        const newPath = path_1.default.join(root, newFilename);
        if (oldPath === newPath) {
            successCount++;
            continue;
        }
        try {
            // Physically move file
            if (fs_1.default.existsSync(oldPath)) {
                safeRenameSync(oldPath, newPath);
                // Move lyrics if exist
                const ext = path_1.default.extname(filename);
                const oldLrcPath = oldPath.substring(0, oldPath.length - ext.length) + '.lrc';
                const newLrcPath = newPath.substring(0, newPath.length - ext.length) + '.lrc';
                if (fs_1.default.existsSync(oldLrcPath)) {
                    safeRenameSync(oldLrcPath, newLrcPath);
                }
                // Update index
                item.filename = newFilename;
                item.subPath = targetSubPath;
                if (item.lyricFilename) {
                    const musicExt = path_1.default.extname(newFilename);
                    const lrcExt = path_1.default.extname(item.lyricFilename) || '.lrc';
                    item.lyricFilename = newFilename.substring(0, newFilename.length - musicExt.length) + lrcExt;
                }
                // 清理原分类目录如果已变空
                (0, exports.cleanEmptyParentDirs)(oldPath, root);
            }
            else {
                failCount++;
                continue;
            }
            successCount++;
        }
        catch (e) {
            console.error('[文件缓存] 分类归档操作失败 (' + filename + '):', e);
            failCount++;
        }
    }
    exports.indexManager.save(normalizedUsername, folder);
    return { successCount, failCount };
};
exports.categorizeFiles = categorizeFiles;
/**
 * [New] Rename a subdirectory and update index entries
 */
const renameSubDirectory = (username, folder, oldSubPath, newSubPath) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const root = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
    const oldDir = path_1.default.join(root, oldSubPath);
    const newDir = path_1.default.join(root, newSubPath);
    if (!fs_1.default.existsSync(oldDir))
        return { success: false, message: '原分类目录不存在' };
    if (fs_1.default.existsSync(newDir))
        return { success: false, message: '目标分类目录名称已存在' };
    try {
        safeRenameSync(oldDir, newDir);
    }
    catch (e) {
        console.error('[文件缓存] 重命名目录失败:', e);
        return { success: false, message: e?.message || '重命名目录失败' };
    }
    // Update indexes
    const allItems = exports.indexManager.getAll(normalizedUsername, folder);
    let updatedCount = 0;
    for (const item of allItems) {
        if (item.subPath === oldSubPath || item.subPath?.startsWith(oldSubPath + '/')) {
            const relSub = item.subPath === oldSubPath ? '' : item.subPath.slice(oldSubPath.length + 1);
            const updatedSub = relSub ? `${newSubPath}/${relSub}` : newSubPath;
            item.subPath = updatedSub;
            if (item.filename) {
                const baseName = path_1.default.basename(item.filename);
                item.filename = `${updatedSub}/${baseName}`;
            }
            if (item.lyricFilename) {
                const baseLrc = path_1.default.basename(item.lyricFilename);
                item.lyricFilename = `${updatedSub}/${baseLrc}`;
            }
            updatedCount++;
        }
    }
    exports.indexManager.save(normalizedUsername, folder);
    return { success: true, updatedCount };
};
exports.renameSubDirectory = renameSubDirectory;
/**
 * [New] Delete a subdirectory. If deleteSongs is true, physically remove files and index. If false, move songs to root directory.
 */
const deleteSubDirectory = (username, folder, subPath, deleteSongs) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const root = (0, exports.getCacheDir)(normalizedUsername, folder === 'music');
    const targetDir = path_1.default.join(root, subPath);
    if (!fs_1.default.existsSync(targetDir))
        return { success: false, message: '分类目录不存在' };
    const allItems = exports.indexManager.getAll(normalizedUsername, folder);
    const affectedItems = allItems.filter(item => item.subPath === subPath || item.subPath?.startsWith(subPath + '/'));
    if (deleteSongs) {
        // Remove from index
        for (const item of affectedItems) {
            exports.indexManager.remove(normalizedUsername, item.id, folder, item.quality);
        }
        exports.indexManager.save(normalizedUsername, folder);
        // Remove physically
        try {
            fs_1.default.rmSync(targetDir, { recursive: true, force: true });
        }
        catch (e) {
            console.error('[文件缓存] 物理删除分类目录失败:', e);
            return { success: false, message: e?.message || '删除物理目录失败' };
        }
        return { success: true, affectedCount: affectedItems.length, action: 'deleted' };
    }
    else {
        // Move songs and lyrics to root
        let movedCount = 0;
        for (const item of affectedItems) {
            const oldAudioPath = path_1.default.join(root, item.filename);
            const newFilename = path_1.default.basename(item.filename);
            const newAudioPath = path_1.default.join(root, newFilename);
            try {
                if (fs_1.default.existsSync(oldAudioPath)) {
                    if (oldAudioPath !== newAudioPath) {
                        safeRenameSync(oldAudioPath, newAudioPath);
                    }
                }
                if (item.lyricFilename) {
                    const oldLrcPath = path_1.default.join(root, item.lyricFilename);
                    const newLrcFilename = path_1.default.basename(item.lyricFilename);
                    const newLrcPath = path_1.default.join(root, newLrcFilename);
                    if (fs_1.default.existsSync(oldLrcPath) && oldLrcPath !== newLrcPath) {
                        safeRenameSync(oldLrcPath, newLrcPath);
                    }
                    item.lyricFilename = newLrcFilename;
                }
                item.filename = newFilename;
                item.subPath = '';
                movedCount++;
            }
            catch (e) {
                console.error('[文件缓存] 移动歌曲至根目录失败 (' + item.filename + '):', e);
            }
        }
        exports.indexManager.save(normalizedUsername, folder);
        // Remove empty directory (or with leftover unknown files)
        try {
            fs_1.default.rmSync(targetDir, { recursive: true, force: true });
        }
        catch (e) {
            console.warn('[文件缓存] 删除已清空分类目录警告:', e);
        }
        return { success: true, affectedCount: movedCount, action: 'moved_to_root' };
    }
};
exports.deleteSubDirectory = deleteSubDirectory;


// ===== 缓存方式: 链接记录(link 模式, 只存取链 URL/元数据, 不下载音频本体) =====
const userStrSettingMap = new Map();
const getUserSettingStr = (username, key, fallback) => {
    const normalizedUsername = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const cacheKey = normalizedUsername + '::' + key;
    if (userStrSettingMap.has(cacheKey)) return userStrSettingMap.get(cacheKey);
    let value = fallback;
    try {
        const userSpace = (0, user_1.getUserSpace)(normalizedUsername);
        const settingsPath = path_1.default.join(userSpace.dataManage.userDir, 'settings.json');
        if (fs_1.default.existsSync(settingsPath)) {
            const settings = JSON.parse(fs_1.default.readFileSync(settingsPath, 'utf8'));
            if (settings && typeof settings[key] === 'string' && settings[key]) value = settings[key];
        }
    } catch (e) { }
    userStrSettingMap.set(cacheKey, value);
    return value;
};
exports.getUserSettingStr = getUserSettingStr;

// 缓存方式: 'file' 音乐文件落盘(默认) | 'link' 仅存链接记录
const getCacheMode = (username) => {
    const m = getUserSettingStr(username, 'cacheMode', 'file');
    return m === 'link' ? 'link' : 'file';
};
exports.getCacheMode = getCacheMode;

// link 记录索引: normalizedUsername -> Map<id_quality, LinkItem>; 落盘 link_index.json 到 cache 目录
const linkIndexes = new Map();
const getLinkIndexFile = (username) => path_1.default.join(getCacheDir(username, false), 'link_index.json');
const loadLinkIndex = (username) => {
    const n = (username && username !== '_open' && username !== 'default') ? username : '_open';
    if (linkIndexes.has(n)) return linkIndexes.get(n);
    const file = getLinkIndexFile(n);
    let index = new Map();
    if (fs_1.default.existsSync(file)) {
        try { index = new Map(Object.entries(JSON.parse(fs_1.default.readFileSync(file, 'utf8')))); }
        catch (e) { index = new Map(); }
    }
    linkIndexes.set(n, index);
    return index;
};
const saveLinkIndex = (username) => {
    const n = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const index = linkIndexes.get(n);
    if (!index) return;
    try { fs_1.default.writeFileSync(getLinkIndexFile(n), JSON.stringify(Object.fromEntries(index), null, 2)); }
    catch (e) { console.error('[链接缓存索引] 保存失败:', e); }
};

const saveLinkRecord = (username, songInfo, url, meta, lyric) => {
    const n = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const id = normalizeSongId(songInfo);
    const quality = songInfo.quality || 'unknown';
    const index = loadLinkIndex(n);
    const item = {
        id,
        name: songInfo.name || '',
        singer: songInfo.singer || '',
        album: songInfo.album || songInfo.al || '',
        source: songInfo.source || '',
        songmid: songInfo.songmid || songInfo.songId || '',
        quality,
        url,
        sourceName: (meta && meta.sourceName) || '',
        requestedSource: (meta && meta.requestedSource) || songInfo.source || '',
        lyric: lyric || '',
        cachedAt: Date.now()
    };
    index.set(`${id}_${quality}`, item);
    saveLinkIndex(n);
    return item;
};
exports.saveLinkRecord = saveLinkRecord;

const checkLinkRecord = (songInfo, username) => {
    const n = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const id = normalizeSongId(songInfo);
    const quality = songInfo.quality || 'unknown';
    const index = loadLinkIndex(n);
    let item = index.get(`${id}_${quality}`);
    if (!item && !songInfo.exactQuality) {
        const prefix = `${id}_`;
        for (const [k, v] of index.entries()) {
            if (k === id || k.startsWith(prefix)) { item = v; break; }
        }
    }
    if (!item || !item.url) return { exists: false };
    return {
        exists: true,
        link: true,
        url: item.url,
        quality: item.quality,
        name: item.name,
        singer: item.singer,
        sourceName: item.sourceName,
        source: item.source,
        songmid: item.songmid,
        lyric: item.lyric || '',
        foundIn: n
    };
};
exports.checkLinkRecord = checkLinkRecord;

const removeLinkRecord = (username, songId, quality) => {
    const n = (username && username !== '_open' && username !== 'default') ? username : '_open';
    const index = loadLinkIndex(n);
    if (quality) { index.delete(`${songId}_${quality}`); }
    else { for (const k of [...index.keys()]) { if (k === songId || k.startsWith(`${songId}_`)) index.delete(k); } }
    saveLinkIndex(n);
};
exports.removeLinkRecord = removeLinkRecord;

const listLinkRecords = (username) => {
    const n = (username && username !== '_open' && username !== 'default') ? username : '_open';
    return [...loadLinkIndex(n).values()];
};
exports.listLinkRecords = listLinkRecords;

const clearLinkRecords = (username) => {
    const n = (username && username !== '_open' && username !== 'default') ? username : '_open';
    linkIndexes.set(n, new Map());
    saveLinkIndex(n);
};
exports.clearLinkRecords = clearLinkRecords;
