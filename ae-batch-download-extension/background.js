/* ================================================================
 *  AE JIT 批量下载定制图 - 后台 Service Worker
 *  处理下载、PNG转换、通知
 * ================================================================ */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    switch (msg.action) {
        case 'download':
            handleDownload(msg.url, msg.filename)
                .then(() => sendResponse({ ok: true }))
                .catch(err => sendResponse({ ok: false, error: err.message }));
            return true; // 保持通道开放，等待异步响应

        case 'convertAndDownload':
            handleConvertAndDownload(msg.url, msg.filename)
                .then(() => sendResponse({ ok: true }))
                .catch(err => sendResponse({ ok: false, error: err.message }));
            return true;

        case 'notification':
            createNotification(msg.title, msg.message);
            sendResponse({ ok: true });
            break;
    }
});

/* ---- 普通下载 ---- */
async function handleDownload(url, filename) {
    await chrome.downloads.download({
        url: url,
        filename: filename,
        conflictAction: 'uniquify'
    });
}

/* ---- PNG转换后下载 ---- */
async function handleConvertAndDownload(url, filename) {
    // 1. 获取原始图片数据
    const response = await fetch(url);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const blob = await response.blob();

    // 2. 使用 OffscreenCanvas 转换为 PNG
    let bitmap;
    try {
        bitmap = await createImageBitmap(blob);
    } catch (e) {
        throw new Error('图片解码失败: ' + e.message);
    }
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();

    const pngBlob = await canvas.convertToBlob({ type: 'image/png' });
    const blobUrl = URL.createObjectURL(pngBlob);

    // 3. 使用 blob URL 下载
    try {
        await chrome.downloads.download({
            url: blobUrl,
            filename: filename,
            conflictAction: 'uniquify'
        });
    } finally {
        // 延迟释放 blob URL，确保下载已启动
        setTimeout(() => URL.revokeObjectURL(blobUrl), 30000);
    }
}

/* ---- 通知 ---- */
function createNotification(title, message) {
    chrome.notifications.create({
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon48.png'),
        title: title,
        message: message,
        priority: 2
    }).catch(err => {
        console.warn('通知创建失败:', err.message);
    });
}

console.log('AE JIT 批量下载定制图: background.js 已加载');
