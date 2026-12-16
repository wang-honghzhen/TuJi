import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const releaseDir = path.join(root, 'release');

if (!existsSync(releaseDir)) {
  console.error('未找到 release 目录，请先构建安装包。');
  process.exit(1);
}

const version = String(pkg.version ?? '').trim();
const installers = readdirSync(releaseDir)
  .filter(name => name === `Tuji-${version}-win-x64-setup.exe`)
  .sort();

if (!installers.length) {
  console.error(`release 目录中未找到当前版本 (${version}) 的安装包 .exe 文件。`);
  process.exit(1);
}

const source = `Tuji-${version}-source.zip`;
const files = existsSync(path.join(releaseDir, source)) ? [...installers, source] : installers;
const lines = [];
for (const name of files) {
  const fullPath = path.join(releaseDir, name);
  const sha256 = createHash('sha256').update(readFileSync(fullPath)).digest('hex');
  lines.push(`${sha256}  ${name}`);
}

const outputPath = path.join(releaseDir, 'SHA256SUMS.txt');
writeFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
console.log(`已生成发布校验文件：${outputPath}`);
for (const line of lines) console.log(`  ${line}`);
