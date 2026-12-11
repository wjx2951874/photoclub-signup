#!/usr/bin/env node
/**
 * 摄影社招新报名系统（零依赖版）
 * 只需要 Node.js 18+，不需要 npm install
 *
 * 核心逻辑：
 *   1. 学生输入学号 → 后端查白名单 → 命中才放行，并把姓名班级带出来
 *   2. 每个学号只能提交一次
 *   3. 图片前端压缩后以 base64 传入，后端落盘
 *   4. 后台口令登录，可看名单、导出 CSV、一键关停
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const ANSWERS_PATH = path.join(DATA_DIR, 'answers.jsonl');
const WHITELIST_PATH = path.join(DATA_DIR, 'whitelist.csv');
const CONFIG_PATH = path.join(ROOT, 'config.json');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// 首次运行自动从模板生成配置
if (!fs.existsSync(CONFIG_PATH)) {
  const example = path.join(ROOT, 'config.example.json');
  if (!fs.existsSync(example)) {
    console.error('[错误] 找不到 config.json 也找不到 config.example.json');
    process.exit(1);
  }
  fs.copyFileSync(example, CONFIG_PATH);
  console.log('[配置] 已从模板生成 config.json，记得改 adminPassword');
}

const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
const PORT = Number(process.env.PORT || config.port || 3000);

/* ------------------------------------------------------------------ */
/* 归一化                                                              */
/* ------------------------------------------------------------------ */
function normName(v) {
  // 姓名：去掉所有空白（含全角空格），保证「张 伟」和「张伟」能对上
  return String(v == null ? '' : v)
    .replace(/[\s\u00a0\u3000]/g, '')
    .replace(/[（）()·.]/g, '');
}

function normCls(v) {
  // 班级：1班 / 01班 / 高一1班 / 一班 都归一成「1班」
  let s = String(v == null ? '' : v).replace(/[\s\u00a0\u3000]/g, '');
  s = s.replace(/^(高[一二三]|20\d{2}级?|初[一二三])/, '');
  const cn = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const m = s.match(/^([一二三四五六七八九十]+)班$/);
  if (m) {
    const t = m[1];
    if (t.length === 1) return cn[t] + '班';
    if (t.length === 2 && t[0] === '十') return (10 + (cn[t[1]] || 0)) + '班';
    if (t.length === 2 && t[1] === '十') return ((cn[t[0]] || 0) * 10) + '班';
  }
  const d = s.match(/^0*(\d+)\s*班?$/);
  if (d) return Number(d[1]) + '班';
  return s;
}

/* ------------------------------------------------------------------ */
/* 白名单：按姓名索引，同名的人放在同一个数组里                        */
/* CSV 格式：姓名,班级,性别                                            */
/* ------------------------------------------------------------------ */
let whitelist = new Map(); // name -> [{ cls, sex }]
let whitelistMtime = 0;
let whitelistTotal = 0;
let sameNameSameCls = []; // 同班同名，系统无法区分，需要人工

function loadWhitelist(force) {
  if (!fs.existsSync(WHITELIST_PATH)) {
    if (force) {
      console.log('[白名单] 没有 data/whitelist.csv，当前没人能报名');
      console.log('[白名单] 把真实名单按 whitelist.sample.csv 的格式放进去即可，改完不用重启');
    }
    return;
  }
  const mtime = fs.statSync(WHITELIST_PATH).mtimeMs;
  if (!force && mtime === whitelistMtime) return;

  sameNameSameCls = [];
  const text = fs.readFileSync(WHITELIST_PATH, 'utf8').replace(/^\uFEFF/, '');
  const next = new Map();
  let total = 0;
  let lineNo = 0;
  let bad = 0;

  for (const raw of text.split(/\r?\n/)) {
    lineNo++;
    const line = raw.trim();
    if (!line) continue;
    const cells = line.split(/[,\t;]/).map((s) => s.replace(/^"|"$/g, '').trim());
    const name = normName(cells[0]);
    const cls = normCls(cells[1]);
    if (!name) continue;
    // 跳过表头
    if (/^(姓名|学生姓名|name)$/i.test(name)) continue;
    if (!cls) { bad++; continue; }
    if (cells.length > 5) {
      console.warn(`[白名单] 第 ${lineNo} 行有 ${cells.length} 个字段，可能是上一行末尾漏了换行，请检查`);
    }
    if (!next.has(name)) next.set(name, []);
    const list = next.get(name);
    // 同一个人重复出现（列表里已有同名同班）→ 跳过，但记下来
    if (list.some((p) => normCls(p.cls) === cls)) {
      if (!sameNameSameCls.some((s) => s.name === name && s.cls === cls)) {
        sameNameSameCls.push({ name, cls });
      }
      continue;
    }
    list.push({ cls, sex: cells[2] || '' });
    total++;
  }

  whitelist = next;
  whitelistMtime = mtime;
  whitelistTotal = total;
  const dupNames = [...next.values()].filter((v) => v.length > 1).length;
  console.log(`[白名单] 载入 ${total} 人，${next.size} 个姓名，其中 ${dupNames} 个姓名有重名${bad ? `，跳过缺班级 ${bad} 行` : ''}`);
  if (sameNameSameCls.length) {
    console.log(`[白名单] 以下 ${sameNameSameCls.length} 组同班同名，系统区分不了，请人工核对：`);
    sameNameSameCls.forEach((s) => console.log(`  - ${s.name} ${s.cls}`));
  }
}

/* ------------------------------------------------------------------ */
/* 答卷                                                                */
/* ------------------------------------------------------------------ */
let submitted = new Set(); // 已提交的「姓名|班级」
let recordCount = 0;

function personKey(name, cls) {
  return normName(name) + '|' + normCls(cls);
}

function loadAnswers() {
  submitted = new Set();
  recordCount = 0;
  if (!fs.existsSync(ANSWERS_PATH)) return;
  for (const line of fs.readFileSync(ANSWERS_PATH, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (r && r.name) { submitted.add(personKey(r.name, r.cls)); recordCount++; }
    } catch (e) { /* 坏行忽略，不影响其他数据 */ }
  }
  console.log(`[答卷] 已有 ${recordCount} 份`);
}

function appendAnswer(rec) {
  fs.appendFileSync(ANSWERS_PATH, JSON.stringify(rec) + '\n', 'utf8');
  submitted.add(personKey(rec.name, rec.cls));
  recordCount++;
}

function readAllAnswers() {
  const out = [];
  if (!fs.existsSync(ANSWERS_PATH)) return out;
  for (const line of fs.readFileSync(ANSWERS_PATH, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch (e) { /* ignore */ }
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* 简单的 IP 限流：防止有人用脚本刷接口                                */
/* ------------------------------------------------------------------ */
const buckets = new Map();
function limited(ip, max = 40, windowMs = 60000) {
  const now = Date.now();
  let b = buckets.get(ip);
  if (!b || now > b.reset) { b = { count: 0, reset: now + windowMs }; buckets.set(ip, b); }
  b.count++;
  return b.count > max;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of buckets) if (now > v.reset) buckets.delete(k);
}, 60000).unref();

/* ------------------------------------------------------------------ */
/* 后台口令                                                            */
/* ------------------------------------------------------------------ */
const adminTokens = new Map(); // token -> expireAt

function issueToken() {
  const token = crypto.randomBytes(24).toString('hex');
  adminTokens.set(token, Date.now() + 8 * 3600 * 1000); // 8 小时
  return token;
}
function checkToken(token) {
  const exp = adminTokens.get(token);
  if (!exp || Date.now() > exp) { adminTokens.delete(token); return false; }
  return true;
}

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function send(res, code, body, headers) {
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  }, headers || {}));
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) { reject(new Error('TOO_LARGE')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function nowIso() {
  return new Date().toISOString();
}

function isClosed() {
  if (config.closed) return true;
  if (config.deadline) {
    const t = new Date(config.deadline.replace(' ', 'T')).getTime();
    if (!isNaN(t) && Date.now() > t) return true;
  }
  return false;
}

function csvCell(v) {
  const s = Array.isArray(v) ? v.join(' / ') : String(v == null ? '' : v);
  return '"' + s.replace(/"/g, '""').replace(/\r?\n/g, ' ') + '"';
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = decodeURIComponent(url.pathname);
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

  try {
    /* ---------------- 接口 ---------------- */
    if (pathname.startsWith('/api/')) {
      if (limited(ip)) return send(res, 429, { ok: false, msg: '操作太频繁，歇一会儿再试' });

      /* 前端拿配置 */
      if (pathname === '/api/config' && req.method === 'GET') {
        return send(res, 200, {
          ok: true,
          clubName: config.clubName,
          schoolName: config.schoolName,
          deadlineText: config.deadlineText || '',
          closed: isClosed(),
          count: recordCount,
        });
      }

      /* 设备型号表（前端「先选品牌再选型号」用） */
      if (pathname === '/api/devices' && req.method === 'GET') {
        const f = path.join(DATA_DIR, 'devices.json');
        if (!fs.existsSync(f)) return send(res, 200, { ok: true, brands: [], models: [] });
        const d = JSON.parse(fs.readFileSync(f, 'utf8'));
        return send(res, 200, { ok: true, brands: d.brands || [], models: d.models || [] });
      }

      /* 姓名核验 */
      if (pathname === '/api/verify' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req, 4096) || '{}');
        const name = normName(body.name);
        const clsIn = normCls(body.cls);
        if (!name) return send(res, 200, { ok: false, code: 'EMPTY', msg: '请先填写姓名' });

        loadWhitelist(false);
        const people = whitelist.get(name);
        if (!people || !people.length) {
          return send(res, 200, {
            ok: false, code: 'NOT_FOUND', canContinue: true,
            msg: '名单里没有这个名字，可以继续填写，报名会单独交给社长核对',
          });
        }

        // 重名：必须从同名者的班级里挑一个，否则无法确定是谁
        let hit = null;
        if (people.length > 1) {
          const options = [...new Set(people.map((p) => p.cls))];
          hit = people.find((p) => normCls(p.cls) === clsIn) || null;
          if (!hit) {
            return send(res, 200, {
              ok: false, code: 'NEED_CLASS', dup: true,
              options,
              msg: `本年级有 ${people.length} 位同名同学，请选择你的班级`,
            });
          }
        } else {
          hit = people[0];
        }

        const key = personKey(name, hit.cls);
        if (submitted.has(key)) {
          return send(res, 200, {
            ok: false, code: 'DONE',
            name, cls: hit.cls,
            msg: '这份报名已经提交过了，不用重复填',
          });
        }
        if (isClosed()) {
          return send(res, 200, { ok: false, code: 'CLOSED', msg: '报名已经截止了' });
        }

        // 班级填了但和名单不一致：不提示、不拦截，只把结果留给后台
        return send(res, 200, {
          ok: true,
          name,
          cls: hit.cls,          // 名单里的班级
          clsInput: clsIn,       // 本人填的班级
          clsMatch: clsIn ? normCls(clsIn) === normCls(hit.cls) : null,
          dup: people.length > 1,
        });
      }

      /* 提交 */
      if (pathname === '/api/submit' && req.method === 'POST') {
        const raw = await readBody(req, (config.maxPhotoKB || 800) * 1024 * 2 + 200 * 1024);
        const body = JSON.parse(raw || '{}');
        const name = normName(body.name);
        const clsIn = normCls(body.cls);

        loadWhitelist(false);
        const people = whitelist.get(name);
        let hit = null;
        let notInList = false;
        if (!people || !people.length) {
          // 名单外（例如西校区）也允许提交，只在后台标记
          notInList = true;
        } else if (people.length > 1) {
          hit = people.find((p) => normCls(p.cls) === clsIn) || null;
          if (!hit) return send(res, 200, { ok: false, msg: '班级对不上，请返回第一步重选' });
        } else {
          hit = people[0];
        }

        const finalCls = notInList ? (clsIn || '未填') : hit.cls;
        const key = personKey(name, finalCls);
        if (submitted.has(key)) return send(res, 200, { ok: false, msg: '这份报名已经提交过了' });
        if (isClosed()) return send(res, 200, { ok: false, msg: '报名已经截止了' });

        const f = body.fields || {};
        if (!f.position) return send(res, 200, { ok: false, msg: '请选择报名职位' });
        if (!Array.isArray(f.deviceTypes) || !f.deviceTypes.length) {
          return send(res, 200, { ok: false, msg: '请选择你手上的设备' });
        }
        if (!String(f.contact || '').trim()) {
          return send(res, 200, { ok: false, msg: '留一个联系方式，方便通知面试' });
        }

        /* 处理图片 */
        let photo = '';
        if (typeof body.photo === 'string' && body.photo.startsWith('data:image/')) {
          const m = body.photo.match(/^data:image\/(jpeg|jpg|png|webp);base64,(.+)$/);
          if (m) {
            const buf = Buffer.from(m[2], 'base64');
            if (buf.length > (config.maxPhotoKB || 800) * 1024) {
              return send(res, 200, { ok: false, msg: '图片太大了，换一张试试' });
            }
            const ext = m[1] === 'png' ? 'png' : m[1] === 'webp' ? 'webp' : 'jpg';
            const safe = String(finalCls).replace(/[^\w]/g, '');
            const file = `${name}_${safe}_${Date.now()}.${ext}`;
            fs.writeFileSync(path.join(UPLOAD_DIR, file), buf);
            photo = 'uploads/' + file;
          }
        }

        const rec = {
          name,
          cls: finalCls,
          notInList,
          clsInput: clsIn,
          clsMatch: notInList ? null : (clsIn ? normCls(clsIn) === normCls(hit.cls) : null),
          dup: !notInList && people.length > 1,
          position: f.position || '',
          position2: f.position2 || '',
          deviceTypes: Array.isArray(f.deviceTypes) ? f.deviceTypes : [],
          brands: Array.isArray(f.brands) ? f.brands : [],
          models: Array.isArray(f.models) ? f.models : [],
          gear: Array.isArray(f.gear) ? f.gear : [],
          experience: f.experience || '',
          skill: Array.isArray(f.skill) ? f.skill : [],
          hours: f.hours || '',
          weekend: f.weekend || '',
          slot: Array.isArray(f.slot) ? f.slot : [],
          contact: String(f.contact || '').slice(0, 60),
          noViolation: !!f.noViolation,
          why: String(f.why || '').slice(0, 300),
          photo,
          at: nowIso(),
          ua: String(req.headers['user-agent'] || '').slice(0, 200),
        };
        appendAnswer(rec);
        console.log(`[新报名] ${rec.name} ${rec.cls} ${rec.position} 共 ${recordCount} 份`);
        return send(res, 200, { ok: true, name: rec.name, cls: rec.cls });
      }

      /* 后台登录 */
      if (pathname === '/api/admin/login' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req, 2048) || '{}');
        if (String(body.password || '') !== String(config.adminPassword || '')) {
          return send(res, 200, { ok: false, msg: '口令不对' });
        }
        return send(res, 200, { ok: true, token: issueToken() });
      }

      /* 后台数据 */
      if (pathname === '/api/admin/data' && req.method === 'GET') {
        if (!checkToken(url.searchParams.get('token'))) {
          return send(res, 401, { ok: false, msg: '登录已过期' });
        }
        loadWhitelist(true);
        return send(res, 200, {
          ok: true,
          total: recordCount,
          whitelistSize: whitelistTotal,
          notInListCount: readAllAnswers().filter((r) => r.notInList).length,
          closed: isClosed(),
          records: readAllAnswers().reverse(),
        });
      }

      /* 导出 CSV */
      if (pathname === '/api/admin/export' && req.method === 'GET') {
        if (!checkToken(url.searchParams.get('token'))) {
          return send(res, 401, { ok: false, msg: '登录已过期' });
        }
        const head = ['姓名', '班级', '名单内', '本人填写班级', '班级一致', '同名', '报名职位', '第二志愿', '设备类型', '品牌', '型号', '配件', '摄影经验', '后期能力', '每周时间', '周末外拍', '面试时段', '联系方式', '无违纪', '理由', '作品', '提交时间'];
        const rows = [head.map(csvCell).join(',')];
        for (const r of readAllAnswers()) {
          rows.push([
            r.name, r.cls, r.notInList ? '否' : '是', r.clsInput || '',
            r.notInList ? '' : (r.clsMatch === false ? '不一致' : (r.clsMatch === null ? '未填' : '一致')),
            r.dup ? '是' : '',
            r.position, r.position2, r.deviceTypes, r.brands, r.models, r.gear,
            r.experience, r.skill, r.hours, r.weekend, r.slot,
            r.contact, r.noViolation ? '已确认' : '', r.why, r.photo, r.at,
          ].map(csvCell).join(','));
        }
        return send(res, 200, '\ufeff' + rows.join('\r\n'), {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="signup-${new Date().toISOString().slice(0, 10)}.csv"`,
        });
      }

      /* 开关 */
      if (pathname === '/api/admin/toggle' && req.method === 'POST') {
        const body = JSON.parse(await readBody(req, 2048) || '{}');
        if (!checkToken(body.token)) return send(res, 401, { ok: false, msg: '登录已过期' });
        config.closed = !!body.closed;
        fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
        return send(res, 200, { ok: true, closed: config.closed });
      }

      return send(res, 404, { ok: false, msg: '接口不存在' });
    }

    /* ---------------- 静态文件 ---------------- */
    let rel = pathname === '/' ? '/index.html' : pathname;
    if (rel === '/admin' || rel === '/admin/') rel = '/admin.html';

    const filePath = path.normalize(path.join(PUBLIC_DIR, rel));
    if (!filePath.startsWith(PUBLIC_DIR)) return send(res, 403, { ok: false, msg: 'forbidden' });

    // 上传的作品图通过 /uploads/ 访问
    if (rel.startsWith('/uploads/')) {
      const up = path.normalize(path.join(DATA_DIR, rel));
      if (!up.startsWith(DATA_DIR) || !fs.existsSync(up)) return send(res, 404, { ok: false, msg: 'not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(up)] || 'application/octet-stream' });
      return fs.createReadStream(up).pipe(res);
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      return send(res, 404, { ok: false, msg: '页面不存在' });
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    console.error('[错误]', err.message);
    if (!res.headersSent) send(res, 500, { ok: false, msg: '服务器出错了，稍后再试' });
  }
});

/* ------------------------------------------------------------------ */
loadWhitelist(true);
loadAnswers();

server.listen(PORT, '0.0.0.0', () => {
  console.log('');
  console.log('  摄影社招新报名系统已启动');
  console.log(`  报名页  http://<服务器IP>:${PORT}/`);
  console.log(`  后台    http://<服务器IP>:${PORT}/admin`);
  console.log(`  名单    ${whitelistTotal} 人   已报名 ${recordCount} 人`);
  console.log('');
});