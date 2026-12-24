'use strict';
/* Go 版安全回归测试：编译 Go 二进制到临时目录（不带 public/，验证 embed），
 * 跑与 test/check.js 相同的 22 项断言，外加 Node 数据兼容测试。
 * 运行：node test/check-go.js（需 go 在 PATH，或设 GO=/path/to/go） */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-go-test-'));
const { execFileSync } = require('node:child_process');
execFileSync(process.env.GO || 'go', ['build', '-trimpath', '-ldflags=-s -w', '-o', path.join(tmp, 'shop'), '.'],
  { cwd: ROOT, stdio: 'inherit', env: Object.assign({}, process.env, { GOTOOLCHAIN: 'local' }) });

const PORT = 18000 + Math.floor(Math.random() * 2000);
const BASE = 'http://127.0.0.1:' + PORT;
let child = spawn(path.join(tmp, 'shop'), [], {
  cwd: tmp, env: Object.assign({}, process.env, { PORT: String(PORT), HOST: '127.0.0.1' }),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
child.stdout.on('data', (d) => { log += d; });
child.stderr.on('data', (d) => { log += d; });

let pass = 0, fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('  ok -', name); }
  else { fail++; console.log('  FAIL -', name); }
}
async function req(method, p, body, headers) {
  const r = await fetch(BASE + p, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (e) {}
  return { status: r.status, json, text, cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  try {
    for (let i = 0; i < 50; i++) {
      try { const r = await req('GET', '/api/health'); if (r.status === 200) break; } catch (e) {}
      await sleep(200);
    }

    console.log('[1] 默认密码服务端强制改密');
    let r = await req('POST', '/api/admin/login', { username: 'admin', password: 'admin123' });
    ok(r.status === 200 && r.json.mustChangePassword === true, '默认密码可登录且标记 mustChangePassword');
    const c1 = { Cookie: r.cookie };
    r = await req('PUT', '/api/admin/settings', { storeName: 'x' }, c1);
    ok(r.status === 403, '默认密码下改设置被服务端拒绝 (403)');
    r = await req('POST', '/api/admin/products', { name: 'x' }, c1);
    ok(r.status === 403, '默认密码下新增商品被拒绝 (403)');
    r = await req('POST', '/api/admin/password', { old: 'admin123', new: 'test-pass-123' }, c1);
    ok(r.status === 200, '改密码接口放行');
    r = await req('PUT', '/api/admin/settings', { storeName: '测试店' }, c1);
    ok(r.status === 200, '改密后后台接口恢复');

    console.log('[2] phone/coinRate/deposit 永不下发前台');
    r = await req('POST', '/api/admin/products',
      { name: '测试号', fields: { level: '60', phone: '13800001111', coinRate: '1:100', deposit: '50', coins: '100M' } }, c1);
    ok(r.status === 200, '新增带 phone 的商品');
    r = await req('GET', '/api/store');
    ok(!r.text.includes('13800001111'), '/api/store 不含联系电话');
    ok(!r.text.includes('coinRate') && !r.text.includes('deposit'), '/api/store 不含比例/押金字段');
    r = await req('GET', '/');
    ok(!r.text.includes('13800001111'), '首页 __BOOT 不含联系电话');

    console.log('[3] 备份/快照脱敏');
    const secret = 'webdav-secret-xyz';
    r = await req('PUT', '/api/admin/settings',
      { webdav: { enabled: true, url: 'https://dav.example.com/dav', username: 'u', password: secret, remoteDir: 'shop-backups' } }, c1);
    ok(r.status === 200, '保存 WebDAV 配置');
    r = await req('GET', '/api/admin/backup', undefined, c1);
    ok(r.status === 200 && !r.text.includes(secret), '导出备份不含 WebDAV 密码');
    ok(!r.text.includes('"hash"') && !r.text.includes('"salt"'), '导出备份不含管理员哈希/盐');
    const payload = r.json;
    r = await req('POST', '/api/admin/restore', payload, c1);
    ok(r.status === 200, '用脱敏备份恢复成功');
    r = await req('GET', '/api/admin/state', undefined, c1);
    ok(r.json.settings.webdav.hasPassword === true, '恢复后 WebDAV 密码沿用现值（hasPassword）');
    const bkDir = path.join(tmp, 'data', 'backups');
    const bkFiles = fs.readdirSync(bkDir).filter((f) => f.endsWith('.json'));
    const bkText = bkFiles.map((f) => fs.readFileSync(path.join(bkDir, f), 'utf8')).join('\n');
    ok(bkFiles.length > 0 && !bkText.includes(secret), '本地快照文件不含 WebDAV 密码');
    const dbMode = fs.statSync(path.join(tmp, 'data', 'db.json')).mode & 0o777;
    ok(dbMode === 0o600, 'db.json 权限 0600 (got ' + dbMode.toString(8) + ')');

    console.log('[4] 反代真实 IP 限流（XFF 从右数跳）');
    for (let i = 0; i < 10; i++) {
      await req('POST', '/api/admin/login', { username: 'admin', password: 'wrong' },
        { 'X-Forwarded-For': '9.9.9.9, 1.2.3.4' });
    }
    r = await req('POST', '/api/admin/login', { username: 'admin', password: 'test-pass-123' },
      { 'X-Forwarded-For': '8.8.8.8, 1.2.3.4' });
    ok(r.status === 429, '预置假 XFF 第一跳绕不过限流（仍按 1.2.3.4 锁定）');
    r = await req('POST', '/api/admin/login', { username: 'admin', password: 'test-pass-123' },
      { 'X-Forwarded-For': '5.6.7.8' });
    ok(r.status === 200, '不同真实 IP 不受牵连，可正常登录');

    console.log('[5] 输入清洗收紧');
    r = await req('POST', '/api/admin/products',
      { name: 'svg号', image: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', fields: {} }, c1);
    ok(r.status === 200, '新增带 svg data 图片的商品');
    r = await req('GET', '/api/admin/state', undefined, c1);
    const svgProd = (r.json.products || []).find((p) => p.name === 'svg号');
    ok(!!svgProd && !svgProd.image, 'svg data 图片被拒绝');
    r = await req('POST', '/api/apply',
      { name: '申请人', contact: 'wx1', fields: JSON.parse('{"__proto__":"x","level":"60"}') });
    ok(r.status === 200, '自助上架提交成功');
    r = await req('GET', '/api/admin/state', undefined, c1);
    const pend = (r.json.pending || [])[0] || {};
    ok(!pend.fields || !Object.prototype.hasOwnProperty.call(pend.fields, '__proto__'), '__proto__ 字段被剔除');

    console.log('[6] Node 数据兼容：Node 版 db.json（含改过的密码哈希）Go 版可登录');
    const nodeTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-node-compat-'));
    fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(nodeTmp, 'server.js'));
    fs.cpSync(path.join(ROOT, 'public'), path.join(nodeTmp, 'public'), { recursive: true });
    const NPORT = PORT + 5000;
    const nodeChild = spawn(process.execPath, ['server.js'], {
      cwd: nodeTmp, env: Object.assign({}, process.env, { PORT: String(NPORT), HOST: '127.0.0.1' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const nreq = async (method, p, body, headers) => {
        const r = await fetch('http://127.0.0.1:' + NPORT + p, {
          method, headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: r.status, json: await r.json().catch(() => null),
                 cookie: (r.headers.get('set-cookie') || '').split(';')[0] };
      };
      for (let i = 0; i < 50; i++) {
        try { const rr = await nreq('GET', '/api/health'); if (rr.status === 200) break; } catch (e) {}
        await sleep(200);
      }
      let nr = await nreq('POST', '/api/admin/login', { username: 'admin', password: 'admin123' });
      nr = await nreq('POST', '/api/admin/password', { old: 'admin123', new: 'node-pass-123' }, { Cookie: nr.cookie });
      ok(nr.status === 200, 'Node 版改密成功，生成 scrypt 哈希');
    } finally { nodeChild.kill(); }
    await sleep(300);
    child.kill(); await sleep(300);
    fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
    fs.copyFileSync(path.join(nodeTmp, 'data', 'db.json'), path.join(tmp, 'data', 'db.json'));
    fs.rmSync(nodeTmp, { recursive: true, force: true });
    child = spawn(path.join(tmp, 'shop'), [], {
      cwd: tmp, env: Object.assign({}, process.env, { PORT: String(PORT), HOST: '127.0.0.1' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });
    for (let i = 0; i < 50; i++) {
      try { const rr = await req('GET', '/api/health'); if (rr.status === 200) break; } catch (e) {}
      await sleep(200);
    }
    r = await req('POST', '/api/admin/login', { username: 'admin', password: 'node-pass-123' });
    ok(r.status === 200 && r.json.mustChangePassword === false, 'Go 版用 Node 版密码哈希登录成功');
    r = await req('GET', '/');
    ok(r.status === 200 && r.text.includes('__BOOT'), 'embed 前端首页可达（临时目录无 public/）');

    console.log('\n结果: ' + pass + ' passed, ' + fail + ' failed');
    if (fail) { console.log(log); process.exitCode = 1; }
  } catch (e) {
    console.error(e); console.log(log); process.exitCode = 1;
  } finally {
    child.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})();
