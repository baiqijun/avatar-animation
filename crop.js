/**
 * 头像动图扩展 · 裁剪对话框（独立模块）
 *
 * 用法：
 *   const crop = await openCropDialog({ mediaUrl, isVideo, aspectRatio: 3 / 4 });
 *   // crop 为 { x, y, w, h } 归一化比例；用户取消时为 null
 *
 * 约定：x / y / w / h 都是相对「画面本身」的 0~1 比例。画面本身指 <img>/<video>
 * 渲染出来的那块区域（没有使用 object-fit，元素盒子就等于画面），因此比例可以
 * 直接套用到原图 / 原视频上。
 */

const STYLE_ID = 'avatar-anim-crop-style';
export const MIN_CROP_RATIO = 0.1; // 选框最小边长：画面的 10%
const LOAD_TIMEOUT_MS = 12000;
const CORNERS = ['nw', 'ne', 'sw', 'se'];

/* ================================================================== */
/* 一、纯函数：几何计算（不碰 DOM，方便单测）                            */
/* ================================================================== */

function isFiniteNumber(value) {
    return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value, min, max) {
    if (value < min) return min;
    if (value > max) return max;
    return value;
}

function assertBounds(bounds) {
    if (!bounds || !isFiniteNumber(bounds.width) || !isFiniteNumber(bounds.height)
        || bounds.width <= 0 || bounds.height <= 0) {
        throw new TypeError('bounds 必须是 { width, height } 且都为正数');
    }
}

function assertAspectRatio(aspectRatio) {
    if (!isFiniteNumber(aspectRatio) || aspectRatio <= 0) {
        throw new TypeError('aspectRatio 必须是大于 0 的数字（宽 / 高）');
    }
}

/**
 * 归一化坐标下「宽 / 高」的比值。
 * 画面像素比 aspectRatio = (w * bounds.width) / (h * bounds.height)，
 * 因此 w / h = aspectRatio * bounds.height / bounds.width。
 */
export function normalizedAspect(aspectRatio, bounds) {
    assertBounds(bounds);
    assertAspectRatio(aspectRatio);
    return (aspectRatio * bounds.height) / bounds.width;
}

/** 保持锁定比例时，选框宽度（归一化）允许的最小值（同时保证高不小于 10%）。 */
export function minNormalizedWidth(aspectRatio, bounds) {
    const ratio = normalizedAspect(aspectRatio, bounds);
    return Math.max(MIN_CROP_RATIO, MIN_CROP_RATIO * ratio);
}

function roundCrop(crop) {
    const w = Number(crop.w.toFixed(6));
    const h = Number(crop.h.toFixed(6));
    const x = Number(clamp(crop.x, 0, Math.max(0, 1 - w)).toFixed(6));
    const y = Number(clamp(crop.y, 0, Math.max(0, 1 - h)).toFixed(6));
    return { x: x, y: y, w: w, h: h };
}

/** 默认选框：居中，且在锁定比例下取最大可用范围。 */
export function createCenteredCrop(aspectRatio, bounds) {
    const ratio = normalizedAspect(aspectRatio, bounds);
    const w = ratio >= 1 ? 1 : ratio;
    const h = ratio >= 1 ? 1 / ratio : 1;
    return roundCrop({ x: (1 - w) / 2, y: (1 - h) / 2, w: w, h: h });
}

/**
 * 把任意矩形整理成「符合锁定比例 + 完全在画面内 + 不小于最小尺寸」的选框。
 * 传入的比例不匹配时，取该矩形内最大的、符合比例的范围（保持中心）。
 */
export function fitCropToRatio(crop, aspectRatio, bounds) {
    const ratio = normalizedAspect(aspectRatio, bounds);
    if (!crop || !isFiniteNumber(crop.x) || !isFiniteNumber(crop.y)
        || !isFiniteNumber(crop.w) || !isFiniteNumber(crop.h)
        || crop.w <= 0 || crop.h <= 0) {
        return createCenteredCrop(aspectRatio, bounds);
    }
    const centerX = crop.x + crop.w / 2;
    const centerY = crop.y + crop.h / 2;
    const maxWidth = Math.min(1, ratio); // 保证 h = w / ratio <= 1
    // 先按原矩形能容纳的最大比例矩形缩小，再抬到最小尺寸，最后吃掉画面边界
    let w = Math.min(crop.w, crop.h * ratio, maxWidth);
    w = Math.min(Math.max(w, minNormalizedWidth(aspectRatio, bounds)), maxWidth);
    const h = w / ratio;
    return roundCrop({ x: centerX - w / 2, y: centerY - h / 2, w: w, h: h });
}

/**
 * 拖动整体移动。delta 为归一化位移（画面宽的多少、画面高的多少）。
 * 宽高不变（比例天然锁定），位置被夹在画面内。
 */
export function computeCropFromDrag(start, delta, aspectRatio, bounds) {
    const base = fitCropToRatio(start, aspectRatio, bounds);
    const dx = delta && isFiniteNumber(delta.x) ? delta.x : 0;
    const dy = delta && isFiniteNumber(delta.y) ? delta.y : 0;
    const x = clamp(base.x + dx, 0, Math.max(0, 1 - base.w));
    const y = clamp(base.y + dy, 0, Math.max(0, 1 - base.h));
    return roundCrop({ x: x, y: y, w: base.w, h: base.h });
}

/**
 * 拖动四角缩放。corner 为 'nw' | 'ne' | 'sw' | 'se'，被拖角对面的边固定不动，
 * 比例始终锁定 aspectRatio，且不会越出画面、不会小于最小尺寸。
 * 由像素位移绝对值更大的那根轴主导缩放，另一轴自动跟随。
 */
export function computeCropFromResize(start, corner, delta, aspectRatio, bounds) {
    if (CORNERS.indexOf(corner) === -1) {
        throw new TypeError('corner 必须是 nw / ne / sw / se 之一');
    }
    const ratio = normalizedAspect(aspectRatio, bounds);
    const base = fitCropToRatio(start, aspectRatio, bounds);
    const dx = delta && isFiniteNumber(delta.x) ? delta.x : 0;
    const dy = delta && isFiniteNumber(delta.y) ? delta.y : 0;

    const signX = corner === 'ne' || corner === 'se' ? 1 : -1; // 右角向右拖变大
    const signY = corner === 'sw' || corner === 'se' ? 1 : -1; // 下角向下拖变大
    const anchorX = signX > 0 ? base.x : base.x + base.w; // 固定边：左边 / 右边
    const anchorY = signY > 0 ? base.y : base.y + base.h; // 固定边：上边 / 下边

    let w = Math.abs(dx) >= Math.abs(dy)
        ? base.w + signX * dx
        : (base.h + signY * dy) * ratio;

    const maxWidthFromX = signX > 0 ? 1 - anchorX : anchorX;
    const maxHeightFromY = signY > 0 ? 1 - anchorY : anchorY;
    const maxWidth = Math.min(maxWidthFromX, maxHeightFromY * ratio);
    const minWidth = Math.min(minNormalizedWidth(aspectRatio, bounds), maxWidth);
    w = clamp(w, minWidth, maxWidth);

    const h = w / ratio;
    const x = signX > 0 ? anchorX : anchorX - w;
    const y = signY > 0 ? anchorY : anchorY - h;
    return roundCrop({ x: x, y: y, w: w, h: h });
}

/* ================================================================== */
/* 二、样式（只注入一次，类名统一前缀）                                  */
/* ================================================================== */

const STYLE_TEXT = `
.avatar-anim-crop-mask {
    position: fixed;
    inset: 0;
    z-index: 2147483000;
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
    /* 面板比屏幕高时要能滚动，否则居中的面板会被顶出上边缘 */
    overflow-y: auto;
    overscroll-behavior: contain;
    background: rgba(0, 0, 0, 0.68);
    font-family: inherit;
}

.avatar-anim-crop-mask[open],
.avatar-anim-crop-mask:not(dialog) {
    display: flex;
}

.avatar-anim-crop-mask::backdrop {
    background: transparent;
}

.avatar-anim-crop-panel {
    box-sizing: border-box;
    display: flex;
    flex-direction: column;
    gap: 10px;
    width: auto;
    max-width: min(92vw, 880px);
    /* 高度交给外层的 mask 滚动，这里不再自己限高，避免居中时上边缘被裁掉 */
    max-height: none;
    overflow: visible;
    margin: auto;
    position: relative;
    z-index: 1;
    padding: 12px 14px 14px;
    border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
    border-radius: 10px;
    background: var(--SmartThemeBlurTintColor, rgba(24, 24, 24, 0.94));
    color: var(--SmartThemeBodyColor, #dcdcd2);
    box-shadow: 0 12px 44px rgba(0, 0, 0, 0.6);
    line-height: 1.4;
}

.avatar-anim-crop-title {
    font-weight: bold;
    font-size: 1.05em;
}

.avatar-anim-crop-hint {
    margin-top: 4px;
    font-size: 0.85em;
    opacity: 0.7;
}

.avatar-anim-crop-error {
    display: none;
    padding: 10px 12px;
    border: 1px solid rgba(255, 120, 120, 0.5);
    border-radius: 8px;
    background: rgba(120, 20, 20, 0.35);
    color: #ffd9d9;
    font-size: 0.95em;
    line-height: 1.5;
}

.avatar-anim-crop-error.avatar-anim-crop-visible {
    display: block;
}

.avatar-anim-crop-stage {
    position: relative;
    display: inline-block;
    align-self: center;
    line-height: 0;
    max-width: 100%;
}

.avatar-anim-crop-stage:not(.avatar-anim-crop-ready) .avatar-anim-crop-box {
    visibility: hidden;
}

.avatar-anim-crop-media {
    display: block;
    width: auto;
    height: auto;
    max-width: min(82vw, 820px);
    max-height: min(52dvh, 560px);
    border-radius: 6px;
    background: #000;
    -webkit-user-select: none;
    user-select: none;
    -webkit-user-drag: none;
}

.avatar-anim-crop-dim {
    position: absolute;
    background: rgba(0, 0, 0, 0.55);
    pointer-events: none;
}

.avatar-anim-crop-box {
    position: absolute;
    box-sizing: border-box;
    border: 1px solid color-mix(in srgb, currentColor 90%, transparent);
    box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.5), 0 0 12px rgba(0, 0, 0, 0.45);
    cursor: move;
    touch-action: none;
    pointer-events: auto;
}

.avatar-anim-crop-mask.avatar-anim-crop-dragging .avatar-anim-crop-box {
    cursor: grabbing;
}

.avatar-anim-crop-grid {
    position: absolute;
    background: color-mix(in srgb, currentColor 25%, transparent);
    pointer-events: none;
}

.avatar-anim-crop-grid-v1 { left: 33.333%; top: 0; bottom: 0; width: 1px; }
.avatar-anim-crop-grid-v2 { left: 66.666%; top: 0; bottom: 0; width: 1px; }
.avatar-anim-crop-grid-h1 { top: 33.333%; left: 0; right: 0; height: 1px; }
.avatar-anim-crop-grid-h2 { top: 66.666%; left: 0; right: 0; height: 1px; }

.avatar-anim-crop-handle {
    position: absolute;
    width: 20px;
    height: 20px;
    margin: 0;
    padding: 0;
    border: 1px solid rgba(0, 0, 0, 0.4);
    border-radius: 50%;
    background: currentColor;
    box-shadow: 0 0 6px rgba(0, 0, 0, 0.55);
    touch-action: none;
    z-index: 2;
}

.avatar-anim-crop-handle-nw { left: -10px; top: -10px; cursor: nwse-resize; }
.avatar-anim-crop-handle-ne { right: -10px; top: -10px; cursor: nesw-resize; }
.avatar-anim-crop-handle-sw { left: -10px; bottom: -10px; cursor: nesw-resize; }
.avatar-anim-crop-handle-se { right: -10px; bottom: -10px; cursor: nwse-resize; }

@media (pointer: coarse) {
    .avatar-anim-crop-handle {
        width: 28px;
        height: 28px;
    }
    .avatar-anim-crop-handle-nw { left: -14px; top: -14px; }
    .avatar-anim-crop-handle-ne { right: -14px; top: -14px; }
    .avatar-anim-crop-handle-sw { left: -14px; bottom: -14px; }
    .avatar-anim-crop-handle-se { right: -14px; bottom: -14px; }
}

.avatar-anim-crop-actions {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 2px;
}

.avatar-anim-crop-actions .avatar-anim-crop-btn {
    width: auto;
    flex: 0 0 auto;
    margin: 0;
    padding: 6px 16px;
    border-radius: 8px;
    border: 1px solid color-mix(in srgb, currentColor 18%, transparent);
    background-color: color-mix(in srgb, currentColor 8%, transparent);
    color: inherit;
    font-size: 0.95em;
}

.avatar-anim-crop-actions .avatar-anim-crop-btn:hover:not(:disabled) {
    background-color: color-mix(in srgb, currentColor 16%, transparent);
}

.avatar-anim-crop-actions .avatar-anim-crop-btn-primary {
    border-color: color-mix(in srgb, currentColor 28%, transparent);
    background-color: var(--crimson70a, rgba(100, 0, 0, 0.7));
    font-weight: bold;
}

.avatar-anim-crop-actions .avatar-anim-crop-btn-primary:hover:not(:disabled) {
    background-color: var(--crimson-hover, rgba(140, 20, 20, 0.85));
}

.avatar-anim-crop-actions .avatar-anim-crop-btn:disabled {
    opacity: 0.45;
    cursor: not-allowed;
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
/* 三、对话框                                                          */
/* ================================================================== */

let activeSession = null;

function normalizeOptions(options) {
    if (!options || typeof options !== 'object') {
        throw new TypeError('openCropDialog 需要一个 options 对象');
    }
    const mediaUrl = typeof options.mediaUrl === 'string' ? options.mediaUrl.trim() : '';
    if (!mediaUrl) {
        throw new TypeError('options.mediaUrl 必须是非空字符串');
    }
    const aspectRatio = Number(options.aspectRatio);
    if (!Number.isFinite(aspectRatio) || aspectRatio <= 0) {
        throw new TypeError('options.aspectRatio 必须是大于 0 的数字（宽 / 高）');
    }
    return {
        mediaUrl: mediaUrl,
        isVideo: !!options.isVideo,
        aspectRatio: aspectRatio,
        initialCrop: normalizeInitialCrop(options.initialCrop),
        title: typeof options.title === 'string' && options.title.trim()
            ? options.title.trim()
            : '选择头像范围',
    };
}

function normalizeInitialCrop(value) {
    if (!value || typeof value !== 'object') return null;
    const x = Number(value.x);
    const y = Number(value.y);
    const w = Number(value.w);
    const h = Number(value.h);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
        return null;
    }
    if (w <= 0 || h <= 0) return null;
    return { x: x, y: y, w: w, h: h };
}

function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (typeof text === 'string') node.textContent = text;
    return node;
}

function pct(value) {
    return (clamp(value, 0, 1) * 100).toFixed(4) + '%';
}

function mediaBounds(media) {
    const width = media.naturalWidth || media.videoWidth || 0;
    const height = media.naturalHeight || media.videoHeight || 0;
    if (width > 0 && height > 0) return { width: width, height: height };
    const rect = media.getBoundingClientRect();
    return { width: rect.width || 1, height: rect.height || 1 };
}

/**
 * 打开裁剪对话框。
 * @param {{ mediaUrl: string, isVideo?: boolean, aspectRatio: number,
 *           initialCrop?: {x:number,y:number,w:number,h:number}, title?: string }} options
 * @returns {Promise<{x:number,y:number,w:number,h:number} | null>}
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

export function openCropDialog(options) {
    return new Promise(function (resolve, reject) {
        let config;
        try {
            config = normalizeOptions(options);
        } catch (err) {
            reject(err);
            return;
        }

        // 同一个页面只会有一个裁剪层；旧的先收干净，避免叠加
        if (activeSession) activeSession.close(null);

        ensureStyles();

        let settled = false;
        let failed = false;
        let ready = false;
        let crop = null;
        let drag = null;
        let loadTimer = 0;

        // 用原生 <dialog> 走顶层渲染，任何祖先的层叠上下文都压不住它
        const canUseDialog = typeof document.createElement('dialog').showModal === 'function';
        const mask = document.createElement(canUseDialog ? 'dialog' : 'div');
        mask.className = 'avatar-anim-crop-mask';
        const panel = el('div', 'avatar-anim-crop-panel');
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-modal', 'true');
        panel.setAttribute('aria-label', config.title);

        const head = el('div', 'avatar-anim-crop-head');
        head.appendChild(el('div', 'avatar-anim-crop-title', config.title));
        head.appendChild(el('div', 'avatar-anim-crop-hint', '拖动选框移动 · 拖四角缩放 · Esc 取消 · Enter 确定'));

        const errorBox = el('div', 'avatar-anim-crop-error');
        errorBox.setAttribute('role', 'alert');

        const stage = el('div', 'avatar-anim-crop-stage');

        const dimTop = el('div', 'avatar-anim-crop-dim avatar-anim-crop-dim-top');
        const dimBottom = el('div', 'avatar-anim-crop-dim avatar-anim-crop-dim-bottom');
        const dimLeft = el('div', 'avatar-anim-crop-dim avatar-anim-crop-dim-left');
        const dimRight = el('div', 'avatar-anim-crop-dim avatar-anim-crop-dim-right');

        const box = el('div', 'avatar-anim-crop-box');
        box.appendChild(el('div', 'avatar-anim-crop-grid avatar-anim-crop-grid-v1'));
        box.appendChild(el('div', 'avatar-anim-crop-grid avatar-anim-crop-grid-v2'));
        box.appendChild(el('div', 'avatar-anim-crop-grid avatar-anim-crop-grid-h1'));
        box.appendChild(el('div', 'avatar-anim-crop-grid avatar-anim-crop-grid-h2'));

        const handles = {};
        for (let i = 0; i < CORNERS.length; i++) {
            const corner = CORNERS[i];
            const handle = el('div', 'avatar-anim-crop-handle avatar-anim-crop-handle-' + corner);
            handle.setAttribute('data-corner', corner);
            handles[corner] = handle;
            box.appendChild(handle);
        }

        const actions = el('div', 'avatar-anim-crop-actions');
        const resetBtn = el('button', 'menu_button avatar-anim-crop-btn', '重置');
        const cancelBtn = el('button', 'menu_button avatar-anim-crop-btn', '取消');
        const confirmBtn = el('button', 'menu_button avatar-anim-crop-btn avatar-anim-crop-btn-primary', '确定');
        resetBtn.type = 'button';
        cancelBtn.type = 'button';
        confirmBtn.type = 'button';
        actions.appendChild(resetBtn);
        actions.appendChild(cancelBtn);
        actions.appendChild(confirmBtn);

        panel.appendChild(head);
        panel.appendChild(errorBox);
        panel.appendChild(stage);
        panel.appendChild(actions);
        mask.appendChild(panel);

        const media = createMediaElement(config);
        stage.appendChild(media);
        stage.appendChild(dimTop);
        stage.appendChild(dimBottom);
        stage.appendChild(dimLeft);
        stage.appendChild(dimRight);
        stage.appendChild(box);

        /* ---------------- 渲染选中框 ---------------- */

        function applyCrop(next) {
            crop = next;
            box.style.left = pct(next.x);
            box.style.top = pct(next.y);
            box.style.width = pct(next.w);
            box.style.height = pct(next.h);
            const right = next.x + next.w;
            const bottom = next.y + next.h;
            dimTop.style.left = '0';
            dimTop.style.top = '0';
            dimTop.style.width = '100%';
            dimTop.style.height = pct(next.y);
            dimBottom.style.left = '0';
            dimBottom.style.top = pct(bottom);
            dimBottom.style.width = '100%';
            dimBottom.style.height = pct(1 - bottom);
            dimLeft.style.left = '0';
            dimLeft.style.top = pct(next.y);
            dimLeft.style.width = pct(next.x);
            dimLeft.style.height = pct(next.h);
            dimRight.style.left = pct(right);
            dimRight.style.top = pct(next.y);
            dimRight.style.width = pct(1 - right);
            dimRight.style.height = pct(next.h);
        }

        function resetCrop() {
            if (failed || !media) return;
            applyCrop(createCenteredCrop(config.aspectRatio, mediaBounds(media)));
        }

        function markReady() {
            if (ready || failed || settled) return;
            ready = true;
            clearTimer();
            if (config.initialCrop) {
                applyCrop(fitCropToRatio(config.initialCrop, config.aspectRatio, mediaBounds(media)));
            } else {
                resetCrop();
            }
            stage.classList.add('avatar-anim-crop-ready');
            confirmBtn.disabled = false;
            resetBtn.disabled = false;
        }

        function markFailed(message) {
            if (failed || settled) return;
            failed = true;
            clearTimer();
            errorBox.textContent = message;
            errorBox.classList.add('avatar-anim-crop-visible');
            stage.style.display = 'none';
            confirmBtn.disabled = true;
            resetBtn.disabled = true;
        }

        function clearTimer() {
            if (loadTimer) {
                clearTimeout(loadTimer);
                loadTimer = 0;
            }
        }

        /* ---------------- 指针拖拽 ---------------- */

        function startDrag(event, mode) {
            if (failed || !ready || settled || drag) return;
            if (event.pointerType === 'mouse' && event.button !== 0) return;
            const rect = stage.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            event.preventDefault();
            event.stopPropagation();
            const target = event.currentTarget;
            drag = {
                mode: mode,
                pointerId: event.pointerId,
                target: target,
                rect: rect,
                bounds: mediaBounds(media),
                clientX: event.clientX,
                clientY: event.clientY,
                start: { x: crop.x, y: crop.y, w: crop.w, h: crop.h },
            };
            try {
                target.setPointerCapture(event.pointerId);
            } catch (err) {
                // 捕获只是为了更顺滑；拿不到也不影响下面的 document 监听
            }
            // 监听挂在 document 上：不依赖指针捕获。手机上拖四角时手指会很快离开
            // 那个 20px 的小圆点，如果只挂在圆点上，后面的移动事件就收不到了。
            document.addEventListener('pointermove', onPointerMove, true);
            document.addEventListener('pointerup', onPointerUp, true);
            document.addEventListener('pointercancel', onPointerUp, true);
            mask.classList.add('avatar-anim-crop-dragging');
        }

        function onPointerMove(event) {
            if (!drag || event.pointerId !== drag.pointerId) return;
            event.preventDefault();
            const delta = {
                x: (event.clientX - drag.clientX) / drag.rect.width,
                y: (event.clientY - drag.clientY) / drag.rect.height,
            };
            const next = drag.mode === 'move'
                ? computeCropFromDrag(drag.start, delta, config.aspectRatio, drag.bounds)
                : computeCropFromResize(drag.start, drag.mode, delta, config.aspectRatio, drag.bounds);
            applyCrop(next);
        }

        function onPointerUp(event) {
            if (!drag || event.pointerId !== drag.pointerId) return;
            endDrag();
        }

        function endDrag() {
            if (!drag) return;
            const current = drag;
            drag = null;
            document.removeEventListener('pointermove', onPointerMove, true);
            document.removeEventListener('pointerup', onPointerUp, true);
            document.removeEventListener('pointercancel', onPointerUp, true);
            try {
                current.target.releasePointerCapture(current.pointerId);
            } catch (err) {
                // 指针已经抬起时释放会抛错，忽略即可
            }
            mask.classList.remove('avatar-anim-crop-dragging');
        }

        box.addEventListener('pointerdown', function (event) {
            startDrag(event, 'move');
        });
        for (let i = 0; i < CORNERS.length; i++) {
            const corner = CORNERS[i];
            handles[corner].addEventListener('pointerdown', function (event) {
                startDrag(event, corner);
            });
        }

        /* ---------------- 键盘 ---------------- */

        function onKeyDown(event) {
            if (settled) return;
            if (event.key === 'Escape' || event.key === 'Esc') {
                event.preventDefault();
                event.stopPropagation();
                finish(null);
                return;
            }
            if (event.key === 'Enter') {
                event.preventDefault();
                event.stopPropagation();
                if (!failed && ready) finish(currentResult());
            }
        }

        function currentResult() {
            if (!crop) return null;
            return { x: crop.x, y: crop.y, w: crop.w, h: crop.h };
        }

        /* ---------------- 生命周期 ---------------- */

        function teardownDom() {
            endDrag();
            clearTimer();
            document.removeEventListener('keydown', onKeyDown, true);
            if (config.isVideo) releaseVideo(media);
            try {
                if (typeof mask.close === 'function' && mask.open) mask.close();
            } catch (e) {
                /* 忽略 */
            }
            if (mask.parentNode) mask.parentNode.removeChild(mask);
            if (activeSession && activeSession.close === finish) activeSession = null;
        }

        function finish(result) {
            if (settled) return;
            settled = true;
            teardownDom();
            resolve(result);
        }

        // 事件绑定
        const localClickBlocker = function (event) {
            event.stopPropagation();
        };
        mask.addEventListener('cancel', function (event) {
            if (event && event.preventDefault) event.preventDefault();
            finish(null);
        });
        mask.addEventListener('click', localClickBlocker);
        mask.addEventListener('pointerdown', localClickBlocker);
        resetBtn.addEventListener('click', resetCrop);
        cancelBtn.addEventListener('click', function () {
            finish(null);
        });
        confirmBtn.addEventListener('click', function () {
            if (failed || !ready) return;
            finish(currentResult());
        });

        function pauseOnFirstFrame() {
            media.removeEventListener('playing', pauseOnFirstFrame);
            try {
                media.pause(); // 停在首帧：画面可见，又不会一直播
            } catch (err) {
                // 忽略
            }
        }

        // 媒体加载：先挂监听再赋地址，命中缓存或极快失败都不会漏掉
        if (config.isVideo) {
            media.addEventListener('loadedmetadata', markReady);
            media.addEventListener('canplay', markReady);
            media.addEventListener('playing', pauseOnFirstFrame);
            media.addEventListener('error', function () {
                markFailed('这个视频浏览器放不出来，可能是编码不支持。请换一个 mp4 / webm 再试。');
            });
            loadTimer = setTimeout(function () {
                if (!ready && !failed && !settled) {
                    markFailed('视频加载超时了，浏览器可能不支持这个视频的编码。');
                }
            }, LOAD_TIMEOUT_MS);
            media.src = config.mediaUrl;
        } else {
            media.addEventListener('load', markReady);
            media.addEventListener('error', function () {
                markFailed('这张图片加载不出来，可能是文件损坏或者链接失效。');
            });
            media.src = config.mediaUrl;
            if (media.complete && media.naturalWidth > 0) {
                // 命中缓存时 load 可能已经过去了
                markReady();
            }
        }

        confirmBtn.disabled = true;
        resetBtn.disabled = true;

        activeSession = { close: finish };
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

        if (config.isVideo) {
            tryPlay(media);
        }
    });
}

function createMediaElement(config) {
    let media;
    if (config.isVideo) {
        media = document.createElement('video');
        media.className = 'avatar-anim-crop-media';
        media.muted = true; // 静音才能自动播放；只用来显示画面
        media.loop = true;
        media.autoplay = true;
        media.playsInline = true;
        media.preload = 'auto';
        media.setAttribute('playsinline', '');
        media.setAttribute('muted', '');
        media.setAttribute('webkit-playsinline', '');
    } else {
        media = document.createElement('img');
        media.className = 'avatar-anim-crop-media';
        media.alt = '';
    }
    media.draggable = false;
    // src 由调用方在挂好 load / error 监听之后再赋值
    return media;
}

function tryPlay(media) {
    if (!media || typeof media.play !== 'function') return;
    try {
        const played = media.play();
        if (played && typeof played.catch === 'function') {
            played.catch(function () {
                // 自动播放被浏览器拦截时，首帧通常仍然可见，不当作失败
            });
        }
    } catch (err) {
        // 同上：播放失败不影响选区
    }
}

function releaseVideo(media) {
    if (!media) return;
    try {
        media.pause();
    } catch (err) {
        // 忽略
    }
    try {
        media.removeAttribute('src');
        media.removeAttribute('autoplay');
        media.load(); // 主动断开解码器，避免留下占用
    } catch (err) {
        // 忽略
    }
}
