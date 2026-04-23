/**
 * PerfPilot Bridge — 控制台一行连接目标页，并持续上报交互/导航/DOM 等事件。
 */
import Fastify from "fastify";
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const app = Fastify({ logger: true });
const port = Number(process.env.PORT ?? 3100);

const MAX_EVENTS_PER_DESK = 1500;

type Desk = {
  id: string;
  secret: string;
  createdAt: number;
};

type BridgeClient = {
  id: string;
  deskId: string;
  clientKey: string;
  marker: string;
  href: string;
  title: string;
  connectedAt: string;
  lastSeen: string;
};

type ActivityEvent = {
  id: string;
  deskId: string;
  clientId: string;
  ts: string;
  type: string;
  payload: unknown;
};

const desks = new Map<string, Desk>();
const clientsById = new Map<string, BridgeClient>();
const clientsByDesk = new Map<string, Set<string>>();
const eventLogByDesk = new Map<string, ActivityEvent[]>();
const bus = new EventEmitter();

const DESK_TTL_MS = 1000 * 60 * 60 * 24;
const PRUNE_EVERY_MS = 60_000;
const TRACE_DOWNLOAD_DIR = path.join(os.homedir(), "Downloads", "perfpilot-traces");
const EXPORT_DOWNLOAD_DIR = path.join(os.homedir(), "Downloads", "perfpilot-exports");

function getTraceAbsolutePath(traceFileName: string): string | null {
  const normalized = String(traceFileName || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized.startsWith("perfpilot-traces/")) return null;
  const baseName = normalized.slice("perfpilot-traces/".length);
  if (!baseName || baseName.includes("/") || baseName.includes("..")) return null;
  return path.join(TRACE_DOWNLOAD_DIR, baseName);
}

async function openPath(targetPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let command = "open";
    let args = [targetPath];
    if (process.platform === "win32") {
      command = "cmd";
      args = ["/c", "start", "", targetPath];
    } else if (process.platform !== "darwin") {
      command = "xdg-open";
    }
    execFile(command, args, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function safeFilePart(input: string): string {
  return String(input || "session").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "session";
}

/** 本地时间，统一为 YYYY-MM-DD HH:mm:ss（与界面示例一致） */
function formatLocalDateTime(d: Date | number = new Date()): string {
  const x = typeof d === "number" ? new Date(d) : d;
  const pad = (n: number) => (n < 10 ? "0" : "") + n;
  return (
    x.getFullYear() +
    "-" +
    pad(x.getMonth() + 1) +
    "-" +
    pad(x.getDate()) +
    " " +
    pad(x.getHours()) +
    ":" +
    pad(x.getMinutes()) +
    ":" +
    pad(x.getSeconds())
  );
}

/** 用于导出/trace 文件名：与上面同一时刻，冒号改为连字符（Windows 文件名禁止 ':'） */
function formatLocalDateTimeFilePart(d: Date | number = new Date()): string {
  return formatLocalDateTime(d).replace(/:/g, "-");
}

function eventTypeCounts(events: ActivityEvent[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const ev of events) counts[ev.type] = (counts[ev.type] || 0) + 1;
  return counts;
}

function buildSessionSummary(deskId: string, events: ActivityEvent[], clients: BridgeClient[]): Record<string, unknown> {
  const sorted = [...events].sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
  const startedAt = sorted[0]?.ts || "";
  const endedAt = sorted[sorted.length - 1]?.ts || "";
  const counts = eventTypeCounts(sorted);
  let netTotal = 0;
  let netFailed = 0;
  let netSlowOver1s = 0;
  let netDurationTotal = 0;
  let maxLongTaskMs = 0;
  for (const ev of sorted) {
    const p = (ev.payload && typeof ev.payload === "object" ? ev.payload : {}) as Record<string, unknown>;
    if (ev.type === "network_request") {
      netTotal += 1;
      const ok = p.ok === true;
      if (!ok) netFailed += 1;
      const dur = Number(p.durationMs) || 0;
      netDurationTotal += dur;
      if (dur >= 1000) netSlowOver1s += 1;
    }
    if (ev.type === "perf_record_tick" || ev.type === "perf_record_stop") {
      const v = Number(p.maxLongTaskMs) || 0;
      if (v > maxLongTaskMs) maxLongTaskMs = v;
    }
  }
  return {
    deskId,
    generatedAt: formatLocalDateTime(),
    period: { startedAt, endedAt },
    totals: {
      events: sorted.length,
      eventTypes: Object.keys(counts).length,
      clients: clients.length,
    },
    byType: counts,
    network: {
      total: netTotal,
      failed: netFailed,
      slowOver1s: netSlowOver1s,
      avgDurationMs: netTotal ? Math.round(netDurationTotal / netTotal) : 0,
    },
    performance: {
      maxLongTaskMs,
    },
  };
}

function buildSessionReportMarkdown(
  deskId: string,
  summary: Record<string, unknown>,
  events: ActivityEvent[],
  clients: BridgeClient[],
): string {
  const s = summary as {
    generatedAt?: string;
    period?: { startedAt?: string; endedAt?: string };
    totals?: { events?: number; eventTypes?: number; clients?: number };
    byType?: Record<string, number>;
    network?: { total?: number; failed?: number; slowOver1s?: number; avgDurationMs?: number };
    performance?: { maxLongTaskMs?: number };
  };
  const byTypeLines = Object.entries(s.byType || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, 20)
    .map(([k, v]) => `- ${k}: ${v}`)
    .join("\n");
  const latestEvents = [...events]
    .sort((a, b) => String(b.ts).localeCompare(String(a.ts)))
    .slice(0, 12)
    .map((e) => {
      const payload = JSON.stringify(e.payload);
      const small = payload.length > 140 ? payload.slice(0, 137) + "..." : payload;
      return `- ${e.ts} · ${e.type} · ${small}`;
    })
    .join("\n");
  const clientLines = clients.length
    ? clients.map((c) => `- ${c.title} · ${c.href}`).join("\n")
    : "- (none)";
  return [
    `# PerfPilot Session Report`,
    ``,
    `## 这是什么`,
    `这是一次页面会话采集报告，汇总了交互、路由、DOM 变更、错误、网络请求、性能录制与 trace 相关事件。`,
    ``,
    `## 会话信息`,
    `- deskId: ${deskId}`,
    `- 导出时间: ${s.generatedAt || "-"}`,
    `- 开始时间: ${s.period?.startedAt || "-"}`,
    `- 结束时间: ${s.period?.endedAt || "-"}`,
    `- 事件总数: ${s.totals?.events || 0}`,
    `- 事件类型数: ${s.totals?.eventTypes || 0}`,
    `- 客户端数: ${s.totals?.clients || 0}`,
    ``,
    `## 关键指标`,
    `- 网络请求总数: ${s.network?.total || 0}`,
    `- 网络失败数: ${s.network?.failed || 0}`,
    `- 网络慢请求(>=1s): ${s.network?.slowOver1s || 0}`,
    `- 网络平均耗时: ${s.network?.avgDurationMs || 0}ms`,
    `- 最大 Long Task: ${s.performance?.maxLongTaskMs || 0}ms`,
    ``,
    `## 事件类型分布`,
    byTypeLines || "- (none)",
    ``,
    `## 连接页面`,
    clientLines,
    ``,
    `## 最近事件样例`,
    latestEvents || "- (none)",
    ``,
    `## 字段说明（核心）`,
    `- network_request.durationMs: 请求总耗时（毫秒）`,
    `- network_request.ttfbMs: 首字节时间，越大通常表示后端处理或网络首包慢`,
    `- network_request.requestPreview/responsePreview: 请求/响应载荷预览（截断）`,
    `- perf_record_tick.maxLongTaskMs: 主线程单次阻塞峰值`,
    `- perf_record_stop.cls/lcpMs: 会话内布局抖动与关键内容绘制时间`,
    ``,
  ].join("\n");
}

function pushActivity(deskId: string, clientId: string, type: string, payload: unknown): void {
  const row: ActivityEvent = {
    id: randomUUID(),
    deskId,
    clientId,
    ts: formatLocalDateTime(),
    type,
    payload,
  };
  const list = eventLogByDesk.get(deskId) ?? [];
  list.push(row);
  if (list.length > MAX_EVENTS_PER_DESK) {
    list.splice(0, list.length - MAX_EVENTS_PER_DESK);
  }
  eventLogByDesk.set(deskId, list);
  bus.emit("update", { type: "activity", deskId, event: row });
}

function pruneDesks(): void {
  const now = Date.now();
  for (const [id, d] of desks) {
    if (now - d.createdAt > DESK_TTL_MS) {
      desks.delete(id);
      const set = clientsByDesk.get(id);
      if (set) {
        for (const cid of set) {
          clientsById.delete(cid);
        }
        clientsByDesk.delete(id);
      }
      eventLogByDesk.delete(id);
    }
  }
}

setInterval(pruneDesks, PRUNE_EVERY_MS).unref();

function corsBridge(reply: { header: (k: string, v: string) => void }): void {
  reply.header("Access-Control-Allow-Origin", "*");
  reply.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  reply.header("Access-Control-Allow-Headers", "Content-Type");
  reply.header("Access-Control-Allow-Private-Network", "true");
}

/** 与 extension/inject-main.js 中点击/DOM 摘要逻辑保持一致 */
const AGENT_INLINE_HELPERS = `
function nowPerf(){return(typeof performance!=='undefined'&&performance.now)?performance.now():Date.now();}
function classStr(n){if(!n)return'';var c=n.className;if(typeof c==='string')return c;if(c&&typeof c.baseVal==='string')return c.baseVal;if(n.getAttribute)return n.getAttribute('class')||'';return'';}
function elBrief(n){if(!n||!n.tagName)return'?';var tag=String(n.tagName).toLowerCase();var s=tag;if(n.id)s+='#'+n.id;else{var cs=classStr(n).trim();if(cs){var parts=cs.split(/[\\s]+/);var c=parts[0];if(c)s+='.'+c.slice(0,24);}}return s;}
function elDetail(n){if(!n||!n.tagName)return{};var tag=String(n.tagName).toLowerCase();var cs=classStr(n);var o={tag:tag,id:n.id||'',cls:cs.slice(0,120),role:n.getAttribute?n.getAttribute('role')||'':'',ariaLabel:n.getAttribute?n.getAttribute('aria-label')||'':'',name:n.name!=null?String(n.name):'',type:n.type!=null?String(n.type):'',href:(tag==='a'||tag==='area')?String(n.href||'').slice(0,200):'',placeholder:n.placeholder!=null?String(n.placeholder).slice(0,80):'',text:(n.textContent||'').trim().slice(0,80)};try{var r=n.getBoundingClientRect();o.rect={w:Math.round(r.width),h:Math.round(r.height),left:Math.round(r.left),top:Math.round(r.top)};}catch(x){}return o;}
function pathSummary(e){var path=[];try{var p=e.composedPath?e.composedPath():[];for(var i=0;i<p.length&&path.length<12;i++){var n=p[i];if(n&&n.tagName)path.push(elBrief(n));}}catch(z){}return path;}
function elTag(t){return elDetail(t);}
function shouldSkipNetUrl(u){var s=String(u||'');if(!s)return true;return s.indexOf(B+'/api/bridge/')===0;}
function safeReqUrl(input){try{if(typeof input==='string')return input;if(input&&typeof input.url==='string')return input.url;}catch(e){}return '';}
function absUrl(u){try{return new URL(String(u||''),location.href).href;}catch(e){return String(u||'');}}
function installNetworkProbe(){if(window.__ppBridgeNetHooked)return;window.__ppBridgeNetHooked=1;var seen=Object.create(null),seenKeys=[];function markSeen(key){if(!key)return false;if(seen[key])return true;seen[key]=1;seenKeys.push(key);if(seenKeys.length>600){var old=seenKeys.shift();if(old)delete seen[old];}return false;}function reportNet(p){var u=absUrl(p&&p.url);if(shouldSkipNetUrl(u))return;var x=p||{};x.url=String(u||'').slice(0,500);x.method=String(x.method||'GET').toUpperCase();x.durationMs=Math.max(0,Math.round(Number(x.durationMs)||0));var key=String(x.kind||'')+'|'+x.method+'|'+x.url+'|'+String(Number(x.status)||0)+'|'+String(x.durationMs)+'|'+String(x.initiatorType||'');if(markSeen(key))return;send('network_request',x);}
try{if(typeof window.fetch==='function'){var of=window.fetch;window.fetch=function(input,init){var m=String((init&&init.method)||((input&&input.method)||'GET')).toUpperCase();var u=safeReqUrl(input);var t0=nowPerf();return of.apply(this,arguments).then(function(res){var finalUrl=String(u||res.url||'');reportNet({kind:'fetch',method:m,url:finalUrl,status:Number(res.status)||0,ok:!!res.ok,durationMs:Math.round(nowPerf()-t0)});return res;}).catch(function(err){reportNet({kind:'fetch',method:m,url:String(u||''),status:0,ok:false,durationMs:Math.round(nowPerf()-t0),error:String(err&&err.message?err.message:err)});throw err;});};}}catch(e){}
try{var xo=XMLHttpRequest.prototype.open;var xs=XMLHttpRequest.prototype.send;XMLHttpRequest.prototype.open=function(method,url){this.__ppNetMeta={method:String(method||'GET').toUpperCase(),url:String(url||''),startAt:0};return xo.apply(this,arguments);};XMLHttpRequest.prototype.send=function(){var xhr=this;var meta=xhr.__ppNetMeta||{method:'GET',url:'',startAt:0};meta.startAt=nowPerf();xhr.__ppNetMeta=meta;var done=0;function fin(errMsg){if(done)return;done=1;var st=Number(xhr.status)||0;reportNet({kind:'xhr',method:meta.method,url:String(meta.url||''),status:st,ok:!errMsg&&st>=200&&st<400,durationMs:Math.round(nowPerf()-meta.startAt),error:errMsg||''});}xhr.addEventListener('loadend',function(){fin('');});xhr.addEventListener('error',function(){fin('xhr_error');});xhr.addEventListener('abort',function(){fin('xhr_abort');});xhr.addEventListener('timeout',function(){fin('xhr_timeout');});return xs.apply(this,arguments);};}catch(e){}
try{if(navigator&&typeof navigator.sendBeacon==='function'){var sb=navigator.sendBeacon.bind(navigator);navigator.sendBeacon=function(url,data){var t0=nowPerf();var ok=false;try{ok=!!sb(url,data);return ok;}finally{reportNet({kind:'beacon',method:'POST',url:String(url||''),status:0,ok:ok,durationMs:Math.round(nowPerf()-t0)});}};}}catch(e){}
try{if(typeof PerformanceObserver!=='undefined'){var ro=new PerformanceObserver(function(list){var es=list.getEntries();for(var i=0;i<es.length;i++){var ent=es[i];var name=String(ent&&ent.name?ent.name:'');if(!name)continue;reportNet({kind:'resource',method:'GET',url:name,status:0,ok:true,durationMs:Math.round(Number(ent.duration)||0),initiatorType:String(ent.initiatorType||''),transferSize:Number(ent.transferSize)||0,encodedBodySize:Number(ent.encodedBodySize)||0,decodedBodySize:Number(ent.decodedBodySize)||0,nextHopProtocol:String(ent.nextHopProtocol||'')});}});ro.observe({type:'resource',buffered:true});}}catch(e){}
}
var __ppPtrDown=0;
document.addEventListener('pointerdown',function(){__ppPtrDown=nowPerf();},true);
document.addEventListener('click',function(e){var t0=nowPerf();var ptr=__ppPtrDown||0;var gestureMs=ptr?Math.round(t0-ptr):null;var payload={target:elDetail(e.target),targetBrief:elBrief(e.target),path:pathSummary(e),x:e.clientX,y:e.clientY,btn:e.button,gestureMs:gestureMs,trusted:e.isTrusted};requestAnimationFrame(function(){requestAnimationFrame(function(){var t1=nowPerf();payload.untilNextPaintMs=Math.round(t1-t0);send('click',payload);});});},true);
installNetworkProbe();
`.trim();

/** 一行：连接 → 优先用 script 标签拉探针，再在未执行时用 fetch+eval 兜底 */
function buildOneLiner(base: string, deskId: string, secret: string): string {
  const b = JSON.stringify(base);
  const d = JSON.stringify(deskId);
  const s = JSON.stringify(secret);
  return (
    "fetch(" +
    b +
    "+'/api/bridge/connect',{method:'POST',headers:{'Content-Type':'application/json'}," +
    "body:JSON.stringify({d:" +
    d +
    ",s:" +
    s +
    ",m:(window.name='pp-'+crypto.randomUUID()),u:location.href,n:document.title})})" +
    ".then(function(r){return r.json();})" +
    ".then(function(j){" +
    "console.log(j);if(!j||!j.ok)return;var x=" +
    b +
    ";var u=x+'/api/bridge/agent.js?c='+encodeURIComponent(j.clientId)+'&k='+encodeURIComponent(j.clientKey)+'&b='+encodeURIComponent(x);" +
    "function fb(){fetch(u).then(function(r){return r.text();}).then(function(c){(0,eval)(c);})" +
    ".catch(function(e){console.error('[PerfPilot Bridge] agent failed (script+eval 均被拦)',e);});}" +
    "var sc=document.createElement('script');sc.async=true;sc.src=u;sc.onerror=fb;" +
    "sc.onload=function(){setTimeout(function(){if(!window.__ppBridgeAgent)fb();},50);};" +
    "(document.head||document.documentElement).appendChild(sc);})"
  );
}

function buildAgentScript(base: string, clientId: string, clientKey: string): string {
  const B = JSON.stringify(base);
  const C = JSON.stringify(clientId);
  const K = JSON.stringify(clientKey);
  return `void function(){
if(window.__ppBridgeAgent)return;window.__ppBridgeAgent=1;
var B=${B},C=${C},K=${K};
function send(ty,p){
  try{
    fetch(B+'/api/bridge/event',{
      method:'POST',
      mode:'cors',
      headers:{'Content-Type':'application/json'},
      keepalive:ty==='perf_record_stop',
      body:JSON.stringify({c:C,k:K,ty:ty,p:p||{},ts:Date.now()})
    }).catch(function(){});
  }catch(e){}
}
${AGENT_INLINE_HELPERS}
send('agent_boot',{href:location.href});
var __ppPerfRec=null;
function startPerfRecording(via){
  if(__ppPerfRec)return;
  var rec={startAt:nowPerf(),wallStart:Date.now(),longTaskCount:0,longTaskTotal:0,maxLongTask:0,longTaskTop:[],cls:0,lcp:0,tickTimer:0,stopped:false,obs:[]};
  __ppPerfRec=rec;
  function pushTopLongTask(d){rec.longTaskTop.push(Math.round(d));rec.longTaskTop.sort(function(a,b){return b-a;});if(rec.longTaskTop.length>5)rec.longTaskTop.length=5;}
  try{if(typeof PerformanceObserver!=='undefined'){var lo=new PerformanceObserver(function(list){var es=list.getEntries();for(var i=0;i<es.length;i++){var d=Number(es[i].duration)||0;rec.longTaskCount+=1;rec.longTaskTotal+=d;if(d>rec.maxLongTask)rec.maxLongTask=d;pushTopLongTask(d);}});lo.observe({type:'longtask',buffered:true});rec.obs.push(lo);}}catch(e){}
  try{if(typeof PerformanceObserver!=='undefined'){var co=new PerformanceObserver(function(list){var es=list.getEntries();for(var i=0;i<es.length;i++){var ent=es[i];if(!ent.hadRecentInput)rec.cls+=Number(ent.value)||0;}});co.observe({type:'layout-shift',buffered:true});rec.obs.push(co);}}catch(e){}
  try{if(typeof PerformanceObserver!=='undefined'){var lcpo=new PerformanceObserver(function(list){var es=list.getEntries();for(var i=0;i<es.length;i++){var ent=es[i];var t=Number(ent.renderTime||ent.loadTime||ent.startTime)||0;if(t>rec.lcp)rec.lcp=t;}});lcpo.observe({type:'largest-contentful-paint',buffered:true});rec.obs.push(lcpo);}}catch(e){}
  send('perf_record_start',{via:via||'agent',href:location.href,startedAt:rec.wallStart});
  rec.tickTimer=setInterval(function(){if(!__ppPerfRec||__ppPerfRec.stopped)return;send('perf_record_tick',{elapsedMs:Math.round(nowPerf()-rec.startAt),longTaskCount:rec.longTaskCount,longTaskTotalMs:Math.round(rec.longTaskTotal),maxLongTaskMs:Math.round(rec.maxLongTask),cls:Number(rec.cls.toFixed(4)),lcpMs:Math.round(rec.lcp||0)});},15000);
}
function stopPerfRecording(reason){
  var rec=__ppPerfRec;if(!rec||rec.stopped)return;rec.stopped=true;if(rec.tickTimer){clearInterval(rec.tickTimer);rec.tickTimer=0;}
  for(var i=0;i<rec.obs.length;i++){try{rec.obs[i].disconnect();}catch(e){}}
  var nav=null;try{var navs=performance.getEntriesByType?performance.getEntriesByType('navigation'):[];var n=navs&&navs[0];if(n){nav={domContentLoadedMs:Math.round(Number(n.domContentLoadedEventEnd||0)),loadEventMs:Math.round(Number(n.loadEventEnd||0)),responseEndMs:Math.round(Number(n.responseEnd||0))};}}catch(e){}
  send('perf_record_stop',{reason:reason||'unknown',elapsedMs:Math.round(nowPerf()-rec.startAt),longTaskCount:rec.longTaskCount,longTaskTotalMs:Math.round(rec.longTaskTotal),avgLongTaskMs:rec.longTaskCount?Math.round(rec.longTaskTotal/rec.longTaskCount):0,maxLongTaskMs:Math.round(rec.maxLongTask),longTaskTopMs:rec.longTaskTop.slice(0,5),cls:Number(rec.cls.toFixed(4)),lcpMs:Math.round(rec.lcp||0),nav:nav,href:location.href,endedAt:Date.now()});
}
window.__ppStopPerfRecording=stopPerfRecording;
startPerfRecording('agent');
window.addEventListener('pagehide',function(){stopPerfRecording('pagehide');});
window.addEventListener('beforeunload',function(){stopPerfRecording('beforeunload');});
document.addEventListener('dblclick',function(e){
  send('dblclick',{target:elTag(e.target),targetBrief:elBrief(e.target),path:pathSummary(e),x:e.clientX,y:e.clientY});
},true);
document.addEventListener('contextmenu',function(e){
  send('contextmenu',{target:elTag(e.target)});
},true);
document.addEventListener('input',function(e){
  var t=e.target;
  if(!t||!t.tagName)return;
  var tag=String(t.tagName).toLowerCase();
  var pv='';
  if('value'in t)pv=String(t.value||'').slice(0,120);
  send('input',{target:elTag(t),valuePreview:pv});
},true);
document.addEventListener('change',function(e){
  send('change',{target:elTag(e.target)});
},true);
document.addEventListener('submit',function(e){
  send('submit',{target:elTag(e.target)});
},true);
var st=0;
window.addEventListener('scroll',function(){
  var n=Date.now();if(n-st<320)return;st=n;
  send('scroll',{x:Math.round(window.scrollX),y:Math.round(window.scrollY)});
},{passive:true});
window.addEventListener('resize',function(){
  send('resize',{w:window.innerWidth,h:window.innerHeight});
});
document.addEventListener('visibilitychange',function(){
  send('visibility',{state:document.visibilityState});
});
window.addEventListener('error',function(e){
  send('window_error',{message:e.message||'',file:e.filename||'',line:e.lineno||0,col:e.colno||0});
});
window.addEventListener('unhandledrejection',function(e){
  var r=e.reason;
  send('unhandledrejection',{reason:r&&r.message?String(r.message):String(r)});
});
var ps=history.pushState,rs=history.replaceState;
if(ps)history.pushState=function(){
  var u=location.href;try{var a=ps.apply(this,arguments);}finally{send('history_push',{url:location.href,from:u});}return a;};
if(rs)history.replaceState=function(){
  var u=location.href;try{var a=rs.apply(this,arguments);}finally{send('history_replace',{url:location.href,from:u});}return a;};
window.addEventListener('popstate',function(){send('popstate',{url:location.href});});
window.addEventListener('hashchange',function(e){
  send('hashchange',{oldURL:e.oldURL||'',newURL:e.newURL||location.href});
});
var mt,tbuf=[];
var mo=new MutationObserver(function(muts){
  for(var i=0;i<muts.length;i++){
    var m=muts[i];
    if(m.type==='childList')tbuf.push('childList +'+(m.addedNodes&&m.addedNodes.length)+' -'+(m.removedNodes&&m.removedNodes.length));
    else if(m.type==='attributes')tbuf.push('attr '+(m.attributeName||'?'));
  }
  if(mt)clearTimeout(mt);
  mt=setTimeout(function(){
    if(!tbuf.length)return;
    send('dom_mutation',{count:tbuf.length,sample:tbuf.slice(0,15)});
    tbuf=[];
  },500);
});
if(document.documentElement)mo.observe(document.documentElement,{subtree:true,childList:true,attributes:true});
}();`;
}

app.get("/health", async () => ({ ok: true, service: "perfpilot-bridge" }));

app.options("/api/bridge/connect", async (_request, reply) => {
  corsBridge(reply);
  return reply.code(204).send();
});

app.options("/api/bridge/event", async (_request, reply) => {
  corsBridge(reply);
  return reply.code(204).send();
});

app.options("/api/bridge/agent.js", async (_request, reply) => {
  corsBridge(reply);
  return reply.code(204).send();
});

app.post("/api/bridge/desk", async (_request, reply) => {
  const desk: Desk = {
    id: randomUUID(),
    secret: randomBytes(24).toString("hex"),
    createdAt: Date.now(),
  };
  desks.set(desk.id, desk);
  clientsByDesk.set(desk.id, new Set());
  eventLogByDesk.set(desk.id, []);
  const host = `http://127.0.0.1:${port}`;
  return reply.send({
    deskId: desk.id,
    secret: desk.secret,
    baseUrl: host,
    oneLiner: buildOneLiner(host, desk.id, desk.secret),
  });
});

type ConnectBody = { d?: string; s?: string; m?: string; u?: string; n?: string };

app.post("/api/bridge/connect", async (request, reply) => {
  corsBridge(reply);
  const body = (request.body ?? {}) as ConnectBody;
  const deskId = typeof body.d === "string" ? body.d : "";
  const secret = typeof body.s === "string" ? body.s : "";
  const marker = typeof body.m === "string" ? body.m : "";
  const href = typeof body.u === "string" ? body.u : "";
  const title = typeof body.n === "string" ? body.n : "";

  const desk = desks.get(deskId);
  if (!desk || desk.secret !== secret) {
    return reply.code(401).send({
      ok: false,
      error: "INVALID_DESK",
      message: "desk 不存在或密钥错误，请在工作台重新「生成一行命令」。",
    });
  }
  if (!marker || !href) {
    return reply.code(400).send({
      ok: false,
      error: "BAD_PAYLOAD",
      message: "缺少 marker 或页面地址。请完整粘贴工作台生成的一行命令。",
    });
  }

  const now = formatLocalDateTime();
  const set = clientsByDesk.get(deskId);
  let client: BridgeClient | undefined;
  if (set) {
    for (const cid of set) {
      const c = clientsById.get(cid);
      if (c?.marker === marker) {
        client = c;
        break;
      }
    }
  }

  if (client) {
    client.lastSeen = now;
    client.href = href;
    client.title = title || client.title;
  } else {
    const id = randomUUID();
    client = {
      id,
      deskId,
      clientKey: randomBytes(18).toString("hex"),
      marker,
      href,
      title: title || "(no title)",
      connectedAt: now,
      lastSeen: now,
    };
    clientsById.set(client.id, client);
    if (set) {
      set.add(client.id);
    }
  }

  bus.emit("update", { type: "connect", deskId, client });

  return reply.send({
    ok: true,
    clientId: client.id,
    clientKey: client.clientKey,
    message: "已连接；探针优先以 <script> 加载，失败或未执行时再 eval。若 CSP 同时禁止外链脚本与 eval，事件仍无法上报。",
    href,
    title: client.title,
  });
});

type EventBody = { c?: string; k?: string; ty?: string; p?: unknown; ts?: number };

app.post("/api/bridge/event", async (request, reply) => {
  corsBridge(reply);
  const body = (request.body ?? {}) as EventBody;
  const clientId = typeof body.c === "string" ? body.c : "";
  const clientKey = typeof body.k === "string" ? body.k : "";
  const ty = typeof body.ty === "string" ? body.ty : "";
  if (!clientId || !clientKey || !ty) {
    return reply.code(400).send({ ok: false, error: "BAD_PAYLOAD" });
  }
  const client = clientsById.get(clientId);
  if (!client) {
    request.log.warn({ ev: "bridge_event_unknown_client", clientId });
    return reply.code(401).send({
      ok: false,
      error: "UNKNOWN_CLIENT",
      message:
        "找不到该会话（多为重启过 Bridge 服务，内存会话已清空）。请在本页重新执行「一行命令」或扩展注入，并在工作台重新生成 desk。",
    });
  }
  if (client.clientKey !== clientKey) {
    request.log.warn({ ev: "bridge_event_bad_key", clientId });
    return reply.code(401).send({
      ok: false,
      error: "KEY_MISMATCH",
      message: "clientKey 不匹配。请重新连接，勿混用旧页面与新生成的 Desk。",
    });
  }
  client.lastSeen = formatLocalDateTime();
  pushActivity(client.deskId, clientId, ty, {
    ...(typeof body.p === "object" && body.p !== null ? (body.p as object) : {}),
    pageTs: body.ts,
  });
  return reply.send({ ok: true });
});

app.get("/api/bridge/agent.js", async (request, reply) => {
  corsBridge(reply);
  const q = request.query as { c?: string; k?: string; b?: string };
  const clientId = typeof q.c === "string" ? q.c : "";
  const clientKey = typeof q.k === "string" ? q.k : "";
  const base = typeof q.b === "string" ? q.b : "";
  const client = clientsById.get(clientId);
  let originOk = false;
  try {
    const u = new URL(base);
    originOk =
      (u.hostname === "127.0.0.1" || u.hostname === "localhost") && (u.protocol === "http:" || u.protocol === "https:");
  } catch {
    originOk = false;
  }
  if (!client || client.clientKey !== clientKey || !originOk) {
    reply.type("application/javascript; charset=utf-8");
    return reply.code(403).send("console.error('[PerfPilot Bridge] invalid agent params');");
  }
  reply.type("application/javascript; charset=utf-8");
  return reply.send(buildAgentScript(base, clientId, clientKey));
});

app.get("/api/bridge/clients", async (request, reply) => {
  const deskId = (request.query as { desk?: string }).desk;
  if (!deskId || typeof deskId !== "string") {
    return reply.code(400).send({ error: "desk query required" });
  }
  const set = clientsByDesk.get(deskId);
  if (!set) {
    return reply.send({ deskId, clients: [] });
  }
  const list = [...set].map((id) => clientsById.get(id)).filter(Boolean) as BridgeClient[];
  return reply.send({ deskId, clients: list });
});

app.get("/api/bridge/events", async (request, reply) => {
  const deskId = (request.query as { desk?: string }).desk;
  if (!deskId || typeof deskId !== "string") {
    return reply.code(400).send({ error: "desk query required" });
  }
  const list = eventLogByDesk.get(deskId) ?? [];
  return reply.send({ deskId, events: list });
});

app.post("/api/export/session", async (request, reply) => {
  const deskId = typeof (request.body as { deskId?: string } | null)?.deskId === "string"
    ? ((request.body as { deskId?: string }).deskId || "")
    : "";
  if (!deskId) return reply.code(400).send({ ok: false, error: "deskId required" });
  const events = eventLogByDesk.get(deskId) ?? [];
  const set = clientsByDesk.get(deskId);
  const clients = set ? [...set].map((id) => clientsById.get(id)).filter(Boolean) as BridgeClient[] : [];
  if (!events.length) return reply.code(400).send({ ok: false, error: "no events in this session" });

  const stamp = formatLocalDateTimeFilePart();
  const baseName = `${safeFilePart(deskId)}-${stamp}`;
  const rawName = `session-${baseName}.json`;
  const summaryName = `session-${baseName}.summary.json`;
  const reportName = `session-${baseName}.report.md`;

  const rawPath = path.join(EXPORT_DOWNLOAD_DIR, rawName);
  const summaryPath = path.join(EXPORT_DOWNLOAD_DIR, summaryName);
  const reportPath = path.join(EXPORT_DOWNLOAD_DIR, reportName);

  const rawJson = {
    deskId,
    exportedAt: formatLocalDateTime(),
    clients,
    events,
  };
  const summary = buildSessionSummary(deskId, events, clients);
  const reportMd = buildSessionReportMarkdown(deskId, summary, events, clients);
  await fs.mkdir(EXPORT_DOWNLOAD_DIR, { recursive: true });
  await Promise.all([
    fs.writeFile(rawPath, JSON.stringify(rawJson, null, 2), "utf8"),
    fs.writeFile(summaryPath, JSON.stringify(summary, null, 2), "utf8"),
    fs.writeFile(reportPath, reportMd, "utf8"),
  ]);

  return reply.send({
    ok: true,
    exportDir: EXPORT_DOWNLOAD_DIR,
    files: {
      raw: rawName,
      summary: summaryName,
      report: reportName,
    },
    paths: {
      raw: rawPath,
      summary: summaryPath,
      report: reportPath,
    },
  });
});

app.post("/api/export/open-dir", async (_request, reply) => {
  try {
    await fs.mkdir(EXPORT_DOWNLOAD_DIR, { recursive: true });
    await openPath(EXPORT_DOWNLOAD_DIR);
    return reply.send({ ok: true, path: EXPORT_DOWNLOAD_DIR });
  } catch (error) {
    return reply.code(500).send({ ok: false, error: String(error) });
  }
});

app.post("/api/trace/open-downloads", async (_request, reply) => {
  try {
    await fs.mkdir(TRACE_DOWNLOAD_DIR, { recursive: true });
    await openPath(TRACE_DOWNLOAD_DIR);
    return reply.send({ ok: true, path: TRACE_DOWNLOAD_DIR });
  } catch (error) {
    return reply.code(500).send({ ok: false, error: String(error) });
  }
});

app.get("/api/trace/raw", async (request, reply) => {
  const traceFileName = typeof (request.query as { file?: string }).file === "string"
    ? (request.query as { file?: string }).file || ""
    : "";
  const absPath = getTraceAbsolutePath(traceFileName);
  if (!absPath) return reply.code(400).send({ ok: false, error: "BAD_TRACE_FILE" });
  try {
    const text = await fs.readFile(absPath, "utf8");
    reply.type("application/json; charset=utf-8");
    return reply.send(text);
  } catch (error) {
    return reply.code(404).send({ ok: false, error: String(error) });
  }
});

function formatMetaTimeForHtml(v: unknown): string {
  if (v === undefined || v === null) return "-";
  if (typeof v === "number" && Number.isFinite(v) && v > 1e11 && v < 2e13) {
    return formatLocalDateTime(v);
  }
  if (typeof v === "string") {
    const n = Number(v);
    if (Number.isFinite(n) && n > 1e11 && n < 2e13) return formatLocalDateTime(n);
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return formatLocalDateTime(d);
    return v;
  }
  return String(v);
}

app.get("/api/trace/view", async (request, reply) => {
  const traceFileName = typeof (request.query as { file?: string }).file === "string"
    ? (request.query as { file?: string }).file || ""
    : "";
  const absPath = getTraceAbsolutePath(traceFileName);
  if (!absPath) {
    return reply.code(400).type("text/html; charset=utf-8").send("<pre>BAD_TRACE_FILE</pre>");
  }
  try {
    const text = await fs.readFile(absPath, "utf8");
    const parsed = JSON.parse(text) as {
      metadata?: Record<string, unknown>;
      traceEvents?: unknown[];
    };
    const meta = parsed && typeof parsed.metadata === "object" && parsed.metadata ? parsed.metadata : {};
    const events = Array.isArray(parsed.traceEvents) ? parsed.traceEvents : [];
    const preview = JSON.stringify(events.slice(0, 12), null, 2);
    const escMeta = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const startedDisp = escMeta(formatMetaTimeForHtml(meta.startedAt));
    const endedDisp = escMeta(formatMetaTimeForHtml(meta.endedAt));
    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Trace Preview</title>
  <style>
    body { margin: 32px auto; max-width: 1040px; padding: 0 20px 40px; background: #0f1419; color: #e6edf3; font-family: system-ui, sans-serif; }
    h1 { font-size: 24px; margin: 0 0 8px; }
    p { color: #8b949e; }
    .grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin: 18px 0 22px; }
    .cell { border: 1px solid #30363d; border-radius: 8px; background: #161b22; padding: 12px; }
    .k { font-size: 12px; color: #8b949e; }
    .v { margin-top: 4px; word-break: break-word; color: #79c0ff; font-weight: 600; }
    pre { margin: 0; border: 1px solid #30363d; border-radius: 8px; background: #0d1117; color: #7ee787; padding: 14px; overflow: auto; font-size: 12px; line-height: 1.5; }
    a { color: #79c0ff; }
  </style>
</head>
<body>
  <h1>Trace 预览</h1>
  <p>文件：${traceFileName}</p>
  <div class="grid">
    <div class="cell"><div class="k">本地目录</div><div class="v">${TRACE_DOWNLOAD_DIR}</div></div>
    <div class="cell"><div class="k">事件数</div><div class="v">${events.length}</div></div>
    <div class="cell"><div class="k">开始时间</div><div class="v">${startedDisp}</div></div>
    <div class="cell"><div class="k">结束时间</div><div class="v">${endedDisp}</div></div>
    <div class="cell"><div class="k">结束原因</div><div class="v">${String(meta.reason || "-")}</div></div>
    <div class="cell"><div class="k">页面地址</div><div class="v">${String(meta.pageUrl || "-")}</div></div>
  </div>
  <p><a href="/api/trace/raw?file=${encodeURIComponent(traceFileName)}" target="_blank" rel="noopener noreferrer">打开原始 JSON</a> · <a href="https://ui.perfetto.dev" target="_blank" rel="noopener noreferrer">打开 Perfetto</a></p>
  <p>前 12 条 trace 事件预览：</p>
  <pre>${preview.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</pre>
</body>
</html>`;
    return reply.type("text/html; charset=utf-8").send(html);
  } catch (error) {
    return reply.code(404).type("text/html; charset=utf-8").send("<pre>" + String(error) + "</pre>");
  }
});

app.get("/api/bridge/stream", async (request, reply) => {
  const deskId = (request.query as { desk?: string }).desk;
  if (!deskId || typeof deskId !== "string") {
    return reply.code(400).send({ error: "desk query required" });
  }

  reply.hijack();
  reply.raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
  });

  const send = (payload: unknown) => {
    reply.raw.write(`event: bridge\n`);
    reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  const onUpdate = (payload: {
    type: string;
    deskId: string;
    client?: BridgeClient;
    event?: ActivityEvent;
  }) => {
    if (payload.deskId === deskId) {
      send(payload);
    }
  };

  bus.on("update", onUpdate);
  send({ type: "hello", deskId });

  const heartbeat = setInterval(() => {
    reply.raw.write(`: ping ${formatLocalDateTime()}\n\n`);
  }, 20_000);

  request.raw.on("close", () => {
    clearInterval(heartbeat);
    bus.off("update", onUpdate);
    reply.raw.end();
  });
});

app.get("/", async (_request, reply) => {
  reply.header("cache-control", "no-store");
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>PerfPilot Bridge</title>
  <style>
    :root { font-family: system-ui, sans-serif; background: #0f1419; color: #e6edf3; }
    body { max-width: 900px; margin: 48px auto; padding: 0 20px; line-height: 1.5; }
    h1 { font-size: 1.35rem; font-weight: 600; }
    p, li { color: #8b949e; }
    button {
      background: #238636; color: #fff; border: none; padding: 10px 18px;
      border-radius: 8px; font-weight: 600; cursor: pointer; margin-right: 8px;
    }
    button.secondary { background: #21262d; color: #e6edf3; }
    textarea {
      width: 100%; min-height: 120px; margin: 16px 0; padding: 12px; border-radius: 8px;
      border: 1px solid #30363d; background: #161b22; color: #7ee787;
      font-family: ui-monospace, monospace; font-size: 11px; resize: vertical;
    }
    #status { font-size: 13px; margin-top: 12px; }
    .clients { margin-top: 24px; }
    .client {
      border: 1px solid #30363d; border-radius: 8px; padding: 12px; margin-bottom: 10px;
      font-size: 13px; word-break: break-all;
    }
    .feed {
      margin-top: 28px;
      border: 1px solid #30363d;
      border-radius: 8px;
      max-height: 420px;
      overflow: auto;
      background: #161b22;
      font-size: 12px;
    }
    .feed-row {
      border-bottom: 1px solid #21262d;
      padding: 8px 12px;
      display: grid;
      grid-template-columns: 140px 100px 1fr;
      gap: 8px;
      align-items: start;
    }
    .feed-row span { color: #8b949e; }
    .feed-row > span:first-of-type { white-space: nowrap; }
    .feed-row code { color: #79c0ff; word-break: break-all; white-space: pre-wrap; }
    .warn { color: #d29922; margin-top: 16px; font-size: 13px; }
    .filter-bar {
      margin: 12px 0 8px;
      padding: 12px;
      border-radius: 8px;
      border: 1px solid #30363d;
      background: #161b22;
      font-size: 12px;
    }
    .filter-bar .row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; margin-bottom: 8px; }
    .filter-bar .row:last-child { margin-bottom: 0; }
    .filter-bar label { display: inline-flex; align-items: center; gap: 4px; color: #c9d1d9; cursor: pointer; user-select: none; }
    .filter-bar input { accent-color: #238636; }
    .filter-bar .muted { color: #8b949e; margin-right: 6px; }
    .filter-bar .preset { font-size: 11px; padding: 4px 10px; border-radius: 6px; }
    .feed-pager {
      display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px;
      margin-top: 10px; padding: 10px 12px; border-radius: 8px;
      border: 1px solid #30363d; background: #161b22; font-size: 12px; color: #8b949e;
    }
    .feed-pager select {
      margin-left: 6px; padding: 4px 8px; border-radius: 6px;
      border: 1px solid #30363d; background: #0d1117; color: #e6edf3;
    }
    .feed-pager .preset { padding: 6px 12px; }
    .detail-backdrop {
      display: none;
      position: fixed;
      inset: 0;
      z-index: 1000;
      align-items: center;
      justify-content: center;
      padding: 20px;
      box-sizing: border-box;
      background: rgba(1, 4, 9, 0.72);
    }
    .detail-panel {
      width: 100%;
      max-width: 720px;
      max-height: 86vh;
      display: flex;
      flex-direction: column;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.55);
    }
    .detail-head {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 16px;
      border-bottom: 1px solid #30363d;
    }
    .detail-head h3 {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
      color: #e6edf3;
      line-height: 1.35;
      word-break: break-word;
    }
    .detail-body {
      margin: 0;
      padding: 14px 16px 18px;
      overflow: auto;
      font-family: ui-monospace, SFMono-Regular, monospace;
      font-size: 11px;
      line-height: 1.45;
      color: #7ee787;
      white-space: pre-wrap;
      word-break: break-word;
    }
    button.feed-summary-hit {
      display: block;
      width: 100%;
      margin: 0;
      box-sizing: border-box;
      text-align: left;
      background: #0d1117;
      border: 1px solid #30363d;
      border-radius: 6px;
      padding: 6px 10px;
      color: #79c0ff;
      cursor: pointer;
      font: inherit;
      font-size: 12px;
      line-height: 1.4;
      word-break: break-word;
    }
    button.feed-summary-hit:hover {
      border-color: #58a6ff;
      background: #161b22;
    }
    button.feed-summary-hit:focus-visible {
      outline: 2px solid #58a6ff;
      outline-offset: 2px;
    }
    .feed-metrics-hint {
      font-size: 12px;
      line-height: 1.55;
      color: #8b949e;
      margin: 0 0 12px;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid #30363d;
      background: #161b22;
    }
    .feed-metrics-hint strong { color: #c9d1d9; font-weight: 600; }
    .feed-metrics-hint .metric-term { color: #79c0ff; font-weight: 600; }
    .feed-metrics-hint .metric-help-btn {
      margin-left: 8px;
      width: 20px;
      height: 20px;
      padding: 0;
      border-radius: 999px;
      border: 1px solid #3b4a5a;
      background: #0d1117;
      color: #79c0ff;
      font-weight: 700;
      cursor: pointer;
      line-height: 18px;
      vertical-align: middle;
    }
    .feed-metrics-hint .metric-help-btn:hover { border-color: #58a6ff; color: #58a6ff; }
    .feed-metrics-hint .metric-help-btn:focus-visible { outline: 2px solid #58a6ff; outline-offset: 2px; }
    .feed-metrics-hint em { color: #d29922; font-style: normal; }
    .feed-metrics-hint code {
      font-family: ui-monospace, monospace;
      font-size: 11px;
      color: #7ee787;
      background: #0d1117;
      padding: 1px 5px;
      border-radius: 4px;
    }
    .perf-board {
      margin: 0 0 12px;
      padding: 12px;
      border: 1px solid #30363d;
      border-radius: 8px;
      background: #161b22;
      font-size: 12px;
      color: #c9d1d9;
    }
    .perf-board h3 {
      margin: 0 0 8px;
      font-size: 13px;
      color: #e6edf3;
    }
    .perf-board .meta { color: #8b949e; margin-bottom: 8px; }
    .perf-board .grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
    }
    .perf-board .cell {
      border: 1px solid #30363d;
      border-radius: 6px;
      padding: 8px;
      background: #0d1117;
    }
    .perf-board .k { color: #8b949e; font-size: 11px; }
    .perf-board .v { color: #79c0ff; font-weight: 600; margin-top: 2px; word-break: break-word; }
    .perf-board .full { grid-column: 1 / -1; }
    .perf-board .trace-path { color: #8b949e; font-size: 11px; margin-top: 8px; word-break: break-all; }
    .perf-board .actions { margin-top: 8px; display: flex; gap: 8px; flex-wrap: wrap; }
    .perf-board .actions button { padding: 6px 10px; font-size: 11px; border-radius: 6px; }
    .perf-board .export-result { margin-top: 8px; font-size: 11px; color: #8b949e; word-break: break-word; }
    @media (max-width: 800px) {
      .perf-board .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
  </style>
</head>
<body>
  <h1>PerfPilot Bridge</h1>
  <p>在目标页 Console 粘贴<strong>一行</strong>：先注册连接，再自动拉取探针。探针会上报点击、输入、滚动、导航、DOM 变更、未捕获错误等（受浏览器与页面 CSP 限制）。</p>
  <button type="button" id="gen">生成一行命令</button>
  <button type="button" class="secondary" id="copy">复制</button>
  <textarea id="line" readonly placeholder="先点击「生成一行命令」…"></textarea>
  <div id="extCred" style="display:none;margin-top:14px;padding:12px;border-radius:8px;border:1px solid #30363d;background:#161b22;">
    <p style="margin:0 0 10px;font-size:12px;color:#8b949e;">知乎等 <strong style="color:#d29922">script-src 拦截本机脚本</strong> 时，请用仓库里 <code style="color:#79c0ff">extension/</code> 扩展注入（绕 CSP）。把下面两项复制到扩展弹窗：</p>
    <label style="display:block;font-size:12px;color:#8b949e;margin-bottom:8px;">Desk ID
      <input id="deskOut" readonly style="display:block;width:100%;box-sizing:border-box;margin-top:4px;padding:8px;border-radius:6px;border:1px solid #30363d;background:#0d1117;color:#7ee787;font-family:ui-monospace,monospace;font-size:11px;" />
    </label>
    <label style="display:block;font-size:12px;color:#8b949e;">Secret
      <input id="secretOut" readonly style="display:block;width:100%;box-sizing:border-box;margin-top:4px;padding:8px;border-radius:6px;border:1px solid #30363d;background:#0d1117;color:#7ee787;font-family:ui-monospace,monospace;font-size:11px;" />
    </label>
  </div>
  <p id="status"></p>
  <p class="warn">控制台一行在弱 CSP / HTTP 页可用；HTTPS 强 CSP 下请优先用扩展注入。</p>
  <div class="clients">
    <h2 style="font-size:1rem;">已连接页面</h2>
    <div id="list"></div>
  </div>
  <div>
    <h2 style="font-size:1rem;">实时事件</h2>
    <div class="filter-bar" id="filterBar">
      <div class="row">
        <span class="muted">快速</span>
        <button type="button" class="secondary preset" id="fltAll">全选</button>
        <button type="button" class="secondary preset" id="fltNone">全不选</button>
        <button type="button" class="secondary preset" id="fltInteract">仅交互</button>
        <button type="button" class="secondary preset" id="fltNet">仅网络</button>
        <button type="button" class="secondary preset" id="fltNav">仅路由</button>
        <button type="button" class="secondary preset" id="fltQuiet">安静（隐藏 DOM/滚动）</button>
      </div>
      <div class="row" id="fltChecks"></div>
    </div>
    <p class="feed-metrics-hint" id="feedDomHint">
      <strong>dom_mutation 摘要</strong>：<span class="metric-term">「本批 N 条」</span>表示探针在约 <strong>500ms</strong> 内把多条 DOM 变更合并成一条上报；<strong>N</strong> 是这段时间内 <code>MutationObserver</code> 记录条数（子节点增删、属性修改等各可算一条），<em>不是</em>「整页刷新了 N 次」。点开一行可看 <code>sample</code> 类型示意。
    </p>
    <p class="feed-metrics-hint" id="feedMetricsHint">
      <strong>点击类摘要里的两段耗时（重要）</strong><button type="button" id="metricHelpBtn" class="metric-help-btn" title="为什么是双 requestAnimationFrame">?</button><br />
      <span class="metric-term">按下→click</span>（字段 <code>gestureMs</code>）：
      从页面捕获到的 <code>pointerdown</code>（按下）到浏览器发出 <code>click</code> 的时间。
      大致在量「手势/按住 → 点击事件」这一段，含按住时长和系统与浏览器的调度；脚本合成点击、或未先按下时可能缺失。<br />
      <span class="metric-term">下一帧</span>（字段 <code>untilNextPaintMs</code>）：
      从进入我们的 <code>click</code> 监听那一刻起，到连续两次 <code>requestAnimationFrame</code> 跑完的时间。
      大致在量「点击之后主线程排到下一动画帧」的滞后，数值偏大通常表示当时主线程忙或点击触发了较重工作；
      <em>不是</em>整页跳转完成时间，也<em>不是</em>接口返回时间。
    </p>
    <div class="perf-board" id="perfBoard">
      <h3>本页性能录制（自动）</h3>
      <div class="meta" id="perfBoardMeta">等待录制开始…</div>
      <div class="grid">
        <div class="cell"><div class="k">录制时长</div><div class="v" id="perfElapsed">-</div></div>
        <div class="cell"><div class="k">Long Task</div><div class="v" id="perfLongTask">-</div></div>
        <div class="cell"><div class="k">最大 Long Task</div><div class="v" id="perfMaxLongTask">-</div></div>
        <div class="cell"><div class="k">CLS</div><div class="v" id="perfCls">-</div></div>
        <div class="cell"><div class="k">LCP</div><div class="v" id="perfLcp">-</div></div>
        <div class="cell"><div class="k">结束原因</div><div class="v" id="perfStopReason">-</div></div>
        <div class="cell"><div class="k">Trace 文件</div><div class="v" id="perfTraceFile">-</div></div>
        <div class="cell"><div class="k">Trace 大小</div><div class="v" id="perfTraceSize">-</div></div>
        <div class="cell"><div class="k">Trace 事件数</div><div class="v" id="perfTraceEvents">-</div></div>
        <div class="cell full"><div class="k">最长 Long Task Top5</div><div class="v" id="perfTopLongTask">-</div></div>
      </div>
      <div class="trace-path" id="perfTracePath">下载路径：-</div>
      <div class="actions">
        <button type="button" class="secondary preset" id="copyTraceFileNameBtn">复制文件名</button>
        <button type="button" class="secondary preset" id="openTraceFolderBtn">打开下载目录</button>
        <button type="button" class="secondary preset" id="previewTraceBtn">预览 Trace</button>
        <button type="button" class="secondary preset" id="exportSessionBtn">导出本次会话</button>
        <button type="button" class="secondary preset" id="openExportDirBtn">打开导出目录</button>
      </div>
      <div class="export-result" id="exportResult">导出结果：-</div>
    </div>
    <div class="feed" id="feed"><div class="feed-row feed-head"><span>时间</span><span>类型</span><span>摘要（点击打开详情）</span></div></div>
    <div class="feed-pager" id="feedPager">
      <span id="feedPagerMeta">共 0 条</span>
      <label>每页 <select id="pageSizeSel"><option value="15">15</option><option value="25" selected>25</option><option value="50">50</option><option value="100">100</option></select> 条</label>
      <button type="button" class="secondary preset" id="feedPrev">上一页</button>
      <button type="button" class="secondary preset" id="feedNext">下一页</button>
    </div>
  </div>
  <div id="detailBackdrop" class="detail-backdrop" aria-hidden="true">
    <div class="detail-panel" role="dialog" aria-modal="true" aria-labelledby="detailTitle">
      <div class="detail-head">
        <h3 id="detailTitle"></h3>
        <button type="button" class="secondary" id="detailClose">关闭</button>
      </div>
      <pre id="detailBody" class="detail-body"></pre>
    </div>
  </div>
  <script>
    const lineEl = document.getElementById("line");
    const statusEl = document.getElementById("status");
    const listEl = document.getElementById("list");
    const feedEl = document.getElementById("feed");
    const fltChecks = document.getElementById("fltChecks");
    const TRACE_DOWNLOAD_DIR = ${JSON.stringify(TRACE_DOWNLOAD_DIR)};
    let deskId = null;
    let es = null;
    const FEED_CAP = 500;
    const EVENT_TYPES = [
      "agent_boot",
      "click","dblclick","contextmenu",
      "input","change","submit",
      "network_request",
      "scroll","resize","visibility",
      "history_push","history_replace","popstate","hashchange",
      "dom_mutation",
      "window_error","unhandledrejection",
      "perf_record_start","perf_record_tick","perf_record_stop",
      "perf_trace_start","perf_trace_stop_request","perf_trace_file","perf_trace_error"
    ];
    var feedBuffer = [];
    var filterOn = {};
    var feedPage = 1;
    var pageSize = 25;
    var perfState = {
      status: "idle",
      startedAt: 0,
      endedAt: 0,
      via: "",
      href: "",
      elapsedMs: 0,
      longTaskCount: 0,
      longTaskTotalMs: 0,
      maxLongTaskMs: 0,
      longTaskTopMs: [],
      cls: null,
      lcpMs: null,
      reason: "",
      traceFileName: "",
      traceSizeBytes: 0,
      traceEventCount: 0,
      traceEndedAt: 0,
      traceStopReason: "",
      traceFileBaseName: "",
      traceError: "",
    };

    function setStatus(t) { statusEl.textContent = t; }
    function setExportResult(t) {
      var el = document.getElementById("exportResult");
      if (el) el.textContent = t;
    }

    function esc(s) {
      return String(s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
    }

    /** 时间戳（ms）、ISO 字符串、或已是 YYYY-MM-DD HH:mm:ss → 本地 YYYY-MM-DD HH:mm:ss */
    function formatDisplayTime(ts) {
      if (ts === undefined || ts === null || ts === "") return "";
      var d = new Date(ts);
      if (isNaN(d.getTime())) return String(ts);
      function pad(n) { return (n < 10 ? "0" : "") + n; }
      return (
        d.getFullYear() +
        "-" +
        pad(d.getMonth() + 1) +
        "-" +
        pad(d.getDate()) +
        " " +
        pad(d.getHours()) +
        ":" +
        pad(d.getMinutes()) +
        ":" +
        pad(d.getSeconds())
      );
    }


    function formatMs(ms) {
      var n = Number(ms) || 0;
      if (n <= 0) return "0ms";
      if (n < 1000) return Math.round(n) + "ms";
      return (n / 1000).toFixed(2) + "s";
    }

    /** 详情里毫秒级墙钟时间 → 统一本地格式，并保留原数字 */
    function formatDetailScalarValue(key, v) {
      if (typeof v !== "number" || !isFinite(v)) return JSON.stringify(v);
      var msKeys = { pageTs: 1, endedAt: 1, startedAt: 1, wallStart: 1 };
      if (!msKeys[key]) return JSON.stringify(v);
      if (v < 1e11 || v > 2e13) return JSON.stringify(v);
      var human = formatDisplayTime(v);
      return JSON.stringify(human + " (" + v + ")");
    }

    function renderPerfBoard() {
      var metaEl = document.getElementById("perfBoardMeta");
      var elapsedEl = document.getElementById("perfElapsed");
      var ltEl = document.getElementById("perfLongTask");
      var maxLtEl = document.getElementById("perfMaxLongTask");
      var clsEl = document.getElementById("perfCls");
      var lcpEl = document.getElementById("perfLcp");
      var reasonEl = document.getElementById("perfStopReason");
      var topEl = document.getElementById("perfTopLongTask");
      var traceFileEl = document.getElementById("perfTraceFile");
      var traceSizeEl = document.getElementById("perfTraceSize");
      var traceEventsEl = document.getElementById("perfTraceEvents");
      var tracePathEl = document.getElementById("perfTracePath");
      if (!metaEl) return;

      var statusText = "等待录制开始…";
      if (perfState.status === "recording") {
        statusText = "录制中（" + (perfState.via || "agent") + "） · 开始 " + formatDisplayTime(perfState.startedAt);
      } else if (perfState.status === "stopped") {
        statusText = "已结束 · 开始 " + formatDisplayTime(perfState.startedAt) + " · 结束 " + formatDisplayTime(perfState.endedAt);
      }
      metaEl.textContent = statusText;
      elapsedEl.textContent = formatMs(perfState.elapsedMs || 0);
      ltEl.textContent = (perfState.longTaskCount | 0) + " 次 / " + formatMs(perfState.longTaskTotalMs || 0);
      maxLtEl.textContent = formatMs(perfState.maxLongTaskMs || 0);
      clsEl.textContent = perfState.cls == null ? "-" : String(perfState.cls);
      lcpEl.textContent = perfState.lcpMs == null ? "-" : formatMs(perfState.lcpMs);
      reasonEl.textContent = perfState.reason || (perfState.status === "recording" ? "录制中" : "-");
      topEl.textContent = perfState.longTaskTopMs && perfState.longTaskTopMs.length
        ? perfState.longTaskTopMs.map(function (v) { return formatMs(v); }).join(" · ")
        : "-";
      if (traceFileEl) {
        traceFileEl.textContent =
          perfState.traceFileName ||
          (perfState.traceError
            ? ("启动失败：" + perfState.traceError)
            : (perfState.status === "recording" ? "录制中，离开页面后生成文件" : "-"));
      }
      if (traceSizeEl) {
        traceSizeEl.textContent =
          perfState.traceSizeBytes
            ? Math.round(perfState.traceSizeBytes / 1024) + "KB"
            : perfState.traceError
              ? "-"
            : perfState.status === "recording"
              ? "录制中" : "-";
      }
      if (traceEventsEl) {
        traceEventsEl.textContent =
          perfState.traceEventCount
            ? String(perfState.traceEventCount)
            : perfState.traceError
              ? "-"
            : perfState.status === "recording"
              ? "录制中" : "-";
      }
      if (tracePathEl) {
        tracePathEl.textContent = "下载路径：" + (
          perfState.traceFileBaseName
            ? (TRACE_DOWNLOAD_DIR + "/" + perfState.traceFileBaseName)
            : TRACE_DOWNLOAD_DIR
        );
      }
    }

    function updatePerfStateFromEvent(e) {
      if (!e || !e.type) return;
      var p = e.payload || {};
      if (e.type === "perf_record_start") {
        perfState.status = "recording";
        perfState.startedAt = Number(p.startedAt) || Date.now();
        perfState.endedAt = 0;
        perfState.via = String(p.via || "agent");
        perfState.href = String(p.href || "");
        perfState.elapsedMs = 0;
        perfState.longTaskCount = 0;
        perfState.longTaskTotalMs = 0;
        perfState.maxLongTaskMs = 0;
        perfState.longTaskTopMs = [];
        perfState.cls = null;
        perfState.lcpMs = null;
        perfState.reason = "";
        perfState.traceFileName = "";
        perfState.traceSizeBytes = 0;
        perfState.traceEventCount = 0;
        perfState.traceEndedAt = 0;
        perfState.traceStopReason = "";
        perfState.traceFileBaseName = "";
        perfState.traceError = "";
      } else if (e.type === "perf_record_tick" || e.type === "perf_record_stop") {
        if (perfState.status === "idle") perfState.status = "recording";
        perfState.elapsedMs = Number(p.elapsedMs) || perfState.elapsedMs;
        perfState.longTaskCount = Number(p.longTaskCount) || 0;
        perfState.longTaskTotalMs = Number(p.longTaskTotalMs) || 0;
        perfState.maxLongTaskMs = Number(p.maxLongTaskMs) || 0;
        perfState.longTaskTopMs = Array.isArray(p.longTaskTopMs) ? p.longTaskTopMs.slice(0, 5) : perfState.longTaskTopMs;
        perfState.cls = p.cls != null ? p.cls : perfState.cls;
        perfState.lcpMs = p.lcpMs != null ? Number(p.lcpMs) : perfState.lcpMs;
        if (e.type === "perf_record_stop") {
          perfState.status = "stopped";
          perfState.endedAt = Number(p.endedAt) || Date.now();
          perfState.reason = String(p.reason || "unknown");
        }
      } else if (e.type === "perf_trace_start") {
        perfState.traceStopReason = "";
        perfState.traceFileName = "";
        perfState.traceSizeBytes = 0;
        perfState.traceEventCount = 0;
        perfState.traceError = "";
      } else if (e.type === "perf_trace_stop_request") {
        perfState.traceStopReason = String(p.reason || "");
      } else if (e.type === "perf_trace_file") {
        perfState.traceFileName = String(p.fileName || "");
        perfState.traceFileBaseName = perfState.traceFileName ? perfState.traceFileName.split("/").pop() : "";
        perfState.traceSizeBytes = Number(p.sizeBytes) || 0;
        perfState.traceEventCount = Number(p.eventCount) || 0;
        perfState.traceEndedAt = Number(p.endedAt) || Date.now();
        perfState.traceError = "";
        if (p.reason) perfState.traceStopReason = String(p.reason);
        if (perfState.status === "recording") {
          perfState.status = "stopped";
          perfState.endedAt = perfState.traceEndedAt;
          perfState.reason = perfState.reason || perfState.traceStopReason || "trace_completed";
          if (p.elapsedMs != null) perfState.elapsedMs = Number(p.elapsedMs) || perfState.elapsedMs;
        }
      } else if (e.type === "perf_trace_error") {
        perfState.traceError = String(p.error || "trace_error");
        if (p.reason && !perfState.traceStopReason) perfState.traceStopReason = String(p.reason);
        if (perfState.status === "recording") {
          perfState.reason = perfState.reason || ("trace_error:" + String(p.stage || "unknown"));
        }
      }
      if (perfState.traceStopReason && perfState.status !== "recording") {
        perfState.reason = perfState.reason || perfState.traceStopReason;
      }
      renderPerfBoard();
    }

    function closeDetailModal() {
      var bd = document.getElementById("detailBackdrop");
      if (!bd) return;
      bd.style.display = "none";
      bd.setAttribute("aria-hidden", "true");
      document.body.style.overflow = "";
    }

    var TARGET_KEY_LABELS = {
      tag: "标签名（tagName）",
      id: "id 属性",
      cls: "class 属性（已截断）",
      role: "ARIA role",
      ariaLabel: "aria-label（无障碍可读名称）",
      name: "name 属性",
      type: "type 属性（如 button、submit）",
      href: "链接地址（仅 a / area）",
      placeholder: "placeholder",
      text: "元素内文本（截断）",
      rect: "getBoundingClientRect 视口内矩形",
      w: "宽度（px）",
      h: "高度（px）",
      left: "距视口左侧（px）",
      top: "距视口顶部（px）",
    };

    var PAYLOAD_KEY_LABELS = {
      target: "命中的 DOM 节点（结构化）",
      targetBrief: "节点一行摘要（tag#id 或 tag.首类名）",
      path: "composedPath：事件路径，从内层到外层（最多 12 个节点）",
      x: "横坐标（视口 CSS 像素）",
      y: "纵坐标（视口 CSS 像素）",
      btn: "鼠标键：0 左键，1 中键，2 右键",
      gestureMs:
        "gestureMs：按下到 click 的毫秒数。含义：pointerdown→click。大致在量：手势（按住到触发点击）与浏览器判定耗时；合成点击可能无此项。",
      untilNextPaintMs:
        "untilNextPaintMs：到「下一帧」的毫秒数。含义：进入 click 监听后双 rAF 结束。大致在量：点击后主线程排到下一动画帧的近似滞后；非整页加载、非接口耗时。",
      trusted: "是否用户真实操作（isTrusted，脚本合成点击为 false）",
      pageTs: "事件 POST 到 Bridge 时附带的时间戳（ms）",
      valuePreview: "输入框当前值片段（截断）",
      href: "页面 URL",
      via: "探针接入方式（如 extension）",
      state: "document.visibilityState（页面可见性）",
      count: "本批 DOM 变更条数（500ms 内合并后的 MutationObserver 记录数）",
      sample: "变更类型摘要样例（每条记录一类变更，最多展示 15 条）",
      message: "错误信息",
      file: "脚本文件 URL",
      line: "行号",
      col: "列号",
      reason: "Promise 拒绝原因摘要",
      kind: "网络类型（fetch / xhr）",
      method: "请求方法（GET/POST...）",
      status: "HTTP 状态码",
      ok: "是否成功（2xx/3xx 或 fetch ok）",
      durationMs: "请求耗时（ms）",
      ttfbMs: "首字节耗时 TTFB（ms，请求发出到收到响应头）",
      requestPreview: "请求载荷预览（截断）",
      requestBytes: "请求体字节数（近似）",
      responsePreview: "响应载荷预览（截断）",
      responseBytes: "响应体字节数（近似）",
      contentType: "响应 Content-Type",
      responseReadError: "读取响应预览时的错误",
      initiatorType: "资源发起类型（img/script/fetch/xmlhttprequest 等）",
      transferSize: "传输大小（字节，含响应头，0 表示未知或缓存）",
      encodedBodySize: "压缩后响应体大小（字节）",
      decodedBodySize: "解压后响应体大小（字节）",
      nextHopProtocol: "传输协议（h2/http/1.1 等）",
      url: "URL",
      oldURL: "变更前 URL",
      newURL: "变更后 URL",
      from: "操作前 location.href",
      elapsedMs: "录制已持续时长（ms）",
      longTaskCount: "Long Task 次数（主线程 >50ms）",
      longTaskTotalMs: "Long Task 总耗时（ms）",
      avgLongTaskMs: "Long Task 平均耗时（ms）",
      maxLongTaskMs: "Long Task 最大单次耗时（ms）",
      longTaskTopMs: "最长的几次 Long Task（ms）",
      cls: "累计布局偏移（CLS）",
      lcpMs: "LCP 时间（ms，近似）",
      nav: "navigation timing 摘要",
      startedAt: "录制开始时间戳（ms）",
      endedAt: "录制结束时间戳（ms）",
      reason: "录制结束原因",
      fileName: "Trace 文件名（下载到 Downloads/perfpilot-traces）",
      sizeBytes: "Trace 文件大小（字节）",
      eventCount: "Trace 事件条数",
      stage: "Trace 阶段（start/end/download 等）",
      error: "Trace 错误信息",
      w: "宽度（px）",
      h: "高度（px）",
    };

    function payloadKeyLabel(ty, k) {
      if (ty === "dom_mutation" && k === "count")
        return "本批条数：500ms 内合并的变更记录数（非「整页刷新次数」）";
      if (ty === "dom_mutation" && k === "sample")
        return "类型示意：childList 增减、attr 名等（非完整 DOM diff）";
      if (k === "x" && ty === "scroll") return "scrollX（文档滚动，px）";
      if (k === "y" && ty === "scroll") return "scrollY（文档滚动，px）";
      if (k === "x" && (ty === "click" || ty === "dblclick" || ty === "contextmenu")) return "指针 X（视口 px）";
      if (k === "y" && (ty === "click" || ty === "dblclick" || ty === "contextmenu")) return "指针 Y（视口 px）";
      if ((k === "w" || k === "h") && ty === "resize") return k === "w" ? "视口宽度 innerWidth（px）" : "视口高度 innerHeight（px）";
      return PAYLOAD_KEY_LABELS[k] || k;
    }

    function describeNested(obj, keyLabels, indent) {
      var lines = [];
      if (obj === null || obj === undefined) {
        lines.push(indent + "(空)");
        return lines;
      }
      if (typeof obj !== "object") {
        lines.push(indent + JSON.stringify(obj));
        return lines;
      }
      if (Array.isArray(obj)) {
        lines.push(indent + JSON.stringify(obj));
        return lines;
      }
      for (var k in obj) {
        if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
        var lab = keyLabels[k] || k;
        var v = obj[k];
        if (Array.isArray(v)) {
          lines.push(indent + "【" + lab + "】 " + k + ": " + JSON.stringify(v));
        } else if (v !== null && typeof v === "object") {
          lines.push(indent + "【" + lab + "】 " + k);
          lines = lines.concat(describeNested(v, keyLabels, indent + "  "));
        } else {
          lines.push(indent + "【" + lab + "】 " + k + ": " + JSON.stringify(v));
        }
      }
      return lines;
    }

    function describePayloadForModal(ty, payload) {
      if (payload === null || payload === undefined) return "【说明】无 payload。\\n";
      if (typeof payload !== "object") return "【内容】" + String(payload) + "\\n";
      var lines = [];
      lines.push("【说明】格式为「【中文含义】英文字段名: 值」。对接程序请用文末原始 JSON 的键名。\\n");
      if (ty === "dom_mutation") {
        lines.push(
          "【DOM 变更】列表摘要里的数字：本批合并上报的 MutationObserver 记录条数。探针每约 500ms 把这段时间内的多条变更打成一条事件；每条记录对应一类变更（如子节点增删、某个属性改动）。不是「页面整体变了几次」，也不等于重排次数；sample 只是类型缩写示意。\\n",
        );
      }
      if (ty === "click" || ty === "dblclick") {
        lines.push(
          "【点击耗时】按下→click = gestureMs（按下至 click）；下一帧 = untilNextPaintMs（监听起双 rAF，近似排到下一帧）。列表上方有完整说明。\\n",
        );
      }
      var keys = Object.keys(payload);
      var priority = [
        "target", "targetBrief", "path", "x", "y", "btn", "gestureMs", "untilNextPaintMs", "trusted", "pageTs",
        "valuePreview", "href", "via", "state", "w", "h", "message", "reason", "url", "oldURL", "newURL", "from",
        "count", "sample", "file", "line", "col",
      ];
      var ordered = [];
      var seen = {};
      var pi;
      for (pi = 0; pi < priority.length; pi++) {
        var pk = priority[pi];
        if (keys.indexOf(pk) !== -1) {
          ordered.push(pk);
          seen[pk] = true;
        }
      }
      for (var ki = 0; ki < keys.length; ki++) {
        if (!seen[keys[ki]]) ordered.push(keys[ki]);
      }
      for (var oi = 0; oi < ordered.length; oi++) {
        var k = ordered[oi];
        var lab = payloadKeyLabel(ty, k);
        var v = payload[k];
        if (k === "target" && v && typeof v === "object" && !Array.isArray(v)) {
          lines.push("【" + lab + "】 " + k + ":");
          lines = lines.concat(describeNested(v, TARGET_KEY_LABELS, "  "));
        } else if (v !== null && typeof v === "object" && !Array.isArray(v)) {
          lines.push("【" + lab + "】 " + k + ": " + JSON.stringify(v));
        } else {
          lines.push("【" + lab + "】 " + k + ": " + formatDetailScalarValue(k, v));
        }
      }
      return lines.join("\\n");
    }

    function buildDetailText(snap) {
      var ty = snap.type || "";
      var payload = snap.payload;
      var zh = describePayloadForModal(ty, payload);
      var raw = JSON.stringify(payload || {}, null, 2);
      return zh + "\\n\\n──────── 原始 JSON（英文字段名） ────────\\n" + raw;
    }

    function openTextDetailModal(title, text) {
      var bd = document.getElementById("detailBackdrop");
      if (!bd) return;
      document.getElementById("detailTitle").textContent = title || "详情";
      document.getElementById("detailBody").textContent = text || "";
      bd.style.display = "flex";
      bd.setAttribute("aria-hidden", "false");
      document.body.style.overflow = "hidden";
    }

    function openMetricWhyModal() {
      var body = [
        "【为什么是到连续两次 requestAnimationFrame 跑完】",
        "",
        "浏览器没有稳定统一的 API 告诉你‘这一帧已经完成绘制并上屏’。",
        "单次 rAF 回调只保证在下一次绘制前执行，回调跑完时不一定代表可见更新已落地。",
        "",
        "所以这里用双 rAF（rAF -> rAF）：",
        "1) 第一层 rAF：先跨到下一帧调度阶段；",
        "2) 第二层 rAF：再跨一帧，给上一轮点击触发的样式/布局/脚本任务更多机会完成。",
        "",
        "这让 untilNextPaintMs 更接近‘点击后主线程排到后续帧’的近似滞后。",
        "",
        "注意：它不是整页加载完成时间，也不是接口响应时间。"
      ].join("\\n");
      openTextDetailModal("点击耗时指标说明", body);
    }

    function openDetailModal(snap) {
      openTextDetailModal((snap.type || "") + " · " + formatDisplayTime(snap.ts), buildDetailText(snap));
    }

    function formatFeedSummary(e) {
      var p = e.payload || {};
      var ty = e.type;
      if (ty === "click" || ty === "dblclick") {
        var brief = p.targetBrief || (p.target && p.target.tag) || "（无 target）";
        var bits = [brief, "(" + Math.round(Number(p.x) || 0) + ", " + Math.round(Number(p.y) || 0) + ")"];
        if (p.gestureMs != null) bits.push("按下→click " + p.gestureMs + "ms");
        if (p.untilNextPaintMs != null) bits.push("下一帧 " + p.untilNextPaintMs + "ms");
        if (p.trusted === false) bits.push("合成事件");
        return bits.join(" · ");
      }
      if (ty === "input") {
        var tin = p.target || {};
        var pv = p.valuePreview ? String(p.valuePreview).slice(0, 48) : "";
        return (tin.tag || "input") + (pv ? " · " + pv : "");
      }
      if (ty === "change" || ty === "submit") {
        var tg = p.target || {};
        return (tg.tag || ty) + (tg.id ? "#" + tg.id : "") + (tg.type ? " · type=" + tg.type : "");
      }
      if (ty === "network_request") {
        var kind = String(p.kind || "net");
        var method = String(p.method || "GET").toUpperCase();
        var url = String(p.url || "").replace(/^https?:\\/\\//, "");
        if (url.length > 88) url = url.slice(0, 85) + "…";
        var status = Number(p.status) || 0;
        var ttfb = Number(p.ttfbMs) || 0;
        var ms = Number(p.durationMs) || 0;
        var head = "[" + kind + "] " + method + " " + (url || "(unknown)");
        var tail = (status ? " · " + status : "") + " · " + ms + "ms";
        if (ttfb > 0) tail += " · ttfb " + ttfb + "ms";
        if (p.ok === false) tail += " · fail";
        return head + tail;
      }
      if (ty === "contextmenu") {
        var cm = p.target || {};
        return (cm.tag || "?") + " 右键";
      }
      if (ty === "agent_boot") {
        return String(p.href || "").slice(0, 120) + (p.via ? " · " + p.via : "");
      }
      if (ty === "scroll") return "scroll (" + (p.x | 0) + ", " + (p.y | 0) + ")";
      if (ty === "resize") return "resize " + p.w + "×" + p.h;
      if (ty === "visibility") return "visibility " + (p.state || "");
      if (ty === "history_push" || ty === "history_replace") return String(p.url || "").slice(0, 100);
      if (ty === "popstate") return String(p.url || "").slice(0, 100);
      if (ty === "hashchange") return String(p.newURL || p.url || "").slice(0, 100);
      if (ty === "dom_mutation")
        return "DOM 本批 " + (p.count | 0) + " 条（≈500ms 内合并）";
      if (ty === "window_error") return String(p.message || "").slice(0, 120);
      if (ty === "unhandledrejection") return String(p.reason || "").slice(0, 120);
      if (ty === "perf_record_start") return "性能录制开始 · " + (p.via || "agent") + " · " + String(p.href || "").slice(0, 70);
      if (ty === "perf_record_tick") return "录制中 " + (p.elapsedMs | 0) + "ms · longtask " + (p.longTaskCount | 0) + " 次 · max " + (p.maxLongTaskMs | 0) + "ms";
      if (ty === "perf_record_stop") return "性能录制结束 · " + (p.elapsedMs | 0) + "ms · longtask " + (p.longTaskCount | 0) + " 次 · CLS " + (p.cls != null ? p.cls : "-");
      if (ty === "perf_trace_start") return "Trace 录制开始（文件级） · " + String(p.href || "").slice(0, 70);
      if (ty === "perf_trace_stop_request") return "Trace 停止请求 · 原因 " + (p.reason || "unknown") + " · " + (p.elapsedMs | 0) + "ms";
      if (ty === "perf_trace_file") return "Trace 文件已生成 · " + String(p.fileName || "").split("/").pop() + " · " + Math.round((Number(p.sizeBytes) || 0) / 1024) + "KB";
      if (ty === "perf_trace_error") return "Trace 错误 · " + (p.stage || "unknown") + " · " + String(p.error || "").slice(0, 80);
      var s = JSON.stringify(p);
      if (s.length > 160) s = s.slice(0, 157) + "…";
      return s;
    }

    function initFilters() {
      filterOn = {};
      for (var i = 0; i < EVENT_TYPES.length; i++) filterOn[EVENT_TYPES[i]] = true;
      fltChecks.innerHTML = EVENT_TYPES.map(function (ty) {
        return '<label><input type="checkbox" data-ty="' + esc(ty) + '" checked />' + esc(ty) + "</label>";
      }).join("");
      fltChecks.querySelectorAll("input[data-ty]").forEach(function (inp) {
        inp.addEventListener("change", function () {
          filterOn[inp.getAttribute("data-ty")] = inp.checked;
          feedPage = 1;
          renderFeedFromBuffer();
        });
      });
    }

    function setFilterPreset(pred) {
      var all = EVENT_TYPES.slice();
      var on = {};
      for (var i = 0; i < all.length; i++) on[all[i]] = false;
      if (pred === "all") for (var j = 0; j < all.length; j++) on[all[j]] = true;
      else if (pred === "none") { /* all false */ }
      else if (pred === "interact") {
        ["click","dblclick","contextmenu","input","change","submit"].forEach(function (t) { on[t] = true; });
      } else if (pred === "net") {
        ["network_request"].forEach(function (t) { on[t] = true; });
      } else if (pred === "nav") {
        ["history_push","history_replace","popstate","hashchange"].forEach(function (t) { on[t] = true; });
      } else if (pred === "quiet") {
        for (var k = 0; k < all.length; k++) on[all[k]] = true;
        ["dom_mutation","scroll","resize"].forEach(function (t) { on[t] = false; });
      }
      filterOn = on;
      fltChecks.querySelectorAll("input[data-ty]").forEach(function (inp) {
        var ty = inp.getAttribute("data-ty");
        inp.checked = !!filterOn[ty];
      });
      feedPage = 1;
      for (var j = feedBuffer.length - 1; j >= 0; j--) updatePerfStateFromEvent(feedBuffer[j]);
      renderFeedFromBuffer();
    }

    function typeAllowed(ty) {
      return !(ty in filterOn) || filterOn[ty];
    }

    function getFilteredEvents() {
      var list = [];
      for (var i = 0; i < feedBuffer.length; i++) {
        var e = feedBuffer[i];
        if (typeAllowed(e.type)) list.push(e);
      }
      return list;
    }

    function renderFeedFromBuffer() {
      var head = feedEl.querySelector(".feed-head");
      if (!head) {
        feedEl.innerHTML = '<div class="feed-row feed-head"><span>时间</span><span>类型</span><span>摘要（点击打开详情）</span></div>';
        head = feedEl.querySelector(".feed-head");
      }
      while (feedEl.childElementCount > 1) feedEl.removeChild(feedEl.lastElementChild);

      var filtered = getFilteredEvents();
      var total = filtered.length;
      var pages = Math.max(1, Math.ceil(total / pageSize));
      if (feedPage > pages) feedPage = pages;
      if (feedPage < 1) feedPage = 1;
      var start = (feedPage - 1) * pageSize;
      var slice = filtered.slice(start, start + pageSize);

      for (var j = 0; j < slice.length; j++) {
        var e = slice[j];
        var row = document.createElement("div");
        row.className = "feed-row";
        row.dataset.eventType = e.type;
        var snap = { type: e.type, ts: e.ts, payload: e.payload };
        var spanTs = document.createElement("span");
        spanTs.textContent = formatDisplayTime(e.ts);
        var spanTy = document.createElement("span");
        spanTy.textContent = String(e.type || "");
        var sumBtn = document.createElement("button");
        sumBtn.type = "button";
        sumBtn.className = "feed-summary-hit";
        sumBtn.textContent = formatFeedSummary(e);
        if (e.type === "dom_mutation") {
          sumBtn.title =
            "本批条数：约 500ms 窗口内合并的 DOM 变更记录数（MutationObserver），详情见上方「dom_mutation 摘要」说明。";
        }
        sumBtn.addEventListener("click", function (s) {
          return function () { openDetailModal(s); };
        }(snap));
        var sumWrap = document.createElement("div");
        sumWrap.style.minWidth = "0";
        sumWrap.appendChild(sumBtn);
        row.appendChild(spanTs);
        row.appendChild(spanTy);
        row.appendChild(sumWrap);
        feedEl.appendChild(row);
      }

      var meta = document.getElementById("feedPagerMeta");
      if (meta) {
        if (total === 0) {
          meta.textContent = "共 0 条（可调整过滤条件）";
        } else {
          meta.textContent =
            "第 " + feedPage + " / " + pages + " 页 · 本页 " + slice.length + " 条 · 过滤后共 " + total + " 条 · 缓冲 " + feedBuffer.length + " 条";
        }
      }
    }

    function ingestActivityEvent(e) {
      if (!e || !e.type) return;
      updatePerfStateFromEvent(e);
      feedBuffer.unshift({
        id: e.id || "",
        ts: e.ts || "",
        type: e.type,
        payload: e.payload
      });
      if (feedBuffer.length > FEED_CAP) feedBuffer.length = FEED_CAP;
      renderFeedFromBuffer();
    }

    function pushFeed(ev) {
      if (!ev || ev.type !== "activity" || !ev.event) return;
      ingestActivityEvent(ev.event);
    }

    initFilters();
    renderPerfBoard();
    (function initDetailModal() {
      var bd = document.getElementById("detailBackdrop");
      var closeBtn = document.getElementById("detailClose");
      if (closeBtn) closeBtn.addEventListener("click", closeDetailModal);
      if (bd) {
        bd.addEventListener("click", function (ev) {
          if (ev.target === bd) closeDetailModal();
        });
      }
      document.addEventListener("keydown", function (ev) {
        if (ev.key === "Escape") closeDetailModal();
      });
    })();
    var metricHelpBtn = document.getElementById("metricHelpBtn");
    if (metricHelpBtn) metricHelpBtn.addEventListener("click", openMetricWhyModal);
    var copyTraceFileNameBtn = document.getElementById("copyTraceFileNameBtn");
    if (copyTraceFileNameBtn) {
      copyTraceFileNameBtn.addEventListener("click", async function () {
        if (!perfState.traceFileBaseName) {
          setStatus("暂无 trace 文件名可复制（请先结束一次录制）");
          return;
        }
        try {
          await navigator.clipboard.writeText(perfState.traceFileBaseName);
          setStatus("已复制 trace 文件名：" + perfState.traceFileBaseName);
        } catch (e) {
          setStatus("复制失败，请手动复制：" + perfState.traceFileBaseName);
        }
      });
    }
    var openTraceFolderBtn = document.getElementById("openTraceFolderBtn");
    if (openTraceFolderBtn) {
      openTraceFolderBtn.addEventListener("click", async function () {
        try {
          const r = await fetch("/api/trace/open-downloads", { method: "POST" });
          const j = await r.json();
          if (j && j.ok) setStatus("已打开下载目录：" + j.path);
          else setStatus("打开下载目录失败：" + JSON.stringify(j));
        } catch (e) {
          setStatus("打开下载目录失败：" + String(e));
        }
      });
    }
    var previewTraceBtn = document.getElementById("previewTraceBtn");
    if (previewTraceBtn) {
      previewTraceBtn.addEventListener("click", function () {
        if (!perfState.traceFileName) {
          setStatus("暂无 trace 文件可预览（请先完成一次录制）");
          return;
        }
        window.open("/api/trace/view?file=" + encodeURIComponent(perfState.traceFileName), "_blank", "noopener,noreferrer");
      });
    }
    var exportSessionBtn = document.getElementById("exportSessionBtn");
    if (exportSessionBtn) {
      exportSessionBtn.addEventListener("click", async function () {
        if (!deskId) {
          setStatus("请先生成 desk 并开始采集后再导出");
          setExportResult("导出结果：请先生成 desk 并采集数据");
          return;
        }
        setExportResult("导出结果：导出中...");
        try {
          const r = await fetch("/api/export/session", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ deskId: deskId }),
          });
          const j = await r.json();
          if (!j || !j.ok) {
            setStatus("导出失败：" + JSON.stringify(j));
            setExportResult("导出结果：失败 " + JSON.stringify(j));
            return;
          }
          const msg =
            "导出完成："
              + (j.files && j.files.raw ? j.files.raw : "raw")
              + " / "
              + (j.files && j.files.summary ? j.files.summary : "summary")
              + " / "
              + (j.files && j.files.report ? j.files.report : "report")
              + "（目录 " + (j.exportDir || "-") + "）";
          setStatus(msg);
          setExportResult("导出结果：" + msg);
          try {
            await fetch("/api/export/open-dir", { method: "POST" });
          } catch (_) {}
        } catch (e) {
          setStatus("导出失败：" + String(e));
          setExportResult("导出结果：失败 " + String(e));
        }
      });
    }
    var openExportDirBtn = document.getElementById("openExportDirBtn");
    if (openExportDirBtn) {
      openExportDirBtn.addEventListener("click", async function () {
        try {
          const r = await fetch("/api/export/open-dir", { method: "POST" });
          const j = await r.json();
          if (j && j.ok) {
            setStatus("已打开导出目录：" + j.path);
            setExportResult("导出结果：目录已打开 " + j.path);
          } else {
            setStatus("打开导出目录失败：" + JSON.stringify(j));
          }
        } catch (e) {
          setStatus("打开导出目录失败：" + String(e));
        }
      });
    }
    document.getElementById("fltAll").onclick = function () { setFilterPreset("all"); };
    document.getElementById("fltNone").onclick = function () { setFilterPreset("none"); };
    document.getElementById("fltInteract").onclick = function () { setFilterPreset("interact"); };
    document.getElementById("fltNet").onclick = function () { setFilterPreset("net"); };
    document.getElementById("fltNav").onclick = function () { setFilterPreset("nav"); };
    document.getElementById("fltQuiet").onclick = function () { setFilterPreset("quiet"); };

    document.getElementById("pageSizeSel").addEventListener("change", function () {
      pageSize = Math.max(5, parseInt(String(this.value), 10) || 25);
      feedPage = 1;
      renderFeedFromBuffer();
    });
    document.getElementById("feedPrev").addEventListener("click", function () {
      if (feedPage > 1) {
        feedPage--;
        renderFeedFromBuffer();
      }
    });
    document.getElementById("feedNext").addEventListener("click", function () {
      var filtered = getFilteredEvents();
      var pages = Math.max(1, Math.ceil(filtered.length / pageSize));
      if (feedPage < pages) {
        feedPage++;
        renderFeedFromBuffer();
      }
    });

    document.getElementById("gen").onclick = async function () {
      const r = await fetch("/api/bridge/desk", { method: "POST" });
      const j = await r.json();
      if (!j.oneLiner) {
        setStatus("生成失败: " + JSON.stringify(j));
        return;
      }
      deskId = j.deskId;
      lineEl.value = j.oneLiner;
      document.getElementById("extCred").style.display = "block";
      document.getElementById("deskOut").value = j.deskId || "";
      document.getElementById("secretOut").value = j.secret || "";
      setStatus("desk 已创建。控制台一行或扩展注入二选一；扩展适用于知乎等强 CSP。");
      feedBuffer = [];
      feedPage = 1;
      perfState = {
        status: "idle",
        startedAt: 0,
        endedAt: 0,
        via: "",
        href: "",
        elapsedMs: 0,
        longTaskCount: 0,
        longTaskTotalMs: 0,
        maxLongTaskMs: 0,
        longTaskTopMs: [],
        cls: null,
        lcpMs: null,
        reason: "",
        traceFileName: "",
        traceSizeBytes: 0,
        traceEventCount: 0,
        traceEndedAt: 0,
        traceStopReason: "",
        traceFileBaseName: "",
        traceError: "",
      };
      renderPerfBoard();
      closeDetailModal();
      feedEl.innerHTML = '<div class="feed-row feed-head"><span>时间</span><span>类型</span><span>摘要（点击打开详情）</span></div>';
      if (es) es.close();
      es = new EventSource("/api/bridge/stream?desk=" + encodeURIComponent(deskId));
      es.addEventListener("bridge", function (ev) {
        try {
          var p = JSON.parse(ev.data);
          if (p.type === "connect") refreshList();
          pushFeed(p);
        } catch (e) {}
      });
      refreshList();
      loadHistory();
    };

    async function loadHistory() {
      if (!deskId) return;
      const r = await fetch("/api/bridge/events?desk=" + encodeURIComponent(deskId));
      const j = await r.json();
      feedBuffer = [];
      if (!j.events || !j.events.length) {
        renderFeedFromBuffer();
        return;
      }
      for (var i = j.events.length - 1; i >= 0; i--) {
        var ev = j.events[i];
        feedBuffer.push({
          id: ev.id || "",
          ts: ev.ts || "",
          type: ev.type,
          payload: ev.payload
        });
      }
      renderFeedFromBuffer();
    }

    document.getElementById("copy").onclick = async function () {
      if (!lineEl.value) return;
      try {
        await navigator.clipboard.writeText(lineEl.value);
        setStatus("已复制到剪贴板");
      } catch (e) {
        lineEl.select();
        setStatus("请手动复制（已全选 textarea）");
      }
    };

    async function refreshList() {
      if (!deskId) {
        listEl.innerHTML = "<p style=color:#8b949e>暂无 desk</p>";
        return;
      }
      const r = await fetch("/api/bridge/clients?desk=" + encodeURIComponent(deskId));
      const j = await r.json();
      if (!j.clients || !j.clients.length) {
        listEl.innerHTML = "<p style=color:#8b949e>还没有页面连上来</p>";
        return;
      }
      listEl.innerHTML = j.clients.map(function (c) {
        return "<div class=client><strong>" + esc(c.title || "") + "</strong><br/>" + esc(c.href || "") + "</div>";
      }).join("");
    }
  </script>
</body>
</html>`;
  return reply.type("text/html; charset=utf-8").send(html);
});

const start = async (): Promise<void> => {
  try {
    await app.listen({ port, host: "127.0.0.1" });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
};

void start();
