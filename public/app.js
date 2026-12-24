'use strict';
/* ============================================================
 * 三角洲租号店前端（重写版，零依赖原生 JS）
 * 结构：基础工具 → 字段定义 → 前台橱窗 → 自助上架 → 扫码核实
 *       → 后台（商品/待审/表单） → 设置（字段管理/客服/公告/协议/
 *         Relink/游戏数据/备份/WebDAV）
 * ============================================================ */

/* ---------------- 基础工具 ---------------- */
const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const ADMIN_MODE = document.body.classList.contains('admin-mode');

const store = { settings: {}, products: [], pending: [], mustChangePassword: false };

async function api(path, opts) {
  const o = Object.assign({}, opts || {});
  o.headers = Object.assign({ 'Content-Type': 'application/json' }, o.headers || {});
  let res;
  try { res = await fetch(path, o); }
  catch (e) { throw new Error('网络连接失败，请刷新重试'); }
  let data = null;
  try { data = await res.json(); } catch (e) { /* 非 JSON 响应 */ }
  if (!res.ok) throw new Error((data && data.msg) || ('请求失败（' + res.status + '）'));
  return data;
}

let toastTimer = null;
function toast(msg) {
  const t = $('toast'); if (!t) return;
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
}

function copyText(text, okMsg) {
  const done = () => toast(okMsg || ('已复制：' + text));
  const fallback = () => {
    const ta = document.createElement('textarea');
    ta.value = text; ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请手动长按复制'); }
    ta.remove();
  };
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(done).catch(fallback);
  } else fallback();
}

function maskName(name) {
  const s = String(name == null ? '' : name).trim();
  if (s.length <= 1) return s;
  if (s.length === 2) return s[0] + '*';
  return s[0] + '*'.repeat(s.length - 2) + s[s.length - 1];
}
const fmtSize = n => !n ? '0 KB' : n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
function formatTime(t) {
  const d = new Date(t), p = x => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
const findProduct = id => store.products.find(p => p.id === id);

/* 富文本白名单清洗（公告/协议） */
const SANITIZE_ALLOWED = { B:1,STRONG:1,I:1,EM:1,U:1,S:1,BR:1,P:1,DIV:1,SPAN:1,H1:1,H2:1,H3:1,H4:1,H5:1,H6:1,UL:1,OL:1,LI:1,BLOCKQUOTE:1,CODE:1,PRE:1,HR:1,SMALL:1,SUB:1,SUP:1,A:1,FONT:1 };
const SANITIZE_ATTRS = { '*':['title'], A:['href','target','rel'], FONT:['color','size'], DIV:['style'], SPAN:['style'], P:['style'] };
function sanitizeHTML(html) {
  const doc = new DOMParser().parseFromString('<div id="__root">' + String(html || '') + '</div>', 'text/html');
  const root = doc.getElementById('__root');
  if (!root) return '';
  (function clean(node) {
    [...node.childNodes].forEach(child => {
      if (child.nodeType === 3) return;
      if (child.nodeType !== 1) { child.remove(); return; }
      const tag = child.tagName.toUpperCase();
      if (!SANITIZE_ALLOWED[tag]) { child.replaceWith(doc.createTextNode(child.textContent || '')); return; }
      [...child.attributes].forEach(attr => {
        const n = attr.name.toLowerCase(), v = String(attr.value || '').trim();
        const allowed = (SANITIZE_ATTRS['*'] || []).includes(n) || (SANITIZE_ATTRS[tag] || []).includes(n);
        const safeUrl = !/^(javascript|vbscript|data):/i.test(v.replace(/[\s\x00-\x1f]/g, ''));
        const safeStyle = n !== 'style' || !/(expression|javascript:|url\s*\(|@import|behavior)/i.test(v);
        if (!allowed || !safeUrl || !safeStyle) { child.removeAttribute(attr.name); return; }
        if (n === 'href' && tag === 'A') {
          child.setAttribute('rel', 'noopener noreferrer');
          if (/^https?:/i.test(v)) child.setAttribute('target', '_blank');
        }
      });
      clean(child);
    });
  })(root);
  return root.innerHTML;
}

/* ---------------- 弹窗 ---------------- */
function openModal(html, opts) {
  const root = $('modalRoot');
  root.innerHTML = '<div class="modal-back" id="modalBack"><div class="modal-card' + ((opts && opts.wide) ? ' wide' : '') + '" role="dialog" aria-modal="true">' + html + '</div></div>';
  const back = $('modalBack');
  back.addEventListener('click', e => { if (e.target === back && !(opts && opts.lock)) closeModal(); });
  return back.querySelector('.modal-card');
}
function closeModal() { $('modalRoot').innerHTML = ''; stopVerifyPoll(); }
const modalHead = title => '<div class="modal-head"><h3>' + esc(title) + '</h3><button type="button" class="modal-close" data-close aria-label="关闭">✕</button></div>';
document.addEventListener('click', e => { if (e.target.closest('[data-close]')) closeModal(); });

/* ---------------- 商品字段定义 ---------------- */
const DEFAULT_FIELDS = [
  { key:'level',       label:'账号等级',           short:'等级',        placeholder:'如：60' },
  { key:'rank',        label:'游戏段位',           short:'段位',        placeholder:'如：三角洲巅峰8' },
  { key:'kd',          label:'机密/绝密KD',        short:'机密/绝密KD', placeholder:'如：2.8/1' },
  { key:'coins',       label:'哈夫币量',           short:'哈夫币',      placeholder:'如：249M' },
  { key:'coinRate',    label:'哈夫币比例',         short:'哈夫币比例',  adminOnly:true, placeholder:'如：1:100' },
  { key:'armor',       label:'六甲数量',           short:'六甲',        note:'另结2元/件，不填默认无', placeholder:'如：6' },
  { key:'helm',        label:'六头数量',           short:'六头',        note:'另结1元/件，不填默认无', placeholder:'如：10' },
  { key:'aw',          label:'aw子弹数量',         short:'aw子弹',      note:'另结0.8元/发，不填默认无', placeholder:'如：146' },
  { key:'stamina',     label:'体力等级',           short:'体力',        placeholder:'如：满' },
  { key:'load',        label:'负重等级',           short:'负重',        placeholder:'如：满' },
  { key:'insurance',   label:'保险',               short:'保险',        note:'体验卡标明格数+几天+几张', placeholder:'如：9格' },
  { key:'redSkins',    label:'红皮',               short:'红皮',        wide:true, type:'skins', skins:true, multi:true, catalog:'redSkins', note:'从图鉴选择，可手动追加' },
  { key:'daggerSkins', label:'刀皮',               short:'刀皮',        wide:true, type:'skins', skins:true, multi:true, catalog:'daggerSkins', note:'从图鉴选择，可手动追加' },
  { key:'region',      label:'大区(Q/V)',          short:'大区',        select:['Q','V'] },
  { key:'pwd',         label:'是否支持账密',       short:'支持账密',    note:'V区不用填', select:['','是','否'] },
  { key:'rent',        label:'租期',               short:'租期',        placeholder:'如：日租 / 周租 / 月租' },
  { key:'deposit',     label:'押金',               short:'押金',        adminOnly:true, placeholder:'如：50元' },
  { key:'contactTime', label:'可以联系到的时间段', short:'联系时间段',  placeholder:'如：白天' },
  { key:'realname',    label:'是否为本人实名',     short:'本人实名',    select:['是','否'] },
  { key:'phone',       label:'联系电话',           short:'联系电话',    adminOnly:true, placeholder:'选填，仅后台可见' },
];
let FIELDS = DEFAULT_FIELDS.slice();

function mapField(cf) {
  const label = cf.label || cf.key || '';
  const options = Array.isArray(cf.options) ? cf.options : [];
  return {
    key: cf.key, label, short: cf.short || label, note: cf.note || '', placeholder: cf.placeholder || '',
    type: cf.type || 'text', options,
    select: (cf.type === 'select' && options.length) ? options : undefined,
    textarea: cf.type === 'textarea',
    multi: (cf.type === 'multi' && options.length > 0) || cf.type === 'skins',
    skins: cf.type === 'skins', catalog: cf.catalog || cf.key,
    expcard: cf.type === 'expcard',
    wide: cf.type === 'textarea' || cf.type === 'multi' || cf.type === 'skins',
    adminOnly: !!cf.adminOnly, filter: cf.filter !== false, show: cf.show !== false,
    required: cf.required === true, frozen: cf.frozen === true,
  };
}
let fieldsSig = '';
function applyFieldConfig() {
  const pf = store.settings.productFields;
  const sig = JSON.stringify(pf || null);
  if (sig === fieldsSig) return;
  fieldsSig = sig;
  FIELDS = (Array.isArray(pf) && pf.length) ? pf.map(mapField) : DEFAULT_FIELDS.slice();
  // 旧版单字段 skins（红皮或刀皮）自动拆为红皮+刀皮两字段
  const si = FIELDS.findIndex(fd => fd.key === 'skins');
  if (si >= 0 && !FIELDS.some(fd => fd.key === 'redSkins')) {
    FIELDS.splice(si, 1,
      { key:'redSkins', label:'红皮', short:'红皮', wide:true, type:'skins', skins:true, multi:true, catalog:'redSkins', note:'从图鉴选择，可手动追加' },
      { key:'daggerSkins', label:'刀皮', short:'刀皮', wide:true, type:'skins', skins:true, multi:true, catalog:'daggerSkins', note:'从图鉴选择，可手动追加' });
  }
  genFields('formFields', 'f_');
  genFields('applyFields', 'a_');
}
const fullLabel = fd => fd.label + (fd.note ? '（' + fd.note + '）' : '');
const visibleFields = () => FIELDS.filter(fd => !fd.adminOnly && fd.show !== false);
const splitWords = s => String(s || '').split(/[,，、;；\s]+/).filter(Boolean);

/* 表单字段生成（后台 f_ / 自助 a_ 共用，含 multi/expcard 控件） */
function genFields(containerId, prefix) {
  const wrap = $(containerId); if (!wrap) return;
  wrap.innerHTML = FIELDS.filter(fd => !(prefix === 'a_' && fd.adminOnly)).map(fd => {
    const fid = prefix + fd.key;
    let ctrl;
    if (fd.skins) {
      ctrl = '<input type="hidden" id="' + fid + '">'
        + '<div class="skin-picker" data-skin-picker="' + fid + '" data-catalog="' + esc(fd.catalog || fd.key) + '">'
        +   '<div class="skin-selected"></div>'
        +   '<div class="skin-search-wrap"><input type="text" class="skin-search" placeholder="搜索图鉴添加，或输入名称后回车手动追加" autocomplete="off">'
        +   '<div class="skin-dropdown" hidden></div></div></div>';
    } else if (fd.multi) {
      ctrl = '<input type="hidden" id="' + fid + '"><div class="multi-chips" data-multi="' + fid + '">'
        + fd.options.map(o => '<label class="mchip"><input type="checkbox" value="' + esc(o) + '">' + esc(o) + '</label>').join('') + '</div>';
    } else if (fd.expcard) {
      const opts = fd.options && fd.options.length ? fd.options : ['无', '有'];
      ctrl = '<div class="exp-wrap" data-exp="' + fid + '"><div class="exp-row"><select class="exp-sel">'
        + opts.map(o => '<option value="' + esc(o) + '">' + (o === '' ? '（不填）' : esc(o)) + '</option>').join('')
        + '</select><label class="check-line"><input type="checkbox" class="exp-chk"> 是否有体验卡</label></div>'
        + '<input type="text" class="exp-txt" placeholder="体验卡详情，如：3天2张" hidden>'
        + '<input type="hidden" id="' + fid + '"></div>';
    } else if (fd.select) {
      ctrl = '<select id="' + fid + '">' + fd.select.map(o =>
        '<option value="' + esc(o) + '">' + (o === '' ? '（不填）' : esc(o)) + '</option>').join('') + '</select>';
    } else if (fd.textarea) {
      ctrl = '<textarea id="' + fid + '" rows="2" placeholder="' + esc(fd.placeholder || '') + '"></textarea>';
    } else {
      ctrl = '<input id="' + fid + '" type="text" placeholder="' + esc(fd.placeholder || '') + '">';
    }
    return '<div class="form-group' + (fd.wide ? ' wide' : '') + '"><label for="' + fid + '">' + esc(fd.label)
      + (fd.required ? ' <span class="req">*</span>' : '')
      + (fd.note ? '<span class="fnote">' + esc(fd.note) + '</span>' : '') + '</label>' + ctrl + '</div>';
  }).join('');
  wrap.querySelectorAll('[data-multi]').forEach(box => {
    box.addEventListener('change', () => {
      const hid = $(box.dataset.multi);
      hid.value = [...box.querySelectorAll('input:checked')].map(i => i.value).join('，');
    });
  });
  wrap.querySelectorAll('[data-skin-picker]').forEach(initSkinPicker);
  wrap.querySelectorAll('[data-exp]').forEach(box => {
    const rebuild = () => {
      const sel = box.querySelector('.exp-sel'), chk = box.querySelector('.exp-chk'),
            txt = box.querySelector('.exp-txt'), hid = $(box.dataset.exp);
      txt.hidden = !chk.checked;
      const b = sel.value, d = txt.value.trim();
      hid.value = !chk.checked ? b : (!b ? (d || '有体验卡') : b + (d ? '+' + d : '，有体验卡'));
    };
    box.addEventListener('change', rebuild);
    box.addEventListener('input', e => { if (e.target.classList.contains('exp-txt')) rebuild(); });
  });
}
function syncFieldControls(prefix) {
  FIELDS.forEach(fd => {
    const hid = $(prefix + fd.key); if (!hid) return;
    if (fd.skins) {
      const box = document.querySelector('[data-skin-picker="' + prefix + fd.key + '"]');
      if (box && box._renderSkinSelected) box._renderSkinSelected();
    } else if (fd.multi) {
      const box = document.querySelector('[data-multi="' + prefix + fd.key + '"]');
      if (box) {
        const vals = splitWords(hid.value);
        box.querySelectorAll('input').forEach(i => { i.checked = vals.includes(i.value); });
      }
    }
    if (fd.expcard) {
      const box = document.querySelector('[data-exp="' + prefix + fd.key + '"]');
      if (!box) return;
      let base = hid.value || '', det = '', has = false;
      if (base.includes('+')) { has = true; det = base.slice(base.indexOf('+') + 1); base = base.slice(0, base.indexOf('+')); }
      else if (base.includes('，有体验卡')) { has = true; base = base.slice(0, base.indexOf('，有体验卡')); }
      const sel = box.querySelector('.exp-sel');
      if (base && ![...sel.options].some(o => o.value === base)) sel.add(new Option(base, base));
      sel.value = base;
      box.querySelector('.exp-chk').checked = has;
      const txt = box.querySelector('.exp-txt');
      txt.value = det; txt.hidden = !has;
    }
  });
}
function collectFields(prefix) {
  const fields = {};
  FIELDS.forEach(fd => { const el = $(prefix + fd.key); fields[fd.key] = el ? String(el.value || '').trim() : ''; });
  ['armor', 'helm', 'aw'].forEach(k => { if (k in fields && !fields[k]) fields[k] = '无'; });
  return fields;
}
function fillFields(prefix, values) {
  values = Object.assign({}, values || {});
  // 旧商品单字段 skins 带入红皮，供人工拆分到刀皮
  if (values.skins && !values.redSkins) values.redSkins = values.skins;
  FIELDS.forEach(fd => {
    const el = $(prefix + fd.key);
    if (el) el.value = (values && values[fd.key] != null) ? values[fd.key] : '';
  });
  syncFieldControls(prefix);
}
function validateRequired(fields, skipAdminOnly) {
  for (const fd of FIELDS) {
    if (fd.required && !(skipAdminOnly && fd.adminOnly) && !fields[fd.key]) {
      toast('请填写「' + fd.label + '」'); return false;
    }
  }
  return true;
}

/* 皮肤图鉴（Relink 藏品/皮肤列表，/api/skins）+ 多选控件 */
let skinsCatalog = null, skinsCatalogPromise = null;
function loadSkinsCatalog() {
  if (skinsCatalog) return Promise.resolve(skinsCatalog);
  if (!skinsCatalogPromise) {
    skinsCatalogPromise = fetch('/api/skins').then(r => r.json()).then(d => {
      skinsCatalog = d; return d;
    }).catch(() => { skinsCatalogPromise = null; return { redSkins: [], daggerSkins: [] }; });
  }
  return skinsCatalogPromise;
}
function initSkinPicker(box) {
  const hid = $(box.dataset.skinPicker);
  const selEl = box.querySelector('.skin-selected');
  const input = box.querySelector('.skin-search');
  const drop = box.querySelector('.skin-dropdown');
  const group = box.dataset.catalog;
  const getVals = () => splitWords(hid.value);
  const setVals = vals => { hid.value = [...new Set(vals)].join('，'); renderSelected(); };
  function renderSelected() {
    const vals = getVals();
    selEl.innerHTML = vals.map(v =>
      '<span class="skin-chip' + (group === 'redSkins' ? ' red' : ' gold') + '">' + esc(v)
      + '<button type="button" class="skin-chip-x" data-remove="' + esc(v) + '" aria-label="移除">✕</button></span>').join('');
    selEl.hidden = !vals.length;
  }
  box._renderSkinSelected = renderSelected;
  selEl.addEventListener('click', e => {
    const btn = e.target.closest('[data-remove]');
    if (btn) setVals(getVals().filter(v => v !== btn.dataset.remove));
  });
  async function showDrop() {
    const cat = await loadSkinsCatalog();
    const q = input.value.trim().toLowerCase();
    const vals = getVals();
    const items = (cat[group] || []).filter(it =>
      !vals.includes(it.name) && (!q || it.name.toLowerCase().includes(q)));
    drop.innerHTML = items.length
      ? items.map(it => '<button type="button" class="skin-opt" data-add="' + esc(it.name) + '">'
          + '<span>' + esc(it.name) + '</span>'
          + (it.rare ? '<span class="skin-rare">' + esc(it.rare) + '</span>' : '') + '</button>').join('')
      : '<div class="skin-opt-empty">图鉴中无匹配，输入名称后回车可手动追加</div>';
    drop.hidden = false;
  }
  input.addEventListener('focus', showDrop);
  input.addEventListener('input', showDrop);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const v = input.value.trim(); if (!v) return;
      setVals(getVals().concat(splitWords(v)));
      input.value = ''; showDrop();
    } else if (e.key === 'Escape') drop.hidden = true;
  });
  drop.addEventListener('mousedown', e => {
    const btn = e.target.closest('[data-add]');
    if (!btn) return;
    e.preventDefault();
    setVals(getVals().concat([btn.dataset.add]));
    input.value = ''; showDrop(); input.focus();
  });
  input.addEventListener('blur', () => setTimeout(() => { drop.hidden = true; }, 150));
  renderSelected();
  loadSkinsCatalog();
}

/* 图片读取压缩（前后台共用） */
function readImageFile(file, cb) {
  if (!file.type || !file.type.startsWith('image/')) { toast('请选择图片文件'); return; }
  if (file.size > 8 * 1024 * 1024) { toast('图片过大（超过 8MB），请先压缩'); return; }
  const rd = new FileReader();
  rd.onload = e => {
    const img = new Image();
    img.onload = () => {
      let w = img.naturalWidth, h = img.naturalHeight;
      if (!w || !h) { toast('图片读取失败'); return; }
      if (w > 900) { h = Math.round(h * 900 / w); w = 900; }
      const c = document.createElement('canvas'); c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      cb(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => toast('图片读取失败');
    img.src = e.target.result;
  };
  rd.readAsDataURL(file);
}

/* ---------------- 前台橱窗 ---------------- */
const view = {
  mode: localStorage.getItem('shop_view_mode') === 'table' ? 'table' : 'card',
  tableAll: localStorage.getItem('shop_table_mode') === 'all',
  filters: {},            // key -> Set(选中值)
  filterOpen: false,
  sortKey: '', sortDir: -1,
  openIds: new Set(),     // 展开详情的商品
  pageSize: 40, lastQuery: '',
};
const isMobile = () => window.innerWidth <= 760;

function verifiedChip(p) {
  if (!p.verifiedAt) return '';
  const d = new Date(p.verifiedAt);
  return '<span class="chip green" title="扫码核实于 ' + esc(formatTime(p.verifiedAt)) + '">已核实 ' + (d.getMonth() + 1) + '-' + d.getDate() + '</span>';
}
function skinChipsHTML(fd, v) {
  const cls = fd.key === 'redSkins' ? ' red' : fd.key === 'daggerSkins' ? ' gold' : '';
  return '<span class="skin-chips">' + splitWords(v).map(w =>
    '<span class="skin-chip' + cls + '">' + esc(w) + '</span>').join('') + '</span>';
}
const LEGACY_SKINS_FIELD = { key:'skins', label:'红皮/刀皮（旧）', short:'红皮/刀皮', wide:true, multi:true };
function fieldValueHTML(fd, v) {
  if (fd.multi || fd.textarea) return skinChipsHTML(fd, v);
  return esc(v);
}
function orderedFilled(p) {
  const f = p.fields || {};
  const list = visibleFields().filter(fd => {
    const v = f[fd.key];
    return v != null && String(v).trim() !== '';
  });
  // 旧版单字段 skins 未拆分前仍展示
  if (f.skins && String(f.skins).trim() && !f.redSkins && !f.daggerSkins) list.push(LEGACY_SKINS_FIELD);
  return list;
}
function fieldGridHTML(p, list) {
  const f = p.fields || {};
  return '<div class="fc-grid">' + list.map(fd =>
    '<div class="fld' + (fd.wide ? ' wide' : '') + '" title="' + esc(fullLabel(fd)) + '">'
    + '<span class="fld-k">' + esc(fd.short) + '</span>'
    + '<span class="fld-v">' + fieldValueHTML(fd, f[fd.key]) + '</span></div>'
  ).join('') + '</div>';
}
function cardHTML(p) {
  const f = p.fields || {};
  const filled = orderedFilled(p);
  const primary = filled.slice(0, 9), rest = filled.slice(9);
  const open = view.openIds.has(p.id);
  const media = p.image
    ? '<div class="card-media"><img src="' + esc(p.image) + '" alt="' + esc(p.name) + '" loading="lazy">'
      + '<span class="badge-id">编号 ' + esc(p.id) + '</span>'
      + (f.region ? '<span class="badge-region">' + esc(f.region) + '区</span>' : '') + '</div>'
    : '';
  return '<article class="card' + (p.highlight ? ' highlight' : '') + '">' + media
    + '<div class="card-body">'
    +   '<div class="card-top"><div class="card-name"><span>' + esc(maskName(p.name)) + '</span>'
    +     (f.level ? '<span class="lv-chip">Lv.' + esc(f.level) + '</span>' : '') + '</div>'
    +     (p.pinned ? '<span class="chip gold">置顶</span>' : '')
    +     (p.highlight ? '<span class="chip gold">高亮</span>' : '')
    +     verifiedChip(p)
    +     (p.total ? '<span class="chip accent">合计 ' + esc(p.total) + '</span>' : '')
    +     (!p.image ? '<span class="chip">编号 ' + esc(p.id) + '</span>' : '')
    +     (!p.image && f.region ? '<span class="chip gold">' + esc(f.region) + '区</span>' : '')
    +   '</div>'
    +   fieldGridHTML(p, primary)
    +   (rest.length ? '<div class="card-detail' + (open ? ' open' : '') + '">' + fieldGridHTML(p, rest) + '</div>' : '')
    +   '<div class="card-btns">'
    +     '<button type="button" class="btn btn-primary" data-copy-id="' + esc(p.id) + '">复制编号</button>'
    +     '<button type="button" class="btn btn-outline" data-copy-all="' + esc(p.id) + '">复制全部信息</button>'
    +     (rest.length ? '<button type="button" class="btn btn-ghost btn-detail" data-toggle-detail="' + esc(p.id) + '">' + (open ? '收起' : '详情') + '</button>' : '')
    +   '</div>'
    + '</div></article>';
}

const KEY_FIELD_NAMES = ['等级','段位','机密/绝密KD','哈夫币(M)','哈夫币','大区','体力','租期','负重','保险'];
const isKeyField = fd => /红皮|刀皮/.test(fd.label + fd.short) || KEY_FIELD_NAMES.includes(fd.short) || KEY_FIELD_NAMES.includes(fd.label);
function tableCols() {
  const all = visibleFields();
  if (view.tableAll) return all;
  const key = all.filter(isKeyField);
  return key.length ? key : all;
}
function tableHTML(list) {
  const cols = tableCols();
  const hiddenCols = visibleFields().filter(fd => !cols.includes(fd));
  const widths = ['150px'].concat(cols.map(fd => fd.frozen ? '110px' : (fd.multi || fd.textarea) ? 'minmax(170px,2fr)' : 'minmax(92px,1fr)')).concat(['96px', '150px']);
  const tpl = 'grid-template-columns:' + widths.join(' ');
  let frozenLeft = 150;
  const frozenStyle = cols.map(fd => {
    if (!fd.frozen) return '';
    const s = 'left:' + frozenLeft + 'px'; frozenLeft += 110; return s;
  });
  const arrow = k => view.sortKey === k ? (view.sortDir < 0 ? ' ▾' : ' ▴') : '';
  let html = '<div class="table-wrap"><div class="trow thead" style="' + tpl + '">'
    + '<div class="tcell frozen" style="left:0" data-sort="id">账号' + arrow('id') + '</div>'
    + cols.map((fd, i) => '<div class="tcell' + (fd.frozen ? ' frozen' : '') + '" style="' + frozenStyle[i] + '" data-sort="' + esc(fd.key) + '">' + esc(fd.short) + arrow(fd.key) + '</div>').join('')
    + '<div class="tcell" data-sort="total">合计' + arrow('total') + '</div>'
    + '<div class="tcell ops">操作</div></div>';
  list.forEach(p => {
    const f = p.fields || {};
    html += '<div class="trow" style="' + tpl + '">'
      + '<div class="tcell frozen t-account" style="left:0">' + esc(maskName(p.name))
      +   '<span class="sub">编号 ' + esc(p.id) + (p.pinned ? ' · 置顶' : '') + (p.highlight ? ' · 高亮' : '') + '</span>'
      +   (p.verifiedAt ? '<span class="sub">' + verifiedChip(p) + '</span>' : '') + '</div>'
      + cols.map((fd, i) => {
          const v = f[fd.key];
          return '<div class="tcell' + (fd.frozen ? ' frozen' : '') + '" style="' + frozenStyle[i] + '">'
            + (v == null || String(v).trim() === '' ? '<span style="color:var(--faint)">—</span>' : fieldValueHTML(fd, v)) + '</div>';
        }).join('')
      + '<div class="tcell">' + esc(p.total || '—') + '</div>'
      + '<div class="tcell ops">'
      +   (hiddenCols.length ? '<button type="button" class="btn btn-ghost btn-sm" data-toggle-detail="' + esc(p.id) + '">' + (view.openIds.has(p.id) ? '收起' : '详情') + '</button>' : '')
      +   '<button type="button" class="btn btn-primary btn-sm" data-copy-id="' + esc(p.id) + '">复制编号</button>'
      + '</div></div>';
    if (hiddenCols.length && view.openIds.has(p.id)) {
      html += '<div class="t-detail-row">' + fieldGridHTML(p, hiddenCols.filter(fd => {
        const v = f[fd.key]; return v != null && String(v).trim() !== '';
      })) + '</div>';
    }
  });
  return html + '</div>';
}

/* 筛选 */
function filterOptions(fd, all) {
  if (fd.key === 'region') return [{ v: 'Q', t: 'Q区' }, { v: 'V', t: 'V区' }];
  if (fd.key === 'pwd') return [{ v: '是', t: '支持账密' }, { v: '否', t: '不支持' }];
  const seen = new Map();
  all.forEach(p => {
    const raw = String((p.fields || {})[fd.key] || '').trim();
    if (!raw) return;
    if (fd.key === 'insurance') {
      const m = raw.match(/(\d+)\s*格/);
      if (m) seen.set(m[1] + '格', m[1] + '格');
      return;
    }
    if (fd.multi || fd.textarea) splitWords(raw).forEach(w => seen.set(w, w));
    else seen.set(raw, raw);
    if (fd.key === 'redSkins') splitWords((p.fields || {}).skins).forEach(w => seen.set(w, w));
  });
  let opts = [...seen.keys()];
  if (fd.key === 'insurance') opts.sort((a, b) => parseInt(a) - parseInt(b));
  return opts.map(v => ({ v, t: v }));
}
function buildFilterPanel(all) {
  const panel = $('filterPanel');
  const rows = FIELDS.filter(fd => fd.filter !== false && fd.show !== false && !fd.adminOnly)
    .map(fd => ({ fd, opts: filterOptions(fd, all) })).filter(r => r.opts.length > 1);
  const activeCount = Object.values(view.filters).reduce((n, s) => n + s.size, 0);
  $('filterToggle').textContent = '筛选' + (activeCount ? '（' + activeCount + '）' : '');
  panel.hidden = !view.filterOpen;
  if (!view.filterOpen) return;
  panel.innerHTML = '<div class="filter-head"><b>筛选条件</b><span class="spacer"></span>'
    + '<button type="button" class="btn btn-ghost btn-sm" data-filter-reset>重置全部</button></div>'
    + rows.map(({ fd, opts }) => {
        const sel = view.filters[fd.key] || new Set();
        return '<div class="filter-row"><div class="filter-label">' + esc(fd.short) + '</div><div class="filter-chips">'
          + '<button type="button" class="fchip' + (sel.size === 0 ? ' on' : '') + '" data-filter="' + esc(fd.key) + '" data-val="">全部</button>'
          + opts.map(o => '<button type="button" class="fchip' + (sel.has(o.v) ? ' on' : '') + '" data-filter="' + esc(fd.key) + '" data-val="' + esc(o.v) + '">' + esc(o.t) + '</button>').join('')
          + '</div></div>';
      }).join('');
}
function matchFilters(p) {
  const f = p.fields || {};
  return Object.entries(view.filters).every(([key, sel]) => {
    if (!sel.size) return true;
    const fd = FIELDS.find(x => x.key === key);
    const raw = String(f[key] || '').trim();
    if (key === 'insurance') {
      const m = raw.match(/(\d+)\s*格/);
      return m ? sel.has(m[1] + '格') : false;
    }
    if (fd && (fd.multi || fd.textarea)) {
      const words = splitWords(raw).concat(key === 'redSkins' ? splitWords(f.skins) : []);
      return words.some(w => sel.has(w));
    }
    return sel.has(raw);
  });
}

/* 排序 */
const SORT_OPTIONS = [
  ['', '默认'], ['total', '合计'], ['coins', '哈夫币'], ['level', '等级'],
  ['coinRate', '比例'], ['armor', '六甲'], ['helm', '六头'], ['aw', 'aw子弹'], ['kd', 'KD'],
];
function sortVal(p, key) {
  if (key === 'id') { const m = String(p.id).match(/\d+/); return m ? parseFloat(m[0]) : null; }
  if (key === 'total') { const m = String(p.total || '').match(/\d+(?:\.\d+)?/); return m ? parseFloat(m[0]) : null; }
  const fd = FIELDS.find(x => x.key === key);
  const raw = String((p.fields || {})[key] || '').trim();
  if (!raw) return null;
  if (fd && (fd.multi || fd.textarea)) return splitWords(raw).length;
  if (key === 'coinRate') { const m = raw.match(/[:：]\s*(\d+(?:\.\d+)?)/); return m ? parseFloat(m[1]) : null; }
  const m = raw.match(/\d+(?:\.\d+)?/);
  if (m) return parseFloat(m[0]);
  if (raw.includes('满')) return 9999;
  return null;
}
function applySort(list) {
  if (!view.sortKey) return list.slice().sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
  return list.slice().sort((a, b) => {
    const va = sortVal(a, view.sortKey), vb = sortVal(b, view.sortKey);
    if (va == null && vb == null) return 0;
    if (va == null) return 1;
    if (vb == null) return -1;
    return (va - vb) * view.sortDir;
  });
}
function buildSortBar() {
  const bar = $('sortBar');
  bar.innerHTML = '<span class="sort-label">排序</span>' + SORT_OPTIONS.map(([k, t]) =>
    '<button type="button" class="sort-chip' + (view.sortKey === k ? ' on' : '') + '" data-sort-chip="' + k + '">'
    + t + (view.sortKey === k && k ? (view.sortDir < 0 ? ' ▾' : ' ▴') : '') + '</button>').join('')
    + (!isMobile() && view.mode === 'table'
      ? '<button type="button" class="btn btn-ghost btn-sm table-mode-btn" id="tableModeBtn">' + (view.tableAll ? '只看关键列' : '显示全部列') + '</button>' : '');
  const tm = $('tableModeBtn');
  if (tm) tm.addEventListener('click', () => {
    view.tableAll = !view.tableAll;
    localStorage.setItem('shop_table_mode', view.tableAll ? 'all' : 'narrow');
    renderFrontend();
  });
}

function copyId(id) {
  const p = findProduct(id); if (!p) return;
  const tpl = store.settings.copyTemplate || '编号：{id}（{name}）';
  copyText(tpl.split('{id}').join(p.id).split('{name}').join(maskName(p.name)), '编号已复制，快去发给店主吧');
}
function copyAll(id) {
  const p = findProduct(id); if (!p) return;
  const f = p.fields || {}, lines = ['【游戏账号信息】', '编号：' + p.id, '游戏昵称：' + maskName(p.name)];
  FIELDS.forEach(fd => {
    if (fd.show === false || fd.adminOnly) return;
    const v = f[fd.key];
    if (v != null && String(v).trim() !== '') lines.push(fullLabel(fd) + '：' + v);
  });
  if (f.skins && !f.redSkins && !f.daggerSkins) lines.push('红皮/刀皮：' + f.skins);
  if (p.verifiedAt) lines.push('核实状态：已扫码核实（' + formatTime(p.verifiedAt) + '）');
  if (store.settings.contact) lines.push('店主联系方式：' + store.settings.contact);
  copyText(lines.join('\n'), '全部信息已复制');
}

function renderFrontend() {
  applyFieldConfig();
  const name = store.settings.storeName || '游戏账号租赁';
  document.title = ADMIN_MODE ? name + ' · 后台管理' : name;
  $('headerStore').textContent = name;
  $('heroTitle').textContent = name;
  $('aloginTitle').textContent = name;
  $('adminStoreName').textContent = name;
  const all = store.products.filter(p => p.status === 'on');
  const q = String($('searchInput').value || '').trim().toLowerCase();
  if (q !== view.lastQuery) { view.lastQuery = q; view.pageSize = 40; }
  let list = all.filter(p => matchFilters(p)
    && (!q || JSON.stringify([p.id, p.name, p.fields]).toLowerCase().includes(q)));
  list = applySort(list);
  $('heroStats').innerHTML = '<div><b>' + all.length + '</b><span>在售账号</span></div>';
  const contact = store.settings.contact || '';
  const hc = $('headerContact');
  hc.textContent = contact; hc.hidden = !contact;
  $('footerContact').textContent = contact ? '店主联系方式：' + contact : '';
  buildFilterPanel(all);
  buildSortBar();
  document.querySelectorAll('.vs-btn').forEach(b => b.classList.toggle('active', b.dataset.view === view.mode));
  const grid = $('productGrid');
  const useTable = view.mode === 'table' && !isMobile();
  grid.className = useTable ? '' : 'grid';
  if (useTable) {
    grid.innerHTML = list.length ? tableHTML(list) : '';
    $('loadMoreBar').hidden = true;
  } else {
    const shown = isMobile() ? list : list.slice(0, view.pageSize);
    if (!isMobile() && window.innerWidth > 1100 && shown.length > 1) {
      grid.className = 'grid two-col';
      const left = shown.filter((_, i) => i % 2 === 0), right = shown.filter((_, i) => i % 2 === 1);
      grid.innerHTML = '<div class="pc-col">' + left.map(cardHTML).join('') + '</div>'
        + '<div class="pc-col">' + right.map(cardHTML).join('') + '</div>';
    } else {
      grid.innerHTML = shown.map(cardHTML).join('');
    }
    const lm = $('loadMoreBar');
    lm.hidden = isMobile() || list.length <= view.pageSize;
    if (!lm.hidden) lm.innerHTML = '<button type="button" class="btn btn-outline" id="loadMoreBtn">加载更多（剩余 ' + (list.length - view.pageSize) + ' 个）</button>';
    const lb = $('loadMoreBtn');
    if (lb) lb.addEventListener('click', () => { view.pageSize += 40; renderFrontend(); });
  }
  const es = $('emptyState');
  es.hidden = list.length > 0;
  $('emptyMsg').textContent = all.length ? '没有找到匹配的商品，换个筛选试试。' : '店主暂未上架商品，请稍后再来看看。';
  buildCsFloat();
  maybeShowPopup();
  maybeShowAgreement();
}

/* 前台事件委托 */
document.addEventListener('click', e => {
  const cp = e.target.closest('[data-copy-id]');
  if (cp) { copyId(cp.dataset.copyId); return; }
  const ca = e.target.closest('[data-copy-all]');
  if (ca) { copyAll(ca.dataset.copyAll); return; }
  const td = e.target.closest('[data-toggle-detail]');
  if (td) {
    const id = td.dataset.toggleDetail;
    view.openIds.has(id) ? view.openIds.delete(id) : view.openIds.add(id);
    renderFrontend(); return;
  }
  const fc = e.target.closest('[data-filter]');
  if (fc) {
    const key = fc.dataset.filter, val = fc.dataset.val;
    if (!view.filters[key]) view.filters[key] = new Set();
    if (val === '') view.filters[key].clear();
    else view.filters[key].has(val) ? view.filters[key].delete(val) : view.filters[key].add(val);
    renderFrontend(); return;
  }
  if (e.target.closest('[data-filter-reset]')) {
    view.filters = {}; $('searchInput').value = ''; updateSearchClear(); renderFrontend(); return;
  }
  const sc = e.target.closest('[data-sort-chip]');
  if (sc) {
    const k = sc.dataset.sortChip;
    if (!k) { view.sortKey = ''; }
    else if (view.sortKey === k) view.sortDir = -view.sortDir;
    else { view.sortKey = k; view.sortDir = -1; }
    renderFrontend(); return;
  }
  const th = e.target.closest('.thead [data-sort]');
  if (th) {
    const k = th.dataset.sort;
    if (view.sortKey !== k) { view.sortKey = k; view.sortDir = -1; }
    else if (view.sortDir === -1) view.sortDir = 1;
    else view.sortKey = '';
    renderFrontend(); return;
  }
});
function updateSearchClear() { $('searchClear').hidden = !$('searchInput').value; }

/* ---------------- 客服 / 公告 / 协议 ---------------- */
function buildCsFloat() {
  let el = $('csFloat');
  const cs = store.settings.cs;
  const show = !ADMIN_MODE && cs && cs.enabled !== false
    && (cs.wechat || cs.qq || cs.phone || cs.hours || cs.note || cs.qrImage);
  if (!show) { if (el) el.remove(); return; }
  if (!el) {
    el = document.createElement('div');
    el.id = 'csFloat'; el.className = 'cs-float';
    document.body.appendChild(el);
    document.addEventListener('click', e => {
      const panel = $('csPanel');
      if (panel && !panel.hidden && !e.target.closest('#csFloat')) panel.hidden = true;
    });
  }
  const row = (k, v) => v ? '<div class="cs-row"><span class="k">' + k + '</span><span class="v">' + esc(v)
    + '</span><button type="button" class="btn btn-ghost btn-sm" data-cs-copy="' + esc(v) + '">复制</button></div>' : '';
  el.innerHTML = '<div class="cs-panel" id="csPanel" hidden><h4>联系店主</h4>'
    + row('微信', cs.wechat) + row('QQ', cs.qq) + row('电话', cs.phone) + row('营业时间', cs.hours)
    + (cs.note ? '<div class="cs-note">' + esc(cs.note) + '</div>' : '')
    + (cs.qrImage ? '<img class="cs-qr" id="csQr" src="' + esc(cs.qrImage) + '" alt="客服二维码">' : '')
    + '</div><button type="button" class="cs-btn" id="csBtn">客服</button>';
  $('csBtn').addEventListener('click', () => { const p = $('csPanel'); p.hidden = !p.hidden; });
  el.querySelectorAll('[data-cs-copy]').forEach(b =>
    b.addEventListener('click', () => copyText(b.dataset.csCopy, '已复制')));
  const qr = $('csQr');
  if (qr) qr.addEventListener('click', () => {
    const ov = document.createElement('div');
    ov.className = 'qr-overlay';
    ov.innerHTML = '<img src="' + esc(cs.qrImage) + '" alt="客服二维码">';
    ov.addEventListener('click', () => ov.remove());
    document.body.appendChild(ov);
  });
}

let popupShown = false;
function maybeShowPopup() {
  if (ADMIN_MODE || popupShown) return;
  const pop = store.settings.popup;
  if (!pop || pop.enabled === false || !String(pop.content || '').trim()) return;
  const hiddenAt = Number(localStorage.getItem('shop_popup_hidden') || 0);
  if (hiddenAt && Date.now() - hiddenAt < 7 * 24 * 3600 * 1000) return;
  popupShown = true;
  const card = openModal(modalHead('公告')
    + '<div class="rich-content">' + sanitizeHTML(pop.content) + '</div>'
    + '<label class="check-line" style="margin-top:18px"><input type="checkbox" id="popNoMore"> 7 天内不再提示</label>'
    + '<div class="agree-actions"><button type="button" class="btn btn-primary" id="popOk">知道了</button></div>');
  card.querySelector('#popOk').addEventListener('click', () => {
    if (card.querySelector('#popNoMore').checked) localStorage.setItem('shop_popup_hidden', String(Date.now()));
    closeModal();
  });
}

let agreeShown = false;
function agreeSig(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return s.length + ':' + h;
}
function maybeShowAgreement() {
  if (ADMIN_MODE || agreeShown) return;
  const ag = store.settings.agreement;
  if (!ag || ag.enabled === false || !String(ag.content || '').trim()) return;
  if (localStorage.getItem('shop_agreed') === agreeSig(ag.content)) return;
  agreeShown = true;
  document.body.style.overflow = 'hidden';
  const card = openModal('<h3>' + esc(ag.title || '阅读协议') + '</h3>'
    + '<div class="rich-content" style="margin-top:12px">' + sanitizeHTML(ag.content) + '</div>'
    + '<div class="agree-actions"><button type="button" class="btn btn-ghost" id="agNo">不同意</button>'
    + '<button type="button" class="btn btn-primary" id="agYes">我接受并继续</button></div>'
    + '<p class="agree-warn" id="agWarn" hidden>需要接受协议后才能继续浏览。</p>', { lock: true });
  card.querySelector('#agNo').addEventListener('click', () => { card.querySelector('#agWarn').hidden = false; });
  card.querySelector('#agYes').addEventListener('click', () => {
    localStorage.setItem('shop_agreed', agreeSig(ag.content));
    document.body.style.overflow = '';
    closeModal();
    maybeShowPopup();
  });
}

/* ---------------- Relink 扫码核实 ---------------- */
/* context: 'apply'（公开接口，结果绑定自助上架）| 'admin'（后台接口） */
let verifyPoll = null;
let applyVerifySession = '';   // 自助上架核实成功后的 sessionId，提交时带给服务端
let formVerified = null;       // 后台表单核实标记
function stopVerifyPoll() { if (verifyPoll) { clearInterval(verifyPoll); verifyPoll = null; } }
const fmtCoinsM = coins => {
  if (!coins) return '';
  const m = coins / 1e6;
  return (m >= 100 ? Math.round(m) : Math.round(m * 10) / 10) + 'M';
};
function openVerify(context, onDone) {
  const base = context === 'admin' ? '/api/admin/relink' : '/api/relink';
  const card = openModal(modalHead('扫码核实账号')
    + '<p class="hint">使用游戏绑定的 QQ 或微信扫码，自动核实哈夫币、角色皮肤与刀皮并填入表单。核实结果由服务端记录，展示时带「已核实」标记。</p>'
    + '<div class="verify-box">'
    +   '<div class="verify-channels">'
    +     '<button type="button" class="btn btn-primary" data-ch="qq">QQ 扫码</button>'
    +     '<button type="button" class="btn btn-outline" data-ch="wechat">微信扫码</button>'
    +   '</div>'
    +   '<div class="verify-qr" id="verifyQr">选择扫码方式后显示二维码</div>'
    +   '<p class="verify-status" id="verifyStatus"></p>'
    +   '<div id="verifySummary"></div>'
    + '</div>');
  const statusEl = card.querySelector('#verifyStatus');
  const qrEl = card.querySelector('#verifyQr');
  card.querySelectorAll('[data-ch]').forEach(btn => btn.addEventListener('click', async () => {
    stopVerifyPoll();
    card.querySelectorAll('[data-ch]').forEach(b => { b.disabled = true; });
    statusEl.textContent = '正在获取二维码…';
    try {
      const d = await api(base + '/qr', { method: 'POST', body: JSON.stringify({ channel: btn.dataset.ch }) });
      qrEl.innerHTML = '<img src="' + esc(d.qrImage || d.qrUrl || '') + '" alt="扫码二维码">';
      statusEl.textContent = '请使用' + (btn.dataset.ch === 'qq' ? ' QQ' : '微信') + '扫码并确认登录';
      const sid = d.sessionId;
      verifyPoll = setInterval(async () => {
        try {
          const s = await api(base + '/status?sessionId=' + encodeURIComponent(sid));
          if (s.status === 'scanned') statusEl.textContent = s.msg;
          else if (s.status === 'expired' || s.status === 'error') {
            stopVerifyPoll();
            statusEl.textContent = s.msg;
            card.querySelectorAll('[data-ch]').forEach(b => { b.disabled = false; });
          } else if (s.status === 'done') {
            stopVerifyPoll();
            statusEl.textContent = '扫码成功，正在拉取核实数据…';
            const v = await api(base + '/verify', { method: 'POST', body: JSON.stringify({ sessionId: sid }) });
            const opNames = (v.operatorSkins || []).map(x => x.name);
            const dgNames = (v.daggerSkins || []).map(x => x.name);
            card.querySelector('#verifySummary').innerHTML = '<div class="verify-summary">'
              + '昵称：' + esc(v.nickname || '—') + '<br>'
              + '哈夫币：' + esc(fmtCoinsM(v.coins) || '—') + '（' + Number(v.coins || 0).toLocaleString() + '）<br>'
              + '等级：' + esc(v.level || '—') + ' · 段位分：' + esc(v.rankpoint || '—') + '<br>'
              + '角色皮肤 ' + opNames.length + ' 个' + (opNames.length ? '：' + esc(opNames.join('，')) : '') + '<br>'
              + '刀皮 ' + dgNames.length + ' 把' + (dgNames.length ? '：' + esc(dgNames.join('，')) : '') + '<br>'
              + '枪械皮肤共 ' + esc(v.gunSkinTotal || 0) + ' 个'
              + (v.banned ? '<br><span style="color:var(--red);font-weight:700">注意：该账号存在封禁记录</span>' : '')
              + '</div><div class="agree-actions"><button type="button" class="btn btn-primary" id="verifyApply">填入表单</button></div>';
            statusEl.textContent = '核实完成';
            card.querySelector('#verifyApply').addEventListener('click', () => {
              onDone(v, sid);
              closeModal();
              toast('核实数据已填入表单');
            });
          }
        } catch (e) {
          if (e.message && e.message.includes('积分')) {
            stopVerifyPoll();
            statusEl.textContent = e.message;
            card.querySelectorAll('[data-ch]').forEach(b => { b.disabled = false; });
          }
          /* 其他轮询错误忽略，继续等 */
        }
      }, 2000);
    } catch (e) {
      statusEl.textContent = e.message;
      card.querySelectorAll('[data-ch]').forEach(b => { b.disabled = false; });
    }
  }));
}
function fillVerifiedIntoForm(prefix, v) {
  const coinsEl = $(prefix + 'coins');
  if (coinsEl && v.coins) coinsEl.value = fmtCoinsM(v.coins);
  const redEl = $(prefix + 'redSkins'), dgEl = $(prefix + 'daggerSkins');
  const opNames = (v.operatorSkins || []).map(x => x.name);
  const dgNames = (v.daggerSkins || []).map(x => x.name);
  if (redEl && opNames.length) redEl.value = opNames.join('，');
  if (dgEl && dgNames.length) dgEl.value = dgNames.join('，');
  syncFieldControls(prefix);
  const levelEl = $(prefix + 'level');
  if (levelEl && v.level && !levelEl.value) levelEl.value = v.level;
}

/* ---------------- 自助上架 ---------------- */
let applyImage = '';
function openApply() {
  applyVerifySession = '';
  const card = openModal(modalHead('自助上架')
    + '<div id="applyFormWrap"><p class="hint">填写账号信息提交给店主，<b>审核通过后</b>才会在店铺展示。'
    + (store.settings.relinkEnabled
        ? (store.settings.requireVerify ? '本站要求先扫码核实账号后才能提交。' : '扫码核实后展示时带「已核实」标记，更容易成交。')
        : '') + '</p>'
    + '<form id="applyForm" novalidate>'
    +   '<div class="form-grid">'
    +     '<div class="form-group"><label for="a_name">游戏昵称 <span class="req">*</span></label>'
    +       '<input id="a_name" type="text" placeholder="必填，如：云边的兔"></div>'
    +     '<div class="form-group"><label for="a_contact">你的联系方式 <span class="req">*</span></label>'
    +       '<input id="a_contact" type="text" placeholder="微信 / QQ / 电话，店主审核时联系你"></div>'
    +   '</div>'
    +   (store.settings.relinkEnabled
        ? '<p class="form-note" id="applyVerifyNote">尚未核实。<button type="button" class="btn btn-outline btn-sm" id="applyVerifyBtn" style="margin-left:8px">扫码核实</button></p>'
        : '')
    +   '<div class="form-grid" id="applyFields"></div>'
    +   '<div class="form-group img-group"><label>账号截图（选填）</label><div class="img-box">'
    +     '<div class="img-preview"><img id="applyImgPreview" alt="预览" hidden><span class="img-ph" id="applyImgPh">无图</span></div>'
    +     '<div class="img-ctrl"><input type="file" id="applyImgFile" accept="image/*" hidden>'
    +       '<button type="button" class="btn btn-outline btn-sm" id="applyImgPick">选择截图</button>'
    +       '<div class="img-url-row"><input id="applyImgUrl" type="text" placeholder="或粘贴图片链接（http…）">'
    +       '<button type="button" class="btn btn-ghost btn-sm" id="applyImgUrlBtn">使用链接</button></div>'
    +       '<button type="button" class="btn btn-danger-ghost btn-sm" id="applyImgClear">移除图片</button>'
    +     '</div></div></div>'
    +   '<div class="form-actions"><span class="form-hint">提交即表示同意由店主审核后展示</span>'
    +     '<div class="form-actions-btns"><button type="button" class="btn btn-ghost" data-close>取消</button>'
    +     '<button type="submit" class="btn btn-primary" id="applySubmitBtn">提交上架申请</button></div></div>'
    + '</form></div>'
    + '<div id="applyResult" hidden><div class="apply-result"><div class="big">✓</div><h3>申请已提交</h3>'
    +   '<p class="hint">店主审核通过后就会在店铺展示。<br><span id="applyContactHint"></span></p>'
    +   '<button type="button" class="btn btn-primary" data-close>好的</button></div></div>', { wide: true });
  applyImage = '';
  genFields('applyFields', 'a_');
  const updatePreview = () => {
    const pv = $('applyImgPreview'), ph = $('applyImgPh');
    pv.hidden = !applyImage; ph.hidden = !!applyImage;
    if (applyImage) pv.src = applyImage;
  };
  $('applyImgPick').addEventListener('click', () => $('applyImgFile').click());
  $('applyImgFile').addEventListener('change', e => {
    const f = e.target.files && e.target.files[0];
    if (f) readImageFile(f, d => { applyImage = d; updatePreview(); toast('截图已添加'); });
    e.target.value = '';
  });
  $('applyImgUrlBtn').addEventListener('click', () => {
    const u = $('applyImgUrl').value.trim();
    if (!u) { toast('请先粘贴图片链接'); return; }
    applyImage = u; updatePreview(); toast('已使用该图片链接');
  });
  $('applyImgClear').addEventListener('click', () => { applyImage = ''; $('applyImgUrl').value = ''; updatePreview(); });
  const vb = $('applyVerifyBtn');
  if (vb) vb.addEventListener('click', () => {
    const keep = {
      name: $('a_name').value, contact: $('a_contact').value,
      fields: collectFields('a_'), image: applyImage,
    };
    openVerify('apply', (v, sid) => {
      openApplyRestore(keep);
      applyVerifySession = sid;
      fillVerifiedIntoForm('a_', v);
      if (!$('a_name').value && v.nickname) $('a_name').value = v.nickname;
      const note = $('applyVerifyNote');
      if (note) note.innerHTML = '已扫码核实：哈夫币 ' + esc(fmtCoinsM(v.coins) || '—')
        + '，角色皮肤 ' + (v.operatorSkins || []).length + ' 个，刀皮 ' + (v.daggerSkins || []).length
        + ' 把。提交后展示带「已核实」标记。';
    });
  });
  $('applyForm').addEventListener('submit', submitApply);
  setTimeout(() => { const n = $('a_name'); if (n) n.focus(); }, 50);
}
/* 核实弹窗关闭后恢复自助上架表单内容 */
function openApplyRestore(keep) {
  openApply();
  $('a_name').value = keep.name || '';
  $('a_contact').value = keep.contact || '';
  fillFields('a_', keep.fields || {});
  applyImage = keep.image || '';
  const pv = $('applyImgPreview'), ph = $('applyImgPh');
  pv.hidden = !applyImage; ph.hidden = !!applyImage;
  if (applyImage) pv.src = applyImage;
}
async function submitApply(ev) {
  ev.preventDefault();
  const name = $('a_name').value.trim(), contact = $('a_contact').value.trim();
  if (!name) { toast('请填写「游戏昵称」'); return; }
  if (!contact) { toast('请填写联系方式，方便店主联系你'); return; }
  const fields = collectFields('a_');
  if (!validateRequired(fields, true)) return;
  if (store.settings.requireVerify && !applyVerifySession) {
    toast('本站要求先扫码核实账号后才能上架'); return;
  }
  const btn = $('applySubmitBtn'); btn.disabled = true;
  try {
    await api('/api/apply', { method: 'POST', body: JSON.stringify({
      name, contact, fields, image: applyImage, relinkSessionId: applyVerifySession,
    }) });
    applyVerifySession = '';
    $('applyFormWrap').hidden = true;
    $('applyResult').hidden = false;
    $('applyContactHint').textContent = store.settings.contact ? '店主联系方式：' + store.settings.contact : '';
  } catch (e) { toast(e.message); }
  btn.disabled = false;
}

/* ---------------- 后台：登录与面板 ---------------- */
function applyState(d) {
  store.settings = d.settings || {};
  store.products = d.products || [];
  store.pending = d.pending || [];
  store.mustChangePassword = !!d.mustChangePassword;
  renderFrontend();
  renderAdmin();
  renderPending();
}
async function refreshState() { applyState(await api('/api/admin/state')); }
function showAdmin() {
  $('adminPanel').hidden = false;
  const lv = $('adminLoginView');
  lv.hidden = true; lv.style.setProperty('display', 'none', 'important');
  showView('list');
  if (store.mustChangePassword) {
    showView('settings');
    fillSettingsUI();
    setTimeout(() => { const op = $('oldPass'); if (op) op.focus(); }, 80);
    toast('安全提示：请先修改默认密码（admin / admin123）');
  }
}
function hideAdmin() {
  $('adminPanel').hidden = true;
  if (ADMIN_MODE) {
    const lv = $('adminLoginView');
    lv.hidden = false; lv.style.removeProperty('display');
  }
}
function showView(v) {
  ['list', 'pending', 'form', 'settings'].forEach(name => {
    $('view-' + name).hidden = name !== v;
    $('tab-' + name).classList.toggle('active', name === v);
  });
  window.scrollTo(0, 0);
}
async function doAdminLogin() {
  const u = $('aUser').value, pw = $('aPass').value;
  const btn = $('aLoginBtn'); btn.disabled = true;
  $('aloginHint').textContent = '';
  try {
    const d = await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ username: u, password: pw }) });
    localStorage.setItem('shop_admin_user', String(u || '').trim());
    applyState(d); showAdmin();
    toast('登录成功，欢迎回来');
  } catch (e) { toast(e.message); $('aloginHint').textContent = e.message; }
  btn.disabled = false;
}
async function logout() {
  try { await api('/api/admin/logout', { method: 'POST' }); } catch (e) { /* 忽略 */ }
  sessionStorage.removeItem('shop_login');
  hideAdmin();
  toast('已退出登录');
}

/* ---------------- 后台：商品列表 ---------------- */
function renderAdmin() {
  const prods = store.products;
  const on = prods.filter(p => p.status === 'on').length;
  $('adminStats').innerHTML = '<div class="stat-cards">'
    + [['在售', on], ['已下架', prods.length - on], ['待审核', store.pending.length], ['商品总数', prods.length]]
      .map(([l, n]) => '<div class="stat-card"><span class="stat-num">' + n + '</span><span class="stat-label">' + l + '</span></div>').join('')
    + '</div>';
  const pb = $('pendingBadge');
  pb.textContent = store.pending.length;
  pb.hidden = store.pending.length === 0;
  const q = String($('adminSearch').value || '').trim().toLowerCase();
  const shown = q ? prods.filter(p => JSON.stringify([p.id, p.name, p.fields]).toLowerCase().includes(q)) : prods;
  const list = $('adminList');
  if (!prods.length) { list.innerHTML = '<div class="admin-empty">还没有商品，点击上方「新增商品」添加第一条吧。</div>'; return; }
  if (!shown.length) { list.innerHTML = '<div class="admin-empty">没有找到匹配的商品，换个关键词试试。</div>'; return; }
  list.innerHTML = shown.map(p => {
    const f = p.fields || {};
    const chips = [
      f.region ? '<span class="chip gold">' + esc(f.region) + '区</span>' : '',
      f.rank ? '<span class="chip">' + esc(f.rank) + '</span>' : '',
      f.level ? '<span class="chip">Lv.' + esc(f.level) + '</span>' : '',
      f.coins ? '<span class="chip">哈夫币 ' + esc(f.coins) + '</span>' : '',
      f.coinRate ? '<span class="chip">比例 ' + esc(f.coinRate) + '</span>' : '',
      p.total ? '<span class="chip accent">合计 ' + esc(p.total) + '</span>' : '',
      p.pinned ? '<span class="chip gold">置顶</span>' : '',
      p.highlight ? '<span class="chip gold">高亮</span>' : '',
      verifiedChip(p),
    ].join('');
    return '<div class="admin-row' + (p.status === 'off' ? ' off' : '') + '">'
      + '<div class="a-info"><div class="a-title"><span class="a-num">' + esc(p.id) + '</span>' + esc(p.name)
      +   (p.status === 'off' ? '<span class="tag-off">已下架</span>' : '<span class="tag-on">在售</span>') + '</div>'
      +   '<div class="a-chips">' + chips + '</div></div>'
      + '<label class="switch" title="上架 / 下架"><input type="checkbox" data-act="status" data-id="' + esc(p.id) + '"'
      +   (p.status === 'on' ? ' checked' : '') + '><span class="slider"></span></label>'
      + '<div class="a-btns">'
      +   '<button type="button" class="btn btn-outline btn-sm" data-act="pin" data-id="' + esc(p.id) + '">' + (p.pinned ? '取消置顶' : '置顶') + '</button>'
      +   '<button type="button" class="btn btn-outline btn-sm" data-act="highlight" data-id="' + esc(p.id) + '">' + (p.highlight ? '取消高亮' : '高亮') + '</button>'
      +   '<button type="button" class="btn btn-outline btn-sm" data-act="edit" data-id="' + esc(p.id) + '">编辑</button>'
      +   '<button type="button" class="btn btn-danger-ghost btn-sm" data-act="del" data-id="' + esc(p.id) + '">删除</button>'
      + '</div></div>';
  }).join('');
}
async function adminProductAction(act, id, el) {
  const p = findProduct(id);
  try {
    if (act === 'status') {
      await api('/api/admin/products/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify({ status: el.checked ? 'on' : 'off' }) });
      await refreshState();
      toast((el.checked ? '已上架' : '已下架') + (p ? '：' + p.name : ''));
    } else if (act === 'pin') {
      await api('/api/admin/products/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify({ pinned: !(p && p.pinned) }) });
      await refreshState(); toast(p && p.pinned ? '已取消置顶' : '已置顶');
    } else if (act === 'highlight') {
      await api('/api/admin/products/' + encodeURIComponent(id), { method: 'PUT', body: JSON.stringify({ highlight: !(p && p.highlight) }) });
      await refreshState(); toast(p && p.highlight ? '已取消高亮' : '已高亮');
    } else if (act === 'edit') {
      if (p) openForm(p); else toast('未找到该商品');
    } else if (act === 'del') {
      if (!confirm('确定删除该商品吗？删除后不可恢复。')) return;
      await api('/api/admin/products/' + encodeURIComponent(id), { method: 'DELETE' });
      await refreshState(); toast('已删除');
    }
  } catch (e) { toast(e.message); renderAdmin(); }
}

/* ---------------- 后台：商品表单 ---------------- */
let editId = null, formImage = '', pendEditId = null;
function updateImagePreview() {
  const pv = $('imgPreview'), ph = $('imgPh');
  pv.hidden = !formImage; ph.hidden = !!formImage;
  if (formImage) pv.src = formImage;
}
function openForm(p) {
  pendEditId = null;
  editId = p ? p.id : null;
  formImage = p ? (p.image || '') : '';
  formVerified = p && p.verifiedAt ? {
    verifiedAt: p.verifiedAt, verifiedCoins: p.verifiedCoins || 0,
    verifiedLevel: p.verifiedLevel || 0, verifiedRankpoint: p.verifiedRankpoint || 0,
  } : null;
  $('formTitle').textContent = p ? '编辑商品 · 编号 ' + p.id : '新增商品';
  $('f_name').value = p ? p.name : '';
  fillFields('f_', p ? p.fields : {});
  $('f_status').checked = p ? p.status === 'on' : true;
  $('f_status').closest('.check-line').style.display = '';
  $('f_pinned').checked = p ? !!p.pinned : false;
  $('f_highlight').checked = p ? !!p.highlight : false;
  document.querySelector('#productForm button[type=submit]').textContent = '保存商品';
  const cg = $('peContactGroup'); if (cg) cg.remove();
  $('relinkFormBtn').hidden = !store.settings.showVerify;
  updateVerifyNote();
  updateImagePreview();
  showView('form');
}
function updateVerifyNote() {
  const note = $('relinkFormNote');
  if (formVerified && formVerified.verifiedAt) {
    note.hidden = false;
    note.textContent = '已扫码核实（' + formatTime(formVerified.verifiedAt) + '）'
      + (formVerified.verifiedCoins ? '，哈夫币 ' + fmtCoinsM(formVerified.verifiedCoins) : '')
      + (formVerified.verifiedLevel ? '，等级 ' + formVerified.verifiedLevel : '')
      + (formVerified.verifiedRankpoint ? '，段位分 ' + formVerified.verifiedRankpoint : '') + '。';
  } else note.hidden = true;
}
async function saveProduct(ev) {
  ev.preventDefault();
  const nameVal = $('f_name').value.trim();
  if (!nameVal) { toast('请填写「游戏昵称」'); return; }
  const fields = collectFields('f_');
  if (!validateRequired(fields, false)) return;
  try {
    if (pendEditId) {
      const pc = ($('pe_contact2') || {}).value || '';
      await api('/api/admin/pending/' + encodeURIComponent(pendEditId), {
        method: 'PUT', body: JSON.stringify({ name: nameVal, fields, image: formImage, contact: String(pc).trim() }),
      });
      const autoOn = $('f_status').checked;
      if (autoOn) await api('/api/admin/pending/' + encodeURIComponent(pendEditId) + '/approve', { method: 'POST' });
      pendEditId = null;
      toast(autoOn ? '已保存并上架' : '修改已保存，点「通过」即可上架');
      showView('pending');
      await refreshState();
      return;
    }
    const body = {
      name: nameVal, fields, image: formImage,
      status: $('f_status').checked ? 'on' : 'off',
      pinned: $('f_pinned').checked, highlight: $('f_highlight').checked,
    };
    if (formVerified) Object.assign(body, formVerified);
    if (editId) await api('/api/admin/products/' + encodeURIComponent(editId), { method: 'PUT', body: JSON.stringify(body) });
    else await api('/api/admin/products', { method: 'POST', body: JSON.stringify(body) });
    editId = null;
    toast('已保存');
    showView('list');
    await refreshState();
  } catch (e) { toast(e.message); }
}

/* ---------------- 后台：待审核 ---------------- */
function renderPending() {
  const pend = store.pending;
  $('pendingStats').innerHTML = '<p class="pending-stats-line">待审核 <b>' + pend.length + '</b> 条申请 · 审核通过后自动上架</p>';
  const wrap = $('pendingList');
  if (!pend.length) {
    wrap.innerHTML = '<div class="admin-empty">暂无待审核的申请。<br>客户在前台点「自助上架」提交后，会直接出现在这里。</div>';
    return;
  }
  wrap.innerHTML = pend.map((it, i) => {
    const f = it.fields || {};
    const chips = [
      '<span class="chip">提交于 ' + esc(new Date(it.createdAt).toLocaleString('zh-CN', { hour12: false })) + '</span>',
      f.region ? '<span class="chip gold">' + esc(f.region) + '区</span>' : '',
      f.rank ? '<span class="chip">' + esc(f.rank) + '</span>' : '',
      f.coins ? '<span class="chip">哈夫币 ' + esc(f.coins) + '</span>' : '',
      verifiedChip(it),
      '<span class="chip">联系：' + esc(it.contact || '未填写') + '</span>',
    ].join('');
    const detail = FIELDS.filter(fd => {
      const v = f[fd.key]; return v != null && String(v).trim() !== '';
    }).map(fd => '<div class="pd' + (fd.wide ? ' wide' : '') + '"><b>' + esc(fullLabel(fd)) + '</b>' + esc(f[fd.key]) + '</div>').join('')
      + '<div class="pd wide"><b>提交人联系方式</b>' + esc(it.contact || '未填写') + '</div>'
      + (it.image ? '<div class="pd wide"><b>账号截图</b><img src="' + esc(it.image) + '" alt="截图" style="max-width:320px;border-radius:10px;display:block;margin-top:4px"></div>' : '');
    return '<div class="p-row"><div class="p-row-top">'
      + '<div class="a-info"><div class="a-title">' + esc(it.name) + '<span class="tag-off">待审核</span></div>'
      + '<div class="a-chips">' + chips + '</div></div>'
      + '<div class="a-btns">'
      +   '<button type="button" class="btn btn-outline btn-sm" data-pend="detail" data-i="' + i + '">查看</button>'
      +   '<button type="button" class="btn btn-ghost btn-sm" data-pend="edit" data-id="' + esc(it.id) + '">编辑</button>'
      +   '<button type="button" class="btn btn-primary btn-sm" data-pend="approve" data-id="' + esc(it.id) + '">通过</button>'
      +   '<button type="button" class="btn btn-danger-ghost btn-sm" data-pend="reject" data-id="' + esc(it.id) + '">拒绝</button>'
      + '</div></div>'
      + '<div class="p-detail" id="pdetail-' + i + '" hidden>' + detail + '</div></div>';
  }).join('');
}
async function pendingAction(act, id, el) {
  const it = store.pending.find(x => x.id === id);
  try {
    if (act === 'detail') {
      const d = $('pdetail-' + el.dataset.i);
      if (d) d.hidden = !d.hidden;
    } else if (act === 'edit') {
      if (!it) { toast('申请不存在'); return; }
      openForm(null);
      pendEditId = id;
      formVerified = it.verifiedAt ? {
        verifiedAt: it.verifiedAt, verifiedCoins: it.verifiedCoins || 0,
        verifiedLevel: it.verifiedLevel || 0, verifiedRankpoint: it.verifiedRankpoint || 0,
      } : null;
      $('formTitle').textContent = '编辑申请';
      $('f_name').value = it.name || '';
      fillFields('f_', it.fields || {});
      formImage = it.image || '';
      updateImagePreview();
      updateVerifyNote();
      $('f_status').checked = true;
      document.querySelector('#productForm button[type=submit]').textContent = '保存修改';
      const cg = document.createElement('div');
      cg.className = 'form-group wide'; cg.id = 'peContactGroup';
      cg.innerHTML = '<label for="pe_contact2">提交人联系方式</label><input id="pe_contact2" type="text" placeholder="微信 / QQ / 电话">';
      $('formFields').appendChild(cg);
      $('pe_contact2').value = it.contact || '';
      showView('form');
    } else if (act === 'approve') {
      if (!it || !confirm('通过该申请并立即上架吗？\n（' + it.name + ' · 提交人：' + (it.contact || '未填写') + '）')) return;
      await api('/api/admin/pending/' + encodeURIComponent(id) + '/approve', { method: 'POST' });
      await refreshState();
      toast('已通过并上架：' + it.name);
    } else if (act === 'reject') {
      if (!it || !confirm('确定拒绝该申请吗？\n（' + it.name + '）')) return;
      await api('/api/admin/pending/' + encodeURIComponent(id) + '/reject', { method: 'POST' });
      await refreshState();
      toast('已拒绝该申请');
    }
  } catch (e) { toast(e.message); }
}

/* ---------------- 后台：设置 ---------------- */
const SET_GROUPS = [
  ['store', '店铺信息'], ['account', '账号密码'], ['fields', '字段管理'],
  ['cs', '客服设置'], ['popup', '公告弹窗'], ['agreement', '阅读协议'],
  ['relink', '扫码核实'], ['df', '游戏数据'], ['backup', '数据备份'], ['usage', '使用说明'],
];
let setTab = localStorage.getItem('shop_settings_tab') || 'store';
if (!SET_GROUPS.some(([k]) => k === setTab)) setTab = 'store';

function buildSettings() {
  $('setNav').innerHTML = SET_GROUPS.map(([k, t]) =>
    '<button type="button" class="set-nav-btn' + (k === setTab ? ' active' : '') + '" data-set-tab="' + k + '">' + t + '</button>').join('');
  $('setNav').querySelectorAll('[data-set-tab]').forEach(b => b.addEventListener('click', () => {
    setTab = b.dataset.setTab;
    localStorage.setItem('shop_settings_tab', setTab);
    buildSettings();
    fillSettingsUI();
  }));
  $('setContent').innerHTML = SET_GROUPS.map(([k]) =>
    '<div data-set-group="' + k + '"' + (k === setTab ? '' : ' hidden') + '></div>').join('');
  buildStoreCard(); buildAccountCard(); buildFieldCard(); buildCsCard();
  buildPopupCard(); buildAgreementCard(); buildRelinkCard(); buildDfCard(); buildSkinsCard();
  buildBackupCard(); buildUsageCard();
}
const setGroupEl = k => document.querySelector('[data-set-group="' + k + '"]');
async function putSettings(body, okMsg) {
  await api('/api/admin/settings', { method: 'PUT', body: JSON.stringify(body) });
  await refreshState();
  fillSettingsUI();
  toast(okMsg || '设置已保存');
}

function buildStoreCard() {
  setGroupEl('store').innerHTML = '<div class="set-card"><h4>店铺信息</h4><div class="form-grid">'
    + '<div class="form-group"><label for="setStoreName">店铺名称</label>'
    +   '<input id="setStoreName" type="text" placeholder="显示在前台顶部，如：三角洲租号小店"></div>'
    + '<div class="form-group"><label for="setContact">店主联系方式</label>'
    +   '<input id="setContact" type="text" placeholder="如：微信 xxx / 电话 138…（前台页眉页脚展示）"></div>'
    + '<div class="form-group wide"><label for="setCopyTemplate">「复制编号」的文案格式</label>'
    +   '<input id="setCopyTemplate" type="text" placeholder="编号：{id}（{name}）">'
    +   '<p class="form-hint">可用占位符：{id} = 编号，{name} = 昵称（脱敏后）</p></div>'
    + '<div class="form-group wide"><label for="setAdminPath">后台入口路径（保密，勿外传）</label>'
    +   '<div class="img-url-row"><input id="setAdminPath" type="text" placeholder="如：admin_k3f9x2">'
    +   '<button type="button" class="btn btn-ghost btn-sm" id="setAdminPathRand">随机生成</button></div>'
    +   '<p class="form-hint" id="adminPathHint"></p></div>'
    + '</div><button type="button" class="btn btn-primary" id="setSave">保存设置</button></div>';
  $('setSave').addEventListener('click', async () => {
    const body = {
      storeName: $('setStoreName').value.trim(),
      contact: $('setContact').value.trim(),
      copyTemplate: $('setCopyTemplate').value.trim(),
    };
    const ap = $('setAdminPath').value.trim();
    if (ap) body.adminPath = ap;
    try { await putSettings(body); } catch (e) { toast(e.message); }
  });
  $('setAdminPathRand').addEventListener('click', () => {
    const cs = 'abcdefghjkmnpqrstuvwxyz23456789';
    let s = 'admin_';
    for (let i = 0; i < 6; i++) s += cs[Math.floor(Math.random() * cs.length)];
    $('setAdminPath').value = s;
    $('adminPathHint').textContent = '完整入口：' + location.protocol + '//' + location.host + '/' + s;
  });
}
function buildAccountCard() {
  setGroupEl('account').innerHTML = '<div class="set-card"><h4>账号密码</h4><div class="form-grid">'
    + '<div class="form-group"><label for="newUser">新用户名（留空则不改；至少 2 位，不能含空格）</label>'
    +   '<input id="newUser" type="text" placeholder="留空表示不修改用户名" autocomplete="username"></div>'
    + '<div class="form-group"><label for="oldPass">原密码</label><input id="oldPass" type="password" autocomplete="current-password"></div>'
    + '<div class="form-group"><label for="newPass">新密码（至少 6 位）</label><input id="newPass" type="password" autocomplete="new-password"></div>'
    + '<div class="form-group"><label for="newPass2">确认新密码</label><input id="newPass2" type="password" autocomplete="new-password"></div>'
    + '</div><p class="form-hint">用户名、密码可同时改或只改一项。修改用户名后，下次登录请用新用户名。</p>'
    + '<button type="button" class="btn btn-primary" id="passSave" style="margin-top:12px">保存修改</button></div>';
  $('passSave').addEventListener('click', async () => {
    const newU = $('newUser').value.trim(), oldP = $('oldPass').value,
          newP = $('newPass').value, cfm = $('newPass2').value;
    if (newU && newU.length < 2) { toast('用户名至少 2 个字符'); return; }
    if (/\s/.test(newU)) { toast('用户名不能包含空格'); return; }
    if (newP.length < 6) { toast('新密码至少 6 位'); return; }
    if (newP !== cfm) { toast('两次输入的新密码不一致'); return; }
    try {
      await api('/api/admin/password', { method: 'POST', body: JSON.stringify({ old: oldP, new: newP, username: newU }) });
      store.mustChangePassword = false;
      ['newUser', 'oldPass', 'newPass', 'newPass2'].forEach(id => { $(id).value = ''; });
      toast('账号信息已更新');
    } catch (e) { toast(e.message); }
  });
}

/* 字段管理（模型驱动，编辑不丢失） */
let faModel = null, faExpanded = new Set();
function faLoadModel() {
  const pf = store.settings.productFields;
  const src = (Array.isArray(pf) && pf.length) ? pf : DEFAULT_FIELDS.map(fd => ({
    key: fd.key, label: fd.label, short: fd.short, note: fd.note || '',
    type: fd.select ? 'select' : fd.textarea ? 'textarea' : 'text',
    options: fd.select || [], adminOnly: !!fd.adminOnly,
    filter: fd.filter !== false, show: fd.show !== false,
    required: !!fd.required, frozen: !!fd.frozen,
  }));
  faModel = src.map(cf => ({
    key: cf.key, label: cf.label || '', short: cf.short || '', note: cf.note || '',
    type: cf.type || 'text', options: (cf.options || []).slice(),
    adminOnly: !!cf.adminOnly, filter: cf.filter !== false, show: cf.show !== false,
    required: !!cf.required, frozen: !!cf.frozen,
  }));
}
const FA_TYPES = [['text', '单行文本'], ['textarea', '多行文本'], ['select', '下拉单选'], ['multi', '多选标签'], ['expcard', '体验卡']];
function buildFieldCard() {
  setGroupEl('fields').innerHTML = '<div class="set-card"><h4>字段管理</h4>'
    + '<p class="form-hint" style="margin:0 0 14px">商品字段的顺序即前台展示顺序。拖动卡片或用上移/下移调整；改名请改「名称」，不要删除重建，以免已有数据对不上。</p>'
    + '<div class="fa-toolbar">'
    +   '<button type="button" class="btn btn-outline btn-sm" id="faExpandAll">全部展开</button>'
    +   '<button type="button" class="btn btn-outline btn-sm" id="faCollapseAll">全部收起</button>'
    +   '<span class="spacer"></span>'
    +   '<button type="button" class="btn btn-outline btn-sm" id="faAdd">添加字段</button>'
    +   '<button type="button" class="btn btn-primary btn-sm" id="faSave">保存字段配置</button>'
    + '</div><div id="fieldAdminList"></div></div>';
  $('faExpandAll').addEventListener('click', () => { faModel.forEach(f => faExpanded.add(f.key)); renderFieldList(); });
  $('faCollapseAll').addEventListener('click', () => { faExpanded.clear(); renderFieldList(); });
  $('faAdd').addEventListener('click', () => {
    const key = 'cf' + Date.now();
    faModel.push({ key, label: '新字段', short: '新字段', note: '', type: 'text', options: [],
      adminOnly: false, filter: true, show: true, required: false, frozen: false });
    faExpanded.add(key);
    renderFieldList();
  });
  $('faSave').addEventListener('click', async () => {
    const arr = faModel.filter(f => f.label.trim()).map(f => ({
      key: f.key, label: f.label.trim(), short: (f.short || f.label).trim(), note: f.note.trim(),
      type: f.type, options: f.options.map(o => o === '不填' ? '' : o),
      adminOnly: f.adminOnly, filter: f.filter, show: f.show, required: f.required, frozen: f.frozen,
    }));
    try {
      await putSettings({ productFields: arr }, '字段配置已保存');
      faLoadModel(); renderFieldList();
    } catch (e) { toast(e.message); }
  });
}
function renderFieldList() {
  const wrap = $('fieldAdminList'); if (!wrap || !faModel) return;
  const typeName = t => (FA_TYPES.find(([k]) => k === t) || [])[1] || t;
  wrap.innerHTML = faModel.map((f, i) => {
    const open = faExpanded.has(f.key);
    const sw = (prop, label) => '<label class="fa-switch"><input type="checkbox" data-fa="' + prop + '" data-i="' + i + '"'
      + (f[prop] ? ' checked' : '') + '> ' + label + '</label>';
    let body = '';
    if (open) {
      const hasOpts = ['select', 'multi', 'expcard'].includes(f.type);
      body = '<div class="fa-body"><div class="fa-grid">'
        + '<div class="form-group"><label>名称</label><input type="text" data-fa-text="label" data-i="' + i + '" value="' + esc(f.label) + '"></div>'
        + '<div class="form-group"><label>简称（前台小字）</label><input type="text" data-fa-text="short" data-i="' + i + '" value="' + esc(f.short) + '"></div>'
        + '<div class="form-group"><label>备注</label><input type="text" data-fa-text="note" data-i="' + i + '" value="' + esc(f.note) + '"></div>'
        + '</div>'
        + '<div class="form-group" style="margin-bottom:12px"><label>类型</label><div class="seg">'
        +   FA_TYPES.map(([k, t]) => '<button type="button" data-fa-type="' + k + '" data-i="' + i + '" class="' + (f.type === k ? 'on' : '') + '">' + t + '</button>').join('')
        + '</div></div>'
        + (hasOpts
          ? '<div class="form-group"><label>选项（逗号分隔，写「不填」表示空选项）</label>'
            + '<input type="text" data-fa-opts="' + i + '" value="' + esc(f.options.map(o => o === '' ? '不填' : o).join('，')) + '">'
            + '<div class="opt-chips">' + f.options.map((o, oi) =>
                '<span class="opt-chip">' + esc(o === '' ? '不填' : o) + '<button type="button" data-fa-opt-del="' + i + ':' + oi + '" aria-label="删除选项">✕</button></span>').join('')
            + '</div></div>'
          : '')
        + '<div class="fa-toolbar" style="margin:14px 0 0">'
        +   '<label class="fa-switch"><input type="checkbox" data-fa="frozen" data-i="' + i + '"' + (f.frozen ? ' checked' : '') + '> 表格冻结列</label>'
        +   '<span class="spacer"></span>'
        +   '<button type="button" class="btn btn-ghost btn-sm" data-fa-move="' + i + ':-1">上移</button>'
        +   '<button type="button" class="btn btn-ghost btn-sm" data-fa-move="' + i + ':1">下移</button>'
        +   '<button type="button" class="btn btn-danger-ghost btn-sm" data-fa-del="' + i + '">删除字段</button>'
        + '</div>'
        + '<div class="fa-preview"><span class="pv-label">前台预览</span>'
        +   '<span class="fld-k">' + esc(f.short || f.label) + '</span>'
        +   '<span class="fld-v">' + esc(f.type === 'multi' ? (f.options.slice(0, 3).join('，') || '示例') : (f.options[0] || '示例值'))
        +   (f.note ? '<span class="fld-note">' + esc(f.note) + '</span>' : '') + '</span></div>'
        + '</div>';
    }
    return '<div class="fa-card" data-fa-card="' + i + '">'
      + '<div class="fa-head" data-fa-head="' + i + '">'
      +   '<span class="fa-idx">' + (i + 1) + '</span>'
      +   '<span class="fa-name">' + esc(f.label || '（未命名）') + '</span>'
      +   '<span class="chip">' + esc(typeName(f.type)) + '</span>'
      +   '<span class="fa-switches">' + sw('show', '展示') + sw('filter', '筛选') + sw('adminOnly', '仅后台') + sw('required', '必填') + '</span>'
      +   '<span style="color:var(--faint)">' + (open ? '▾' : '▸') + '</span>'
      + '</div>' + body + '</div>';
  }).join('');
  /* 事件绑定 */
  wrap.querySelectorAll('[data-fa]').forEach(el => el.addEventListener('change', () => {
    faModel[Number(el.dataset.i)][el.dataset.fa] = el.checked;
  }));
  wrap.querySelectorAll('[data-fa-text]').forEach(el => el.addEventListener('input', () => {
    faModel[Number(el.dataset.i)][el.dataset.faText] = el.value;
    const head = wrap.querySelector('[data-fa-head="' + el.dataset.i + '"] .fa-name');
    if (head && el.dataset.faText === 'label') head.textContent = el.value || '（未命名）';
  }));
  wrap.querySelectorAll('[data-fa-opts]').forEach(el => el.addEventListener('change', () => {
    faModel[Number(el.dataset.faOpts)].options = el.value.split(/[,，]/).map(s => s.trim()).filter(s => s !== '');
    renderFieldList();
  }));
  wrap.querySelectorAll('[data-fa-opt-del]').forEach(el => el.addEventListener('click', () => {
    const [i, oi] = el.dataset.faOptDel.split(':').map(Number);
    faModel[i].options.splice(oi, 1);
    renderFieldList();
  }));
  wrap.querySelectorAll('[data-fa-type]').forEach(el => el.addEventListener('click', () => {
    faModel[Number(el.dataset.i)].type = el.dataset.faType;
    renderFieldList();
  }));
  wrap.querySelectorAll('[data-fa-move]').forEach(el => el.addEventListener('click', () => {
    const [i, d] = el.dataset.faMove.split(':').map(Number);
    const j = i + d;
    if (j < 0 || j >= faModel.length) return;
    [faModel[i], faModel[j]] = [faModel[j], faModel[i]];
    renderFieldList();
  }));
  wrap.querySelectorAll('[data-fa-del]').forEach(el => el.addEventListener('click', () => {
    const i = Number(el.dataset.faDel);
    if (!confirm('确定删除字段「' + faModel[i].label + '」吗？已有商品的该字段数据将不再展示。')) return;
    faExpanded.delete(faModel[i].key);
    faModel.splice(i, 1);
    renderFieldList();
  }));
  wrap.querySelectorAll('[data-fa-head]').forEach(head => {
    head.addEventListener('click', e => {
      if (e.target.closest('input,label')) return;
      const key = faModel[Number(head.dataset.faHead)].key;
      faExpanded.has(key) ? faExpanded.delete(key) : faExpanded.add(key);
      renderFieldList();
    });
    /* 拖拽排序 */
    head.addEventListener('pointerdown', e => {
      if (e.target.closest('input,label,button')) return;
      const from = Number(head.dataset.faHead);
      const card = head.closest('.fa-card');
      let dragging = false, target = null, after = false;
      const move = ev => {
        if (!dragging && Math.abs(ev.clientY - e.clientY) < 6) return;
        dragging = true;
        card.classList.add('dragging');
        const over = document.elementFromPoint(ev.clientX, ev.clientY);
        const overCard = over && over.closest ? over.closest('[data-fa-card]') : null;
        wrap.querySelectorAll('.fa-card').forEach(c => c.classList.remove('drop-before', 'drop-after'));
        if (overCard && overCard !== card) {
          const rect = overCard.getBoundingClientRect();
          after = ev.clientY > rect.top + rect.height / 2;
          overCard.classList.add(after ? 'drop-after' : 'drop-before');
          target = Number(overCard.dataset.faCard);
        } else target = null;
      };
      const up = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        card.classList.remove('dragging');
        if (dragging && target !== null && target !== from) {
          const [item] = faModel.splice(from, 1);
          let to = target + (after ? 1 : 0);
          if (from < to) to--;
          faModel.splice(to, 0, item);
          renderFieldList();
        }
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
    });
  });
}

let csQrImage = '';
function buildCsCard() {
  setGroupEl('cs').innerHTML = '<div class="set-card"><h4>客服设置</h4><div class="form-grid">'
    + '<div class="form-group"><label for="csWechat">微信</label><input id="csWechat" type="text"></div>'
    + '<div class="form-group"><label for="csQq">QQ</label><input id="csQq" type="text"></div>'
    + '<div class="form-group"><label for="csPhone">电话</label><input id="csPhone" type="text"></div>'
    + '<div class="form-group"><label for="csHours">营业时间</label><input id="csHours" type="text" placeholder="如：9:00 - 24:00"></div>'
    + '<div class="form-group wide"><label for="csNote2">备注</label><textarea id="csNote2" rows="2"></textarea></div>'
    + '<div class="form-group wide"><label>客服二维码（选填）</label><div class="img-box">'
    +   '<div class="img-preview"><img id="csQrPreview" alt="二维码预览" hidden><span class="img-ph" id="csQrPh">无图</span></div>'
    +   '<div class="img-ctrl"><input type="file" id="csQrFile" accept="image/*" hidden>'
    +     '<button type="button" class="btn btn-outline btn-sm" id="csQrPick">选择二维码图片</button>'
    +     '<button type="button" class="btn btn-danger-ghost btn-sm" id="csQrClear">移除二维码</button>'
    +   '</div></div></div>'
    + '</div><label class="check-line"><input type="checkbox" id="csEnabled"> 前台显示客服悬浮窗</label>'
    + '<div class="btn-row" style="margin-top:14px"><button type="button" class="btn btn-primary" id="csSave">保存客服设置</button></div></div>';
  const upd = () => {
    $('csQrPreview').hidden = !csQrImage;
    $('csQrPh').hidden = !!csQrImage;
    if (csQrImage) $('csQrPreview').src = csQrImage;
  };
  $('csQrPick').addEventListener('click', () => $('csQrFile').click());
  $('csQrFile').addEventListener('change', e => {
    const f = e.target.files && e.target.files[0];
    if (f) readImageFile(f, d => { csQrImage = d; upd(); });
    e.target.value = '';
  });
  $('csQrClear').addEventListener('click', () => { csQrImage = ''; upd(); });
  $('csSave').addEventListener('click', async () => {
    try {
      await putSettings({ cs: {
        enabled: $('csEnabled').checked, wechat: $('csWechat').value.trim(), qq: $('csQq').value.trim(),
        phone: $('csPhone').value.trim(), hours: $('csHours').value.trim(),
        note: $('csNote2').value, qrImage: csQrImage,
      } }, '客服设置已保存');
    } catch (e) { toast(e.message); }
  });
}
function buildPopupCard() {
  setGroupEl('popup').innerHTML = '<div class="set-card"><h4>公告弹窗</h4>'
    + '<div class="form-group wide"><label for="popContent">公告内容（支持简单 HTML）</label>'
    + '<textarea id="popContent" rows="5" placeholder="如：新号上架，租号联系微信 xxx"></textarea></div>'
    + '<label class="check-line" style="margin-top:12px"><input type="checkbox" id="popEnabled"> 前台弹出公告</label>'
    + '<div class="btn-row" style="margin-top:14px">'
    +   '<button type="button" class="btn btn-primary" id="popSave">保存公告</button>'
    +   '<button type="button" class="btn btn-outline" id="popPreview">预览</button></div></div>';
  $('popSave').addEventListener('click', async () => {
    try {
      await putSettings({ popup: { enabled: $('popEnabled').checked, content: $('popContent').value } }, '公告已保存');
    } catch (e) { toast(e.message); }
  });
  $('popPreview').addEventListener('click', () => {
    openModal(modalHead('公告') + '<div class="rich-content">' + sanitizeHTML($('popContent').value) + '</div>'
      + '<div class="agree-actions"><button type="button" class="btn btn-primary" data-close>知道了</button></div>');
  });
}
function buildAgreementCard() {
  setGroupEl('agreement').innerHTML = '<div class="set-card"><h4>阅读协议</h4><div class="form-grid">'
    + '<div class="form-group wide"><label for="agrTitle">协议标题</label><input id="agrTitle" type="text" placeholder="如：租号须知"></div>'
    + '<div class="form-group wide"><label for="agrContent">协议内容（支持简单 HTML，内容变更后访客需重新同意）</label>'
    + '<textarea id="agrContent" rows="6"></textarea></div></div>'
    + '<label class="check-line"><input type="checkbox" id="agrEnabled"> 前台拦截展示协议</label>'
    + '<div class="btn-row" style="margin-top:14px">'
    +   '<button type="button" class="btn btn-primary" id="agrSave">保存协议</button>'
    +   '<button type="button" class="btn btn-outline" id="agrPreview">预览</button></div></div>';
  $('agrSave').addEventListener('click', async () => {
    try {
      await putSettings({ agreement: {
        enabled: $('agrEnabled').checked, title: $('agrTitle').value.trim(), content: $('agrContent').value,
      } }, '协议已保存');
    } catch (e) { toast(e.message); }
  });
  $('agrPreview').addEventListener('click', () => {
    openModal('<h3>' + esc($('agrTitle').value || '阅读协议') + '</h3>'
      + '<div class="rich-content" style="margin-top:12px">' + sanitizeHTML($('agrContent').value) + '</div>'
      + '<div class="agree-actions"><button type="button" class="btn btn-primary" data-close>关闭预览</button></div>');
  });
}
function buildRelinkCard() {
  setGroupEl('relink').innerHTML = '<div class="set-card"><h4>扫码核实（Relink）</h4>'
    + '<p class="form-hint" style="margin:0 0 14px">配置 Relink API Key 后，访客自助上架与后台编辑商品时可扫码核实哈夫币、角色皮肤与刀皮，'
    + '展示时带「已核实」标记。每次核实消耗 6 积分（约 6 厘钱），积分由店主账号承担；公开接口已按 IP 限流防刷。'
    + 'Key 在 relink.wiki 开发者平台创建，每日签到可领免费积分。</p>'
    + '<div class="form-group wide"><label for="relinkKey">Relink API Key</label>'
    +   '<input id="relinkKey" type="password" placeholder="留空表示不修改" autocomplete="off"></div>'
    + '<p class="form-hint" id="relinkStatus"></p>'
    + '<label class="check-line" style="margin-top:12px"><input type="checkbox" id="showVerify"> 显示扫码核实入口（前台自助上架与后台编辑商品，默认隐藏）</label><br>'
    + '<label class="check-line" style="margin-top:12px"><input type="checkbox" id="requireVerify"> 强制核实：自助上架必须先扫码核实才能提交</label>'
    + '<div class="btn-row" style="margin-top:14px">'
    +   '<button type="button" class="btn btn-primary" id="relinkSave">保存核实设置</button>'
    +   '<button type="button" class="btn btn-danger-ghost" id="relinkClear">清除 API Key</button></div></div>';
  $('relinkSave').addEventListener('click', async () => {
    try {
      await putSettings({
        relinkApiKey: $('relinkKey').value.trim(),
        requireVerify: $('requireVerify').checked,
        showVerify: $('showVerify').checked,
      }, '核实设置已保存');
      $('relinkKey').value = '';
    } catch (e) { toast(e.message); }
  });
  $('relinkClear').addEventListener('click', async () => {
    if (!confirm('确定清除 Relink API Key 吗？清除后扫码核实功能关闭。')) return;
    try {
      await putSettings({ relinkApiKey: '', relinkApiKeyClear: true, requireVerify: false, showVerify: false }, 'API Key 已清除');
    } catch (e) { toast(e.message); }
  });
}
function buildDfCard() {
  setGroupEl('df').innerHTML = '<div class="set-card"><h4>三角洲游戏数据</h4>'
    + '<p class="form-hint" style="margin:0 0 12px">干员、武器等基础数据来自 delta-force-core，每日自动检查更新；'
    + '红皮/刀皮可选范围见下方皮肤图鉴。</p>'
    + '<p id="dfInfo" style="margin:0 0 14px">加载中…</p>'
    + '<button type="button" class="btn btn-outline" id="dfUpdateBtn">立即更新</button></div>';
  $('dfUpdateBtn').addEventListener('click', async () => {
    const btn = $('dfUpdateBtn'); btn.disabled = true; btn.textContent = '更新中…';
    try {
      const d = await api('/api/admin/df/update', { method: 'POST' });
      toast('游戏数据已更新至 ' + (d.version || '最新版'));
      fillDfInfo();
    } catch (e) { toast(e.message); }
    btn.disabled = false; btn.textContent = '立即更新';
  });
}
function buildSkinsCard() {
  const el = setGroupEl('df');
  el.insertAdjacentHTML('beforeend', '<div class="set-card"><h4>皮肤图鉴（红皮 / 刀皮）</h4>'
    + '<p class="form-hint" style="margin:0 0 12px">可选范围来自 Relink 藏品/皮肤图鉴：红皮为干员皮肤，刀皮为近战皮肤。'
    + '手动更新需已配置 Relink API Key，每次消耗少量积分（约 1 次图鉴查询）。'
    + '图鉴未收录的新皮肤可在表单中手动输入追加。</p>'
    + '<p id="skinsInfo" style="margin:0 0 14px">加载中…</p>'
    + '<button type="button" class="btn btn-outline" id="skinsUpdateBtn">立即更新图鉴</button></div>');
  $('skinsUpdateBtn').addEventListener('click', async () => {
    const btn = $('skinsUpdateBtn'); btn.disabled = true; btn.textContent = '更新中…';
    try {
      const d = await api('/api/admin/skins/update', { method: 'POST' });
      toast('图鉴已更新：红皮 ' + d.redCount + ' 条，刀皮 ' + d.daggerCount + ' 条');
      skinsCatalog = null; skinsCatalogPromise = null;
      fillSkinsInfo();
    } catch (e) { toast(e.message); }
    btn.disabled = false; btn.textContent = '立即更新图鉴';
  });
  fillSkinsInfo();
}
async function fillSkinsInfo() {
  const el = $('skinsInfo'); if (!el) return;
  try {
    const d = await (await fetch('/api/skins')).json();
    el.textContent = '红皮 ' + (d.redSkins || []).length + ' 条 · 刀皮 ' + (d.daggerSkins || []).length + ' 条'
      + (d.updatedAt ? ' · 更新于 ' + formatTime(d.updatedAt) : '');
  } catch (e) { el.textContent = '图鉴加载失败'; }
}
async function fillDfInfo() {
  const el = $('dfInfo'); if (!el) return;
  try {
    const d = await (await fetch('/api/df')).json();
    const ops = (d.operators || []).reduce((n, c) => n + (c.operators || []).length, 0);
    const wps = (d.weapons || []).reduce((n, c) => n + (c.weapons || []).length, 0);
    el.textContent = '当前版本 ' + (d.version || '未知') + ' · 干员 ' + ops + ' 名 · 武器 ' + wps + ' 把'
      + (d.updatedAt ? ' · 更新于 ' + formatTime(d.updatedAt) : '');
  } catch (e) { el.textContent = '游戏数据加载失败'; }
}
function buildBackupCard() {
  setGroupEl('backup').innerHTML = '<div class="set-card"><h4>数据备份</h4>'
    + '<div class="btn-row">'
    +   '<button type="button" class="btn btn-primary" id="backupDownload">下载备份文件</button>'
    +   '<button type="button" class="btn btn-outline" id="backupRestoreBtn">从备份恢复</button>'
    +   '<input type="file" id="backupFile" accept="application/json,.json" hidden>'
    + '</div>'
    + '<p class="form-hint">备份包含全部设置、商品（含已下架）与待审核申请，敏感信息（密码、API Key）已脱敏。'
    + '恢复会用备份覆盖当前数据，恢复前服务器会自动留一份快照。</p>'
    + '<div id="backupList"><p class="form-hint">加载中…</p></div></div>'
    + '<div class="set-card"><h4>WebDAV 云备份</h4><div class="form-grid">'
    +   '<div class="form-group wide"><label for="wdUrl">WebDAV 地址</label><input id="wdUrl" type="text" placeholder="如：https://dav.example.com/dav"></div>'
    +   '<div class="form-group"><label for="wdUser">用户名</label><input id="wdUser" type="text" autocomplete="off"></div>'
    +   '<div class="form-group"><label for="wdPass">密码（留空表示不修改）</label><input id="wdPass" type="password" autocomplete="off"></div>'
    +   '<div class="form-group"><label for="wdDir">远程目录</label><input id="wdDir" type="text" placeholder="shop-backups"></div>'
    + '</div>'
    + '<label class="check-line"><input type="checkbox" id="wdEnabled"> 启用 WebDAV 自动同步</label>'
    + '<p class="form-hint" id="wdStatus"></p>'
    + '<div class="btn-row" style="margin-top:12px">'
    +   '<button type="button" class="btn btn-primary" id="wdSave">保存配置</button>'
    +   '<button type="button" class="btn btn-outline" id="wdTest">测试连接</button>'
    +   '<button type="button" class="btn btn-outline" id="wdSync">立即上传</button>'
    + '</div>'
    + '<h4 style="margin-top:22px">已上传的版本</h4>'
    + '<div class="btn-row"><button type="button" class="btn btn-ghost btn-sm" id="wdRefresh">刷新列表</button></div>'
    + '<div id="wdVersionList"><p class="form-hint">尚未加载。</p></div></div>';
  $('backupDownload').addEventListener('click', async () => {
    try {
      const res = await fetch('/api/admin/backup');
      if (!res.ok) {
        let ed = null; try { ed = await res.json(); } catch (e) { /* ignore */ }
        throw new Error((ed && ed.msg) || ('下载失败（' + res.status + '）'));
      }
      const blob = await res.blob();
      const d = new Date(), p = x => String(x).padStart(2, '0');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = '店铺备份-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + '.json';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      toast('备份文件已下载');
    } catch (e) { toast(e.message); }
  });
  $('backupRestoreBtn').addEventListener('click', () => $('backupFile').click());
  $('backupFile').addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    if (!confirm('确定用该备份覆盖当前全部数据吗？\n\n恢复前服务器会自动留存一份当前数据的快照，但请再次确认你选的是正确的备份文件。')) {
      e.target.value = ''; return;
    }
    try {
      const data = JSON.parse(await f.text());
      await api('/api/admin/restore', { method: 'POST', body: JSON.stringify(data) });
      await refreshState();
      fillSettingsUI();
      toast('数据已恢复');
    } catch (err) { toast('恢复失败：' + err.message); }
    e.target.value = '';
  });
  const wdCfg = () => ({
    url: $('wdUrl').value.trim(), username: $('wdUser').value.trim(),
    password: $('wdPass').value, remoteDir: $('wdDir').value.trim() || 'shop-backups',
    enabled: $('wdEnabled').checked,
  });
  $('wdSave').addEventListener('click', async () => {
    const cfg = wdCfg();
    if (cfg.enabled && !cfg.url) { toast('启用 WebDAV 前请先填写地址'); return; }
    try { await putSettings({ webdav: cfg }, 'WebDAV 配置已保存'); $('wdPass').value = ''; }
    catch (e) { toast(e.message); }
  });
  $('wdTest').addEventListener('click', async e => {
    const btn = e.target; btn.disabled = true; btn.textContent = '测试中…';
    try {
      const d = await api('/api/admin/webdav/test', { method: 'POST', body: JSON.stringify(wdCfg()) });
      toast(d.msg || '连接成功');
    } catch (err) { toast(err.message); }
    btn.disabled = false; btn.textContent = '测试连接';
  });
  $('wdSync').addEventListener('click', async e => {
    const btn = e.target; btn.disabled = true; btn.textContent = '上传中…';
    try {
      const d = await api('/api/admin/webdav/sync', { method: 'POST', body: '{}' });
      toast(d.msg || '已上传');
      await refreshState(); fillSettingsUI();
      loadWdVersions();
    } catch (err) { toast(err.message); }
    btn.disabled = false; btn.textContent = '立即上传';
  });
  $('wdRefresh').addEventListener('click', loadWdVersions);
}
async function loadBackupList() {
  const el = $('backupList'); if (!el) return;
  try {
    const d = await api('/api/admin/backups');
    const files = d.files || [];
    if (!files.length) { el.innerHTML = '<p class="form-hint">服务器上暂无本地备份（每天自动生成一份）。</p>'; return; }
    el.innerHTML = '<div class="bk-list">' + files.map(f =>
      '<div class="bk-row"><div class="bk-info"><span class="bk-name">' + esc(f.name) + '</span>'
      + '<span class="bk-meta">' + (f.mtime ? esc(formatTime(f.mtime)) + ' · ' : '') + esc(fmtSize(f.size)) + '</span></div>'
      + '<div class="bk-btns"><button type="button" class="btn btn-outline btn-sm" data-bk-restore="' + esc(f.name) + '">还原</button>'
      + '<button type="button" class="btn btn-danger-ghost btn-sm" data-bk-del="' + esc(f.name) + '">删除</button></div></div>'
    ).join('') + '</div>';
    el.querySelectorAll('[data-bk-restore]').forEach(b => b.addEventListener('click', async () => {
      if (!confirm('确定用服务器上的备份「' + b.dataset.bkRestore + '」覆盖当前全部数据吗？\n\n恢复前服务器会自动留存一份当前数据的快照。')) return;
      try {
        await api('/api/admin/backups/' + encodeURIComponent(b.dataset.bkRestore), { method: 'POST' });
        await refreshState(); fillSettingsUI();
        toast('已从本地备份恢复');
      } catch (e) { toast(e.message); }
    }));
    el.querySelectorAll('[data-bk-del]').forEach(b => b.addEventListener('click', async () => {
      if (!confirm('确定删除服务器上的备份「' + b.dataset.bkDel + '」吗？删除后不可恢复。')) return;
      try {
        await api('/api/admin/backups/' + encodeURIComponent(b.dataset.bkDel), { method: 'DELETE' });
        loadBackupList();
        toast('备份已删除');
      } catch (e) { toast(e.message); }
    }));
  } catch (e) { el.innerHTML = '<p class="form-hint">备份列表加载失败：' + esc(e.message) + '</p>'; }
}
let wdListLoaded = false;
async function loadWdVersions() {
  const el = $('wdVersionList'); if (!el) return;
  el.innerHTML = '<p class="form-hint">加载中…</p>';
  try {
    const d = await api('/api/admin/webdav/backups');
    wdListLoaded = true;
    const files = d.files || [];
    if (!files.length) { el.innerHTML = '<p class="form-hint">远程暂无已上传的版本。</p>'; return; }
    el.innerHTML = '<div class="bk-list">' + files.map((f, i) =>
      '<div class="bk-row"><div class="bk-info"><span class="bk-name">' + esc(f.name)
      + (i === 0 ? ' <span class="chip green">最新</span>' : '') + '</span>'
      + '<span class="bk-meta">' + (f.mtime ? esc(formatTime(f.mtime)) + ' · ' : '') + esc(fmtSize(f.size)) + '</span></div>'
      + '<div class="bk-btns"><button type="button" class="btn btn-outline btn-sm" data-wd-dl="' + esc(f.name) + '">拉回本地</button>'
      + '<button type="button" class="btn btn-outline btn-sm" data-wd-restore="' + esc(f.name) + '">恢复此版本</button></div></div>'
    ).join('') + '</div>';
    el.querySelectorAll('[data-wd-dl]').forEach(b => b.addEventListener('click', async () => {
      try {
        const d2 = await api('/api/admin/webdav/download', { method: 'POST', body: JSON.stringify({ name: b.dataset.wdDl }) });
        toast(d2.msg || '已拉回本地备份');
        loadBackupList();
      } catch (e) { toast(e.message); }
    }));
    el.querySelectorAll('[data-wd-restore]').forEach(b => b.addEventListener('click', async () => {
      if (!confirm('确定恢复 WebDAV 版本「' + b.dataset.wdRestore + '」吗？当前数据将被覆盖（恢复前会自动留快照）。')) return;
      try {
        const d2 = await api('/api/admin/webdav/restore', { method: 'POST', body: JSON.stringify({ name: b.dataset.wdRestore }) });
        await refreshState(); fillSettingsUI();
        toast(d2.msg || '已恢复');
      } catch (e) { toast(e.message); }
    }));
  } catch (e) { el.innerHTML = '<p class="form-hint">版本列表加载失败：' + esc(e.message) + '</p>'; }
}
function buildUsageCard() {
  setGroupEl('usage').innerHTML = '<div class="set-card"><h4>使用说明</h4><ol class="usage-list">'
    + '<li>商品的新增、编辑、上架/下架<b>保存后前台立即生效</b>，无需再导出文件；</li>'
    + '<li>客户点「自助上架」提交后，申请会直接出现在「待审核」，点「通过」自动上架；</li>'
    + '<li>配置 Relink API Key 后，客户上架时可扫码核实账号，展示带「已核实」标记；</li>'
    + '<li>所有数据保存在服务器上，任何设备打开网页看到的是同一份数据；</li>'
    + '<li>上线后请立即修改默认密码，并保管好后台入口路径与服务器登录信息。</li>'
    + '</ol></div>';
}

function fillSettingsUI() {
  const s = store.settings;
  if (!$('setStoreName')) return;
  $('setStoreName').value = s.storeName || '';
  $('setContact').value = s.contact || '';
  $('setCopyTemplate').value = s.copyTemplate || '';
  $('setAdminPath').value = s.adminPath || '';
  $('adminPathHint').textContent = '完整入口：' + location.protocol + '//' + location.host + '/' + (s.adminPath || '');
  const cs = s.cs || {};
  $('csWechat').value = cs.wechat || ''; $('csQq').value = cs.qq || '';
  $('csPhone').value = cs.phone || ''; $('csHours').value = cs.hours || '';
  $('csNote2').value = cs.note || ''; $('csEnabled').checked = cs.enabled !== false;
  csQrImage = cs.qrImage || '';
  $('csQrPreview').hidden = !csQrImage; $('csQrPh').hidden = !!csQrImage;
  if (csQrImage) $('csQrPreview').src = csQrImage;
  const pop = s.popup || {};
  $('popContent').value = pop.content || ''; $('popEnabled').checked = pop.enabled !== false;
  const ag = s.agreement || {};
  $('agrTitle').value = ag.title || ''; $('agrContent').value = ag.content || '';
  $('agrEnabled').checked = ag.enabled !== false;
  $('relinkStatus').textContent = s.hasRelinkApiKey ? '当前已配置 API Key' + (s.showVerify ? '，扫码核实入口已显示。' : '，扫码核实入口已隐藏（勾选下方开关后显示）。') : '当前未配置 API Key，扫码核实未开启。';
  $('requireVerify').checked = !!s.requireVerify;
  $('showVerify').checked = !!s.showVerify;
  const wd = s.webdav || {};
  $('wdUrl').value = wd.url || ''; $('wdUser').value = wd.username || '';
  $('wdDir').value = wd.remoteDir || 'shop-backups';
  $('wdEnabled').checked = wd.enabled !== false;
  $('wdStatus').textContent = (wd.hasPassword ? '密码已保存。' : '尚未保存密码。')
    + (wd.lastSyncAt ? ' 上次同步：' + formatTime(wd.lastSyncAt) + (wd.lastSyncOk ? '（成功）' : '（失败）')
      + (wd.lastSyncMsg ? ' ' + wd.lastSyncMsg : '') : '');
  faLoadModel();
  renderFieldList();
  fillDfInfo();
  loadBackupList();
  if (!wdListLoaded && wd.url) loadWdVersions();
}

/* ---------------- 初始化 ---------------- */
function bindEvents() {
  /* 前台 */
  let searchT = null;
  $('searchInput').addEventListener('input', () => {
    updateSearchClear();
    clearTimeout(searchT);
    searchT = setTimeout(renderFrontend, 120);
  });
  $('searchClear').addEventListener('click', () => {
    $('searchInput').value = ''; updateSearchClear(); renderFrontend(); $('searchInput').focus();
  });
  $('filterToggle').addEventListener('click', () => {
    view.filterOpen = !view.filterOpen;
    renderFrontend();
  });
  $('viewSwitch').addEventListener('click', e => {
    const b = e.target.closest('[data-view]');
    if (!b) return;
    view.mode = b.dataset.view;
    localStorage.setItem('shop_view_mode', view.mode);
    renderFrontend();
  });
  $('applyBtn').addEventListener('click', openApply);
  $('applyBtnTop').addEventListener('click', openApply);
  $('adminBack').addEventListener('click', hideAdmin);
  let resizeT = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(renderFrontend, 200);
  });

  /* 后台登录 */
  $('aLoginBtn').addEventListener('click', doAdminLogin);
  ['aUser', 'aPass'].forEach(id => $(id).addEventListener('keydown', e => { if (e.key === 'Enter') doAdminLogin(); }));
  const savedUser = localStorage.getItem('shop_admin_user');
  if (savedUser) $('aUser').value = savedUser;

  /* 后台导航与商品列表 */
  ['list', 'pending', 'form', 'settings'].forEach(v => {
    $('tab-' + v).addEventListener('click', () => {
      if (v === 'form') openForm(null);
      else if (v === 'settings') { showView('settings'); fillSettingsUI(); }
      else showView(v);
    });
  });
  $('adminLogout').addEventListener('click', logout);
  $('adminSearch').addEventListener('input', () => {
    $('adminSearchClear').hidden = !$('adminSearch').value;
    renderAdmin();
  });
  $('adminSearchClear').addEventListener('click', () => {
    $('adminSearch').value = ''; $('adminSearchClear').hidden = true; renderAdmin();
  });
  $('adminList').addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (el && el.dataset.act !== 'status') adminProductAction(el.dataset.act, el.dataset.id, el);
  });
  $('adminList').addEventListener('change', e => {
    const el = e.target.closest('[data-act="status"]');
    if (el) adminProductAction('status', el.dataset.id, el);
  });
  $('pendingList').addEventListener('click', e => {
    const el = e.target.closest('[data-pend]');
    if (el) pendingAction(el.dataset.pend, el.dataset.id, el);
  });

  /* 商品表单 */
  $('productForm').addEventListener('submit', saveProduct);
  $('formBack').addEventListener('click', () => {
    showView(pendEditId ? 'pending' : 'list');
    pendEditId = null;
  });
  $('relinkFormBtn').addEventListener('click', () => {
    if (!store.settings.hasRelinkApiKey) { toast('请先在设置里配置 Relink API Key'); return; }
    openVerify('admin', (summary) => {
      fillVerifiedIntoForm('f_', summary);
      if (!$('f_name').value && summary.nickname) $('f_name').value = summary.nickname;
      formVerified = {
        verifiedAt: summary.verifiedAt || Date.now(), verifiedCoins: summary.coins || 0,
        verifiedLevel: summary.level || 0, verifiedRankpoint: summary.rankpoint || 0,
      };
      updateVerifyNote();
    });
  });
  $('imgPick').addEventListener('click', () => $('imgFile').click());
  $('imgFile').addEventListener('change', e => {
    const f = e.target.files && e.target.files[0];
    if (f) readImageFile(f, d => { formImage = d; updateImagePreview(); });
    e.target.value = '';
  });
  $('imgClear').addEventListener('click', () => { formImage = ''; $('imgUrl').value = ''; updateImagePreview(); });
  $('imgUrlBtn').addEventListener('click', () => {
    const v = $('imgUrl').value.trim();
    if (!v) { toast('请先粘贴图片链接'); return; }
    if (!/^https?:\/\//i.test(v)) { toast('只支持 http/https 图片链接'); return; }
    formImage = v; updateImagePreview(); toast('已使用图片链接');
  });
}

async function init() {
  bindEvents();
  genFields('formFields', 'f_');
  buildSettings();
  const boot = window.__BOOT;
  if (boot && boot.products) {
    store.settings = boot.settings || {};
    store.products = boot.products || [];
    applyFieldConfig(store.settings.productFields);
    renderFrontend();
  }
  try {
    const d = await api('/api/store');
    store.settings = d.settings || {};
    store.products = d.products || [];
    applyFieldConfig(store.settings.productFields);
    renderFrontend();
    buildCsFloat();
    maybeShowPopup();
    maybeShowAgreement();
  } catch (e) { /* 首屏已有 BOOT 数据，静默 */ }
  if (ADMIN_MODE) {
    try {
      applyState(await api('/api/admin/state'));
      showAdmin();
      sessionStorage.setItem('shop_login', '1');
    } catch (e) { /* 未登录，显示登录框 */ }
  } else if (sessionStorage.getItem('shop_login') === '1') {
    try {
      applyState(await api('/api/admin/state'));
      showAdmin();
    } catch (e) { sessionStorage.removeItem('shop_login'); }
  }
}
document.addEventListener('DOMContentLoaded', init);
