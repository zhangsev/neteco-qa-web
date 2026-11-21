#!/usr/bin/env node
// 生成部署目录 dist/：拷贝 public/，把 config.js 设为真实模式，并给静态资源加版本号避免浏览器缓存旧版本。
//   node scripts/build.mjs              → dist/（mode=real）
//   node scripts/build.mjs --mode mock  → 内网静态预览用（不连后端）
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'public');
const out = path.join(root, 'dist');
const i = process.argv.indexOf('--mode');
const mode = i > 0 ? process.argv[i + 1] : 'real';
if (!['mock', 'real'].includes(mode)) { console.error('--mode 只能是 mock 或 real'); process.exit(1); }

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(src, out, { recursive: true });

// 版本号 = 资源内容哈希
const hash = crypto.createHash('sha256');
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).forEach((e) => {
  const p = path.join(d, e.name);
  if (e.isDirectory()) walk(p); else hash.update(fs.readFileSync(p));
});
walk(src);
const ver = hash.digest('hex').slice(0, 10);

// ES module 之间的相对 import 也带版本号，保证整体一致更新
for (const f of fs.readdirSync(path.join(out, 'js'))) {
  const p = path.join(out, 'js', f);
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/from '(\.{1,2}\/[^']+\.js)'/g, `from '$1?v=${ver}'`));
}
const idx = path.join(out, 'index.html');
fs.writeFileSync(idx, fs.readFileSync(idx, 'utf8')
  .replace(/(href|src)="((?:css|js|vendor)\/[^"]+)"/g, `$1="$2?v=${ver}"`));

const cfg = path.join(out, 'config.js');
const cfgText = fs.readFileSync(cfg, 'utf8').replace(/^(\s*)mode:\s*'(mock|real)'/m, `$1mode: '${mode}'`);
// 校验：真正生效的 mode 必须是目标值
const probe = {}; new Function('window', cfgText)(probe);
if (probe.NETECO_QA_CONFIG?.mode !== mode) { console.error('config.js 中未找到 mode 配置行'); process.exit(1); }
fs.writeFileSync(cfg, cfgText);
fs.writeFileSync(path.join(out, 'VERSION'), `${ver}\n${new Date().toISOString()}\nmode=${mode}\n`);

console.log(`dist/ 已生成  version=${ver}  mode=${mode}`);
