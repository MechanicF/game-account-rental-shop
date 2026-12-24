#!/usr/bin/env node
// 更新三角洲行动游戏数据（delta-force-core，MIT）
// 用法：node scripts/update-df.mjs [--out <path>] [--force]
// 查 npm latest 版本，与目标 df.json 的 version 比对，新版才下载转换；
// 失败非零退出且不破坏旧文件（先写临时文件再 rename）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
let out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'df.json');
let force = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--out' && args[i + 1]) out = path.resolve(args[++i]);
  else if (args[i] === '--force') force = true;
  else { console.error('未知参数:', args[i]); process.exit(2); }
}

async function fetchOk(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(`请求失败 ${r.status} ${url}`);
  return r;
}

try {
  const meta = await (await fetchOk('https://registry.npmjs.org/delta-force-core/latest')).json();
  const version = meta.version;
  const tarball = meta.dist?.tarball;
  if (!version || !tarball) throw new Error('npm 元数据缺少 version/tarball');

  let cur = null;
  try { cur = JSON.parse(fs.readFileSync(out, 'utf8')).version; } catch {}
  if (!force && cur === version) {
    console.log(`[df] 已是最新版 ${version}，跳过`);
    process.exit(0);
  }
  console.log(`[df] 更新 ${cur || '(无)'} -> ${version}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'df-core-'));
  try {
    const tgz = path.join(tmp, 'pkg.tgz');
    fs.writeFileSync(tgz, Buffer.from(await (await fetchOk(tarball)).arrayBuffer()));
    execFileSync('tar', ['xzf', tgz, '-C', tmp], { stdio: 'inherit' });
    const base = path.join(tmp, 'package', 'dist', 'data');
    const imp = async (f, name) => (await import(pathToFileURL(path.join(base, f)).href))[name];
    const data = {
      version,
      updatedAt: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
      source: `delta-force-core@${version} (MIT)`,
      operators: await imp('operators.js', 'OPERATORS'),
      weapons: await imp('weapons/index.js', 'WEAPONS'),
      equipment: await imp('equipment.js', 'EQUIPMENT'),
      ammo: await imp('ammo.js', 'AMMO'),
      items: await imp('items.js', 'ITEMS'),
      attachments: await imp('attachments.js', 'ATTACHMENTS'),
    };
    const nOps = data.operators.reduce((n, c) => n + c.operators.length, 0);
    const nWp = data.weapons.reduce((n, c) => n + c.weapons.length, 0);
    if (!nOps || !nWp || !data.items.length || !data.attachments.length) {
      throw new Error(`数据校验失败 operators=${nOps} weapons=${nWp} items=${data.items.length} attachments=${data.attachments.length}`);
    }
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const tmpOut = `${out}.tmp-${process.pid}`;
    fs.writeFileSync(tmpOut, JSON.stringify(data));
    fs.renameSync(tmpOut, out);
    console.log(`[df] 已写入 ${out}：干员 ${nOps} / 武器 ${nWp} / 配件 ${data.attachments.length} / 物品 ${data.items.length}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
} catch (e) {
  console.error('[df] 更新失败:', e.message);
  process.exit(1);
}
