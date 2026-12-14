# 批量图片处理解码器

- `geotiff.js` 是 [GeoTIFF.js 2.1.3](https://github.com/geotiffjs/geotiff.js/tree/v2.1.3) 的 npm 浏览器构建 `dist-browser/geotiff.js`。
- `png.mjs` 由 [@jimp/pngjs 2.3.0](https://www.npmjs.com/package/@jimp/pngjs/v/2.3.0) 的 `dist/browser/index.js` 打包，导出 `decode`、`decodeFrames` 和 `readHeader`。打包使用 esbuild 0.25.12 的 `--bundle --minify --legal-comments=linked --platform=browser --format=esm`。
- `libheif.js` 和 `libheif.wasm` 来自 [libheif-js 1.23.7](https://www.npmjs.com/package/libheif-js/v/1.23.7) npm 包的 `libheif-wasm` 目录。[libheif-js 构建源码和说明](https://github.com/catdad-experiments/libheif-js)。[libheif 源码](https://github.com/strukturag/libheif)。
- `avif/` 包含 [@jsquash/avif 2.1.1](https://www.npmjs.com/package/@jsquash/avif/v/2.1.1) 的解码器文件和许可证。

解码器及许可证随站点分发，由工作线程按需加载。
