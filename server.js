// n8n-lite: zero-dependency workflow engine. Node stdlib only, all data in db.json.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const DB = path.join(__dirname, 'db.json'), PORT = process.env.PORT || 5678;
let db = { workflows: [], executions: [] }, loaded = false;
const lastRun = new Map();

// Uploads: only these extensions are accepted (kept in sync with the UI type selector).
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf', txt: 'text/plain; charset=utf-8', md: 'text/plain; charset=utf-8', json: 'application/json', csv: 'text/csv; charset=utf-8', js: 'text/javascript; charset=utf-8', ts: 'text/plain; charset=utf-8', css: 'text/css; charset=utf-8', zip: 'application/zip' };
const ALLOWED_EXT = new Set(Object.keys(MIME));
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const safeName = n => path.basename(String(n || '')).replace(/[^\w.\- ]+/g, '_');

function save() { fs.writeFileSync(DB + '.tmp', JSON.stringify(db, null, 2)); fs.renameSync(DB + '.tmp', DB); }
function seed() {
  db.workflows.push({
    id: crypto.randomUUID(), name: 'Example: Manual -> Set -> Code', active: false,
    nodes: [
      { id: '1', name: 'Manual Trigger', type: 'manualTrigger', parameters: {} },
      { id: '2', name: 'Set Greeting', type: 'set', parameters: { assignments: [{ key: 'greeting', value: 'Hello {{ $json.name || "world" }}' }] } },
      { id: '3', name: 'Add Timestamp', type: 'code', parameters: { code: 'return $input.map(i => ({ json: { ...i.json, ts: new Date().toISOString() } }))' } },
    ],
    connections: { 'Manual Trigger': { main: [[{ node: 'Set Greeting' }]] }, 'Set Greeting': { main: [[{ node: 'Add Timestamp' }]] } },
  });
}
// Keep-alive xN: KEEP_ALIVE_URLS is a comma-separated list of URLs (KEEP_ALIVE_URL still
// works as a single extra URL). One workflow per URL: scheduleTrigger 300s -> httpRequest GET,
// so Render doesn't spin those services down after 15 min idle. Names start with "Keep-alive:"
// and are auto-managed: synced on every boot (removed from env = workflow removed), so they
// survive Render's ephemeral filesystem wiping db.json.
function ensureKeepAlives() {
  const raw = [process.env.KEEP_ALIVE_URLS, process.env.KEEP_ALIVE_URL].filter(Boolean).join(',');
  const urls = [...new Set(raw.split(/[\s,;]+/).map(s => s.trim()).filter(Boolean).map(u => u.includes('://') ? u : 'https://' + u))];
  // Self-ping: on Render, RENDER_EXTERNAL_URL is set automatically — ping our own /healthz
  // every 5 min too, so this service never idles to sleep. Skipped if user already listed self.
  const selfUrl = (process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL || '').trim();
  if (selfUrl) {
    const hostOf = u => { try { return new URL(u).hostname; } catch { return u; } };
    if (!urls.some(u => hostOf(u) === hostOf(selfUrl))) urls.push(selfUrl.replace(/\/$/, '') + '/healthz');
  }
  const seen = {};
  const desired = urls.map(u => {
    let host; try { host = new URL(u).hostname; } catch { host = u; }
    const name = `Keep-alive: ${host}${seen[host] ? ' (' + (++seen[host]) + ')' : (seen[host] = 1, '')}`;
    return { url: u, name };
  });
  let changed = false;
  const keep = new Set(desired.map(d => d.name));
  db.workflows = db.workflows.filter(w => {
    if (w.name.startsWith('Keep-alive:') && !keep.has(w.name)) { changed = true; return false; }
    return true;
  });
  for (const { url, name } of desired) {
    const nodes = [
      { id: '1', name: 'Every 5 Minutes', type: 'scheduleTrigger', parameters: { intervalSeconds: 300 } },
      { id: '2', name: 'Ping URL', type: 'httpRequest', parameters: { method: 'GET', url } },
    ];
    const connections = { 'Every 5 Minutes': { main: [[{ node: 'Ping URL' }]] } };
    const wf = db.workflows.find(w => w.name === name);
    if (!wf) { db.workflows.push({ id: crypto.randomUUID(), name, nodes, connections, active: true }); changed = true; continue; }
    if (JSON.stringify({ n: wf.nodes, c: wf.connections, a: wf.active }) !== JSON.stringify({ n: nodes, c: connections, a: true })) { Object.assign(wf, { nodes, connections, active: true }); changed = true; }
  }
  return changed;
}
function load() {
  if (loaded) return; loaded = true;
  try { db = JSON.parse(fs.readFileSync(DB, 'utf8')); } catch {}
  db.workflows ||= []; db.executions ||= [];
  let changed = false;
  if (!db.workflows.length) { seed(); changed = true; }
  if (ensureKeepAlives()) changed = true;
  if (changed) save();
}

const norm = t => String(t || '').split('.').pop().toLowerCase().replace(/[^a-z]/g, '');
const clone = o => JSON.parse(JSON.stringify(o));
function evalExpr(expr, items) {
  return new Function('$json', '$input', '$item', `return (${expr})`)(items[0]?.json || {}, items, items[0] || { json: {} });
}
function resolve(v, items) {
  if (typeof v === 'string') {
    const m = v.match(/^\{\{([\s\S]+)\}\}$/);
    if (m) { try { return evalExpr(m[1], items); } catch { return ''; } }
    return v.replace(/\{\{([\s\S]+?)\}\}/g, (_, e) => { try { const r = evalExpr(e, items); return r == null ? '' : typeof r === 'object' ? JSON.stringify(r) : r; } catch { return ''; } });
  }
  if (Array.isArray(v)) return v.map(x => resolve(x, items));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, resolve(x, items)]));
  return v;
}
function setPath(obj, key, val) {
  const parts = key.split('.'); let o = obj;
  parts.slice(0, -1).forEach(p => { o[p] = o[p] && typeof o[p] === 'object' ? o[p] : {}; o = o[p]; });
  o[parts.at(-1)] = val;
}

async function execNode(node, items) {
  const p = node.parameters || {}, t = norm(node.type);
  if (['manualtrigger', 'scheduletrigger', 'webhooktrigger'].includes(t)) return items;
  if (t === 'set') {
    const list = p.assignments || (p.values ? Object.entries(p.values).map(([key, value]) => ({ key, value })) : []);
    return items.map(it => {
      const json = clone(it.json || {});
      for (const a of list) {
        let v = a.value;
        v = typeof v === 'string' && v.startsWith('=') ? evalExpr(v.slice(1), [it]) : resolve(v, [it]);
        setPath(json, a.key, v);
      }
      return { json };
    });
  }
  if (t === 'if') {
    const ok = evalExpr(p.condition || 'true', items);
    return ok ? [items, []] : [[], items];
  }
  if (t === 'code') {
    const code = p.code || p.jsCode || '';
    const fn = new Function('$input', '$json', '$item', `"use strict"; return (async () => { ${code} })()`);
    let r = await fn(items, items[0]?.json || {}, items[0] || { json: {} });
    if (r === undefined) return items;
    if (!Array.isArray(r)) r = [r];
    return r.map(x => x && typeof x === 'object' && 'json' in x ? x : { json: x });
  }
  if (t === 'httprequest') {
    let headers = resolve(p.headers || {}, items);
    if (typeof headers === 'string') { try { headers = JSON.parse(headers || '{}'); } catch { headers = {}; } }
    let body = p.body != null ? resolve(p.body, items) : undefined;
    if (body !== undefined && typeof body !== 'string') { body = JSON.stringify(body); headers['Content-Type'] ||= 'application/json'; }
    const res = await fetch(String(resolve(p.url, items)), { method: (p.method || 'GET').toUpperCase(), headers, body, signal: AbortSignal.timeout(30000) });
    const text = await res.text(); let parsed; try { parsed = JSON.parse(text); } catch {}
    const json = parsed && typeof parsed === 'object' ? { ...parsed, __statusCode: res.status } : { value: text, __statusCode: res.status };
    return [{ json }];
  }
  throw new Error(`Unknown node type: ${node.type}`);
}

async function executeWorkflow(wf, seedItems, startName) {
  const byName = Object.fromEntries((wf.nodes || []).map(n => [n.name || n.id, n]));
  const results = {}; let steps = 0;
  async function run(node, items) {
    if (++steps > 1000) throw new Error('Too many steps (possible cycle)');
    const out = await execNode(node, items), name = node.name || node.id;
    const follow = async (idx, its) => { if (!its.length) return; for (const c of wf.connections?.[name]?.main?.[idx] || []) if (byName[c.node]) await run(byName[c.node], its); };
    if (norm(node.type) === 'if') { results[name] = out[0].length ? out[0] : out[1]; await follow(0, out[0]); await follow(1, out[1]); }
    else { results[name] = out; await follow(0, out); }
  }
  try {
    const nodes = wf.nodes || [];
    const start = startName ? byName[startName] : nodes.find(n => ['manualtrigger', 'scheduletrigger', 'webhooktrigger'].includes(norm(n.type))) || nodes[0];
    if (!start) throw new Error('Workflow has no nodes');
    await run(start, seedItems || [{ json: { timestamp: new Date().toISOString() } }]);
  } catch (e) { e.results = results; throw e; }
  return results;
}

async function runAndLog(wf, seedItems, startName) {
  const rec = { id: crypto.randomUUID(), workflowId: wf.id, workflowName: wf.name, status: 'success', startedAt: new Date().toISOString(), data: seedItems || null };
  try { rec.results = await executeWorkflow(wf, seedItems, startName); }
  catch (e) { rec.status = 'error'; rec.error = e.message; rec.results = e.results || {}; }
  rec.finishedAt = new Date().toISOString();
  db.executions.unshift(rec); db.executions = db.executions.slice(0, 100); // cap: keeps db.json tiny
  save(); return rec;
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let s = ''; req.on('data', c => { s += c; if (s.length > 25e6) req.destroy(); }); // 25M chars fits a 10MB file as base64
    req.on('end', () => { try { resolveBody(s ? JSON.parse(s) : {}); } catch { resolveBody({}); } });
    req.on('error', reject);
  });
}
const send = (res, code, body, type = 'application/json') => { res.writeHead(code, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS' }); res.end(type === 'application/json' ? JSON.stringify(body) : body); };

function createServer() {
  load();
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost'), seg = url.pathname.split('/').filter(Boolean);
      if (req.method === 'OPTIONS') return send(res, 204, '');
      if (url.pathname === '/' && req.method === 'GET') return send(res, 200, fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8'), 'text/html');
      if (url.pathname === '/healthz') return send(res, 200, { ok: true });
      const body = ['POST', 'PUT'].includes(req.method) ? await readBody(req) : {};

      if (seg[0] === 'webhook' && seg[1]) {
        const wf = db.workflows.find(w => w.active && (w.nodes || []).some(n => norm(n.type) === 'webhooktrigger' && ((n.parameters?.path || '') === seg[1] || (seg[2] && (n.parameters?.path || '') === seg[2]) || w.id === seg[1])));
        if (!wf) return send(res, 404, { error: 'No active webhook workflow for this path' });
        const trig = wf.nodes.find(n => norm(n.type) === 'webhooktrigger');
        const json = body && typeof body === 'object' ? { ...body } : { value: body };
        json.__query = Object.fromEntries(url.searchParams);
        const rec = await runAndLog(wf, [{ json }], trig.name);
        return send(res, rec.status === 'success' ? 200 : 500, { status: rec.status, executionId: rec.id, error: rec.error || undefined, results: rec.results });
      }
      if (seg[0] === 'files' && seg[1]) { // serve an uploaded file (for preview/download)
        const name = safeName(decodeURIComponent(seg[1])), file = path.join(UPLOAD_DIR, name);
        if (!ALLOWED_EXT.has(path.extname(name).slice(1).toLowerCase()) || !fs.existsSync(file)) return send(res, 404, { error: 'File not found' });
        res.writeHead(200, { 'Content-Type': MIME[path.extname(name).slice(1).toLowerCase()], 'Access-Control-Allow-Origin': '*' });
        return fs.createReadStream(file).pipe(res);
      }
      if (seg[0] !== 'api') return send(res, 404, { error: 'Not found' });
      if (seg[1] === 'files') {
        fs.mkdirSync(UPLOAD_DIR, { recursive: true });
        if (req.method === 'GET') return send(res, 200, fs.readdirSync(UPLOAD_DIR).filter(f => ALLOWED_EXT.has(path.extname(f).slice(1).toLowerCase())).map(f => { const st = fs.statSync(path.join(UPLOAD_DIR, f)); return { name: f, ext: path.extname(f).slice(1).toLowerCase(), size: st.size, updatedAt: st.mtime.toISOString() }; }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
        if (req.method === 'POST') {
          const name = safeName(body.name), ext = path.extname(name).slice(1).toLowerCase();
          if (!name || !ALLOWED_EXT.has(ext)) return send(res, 400, { error: `Unsupported file type ".${ext}". Allowed: ${[...ALLOWED_EXT].join(', ')}` });
          const buf = Buffer.from(String(body.dataBase64 || ''), 'base64');
          if (!buf.length || buf.length > MAX_FILE_BYTES) return send(res, 400, { error: `File must be 1 byte to ${MAX_FILE_BYTES / 1048576}MB` });
          fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
          return send(res, 201, { name, ext, size: buf.length });
        }
        if (req.method === 'DELETE' && seg[2]) {
          const file = path.join(UPLOAD_DIR, safeName(decodeURIComponent(seg[2])));
          if (!fs.existsSync(file)) return send(res, 404, { error: 'File not found' });
          fs.unlinkSync(file); return send(res, 200, { ok: true });
        }
      }
      if (seg[1] === 'executions') {
        let list = db.executions;
        if (url.searchParams.get('workflowId')) list = list.filter(e => e.workflowId === url.searchParams.get('workflowId'));
        return send(res, 200, list.slice(0, +(url.searchParams.get('limit') || 20)));
      }
      if (seg[1] === 'workflows') {
        if (req.method === 'GET' && !seg[2]) return send(res, 200, db.workflows);
        if (req.method === 'POST' && !seg[2]) {
          if (!body.name || !Array.isArray(body.nodes)) return send(res, 400, { error: 'name and nodes[] are required' });
          const wf = { id: crypto.randomUUID(), name: body.name, nodes: body.nodes, connections: body.connections || {}, active: !!body.active };
          db.workflows.push(wf); save(); return send(res, 201, wf);
        }
        const wf = db.workflows.find(w => w.id === seg[2]);
        if (!wf) return send(res, 404, { error: 'Workflow not found' });
        if (req.method === 'GET') return send(res, 200, wf);
        if (req.method === 'PUT') { Object.assign(wf, { name: body.name ?? wf.name, nodes: body.nodes ?? wf.nodes, connections: body.connections ?? wf.connections, active: body.active ?? wf.active }); save(); return send(res, 200, wf); }
        if (req.method === 'DELETE') { db.workflows = db.workflows.filter(w => w.id !== wf.id); save(); return send(res, 200, { ok: true }); }
        if (req.method === 'POST' && seg[3] === 'execute') {
          const items = Array.isArray(body.inputItems) ? body.inputItems : body.data !== undefined ? [{ json: body.data }] : undefined;
          return send(res, 200, await runAndLog(wf, items));
        }
        if (req.method === 'POST' && seg[3] === 'toggle') { wf.active = !!body.active; save(); return send(res, 200, wf); }
      }
      return send(res, 404, { error: 'Not found' });
    } catch (e) { return send(res, 500, { error: e.message }); }
  });
}

function startScheduler() {
  setInterval(async () => {
    const now = Date.now();
    for (const wf of db.workflows.filter(w => w.active)) {
      for (const n of wf.nodes || []) {
        if (norm(n.type) !== 'scheduletrigger') continue;
        const every = (+n.parameters?.intervalSeconds || 60) * 1000, key = wf.id + ':' + n.name;
        if (now - (lastRun.get(key) || 0) >= every) { lastRun.set(key, now); await runAndLog(wf, [{ json: { timestamp: new Date().toISOString() } }], n.name); }
      }
    }
  }, 1000).unref();
}

if (require.main === module) {
  load();
  createServer().listen(PORT, () => console.log(`n8n-lite running at http://localhost:${PORT}`));
  startScheduler();
}
module.exports = { createServer, executeWorkflow, load };
