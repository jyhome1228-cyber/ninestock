import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const sourceDir = process.argv[2] || '.';
const outputDir = process.argv[3] || 'dist/server';
const html = readFileSync(join(sourceDir, 'index.html'), 'utf8');
const compressed = Object.fromEntries(['kr','us'].map(region => [
  '/market-data/' + region + '.json.gz',
  readFileSync(join(sourceDir,'market-data',region + '.json.gz')).toString('base64')
]));

async function handler(request) {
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
  const timeframe = url.searchParams.get('frame');
  if (!symbol || !/^[0-9A-Z]{6}$/.test(symbol) || !['day','minute'].includes(timeframe)) {
    return Response.json({error:'Invalid chart parameters'},{status:400});
  }
  const upstream = new URL('https://fchart.stock.naver.com/sise.nhn');
  upstream.search = new URLSearchParams({symbol,timeframe,count:'280',requestType:'0'});
  try {
    const response = await fetch(upstream,{signal:AbortSignal.timeout(7000),cf:{cacheEverything:true,cacheTtl:60}});
    if (!response.ok) throw new Error('Quote endpoint unavailable');
    const xml = await response.text();
    const rows = [];
    for (const match of xml.matchAll(/<item\s+data="([0-9|.null-]+)"\s*\/?\s*>/g)) {
      const [stamp,open,high,low,close,volume] = match[1].split('|');
      const price = Number(close);
      if (!/^\d{8}(\d{4})?$/.test(stamp) || !Number.isFinite(price) || price <= 0) continue;
      rows.push([stamp,Number(open)||price,Number(high)||price,Number(low)||price,price,Number(volume)||0]);
    }
    if (!rows.length) return Response.json({error:'No chart data'},{status:404});
    const latestDay = rows.at(-1)[0].slice(0,8);
    const selected = timeframe === 'minute' ? rows.filter(row => row[0].startsWith(latestDay)) : rows;
    return Response.json({rows:selected,source:'NAVER Pay 증권'},{
      headers:{'Cache-Control':'public, max-age=45, s-maxage=60'}
    });
  } catch {
    return Response.json({error:'Chart source unavailable'},{status:502});
  }
}

mkdirSync(outputDir,{recursive:true});
writeFileSync(join(outputDir,'index.js'),
  'const html=' + JSON.stringify(html) + ';\nconst compressed=' + JSON.stringify(compressed)
  + ';\nexport default {fetch:' + handler.toString() + '};\n');
