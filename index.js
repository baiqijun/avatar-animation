/**
 * 头像动图（mp4 / gif）
 * 让聊天消息里的角色头像、以及「我自己」的 persona 头像可以用 mp4 / webm 视频或 gif 动图。
 *
 * 纯浏览器原生 ESM，零依赖、无构建步骤。
 * 只读 /thumbnail?type=...&file=... 这样的头像地址来判断这是谁的头像；
 * 命中扩展设置里的映射才替换，未命中一律保持酒馆原样。
 */

const NS = 'avatarAnimation';
const DRAWER_ID = 'avatar_anim_drawer';
const HOST_CLASS = 'avatar-anim-host';
const LAYER_CLASS = 'avatar-anim-layer';
const MEDIA_CLASS = 'avatar-anim-media';
const VIDEO_CLASS = 'avatar-anim-video';
const UPLOAD_FOLDER = 'avatar_animation';
const ALLOWED_EXT = ['mp4', 'webm', 'gif'];
const PRELOAD_MARGIN = 200;
// 框选比例固定为 3:4：不随美化变化，换主题后不需要重新框选一遍
const CROP_ASPECT_RATIO = 3 / 4;
const SWEEP_DELAY = 300;

let stContext = null;
let observer = null;
let intersection = null;
let statusTimer = null;
let sweepTimer = null;
let styleObserver = null;
let layoutTimer = null;
let booted = false;
let drawerOpenState = false;

const queueSet = new Set();
let flushScheduled = false;
const busy = new WeakSet();

/* ------------------------------------------------------------------ */
/* 上下文与设置读写                                                     */
/* ------------------------------------------------------------------ */

function getContext() {
    if (!stContext && window.SillyTavern && typeof window.SillyTavern.getContext === 'function') {
        try {
            stContext = window.SillyTavern.getContext();
        } catch (e) {
            stContext = null;
        }
    }
    return stContext;
}

/**
 * 取（并在缺失时补齐）本扩展的持久化设置块。
 * @returns {{enabled: boolean, replaceCard: boolean, dynamicLayers: number, avatars: Object, personas: Object}|null}
 */
function settings() {
    const context = getContext();
    if (!context || !context.extensionSettings) return null;
    const store = context.extensionSettings;
    let block = store[NS];
    if (!block || typeof block !== 'object' || Array.isArray(block)) {
        block = {};
        store[NS] = block;
    }
    if (typeof block.enabled !== 'boolean') block.enabled = true;
    if (typeof block.replaceCard !== 'boolean') block.replaceCard = true;
    if (typeof block.dynamicLayers !== 'number' || !Number.isFinite(block.dynamicLayers)) block.dynamicLayers = 0;
    if (!block.collapsed || typeof block.collapsed !== 'object' || Array.isArray(block.collapsed)) block.collapsed = {};
    if (!block.originals || typeof block.originals !== 'object' || Array.isArray(block.originals)) block.originals = {};
    if (!block.avatars || typeof block.avatars !== 'object') block.avatars = {};
    if (!block.personas || typeof block.personas !== 'object') block.personas = {};
    return block;
}

function persist() {
    const context = getContext();
    if (context && typeof context.saveSettingsDebounced === 'function') {
        context.saveSettingsDebounced();
    }
}

/* ------------------------------------------------------------------ */
/* 小工具                                                              */
/* ------------------------------------------------------------------ */

function toSrc(value) {
    const raw = String(value === undefined || value === null ? '' : value).trim();
    if (!raw) return '';
    if (/^(https?:)?\/\//i.test(raw) || raw.charAt(0) === '/' || raw.indexOf('data:') === 0 || raw.indexOf('blob:') === 0) {
        return raw;
    }
    return '/' + raw;
}

/** 绑定值兼容旧版纯字符串，也支持 { url, crop } 形式 */
function normalizeBinding(raw) {
    if (!raw) return null;
    if (typeof raw === 'string') {
        const url = toSrc(raw);
        return url ? { url: url, crop: null } : null;
    }
    if (typeof raw === 'object' && raw.url) {
        const url = toSrc(raw.url);
        if (!url) return null;
        return { url: url, crop: normalizeCrop(raw.crop) };
    }
    return null;
}

/** 裁剪范围统一归一化到 0~1，越界或非法一律丢弃 */
function normalizeCrop(value) {
    if (!value || typeof value !== 'object') return null;
    const x = Number(value.x);
    const y = Number(value.y);
    const w = Number(value.w);
    const h = Number(value.h);
    if (![x, y, w, h].every((n) => Number.isFinite(n))) return null;
    if (w <= 0 || h <= 0) return null;
    const round = (n) => Math.round(n * 1e6) / 1e6;
    const cx = Math.min(Math.max(x, 0), 0.99);
    const cy = Math.min(Math.max(y, 0), 0.99);
    return {
        x: round(cx),
        y: round(cy),
        w: round(Math.min(Math.max(w, 0.01), 1 - cx)),
        h: round(Math.min(Math.max(h, 0.01), 1 - cy)),
    };
}

function isGifUrl(url) {
    return /\.gif(?:[?#].*)?$/i.test(String(url || ''));
}

function getExt(name) {
    const raw = String(name || '');
    const dot = raw.lastIndexOf('.');
    if (dot < 0) return '';
    return raw.slice(dot + 1).toLowerCase();
}

function readBase64(file) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = String(reader.result || '');
            const comma = result.indexOf(',');
            resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.onerror = () => reject(reader.error || new Error('读取文件失败'));
        reader.readAsDataURL(file);
    });
}

/* ------------------------------------------------------------------ */
/* 头像识别：从 /thumbnail?type=&file= 反查角色 / persona               */
/* ------------------------------------------------------------------ */

/**
 * @returns {{kind: 'avatars'|'personas', file: string}|null}
 */
function resolveKey(img) {
    const src = img.getAttribute('src');
    if (!src) return null;
    let url;
    try {
        url = new URL(src, window.location.origin);
    } catch (e) {
        return null;
    }
    if (url.origin !== window.location.origin) return null;

    let pathname = url.pathname || '';
    try {
        pathname = decodeURIComponent(pathname);
    } catch (e) {
        /* 编码异常时按原样比对 */
    }
    const lower = pathname.toLowerCase();

    // ① 缩略图形态：/thumbnail?type=avatar|persona&file=<文件名>
    if (pathname === '/thumbnail' || pathname === '/thumbnail/') {
        const type = url.searchParams.get('type');
        const file = url.searchParams.get('file');
        if (!type || !file) return null;
        if (type === 'persona') {
            return { kind: 'personas', file: file };
        }
        if (type !== 'avatar') return null;
        // 角色头像只在聊天消息里生效，不动角色管理侧边栏等其它位置的头像
        if (!img.closest('.mes')) return null;
        return { kind: 'avatars', file: file };
    }

    // ② 原图直链形态：/characters/<角色卡文件名>
    //    头像去模糊一类的扩展会把 img 换回原图地址，此时没有 file 参数
    const charMarker = '/characters/';
    const charAt = lower.lastIndexOf(charMarker);
    if (charAt >= 0) {
        const file = pathname.slice(charAt + charMarker.length);
        if (!file) return null;
        if (!img.closest('.mes')) return null;
        return { kind: 'avatars', file: file };
    }

    // ③ persona 原图直链形态：/User Avatars/<文件名>
    const personaMarker = '/user avatars/';
    const personaAt = lower.lastIndexOf(personaMarker);
    if (personaAt >= 0) {
        const file = pathname.slice(personaAt + personaMarker.length);
        if (!file) return null;
        return { kind: 'personas', file: file };
    }

    return null;
}


/* ------------------------------------------------------------------ */
/* 覆盖层：视频                                                         */
/* ------------------------------------------------------------------ */

function ensureIntersection() {
    if (intersection) return intersection;
    intersection = new IntersectionObserver((entries) => {
        for (const entry of entries) {
            const video = entry.target;
            if (!video || !video.isConnected) continue;
            if (entry.isIntersecting) {
                loadAndPlay(video);
            } else {
                video.pause();
            }
        }
    }, { root: null, rootMargin: PRELOAD_MARGIN + 'px 0px', threshold: 0.01 });
    return intersection;
}

function isOnScreen(el) {
    const rect = el.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return false;
    const viewport = window.innerHeight || 0;
    return rect.bottom > -PRELOAD_MARGIN && rect.top < viewport + PRELOAD_MARGIN && rect.right > 0 && rect.left < (window.innerWidth || 0);
}

function tryPlay(video) {
    const played = video.play();
    if (played && typeof played.catch === 'function') {
        // 静音自动播放一般不会被拦；真被拦就等下一次可见时再试
        played.catch(() => { /* 忽略 */ });
    }
}

function loadAndPlay(video) {
    const url = video.dataset.animSrc;
    if (!url) return;
    if (video.getAttribute('src') !== url) {
        video.setAttribute('src', url);
        try {
            video.load();
        } catch (e) {
            /* 忽略 */
        }
    }
    tryPlay(video);
}

function findLayer(host) {
    if (!host || !host.children) return null;
    const children = host.children;
    for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child.classList && child.classList.contains(LAYER_CLASS)) return child;
    }
    return null;
}

function ensureLayer(host) {
    let layer = findLayer(host);
    if (layer) return layer;
    layer = document.createElement('div');
    layer.className = LAYER_CLASS;
    layer.dataset.animOverlay = '1';
    layer.setAttribute('aria-hidden', 'true');
    host.appendChild(layer);
    return layer;
}

function findMedia(layer) {
    if (!layer || !layer.children) return null;
    const children = layer.children;
    for (let i = 0; i < children.length; i++) {
        const child = children[i];
        if (child.classList && child.classList.contains(MEDIA_CLASS)) return child;
    }
    return null;
}

function destroyMedia(media) {
    if (!media) return;
    if (intersection) {
        try { intersection.unobserve(media); } catch (e) { /* 忽略 */ }
    }
    if (media.tagName === 'VIDEO') {
        try {
            media.pause();
            media.removeAttribute('src');
            media.load();
        } catch (e) {
            /* 忽略 */
        }
    }
    media.remove();
}

function ensureMedia(layer, isVideo) {
    const wantTag = isVideo ? 'VIDEO' : 'IMG';
    let media = findMedia(layer);
    if (media && media.tagName === wantTag) return media;
    if (media) destroyMedia(media);

    media = document.createElement(isVideo ? 'video' : 'img');
    media.className = isVideo ? MEDIA_CLASS + ' ' + VIDEO_CLASS : MEDIA_CLASS;
    media.dataset.animOverlay = '1';
    media.setAttribute('aria-hidden', 'true');
    if (isVideo) {
        media.loop = true;
        media.autoplay = true;
        media.playsInline = true;
        media.setAttribute('playsinline', '');
        media.setAttribute('webkit-playsinline', '');
        media.setAttribute('muted', '');
        media.muted = true;
        media.preload = 'none';
        ensureIntersection().observe(media);
    } else {
        media.setAttribute('draggable', 'false');
    }
    layer.appendChild(media);
    return media;
}

function setStyle(el, prop, value) {
    const v = value === undefined || value === null ? '' : String(value);
    if (el.style.getPropertyValue(prop) !== v) {
        el.style.setProperty(prop, v);
    }
}

/**
 * 按归一化裁剪范围摆放媒体：
 * 没选范围时正好铺满；选了范围就把那一块放大铺满，框外由外层裁掉。
 * 选框比例与头像框一致，所以放大后不会被拉变形。
 */
function applyCrop(media, crop, cs) {
    if (!crop) {
        setStyle(media, 'object-fit', cs && cs.objectFit ? cs.objectFit : 'cover');
        setStyle(media, 'object-position', cs && cs.objectPosition ? cs.objectPosition : '50% 50%');
        setStyle(media, 'width', '100%');
        setStyle(media, 'height', '100%');
        setStyle(media, 'left', '0%');
        setStyle(media, 'top', '0%');
        return;
    }

    const host = media.parentElement;
    const srcW = Number(media.videoWidth || media.naturalWidth || 0);
    const srcH = Number(media.videoHeight || media.naturalHeight || 0);
    const boxW = host && host.clientWidth ? host.clientWidth : 0;
    const boxH = host && host.clientHeight ? host.clientHeight : 0;

    if (!srcW || !srcH || !boxW || !boxH) {
        // 真实尺寸还没拿到：先按裁剪区铺满，等媒体加载好再精确算
        setStyle(media, 'object-fit', 'fill');
        setStyle(media, 'object-position', '0% 0%');
        setStyle(media, 'width', (100 / crop.w).toFixed(4) + '%');
        setStyle(media, 'height', (100 / crop.h).toFixed(4) + '%');
        setStyle(media, 'left', (-crop.x / crop.w * 100).toFixed(4) + '%');
        setStyle(media, 'top', (-crop.y / crop.h * 100).toFixed(4) + '%');
        if ((!srcW || !srcH) && typeof media.addEventListener === 'function') {
            const ds = media.dataset;
            if (!ds || !ds.animSizePending) {
                if (ds) ds.animSizePending = '1';
                const onReady = () => {
                    if (ds) delete ds.animSizePending;
                    try {
                        applyCrop(media, crop, cs);
                    } catch (e) {
                        /* 忽略 */
                    }
                };
                media.addEventListener(media.tagName === 'VIDEO' ? 'loadedmetadata' : 'load', onReady, { once: true });
            }
        }
        return;
    }

    const cropW = crop.w * srcW;
    const cropH = crop.h * srcH;
    const centerX = (crop.x + crop.w / 2) * srcW;
    const centerY = (crop.y + crop.h / 2) * srcH;
    const boxRatio = boxW / boxH;

    // 和 png 头像一样的 cover 行为：把整幅画面按头像框比例裁切，永远铺满、永远不变形。
    // 唯一区别是裁切焦点用「你框的位置的中心」，而不是画面正中心。
    let visW;
    let visH;
    if (srcW / srcH > boxRatio) {
        visH = srcH;
        visW = srcH * boxRatio;
    } else {
        visW = srcW;
        visH = srcW / boxRatio;
    }
    // 焦点尽量对准裁剪中心，但不能把可见区推出画面外
    let visX = centerX - visW / 2;
    let visY = centerY - visH / 2;
    const maxX = Math.max(0, srcW - visW);
    const maxY = Math.max(0, srcH - visH);
    visX = Math.min(Math.max(visX, 0), maxX);
    visY = Math.min(Math.max(visY, 0), maxY);

    const scale = boxW / visW;
    setStyle(media, 'object-fit', 'fill');
    setStyle(media, 'object-position', '0% 0%');
    setStyle(media, 'width', (((srcW * scale) / boxW) * 100).toFixed(4) + '%');
    setStyle(media, 'height', (((srcH * scale) / boxH) * 100).toFixed(4) + '%');
    setStyle(media, 'left', ((-visX * scale) / boxW * 100).toFixed(4) + '%');
    setStyle(media, 'top', ((-visY * scale) / boxH * 100).toFixed(4) + '%');
}

/**
 * 把头像 <img> 身上的可见装饰（圆角、遮罩渐隐、异形裁切、滤镜）
 * 复制到覆盖层上，动的画面看起来仍然是原来那张图，不破坏主题画法。
 */
function mirrorImageStyle(img, layer, media, cs) {
    const noneIfEmpty = (v) => (v && v !== 'none' ? v : '');
    const layerProps = [
        ['border-radius', cs.borderRadius],
        ['clip-path', noneIfEmpty(cs.clipPath)],
        ['filter', noneIfEmpty(cs.filter)],
        ['opacity', cs.opacity],
        ['mask-image', noneIfEmpty(cs.maskImage)],
        ['-webkit-mask-image', noneIfEmpty(cs.getPropertyValue('-webkit-mask-image'))],
        ['mask-size', noneIfEmpty(cs.maskSize)],
        ['mask-position', noneIfEmpty(cs.maskPosition)],
        ['-webkit-mask-size', noneIfEmpty(cs.getPropertyValue('-webkit-mask-size'))],
        ['-webkit-mask-position', noneIfEmpty(cs.getPropertyValue('-webkit-mask-position'))],
    ];
    for (const pair of layerProps) {
        setStyle(layer, pair[0], pair[1] ? String(pair[1]) : '');
    }
    // 有意不复制 box-shadow：原图的阴影还在下面，复制一份会叠成两层黑影
    mirrorGeometry(img, layer, cs);
    const imgZ = parseInt(cs.zIndex, 10);
    setStyle(layer, 'z-index', Number.isFinite(imgZ) ? String(imgZ + 1) : '');
}

/**
 * 覆盖层要严丝合缝地压在 <img> 上，而不是铺满整个容器。
 * 有些美化把头像缩成 70×70 摆在相框中央、甚至带旋转，铺满就会错位。
 * 做法：按「中心点 + 未变换尺寸」定位，再照抄 img 的 transform。
 */
function mirrorGeometry(img, layer, cs) {
    const host = layer.parentElement;
    if (!host || typeof host.getBoundingClientRect !== 'function') return;
    if (typeof img.getBoundingClientRect !== 'function') return;
    let hr;
    let ir;
    try {
        hr = host.getBoundingClientRect();
        ir = img.getBoundingClientRect();
    } catch (e) {
        return;
    }
    if (!hr || !ir || !ir.width || !ir.height) return;

    const w = img.offsetWidth || Math.round(ir.width);
    const h = img.offsetHeight || Math.round(ir.height);
    if (!w || !h) return;

    const centerX = ir.left + ir.width / 2 - hr.left - (host.clientLeft || 0);
    const centerY = ir.top + ir.height / 2 - hr.top - (host.clientTop || 0);

    setStyle(layer, 'width', w + 'px');
    setStyle(layer, 'height', h + 'px');
    setStyle(layer, 'left', Math.round(centerX - w / 2) + 'px');
    setStyle(layer, 'top', Math.round(centerY - h / 2) + 'px');
    setStyle(layer, 'transform', cs.transform && cs.transform !== 'none' ? cs.transform : '');
    setStyle(layer, 'transform-origin', cs.transformOrigin || '');
}

/**
 * 把某个头像的动画铺上去。
 * @param {HTMLImageElement} img 原头像
 * @param {{url: string, crop: Object|null}} binding 绑定信息
 */
function applyMedia(img, binding) {
    const host = img.parentElement;
    if (!host) return;
    const url = binding ? binding.url : '';
    if (!url) return;

    let cs;
    try {
        cs = window.getComputedStyle(img);
    } catch (e) {
        cs = null;
    }

    host.classList.add(HOST_CLASS);
    const layer = ensureLayer(host);
    const isVideo = !isGifUrl(url);
    const media = ensureMedia(layer, isVideo);

    if (isVideo) {
        if (media.dataset.animSrc !== url) {
            media.dataset.animSrc = url;
            try {
                media.pause();
                media.removeAttribute('src');
                media.load();
            } catch (e) {
                /* 忽略 */
            }
            // IntersectionObserver 只在「进入/离开视口」时回调，换片源时要主动判断一次
            if (isOnScreen(media)) loadAndPlay(media);
        } else {
            if (isOnScreen(media) && media.paused) loadAndPlay(media);
        }
    } else if (media.getAttribute('src') !== url) {
        media.setAttribute('src', url);
    }

    if (binding.crop) {
        layer.dataset.animCrop = JSON.stringify(binding.crop);
    } else if (layer.dataset.animCrop) {
        delete layer.dataset.animCrop;
    }
    if (cs) {
        mirrorImageStyle(img, layer, media, cs);
    }
    applyCrop(media, binding.crop || null, cs || {});
}

/** 撤掉某个头像上的动画层 */
function clearLayer(img) {
    const host = img.parentElement;
    if (!host) return;
    const layer = findLayer(host);
    if (layer) {
        destroyMedia(findMedia(layer));
        layer.remove();
    }
    if (host.classList.contains(HOST_CLASS)) {
        host.classList.remove(HOST_CLASS);
    }
}

function hasOverlay(img) {
    const host = img.parentElement;
    return !!(host && findLayer(host));
}

function release(img) {
    if (!hasOverlay(img)) return;
    clearLayer(img);
}

/**
 * 计算「哪些楼层仍然显示动态头像」。
 * 从最新楼层往前数，分别给最近的 limit 条「角色消息」和 limit 条「我」的消息保留动态，
 * 更早的楼层撤掉动态层，露出下面的静态头像（第一帧或原图）。
 */
let mesLimitCache = { limit: -1, set: null };

function allowedMesIds(limit) {
    if (mesLimitCache.limit === limit && mesLimitCache.set) return mesLimitCache.set;
    const set = new Set();
    const nodes = document.querySelectorAll('#chat .mes');
    let userCount = 0;
    let charCount = 0;
    for (let i = nodes.length - 1; i >= 0; i--) {
        const node = nodes[i];
        const id = node.getAttribute('mesid');
        if (id === null) continue;
        const isUser = node.getAttribute('is_user') === 'true';
        if (isUser) {
            if (userCount < limit) {
                set.add(String(id));
                userCount++;
            }
        } else if (charCount < limit) {
            set.add(String(id));
            charCount++;
        }
        if (userCount >= limit && charCount >= limit) break;
    }
    mesLimitCache = { limit: limit, set: set };
    return set;
}

function invalidateMesLimit() {
    mesLimitCache = { limit: -1, set: null };
}

/** 这个楼层当前是否允许显示动态头像 */
function isDynamicAllowed(img) {
    const block = settings();
    const limit = block && typeof block.dynamicLayers === 'number' ? block.dynamicLayers : 0;
    if (!limit || limit <= 0) return true;
    const mes = typeof img.closest === 'function' ? img.closest('.mes') : null;
    if (!mes) return true;
    const mesid = mes.getAttribute ? mes.getAttribute('mesid') : null;
    if (mesid === null || mesid === undefined) return true;
    const allowed = allowedMesIds(limit);
    return allowed.has(String(mesid));
}

function syncAvatar(img) {
    if (!img || img.tagName !== 'IMG' || !img.isConnected) return;
    if (busy.has(img)) return;
    busy.add(img);
    try {
        const block = settings();
        if (!block || !block.enabled) {
            release(img);
            return;
        }
        const key = resolveKey(img);
        if (!key) {
            release(img);
            return;
        }
        const table = block[key.kind];
        const raw = table && typeof table === 'object' && Object.prototype.hasOwnProperty.call(table, key.file)
            ? table[key.file]
            : null;
        const binding = normalizeBinding(raw);
        if (!binding) {
            release(img);
            return;
        }
        if (key.kind === 'avatars' && !isDynamicAllowed(img)) {
            release(img);
            return;
        }
        applyMedia(img, binding);
    } catch (e) {
        console.warn('[头像动图] 处理头像时出错', e);
    } finally {
        busy.delete(img);
    }
}

function sweepAll() {
    const imgs = document.querySelectorAll('img');
    for (let i = 0; i < imgs.length; i++) syncAvatar(imgs[i]);
}

function teardownAll() {
    const hosts = document.querySelectorAll('.' + HOST_CLASS);
    for (const host of hosts) {
        const layer = findLayer(host);
        if (layer) {
            destroyMedia(findMedia(layer));
            layer.remove();
        }
        host.classList.remove(HOST_CLASS);
    }
    // 兜底：容器已被酒馆重建但图层还挂在别处的情况
    const leftovers = document.querySelectorAll('.' + LAYER_CLASS);
    for (const layer of leftovers) {
        destroyMedia(findMedia(layer));
        layer.remove();
    }
}


/* ------------------------------------------------------------------ */
/* 声音开关                                                             */
/* ------------------------------------------------------------------ */


/* ------------------------------------------------------------------ */
/* MutationObserver：新消息 / 懒加载 / 重新渲染                          */
/* ------------------------------------------------------------------ */

function isOurNode(node) {
    if (!node || node.nodeType !== 1) return true;
    const cls = node.classList;
    if (cls && (cls.contains(LAYER_CLASS) || cls.contains(MEDIA_CLASS) || cls.contains(VIDEO_CLASS))) return true;
    return !!(node.dataset && node.dataset.animOverlay);
}

function queueAvatar(img) {
    if (!img || img.tagName !== 'IMG') return;
    queueSet.add(img);
    if (flushScheduled) return;
    flushScheduled = true;
    requestAnimationFrame(() => {
        flushScheduled = false;
        const items = Array.from(queueSet);
        queueSet.clear();
        for (const item of items) syncAvatar(item);
    });
}

function handleMutations(mutations) {
    invalidateMesLimit();
    for (const mutation of mutations) {
        if (mutation.type === 'attributes') {
            const target = mutation.target;
            if (!target || target.tagName !== 'IMG') continue;
            // 自己把 src 改成 gif 产生的改动，直接跳过，避免自激
            if (target.dataset.animGif && target.getAttribute('src') === target.dataset.animGif) continue;
            queueAvatar(target);
            continue;
        }
        const added = mutation.addedNodes;
        for (let i = 0; i < added.length; i++) {
            const node = added[i];
            if (!node || node.nodeType !== 1) continue;
            if (isOurNode(node)) continue;
            if (node.tagName === 'IMG') {
                queueAvatar(node);
                continue;
            }
            if (typeof node.querySelectorAll !== 'function') continue;
            const imgs = node.querySelectorAll('img');
            for (let j = 0; j < imgs.length; j++) queueAvatar(imgs[j]);
        }
    }
}

function startObserver() {
    if (observer) return;
    observer = new MutationObserver(handleMutations);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
}

/**
 * 切换美化时，酒馆只是替换 <style> 里的文字，页面元素没有任何增删，
 * 普通的 DOM 监听收不到通知，视频就会停在上一套美化的位置上。
 * 这里盯住样式块和根节点属性，一变就把已有的视频层重新对齐。
 */
function watchStyleChanges() {
    if (styleObserver || typeof MutationObserver !== 'function') return;
    const head = document.head || document.documentElement;
    if (!head) return;
    styleObserver = new MutationObserver(() => {
        if (layoutTimer) clearTimeout(layoutTimer);
        layoutTimer = setTimeout(() => {
            layoutTimer = null;
            resyncLayout();
        }, 350);
    });
    try {
        styleObserver.observe(head, { childList: true, subtree: true, characterData: true });
        const root = document.documentElement;
        if (root) {
            styleObserver.observe(root, { attributes: true, attributeFilter: ['style', 'class'] });
        }
    } catch (e) {
        /* 观察不到就退化成靠其它时机重算，不影响主流程 */
    }
}

/** 换主题后重算「已经存在的」覆盖层，范围小、代价低 */
function resyncLayout() {
    const layers = document.querySelectorAll('.' + LAYER_CLASS);
    for (let i = 0; i < layers.length; i++) {
        const layer = layers[i];
        const host = layer.parentElement;
        if (!host || typeof host.querySelector !== 'function') continue;
        const img = host.querySelector('img');
        const media = findMedia(layer);
        if (!img || !media) continue;
        let cs;
        try {
            cs = window.getComputedStyle(img);
        } catch (e) {
            cs = null;
        }
        if (!cs) continue;
        let crop = null;
        const rawCrop = layer.dataset ? layer.dataset.animCrop : '';
        if (rawCrop) {
            try {
                crop = normalizeCrop(JSON.parse(rawCrop));
            } catch (e) {
                crop = null;
            }
        }
        try {
            mirrorImageStyle(img, layer, media, cs);
            applyCrop(media, crop, cs);
        } catch (e) {
            /* 单个头像失败不影响其它 */
        }
    }
}

/* ------------------------------------------------------------------ */
/* 设置面板                                                             */
/* ------------------------------------------------------------------ */

const DRAWER_HTML = [
    '<div class="inline-drawer-toggle inline-drawer-header">',
    '    <b>头像动图（mp4 / gif）</b>',
    '    <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down interactable" tabindex="0" role="button"></div>',
    '</div>',
    '<div class="inline-drawer-content avatar-anim-body">',
    '    <div class="avatar-anim-inner">',
    '    <section class="avatar-anim-section">',
    '        <div class="avatar-anim-section-head" data-kind="settings" role="button" tabindex="0" aria-expanded="true">',
    '            <span class="avatar-anim-section-title"><i class="fa-solid fa-caret-down avatar-anim-caret" aria-hidden="true"></i>设置</span>',
    '        </div>',
    '        <div id="avatar_anim_settings_body">',
    '            <div class="avatar-anim-switches">',
    '                <label class="checkbox_label avatar-anim-check"><input type="checkbox" id="avatar_anim_enabled"><span>启用头像动图</span></label>',
    '                <label class="checkbox_label avatar-anim-check"><input type="checkbox" id="avatar_anim_replace"><span>同时把角色卡头像换成第一帧</span></label>',
    '                <div class="avatar-anim-field">',
    '                    <span class="avatar-anim-field-label">动态头像渲染</span>',
    '                    <input type="number" id="avatar_anim_layers" class="text_pole avatar-anim-number" min="0" max="99" step="1" inputmode="numeric">',
    '                    <span class="avatar-anim-field-unit">层</span>',
    '                    <small class="avatar-anim-field-hint">0 = 全部楼层都动</small>',
    '                </div>',
    '            </div>',
    '        </div>',
    '    </section>',
    '    <div class="avatar-anim-bar">',
    '        <span class="avatar-anim-formats">支持 mp4 / webm / gif</span>',
    '        <button type="button" id="avatar_anim_refresh" class="menu_button avatar-anim-refresh">刷新列表</button>',
    '    </div>',
    '    <div id="avatar_anim_status" class="avatar-anim-status" role="status" aria-live="polite"></div>',
    '    <section class="avatar-anim-section">',
    '        <div class="avatar-anim-section-head" data-kind="avatars" role="button" tabindex="0" aria-expanded="true">',
    '            <span class="avatar-anim-section-title"><i class="fa-solid fa-caret-down avatar-anim-caret" aria-hidden="true"></i>角色头像</span>',
    '            <button type="button" id="avatar_anim_char_new" class="menu_button avatar-anim-new">＋ 新建</button>',
    '        </div>',
    '        <div id="avatar_anim_char_list" class="avatar-anim-list"></div>',
    '    </section>',
    '    <section class="avatar-anim-section">',
    '        <div class="avatar-anim-section-head" data-kind="personas" role="button" tabindex="0" aria-expanded="true">',
    '            <span class="avatar-anim-section-title"><i class="fa-solid fa-caret-down avatar-anim-caret" aria-hidden="true"></i>我自己 <small>persona</small></span>',
    '            <button type="button" id="avatar_anim_persona_new" class="menu_button avatar-anim-new">＋ 新建</button>',
    '        </div>',
    '        <div id="avatar_anim_persona_list" class="avatar-anim-list"></div>',
    '    </section>',
    '        <p class="avatar-anim-foot">只作用于聊天消息里的角色头像和「我自己」的头像。</p>',
    '    </div>',
    '</div>',
].join('\n');

function setStatus(text, isError) {
    const box = document.getElementById('avatar_anim_status');
    if (!box) return;
    box.textContent = text || '';
    box.classList.toggle('avatar-anim-error', !!isError);
    box.classList.toggle('avatar-anim-ok', !isError && !!text);
    if (statusTimer) {
        clearTimeout(statusTimer);
        statusTimer = null;
    }
    if (!isError && text) {
        statusTimer = setTimeout(() => {
            box.textContent = '';
            box.classList.remove('avatar-anim-ok');
        }, 6000);
    }
}

function emptyNote(text) {
    const note = document.createElement('div');
    note.className = 'avatar-anim-note';
    note.textContent = text;
    return note;
}

function buildRow(options) {
    const row = document.createElement('div');
    row.className = 'avatar-anim-item';

    const main = document.createElement('div');
    main.className = 'avatar-anim-item-main';
    const rowBinding = normalizeBinding(options.bound);
    const bound = rowBinding ? toSrc(rowBinding.url) : '';

    const nameEl = document.createElement('span');
    nameEl.className = 'avatar-anim-name';
    nameEl.textContent = options.name;
    nameEl.title = options.name + '（' + options.fileKey + '）';
    main.appendChild(nameEl);

    const badge = document.createElement('span');
    badge.className = 'avatar-anim-badge' + (bound ? ' avatar-anim-badge-on' : '');
    badge.textContent = bound ? (isGifUrl(bound) ? 'GIF' : '视频') : '未绑定';
    if (bound) badge.title = bound;
    main.appendChild(badge);

    const actions = document.createElement('div');
    actions.className = 'avatar-anim-actions';
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'menu_button';
    editBtn.textContent = '编辑';
    editBtn.title = '换文件或调整显示范围';
    editBtn.addEventListener('click', () => openBind(options.kind, options.fileKey));

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'menu_button';
    clearBtn.textContent = '清除';
    clearBtn.addEventListener('click', () => clearBinding(options.kind, options.fileKey));
    actions.appendChild(editBtn);
    actions.appendChild(clearBtn);

    row.appendChild(main);
    row.appendChild(actions);
    return row;
}

function characterList() {
    const context = getContext();
    return context && Array.isArray(context.characters) ? context.characters : [];
}

function personaMap() {
    const context = getContext();
    const power = context && context.powerUserSettings ? context.powerUserSettings : null;
    return power && power.personas && typeof power.personas === 'object' ? power.personas : {};
}

/** 供弹窗搜索用的候选列表 */
function collectItems(kind) {
    const items = [];
    if (kind === 'avatars') {
        for (const character of characterList()) {
            if (!character || !character.avatar || character.avatar === 'none') continue;
            items.push({ key: character.avatar, name: character.name || character.avatar, subtitle: character.avatar });
        }
        return items;
    }
    const map = personaMap();
    for (const key of Object.keys(map)) {
        items.push({ key: key, name: String(map[key] || key), subtitle: key });
    }
    return items;
}

/** 按绑定键找回显示名 */
function displayNameOf(kind, key) {
    if (kind === 'avatars') {
        for (const character of characterList()) {
            if (character && character.avatar === key) return character.name || key;
        }
        return key;
    }
    const map = personaMap();
    return map[key] ? String(map[key]) : key;
}

/** 应用分栏的折叠状态（记住的） */
const COLLAPSE_BOXES = {
    settings: 'avatar_anim_settings_body',
    avatars: 'avatar_anim_char_list',
    personas: 'avatar_anim_persona_list',
};

function applyCollapse(kind) {
    const block = settings();
    const head = document.querySelector('.avatar-anim-section-head[data-kind="' + kind + '"]');
    const box = document.getElementById(COLLAPSE_BOXES[kind]);
    if (!head || !box) return;
    const collapsed = !!(block && block.collapsed && block.collapsed[kind]);
    box.style.display = collapsed ? 'none' : '';
    head.className = 'avatar-anim-section-head' + (collapsed ? ' avatar-anim-collapsed' : '');
    head.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
}

function renderCharacterList() {
    const box = document.getElementById('avatar_anim_char_list');
    if (!box) return;
    box.textContent = '';
    const block = settings();
    const table = block && block.avatars ? block.avatars : {};
    const keys = Object.keys(table);
    if (keys.length === 0) {
        box.appendChild(emptyNote('还没有角色绑定动图，点右上角「新建」添加。'));
    } else {
        for (const key of keys) {
            box.appendChild(buildRow({
                kind: 'avatars',
                fileKey: key,
                name: displayNameOf('avatars', key),
                bound: table[key],
            }));
        }
    }
    applyCollapse('avatars');
}

function renderPersonaList() {
    const box = document.getElementById('avatar_anim_persona_list');
    if (!box) return;
    box.textContent = '';
    const block = settings();
    const table = block && block.personas ? block.personas : {};
    const keys = Object.keys(table);
    if (keys.length === 0) {
        box.appendChild(emptyNote('还没有给「我自己」绑定动图，点右上角「新建」添加。'));
    } else {
        for (const key of keys) {
            box.appendChild(buildRow({
                kind: 'personas',
                fileKey: key,
                name: displayNameOf('personas', key),
                bound: table[key],
            }));
        }
    }
    applyCollapse('personas');
}

function renderLists() {
    renderCharacterList();
    renderPersonaList();
    applyCollapse('settings');
    applyDrawerState();
}

/**
 * 折叠栏开合自己管：酒馆原生的切换不保存状态，而且我们之前把内容强制显示，
 * 导致箭头和实际状态对不上。现在记住状态（默认收起），箭头跟着内容走。
 */
function applyDrawerState() {
    const drawer = document.getElementById(DRAWER_ID);
    if (!drawer) return;
    const toggle = drawer.querySelector('.inline-drawer-toggle');
    const content = drawer.querySelector('.inline-drawer-content');
    const icon = toggle ? toggle.querySelector('.inline-drawer-icon') : null;
    if (!toggle || !content || !icon) return;

    const open = drawerOpenState;
    // 行内样式 + 类名双保险：行内被别处清掉时，样式表那条还能兜住
    content.style.display = open ? 'block' : 'none';
    drawer.className = 'inline-drawer wide100p avatar-anim-drawer '
        + (open ? 'avatar-anim-drawer-open' : 'avatar-anim-drawer-closed');
    icon.className = 'inline-drawer-icon fa-solid interactable '
        + (open ? 'up fa-circle-chevron-up' : 'down fa-circle-chevron-down');
    toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function bindDrawerToggle() {
    const drawer = document.getElementById(DRAWER_ID);
    if (!drawer) return;
    const toggle = drawer.querySelector('.inline-drawer-toggle');
    if (!toggle) return;
    toggle.addEventListener('click', (event) => {
        if (event && event.stopPropagation) event.stopPropagation();
        drawerOpenState = !drawerOpenState;
        applyDrawerState();
    });
    applyDrawerState();
}

function bindControls() {
    const block = settings();
    const enabledBox = document.getElementById('avatar_anim_enabled');
    const refreshBtn = document.getElementById('avatar_anim_refresh');

    if (enabledBox) {
        enabledBox.checked = block ? block.enabled : true;
        enabledBox.addEventListener('change', () => {
            const current = settings();
            if (!current) return;
            current.enabled = !!enabledBox.checked;
            persist();
            if (current.enabled) {
                sweepAll();
                setStatus('已启用头像动图', false);
            } else {
                teardownAll();
                setStatus('已关闭头像动图，所有头像恢复原样', false);
            }
        });
    }


    const layersInput = document.getElementById('avatar_anim_layers');
    if (layersInput) {
        layersInput.value = String(block && typeof block.dynamicLayers === 'number' ? block.dynamicLayers : 0);
        layersInput.addEventListener('change', () => {
            const current = settings();
            if (!current) return;
            let layers = parseInt(layersInput.value, 10);
            if (!Number.isFinite(layers) || layers < 0) layers = 0;
            if (layers > 99) layers = 99;
            layersInput.value = String(layers);
            current.dynamicLayers = layers;
            persist();
            invalidateMesLimit();
            sweepAll();
            setStatus(layers > 0
                ? '只保留最近 ' + layers + ' 层动态头像，更早的楼层用静态图'
                : '所有楼层都显示动态头像', false);
        });
    }

    const collapseHeads = document.querySelectorAll('.avatar-anim-section-head');
    for (let i = 0; i < collapseHeads.length; i++) {
        const head = collapseHeads[i];
        const kind = head.getAttribute('data-kind');
        if (!kind) continue;
        const toggle = function (event) {
            const target = event && event.target;
            if (target && typeof target.closest === 'function' && target.closest('button')) return;
            const current = settings();
            if (!current) return;
            if (!current.collapsed || typeof current.collapsed !== 'object') current.collapsed = {};
            current.collapsed[kind] = !current.collapsed[kind];
            persist();
            applyCollapse(kind);
        };
        head.addEventListener('click', toggle);
        head.addEventListener('keydown', function (event) {
            if (event.key === 'Enter' || event.key === ' ') {
                if (event.preventDefault) event.preventDefault();
                toggle(event);
            }
        });
    }

    const charNew = document.getElementById('avatar_anim_char_new');
    if (charNew) charNew.addEventListener('click', () => openBind('avatars', null));
    const personaNew = document.getElementById('avatar_anim_persona_new');
    if (personaNew) personaNew.addEventListener('click', () => openBind('personas', null));

    const replaceBox = document.getElementById('avatar_anim_replace');
    if (replaceBox) {
        replaceBox.checked = block ? block.replaceCard !== false : true;
        replaceBox.addEventListener('change', () => {
            const current = settings();
            if (!current) return;
            current.replaceCard = !!replaceBox.checked;
            persist();
            if (current.replaceCard) {
                applyFirstFrameToAll().then((result) => {
                    if (result.total === 0) {
                        setStatus('已开启：以后上传或调整动图时会临时替换角色卡头像', false);
                        return;
                    }
                    if (result.failed.length === 0) {
                        setStatus('已把 ' + result.done + ' 个角色的头像换成第一帧，取消勾选会还原', false);
                    } else {
                        setStatus('已替换 ' + result.done + ' / ' + result.total + ' 个，这几个没成功：' + result.failed.join('、'), true);
                    }
                }).catch(() => {
                    setStatus('批量替换失败，请稍后重试', true);
                });
                return;
            }
            setStatus('正在还原之前替换过的角色卡头像…', false);
            restoreAllOriginals().then((result) => {
                if (result.total === 0) {
                    setStatus('只显示动图，不改角色卡头像', false);
                    return;
                }
                setStatus(result.done === result.total
                    ? '已还原 ' + result.done + ' 个角色卡头像'
                    : '还原了 ' + result.done + ' / ' + result.total + ' 个角色卡头像，其余请刷新后重试', result.done !== result.total);
            }).catch(() => {
                setStatus('还原失败，请稍后重试', true);
            });
        });
    }

    if (refreshBtn) {
        refreshBtn.addEventListener('click', () => {
            renderLists();
            setStatus('列表已刷新', false);
        });
    }
}

function buildUI(attempt) {
    if (document.getElementById(DRAWER_ID)) {
        renderLists();
        return;
    }
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    const tries = typeof attempt === 'number' ? attempt : 0;
    if (!host) {
        if (tries < 40) setTimeout(() => buildUI(tries + 1), 250);
        return;
    }
    const drawer = document.createElement('div');
    drawer.id = DRAWER_ID;
    drawer.className = 'inline-drawer wide100p avatar-anim-drawer';
    drawer.innerHTML = DRAWER_HTML;
    host.appendChild(drawer);
    bindDrawerToggle();
    bindControls();
    renderLists();
}

/* ------------------------------------------------------------------ */
/* 上传 / 清除                                                          */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 画面范围选择（裁剪模块按需加载，缺失时自动跳过）                      */
/* ------------------------------------------------------------------ */

let cropModulePromise = null;

function loadCropModule() {
    if (!cropModulePromise) {
        cropModulePromise = import('./crop.js')
            .then((mod) => (mod && typeof mod.openCropDialog === 'function' ? mod : null))
            .catch((e) => {
                console.warn('[头像动图] 裁剪模块不可用：', e);
                return null;
            });
    }
    return cropModulePromise;
}


/** 打开裁剪框，返回归一化范围；用户取消返回 null */
async function runCropDialog(mediaUrl, isVideo, initialCrop) {
    const mod = await loadCropModule();
    if (!mod) {
        setStatus('裁剪模块没加载成功，刷新页面再试', true);
        return null;
    }
    try {
        const result = await mod.openCropDialog({
            mediaUrl: mediaUrl,
            isVideo: isVideo,
            aspectRatio: CROP_ASPECT_RATIO,
            initialCrop: initialCrop || undefined,
            title: '选择头像范围',
        });
        return result ? normalizeCrop(result) : null;
    } catch (e) {
        setStatus('裁剪框出错了：' + (e && e.message ? e.message : '未知错误'), true);
        return null;
    }
}

/* ------------------------------------------------------------------ */
/* 新建 / 编辑绑定（面板模块按需加载）                                   */
/* ------------------------------------------------------------------ */

let bindModulePromise = null;

function loadBindModule() {
    if (!bindModulePromise) {
        bindModulePromise = import('./bind-dialog.js')
            .then((mod) => (mod && typeof mod.openBindDialog === 'function' ? mod : null))
            .catch((e) => {
                console.warn('[头像动图] 新建面板不可用：', e);
                return null;
            });
    }
    return bindModulePromise;
}

/** 把用户选的文件传到酒馆，返回可播放地址；失败抛错由面板显示 */
async function uploadRawFile(file) {
    const context = getContext();
    if (!context || typeof context.getRequestHeaders !== 'function') {
        throw new Error('取不到酒馆的请求头');
    }
    const fileExt = getExt(file.name);
    if (ALLOWED_EXT.indexOf(fileExt) === -1) {
        throw new Error('不支持的文件格式：.' + (fileExt || '未知'));
    }
    const base64 = await readBase64(file);
    const response = await fetch('/api/images/upload', {
        method: 'POST',
        headers: context.getRequestHeaders(),
        body: JSON.stringify({
            image: base64,
            format: fileExt,
            filename: 'avataranim_' + Date.now(),
            ch_name: UPLOAD_FOLDER,
        }),
    });
    if (!response.ok) {
        let detail = 'HTTP ' + response.status;
        try {
            const payload = await response.json();
            if (payload && payload.error) detail = payload.error;
        } catch (e) {
            /* 服务器没回 JSON，用状态码 */
        }
        throw new Error(detail);
    }
    const data = await response.json();
    const path = data && data.path ? String(data.path) : '';
    if (!path) throw new Error('酒馆没有返回文件路径');
    return { url: toSrc(path), isVideo: fileExt !== 'gif' };
}

/**
 * 打开「新建 / 编辑」面板，保存后写入设置。
 * @param {'avatars'|'personas'} kind
 * @param {string|null} initialKey 编辑已有绑定时传它的键
 */
async function openBind(kind, initialKey) {
    const block = settings();
    if (!block) return;
    const mod = await loadBindModule();
    if (!mod) {
        setStatus('新建面板没加载成功，刷新页面再试', true);
        return;
    }
    const items = collectItems(kind);
    if (items.length === 0) {
        setStatus(kind === 'avatars' ? '还没有可用角色' : '还没有 persona', true);
        return;
    }
    let initial = null;
    if (initialKey) {
        const existing = normalizeBinding(block[kind][initialKey]);
        if (existing) initial = { key: initialKey, url: existing.url, crop: existing.crop };
    }

    let result = null;
    try {
        result = await mod.openBindDialog({
            title: initial
                ? displayNameOf(kind, initial.key) + ' · 编辑'
                : (kind === 'avatars' ? '角色头像' : '我自己') + ' · 新建',
            items: items,
            initial: initial,
            aspectRatio: CROP_ASPECT_RATIO,
            upload: uploadRawFile,
            crop: (payload) => runCropDialog(payload.mediaUrl, payload.isVideo, payload.initialCrop),
        });
    } catch (e) {
        setStatus('面板出错了：' + (e && e.message ? e.message : '未知错误'), true);
        return;
    }
    if (!result || !result.key || !result.url) return;

    const binding = normalizeBinding({ url: result.url, crop: result.crop });
    if (!binding) {
        setStatus('保存失败：文件地址无效', true);
        return;
    }
    if (initial && initial.key && initial.key !== result.key) {
        delete block[kind][initial.key];
    }
    block[kind][result.key] = binding.crop ? { url: binding.url, crop: binding.crop } : binding.url;
    persist();
    renderLists();
    sweepAll();

    const label = displayNameOf(kind, result.key);
    setStatus('已保存「' + label + '」的头像动图', false);
    if (kind === 'avatars' && block.replaceCard) {
        try {
            await replaceCardWithFirstFrame(result.key, binding, label);
        } catch (e) {
            setStatus('已保存，但换角色卡头像失败：' + (e && e.message ? e.message : '未知错误'), true);
        }
    }
}

/* ------------------------------------------------------------------ */
/* 把角色卡头像换成动图的第一帧                                          */
/* ------------------------------------------------------------------ */

/** 加载视频，等到真的有一帧可以画出来 */
function loadVideoFrame(url) {
    return new Promise((resolve, reject) => {
        const video = document.createElement('video');
        video.muted = true;
        video.playsInline = true;
        video.setAttribute('playsinline', '');
        video.setAttribute('muted', '');
        video.preload = 'auto';
        let settled = false;
        const finish = (err) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            video.removeEventListener('loadeddata', onLoaded);
            video.removeEventListener('seeked', onSeeked);
            video.removeEventListener('error', onError);
            if (err) {
                try {
                    video.removeAttribute('src');
                    video.load();
                } catch (e) {
                    /* 忽略 */
                }
                reject(err);
                return;
            }
            resolve(video);
        };
        const onLoaded = () => {
            if (video.videoWidth && video.videoHeight) {
                finish(null);
                return;
            }
            try {
                video.currentTime = 0.01;
            } catch (e) {
                finish(new Error('读不到视频画面'));
            }
        };
        const onSeeked = () => finish(null);
        const onError = () => finish(new Error('视频无法读取，可能是浏览器不支持的编码'));
        const timer = setTimeout(() => finish(new Error('视频加载超时')), 15000);
        video.addEventListener('loadeddata', onLoaded);
        video.addEventListener('seeked', onSeeked);
        video.addEventListener('error', onError);
        video.src = url;
        try {
            video.load();
        } catch (e) {
            /* 忽略 */
        }
    });
}

/** 加载图片（gif 用它取第一帧） */
function loadImageFrame(url) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
            if (!img.naturalWidth || !img.naturalHeight) {
                reject(new Error('读不到图片画面'));
                return;
            }
            resolve(img);
        };
        img.onerror = () => reject(new Error('图片无法读取'));
        img.src = url;
    });
}

/** 按裁剪范围把源画面画到目标尺寸：先取那一块，再居中铺满，不拉伸变形 */
function drawFrameToCanvas(source, srcW, srcH, crop, targetW, targetH) {
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const c = crop || { x: 0, y: 0, w: 1, h: 1 };
    const regionX = c.x * srcW;
    const regionY = c.y * srcH;
    const regionW = c.w * srcW;
    const regionH = c.h * srcH;
    let cutW = regionW;
    let cutH = regionH;
    let cutX = regionX;
    let cutY = regionY;
    const srcRatio = regionW / regionH;
    const dstRatio = targetW / targetH;
    if (srcRatio > dstRatio) {
        cutW = regionH * dstRatio;
        cutX = regionX + (regionW - cutW) / 2;
    } else if (srcRatio < dstRatio) {
        cutH = regionW / dstRatio;
        cutY = regionY + (regionH - cutH) / 2;
    }
    ctx.drawImage(source, cutX, cutY, cutW, cutH, 0, 0, targetW, targetH);
    return canvas;
}

function canvasToBlob(canvas) {
    return new Promise((resolve, reject) => {
        if (!canvas || typeof canvas.toBlob !== 'function') {
            reject(new Error('生成图片失败'));
            return;
        }
        canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('生成图片失败'))), 'image/png');
    });
}

/** 读原头像的像素尺寸，新头像照着这个尺寸来 */
function readAvatarSize(name) {
    return new Promise((resolve) => {
        const img = new Image();
        let done = false;
        const finish = (value) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(value);
        };
        const timer = setTimeout(() => finish(null), 8000);
        img.onload = () => finish({ w: img.naturalWidth, h: img.naturalHeight });
        img.onerror = () => finish(null);
        img.src = '/characters/' + encodeURIComponent(name) + '?v=' + Date.now();
    });
}

/** 把原角色卡整份备份到酒馆图片区（png 里带着角色设定，备份它等于备份整张卡） */
async function backupAvatarFile(name) {
    const response = await fetch('/characters/' + encodeURIComponent(name) + '?v=' + Date.now(), { cache: 'reload' });
    if (!response.ok) return null;
    const blob = await response.blob();
    const base64 = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const text = String(reader.result || '');
            const comma = text.indexOf(',');
            resolve(comma >= 0 ? text.slice(comma + 1) : text);
        };
        reader.onerror = () => reject(new Error('读取原头像失败'));
        reader.readAsDataURL(blob);
    });
    const context = getContext();
    if (!context || typeof context.getRequestHeaders !== 'function') return null;
    const stamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
    const backupName = 'avatar-origin-' + stamp + '-' + Math.floor(Math.random() * 100000);
    const upload = await fetch('/api/images/upload', {
        method: 'POST',
        headers: context.getRequestHeaders(),
        body: JSON.stringify({
            image: base64,
            format: 'png',
            filename: backupName,
            ch_name: 'avatar_originals',
        }),
    });
    if (!upload.ok) return null;
    const payload = await upload.json().catch(() => null);
    return payload && payload.path ? String(payload.path) : null;
}

/** 把新图写回角色卡；角色设定由酒馆自己读出来再写回去，不会被碰 */
async function pushAvatarFile(name, blob, headers) {
    const form = new FormData();
    form.append('avatar', blob, 'avatar.png');
    form.append('avatar_url', name);
    const response = await fetch('/api/characters/edit-avatar', {
        method: 'POST',
        headers: headers,
        body: form,
    });
    return response.ok;
}

/** 让所有用到这张头像的位置重新取图，否则浏览器还用旧缓存 */
function bustAvatarCache(name) {
    const stamp = Date.now();
    const encoded = encodeURIComponent(name);
    const imgs = document.querySelectorAll('img');
    for (let i = 0; i < imgs.length; i++) {
        const img = imgs[i];
        const src = img.getAttribute('src') || '';
        const key = resolveKey(img);
        const sameByKey = !!(key && key.kind === 'avatars' && key.file === name);
        const sameBySrc = src.indexOf('/characters/' + name) === 0 || src.indexOf('/characters/' + encoded) === 0;
        if (sameByKey || sameBySrc) {
            img.setAttribute('src', '/characters/' + encoded + '?t=' + stamp);
        }
    }
}

/** 把某个角色卡的头像还原成替换前备份的原图 */
async function restoreOriginalAvatar(name, headers) {
    const block = settings();
    if (!block || !block.originals || !block.originals[name]) return false;
    const backupPath = toSrc(block.originals[name]);
    if (!backupPath) return false;
    try {
        const response = await fetch(backupPath, { cache: 'reload' });
        if (!response.ok) return false;
        const blob = await response.blob();
        const ok = await pushAvatarFile(name, blob, headers);
        if (!ok) return false;
        delete block.originals[name];
        persist();
        bustAvatarCache(name);
        return true;
    } catch (e) {
        console.warn('[头像动图] 还原原头像失败', e);
        return false;
    }
}

/** 把所有被临时替换过的角色卡头像还原 */
async function restoreAllOriginals() {
    const block = settings();
    if (!block || !block.originals) return { done: 0, total: 0 };
    const names = Object.keys(block.originals);
    if (names.length === 0) return { done: 0, total: 0 };
    const context = getContext();
    if (!context || typeof context.getRequestHeaders !== 'function') return { done: 0, total: names.length };
    const headers = context.getRequestHeaders({ omitContentType: true });
    let done = 0;
    for (const name of names) {
        if (await restoreOriginalAvatar(name, headers)) done++;
    }
    sweepAll();
    return { done: done, total: names.length };
}

/** 把所有已绑定角色的角色卡头像都换成各自动图的第一帧 */
async function applyFirstFrameToAll() {
    const block = settings();
    if (!block || !block.avatars) return { done: 0, total: 0, failed: [] };
    const table = block.avatars;
    const keys = Object.keys(table);
    const failed = [];
    let done = 0;
    let index = 0;
    for (const key of keys) {
        index++;
        const binding = normalizeBinding(table[key]);
        if (!binding) continue;
        setStatus('正在替换角色卡头像 ' + index + ' / ' + keys.length + '…', false);
        try {
            await replaceCardWithFirstFrame(key, binding, displayNameOf('avatars', key));
            done++;
        } catch (e) {
            failed.push(displayNameOf('avatars', key));
        }
    }
    sweepAll();
    return { done: done, total: keys.length, failed: failed };
}

/**
 * 把某个角色的角色卡头像换成动图的第一帧。
 * @param {string} name 角色卡文件名，例如「小美.png」
 * @param {{url: string, crop: Object|null}} binding 绑定信息
 * @param {string} label 角色名，用于提示
 */
async function replaceCardWithFirstFrame(name, binding, label) {
    const context = getContext();
    if (!context || typeof context.getRequestHeaders !== 'function') return;
    const headers = context.getRequestHeaders({ omitContentType: true });
    const isVideo = !isGifUrl(binding.url);

    setStatus('正在取「' + label + '」动图的第一帧…', false);
    const source = isVideo ? await loadVideoFrame(binding.url) : await loadImageFrame(binding.url);
    const srcW = isVideo ? source.videoWidth : source.naturalWidth;
    const srcH = isVideo ? source.videoHeight : source.naturalHeight;
    if (!srcW || !srcH) throw new Error('读不到画面尺寸');

    const original = await readAvatarSize(name);
    let targetW = original && original.w ? original.w : 512;
    let targetH = original && original.h ? original.h : 768;
    const maxH = 1024;
    if (targetH > maxH) {
        targetW = Math.max(1, Math.round((targetW * maxH) / targetH));
        targetH = maxH;
    }

    const canvas = drawFrameToCanvas(source, srcW, srcH, binding.crop || null, targetW, targetH);
    if (isVideo) {
        try {
            source.pause();
        } catch (e) {
            /* 忽略 */
        }
    }
    const blob = await canvasToBlob(canvas).catch(() => null);
    if (!blob) throw new Error('生成图片失败');

    const block = settings();
    if (!block) throw new Error('读取扩展设置失败');

    // 只备份第一次：万一之前已经替换过，originals 里存的才是真正的原图
    let backupPath = block.originals[name];
    if (!backupPath) {
        setStatus('正在备份原头像…', false);
        backupPath = await backupAvatarFile(name);
        if (!backupPath) {
            throw new Error('原头像备份失败，为保证能还原，这次不做替换');
        }
        block.originals[name] = backupPath;
        persist();
    }

    const ok = await pushAvatarFile(name, blob, headers);
    if (!ok) throw new Error('酒馆拒绝了这次替换');

    bustAvatarCache(name);
    sweepAll();
    setStatus('已临时把「' + label + '」的角色卡头像换成第一帧，取消勾选会还原原图', false);
}

function clearBinding(kind, fileKey) {
    const block = settings();
    if (!block || !block[kind] || !block[kind][fileKey]) {
        setStatus('这一项本来就没有绑定动图', true);
        return;
    }
    delete block[kind][fileKey];
    persist();
    renderLists();
    sweepAll();
    // 清除绑定等于不再用这个动图，被临时替换过的头像要还原
    if (kind === 'avatars' && block.originals && block.originals[fileKey]) {
        const context = getContext();
        if (context && typeof context.getRequestHeaders === 'function') {
            setStatus('已清除绑定，正在还原原头像…', false);
            restoreOriginalAvatar(fileKey, context.getRequestHeaders({ omitContentType: true })).then((ok) => {
                setStatus(ok ? '已清除绑定，原头像已还原' : '已清除绑定，但原头像还原失败，请刷新后重试', !ok);
            });
            return;
        }
    }
    setStatus('已清除绑定：' + fileKey, false);
}

/* ------------------------------------------------------------------ */
/* 事件与启动                                                           */
/* ------------------------------------------------------------------ */

function onStEvent() {
    if (sweepTimer) clearTimeout(sweepTimer);
    sweepTimer = setTimeout(() => {
        sweepTimer = null;
        sweepAll();
        renderLists();
    }, SWEEP_DELAY);
}

function bindEvents() {
    const context = getContext();
    if (!context || !context.eventSource || typeof context.eventSource.on !== 'function') return;
    const types = context.event_types || context.eventTypes || {};
    const wanted = ['CHAT_CHANGED', 'PERSONA_CHANGED', 'CHARACTER_PAGE_LOADED', 'CHARACTER_EDITED', 'MESSAGE_UPDATED', 'SETTINGS_LOADED_AFTER', 'APP_READY'];
    for (const name of wanted) {
        const eventName = types[name];
        if (!eventName) continue;
        try {
            context.eventSource.on(eventName, onStEvent);
        } catch (e) {
            console.warn('[头像动图] 事件绑定失败：' + name, e);
        }
    }
    // 窗口尺寸变化后头像会重新排布，几何要跟着重算
    window.addEventListener('resize', onStEvent);
}

function waitForContext(timeoutMs) {
    const limit = typeof timeoutMs === 'number' ? timeoutMs : 20000;
    return new Promise((resolve) => {
        const started = Date.now();
        const tick = () => {
            const context = getContext();
            if (context && context.extensionSettings) {
                resolve(context);
                return;
            }
            if (Date.now() - started > limit) {
                resolve(null);
                return;
            }
            setTimeout(tick, 100);
        };
        tick();
    });
}

async function boot() {
    if (booted) return;
    booted = true;
    const context = await waitForContext();
    if (!context) {
        console.warn('[头像动图] 没有找到酒馆上下文（SillyTavern.getContext），扩展未启动');
        return;
    }
    buildUI();
    bindEvents();
    startObserver();
    watchStyleChanges();
    sweepAll();
    console.log('[头像动图] 已加载');
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => { boot(); }, { once: true });
} else {
    boot();
}
