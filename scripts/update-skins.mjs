#!/usr/bin/env node
// 每日更新皮肤图鉴：从 Relink 藏品/皮肤列表拉全量，红皮=干员皮肤，刀皮=近战。
// Key 来源：环境变量 RELINK_API_KEY，或店铺 data/db.json 的 settings.relinkApiKey（不打印）。
// 用法：node scripts/update-skins.mjs [--db /opt/shop-go/data/db.json] [--out /opt/shop-go/data/skins.json]
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const dbPath = opt('--db', join(process.cwd(), 'data', 'db.json'));
const outPath = opt('--out', join(dirname(dbPath), 'skins.json'));

let key = process.env.RELINK_API_KEY || '';
if (!key) {
  try { key = JSON.parse(readFileSync(dbPath, 'utf8'))?.settings?.relinkApiKey || ''; } catch {}
}
if (!key) { console.error('未配置 Relink API Key，跳过图鉴更新'); process.exit(0); }

const rank = { '至臻': 0, '红': 1, '传说': 2, '传说典藏': 2, '史诗': 3, '史诗典藏': 3, '橙': 4, '紫': 5, '蓝': 6, '绿': 7 };
const red = [], dagger = [];
for (let page = 1; ; page++) {
  const r = await fetch(`https://relink.wiki/api/v1/df/object/collection?page=${page}&limit=2000`,
    { headers: { 'X-API-Key': key } });
  const env = await r.json().catch(() => ({}));
  if (!r.ok || env.code !== 0) { console.error('拉取图鉴失败 HTTP', r.status, env.message || ''); process.exit(1); }
  const list = env.data?.list || [];
  for (const x of list) {
    const item = { name: x.name, rare: x.rare, id: x.id };
    if (x.type === '干员皮肤') red.push(item);
    else if (x.type === '近战') dagger.push(item);
  }
  if (!list.length || page * 2000 >= (env.data?.total || 0)) break;
}
const byRare = (a, b) => (rank[a.rare] ?? 9) - (rank[b.rare] ?? 9) || a.name.localeCompare(b.name, 'zh');
red.sort(byRare); dagger.sort(byRare);
const cat = {
  updatedAt: new Date().toISOString(),
  source: 'Relink 藏品/皮肤图鉴 /api/v1/df/object/collection',
  redSkins: red, daggerSkins: dagger,
};
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath + '.tmp', JSON.stringify(cat, null, 1));
renameSync(outPath + '.tmp', outPath);
console.log(`皮肤图鉴已更新：红皮 ${red.length} 条，刀皮 ${dagger.length} 条`);
