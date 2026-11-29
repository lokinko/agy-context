'use strict';

const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

async function build() {
  const rootDir = __dirname;
  const srcDir = path.join(rootDir, 'src');
  const distDir = path.join(rootDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });

  const uiBuild = await esbuild.build({
    entryPoints: [path.join(srcDir, 'app.js')],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['es2020'],
    minify: false,
    write: false
  });
  const jsCode = uiBuild.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
  const cssCode = fs.readFileSync(path.join(srcDir, 'app.css'), 'utf8').replace(/<\/style>/gi, '<\\/style>');
  const htmlTemplate = fs.readFileSync(path.join(srcDir, 'app.html'), 'utf8');

  const bundledHtml = htmlTemplate
    .replace('<!-- INLINE_STYLE -->', () => `<style>\n${cssCode}\n</style>`)
    .replace('<!-- INLINE_SCRIPT -->', () => `<script>\n${jsCode}\n</script>`);

  const outHtmlPath = path.join(distDir, 'app.html');
  fs.writeFileSync(outHtmlPath, bundledHtml, 'utf8');

  const outServerPath = path.join(distDir, 'server.cjs');
  await esbuild.build({
    entryPoints: [path.join(srcDir, 'server.js')],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: ['node18'],
    outfile: outServerPath,
    external: ['original-fs', './authBootstrap', '@electron/asar', 'asar'],
    minify: false
  });

  const htmlSize = Buffer.byteLength(bundledHtml, 'utf8');
  const serverSize = fs.statSync(outServerPath).size;
  console.log(`[build:mcp-app] app.html (${htmlSize} bytes), server.cjs (${serverSize} bytes)`);
  return { outHtmlPath, outServerPath, htmlSize, serverSize };
}

if (require.main === module) {
  build().catch(err => {
    console.error('[build:mcp-app] failed:', err?.stack || err?.message || err);
    process.exit(1);
  });
}

module.exports = { build };
