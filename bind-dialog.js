/**
 * avatar-animation · 「新建 / 编辑头像动图绑定」弹窗
 *
 * 独立模块：纯原生 ESM、零依赖、零构建。
 * 上传与裁剪能力都由调用方通过 options 注入（本文件不 import crop.js）。
 * 模块级单例：同一时刻只允许一个绑定弹窗；重复打开会先把旧的关掉并让它 resolve(null)。
 */

/* ================================================================== */
/* 一、常量与工具                                                      */
/* ================================================================== */

const STYLE_ID = 'avatar-anim-bind-style';
const VIDEO_URL_PATTERN = /\.(mp4|webm|mov|m4v|ogv|ogg)(?:[?#].*)?$/i;

let activeSession = null;

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (typeof text === 'string') node.textContent = text;
    return node;
}

function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
}

function isVideoUrl(url) {
    return typeof url === 'string' && VIDEO_URL_PATTERN.test(url);
}

function normalizeCropValue(value) {
    if (!value || typeof value !== 'object') return null;
    const x = Number(value.x);
    const y = Number(value.y);
    const w = Number(value.w);
    const h = Number(value.h);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
    if (w <= 0 || h <= 0) return null;
    return { x: x, y: y, w: w, h: h };
}

function describeError(err) {
    if (!err) return '未知错误';
    if (typeof err === 'string' && err.trim()) return err.trim();
    if (typeof err.message === 'string' && err.message.trim()) return err.message.trim();
    return '未知错误';
}

function tryPlay(media) {
    if (!media || typeof media.play !== 'function') return;
    try {
        const played = media.play();
        if (played && typeof played.catch === 'function') {
            played.catch(function () {
                // 自动播放被浏览器拦截时首帧通常仍可见，不当作错误
            });
        }
    } catch (err) {
        // 同上
    }
}

/* ================================================================== */
/* 二、样式（只注入一次，类名统一前缀 avatar-anim-bind-）                 */
/* ================================================================== */

const STYLE_TEXT = `
.avatar-anim-bind-mask {
    position: fixed;
    inset: 0;
    z-index: 2147482000;
    /* 覆盖 <dialog> 的默认盒模型，让它铺满视口 */
    width: 100vw;
    height: 100vh;
    max-width: none;
    max-height: none;
    margin: 0;
    border: 0;
    padding: 16px;
    box-sizing: border-box;
    display: none;
    align-items: center;
    justify-content: center;
    /* 面板比屏幕高时要能滚动；配合 panel 的 margin:auto，小屏也不会把上边缘顶出屏幕 */
    overflow-y: auto;
    overscroll-behavior: contain;
    background: rgba(0, 0, 0, 0.66);
    font-family: inherit;
}

.avatar-anim-bind-mask[open],
.avatar-anim-bind-mask:not(dialog) {
    display: flex;
}

.avatar-anim-bind-mask::backdrop {
    background: transparent;
}

.avatar-anim-bind-panel {
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 10px;
    width: auto;
    min-width: 0;
    max-width: min(92vw, 660px);
    /* 高度交给外层 mask 滚动，这里不自己限高 */
    max-height: none;
    margin: auto;
    padding: 12px 14px 14px;
    border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
    border-radius: 10px;
    background: var(--SmartThemeBlurTintColor, rgba(24, 24, 24, 0.94));
    color: var(--SmartThemeBodyColor, #dcdcd2);
    box-shadow: 0 12px 44px rgba(0, 0, 0, 0.6);
    line-height: 1.4;
    font-family: inherit;
}

.avatar-anim-bind-head {
    display: flex;
    align-items: flex-start;
    gap: 8px;
}

.avatar-anim-bind-title {
    flex: 1 1 auto;
    font-weight: bold;
    font-size: 1.05em;
}

.avatar-anim-bind-panel .avatar-anim-bind-close {
    flex: 0 0 auto;
    width: 28px;
    height: 28px;
    margin: 0;
    padding: 0;
    border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
    border-radius: 8px;
    background-color: color-mix(in srgb, currentColor 8%, transparent);
    color: inherit;
    font-size: 1em;
    line-height: 1;
    cursor: pointer;
}

.avatar-anim-bind-panel .avatar-anim-bind-close:active {
    background-color: color-mix(in srgb, currentColor 20%, transparent);
}

.avatar-anim-bind-section {
    display: flex;
    flex-direction: column;
    gap: 6px;
}

.avatar-anim-bind-select {
    position: relative;
}

.avatar-anim-bind-trigger {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    box-sizing: border-box;
    width: 100%;
    margin: 0;
    padding: 8px 10px;
    border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
    border-radius: 8px;
    background: color-mix(in srgb, currentColor 10%, transparent);
    color: inherit;
    font-family: inherit;
    font-size: 0.95em;
    line-height: 1.4;
    text-align: left;
    cursor: pointer;
    transition: border-color 0.15s ease, box-shadow 0.15s ease;
}

.avatar-anim-bind-trigger:hover {
    border-color: color-mix(in srgb, currentColor 34%, transparent);
}

.avatar-anim-bind-select-open .avatar-anim-bind-trigger,
.avatar-anim-bind-trigger:focus-visible {
    outline: none;
    border-color: #6aa9ff;
    box-shadow: 0 0 0 1px rgba(106, 169, 255, 0.45);
}

.avatar-anim-bind-value {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}

.avatar-anim-bind-value-placeholder {
    opacity: 0.55;
}

.avatar-anim-bind-arrow {
    flex: 0 0 auto;
    padding-left: 10px;
    border-left: 1px solid color-mix(in srgb, currentColor 16%, transparent);
    font-size: 0.85em;
    opacity: 0.8;
    transition: transform 0.15s ease;
}

.avatar-anim-bind-select-open .avatar-anim-bind-arrow {
    transform: rotate(180deg);
}

.avatar-anim-bind-pop {
    position: absolute;
    left: 0;
    right: 0;
    top: calc(100% + 5px);
    z-index: 5;
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding: 8px;
    border: 1px solid color-mix(in srgb, currentColor 20%, transparent);
    border-radius: 8px;
    background: var(--SmartThemeBlurTintColor, #1c1c20);
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.55);
}

.avatar-anim-bind-search {
    box-sizing: border-box;
    width: 100%;
    margin: 0;
    padding: 6px 9px;
    border: 1px solid color-mix(in srgb, currentColor 16%, transparent);
    border-radius: 6px;
    background: color-mix(in srgb, currentColor 10%, transparent);
    color: inherit;
    font-size: 0.92em;
    font-family: inherit;
}

.avatar-anim-bind-search:focus {
    outline: none;
    border-color: color-mix(in srgb, currentColor 40%, transparent);
}

.avatar-anim-bind-list {
    box-sizing: border-box;
    max-height: min(30dvh, 240px);
    overflow-y: auto;
    overscroll-behavior: contain;
    border-radius: 6px;
}

.avatar-anim-bind-item {
    display: flex;
    flex-direction: column;
    gap: 1px;
    box-sizing: border-box;
    width: 100%;
    margin: 0;
    padding: 7px 10px;
    border: 0;
    border-bottom: 1px solid color-mix(in srgb, currentColor 7%, transparent);
    border-radius: 0;
    background: transparent;
    color: inherit;
    font-size: 0.95em;
    font-family: inherit;
    text-align: left;
    cursor: pointer;
}

.avatar-anim-bind-item:last-child {
    border-bottom: 0;
}

.avatar-anim-bind-item:active {
    background: color-mix(in srgb, currentColor 10%, transparent);
}

.avatar-anim-bind-item-active {
    background: color-mix(in srgb, currentColor 14%, transparent);
    box-shadow: inset 3px 0 0 var(--crimson70a, rgba(190, 60, 60, 0.9));
}

.avatar-anim-bind-item-name {
    font-weight: bold;
    word-break: break-all;
}

.avatar-anim-bind-item-sub {
    font-size: 0.82em;
    opacity: 0.65;
    word-break: break-all;
}

.avatar-anim-bind-empty {
    padding: 10px;
    font-size: 0.9em;
    opacity: 0.6;
    text-align: center;
}

.avatar-anim-bind-preview {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 4px;
}

.avatar-anim-bind-media-box {
    position: relative;
    overflow: hidden;
    border-radius: 8px;
    border: 1px solid color-mix(in srgb, currentColor 14%, transparent);
    /* 空的时候跟输入框一致；有画面时媒体自己会盖住 */
    background: color-mix(in srgb, currentColor 6%, transparent);
}

.avatar-anim-bind-media-slot {
    position: absolute;
    inset: 0;
}

.avatar-anim-bind-placeholder {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    font-size: 0.9em;
    opacity: 0.6;
    /* 跟搜索框同一种底，浅色主题下不会突然出现一块黑 */
    background: color-mix(in srgb, currentColor 8%, transparent);
    border: 1px dashed color-mix(in srgb, currentColor 20%, transparent);
    border-radius: 8px;
}

.avatar-anim-bind-media {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    display: block;
    object-fit: cover;
    object-position: center center;
    border: 0;
    border-radius: 0;
    max-width: none;
    max-height: none;
    background: transparent;
}

.avatar-anim-bind-caption {
    font-size: 0.82em;
    opacity: 0.7;
}

.avatar-anim-bind-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: center;
    gap: 8px;
}

.avatar-anim-bind-error {
    display: none;
    padding: 10px 12px;
    border: 1px solid rgba(255, 120, 120, 0.5);
    border-radius: 8px;
    background: rgba(120, 20, 20, 0.35);
    color: #ffd9d9;
    font-size: 0.95em;
    line-height: 1.5;
    word-break: break-all;
}

.avatar-anim-bind-error-visible {
    display: block;
}

.avatar-anim-bind-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 2px;
}

.avatar-anim-bind-actions .avatar-anim-bind-btn {
    width: auto;
    flex: 0 0 auto;
    margin: 0;
    padding: 6px 16px;
    border-radius: 8px;
    border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
    background-color: color-mix(in srgb, currentColor 8%, transparent);
    color: inherit;
    font-size: 0.95em;
    font-family: inherit;
}

.avatar-anim-bind-row .avatar-anim-bind-btn {
    width: auto;
    flex: 0 0 auto;
    margin: 0;
    padding: 6px 14px;
    border-radius: 8px;
    border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
    background-color: color-mix(in srgb, currentColor 8%, transparent);
    color: inherit;
    font-size: 0.95em;
    font-family: inherit;
}

.avatar-anim-bind-btn:active:not(:disabled) {
    background-color: color-mix(in srgb, currentColor 20%, transparent);
}

.avatar-anim-bind-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
}

.avatar-anim-bind-btn-primary {
    border-color: color-mix(in srgb, currentColor 28%, transparent);
    background-color: var(--crimson70a, rgba(100, 0, 0, 0.7));
    font-weight: bold;
}

.avatar-anim-bind-btn-primary:active:not(:disabled) {
    background-color: var(--crimson-hover, rgba(140, 20, 20, 0.85));
}
`;

function ensureStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = STYLE_TEXT;
    document.head.appendChild(style);
}

/* ================================================================== */
/* 三、选项归一化                                                      */
/* ================================================================== */

function normalizeItem(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const key = raw.key === undefined || raw.key === null ? '' : String(raw.key).trim();
    if (!key) return null;
    const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : key;
    const subtitle = typeof raw.subtitle === 'string' ? raw.subtitle : '';
    return { key: key, name: name, subtitle: subtitle };
}

function normalizeOptions(options) {
    if (!options || typeof options !== 'object') {
        throw new TypeError('openBindDialog 需要一个 options 对象');
    }
    if (typeof options.upload !== 'function') {
        throw new TypeError('options.upload 必须是一个函数');
    }
    if (typeof options.crop !== 'function') {
        throw new TypeError('options.crop 必须是一个函数');
    }

    const items = [];
    if (Array.isArray(options.items)) {
        for (let i = 0; i < options.items.length; i++) {
            const item = normalizeItem(options.items[i]);
            if (item) items.push(item);
        }
    }

    const initialRaw = options.initial && typeof options.initial === 'object' ? options.initial : null;
    const initialKey = initialRaw && typeof initialRaw.key === 'string' ? initialRaw.key.trim() : '';
    const initialUrl = initialRaw && typeof initialRaw.url === 'string' ? initialRaw.url.trim() : '';
    const initialCrop = initialRaw ? normalizeCropValue(initialRaw.crop) : null;
    const initialIsVideo = initialRaw && typeof initialRaw.isVideo === 'boolean'
        ? initialRaw.isVideo
        : isVideoUrl(initialUrl);
    const ratioRaw = Number(options.aspectRatio);
    const aspectRatio = Number.isFinite(ratioRaw) && ratioRaw > 0 ? ratioRaw : 3 / 4;

    return {
        title: typeof options.title === 'string' && options.title.trim() ? options.title.trim() : '绑定头像动图',
        items: items,
        initialKey: initialKey,
        initialUrl: initialUrl,
        initialCrop: initialCrop,
        initialIsVideo: initialIsVideo,
        aspectRatio: aspectRatio,
        upload: options.upload,
        crop: options.crop,
    };
}

/* ================================================================== */
/* 四、对话框                                                          */
/* ================================================================== */

/**
 * 打开「新建 / 编辑头像动图绑定」弹窗。
 * @param {{
 *   title?: string,
 *   items?: Array<{key: string, name: string, subtitle?: string}>,
 *   initial?: {key: string, url: string, crop?: object|null}|null,
 *   upload: (file: File) => Promise<{url: string, isVideo: boolean}>,
 *   crop: (payload: {mediaUrl: string, isVideo: boolean, initialCrop: object|null}) => Promise<object|null>
 * }} options
 * @returns {Promise<{key: string, url: string, crop: object|null} | null>}
 */
/** 把浮层挂进当前展开的设置抽屉：酒馆靠「点击目标有没有 .openDrawer 祖先」来决定收不收抽屉 */
function mountOverlayTarget() {
    try {
        if (typeof document.querySelector === 'function') {
            const open = document.querySelector('.drawer-content.openDrawer');
            if (open) return open;
        }
        if (typeof document.getElementById === 'function') {
            const settings = document.getElementById('extensions_settings');
            if (settings && typeof settings.closest === 'function') {
                const host = settings.closest('.drawer-content');
                if (host) return host;
            }
        }
    } catch (e) {
        /* 取不到就退回 body */
    }
    return document.body || document.documentElement;
}

export function openBindDialog(options) {
    return new Promise(function (resolve, reject) {
        let config;
        try {
            config = normalizeOptions(options);
        } catch (err) {
            reject(err);
            return;
        }

        // 模块级单例：旧面板先收干净，避免叠加
        if (activeSession) activeSession.close(null);

        ensureStyles();

        let settled = false;
        let uploading = false;
        let cropBusy = false;

        let selectedKey = config.initialKey;
        let mediaUrl = config.initialUrl;
        let isVideo = config.initialIsVideo;
        let cropValue = config.initialCrop;

        let mediaNode = null;
        let mediaIsVideo = false;

        /* ---------------- DOM 结构（顺序即用户要求的顺序） ---------------- */

        // 原生 <dialog>：顶层渲染，不会被任何祖先的层叠上下文压住
        const canUseDialog = typeof document.createElement('dialog').showModal === 'function';
        const mask = document.createElement(canUseDialog ? 'dialog' : 'div');
        mask.className = 'avatar-anim-bind-mask';
        const panel = el('div', 'avatar-anim-bind-panel');
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-modal', 'true');
        panel.setAttribute('aria-label', config.title);

        const head = el('div', 'avatar-anim-bind-head');
        const titleNode = el('div', 'avatar-anim-bind-title', config.title);
        const closeBtn = el('button', 'menu_button avatar-anim-bind-close', '✕');
        closeBtn.type = 'button';
        closeBtn.setAttribute('aria-label', '关闭');
        head.appendChild(titleNode);
        head.appendChild(closeBtn);

        // 1) 角色选择器
        const selector = el('div', 'avatar-anim-bind-section');
        const selectShell = el('div', 'avatar-anim-bind-select');
        const trigger = el('button', 'avatar-anim-bind-trigger');
        trigger.type = 'button';
        trigger.setAttribute('aria-haspopup', 'listbox');
        trigger.setAttribute('aria-expanded', 'false');
        const valueEl = el('span', 'avatar-anim-bind-value');
        valueEl.textContent = '请选择角色';
        const arrowEl = el('span', 'avatar-anim-bind-arrow fa-solid fa-chevron-down');
        arrowEl.setAttribute('aria-hidden', 'true');
        trigger.appendChild(valueEl);
        trigger.appendChild(arrowEl);

        const pop = el('div', 'avatar-anim-bind-pop');
        pop.style.display = 'none';
        const searchInput = el('input', 'avatar-anim-bind-search');
        searchInput.type = 'text';
        searchInput.setAttribute('placeholder', '输入关键词搜索…');
        searchInput.setAttribute('aria-label', '搜索角色');
        const listBox = el('div', 'avatar-anim-bind-list');
        pop.appendChild(searchInput);
        pop.appendChild(listBox);

        selectShell.appendChild(trigger);
        selectShell.appendChild(pop);
        selector.appendChild(selectShell);

        function setOpen(open) {
            const next = !!open;
            pop.style.display = next ? 'flex' : 'none';
            selectShell.className = 'avatar-anim-bind-select' + (next ? ' avatar-anim-bind-select-open' : '');
            trigger.setAttribute('aria-expanded', next ? 'true' : 'false');
            if (next) {
                try {
                    searchInput.focus({ preventScroll: true });
                } catch (e) {
                    /* 忽略 */
                }
            }
        }
        // 编辑已有绑定：角色已经定死，选择器收起来，少一屏噪音
        if (config.initialKey) {
            selector.style.display = 'none';
        }

        // 2) 预览区（在上传按钮上方；没有地址时隐藏）
        const previewWrap = el('div', 'avatar-anim-bind-preview');
        const mediaBox = el('div', 'avatar-anim-bind-media-box');
        const placeholder = el('div', 'avatar-anim-bind-placeholder', '还没有上传动图');
        const mediaSlot = el('div', 'avatar-anim-bind-media-slot');
        const caption = el('div', 'avatar-anim-bind-caption');
        mediaBox.appendChild(placeholder);
        mediaBox.appendChild(mediaSlot);
        previewWrap.appendChild(mediaBox);
        previewWrap.appendChild(caption);
        sizePreviewBox(mediaBox, config.aspectRatio);

        // 3) 上传 / 编辑范围
        const row = el('div', 'avatar-anim-bind-row');
        const uploadBtn = el('button', 'menu_button avatar-anim-bind-btn', '上传视频 / gif');
        uploadBtn.type = 'button';
        const editBtn = el('button', 'menu_button avatar-anim-bind-btn', '编辑范围');
        editBtn.type = 'button';
        editBtn.style.display = 'none';
        row.appendChild(uploadBtn);
        row.appendChild(editBtn);

        const fileInput = el('input', 'avatar-anim-bind-file');
        fileInput.type = 'file';
        fileInput.setAttribute('accept', '.mp4,.webm,.gif');
        fileInput.style.display = 'none';

        const errorBox = el('div', 'avatar-anim-bind-error');
        errorBox.setAttribute('role', 'alert');

        // 4) 底部按钮
        const actions = el('div', 'avatar-anim-bind-actions');
        const cancelBtn = el('button', 'menu_button avatar-anim-bind-btn', '取消');
        cancelBtn.type = 'button';
        const saveBtn = el('button', 'menu_button avatar-anim-bind-btn avatar-anim-bind-btn-primary', '保存');
        saveBtn.type = 'button';
        actions.appendChild(cancelBtn);
        actions.appendChild(saveBtn);

        panel.appendChild(head);
        panel.appendChild(selector);
        panel.appendChild(previewWrap);
        panel.appendChild(row);
        panel.appendChild(fileInput);
        panel.appendChild(errorBox);
        panel.appendChild(actions);
        mask.appendChild(panel);

        function sizePreviewBox(box, ratio) {
            const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1024;
            const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 768;
            const maxW = Math.min(vw * 0.82, 500);
            const maxH = Math.min(vh * 0.4, 380);
            let boxW = maxW;
            let boxH = boxW / ratio;
            if (boxH > maxH) {
                boxH = maxH;
                boxW = boxH * ratio;
            }
            box.style.width = Math.round(boxW) + 'px';
            box.style.height = Math.round(boxH) + 'px';
        }

        /* ---------------- 状态渲染 ---------------- */

        function findItem(key) {
            for (let i = 0; i < config.items.length; i++) {
                if (config.items[i].key === key) return config.items[i];
            }
            return null;
        }

        function matches(item, keyword) {
            if (!keyword) return true;
            const kw = keyword.toLowerCase();
            return item.name.toLowerCase().indexOf(kw) >= 0
                || item.subtitle.toLowerCase().indexOf(kw) >= 0
                || item.key.toLowerCase().indexOf(kw) >= 0;
        }

        function renderSelected() {
            if (selectedKey) {
                const item = findItem(selectedKey);
                valueEl.textContent = item ? item.name : selectedKey;
                valueEl.className = 'avatar-anim-bind-value';
            } else {
                valueEl.textContent = '请选择角色';
                valueEl.className = 'avatar-anim-bind-value avatar-anim-bind-value-placeholder';
            }
        }

        function renderList() {
            clearChildren(listBox);
            if (config.items.length === 0) {
                listBox.appendChild(el('div', 'avatar-anim-bind-empty', '没有可选项'));
                return;
            }
            const keyword = typeof searchInput.value === 'string' ? searchInput.value.trim() : '';
            const visible = [];
            for (let i = 0; i < config.items.length; i++) {
                if (matches(config.items[i], keyword)) visible.push(config.items[i]);
            }
            if (visible.length === 0) {
                listBox.appendChild(el('div', 'avatar-anim-bind-empty', '没有匹配项'));
                return;
            }
            for (let i = 0; i < visible.length; i++) {
                const item = visible[i];
                const className = 'avatar-anim-bind-item' + (item.key === selectedKey ? ' avatar-anim-bind-item-active' : '');
                const button = el('button', className);
                button.type = 'button';
                button.appendChild(el('div', 'avatar-anim-bind-item-name', item.name));
                if (item.subtitle) button.appendChild(el('div', 'avatar-anim-bind-item-sub', item.subtitle));
                button.addEventListener('click', function () {
                    selectItem(item.key);
                });
                listBox.appendChild(button);
            }
        }

        function renderCaption() {
            caption.textContent = cropValue ? '显示范围：已自定义' : '显示范围：整个画面';
        }

        function ensureMediaNode(wantVideo) {
            if (mediaNode && mediaIsVideo === wantVideo) return mediaNode;
            releaseMedia();
            mediaIsVideo = wantVideo;
            if (wantVideo) {
                mediaNode = document.createElement('video');
                mediaNode.className = 'avatar-anim-bind-media';
                mediaNode.muted = true; // 静音才允许自动播放
                mediaNode.loop = true;
                mediaNode.autoplay = true;
                mediaNode.playsInline = true;
                mediaNode.preload = 'metadata';
                mediaNode.setAttribute('muted', '');
                mediaNode.setAttribute('playsinline', '');
                mediaNode.setAttribute('webkit-playsinline', '');
            } else {
                mediaNode = document.createElement('img');
                mediaNode.className = 'avatar-anim-bind-media';
                mediaNode.alt = '';
            }
            mediaNode.draggable = false;
            return mediaNode;
        }

        function releaseMedia() {
            if (!mediaNode) return;
            const node = mediaNode;
            mediaNode = null;
            if (mediaIsVideo) {
                try {
                    node.pause();
                } catch (err) {
                    // 忽略
                }
                try {
                    node.removeAttribute('src');
                    node.removeAttribute('autoplay');
                    node.load(); // 主动断开解码器
                } catch (err) {
                    // 忽略
                }
            } else {
                try {
                    node.removeAttribute('src');
                } catch (err) {
                    // 忽略
                }
            }
            if (node.parentNode) node.parentNode.removeChild(node);
        }

        function renderPreview() {
            if (!mediaUrl) {
                releaseMedia();
                placeholder.style.display = 'flex';
                renderCaption();
                return;
            }
            placeholder.style.display = 'none';
            const node = ensureMediaNode(isVideo);
            if (node.parentNode !== mediaSlot) {
                clearChildren(mediaSlot);
                mediaSlot.appendChild(node);
            }
            if (node.getAttribute('src') !== mediaUrl) {
                node.setAttribute('src', mediaUrl);
                node.src = mediaUrl;
                if (isVideo) tryPlay(node);
            }
            applyPreviewCrop();
            renderCaption();
        }

        /** 预览要显示「未来真正看到的样子」：按裁剪范围放大并位移，和聊天头像一致 */
        function applyPreviewCrop() {
            if (!mediaNode) return;
            const c = cropValue;
            if (!c) {
                mediaNode.style.objectFit = 'cover';
                mediaNode.style.width = '100%';
                mediaNode.style.height = '100%';
                mediaNode.style.left = '0';
                mediaNode.style.top = '0';
                return;
            }
            const srcW = Number(mediaNode.videoWidth || mediaNode.naturalWidth || 0);
            const srcH = Number(mediaNode.videoHeight || mediaNode.naturalHeight || 0);
            const boxW = mediaBox.clientWidth || 0;
            const boxH = mediaBox.clientHeight || 0;
            if (!srcW || !srcH || !boxW || !boxH) {
                // 尺寸未就绪：先铺满，等媒体加载后再按真实比例算
                mediaNode.style.objectFit = 'fill';
                mediaNode.style.width = (100 / c.w).toFixed(4) + '%';
                mediaNode.style.height = (100 / c.h).toFixed(4) + '%';
                mediaNode.style.left = (-c.x / c.w * 100).toFixed(4) + '%';
                mediaNode.style.top = (-c.y / c.h * 100).toFixed(4) + '%';
                if (typeof mediaNode.addEventListener === 'function') {
                    const ds = mediaNode.dataset;
                    if (!ds || !ds.previewSizePending) {
                        if (ds) ds.previewSizePending = '1';
                        mediaNode.addEventListener(mediaNode.tagName === 'VIDEO' ? 'loadedmetadata' : 'load', function () {
                            if (ds) delete ds.previewSizePending;
                            try {
                                applyPreviewCrop();
                            } catch (e) {
                                /* 忽略 */
                            }
                        }, { once: true });
                    }
                }
                return;
            }
            // 与聊天里一致：整幅画面按预览框比例 cover，焦点用裁剪中心
            const cropW = c.w * srcW;
            const cropH = c.h * srcH;
            const centerX = (c.x + c.w / 2) * srcW;
            const centerY = (c.y + c.h / 2) * srcH;
            const boxRatio = boxW / boxH;
            let visW;
            let visH;
            if (srcW / srcH > boxRatio) {
                visH = srcH;
                visW = srcH * boxRatio;
            } else {
                visW = srcW;
                visH = srcW / boxRatio;
            }
            let visX = centerX - visW / 2;
            let visY = centerY - visH / 2;
            visX = Math.min(Math.max(visX, 0), Math.max(0, srcW - visW));
            visY = Math.min(Math.max(visY, 0), Math.max(0, srcH - visH));
            const scale = boxW / visW;
            mediaNode.style.objectFit = 'fill';
            mediaNode.style.width = (((srcW * scale) / boxW) * 100).toFixed(4) + '%';
            mediaNode.style.height = (((srcH * scale) / boxH) * 100).toFixed(4) + '%';
            mediaNode.style.left = ((-visX * scale) / boxW * 100).toFixed(4) + '%';
            mediaNode.style.top = ((-visY * scale) / boxH * 100).toFixed(4) + '%';
        }

        function syncUploadButton() {
            uploadBtn.textContent = uploading ? '正在上传…' : (mediaUrl ? '重新上传' : '上传视频 / gif');
        }

        function canSave() {
            return !!selectedKey && !!mediaUrl && !uploading && !cropBusy;
        }

        function updateButtons() {
            syncUploadButton();
            uploadBtn.disabled = uploading || cropBusy;
            editBtn.style.display = mediaUrl ? '' : 'none';
            editBtn.disabled = uploading || cropBusy;
            saveBtn.disabled = !canSave();
        }

        function setError(message) {
            if (!message) {
                errorBox.textContent = '';
                errorBox.className = 'avatar-anim-bind-error';
                return;
            }
            errorBox.textContent = message;
            errorBox.className = 'avatar-anim-bind-error avatar-anim-bind-error-visible';
        }

        function selectItem(key) {
            selectedKey = key;
            renderSelected();
            renderList();
            updateButtons();
            setOpen(false);
        }

        /* ---------------- 业务动作 ---------------- */

        function runCrop(initialCrop) {
            if (!mediaUrl || cropBusy || settled) return Promise.resolve();
            cropBusy = true;
            updateButtons();
            let pending;
            try {
                pending = config.crop({
                    mediaUrl: mediaUrl,
                    isVideo: isVideo,
                    initialCrop: normalizeCropValue(initialCrop),
                });
            } catch (err) {
                cropBusy = false;
                setError('裁剪失败：' + describeError(err));
                updateButtons();
                return Promise.resolve();
            }
            return Promise.resolve(pending).then(function (result) {
                if (settled) return;
                // null / 非法返回值一律按「用户取消」处理：保持原范围，不报错
                const next = normalizeCropValue(result);
                if (next) {
                    cropValue = next;
                    renderCaption();
                    applyPreviewCrop();
                }
            }, function (err) {
                if (!settled) setError('裁剪失败：' + describeError(err));
            }).then(function () {
                cropBusy = false;
                if (!settled) updateButtons();
            });
        }

        function handleFile(file) {
            if (!file || uploading || settled) return Promise.resolve();
            uploading = true;
            setError('');
            updateButtons();

            let pending;
            try {
                pending = config.upload(file);
            } catch (err) {
                pending = Promise.reject(err);
            }

            return Promise.resolve(pending).then(function (result) {
                if (settled) return;
                const url = result && typeof result.url === 'string' ? result.url.trim() : '';
                uploading = false;
                if (!url) {
                    setError('上传失败：没有拿到可播放的地址');
                    updateButtons();
                    return;
                }
                mediaUrl = url;
                isVideo = !!(result && result.isVideo);
                cropValue = null;
                updateButtons();
                renderPreview();
                // 「上传并编辑」：传完立刻让用户框选一次
                return runCrop(null);
            }, function (err) {
                if (settled) return;
                uploading = false;
                updateButtons();
                setError('上传失败：' + describeError(err));
            });
        }

        function close(result) {
            if (settled) return;
            settled = true;
            document.removeEventListener('keydown', onKeyDown, true);
            document.removeEventListener('pointerdown', onDocPointer, true);
            releaseMedia();
            try {
                if (typeof mask.close === 'function' && mask.open) mask.close();
            } catch (e) {
                /* 忽略 */
            }
            if (mask.parentNode) mask.parentNode.removeChild(mask);
            if (activeSession && activeSession.close === close) activeSession = null;
            resolve(result === undefined ? null : result);
        }

        function save() {
            if (settled || !canSave()) return;
            close({
                key: selectedKey,
                url: mediaUrl,
                crop: cropValue ? { x: cropValue.x, y: cropValue.y, w: cropValue.w, h: cropValue.h } : null,
            });
        }

        function onKeyDown(event) {
            const key = event && event.key;
            // 裁剪层在打开期间自己处理 Esc / Enter，这里让路
            if (cropBusy) return;
            if (key === 'Escape' || key === 'Esc') {
                if (event.preventDefault) event.preventDefault();
                close(null);
                return;
            }
            if (key === 'Enter') {
                if (uploading) return;
                const target = event.target;
                const tag = target && target.tagName ? String(target.tagName).toUpperCase() : '';
                if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)) return;
                if (!canSave()) return;
                if (event.preventDefault) event.preventDefault();
                save();
            }
        }

        /* ---------------- 绑定事件 ---------------- */

        mask.addEventListener('cancel', function (event) {
            if (event && event.preventDefault) event.preventDefault();
            if (!cropBusy) close(null);
        });
        closeBtn.addEventListener('click', function () {
            close(null);
        });
        cancelBtn.addEventListener('click', function () {
            close(null);
        });
        saveBtn.addEventListener('click', function () {
            save();
        });
        // 弹窗内的点击不要冒到酒馆那边：它可能把「点到别处」当成收起设置面板的信号
        const localClickBlocker = function (event) {
            if (event && event.stopPropagation) event.stopPropagation();
        };
        mask.addEventListener('click', localClickBlocker);
        mask.addEventListener('pointerdown', localClickBlocker);

        trigger.addEventListener('click', function (event) {
            if (event && event.stopPropagation) event.stopPropagation();
            setOpen(pop.style.display === 'none');
        });
        const onDocPointer = function (event) {
            if (!pop.style.display || pop.style.display === 'none') return;
            const target = event && event.target;
            if (target && selectShell.contains && selectShell.contains(target)) return;
            setOpen(false);
        };
        document.addEventListener('pointerdown', onDocPointer, true);
        searchInput.addEventListener('input', function () {
            renderList();
        });
        uploadBtn.addEventListener('click', function () {
            if (uploading || cropBusy) return;
            fileInput.click();
        });
        editBtn.addEventListener('click', function () {
            if (uploading || cropBusy || !mediaUrl) return;
            runCrop(cropValue);
        });
        fileInput.addEventListener('change', function () {
            const files = fileInput.files;
            const file = files && files.length ? files[0] : null;
            fileInput.value = ''; // 允许再次选同一个文件
            if (!file) return;
            handleFile(file).catch(function (err) {
                if (!settled) setError('上传失败：' + describeError(err));
            });
        });

        /* ---------------- 启动 ---------------- */

        renderSelected();
        renderList();
        renderPreview();
        updateButtons();

        activeSession = { close: close };
        document.addEventListener('keydown', onKeyDown, true);
        mountOverlayTarget().appendChild(mask);
        if (typeof mask.showModal === 'function') {
            try {
                // 优先用非模态显示：模态会抢走焦点并把页面其余部分设为惰性，
                // 酒馆的设置抽屉会因此收起，关掉弹窗后就回不到扩展页了
                if (typeof mask.show === 'function') {
                    mask.show();
                } else {
                    mask.showModal();
                }
            } catch (e) {
                try {
                    mask.showModal();
                } catch (err) {
                    /* 退化成普通浮层 */
                }
            }
        }
    });
}
