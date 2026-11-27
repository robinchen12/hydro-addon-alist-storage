import {
    Context, FLAG_SECRET, Handler, PRIV, SettingModel, StorageModel, SystemModel, md5, mime,
} from 'hydrooj';
import { AsyncLocalStorage } from 'async_hooks';
import { createHash, randomBytes } from 'crypto';
import { createReadStream, createWriteStream, statSync } from 'fs';
import { request as httpRequest } from 'http';
import { request as httpsRequest } from 'https';
import { Readable } from 'stream';
import { URL } from 'url';

/**
 * alist-storage —— 把 Hydro 的文件存储换成 AList
 *
 * 参考实现：Halo 的 AList 存储插件（https://github.com/halo-sigs/plugin-alist），
 * 同样走 AList 的 HTTP API（/api/auth/login、/api/fs/put、/api/fs/get、/api/fs/remove）。
 *
 * 为什么这样做
 *   Hydro 里所有文件读写最终都会落到 storage 服务上（见 hydrooj/src/model/storage.ts）：
 *     StorageModel.put  -> storage.put(_id, file, meta)
 *     StorageModel.get  -> storage.get(_id)
 *     FileModel 下载     -> storage.signDownloadLink(...) + storage.get(...)
 *   所以只要把这个服务换成「写去 AList」的实现，附件、题目数据、比赛文件等等就都落到 AList 上了，
 *   不需要改 Hydro 核心，也不需要在插件里重复实现 StorageModel。
 *
 * 几个刻意的设计
 *   0. **分工：AList 只放用户上传，题目测试数据留在本机**（v0.2.0 起）。
 *      「测试数据」用逻辑路径里有没有 `testdata/` 判断，在 StorageModel 层打钩子识别
 *      （存储层只拿得到 _id，看不出来源）。这样评测回写数据那条路彻底不依赖 AList ——
 *      它传进来的是流，AList 一失败就没法回落，会直接把判题记录打成「系统错误」。
 *   1. **下载仍然走 OJ 代理**：signDownloadLink 生成的是本站 /storage?target=...&expire=&secret= 链接，
 *      由 StorageHandler 调 storage.get() 取流。这样浏览器与评测机都只需要能访问 OJ，
 *      不必能直连 AList；评测取数据也不会因为 AList 在公网而变慢或失败。
 *      想省 OJ 带宽可以把「下载直链」打开，用户侧会 302 到 AList（测试数据不受影响）。
 *   2. **读取先本机、后 AList**：测试数据改本机之后，读它一次都不会碰到 AList；
 *      启用前就已经在 AList 里的老文件，仍然靠这一步回落读得到，撤销开关也不会丢数据。
 *   3. **出错不硬扛**：只开了一半（比如 AList 挂了）时，写失败会按回落设置决定是降级本机还是抛错。
 */

const FAMILY = 'alist-storage';

// ---------------------------------------------------------------- 配置读取

function raw(key: string) {
    try {
        return SystemModel.get(`alist.${key}`);
    } catch (e) {
        return undefined;
    }
}

function cfgStr(key: string, def = '') {
    const v = raw(key);
    if (v === undefined || v === null) return def;
    return String(v);
}

function cfgBool(key: string, def = false) {
    const v = raw(key);
    if (v === undefined || v === null || v === '') return def;
    if (typeof v === 'boolean') return v;
    const s = String(v).trim().toLowerCase();
    if (['false', 'off', '0', 'no', 'none'].includes(s)) return false;
    if (['true', 'on', '1', 'yes'].includes(s)) return true;
    return def;
}

function siteUrl() {
    return cfgStr('site').trim().replace(/\/+$/, '');
}

function basePath() {
    const rawPath = cfgStr('basePath', '/hydro').trim() || '/hydro';
    const withSlash = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    return withSlash.replace(/\/+$/, '') || '/hydro';
}

function isEnabled() {
    return cfgBool('enabled', false) && !!siteUrl();
}

/** 站点地址是不是「只有服务器自己能访问」的内网地址（直链模式下访问者必须也能打开它） */
function isPrivateSite() {
    try {
        const host = new URL(siteUrl()).hostname;
        return /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)
            || host.endsWith('.local');
    } catch (e) {
        return false;
    }
}

/** 开了「下载直链」时的风险提示。
 *  直链是交给**访问者的浏览器**去打开的，所以光「服务器能连上」不够。
 *  最常见的两种翻车：填了内网地址（站外根本连不上）、本站 HTTPS 而它是 HTTP
 *  （页面里内嵌的图片/视频会被浏览器当混合内容处理）。返回 '' 表示没风险。 */
function linkRiskWarning() {
    const site = siteUrl();
    if (!site || !cfgBool('directLink', false)) return '';
    let ojUrl = '';
    try {
        ojUrl = String(SystemModel.get('server.url') || '');
    } catch (e) { /* 读不到就算了 */ }
    if (ojUrl.startsWith('https:') && !site.startsWith('https:')) {
        return `本站是 HTTPS（${ojUrl}），而它是 HTTP（${site}）：页面里内嵌的图片、视频会被浏览器按「混合内容」拦掉`
            + '（浏览器会先把 http 自动升成 https 再取，而这个端口通常没有 TLS，取不到就显示空白），'
            + '所以训练里上传的图片、视频仍然显示不出来；下载链接因为是整页跳转，一般还能打开。'
            + '要彻底好使，请给 AList / OpenList 也配上 HTTPS（例如用 nginx 反代一个域名），'
            + '再把「AList / OpenList 站点地址」改成那个 https 地址；否则就先保持直链关闭，走本站转发。';
    }
    if (isPrivateSite()) {
        return `「下载使用 AList 直链」开着，但站点地址 ${site} 是内网地址：`
            + '站外用户下载会打不开、页面里的图片也会显示不出来（HTTPS 站点还会被浏览器按混合内容拦掉）。'
            + '建议关掉直链、改由本站转发，或给 AList / OpenList 配一个访问者也能打开的地址。';
    }
    return '';
}

/** storage 层的 target（形如 abc/1234.png）-> AList 里的完整路径 */
function alistPath(target: string) {
    const t = String(target || '').replace(/^\/+/, '');
    if (!t || t.includes('..') || t.includes('//')) throw new Error('Invalid path');
    const base = basePath();
    return base === '/' ? `/${t}` : `${base}/${t}`;
}

// ------------------------------------------------------- 最低层的 HTTP 请求
// 不用 fetch：AList 的 /api/fs/put 要求带 Content-Length 上传流，
// 用 node:http 更可控（不会碰到 undici 对流式 body 的各种限制）。

interface RawResponse {
    status: number;
    headers: any;
    stream: Readable;
}

function rawRequest(
    method: string, urlStr: string, headers: Record<string, string>, body?: any,
): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
        let u: URL;
        try {
            u = new URL(urlStr);
        } catch (e) {
            reject(new Error(`地址不合法：${urlStr}`));
            return;
        }
        const fn = u.protocol === 'https:' ? httpsRequest : httpRequest;
        const req = fn({
            protocol: u.protocol,
            hostname: u.hostname,
            port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: `${u.pathname}${u.search}`,
            method,
            headers,
            timeout: 10 * 60 * 1000,
        }, (res) => {
            resolve({ status: res.statusCode || 0, headers: res.headers, stream: res });
        });
        req.on('timeout', () => req.destroy(new Error('AList 请求超时')));
        req.on('error', reject);
        if (body === undefined || body === null) req.end();
        else if (typeof body === 'string' || Buffer.isBuffer(body)) req.end(body);
        else if (body instanceof Readable) {
            body.on('error', (e) => req.destroy(e));
            body.pipe(req);
        } else req.end(String(body));
    });
}

async function readAll(stream: Readable) {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks).toString('utf8');
}

// ------------------------------------------------------------- AList 客户端

let tokenCache: { key: string, token: string, at: number } = { key: '', token: '', at: 0 };

async function getToken(force = false): Promise<string> {
    const site = siteUrl();
    if (!site) throw new Error('未配置 AList 站点地址');
    const staticToken = cfgStr('token').trim();
    if (staticToken) return staticToken;

    const username = cfgStr('username').trim();
    const password = cfgStr('password');
    if (!username) throw new Error('未配置 AList 用户名（或在「AList Token」里直接填 token）');

    const key = `${site}|${username}`;
    if (!force && tokenCache.token && tokenCache.key === key && Date.now() - tokenCache.at < 6 * 3600 * 1000) {
        return tokenCache.token;
    }
    const res = await rawRequest('POST', `${site}/api/auth/login`, {
        'Content-Type': 'application/json',
    }, JSON.stringify({ username, password }));
    const text = await readAll(res.stream);
    let data: any;
    try {
        data = JSON.parse(text);
    } catch (e) {
        throw new Error(`AList 登录返回了非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`);
    }
    if (!data || data.code !== 200 || !data.data || !data.data.token) {
        throw new Error(`AList 登录失败：${(data && data.message) || `HTTP ${res.status}`}`);
    }
    tokenCache = { key, token: data.data.token, at: Date.now() };
    return tokenCache.token;
}

/** 调一个 AList 接口并返回 { code, message, data }，401 时自动刷新 token 重试一次 */
async function api(
    apiPath: string, options: { method?: string, body?: any, headers?: Record<string, string> } = {},
    retry = true,
): Promise<any> {
    const site = siteUrl();
    if (!site) throw new Error('未配置 AList 站点地址');
    const token = await getToken();
    const headers: Record<string, string> = { ...(options.headers || {}), Authorization: token };
    let body = options.body;
    if (body !== undefined && body !== null && typeof body === 'object'
        && !Buffer.isBuffer(body) && !(body instanceof Readable)) {
        body = JSON.stringify(body);
        headers['Content-Type'] = 'application/json';
    }
    const res = await rawRequest(options.method || 'POST', `${site}${apiPath}`, headers, body);
    const text = await readAll(res.stream);
    let data: any;
    try {
        data = text ? JSON.parse(text) : null;
    } catch (e) {
        throw new Error(`AList ${apiPath} 返回了非 JSON（HTTP ${res.status}）：${text.slice(0, 120)}`);
    }
    if (data && data.code === 401 && retry && !cfgStr('token').trim()) {
        tokenCache = { key: '', token: '', at: 0 };
        return api(apiPath, options, false);
    }
    return data;
}

/** 要求 code === 200，否则抛错 */
async function apiOk(apiPath: string, options: any = {}) {
    const data = await api(apiPath, options);
    if (!data || data.code !== 200) {
        throw new Error(`AList ${apiPath} 失败：${(data && data.message) || '空响应'}`);
    }
    return data.data;
}

const madeDirs = new Set<string>();

/** 建目录（AList 会递归创建父目录）；已存在等情况直接忽略 */
async function ensureDir(dir: string) {
    if (!dir || dir === '/' || madeDirs.has(dir)) return;
    try {
        await apiOk('/api/fs/mkdir', { method: 'POST', body: { path: dir } });
    } catch (e) {
        // 目录已存在 / 存储只读之类的错误：交给后面的 put 去报
    }
    madeDirs.add(dir);
}

// -------------------------------------------------------- storage 接口的实现

// AList v3.64 的 /api/fs/put 必须带 Content-Length：不带（分块上传）会被拒，
// 返回 {"code":400,"message":"strconv.ParseInt: parsing \"\": invalid syntax"}。
// 所以上传前一定要先算出长度；算不出来就先把流读进内存。
const MAX_PRELOAD = 256 * 1024 * 1024;

/** 尽力推断一个可读流的字节长度；推不出来返回 undefined */
function readableSize(file: any, meta: Record<string, string> = {}): number | undefined {
    // fs.createReadStream 出来的流带着 .path，直接 stat 最准
    const p = (file && typeof file === 'object' && typeof file.path === 'string') ? file.path : '';
    if (p) {
        try {
            return statSync(p).size;
        } catch (e) { /* 路径不可用就继续往下猜 */ }
    }
    const raw = meta?.['Content-Length'] ?? meta?.['content-length'];
    if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
        const n = Number(raw);
        if (Number.isSafeInteger(n) && n >= 0) return n;
    }
    return undefined;
}

/** 把流读成 Buffer（带体积上限），用于长度未知、又必须给出 Content-Length 的场合 */
async function preload(stream: Readable, limit = MAX_PRELOAD): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (total > limit) throw new Error(`上传数据超过 ${Math.round(limit / 1024 / 1024)}MB，无法预读长度`);
        chunks.push(buf);
    }
    return Buffer.concat(chunks);
}

async function alistPut(target: string, file: any, meta: Record<string, string> = {}) {
    const full = alistPath(target);
    const idx = full.lastIndexOf('/');
    await ensureDir(idx <= 0 ? '/' : full.slice(0, idx));

    let body: any;
    let size: number | undefined;
    if (typeof file === 'string') {
        body = createReadStream(file);
        size = statSync(file).size;
    } else if (Buffer.isBuffer(file)) {
        body = file;
        size = file.length;
    } else if (file instanceof Readable) {
        size = readableSize(file, meta);
        if (size === undefined) {
            // 长度未知：AList 不接受分块上传，只能先读进来
            body = await preload(file);
            size = body.length;
        } else body = file;
    } else {
        throw new Error('AList 存储不支持这种上传数据');
    }

    const headers: Record<string, string> = {
        'Content-Type': meta['Content-Type'] || mime(target) || 'application/octet-stream',
        'File-Path': encodeURIComponent(full),
    };
    // 必须显式给出，不能靠 node 在 Buffer 场景自动补
    headers['Content-Length'] = String(size);

    const data = await api('/api/fs/put', { method: 'PUT', headers, body });
    if (!data || data.code !== 200) {
        throw new Error(`上传到 AList 失败：${(data && data.message) || '空响应'}`);
    }
}

async function alistInfo(target: string) {
    const full = alistPath(target);
    const info = await apiOk('/api/fs/get', { method: 'POST', body: { path: full } });
    if (!info || info.is_dir) throw new Error(`AList 中没有这个文件：${full}`);
    return info;
}

async function alistGet(target: string, savePath?: string) {
    const info = await alistInfo(target);
    const rawUrl = info.raw_url || `${siteUrl()}/d${encodeURI(alistPath(target))}`;
    const res = await rawRequest('GET', rawUrl, {});
    if (res.status >= 400) {
        res.stream.destroy();
        throw new Error(`从 AList 下载失败 HTTP ${res.status}`);
    }
    if (savePath) {
        await new Promise<void>((end, reject) => {
            const out = createWriteStream(savePath);
            res.stream.on('error', reject);
            out.on('error', reject);
            out.on('finish', () => end());
            res.stream.pipe(out);
        });
        return null;
    }
    return res.stream;
}

async function alistGetMeta(target: string) {
    const info = await alistInfo(target);
    return {
        size: info.size,
        lastModified: info.modified ? new Date(info.modified) : new Date(),
        etag: createHash('md5').update(`${alistPath(target)}|${info.size}|${info.modified || ''}`).digest('hex'),
        metaData: {
            'Content-Type': mime(target) || 'application/octet-stream',
            'Content-Length': info.size,
        },
    };
}

async function alistDel(target: string | string[]) {
    const list = Array.isArray(target) ? target : [target];
    for (const t of list) {
        const full = alistPath(t);
        const idx = full.lastIndexOf('/');
        const dir = idx <= 0 ? '/' : full.slice(0, idx);
        const name = full.slice(idx + 1);
        const data = await api('/api/fs/remove', { method: 'POST', body: { dir, names: [name] } });
        // 文件本来就不在（或存储已删除）时不算失败
        if (data && data.code !== 200 && !/not found|不存在|storage not found/i.test(String(data.message || ''))) {
            throw new Error(`从 AList 删除失败：${data.message}`);
        }
    }
}

// ------------------------------------------------------------ 下载链接签名
// 与 Hydro 本地存储同一套规则，这样浏览器/评测机拿到的都是本站 /storage 链接。

async function linkSecret() {
    let s = cfgStr('linkSecret');
    if (!s) {
        s = randomBytes(16).toString('hex');
        try {
            await SystemModel.set('alist.linkSecret', s);
        } catch (e) {
            // 存不进去也能用，只是重启后会换一个（旧链接失效）
        }
    }
    return s;
}

async function signLink(target: string, filename = '', noExpire = false) {
    const url = new URL('https://localhost/storage');
    url.searchParams.set('target', target);
    if (filename) url.searchParams.set('filename', filename);
    const expire = (Date.now() + (noExpire ? 7 * 24 * 3600 : 600) * 1000).toString();
    url.searchParams.set('expire', expire);
    url.searchParams.set('secret', md5(`${target}/${expire}/${await linkSecret()}`));
    return `/${url.toString().split('localhost/')[1]}`;
}

/** 直链：让浏览器直接去 AList 拿文件（省 OJ 带宽，但要求访问方能连上 AList） */
async function directLink(target: string) {
    const info = await alistInfo(target);
    const rel = alistPath(target).replace(/^\/+/, '');
    const u = new URL(`${siteUrl()}/d/${rel.split('/').map(encodeURIComponent).join('/')}`);
    if (info.sign) u.searchParams.set('sign', info.sign);
    return u.toString();
}

// ------------------------------------------------------------------ 打补丁

const PATCHED = Symbol('hydro-alist-storage-patched');
const MODEL_PATCHED = Symbol('hydro-alist-storage-model-patched');

// ---------------------------------------------- 测试数据一律走本机（不进 AList）

/**
 * 分工约定：**AList 只放用户上传的东西**（附件、我的文件、课程资料……）；
 * **题目测试数据一律留在本机磁盘**。
 *
 * 为什么要绕这一下：Hydro 的 `StorageModel` 是先用「逻辑路径」
 * （`problem/<域>/<题号>/testdata/1.in`）算出一个 `_id`（形如 `abc/1a2b3c.in`），
 * 再拿 `_id` 去调存储层 —— 存储层根本看不到「这是不是测试数据」。
 * 所以在 **模型层（StorageModel）** 打钩子拿到逻辑路径，用 AsyncLocalStorage 把
 * 「本次是测试数据」透传给下面的存储层；用 ALS 而不是全局开关，是为了并发上传时不会串。
 *
 * 顺带修掉一个线上故障：评测回写测试数据时传进来的是**流**，AList 一旦失败就没有
 * 第二次读的机会（不能回落），判题记录会变成「系统错误」。测试数据走本机之后，
 * 这条路彻底不依赖 AList —— 哪怕 AList 挂了、甚至关着，出数据都不会再受影响。
 */
const testdataOnly = new AsyncLocalStorage<boolean>();

/** 任何形如 `.../testdata/xxx` 的逻辑路径都算测试数据（题目、比赛的数据都覆盖） */
function isTestdataPath(path: string) {
    return /(^|\/)testdata\//.test(String(path || ''));
}

/** 当前这次存储调用是不是「测试数据」 */
function isLocalOnly() {
    return testdataOnly.getStore() === true;
}

// ---------------------------------------------------------------- AList 熔断
// AList 生病时（例如它的 SQLite 报 "database is locked" / "storage not found"），
// 每一次写都要先等它超时（实测 5 秒）才回落本机 —— 用户看到的就是「上传卡半天」。
// 所以连续失败几次后就熔断一段时间：这段时间内直接走本机，不再白等。
const BREAKER_FAILS = 3;
const BREAKER_COOLDOWN_MS = 60 * 1000;
let alistFailStreak = 0;
let alistBypassUntil = 0;

function breakerOpen() {
    return Date.now() < alistBypassUntil;
}

function noteAlistOk() {
    if (alistFailStreak || alistBypassUntil) log('AList 恢复正常，重新启用');
    alistFailStreak = 0;
    alistBypassUntil = 0;
}

function noteAlistFail(what: string, msg: string) {
    alistFailStreak++;
    if (alistFailStreak >= BREAKER_FAILS) {
        if (!breakerOpen()) {
            log('AList 连续 %d 次失败（%s：%s），接下来 %d 秒内直接走本机存储，不再每次等它超时',
                alistFailStreak, what, msg, Math.round(BREAKER_COOLDOWN_MS / 1000));
        }
        alistBypassUntil = Date.now() + BREAKER_COOLDOWN_MS;
    }
}

function patchStorageModel() {
    const M: any = StorageModel as any;
    if (M[MODEL_PATCHED]) return;
    Object.defineProperty(M, MODEL_PATCHED, { value: true, enumerable: false });

    const orig = {
        put: M.put.bind(M),
        signDownloadLink: M.signDownloadLink.bind(M),
    };
    // 只有这两个方法需要区分：写（决定落在哪）与出下载链接（决定走不走 AList 直链）。
    // 读不用挂钩子 —— 存储层那边已经是「先本机、后 AList」，测试数据自然命中本机。
    M.put = (path: string, file: any, owner?: number) => (
        isTestdataPath(path)
            ? testdataOnly.run(true, () => orig.put(path, file, owner))
            : orig.put(path, file, owner)
    );
    M.signDownloadLink = (path: string, ...rest: any[]) => (
        isTestdataPath(path)
            ? testdataOnly.run(true, () => orig.signDownloadLink(path, ...rest))
            : orig.signDownloadLink(path, ...rest)
    );
}

function log(msg: string, ...args: any[]) {
    console.log(`[alist-storage] ${msg}`, ...args);
}

function patchStorage(svc: any) {
    if (!svc || typeof svc.put !== 'function') return;
    if (svc[PATCHED]) return;
    Object.defineProperty(svc, PATCHED, { value: true, enumerable: false });

    const orig = {
        put: svc.put.bind(svc),
        get: svc.get.bind(svc),
        del: svc.del.bind(svc),
        getMeta: svc.getMeta.bind(svc),
        signDownloadLink: svc.signDownloadLink.bind(svc),
        isLinkValid: svc.isLinkValid ? svc.isLinkValid.bind(svc) : null,
        status: svc.status ? svc.status.bind(svc) : null,
    };

    const fallbackLocal = () => cfgBool('fallbackLocal', true);

    svc.put = async (target: string, file: any, meta: any = {}) => {
        // 测试数据：只进本机，压根不碰 AList（这也是「评测回写数据」那条路唯一安全的做法）
        if (isLocalOnly()) return orig.put(target, file, meta);
        // AList 正在熔断期内：直接本机，不去白等它超时
        if (!isEnabled() || breakerOpen()) return orig.put(target, file, meta);

        // AList 失败后要能重放：字符串/缓冲区原样重放；流则记下它的来源文件路径，
        // 回落时用同一个路径重新读一遍（否则流已经被 AList 那次请求吃掉，回不了本机）。
        let replay: any = null;
        if (typeof file === 'string' || Buffer.isBuffer(file)) replay = file;
        else if (file instanceof Readable && typeof file.path === 'string') replay = file.path;

        // 长度推不出来的流：先落成 Buffer。
        // 一是 AList 必须要 Content-Length，二是失败后流已经被读掉、没法再回落本机。
        if (file instanceof Readable && readableSize(file, meta) === undefined) {
            try {
                file = await preload(file);
                replay = file;
            } catch (e) { /* 读不动就交给下面按原样处理 */ }
        }
        try {
            await alistPut(target, file, meta);
            noteAlistOk();
        } catch (e: any) {
            noteAlistFail('写入', e.message);
            if (!fallbackLocal()) throw e;
            log('写入 AList 失败，已回落到本机存储：%s', e.message);
            if (replay !== null) return orig.put(target, replay, meta);
            throw e;
        }
    };

    // 读：**先本机、后 AList**。这样测试数据改本机之后，读它一次都不会碰到 AList
    // （本机一命中就返回）；以前落在 AList 里的老数据，仍然靠这一步回落读得到。
    // 注意：读**不做熔断旁路** —— 老数据只在 AList 里，总得去问一次，否则直接读不到。
    svc.get = async (target: string, savePath?: string) => {
        try {
            return await orig.get(target, savePath);
        } catch (e: any) {
            if (!isEnabled()) throw e;
            try {
                const res = await alistGet(target, savePath);
                noteAlistOk();
                return res;
            } catch (e2: any) {
                noteAlistFail('读取', e2.message);
                throw e;   // 两边都没有，报「本机找不到」信息更有用
            }
        }
    };

    svc.getMeta = async (target: string) => {
        try {
            return await orig.getMeta(target);
        } catch (e: any) {
            if (!isEnabled()) throw e;
            try {
                const res = await alistGetMeta(target);
                noteAlistOk();
                return res;
            } catch (e2: any) {
                noteAlistFail('读元信息', e2.message);
                throw e;
            }
        }
    };

    svc.del = async (target: string | string[]) => {
        if (!isEnabled() || breakerOpen()) return orig.del(target);
        let alistError: any = null;
        try {
            await alistDel(target);
            noteAlistOk();
        } catch (e) {
            alistError = e;
            noteAlistFail('删除', e.message);
            log('从 AList 删除失败：%s', e.message);
        }
        // 本机可能还留着启用前的旧副本，一并清掉；本机失败不影响结果
        try {
            await orig.del(target);
        } catch (e) { /* ignore */ }
        if (alistError && !fallbackLocal()) throw alistError;
    };

    svc.signDownloadLink = async (
        target: string, filename?: string, noExpire = false, useAlternativeEndpointFor?: 'user' | 'judge',
    ) => {
        // 测试数据不给 AList 直链：用户和评测机都走本站代理
        if (isLocalOnly()) return orig.signDownloadLink(target, filename, noExpire, useAlternativeEndpointFor);
        // 熔断期内也别去问 AList，直接给本站链接
        if (!isEnabled() || breakerOpen()) return orig.signDownloadLink(target, filename, noExpire, useAlternativeEndpointFor);
        try {
            // 评测机一律走本站代理，避免评测机连不上 AList
            if (cfgBool('directLink', false) && useAlternativeEndpointFor !== 'judge') {
                const res = await directLink(target);
                noteAlistOk();
                return res;
            }
            const res = await signLink(target, filename, noExpire);
            noteAlistOk();
            return res;
        } catch (e: any) {
            noteAlistFail('生成下载链接', e.message);
            if (!fallbackLocal()) throw e;
            log('生成 AList 下载链接失败，已回落：%s', e.message);
            return orig.signDownloadLink(target, filename, noExpire, useAlternativeEndpointFor);
        }
    };

    svc.isLinkValid = async (link: string) => {
        if (isEnabled()) {
            const parts = String(link).split('/');
            const secret = parts.pop();
            if (secret && md5([...parts, await linkSecret()].join('/')) === secret) return true;
        }
        return orig.isLinkValid ? orig.isLinkValid(link) : false;
    };

    svc.status = async () => {
        const base = orig.status ? await orig.status() : {};
        if (!isEnabled()) return base;
        return {
            ...base,
            type: `${base.type || ''} + AList/OpenList`,
            alist: { site: siteUrl(), basePath: basePath(), directLink: cfgBool('directLink', false) },
        };
    };

    log('已接管 storage 服务：%s（题目测试数据始终走本机，不进 AList/OpenList）',
        isEnabled() ? `用户上传写入 AList/OpenList（${siteUrl()}${basePath()}）` : '当前未启用，行为与本机存储一致');
    if (isEnabled()) {
        const warn = linkRiskWarning();
        if (warn) log('⚠️ 「下载使用 AList 直链」配置有隐患：%s', warn);
    }
}

/** 问一下对面到底是 AList 还是 OpenList（同一个 API，OpenList 是它的开源分支）。
 *  光看 version 认不出来 —— OpenList 的版本串是 "v4.2.6 (Commit: ..) - Frontend: .."，
 *  里面并没有 "OpenList" 字样；但它的 logo / favicon / OCR / 预览地址默认都指向
 *  res.oplist.org、openlistteam-*，所以拿整份公开设置来找这个标志最稳。 */
async function backendInfo() {
    try {
        const res = await rawRequest('GET', `${siteUrl()}/api/public/settings`, {});
        const txt = await readAll(res.stream);
        const d: any = (JSON.parse(txt) || {}).data || {};
        const v = String(d.version || '');
        if (!v) return { backend: '', version: '' };
        const isOpenList = JSON.stringify(d).toLowerCase().includes('oplist') || /commit:/i.test(v);
        return { backend: isOpenList ? 'OpenList' : 'AList', version: v.split(' ')[0] };
    } catch (e) {
        return { backend: '', version: '' };
    }
}

/** 自检：登录 + 列目录（目录不存在就尝试创建），返回可读的结果 */
async function selfCheck() {
    const result: any = {
        enabled: isEnabled(),
        site: siteUrl(),
        basePath: basePath(),
        fallbackLocal: cfgBool('fallbackLocal', true),
        directLink: cfgBool('directLink', false),
        bypass: breakerOpen(),
        failStreak: alistFailStreak,
    };
    // 直链配置的风险（内网地址 / 本站 HTTPS 它是 HTTP）直接在自检页点出来
    const warn = linkRiskWarning();
    if (warn) result.warning = warn;
    if (!siteUrl()) {
        result.ok = false;
        result.error = '还没有填 AList / OpenList 站点地址';
        return result;
    }
    const bi = await backendInfo();
    if (bi.backend) {
        result.backend = bi.backend;
        result.version = bi.version;
    }
    try {
        await getToken(true);
        result.login = true;
    } catch (e: any) {
        result.ok = false;
        result.login = false;
        result.error = e.message;
        return result;
    }
    try {
        const dir = basePath();
        await ensureDir(dir);
        const list = await apiOk('/api/fs/list', {
            method: 'POST',
            body: { path: dir, page: 1, per_page: 0, refresh: false },
        });
        result.list = true;
        result.fileCount = (list && list.content && list.content.length) || 0;
        result.ok = true;
    } catch (e: any) {
        result.ok = false;
        result.error = `访问目录 ${basePath()} 失败：${e.message}`;
    }
    return result;
}

class AlistStatusHandler extends Handler {
    async get() {
        this.checkPriv(PRIV.PRIV_EDIT_SYSTEM);
        // 传 ?json=1 仍然可以只拿 JSON（方便脚本/排查）
        if (String(this.request.query.json || '') === '1') {
            this.response.body = { ...(await selfCheck()), storage: await (this.ctx.get('storage') as any)?.status?.() };
            return;
        }
        this.response.template = 'alist_storage_status.html';
        const result = await selfCheck();
        // 自检结果也喂给熔断器：好了就立刻恢复，坏着就计入失败次数，
        // 免得页面上「AList 健康」和「自检结果」各说各话。
        if (result.ok) noteAlistOk();
        else noteAlistFail('自检', String(result.error || ''));
        result.bypass = breakerOpen();
        result.failStreak = alistFailStreak;
        result.storage = await (this.ctx.get('storage') as any)?.status?.();
        this.response.body = { result };
    }
}

// ------------------------------------------------------------------- 注册

export async function apply(ctx: Context) {
    ctx.inject(['setting'], (c) => {
        c.setting.SystemSetting(
            SettingModel.Setting(
                'alist-storage', 'alist.enabled', false, 'boolean',
                '启用 AList 存储',
                '打开后，用户上传的文件写进 AList（附件、我的文件、课程资料、比赛文件等），本机不再占空间。'
                + '**题目测试数据除外**：它始终留在本机磁盘（评测要频繁读写，且回写失败时无法回落）。'
                + '下载仍然由本站转发，浏览器和评测机只需要能访问本站。',
            ),
            SettingModel.Setting(
                'alist-storage', 'alist.site', '', 'text',
                'AList 站点地址',
                '例如 https://alist.example.com（不要带结尾斜杠）。AList 需要是可被本站访问到的地址。',
            ),
            SettingModel.Setting(
                'alist-storage', 'alist.username', '', 'text',
                'AList 用户名',
                '用于登录 AList 的账号；该账号需要对上面的基础路径有上传/删除权限。',
            ),
            SettingModel.Setting(
                'alist-storage', 'alist.password', '', 'password',
                'AList 密码',
                '登录密码。改了密码需要重启 Hydro（登录凭证有缓存）。留空表示不修改。', FLAG_SECRET,
            ),
            SettingModel.Setting(
                'alist-storage', 'alist.token', '', 'password',
                'AList Token（可选）',
                '直接填 AList 后台生成的 token 时，就不用账号密码登录了。填了它上面的用户名密码会被忽略。留空表示不修改。',
                FLAG_SECRET,
            ),
            SettingModel.Setting(
                'alist-storage', 'alist.basePath', '/hydro', 'text',
                'AList 基础路径',
                'Hydro 文件存放在 AList 里的目录，默认 /hydro。',
            ),
            SettingModel.Setting(
                'alist-storage', 'alist.directLink', false, 'boolean',
                '下载使用 AList 直链',
                '打开后网页下载会 302 到 AList 的直链，省本站带宽；但**要求访问者也连得上这个地址，而且方案要配得上本站**。'
                + '两种常见翻车：'
                + '① 站点地址填的是 `192.168.x.x` 这类内网地址 —— 站外用户下载打不开、页面里的图片也显示不出来；'
                + '② 本站是 HTTPS 而站点地址是 `http://` —— 页面里内嵌的图片、视频会被浏览器按「混合内容」拦掉（训练里上传的图就是这种），'
                + '只有整页跳转的下载链接一般还能打开。'
                + '所以：要开直链，就给 AList / OpenList 也配一个 HTTPS 地址（例如用 nginx 反代一个域名），'
                + '把站点地址填成那个 https 地址；否则请**保持关闭**，改由本站 /storage 转发（功能完全正常，只是走本站带宽）。'
                + '评测机（judge）始终走本站转发，不受影响。',
            ),
            SettingModel.Setting(
                'alist-storage', 'alist.fallbackLocal', true, 'boolean',
                'AList 读不到时回落本机',
                '打开后，AList 里找不到的文件会回落到本机原来的存储 —— 启用前已有文件仍然可以下载，'
                + 'AList 临时故障也不会让站点不可用。',
            ),
        );
    });

    ctx.inject(['storage'], (c) => {
        patchStorageModel();
        patchStorage(c.storage);
    });

    ctx.Route('alist_storage_status', '/manage/alist/storage', AlistStatusHandler, PRIV.PRIV_EDIT_SYSTEM);
    // 挂进「控制面板」，不然这个页面只能靠手敲地址（用户反馈过「找不到 alist 的网址」）
    ctx.injectUI('ControlPanel', 'alist_storage_status', { icon: 'info' });

    ctx.i18n.load('zh', {
        'alist-storage': '文件存储（AList / OpenList）',
        alist_storage_status: 'AList / OpenList 存储自检',
    });
}
