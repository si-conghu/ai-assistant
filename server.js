/**
 * 轻量对话服务（零依赖，Node 18+）
 * 用途：把「本助手」的对话接口封装成长期运行的 Web 服务，可部署在
 *      Hugging Face Spaces（Docker）或任意 Linux 云主机（systemd）。
 *
 * 安全约定：
 *   - UPSTREAM_API_KEY 只从环境变量读取，绝不写进代码或仓库；
 *   - 可选 ACCESS_TOKEN：设置后 /api/chat 要求调用方携带口令，防止公网白嫖积分/余额；
 *   - 内置简单限流（默认每 IP 每分钟 30 次）。
 *
 * 环境变量：
 *   UPSTREAM_BASE_URL  OpenAI 兼容上游，如 https://open.bigmodel.cn/api/paas/v4
 *   UPSTREAM_API_KEY   上游 API Key（HF Space 里配成 Secret；云主机里放 .env/systemd Environment）
 *   UPSTREAM_MODEL     模型名，如 glm-4-flash / deepseek-chat
 *   SYSTEM_PROMPT      可选，系统提示词
 *   ACCESS_TOKEN       可选访问口令；不设置则 API 公开（仅限流保护）
 *   PORT               监听端口，默认 7860（HF Space 约定端口）
 */

'use strict';

const http = require('node:http');

const PORT = Number(process.env.PORT || 7860);
const BASE = (process.env.UPSTREAM_BASE_URL || '').replace(/\/+$/, '');
const KEY = process.env.UPSTREAM_API_KEY || '';
const MODEL = process.env.UPSTREAM_MODEL || '';
const SYSTEM_PROMPT = process.env.SYSTEM_PROMPT || '';
const ACCESS_TOKEN = process.env.ACCESS_TOKEN || '';
const RATE_LIMIT = Number(process.env.RATE_LIMIT || 30); // 每 IP 每分钟
const UPSTREAM_TIMEOUT_MS = Number(process.env.UPSTREAM_TIMEOUT_MS || 120000);

function upstreamUrl() {
  if (!BASE) return '';
  if (/\/chat\/completions$/.test(BASE)) return BASE;           // 已是完整端点
  if (/\/v\d+$/.test(BASE)) return BASE + '/chat/completions';  // 到 /v1 /v4 为止
  return BASE + '/v1/chat/completions';                          // 只给到域名
}

function upstreamHost() {
  try { return new URL(BASE).host; } catch { return '(未配置)'; }
}

// ---- 极简限流：每 IP 每分钟 RATE_LIMIT 次 ----
const hits = new Map(); // ip -> {windowStart, count}
function rateLimited(ip) {
  const now = Date.now();
  const rec = hits.get(ip);
  if (!rec || now - rec.windowStart > 60000) {
    hits.set(ip, { windowStart: now, count: 1 });
    if (hits.size > 10000) hits.clear();
    return false;
  }
  rec.count += 1;
  return rec.count > RATE_LIMIT;
}

function checkAuth(req) {
  if (!ACCESS_TOKEN) return true;
  const h = req.headers['x-access-token'];
  if (h && h === ACCESS_TOKEN) return true;
  const auth = req.headers['authorization'] || '';
  if (auth === 'Bearer ' + ACCESS_TOKEN) return true;
  return false;
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function handleChat(req, res, ip) {
  if (!checkAuth(req)) { json(res, 401, { error: '需要访问口令（x-access-token 头）' }); return; }
  if (!BASE || !KEY || !MODEL) {
    json(res, 503, { error: '服务端未配置上游：请设置 UPSTREAM_BASE_URL / UPSTREAM_API_KEY / UPSTREAM_MODEL' });
    return;
  }
  let body;
  try { body = JSON.parse(await readBody(req)); }
  catch { json(res, 400, { error: '请求体必须是 JSON：{"messages":[{"role":"user","content":"..."}]}' }); return; }
  const msgs = Array.isArray(body.messages) ? body.messages : null;
  if (!msgs || !msgs.length || msgs.some(m => !m || typeof m.content !== 'string' || !['user', 'assistant', 'system'].includes(m.role))) {
    json(res, 400, { error: 'messages 格式不正确' });
    return;
  }
  if (rateLimited(ip)) { json(res, 429, { error: '请求太频繁，请稍后再试' }); return; }
  const payload = {
    model: MODEL,
    messages: SYSTEM_PROMPT ? [{ role: 'system', content: SYSTEM_PROMPT }, ...msgs] : msgs,
    stream: false,
  };
  try {
    const upstream = await fetch(upstreamUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + KEY },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const text = await upstream.text();
    if (!upstream.ok) {
      // 不回显完整上游响应，避免泄露内部信息；只透传状态码与简短原因
      let reason = '上游返回 ' + upstream.status;
      try { const j = JSON.parse(text); reason += '：' + (j.error?.message || j.message || '').slice(0, 300); } catch { /* 忽略 */ }
      json(res, 502, { error: reason });
      return;
    }
    const data = JSON.parse(text);
    const reply = data.choices?.[0]?.message?.content ?? '';
    json(res, 200, { reply, usage: data.usage || null, model: data.model || MODEL });
  } catch (err) {
    json(res, 502, { error: '调用上游失败：' + (err && err.message ? err.message : String(err)) });
  }
}

const PAGE_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI 助手</title>
<style>
  body{margin:0;font-family:system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:#0f172a;color:#e2e8f0;display:flex;flex-direction:column;height:100vh}
  header{padding:12px 16px;background:#1e293b;font-size:15px;border-bottom:1px solid #334155}
  header small{color:#94a3b8;margin-left:8px}
  #log{flex:1;overflow-y:auto;padding:16px;display:flex;flex-direction:column;gap:10px}
  .msg{max-width:78%;padding:10px 14px;border-radius:12px;line-height:1.6;white-space:pre-wrap;word-break:break-word}
  .user{align-self:flex-end;background:#2563eb}
  .bot{align-self:flex-start;background:#1e293b;border:1px solid #334155}
  .err{align-self:center;color:#fca5a5;font-size:13px}
  form{display:flex;gap:8px;padding:12px;background:#1e293b;border-top:1px solid #334155}
  input{flex:1;padding:10px 12px;border-radius:8px;border:1px solid #475569;background:#0f172a;color:#e2e8f0;font-size:14px}
  button{padding:10px 18px;border-radius:8px;border:0;background:#2563eb;color:#fff;font-size:14px;cursor:pointer}
  button:disabled{opacity:.5;cursor:wait}
  .tokrow{padding:0 12px 8px;background:#1e293b;font-size:12px;color:#94a3b8;display:none}
  .tokrow input{max-width:280px;font-size:12px;padding:6px 8px}
</style></head>
<body>
<header>AI 助手 <small id="model"></small></header>
<div class="tokrow" id="tokrow">访问口令：<input id="tok" type="password" placeholder="向管理员索取"></div>
<div id="log"></div>
<form id="f"><input id="q" autocomplete="off" placeholder="输入消息，回车发送"/><button id="send">发送</button></form>
<script>
const log=document.getElementById('log'),f=document.getElementById('f'),q=document.getElementById('q'),send=document.getElementById('send');
const tokrow=document.getElementById('tokrow'),tok=document.getElementById('tok');
let authRequired=false;
try{const t=localStorage.getItem('access_token');if(t)tok.value=t;}catch(e){}
tok.addEventListener('change',()=>{try{localStorage.setItem('access_token',tok.value);}catch(e){}});
fetch('/api/config').then(r=>r.json()).then(c=>{
  document.getElementById('model').textContent=c.model?('· '+c.model):'';
  authRequired=!!c.authRequired; if(authRequired)tokrow.style.display='block';
}).catch(()=>{});
function add(cls,text){const d=document.createElement('div');d.className='msg '+cls;d.textContent=text;log.appendChild(d);log.scrollTop=log.scrollHeight;return d;}
f.addEventListener('submit',async e=>{
  e.preventDefault();
  const text=q.value.trim(); if(!text)return;
  q.value=''; send.disabled=true;
  add('user',text);
  const bot=add('bot','…');
  const headers={'Content-Type':'application/json'};
  if(tok.value)headers['x-access-token']=tok.value;
  try{
    const r=await fetch('/api/chat',{method:'POST',headers,body:JSON.stringify({messages:[{role:'user',content:text}]})});
    const d=await r.json();
    if(!r.ok){bot.className='msg err';bot.textContent='出错：'+(d.error||('HTTP '+r.status));}
    else bot.textContent=d.reply||'(空回复)';
  }catch(err){bot.className='msg err';bot.textContent='网络错误：'+err.message;}
  send.disabled=false; q.focus();
});
q.focus();
</script>
</body></html>`;

const server = http.createServer(async (req, res) => {
  const ip = req.socket.remoteAddress || 'unknown';
  const url = (req.url || '/').split('?')[0];
  if (url === '/health') {
    json(res, 200, { ok: true, model: MODEL || null, upstream: upstreamHost(), authRequired: !!ACCESS_TOKEN });
    return;
  }
  if (url === '/api/config') {
    json(res, 200, { model: MODEL || null, authRequired: !!ACCESS_TOKEN });
    return;
  }
  if (url === '/api/chat' && req.method === 'POST') {
    await handleChat(req, res, ip);
    return;
  }
  if (url === '/' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(PAGE_HTML);
    return;
  }
  json(res, 404, { error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`[assistant] listening on :${PORT} model=${MODEL || '(未配置)'} upstream=${upstreamHost()} auth=${ACCESS_TOKEN ? 'on' : 'off'}`);
});

process.on('uncaughtException', (err) => console.error('[assistant] uncaught', err && err.message));
