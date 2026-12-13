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

async function foreignChart(url) {
  const symbol = url.searchParams.get('symbol') || '';
  const venue = url.searchParams.get('venue') || '';
  const range = url.searchParams.get('range') || '';
  if (!/^[A-Z0-9][A-Z0-9.-]{0,11}$/.test(symbol)
      || !['NASDAQ','NYSE','AMEX','BATS','IEX','NYSEARCA','CBOE'].includes(venue)
      || !['1D','5D','1M','3M','12M'].includes(range)) {
    return Response.json({error:'Invalid chart parameters'},{status:400});
  }
  const period = range === '1D' ? 'day' : range === '12M' ? 'year' : 'dayCandle';
  const primaryCode = (venue === 'NASDAQ' ? symbol+'.O' : venue === 'NYSE' ? symbol : symbol+'.K');
  const marketParts = new Intl.DateTimeFormat('en-CA',{
    timeZone:'Asia/Seoul',year:'numeric',month:'2-digit',day:'2-digit',
    hour:'2-digit',minute:'2-digit',hourCycle:'h23'
  });
  const offsetFmt = new Intl.DateTimeFormat('en',{timeZone:'America/New_York',timeZoneName:'shortOffset'});
  const seoulStamp = input => {
    const date = input.slice(0,4)+'-'+input.slice(4,6)+'-'+input.slice(6,8);
    const base = Date.parse(date+'T'+input.slice(8,10)+':'+input.slice(10,12)+':00Z');
    const zone = offsetFmt.formatToParts(base).find(part => part.type === 'timeZoneName')?.value;
    const offset = Number(zone?.replace('GMT','')) || -5;
    return marketParts.formatToParts(base-offset*3600000).filter(part => part.type !== 'literal').map(part => part.value).join('');
  };
  async function read(code,type) {
    const upstream = new URL('https://api.stock.naver.com/chart/foreign/item/' + encodeURIComponent(code));
    upstream.searchParams.set('periodType',type);
    const response = await fetch(upstream,{signal:AbortSignal.timeout(6500),cf:{cacheEverything:true,cacheTtl:45}});
    if (!response.ok) throw new Error('Foreign chart source unavailable');
    const data = await response.json();
    if (!data.priceInfos?.length) throw new Error('Missing foreign chart');
    return data;
  }
  try {
    let data;
    try { data = await read(primaryCode,period); }
    catch { data = await read(primaryCode === symbol ? symbol+'.N' : symbol,period); }
    const rows = data.priceInfos.map(info => {
      const price = Number(info.currentPrice ?? info.closePrice);
      const time = info.localDateTime ? seoulStamp(info.localDateTime) : info.localDate;
      return [time,Number(info.openPrice)||price,Number(info.highPrice)||price,Number(info.lowPrice)||price,price,Number(info.accumulatedTradingVolume)||0];
    }).filter(row => /^\d{8}(\d{4})?$/.test(row[0]) && row[4] > 0);
    if (rows.length < 2) throw new Error('Missing prices');
    const latest = rows.at(-1);
    const previous = rows.at(-2);
    const summary = period === 'day'
      ? {price:latest[4],prev:Number(data.lastClosePrice),high:Math.max(...rows.map(row=>row[4])),low:Math.min(...rows.map(row=>row[4])),stamp:latest[0]}
      : period === 'dayCandle'
        ? {price:latest[4],prev:previous[4],high:latest[2],low:latest[3],stamp:latest[0]} : null;
    return Response.json({rows,summary},{headers:{'Cache-Control':'public, max-age=35, s-maxage=45'}});
  } catch {
    return Response.json({error:'Foreign chart unavailable'},{status:502});
  }
}

async function marketCalendar() {
  const date = Date.now();
  const day = 86400000;
  const kstDay = Math.floor((date+9*3600000)/day)*day-9*3600000;
  const lower = kstDay-7*day, upper = kstDay+22*day;
  const year = new Date(kstDay+9*3600000).getUTCFullYear();
  const bls = 'https://www.bls.gov/schedule/news_release/bls.ics';
  const bea = 'https://www.bea.gov/news/schedule/ics/online-calendar-subscription.ics';
  const bok = 'https://www.bok.or.kr/portal/stats/statsPublictSchdul/listCldr.do?menuNo=200775&year='+year;
  const eastern = new Intl.DateTimeFormat('en',{timeZone:'America/New_York',timeZoneName:'shortOffset'});
  const major = [
    [/Producer Price Index/i,'미국 생산자물가지수 (PPI)','기업이 받는 판매가격이 어떻게 변했는지 확인해요.',5],
    [/Consumer Price Index/i,'미국 소비자물가지수 (CPI)','소비자가 지불하는 물가의 변화를 보여줘요.',5],
    [/^Employment Situation/i,'미국 고용보고서','신규 고용과 실업률을 함께 볼 수 있어요.',5],
    [/Job Openings/i,'미국 구인·이직 보고서','기업의 구인과 채용 흐름을 확인해요.',3],
    [/Import and Export Price|Export and Import Price/i,'미국 수출입물가지수','수입·수출 가격이 전월보다 어떻게 움직였는지 보여줘요.',2],
    [/Employer Costs|Employment Cost Index/i,'미국 고용비용','기업의 임금과 복리후생 비용을 확인해요.',2],
    [/Personal Income and Outlays/i,'미국 개인소득·소비지출 (PCE)','소비 흐름과 개인소비지출 물가지수가 함께 나와요.',5],
    [/Gross Domestic Product|^GDP/i,'미국 국내총생산 (GDP)','미국 경제의 성장 속도를 보여줘요.',4],
    [/International Transactions and Investment Position/i,'미국 국제거래 및 투자 현황','미국과 해외 간 거래·투자 흐름을 보여줘요.',2]
  ];
  const labels = {bls:'미국 노동통계국',bea:'미국 경제분석국',bok:'한국은행'};
  const sourceUrls = {bls:'https://www.bls.gov/schedule/',bea:'https://www.bea.gov/news/schedule/',bok};
  const rows = new Map();
  function add(time,kind,title,detail,source,link,priority=1) {
    if (time >= lower && time < upper) rows.set(title+'|'+time,{time,kind,title,detail,source,link,priority});
  }
  function calendarTime(match) {
    const [,y,m,d,h,min,sec,z] = match;
    const utc = Date.UTC(+y,+m-1,+d,+h,+min,+sec);
    if (z) return utc;
    const zone = eastern.formatToParts(utc).find(part => part.type==='timeZoneName')?.value;
    return utc - Number(zone?.replace('GMT','') || '0')*3600000;
  }
  function readIcs(payload,key) {
    const text = payload.replace(/\r?\n[ \t]/g,'');
    if (!text.includes('BEGIN:VCALENDAR')) throw new Error('Invalid calendar');
    for (const event of text.split('BEGIN:VEVENT').slice(1)) {
      const start = event.match(/^DTSTART[^:\r\n]*:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)/m);
      const summary = event.match(/^SUMMARY:(.+)/m)?.[1] || '';
      const name = major.find(item=>item[0].test(summary));
      if (start && name) add(calendarTime(start),'경제지표',name[1],name[2],labels[key],sourceUrls[key],name[3]);
    }
  }
  function readBok(html) {
    let parsed = 0;
    for (const row of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)]
        .map(cell => cell[1].replace(/<[^>]*>/g,' ').replace(/&nbsp;/g,' ').replace(/\s+/g,' ').trim());
      const [date,time,title] = cells;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date||'') || !/^\d{1,2}:\d{2}$/.test(time||'') || !title) continue;
      const when = Date.parse(date+'T'+time.padStart(5,'0')+':00+09:00');
      parsed++;
      const important = /수출입물가|생산자물가|소비자동향|통화정책|국민소득|경제전망/i.test(title);
      add(when,'경제지표',title,'한국은행의 통계 공표 일정이에요.',labels.bok,bok,important?4:1);
    }
    if (!parsed) throw new Error('Missing publication schedule');
  }
  const companies = [
    ['2026-12-18T06:15:00+09:00','나이키 실적 발표','분기 매출과 이익률, 다음 분기 전망을 확인할 수 있어요.','나이키 IR','https://investors.nike.com/news-events/press-releases/detail/580/nike-inc-announces-second-quarter-fiscal-2027-earnings-and-conference-call'],
    ['2026-12-18T06:30:00+09:00','마이크론 실적 설명회','현지 12월 17일 열리는 기업 실적 설명회 일정이에요. 메모리 사업과 다음 분기 전망을 확인할 수 있어요.','마이크론 IR','https://investors.micron.com/news/press-release/2026/Micron-Technology-to-Report-Fiscal-First-Quarter-Results-on-December-17-2026/']
  ];
  for (const [time,...entry] of companies) add(Date.parse(time),'실적',...entry,5);
  add(Date.parse('2026-12-16T22:30:00+09:00'),'경제지표','미국 소매판매','미국 소비 지출이 얼마나 늘거나 줄었는지 볼 수 있어요.','미국 인구조사국','https://www.census.gov/retail/release_schedule.html',5);
  const providers = [
    ['bls',bls,raw=>readIcs(raw,'bls')],['bea',bea,raw=>readIcs(raw,'bea')],['bok',bok,readBok]
  ];
  const feeds = await Promise.all(providers.map(async ([id,url,parse])=> {
    try {
      const response = await fetch(url,{signal:AbortSignal.timeout(9000),cf:{cacheEverything:true,cacheTtl:1800}});
      if (!response.ok) throw new Error('Calendar provider failure');
      parse(await response.text());
      return {id,status:'current'};
    } catch {
      return {id,status:'unavailable'};
    }
  }));
  const fallback = [
    ['bls','2026-12-15T22:30:00+09:00',0],['bls','2026-12-17T22:30:00+09:00',4],
    ['bea','2026-12-18T22:30:00+09:00',8],['bea','2026-12-23T22:30:00+09:00',6],['bea','2026-12-23T22:30:00+09:00',7]
  ];
  for (const [id,time,index] of fallback) {
    if (feeds.some(feed => feed.id===id && feed.status==='current')) continue;
    const [,title,detail,priority] = major[index];
    add(Date.parse(time),'경제지표',title,detail,labels[id],sourceUrls[id],priority);
  }
  if (feeds.some(feed => feed.id==='bok' && feed.status==='unavailable')) {
    add(Date.parse('2026-12-15T06:00:00+09:00'),'경제지표','2026년 11월 수출입물가지수 및 무역지수(잠정)','수입·수출 가격의 변화를 확인해요.',labels.bok,bok,4);
  }
  const sorted = [...rows.values()].sort((a,b)=>a.time-b.time || b.priority-a.priority);
  return Response.json({events:sorted,feeds,updatedAt:date},{
    headers:{'Cache-Control':feeds.every(feed=>feed.status==='current')?'public, max-age=180, s-maxage=300':'public, max-age=60'}
  });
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
  if (url.pathname === '/api/market-calendar') return marketCalendar();
  if (url.pathname === '/api/us-chart') return foreignChart(url);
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
  candles.toString(), primaryRows.toString(), alternateDays.toString(), foreignChart.toString(), marketCalendar.toString(),
  'export default {fetch:' + handler.toString() + '};'
].join('\n'));
