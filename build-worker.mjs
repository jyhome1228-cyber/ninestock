import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const sourceDir = process.argv[2] || '.';
const outputDir = process.argv[3] || 'dist/server';
const homeBackup = JSON.parse(readFileSync(join(sourceDir,'market-data','home-backup.json'),'utf8'));
const newsBackup = JSON.parse(readFileSync(join(sourceDir,'market-data','news-backup.json'),'utf8'));
const backup = JSON.parse(readFileSync(join(sourceDir,'market-data','krx-backup.json'),'utf8'));
const krxSeed = Object.fromEntries(Object.entries(backup).map(([key,rows])=>[
  key,key.endsWith(':day')?rows.slice(-5):rows
]));
const seed = JSON.stringify({calendar:homeBackup.calendar,overview:homeBackup.overview,krx:krxSeed}).replace(/</g,'\\u003c');
const html = readFileSync(join(sourceDir,'index.html'),'utf8')
  .replace('<script id="marketHomeSeed" type="application/json">{}</script>','<script id="marketHomeSeed" type="application/json">'+seed+'</script>');
const compressed = Object.fromEntries(['kr','us'].map(region => [
  '/market-data/' + region + '.json.gz',
  readFileSync(join(sourceDir,'market-data',region + '.json.gz')).toString('base64')
]));

function candles(rows,frame) {
  const stampPattern = frame === 'minute' ? /^\d{12}$/ : /^\d{8}$/;
  const matching = rows.filter(row => stampPattern.test(row[0]) && Number.isFinite(row[4]) && row[4] > 0);
  const clean = [...new Map(matching.map(row => [row[0],row])).values()]
    .sort((a,b) => a[0].localeCompare(b[0]));
  if (!clean.length) throw new Error('Missing chart data');
  if (frame === 'day') return clean;
  const dates = [...new Set(clean.map(row => row[0].slice(0,8)))].slice(-2);
  return clean.filter(row => dates.includes(row[0].slice(0,8)));
}

async function primaryRows(symbol,frame) {
  const url = new URL('https://fchart.stock.naver.com/sise.nhn');
  url.search = new URLSearchParams({symbol,timeframe:frame,count:frame==='minute'?'1800':'280',requestType:'0'});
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
    const snapshot = homeBackup.equities[venue+':'+symbol+':'+period];
    return snapshot ? Response.json({...snapshot,stale:true},{headers:{'Cache-Control':'no-store'}})
      : Response.json({error:'Foreign chart unavailable'},{status:502});
  }
}

async function upcomingEarnings(now) {
  const groups = {
    korea:{
      region:'KR',floor:1e12,zone:'Asia/Seoul',
      names:{'005930':'삼성전자','000660':'SK하이닉스','005380':'현대차','000270':'기아','373220':'LG에너지솔루션','207940':'삼성바이오로직스','035420':'NAVER','035720':'카카오','068270':'셀트리온','005490':'POSCO홀딩스','006400':'삼성SDI','051910':'LG화학','105560':'KB금융','055550':'신한지주','012330':'현대모비스','009150':'삼성전기','329180':'HD현대중공업','042660':'한화오션','012450':'한화에어로스페이스','034020':'두산에너빌리티','028260':'삼성물산','259960':'크래프톤','036570':'엔씨소프트','323410':'카카오뱅크','066570':'LG전자','017670':'SK텔레콤','030200':'KT','051900':'LG생활건강','090430':'아모레퍼시픽','010130':'고려아연','402340':'SK스퀘어','015760':'한국전력'}
    },
    america:{
      region:'US',floor:5e9,zone:'America/New_York',
      names:{'NASDAQ:NVDA':'엔비디아','NASDAQ:AAPL':'애플','NASDAQ:MSFT':'마이크로소프트','NASDAQ:GOOGL':'알파벳','NASDAQ:AMZN':'아마존','NASDAQ:META':'메타','NASDAQ:TSLA':'테슬라','NASDAQ:AVGO':'브로드컴','NASDAQ:AMD':'AMD','NASDAQ:MU':'마이크론','NYSE:ORCL':'오라클','NYSE:NKE':'나이키','NYSE:JPM':'JP모건','NYSE:GS':'골드만삭스','NYSE:V':'비자','NYSE:MA':'마스터카드','NYSE:WMT':'월마트','NASDAQ:COST':'코스트코','NASDAQ:NFLX':'넷플릭스','NYSE:DIS':'디즈니','NYSE:LLY':'일라이 릴리','NYSE:UNH':'유나이티드헬스','NASDAQ:PLTR':'팔란티어','NYSE:CRM':'세일즈포스','NYSE:IBM':'IBM','NASDAQ:ADBE':'어도비','NASDAQ:AMAT':'어플라이드 머티어리얼즈','NASDAQ:QCOM':'퀄컴','NASDAQ:INTC':'인텔','NYSE:FDX':'페덱스','NYSE:ACN':'액센츄어','NYSE:CAT':'캐터필러','NYSE:GE':'GE 에어로스페이스','NYSE:KO':'코카콜라','NASDAQ:PEP':'펩시코','NYSE:UBER':'우버','NASDAQ:COIN':'코인베이스'}
    }
  };
  const day=86400000;
  const start=Math.floor((now-2*day)/1000), end=Math.floor((now+23*day)/1000);
  const search=async (market,payload)=>{
    const response=await fetch('https://scanner.tradingview.com/'+market+'/scan',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(8000)
    });
    if (!response.ok) throw new Error('Earnings calendar unavailable');
    const data=await response.json();
    if (!Array.isArray(data.data)) throw new Error('Invalid earnings data');
    return data.data;
  };
  return Promise.all(Object.entries(groups).map(async ([market,group])=>{
    const columns=['name','description','market_cap_basic','earnings_release_next_date'];
    const tickers=Object.keys(group.names).map(ticker=>market==='korea'?'KRX:'+ticker:ticker);
    const soon=[
      {left:'earnings_release_next_date',operation:'in_range',right:[start,end]},
      {left:'market_cap_basic',operation:'greater',right:group.floor},
      {left:'type',operation:'equal',right:'stock'}
    ];
    const results=await Promise.allSettled([
      search(market,{symbols:{tickers,query:{types:[]}},columns,range:[0,tickers.length]}),
      search(market,{filter:soon,columns,sort:{sortBy:'market_cap_basic',sortOrder:'desc'},range:[0,35]})
    ]);
    const timeFormat=new Intl.DateTimeFormat('sv-SE',{timeZone:group.zone,year:'numeric',month:'2-digit',day:'2-digit'});
    const records=new Map();
    for (const result of results) {
      if (result.status!=='fulfilled') continue;
      for (const row of result.value) {
        const id=row.s;
        if (!/^[A-Z0-9_.:-]+$/.test(id || '') || !Array.isArray(row.d)) continue;
        const [ticker,description,cap,stamp]=row.d;
        if (!Number.isFinite(stamp) || stamp*1000<now-2*day || stamp*1000>now+122*day) continue;
        const name=group.names[market==='korea'?ticker:id];
        if (!name && /\bPfd\b|Depositary|Warrant|Acquisition/i.test(description||'')) continue;
        const date=timeFormat.format(stamp*1000);
        const time=Date.parse(date+'T12:00:00+09:00');
        if (!Number.isFinite(time)) continue;
        records.set(id,{
          time,kind:'실적',title:(name || description || ticker)+' 실적 예정',detail:'시장 캘린더에 표시된 현지 예정일이에요. 회사 공지에서 확정 일정과 발표 시각을 확인할 수 있어요.',
          source:'TradingView 일정',link:'https://www.tradingview.com/symbols/'+encodeURIComponent(id.replace(':','-'))+'/',
          priority:name ? 3 : 2,symbol:id,ticker,market:group.region,dateOnly:true,marketCap:Number(cap)||0
        });
      }
    }
    const unique = [...records.values()].filter(event => {
      const underlying = event.symbol.replace(/\.[A-Z]$/,'');
      const main = records.get(underlying);
      return !main || main === event || main.time !== event.time;
    });
    return {id:group.region==='KR'?'earnings-kr':'earnings-us',status:results.every(x=>x.status==='fulfilled')?'current':results.some(x=>x.status==='fulfilled')?'partial':'unavailable',rows:unique};
  }));
}

async function marketCalendar() {
  const date = Date.now();
  const earningsTask = upcomingEarnings(date);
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
  const companySymbols = ['NYSE:NKE','NASDAQ:MU','NYSE:ORCL'];
  const companies = [
    ['2026-12-18T06:15:00+09:00','나이키 실적 발표','분기 매출과 이익률, 다음 분기 전망을 확인할 수 있어요.','나이키 IR','https://investors.nike.com/news-events/press-releases/detail/580/nike-inc-announces-second-quarter-fiscal-2027-earnings-and-conference-call'],
    ['2026-12-18T06:30:00+09:00','마이크론 실적 설명회','현지 12월 17일 열리는 기업 실적 설명회 일정이에요. 메모리 사업과 다음 분기 전망을 확인할 수 있어요.','마이크론 IR','https://investors.micron.com/news/press-release/2026/Micron-Technology-to-Report-Fiscal-First-Quarter-Results-on-December-17-2026/'],
    ['2026-12-15T07:00:00+09:00','오라클 실적 설명회','미국 현지 12월 14일 장 마감 후 실적을 발표하고, 한국시간 15일 오전에 설명회를 열어요.','오라클 IR','https://investor.oracle.com/events-and-presentations/event-details/2026/Q2-FY27-Earnings/default.aspx']
  ];
  for (const [index,[time,...entry]] of companies.entries()) {
    const utc=Date.parse(time);
    add(utc,'실적',...entry,5);
    const official=rows.get(entry[0]+'|'+utc);
    if (official) Object.assign(official,{symbol:companySymbols[index],ticker:companySymbols[index].split(':')[1],market:'US',confirmed:true});
  }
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
  const marketFeeds = await earningsTask;
  const confirmed = [...rows.values()].filter(row=>row.kind==='실적');
  const marketSchedules = marketFeeds.flatMap(feed=>feed.rows).filter(event=>
    !confirmed.some(known=>known.symbol===event.symbol && Math.abs(known.time-event.time)<3*day));
  const earnings = [...confirmed,...marketSchedules].sort((a,b)=>a.time-b.time || b.priority-a.priority || (b.marketCap||0)-(a.marketCap||0));
  for (const entry of marketSchedules) if (entry.time>=lower && entry.time<upper) rows.set(entry.symbol+'|'+entry.time,entry);
  const sorted = [...rows.values()].sort((a,b)=>a.time-b.time || b.priority-a.priority);
  const allFeeds=[...feeds,...marketFeeds.map(({id,status})=>({id,status}))];
  return Response.json({events:sorted,earnings,feeds:allFeeds,updatedAt:date},{
    headers:{'Cache-Control':allFeeds.every(feed=>feed.status==='current')?'public, max-age=300, s-maxage=900':'public, max-age=90'}
  });
}

async function marketOverview() {
  const symbols = [
    ['kospi','domestic','KOSPI'],
    ['sp500','foreign','.INX'],
    ['nasdaq','foreign','.NDX']
  ];
  const parts = await Promise.all(symbols.map(async ([key,market,code])=>{
    try {
      const source='https://api.stock.naver.com/chart/'+market+'/index/'+code+'?periodType=dayCandle';
      const response=await fetch(source,{signal:AbortSignal.timeout(8000),cf:{cacheEverything:true,cacheTtl:180}});
      if (!response.ok) throw new Error('Index unavailable');
      const data=await response.json();
      const series=data.priceInfos.map(row=>[row.localDate,Number(row.closePrice)]).filter(row=>/^\d{8}$/.test(row[0])&&row[1]>0).slice(-16);
      return [key,{series:series.length>1?series:homeBackup.overview[key],stale:series.length<2}];
    } catch {
      return [key,{series:homeBackup.overview[key],stale:true}];
    }
  }));
  const any = parts.some(([,entry])=>entry.series?.length);
  return Response.json({indices:Object.fromEntries(parts)},{status:any?200:502,headers:{'Cache-Control':'public, max-age=120'}});
}

async function cachedMarket(requestUrl,storagePath,producer,freshFor,ctx,usable=()=>true) {
  const edge=globalThis.caches?.default;
  const key=new Request(new URL(storagePath,requestUrl));
  const cached=await edge?.match(key).catch(()=>null);
  const saved=await cached?.json().catch(()=>null);
  if (saved && Date.now()-saved.time<freshFor) {
    return Response.json(saved.data,{headers:{'Cache-Control':'public, max-age=45'}});
  }
  try {
    const response=await producer();
    if (!response.ok) throw Error('Market source unavailable');
    const data=await response.json();
    if (!usable(data) && saved) {
      return Response.json({...saved.data,stale:true},{headers:{'Cache-Control':'no-store'}});
    }
    if (edge && ctx && usable(data) && !data.stale) {
      const storage=Response.json({time:Date.now(),data},{headers:{'Cache-Control':'public, max-age=172800'}});
      ctx.waitUntil(edge.put(key,storage).catch(()=>{}));
    }
    return Response.json(data,{headers:{'Cache-Control':data.stale?'no-store':'public, max-age=60'}});
  } catch {
    if (saved) return Response.json({...saved.data,stale:true},{headers:{'Cache-Control':'no-store'}});
    return Response.json({error:'Market source unavailable'},{status:502});
  }
}

const newsSources = [
  {name:'한국은행',region:'kr',type:'agency',host:'www.bok.or.kr',feed:'https://www.bok.or.kr/portal/bbs/B0000552/news.rss?menuNo=200690'},
  {name:'일본은행',region:'global',type:'agency',host:'www.boj.or.jp',feed:'https://www.boj.or.jp/en/rss/whatsnew.xml'},
  {name:'국제결제은행',region:'global',type:'agency',host:'www.bis.org',feed:'https://www.bis.org/doclist/all_pressrels.rss'},
  {name:'미국 에너지정보청',region:'global',type:'agency',host:'www.eia.gov',feed:'https://www.eia.gov/rss/todayinenergy.xml'},
  {name:'Apple 뉴스룸',region:'global',type:'company',host:'www.apple.com',feed:'https://www.apple.com/newsroom/rss-feed.rss'},
  {name:'삼성전자 뉴스룸',region:'kr',type:'company',host:'news.samsung.com',feed:'https://news.samsung.com/kr/feed'},
  {name:'SK하이닉스 뉴스룸',region:'kr',type:'company',host:'news.skhynix.co.kr',feed:'https://news.skhynix.co.kr/feed/'},
  {name:'미국 연방준비제도',region:'global',type:'agency',host:'www.federalreserve.gov',feed:'https://www.federalreserve.gov/feeds/press_all.xml'},
  {name:'미국 경제분석국',region:'global',type:'agency',host:'www.bea.gov',feed:'https://www.bea.gov/rss/rss.xml'},
  {name:'미국 노동통계국',region:'global',type:'agency',host:'www.bls.gov',feed:'https://www.bls.gov/feed/bls_latest.rss'},
  {name:'미국 증권거래위원회',region:'global',type:'agency',host:'www.sec.gov',feed:'https://www.sec.gov/news/pressreleases.rss'},
  {name:'유럽중앙은행',region:'global',type:'agency',host:'www.ecb.europa.eu',feed:'https://www.ecb.europa.eu/rss/press.html'}
];

function marketNewsTopic(title,source) {
  if (source.name==='미국 에너지정보청') return 'energy';
  if (/금리|통화정책|외환|환율|금융통화위원|fomc|interest rate|monetary (policy|control)|exchange rate|foreign exchange/i.test(title)) return 'rates';
  if (['미국 경제분석국','미국 노동통계국'].includes(source.name)
    || /경제통계|물가지수|소비자물가|생산자물가|수출입물가|고용동향|경제성장|국민소득|gdp|inflation|price index|unemployment|payrolls|personal income|consumer spending|retail sales/i.test(title)) return 'data';
  if (source.type==='company') return 'company';
  if (['미국 증권거래위원회','국제결제은행'].includes(source.name)
    || /금융규제|시행령|감독규정|자본시장|rulemaking|regulat|enforcement|prudential|capital framework/i.test(title)) return 'policy';
  return 'other';
}

function parseMarketNews(xml,source,now=Date.now()) {
  if (!/<(?:rss|rdf:RDF|feed)\b/i.test(xml)) throw Error('Unexpected feed');
  const entities={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' ',middot:'·',ndash:'–',mdash:'—',rsquo:'’',lsquo:'‘',rdquo:'”',ldquo:'“'};
  const decode=value=>value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1')
    .replace(/&(#x[\da-f]+|#\d+|\w+);/gi,(match,entity)=>{
      if (entity[0]!=='#') return Object.hasOwn(entities,entity.toLowerCase())?entities[entity.toLowerCase()]:match;
      const code=entity[1].toLowerCase()==='x'?parseInt(entity.slice(2),16):Number(entity.slice(1));
      return code>0&&code<=0x10ffff?String.fromCodePoint(code):'';
    }).trim();
  const field=(item,tag)=>decode(item.match(new RegExp('<'+tag+'(?:\\s[^>]*)?>([\\s\\S]*?)<\\/'+tag+'\\s*>','i'))?.[1]||'');
  const articles=[];
  for (const [,tag,item] of xml.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    const time=Date.parse(field(item,'pubDate')||field(item,'dc:date')||field(item,'published')||field(item,'updated'));
    const title=decode(field(item,'title')).replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim();
    if (!title || !Number.isFinite(time) || time>now+300000 || now-time>30*86400000) continue;
    const raw=tag.toLowerCase()==='entry'
      ? decode(item.match(/<link\b[^>]*\bhref=["']([^"']+)["']/i)?.[1]||'')
      : field(item,'link');
    if (!raw) continue;
    try {
      const link=new URL(raw,source.feed);
      if (!['http:','https:'].includes(link.protocol) || link.hostname!==source.host || link.username || link.password) continue;
      link.protocol='https:';
      link.hash='';
      for (const key of [...link.searchParams.keys()]) if (/^utm_/i.test(key)) link.searchParams.delete(key);
      articles.push({title:title.slice(0,240),url:link.href,time,source:source.name,region:source.region,type:source.type,topic:marketNewsTopic(title,source)});
    } catch {}
  }
  return articles.sort((a,b)=>b.time-a.time).slice(0,12);
}

function uniqueMarketNews(articles) {
  const links=new Set(),headlines=new Set();
  return articles.sort((a,b)=>b.time-a.time).filter(article=>{
    const headline=article.source+'|'+article.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,'');
    if (links.has(article.url)||headlines.has(headline)) return false;
    links.add(article.url);
    headlines.add(headline);
    return true;
  }).slice(0,105);
}

async function marketNews() {
  const checkedAt=Date.now();
  const feeds=await Promise.allSettled(newsSources.map(async source=>{
    const request=await fetch(source.feed,{signal:AbortSignal.timeout(7500),headers:{Accept:'application/rss+xml, application/atom+xml, application/xml, text/xml, */*'}});
    if (!request.ok) throw Error('Feed unavailable');
    return parseMarketNews(await request.text(),source,checkedAt);
  }));
  const connected=feeds.filter(feed=>feed.status==='fulfilled');
  if (!connected.length) return Response.json({...newsBackup,stale:true,total:newsSources.length});
  const failedSources=new Set(feeds.flatMap((feed,index)=>feed.status==='rejected'?[newsSources[index].name]:[]));
  const saved=newsBackup.articles.filter(article=>failedSources.has(article.source)&&checkedAt-article.time<=30*86400000);
  const articles=uniqueMarketNews([...connected.flatMap(feed=>feed.value),...saved]);
  return Response.json({articles,checkedAt,connected:connected.length,total:newsSources.length});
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
  if (url.pathname === '/api/market-calendar') {
    return cachedMarket(url,'/internal-cache/calendar',marketCalendar,600000,ctx,
      data=>data.feeds?.some(feed=>feed.status==='current'));
  }
  if (url.pathname === '/api/market-news') {
    return cachedMarket(url,'/internal-cache/market-news-v3',marketNews,180000,ctx,data=>data.articles?.length>0 && !data.stale);
  }
  if (url.pathname === '/api/market-overview') {
    return cachedMarket(url,'/internal-cache/overview',marketOverview,180000,ctx,
      data=>Object.values(data.indices||{}).some(entry=>!entry.stale));
  }
  if (url.pathname === '/api/us-chart') {
    const params=new URLSearchParams(['venue','symbol','range'].map(field=>[field,url.searchParams.get(field)||'']));
    if (!/^[A-Z0-9][A-Z0-9.-]{0,11}$/.test(params.get('symbol'))
      || !['NASDAQ','NYSE','AMEX','BATS','IEX','NYSEARCA','CBOE'].includes(params.get('venue'))
      || !['1D','5D','1M','3M','12M'].includes(params.get('range'))) return foreignChart(url);
    return cachedMarket(url,'/internal-cache/us?'+params,()=>foreignChart(url),60000,ctx);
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
    const snapshot=backup[symbol+':'+frame];
    const rows=(cached?.rows?.at(-1)?.[0]||'')>=(snapshot?.at(-1)?.[0]||'')?cached?.rows:snapshot;
    return rows?.length ? send(rows,true) : Response.json({error:'Chart source unavailable'},{status:502});
  }
}

async function serveMarketSite(request,env,ctx) {
  const response=await handler(request,env,ctx);
  const path=new URL(request.url).pathname;
  if (!['/api/market-overview','/api/krx-chart','/api/us-chart','/api/market-news'].includes(path)) return response;
  const headers=new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin','*');
  return new Response(response.body,{status:response.status,headers});
}

mkdirSync(outputDir,{recursive:true});
writeFileSync(join(outputDir,'index.js'), [
  'const html=' + JSON.stringify(html) + ';',
  'const compressed=' + JSON.stringify(compressed) + ';',
  'const backup=' + JSON.stringify(backup) + ';',
  'const homeBackup=' + JSON.stringify(homeBackup) + ';',
  candles.toString(), primaryRows.toString(), alternateDays.toString(), foreignChart.toString(), upcomingEarnings.toString(), marketCalendar.toString(), marketOverview.toString(), cachedMarket.toString(),
  'const newsSources=' + JSON.stringify(newsSources) + ';',
  'const newsBackup=' + JSON.stringify(newsBackup) + ';',
  marketNewsTopic.toString(), parseMarketNews.toString(), uniqueMarketNews.toString(), marketNews.toString(),
  handler.toString(), serveMarketSite.toString(),
  'export default {fetch:serveMarketSite};'
].join('\n'));
