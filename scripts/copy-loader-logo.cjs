// scratch-gui 的加载动画补丁（loader.jsx）引用了 node_modules 内的 logo.png。
// 每次 install / patch-package 后都必须覆盖为当前的 art/icon.png（带透明边距裁切的
// 统一 Logo 图标版），否则 node_modules 里残留的旧 logo.png 不会被刷新。
const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, '..', 'art', 'icon.png');
const destDir = path.join(__dirname, '..', 'node_modules', 'scratch-gui', 'src', 'components', 'loader');
const dest = path.join(destDir, 'logo.png');

try {
    if (fs.existsSync(src) && fs.existsSync(destDir)) {
        fs.copyFileSync(src, dest);
        console.log('[copy-loader-logo] art/icon.png -> node_modules/scratch-gui/src/components/loader/logo.png');
    }
} catch (err) {
    console.warn('[copy-loader-logo] failed:', err.message);
}
