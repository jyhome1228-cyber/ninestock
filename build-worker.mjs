import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const sourceDir = process.argv[2] || '.';
const outputDir = process.argv[3] || 'dist/server';
const html = readFileSync(join(sourceDir,'index.html'),'utf8');
const compressed = Object.fromEntries(['kr','us'].map(region => [
  '/market-data/' + region + '.json.gz',
  readFileSync(join(sourceDir,'market-data',region + '.json.gz')).toString('base64')
]));
const backup = JSON.parse(readFileSync(join(sourceDir,'market-data','krx-backup.json'),'utf8'));

function candles(rows,frame) {
  const clean = rows.filter(row => /^\d{8}(\d{4})?$/.test(row[0]) && row[4] > 0)
    .sort((a,b) => a[0].localeCompare(b[0]));
  const date = clean.at(-1)?.[0].slice(0,8);
  const result = frame === 'minute' ? clean.filter(row => row[0].startsWith(date)) : clean;
  if (!result.length) throw new Error('Missing chart data');
  return result;
}

async function primaryRows(symbol,frame) {
  const url = new URL('https://fchart.stock.naver.com/sise.nhn');
  url.search = new URLSearchParams({symbol,timeframe:frame,count:'280',requestType:'0'});
  const response = await fetch(url,{signal:AbortSignal.timeout(7500),cf:{cacheEverything:true,cacheTtl:60}});
  if (!response.ok) throw new Error('Primary chart source unavailable');
  const xml = await response.text();
  const rows = [];
  for (const match of xml.matchAll(/<item\s+data="([0-9|.null-]+)"\s*\/?\s*>/g)) {
    const [stamp,open,high,low,close,volume] = match[1].split('|');
    const price = Number(close);
    rows.push([stamp,Number(open)||price,Number(high)||price,Number(low)||price,price,Number(volume)||0]);
  }
  return candles(rows,frame);
}

async function alternateDays(symbol) {
  const current = Date.now() + 9 * 3600000;
  const stamp = time => new Date(time).toISOString().slice(0,10).replaceAll('-','');
  const url = new URL('https://api.finance.naver.com/siseJson.naver');
  url.search = new URLSearchParams({
    symbol,requestType:'1',startTime:stamp(current-460*86400000),endTime:stamp(current),timeframe:'day'
  });
  const response = await fetch(url,{signal:AbortSignal.timeout(6500),cf:{cacheEverything:true,cacheTtl:60}});
  if (!response.ok) throw new Error('Alternate chart source unavailable');
  const payload = await response.text();
  const rows = [...payload.matchAll(/\[\s*["'](\d{8})["']\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/g)]
    .map(row => [row[1],...row.slice(2,7).map(Number)]);
  return candles(rows,'day');
}

async function handler(request,env,ctx) {
  const url = new URL(request.url);
  if (request.method !== 'GET') return new Response(null,{status:405,headers:{Allow:'GET'}});
  if (url.pathname === '/' || url.pathname === '/index.html') {
    return new Response(html,{headers:{'Content-Type':'text/html; charset=utf-8'}});
  }
  if (Object.hasOwn(compressed,url.pathname)) {
    return new Response(Uint8Array.from(atob(compressed[url.pathname]),character => character.charCodeAt(0)), {
      headers:{'Content-Type':'application/gzip','Cache-Control':'public, max-age=3600'}
    });
  }
  if (url.pathname !== '/api/krx-chart') return new Response('Not found',{status:404});

  const symbol = url.searchParams.get('symbol');
  const frame = url.searchParams.get('frame');
  if (!symbol || !/^[0-9A-Z]{6}$/.test(symbol) || !['day','minute'].includes(frame)) {
    return Response.json({error:'Invalid chart parameters'},{status:400});
  }
  const key = new Request(new URL('/api/krx-chart-cache?' + new URLSearchParams({symbol,frame}),url));
  const cache = globalThis.caches?.default;
  const cachedResponse = await cache?.match(key).catch(() => null);
  const cached = await cachedResponse?.json().catch(() => null);
  const send = (rows,stale) => Response.json({rows,stale,source:'NAVER Pay 증권'},{
    headers:{'Cache-Control':stale ? 'no-store' : 'public, max-age=45, s-maxage=60'}
  });
  if (cached?.rows?.length && Date.now()-cached.time < 60000) return send(cached.rows,false);
  try {
    let rows;
    try { rows = await primaryRows(symbol,frame); }
    catch { if (frame === 'minute') throw new Error('Minute chart unavailable'); rows = await alternateDays(symbol); }
    if (cache && ctx) {
      const storage = Response.json({rows,time:Date.now()},{headers:{'Cache-Control':'public, max-age=604800'}});
      ctx.waitUntil(cache.put(key,storage).catch(() => {}));
    }
    return send(rows,false);
  } catch {
    const rows = cached?.rows || backup[symbol+':'+frame];
    return rows?.length ? send(rows,true) : Response.json({error:'Chart source unavailable'},{status:502});
  }
}

mkdirSync(outputDir,{recursive:true});
writeFileSync(join(outputDir,'index.js'), [
  'const html=' + JSON.stringify(html) + ';',
  'const compressed=' + JSON.stringify(compressed) + ';',
  'const backup=' + JSON.stringify(backup) + ';',
  candles.toString(), primaryRows.toString(), alternateDays.toString(),
  'export default {fetch:' + handler.toString() + '};'
].join('\n'));
