'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { zipSync, strToU8 } = require('fflate');

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const separator = line.indexOf('=');
    if (separator < 1) continue;
    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) {
      try {
        value = JSON.parse(value);
      } catch {
        throw new Error(`Invalid quoted value for ${key} in .env.`);
      }
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    }
    if (!Object.prototype.hasOwnProperty.call(process.env, key)) process.env[key] = value;
  }
}

const PROJECT_ROOT = path.join(__dirname, '..');
loadEnvFile(path.join(PROJECT_ROOT, '.env'));

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
function normalizeAppBasePath(value) {
  const candidate=String(value||'').trim();
  if(!candidate||candidate==='/')return '';
  if(!candidate.startsWith('/')||candidate.includes('//')||/[?#\\%]/.test(candidate))throw new Error('APP_BASE_PATH must be an absolute URL path without query, fragment, or encoded characters.');
  const segments=candidate.split('/').filter(Boolean);
  if(segments.some(segment=>segment==='.'||segment==='..'||!/^[A-Za-z0-9._~-]+$/.test(segment)))throw new Error('APP_BASE_PATH contains an invalid path segment.');
  return `/${segments.join('/')}`;
}
const APP_BASE_PATH=normalizeAppBasePath(process.env.APP_BASE_PATH);
const DATA_DIR = path.join(PROJECT_ROOT, 'data');
const BATCHING_DIR = path.join(PROJECT_ROOT, 'batching');
const DATA_FILE = path.join(DATA_DIR, 'Recovery.json');
const SHARES_FILE = path.join(DATA_DIR, 'share-links.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const BATCHING_FILE = path.join(BATCHING_DIR, 'batching.json');
const TRANSACTION_TYPES = new Set(['inbound','outbound']);
const BATCHING_ENTRY_TYPES = new Set(['concrete-in','concrete-out','cement-in']);
const CONCRETE_DENSITY_KG_PER_M3 = 2350;
const normalizeProductText = value => String(value ?? '')
  .normalize('NFKC')
  .replace(/[يى]/g, 'ی')
  .replace(/ك/g, 'ک')
  .replace(/[\u200c\u200f\u200e\ufeff]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();
const receiptProductName = receipt => receipt?.product ?? receipt?.productName ?? receipt?.goods ?? receipt?.commodity ?? '';
const receiptNetWeight = receipt => Number(receipt?.net ?? receipt?.netWeight ?? receipt?.net_weight ?? 0);
const isConcreteProduct = product => normalizeProductText(product).includes('بتن');
const normalizeReceipt = receipt => {
  if (!receipt || typeof receipt !== 'object') return receipt;
  const { direction, ...item } = receipt;
  return item;
};
const SESSION_TTL = 12 * 60 * 60 * 1000;
const sessions = new Map();
const loginAttempts = new Map();
if (process.env.NODE_ENV === 'production' && (!process.env.ADMIN_PASSWORD || !process.env.VIEWER_PASSWORD)) {
  throw new Error('Production deployment requires ADMIN_PASSWORD and VIEWER_PASSWORD environment variables.');
}
const DEFAULT_DATA = { version: '4.0', customers: ['شرکت نمونه', 'فولاد مبارکه'], products: ['سنگ آهن', 'قراضه', 'میلگرد'], vehicles: [], receipts: [], transactions: [], logo: '' };
const DEFAULT_BATCHING = { openingCementKg: 0, capacityCementKg: 0, grades: [], entries: [] };
app.disable('x-powered-by');
app.set('trust proxy', 1);
if(APP_BASE_PATH)app.use((req,res,next)=>{
  const requestPath=req.path;
  if(requestPath===APP_BASE_PATH){
    const suffix=req.url.slice(APP_BASE_PATH.length).replace(/^\/+/,'');
    return res.redirect(308,`${APP_BASE_PATH}/${suffix}`);
  }
  if(requestPath.startsWith(`${APP_BASE_PATH}/`)){
    req.url=req.url.slice(APP_BASE_PATH.length);
    return next();
  }
  next();
});
app.use(express.json({ limit: process.env.MAX_BODY_SIZE || '15mb' }));
function loadHtmlPage(filename){
  const source=fs.readFileSync(path.join(PROJECT_ROOT,filename),'utf8');
  const marker='<!-- APP_RUNTIME_CONFIG -->';
  if(!source.includes(marker))throw new Error(`${filename} is missing the app runtime configuration marker.`);
  const runtimeConfig=`<base href="${APP_BASE_PATH||''}/"><script>window.APP_BASE_PATH=${JSON.stringify(APP_BASE_PATH)};</script>`;
  return source.replace(marker,runtimeConfig);
}
const INDEX_HTML=loadHtmlPage('Index.html');
const SHARE_HTML=loadHtmlPage('share.html');
const BATCHING_HTML=loadHtmlPage('batching.html');
function ensureFiles(){ fs.mkdirSync(DATA_DIR,{recursive:true}); fs.mkdirSync(BATCHING_DIR,{recursive:true}); if(!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE,JSON.stringify(DEFAULT_DATA,null,2)); if(!fs.existsSync(SHARES_FILE)) fs.writeFileSync(SHARES_FILE,'[]'); if(!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE,'[]'); if(!fs.existsSync(BATCHING_FILE)) fs.writeFileSync(BATCHING_FILE,JSON.stringify(DEFAULT_BATCHING,null,2)); }
function readJson(file,fallback){ ensureFiles(); try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(e){console.error('Read error:',file,e.message);return fallback;} }
function readData(){ const d=readJson(DATA_FILE,DEFAULT_DATA); return {...DEFAULT_DATA,...d,customers:Array.isArray(d.customers)?d.customers:[],products:Array.isArray(d.products)?d.products:[],vehicles:Array.isArray(d.vehicles)?d.vehicles:[],receipts:Array.isArray(d.receipts)?d.receipts.map(normalizeReceipt):[],transactions:Array.isArray(d.transactions)?d.transactions:[],logo:typeof d.logo==='string'?d.logo:''}; }
function normalizeBatching(data){const source=data&&typeof data==='object'&&!Array.isArray(data)?data:DEFAULT_BATCHING;return {...DEFAULT_BATCHING,...source,grades:Array.isArray(source.grades)?source.grades:[],entries:Array.isArray(source.entries)?source.entries:[],openingCementKg:Number.isFinite(Number(source.openingCementKg))?Number(source.openingCementKg):0,capacityCementKg:Number.isFinite(Number(source.capacityCementKg))?Number(source.capacityCementKg):0};}
function readBatching(){return normalizeBatching(readJson(BATCHING_FILE,DEFAULT_BATCHING));}
function summarizeBatching(data){const byGrade={};let cementReceivedKg=0,cementConsumedKg=0,concreteInM3=0,concreteOutM3=0;for(const entry of data.entries){if(!entry||typeof entry!=='object')continue;if(entry.type==='cement-in')cementReceivedKg+=Number(entry.cementKg)||0;if(entry.type==='concrete-out')cementConsumedKg+=Number(entry.cementKg)||0;if(entry.type==='concrete-in')concreteInM3+=Number(entry.volumeM3)||0;if(entry.type==='concrete-out')concreteOutM3+=Number(entry.volumeM3)||0;if(entry.gradeId){const total=byGrade[entry.gradeId]||(byGrade[entry.gradeId]={gradeId:entry.gradeId,name:entry.gradeName||'',inM3:0,outM3:0});if(entry.type==='concrete-in')total.inM3+=Number(entry.volumeM3)||0;if(entry.type==='concrete-out')total.outM3+=Number(entry.volumeM3)||0;}}return {cementReceivedKg,cementConsumedKg,cementStockKg:data.openingCementKg+cementReceivedKg-cementConsumedKg,concreteInM3,concreteOutM3,byGrade:Object.values(byGrade)};}
let writeQueue=Promise.resolve();
function atomicWrite(file,data){ const task=writeQueue.then(async()=>{ensureFiles();const tmp=file+'.tmp';await fs.promises.writeFile(tmp,JSON.stringify(data,null,2),'utf8');await fs.promises.rename(tmp,file);});writeQueue=task.catch(e=>console.error('Write error:',e));return task; }
function atomicUpdate(file,fallback,mutator){const task=writeQueue.then(async()=>{ensureFiles();let current;try{current=JSON.parse(await fs.promises.readFile(file,'utf8'));}catch(_){current=fallback;}const next=await mutator(current);const tmp=file+'.tmp';await fs.promises.writeFile(tmp,JSON.stringify(next,null,2),'utf8');await fs.promises.rename(tmp,file);return next;});writeQueue=task.catch(e=>console.error('Update error:',e));return task;}
const sha=s=>crypto.createHash('sha256').update(String(s)).digest('hex');
const verifyPassword=(password,stored)=>new Promise(resolve=>{try{const [salt,key]=String(stored).split('$');if(!salt||!key)return resolve(false);crypto.scrypt(password,Buffer.from(salt,'hex'),64,(err,derived)=>resolve(!err&&crypto.timingSafeEqual(Buffer.from(key,'hex'),derived)));}catch(_){resolve(false);}});
const makePasswordHash=password=>new Promise((resolve,reject)=>{const salt=crypto.randomBytes(16);crypto.scrypt(password,salt,64,(err,key)=>err?reject(err):resolve(salt.toString('hex')+'$'+key.toString('hex')));});
function cookieOptions(){return {httpOnly:true,secure:process.env.NODE_ENV==='production',sameSite:'strict',path:'/',maxAge:SESSION_TTL};}
function sessionUser(req){const raw=parseCookies(req.headers.cookie||'').baskoul_session;if(!raw)return null;const item=sessions.get(raw);if(!item||item.expires<Date.now()){sessions.delete(raw);return null;}const persisted=readJson(USERS_FILE,[]);if(persisted.length){const account=persisted.find(u=>u.id===item.user.id);if(!account||account.active===false){sessions.delete(raw);return null;}}item.expires=Date.now()+SESSION_TTL;return item.user;}
function parseCookies(header){return Object.fromEntries(header.split(';').map(x=>x.trim()).filter(Boolean).map(x=>{const i=x.indexOf('=');return [x.slice(0,i),decodeURIComponent(x.slice(i+1))];}));}
function auth(req,res,next){const user=sessionUser(req);if(!user)return res.status(401).json({success:false,message:'برای ادامه وارد سامانه شوید.'});req.user=user;next();}
function admin(req,res,next){if(req.user?.role!=='admin')return res.status(403).json({success:false,message:'این عملیات فقط برای مدیر مجاز است.'});next();}
function allowRoles(...roles){return (req,res,next)=>roles.includes(req.user?.role)?next():res.status(403).json({success:false,message:'سطح دسترسی برای این عملیات کافی نیست.'});}
app.get('/api/health',(_req,res)=>res.json({ok:true,service:'baskoul',version:'4.0'}));
app.get('/api/session',(req,res)=>{const user=sessionUser(req);res.json(user?{authenticated:true,user}:{authenticated:false,user:null});});
app.post('/api/logout',(req,res)=>{const token=parseCookies(req.headers.cookie||'').baskoul_session;if(token)sessions.delete(token);res.clearCookie('baskoul_session',{httpOnly:true,secure:process.env.NODE_ENV==='production',sameSite:'strict',path:'/'});res.json({success:true});});
app.post('/api/login',async(req,res)=>{const ip=req.ip||req.socket.remoteAddress||'unknown';const now=Date.now();const attempt=loginAttempts.get(ip)||{count:0,resetAt:now+15*60*1000};if(now>attempt.resetAt){attempt.count=0;attempt.resetAt=now+15*60*1000;}if(attempt.count>=10)return res.status(429).json({success:false,message:'تعداد تلاش‌های ورود بیش از حد مجاز است. ۱۵ دقیقه بعد دوباره تلاش کنید.'});const {username,password}=req.body||{};if(typeof username!=='string'||typeof password!=='string')return res.status(400).json({success:false,message:'نام کاربری و رمز عبور را وارد کنید.'});let user=null;const users=readJson(USERS_FILE,[]);if(users.length){const found=users.find(u=>u.username===username&&u.active!==false);if(found&&await verifyPassword(password,found.passwordHash))user={id:found.id,username:found.username,role:found.role};}else{const adminUser=process.env.ADMIN_USERNAME||'admin',adminPass=process.env.ADMIN_PASSWORD||'ChangeMe_Admin_2026!';const viewerUser=process.env.VIEWER_USERNAME||'viewer',viewerPass=process.env.VIEWER_PASSWORD||'ChangeMe_Viewer_2026!';if(username===adminUser&&sha(password)===sha(adminPass))user={id:'env-admin',username,role:'admin'};else if(username===viewerUser&&sha(password)===sha(viewerPass))user={id:'env-viewer',username,role:'viewer'};}if(!user){attempt.count++;loginAttempts.set(ip,attempt);return res.status(401).json({success:false,message:'نام کاربری یا رمز عبور اشتباه است.'});}loginAttempts.delete(ip);const token=crypto.randomBytes(32).toString('hex');sessions.set(token,{user,expires:Date.now()+SESSION_TTL});res.cookie('baskoul_session',token,cookieOptions());res.json({success:true,user});});
app.get('/api/get-recovery',auth,allowRoles('admin','viewer'),(req,res)=>{res.set('Cache-Control','no-store');res.json(readData());});
app.post('/api/save-recovery',auth,admin,async(req,res)=>{const b=req.body;if(!b||typeof b!=='object'||Array.isArray(b)||!Array.isArray(b.customers)||!Array.isArray(b.products)||!Array.isArray(b.vehicles)||!Array.isArray(b.receipts)||typeof b.logo!=='string')return res.status(400).json({success:false,message:'ساختار اطلاعات ناقص یا نامعتبر است.'});const clean={version:'4.0',lastUpdated:new Date().toISOString(),customers:b.customers,products:b.products,vehicles:b.vehicles,receipts:b.receipts.map(normalizeReceipt),transactions:Array.isArray(b.transactions)?b.transactions:readData().transactions,logo:b.logo};try{await atomicWrite(DATA_FILE,clean);res.json({success:true,message:'اطلاعات ذخیره شد.'});}catch(e){console.error(e);res.status(500).json({success:false,message:'خطا در ذخیره اطلاعات.'});}});
app.get('/api/users',auth,admin,(_req,res)=>{let users=readJson(USERS_FILE,[]);if(!users.length)users=[{id:'env-admin',username:process.env.ADMIN_USERNAME||'admin',role:'admin',active:true},{id:'env-viewer',username:process.env.VIEWER_USERNAME||'viewer',role:'viewer',active:true}];res.json({success:true,users:users.map(({passwordHash,...u})=>u)});});
app.post('/api/users',auth,admin,async(req,res)=>{const username=String(req.body?.username||'').trim();const password=String(req.body?.password||'');const role=String(req.body?.role||'');if(!['admin','viewer','batching'].includes(role))return res.status(400).json({success:false,message:'نقش کاربری معتبر نیست.'});if(!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)||password.length<10)return res.status(400).json({success:false,message:'نام کاربری باید ۳ تا ۳۲ نویسه و رمز عبور حداقل ۱۰ نویسه باشد.'});const item={id:crypto.randomUUID(),username,role,active:true,createdAt:new Date().toISOString(),passwordHash:await makePasswordHash(password)};let created=false;await atomicUpdate(USERS_FILE,[],async current=>{const users=Array.isArray(current)?current:[];if(!users.length){users.push({id:'env-admin',username:process.env.ADMIN_USERNAME||'admin',role:'admin',active:true,createdAt:new Date().toISOString(),passwordHash:await makePasswordHash(process.env.ADMIN_PASSWORD||'ChangeMe_Admin_2026!')},{id:'env-viewer',username:process.env.VIEWER_USERNAME||'viewer',role:'viewer',active:true,createdAt:new Date().toISOString(),passwordHash:await makePasswordHash(process.env.VIEWER_PASSWORD||'ChangeMe_Viewer_2026!')});}if(users.some(u=>u.username.toLowerCase()===username.toLowerCase()))return users;users.push(item);created=true;return users;});if(!created)return res.status(409).json({success:false,message:'این نام کاربری قبلاً وجود دارد.'});res.status(201).json({success:true,user:{id:item.id,username,role,active:true}});});
app.patch('/api/users/:id',auth,admin,async(req,res)=>{let found=false,invalidSelf=false;await atomicUpdate(USERS_FILE,[],async users=>{const item=users.find(u=>u.id===req.params.id);if(!item)return users;found=true;if(item.id===req.user.id&&req.body?.active===false){invalidSelf=true;return users;}if(typeof req.body?.active==='boolean')item.active=req.body.active;if(typeof req.body?.password==='string'&&req.body.password.length>=10)item.passwordHash=await makePasswordHash(req.body.password);return users;});if(!found)return res.status(404).json({success:false,message:'کاربر پیدا نشد.'});if(invalidSelf)return res.status(400).json({success:false,message:'امکان غیرفعال‌کردن حساب جاری وجود ندارد.'});res.json({success:true});});
app.get('/api/accounting',auth,allowRoles('admin','viewer'),(req,res)=>{const data=readData();res.set('Cache-Control','no-store');res.json({success:true,transactions:data.transactions});});
app.post('/api/accounting',auth,admin,async(req,res)=>{const b=req.body||{};const type=String(b.type||'');const amount=Number(b.amount);const title=String(b.title||'').trim();const date=String(b.date||'').trim();if(!TRANSACTION_TYPES.has(type)||!title||!date||!Number.isFinite(amount)||amount<=0)return res.status(400).json({success:false,message:'نوع عملیات، شرح، تاریخ و مبلغ معتبر الزامی است.'});const item={id:crypto.randomUUID(),type,title,amount,counterparty:String(b.counterparty||'').trim(),date,description:String(b.description||'').trim(),createdAt:new Date().toISOString(),createdBy:req.user.username};await atomicUpdate(DATA_FILE,DEFAULT_DATA,current=>({...DEFAULT_DATA,...current,transactions:[item,...(Array.isArray(current.transactions)?current.transactions:[])],version:'4.0',lastUpdated:new Date().toISOString()}));res.status(201).json({success:true,transaction:item});});
app.delete('/api/accounting/:id',auth,admin,async(req,res)=>{let removed=false;await atomicUpdate(DATA_FILE,DEFAULT_DATA,current=>{const transactions=Array.isArray(current.transactions)?current.transactions:[];const next=transactions.filter(t=>t.id!==req.params.id);removed=next.length!==transactions.length;return {...DEFAULT_DATA,...current,transactions:next,lastUpdated:new Date().toISOString()};});if(!removed)return res.status(404).json({success:false,message:'سند پیدا نشد.'});res.json({success:true});});
app.get('/api/batching',auth,allowRoles('admin','batching'),(req,res)=>{
  const data=readBatching();
  res.set('Cache-Control','no-store');
  if(req.user.role==='batching')return res.json({success:true,...data,stats:summarizeBatching(data)});
  const stats=summarizeBatching(data);
  res.json({success:true,stats:{cementFillPercent:data.capacityCementKg>0?Math.min(100,Math.max(0,stats.cementStockKg/data.capacityCementKg*100)):null,concreteOutM3:stats.concreteOutM3}});
});
app.get('/api/batching/concrete-receipts',auth,allowRoles('batching'),(req,res)=>{
  try {
    // Always read the canonical server-side Recovery.json; never rely on browser localStorage.
    const source=readData();
    const receipts=source.receipts
      .filter(receipt=>receipt&&typeof receipt==='object'&&!Array.isArray(receipt)&&isConcreteProduct(receiptProductName(receipt)))
      .map(receipt=>{
        const net=receiptNetWeight(receipt);
        return {
          ticketNo:receipt.ticketNo ?? receipt.number ?? receipt.receiptNo ?? '—',
          date:receipt.date ?? receipt.ticketDate ?? '',
          time:receipt.time ?? receipt.ticketTime ?? '',
          customer:receipt.customer ?? receipt.customerName ?? '',
          product:receiptProductName(receipt),
          net:Number.isFinite(net)?net:0,
          volumeM3:Number.isFinite(net)?net/CONCRETE_DENSITY_KG_PER_M3:0
        };
      })
      .sort((first,second)=>(Number(second.ticketNo)||0)-(Number(first.ticketNo)||0));
    res.set('Cache-Control','no-store, no-cache, must-revalidate, proxy-revalidate');
    res.set('Pragma','no-cache');
    res.json({success:true,receipts,total:receipts.length,sourceTotal:source.receipts.length});
  } catch(error) {
    console.error('Batching concrete receipts read failed:',error);
    res.status(500).json({success:false,message:'خواندن قبض‌های بتن از اطلاعات سرور ناموفق بود.'});
  }
});
app.patch('/api/batching/capacity',auth,allowRoles('batching'),async(req,res)=>{
  const capacityCementKg=Number(req.body?.capacityCementKg);
  if(!Number.isFinite(capacityCementKg)||capacityCementKg<=0||capacityCementKg>1000000000)return res.status(400).json({success:false,message:'ظرفیت بونکر باید بیشتر از صفر و حداکثر یک میلیارد کیلوگرم باشد.'});
  await atomicUpdate(BATCHING_FILE,DEFAULT_BATCHING,current=>({...normalizeBatching(current),capacityCementKg}));
  res.json({success:true});
});
app.post('/api/batching/grades',auth,allowRoles('batching'),async(req,res)=>{
  const name=String(req.body?.name||'').trim();
  const cementKgPerM3=Number(req.body?.cementKgPerM3);
  if(!name||name.length>50||!Number.isFinite(cementKgPerM3)||cementKgPerM3<=0||cementKgPerM3>2000)return res.status(400).json({success:false,message:'نام عیار و مقدار سیمان معتبر (بیشتر از صفر تا ۲۰۰۰ کیلوگرم بر مترمکعب) وارد کنید.'});
  let item;
  let updated=false;
  await atomicUpdate(BATCHING_FILE,DEFAULT_BATCHING,current=>{
    const data=normalizeBatching(current);
    item=data.grades.find(grade=>grade.name.toLowerCase()===name.toLowerCase());
    if(item){item.cementKgPerM3=cementKgPerM3;item.updatedAt=new Date().toISOString();updated=true;}
    else {item={id:crypto.randomUUID(),name,cementKgPerM3,active:true,createdAt:new Date().toISOString()};data.grades.push(item);}
    return data;
  });
  res.status(updated?200:201).json({success:true,updated,grade:item});
});
app.patch('/api/batching/grades/:id',auth,allowRoles('batching'),async(req,res)=>{
  const name=String(req.body?.name||'').trim();
  const cementKgPerM3=Number(req.body?.cementKgPerM3);
  if(!name||name.length>50||!Number.isFinite(cementKgPerM3)||cementKgPerM3<=0||cementKgPerM3>2000)return res.status(400).json({success:false,message:'نام عیار و مقدار سیمان معتبر (بیشتر از صفر تا ۲۰۰۰ کیلوگرم بر مترمکعب) وارد کنید.'});
  let grade=null,duplicate=false;
  await atomicUpdate(BATCHING_FILE,DEFAULT_BATCHING,current=>{
    const data=normalizeBatching(current);
    grade=data.grades.find(item=>item&&item.id===req.params.id)||null;
    if(!grade)return data;
    if(data.grades.some(item=>item.id!==grade.id&&item.name.toLowerCase()===name.toLowerCase())){duplicate=true;return data;}
    grade.name=name;
    grade.cementKgPerM3=cementKgPerM3;
    grade.updatedAt=new Date().toISOString();
    for(const entry of data.entries)if(entry.gradeId===grade.id)entry.gradeName=name;
    return data;
  });
  if(!grade)return res.status(404).json({success:false,message:'عیار پیدا نشد.'});
  if(duplicate)return res.status(409).json({success:false,message:'این نام عیار قبلاً ثبت شده است.'});
  res.json({success:true,grade});
});
app.patch('/api/batching/opening-stock',auth,allowRoles('batching'),async(req,res)=>{
  const openingCementKg=Number(req.body?.openingCementKg);
  if(!Number.isFinite(openingCementKg)||openingCementKg<0||openingCementKg>1000000000)return res.status(400).json({success:false,message:'موجودی اولیه سیمان باید بین صفر تا یک میلیارد کیلوگرم باشد.'});
  let invalid=false;
  await atomicUpdate(BATCHING_FILE,DEFAULT_BATCHING,current=>{
    const data=normalizeBatching(current);
    const stats=summarizeBatching(data);
    if(openingCementKg+stats.cementReceivedKg<stats.cementConsumedKg){invalid=true;return data;}
    data.openingCementKg=openingCementKg;
    return data;
  });
  if(invalid)return res.status(409).json({success:false,message:'این موجودی اولیه باعث منفی‌شدن موجودی سیمان می‌شود.'});
  res.json({success:true,openingCementKg});
});
app.post('/api/batching/entries',auth,allowRoles('admin','batching'),async(req,res)=>{
  const b=req.body||{};
  const type=String(b.type||'');
  const date=String(b.date||'').trim();
  const gradeId=String(b.gradeId||'');
  const reference=String(b.reference||'').trim();
  const volumeM3=Number(b.volumeM3);
  const cementKg=Number(b.cementKg);
  if(!BATCHING_ENTRY_TYPES.has(type)||!date||date.length>30||reference.length>100)return res.status(400).json({success:false,message:'نوع عملیات، تاریخ و توضیحات معتبر الزامی است.'});
  if(req.user.role==='admin'&&type==='concrete-in')return res.status(403).json({success:false,message:'مدیر فقط مجاز به ثبت خروجی بتن یا ورودی بونکر است.'});
  if(type==='cement-in'&&(!Number.isFinite(cementKg)||cementKg<=0||cementKg>1000000000))return res.status(400).json({success:false,message:'مقدار سیمان ورودی باید بیشتر از صفر و حداکثر یک میلیارد کیلوگرم باشد.'});
  if(type!=='cement-in'&&(!gradeId||!Number.isFinite(volumeM3)||volumeM3<=0||volumeM3>100000))return res.status(400).json({success:false,message:'عیار بتن و متراژ معتبر (تا ۱۰۰٬۰۰۰ مترمکعب) الزامی است.'});
  let failure='';
  let entry;
  await atomicUpdate(BATCHING_FILE,DEFAULT_BATCHING,current=>{
    const data=normalizeBatching(current);
    const grade=type==='cement-in'?null:data.grades.find(item=>item&&item.id===gradeId&&item.active!==false);
    if(type!=='cement-in'&&!grade){failure='عیار انتخاب‌شده پیدا نشد یا غیرفعال است.';return data;}
    const cementRate=grade?Number(grade.cementKgPerM3):0;
    if(type==='concrete-out'&&(!Number.isFinite(cementRate)||cementRate<=0)){failure='طرح اختلاط این عیار معتبر نیست؛ مدیر باید مقدار سیمان هر مترمکعب را اصلاح کند.';return data;}
    const consumed=type==='concrete-out'?volumeM3*cementRate:0;
    if(type==='concrete-out'&&summarizeBatching(data).cementStockKg<consumed){failure='موجودی سیمان بونکر برای این متراژ کافی نیست.';return data;}
    entry={id:crypto.randomUUID(),type,date,gradeId:grade?.id||'',gradeName:grade?.name||'',volumeM3:type==='cement-in'?0:volumeM3,cementKg:type==='cement-in'?cementKg:consumed,reference,createdAt:new Date().toISOString(),createdBy:req.user.username};
    data.entries.unshift(entry);
    return data;
  });
  if(failure)return res.status(409).json({success:false,message:failure});
  if(req.user.role==='admin'){
    const {id,date,type,volumeM3}=entry;
    return res.status(201).json({success:true,entry:{id,date,type,volumeM3}});
  }
  res.status(201).json({success:true,entry});
});
app.patch('/api/batching/entries/:id',auth,allowRoles('batching'),async(req,res)=>{
  const date=String(req.body?.date||'').trim();
  const reference=String(req.body?.reference||'').trim();
  const gradeId=String(req.body?.gradeId||'');
  const volumeM3=Number(req.body?.volumeM3);
  const cementKg=Number(req.body?.cementKg);
  if(!date||date.length>30||reference.length>100)return res.status(400).json({success:false,message:'تاریخ و توضیحات معتبر الزامی است.'});
  let failure='',entry=null,notFound=false;
  await atomicUpdate(BATCHING_FILE,DEFAULT_BATCHING,current=>{
    const data=normalizeBatching(current);
    entry=data.entries.find(item=>item&&item.id===req.params.id)||null;
    if(!entry){notFound=true;return data;}
    if(entry.type==='cement-in'){
      if(!Number.isFinite(cementKg)||cementKg<=0||cementKg>1000000000){failure='مقدار سیمان ورودی باید بیشتر از صفر و حداکثر یک میلیارد کیلوگرم باشد.';return data;}
      entry.cementKg=cementKg;
      entry.volumeM3=0;
      entry.gradeId='';
      entry.gradeName='';
    }else{
      if(!gradeId||!Number.isFinite(volumeM3)||volumeM3<=0||volumeM3>100000){failure='عیار بتن و متراژ معتبر (تا ۱۰۰٬۰۰۰ مترمکعب) الزامی است.';return data;}
      const grade=data.grades.find(item=>item&&item.id===gradeId&&item.active!==false);
      if(!grade){failure='عیار انتخاب‌شده پیدا نشد یا غیرفعال است.';return data;}
      const nextCementKg=entry.type==='concrete-out'?volumeM3*Number(grade.cementKgPerM3):0;
      const availableStock=summarizeBatching(data).cementStockKg+(entry.type==='concrete-out'?(Number(entry.cementKg)||0):0);
      if(entry.type==='concrete-out'&&(!Number.isFinite(nextCementKg)||nextCementKg<=0)){failure='طرح اختلاط این عیار معتبر نیست.';return data;}
      if(entry.type==='concrete-out'&&availableStock<nextCementKg){failure='ویرایش باعث منفی‌شدن موجودی سیمان می‌شود.';return data;}
      entry.gradeId=grade.id;
      entry.gradeName=grade.name;
      entry.volumeM3=volumeM3;
      entry.cementKg=nextCementKg;
    }
    entry.date=date;
    entry.reference=reference;
    entry.updatedAt=new Date().toISOString();
    entry.updatedBy=req.user.username;
    return data;
  });
  if(notFound)return res.status(404).json({success:false,message:'رکورد بچینگ پیدا نشد.'});
  if(failure)return res.status(409).json({success:false,message:failure});
  res.json({success:true,entry});
});
app.delete('/api/batching/entries/:id',auth,admin,async(req,res)=>{
  let removed=false;
  await atomicUpdate(BATCHING_FILE,DEFAULT_BATCHING,current=>{
    const data=normalizeBatching(current);
    const entries=data.entries.filter(entry=>entry.id!==req.params.id);
    removed=entries.length!==data.entries.length;
    return {...data,entries};
  });
  if(!removed)return res.status(404).json({success:false,message:'رکورد بچینگ پیدا نشد.'});
  res.json({success:true});
});
app.post('/api/batching/restore',auth,admin,async(req,res)=>{
  const source=req.body?.batching;
  if(!source||typeof source!=='object'||!Array.isArray(source.grades)||!Array.isArray(source.entries))return res.status(400).json({success:false,message:'اطلاعات بچینگ در فایل پشتیبان معتبر نیست.'});
  const data=normalizeBatching(source);
  const gradeIds=new Set(data.grades.filter(grade=>grade&&typeof grade.id==='string').map(grade=>grade.id));
  const validGrades=data.grades.every(grade=>grade&&typeof grade.id==='string'&&typeof grade.name==='string'&&Number.isFinite(Number(grade.cementKgPerM3))&&Number(grade.cementKgPerM3)>0);
  const validEntries=data.entries.every(entry=>entry&&BATCHING_ENTRY_TYPES.has(entry.type)&&typeof entry.date==='string'&&entry.date.length<=30&&Number.isFinite(Number(entry.volumeM3))&&Number(entry.volumeM3)>=0&&Number.isFinite(Number(entry.cementKg))&&Number(entry.cementKg)>=0&&(entry.type==='cement-in'?Number(entry.cementKg)>0:Number(entry.volumeM3)>0&&gradeIds.has(entry.gradeId)));
  if(!validGrades||!validEntries||data.openingCementKg<0||data.capacityCementKg<0||summarizeBatching(data).cementStockKg<0)return res.status(400).json({success:false,message:'ساختار یا موجودی بچینگ در فایل پشتیبان معتبر نیست.'});
  await atomicWrite(BATCHING_FILE,data);
  res.json({success:true});
});
app.delete('/api/batching',auth,admin,async(_req,res)=>{
  await atomicWrite(BATCHING_FILE,DEFAULT_BATCHING);
  res.json({success:true});
});
function xmlEscape(value){return String(value??'').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,'').replace(/[<>&"']/g,char=>({'<':'&lt;','>':'&gt;','&':'&amp;','"':'&quot;',"'":'&apos;'}[char]));}
function columnName(index){let name='';for(let value=index;value>0;value=Math.floor((value-1)/26))name=String.fromCharCode(65+(value-1)%26)+name;return name;}
function addWorkbookSheet(workbook,name,columns,rows){workbook.sheets.push({name,columns,rows});}
function workbookFiles(workbook){
  const sheets=workbook.sheets;
  const sheetOverrides=sheets.map((_,index)=>`<Override PartName="/xl/worksheets/sheet${index+1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('');
  const workbookSheets=sheets.map((sheet,index)=>`<sheet name="${xmlEscape(sheet.name.slice(0,31))}" sheetId="${index+1}" r:id="rId${index+1}"/>`).join('');
  const sheetRelationships=sheets.map((_,index)=>`<Relationship Id="rId${index+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index+1}.xml"/>`).join('');
  const files={
    '[Content_Types].xml':`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheetOverrides}</Types>`,
    '_rels/.rels':'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml':`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><bookViews><workbookView/></bookViews><sheets>${workbookSheets}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels':`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheetRelationships}<Relationship Id="rId${sheets.length+1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    'xl/styles.xml':'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF1E3A5F"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf></cellXfs></styleSheet>'
  };
  sheets.forEach((sheet,index)=>{
    const lastColumn=columnName(Math.max(1,sheet.columns.length)),lastRow=sheet.rows.length+1;
    const columns=sheet.columns.map(([, ,width],column)=>`<col min="${column+1}" max="${column+1}" width="${Math.max(8,Math.min(60,width||16))}" customWidth="1"/>`).join('');
    const header=sheet.columns.map(([label],column)=>`<c r="${columnName(column+1)}1" s="1" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(label)}</t></is></c>`).join('');
    const rows=sheet.rows.map((row,rowIndex)=>{
      const cells=sheet.columns.map(([,key],column)=>{
        const address=`${columnName(column+1)}${rowIndex+2}`,value=row[key],style=rowIndex%2===1?'2':'0';
        return typeof value==='number'&&Number.isFinite(value)?`<c r="${address}" s="${style}" t="n"><v>${value}</v></c>`:`<c r="${address}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(value)}</t></is></c>`;
      }).join('');
      return `<row r="${rowIndex+2}">${cells}</row>`;
    }).join('');
    files[`xl/worksheets/sheet${index+1}.xml`]=`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView rightToLeft="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews><cols>${columns}</cols><sheetData><row r="1">${header}</row>${rows}</sheetData><autoFilter ref="A1:${lastColumn}${lastRow}"/></worksheet>`;
  });
  return Object.fromEntries(Object.entries(files).map(([name,content])=>[name,strToU8(content)]));
}
async function sendWorkbook(res,filename,configure){
  const workbook={sheets:[]};
  configure(workbook);
  const buffer=zipSync(workbookFiles(workbook));
  res.set('Cache-Control','no-store');
  res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.attachment(filename);
  res.send(Buffer.from(buffer));
}
function workbookColumns(dataset){
  const schemas={
    receipts:[['شماره قبض','ticketNo',14],['تاریخ','date',16],['ساعت','time',12],['صاحب کالا','customer',24],['کالا','product',20],['پلاک','plate',16],['راننده','driver',20],['مقصد','destination',20],['وزن خالی (kg)','tare',16],['وزن پر (kg)','gross',16],['وزن خالص (kg)','net',16],['حجم بتن (m³)','concreteVolumeM3',16]],
    accounting:[['تاریخ','date',16],['نوع سند','type',14],['شرح','title',28],['طرف حساب','counterparty',24],['مبلغ (ریال)','amount',18],['توضیحات','description',30]],
    batching:[['تاریخ','date',16],['عملیات','type',16],['عیار','gradeName',22],['متراژ (m³)','volumeM3',16],['سیمان (kg)','cementKg',16],['حواله / توضیح','reference',28],['کاربر','createdBy',18]],
    customers:[['نام مشتری','value',30]],products:[['نام کالا','value',30]],
    vehicles:[['پلاک','plate',18],['وزن خالی (kg)','tare',18],['راننده','driver',24]]
  };
  return schemas[dataset];
}
function workbookRows(dataset,rows){
  if(dataset==='customers'||dataset==='products')return rows.map(value=>({value}));
  if(dataset==='receipts')return rows.map(r=>({...r,concreteVolumeM3:/بتن/.test(r.product||'')?Number(r.net||0)/CONCRETE_DENSITY_KG_PER_M3:''}));
  if(dataset==='accounting')return rows.map(r=>({...r,type:r.type==='outbound'?'خروجی':'ورودی'}));
  if(dataset==='batching')return rows.map(r=>({...r,type:({ 'concrete-in':'ورود بتن','concrete-out':'تولید بتن','cement-in':'ورودی سیمان'})[r.type]||r.type}));
  return rows;
}
function filterAccountingExport(rows,query){
  const type=['inbound','outbound'].includes(query.type)?query.type:'all';
  const search=String(query.search||'').trim().toLocaleLowerCase();
  const normalizeDate=value=>String(value||'').replace(/[۰-۹]/g,d=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[٠-٩]/g,d=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/\D/g,'');
  const from=normalizeDate(query.from),to=normalizeDate(query.to);
  return rows.filter(entry=>{
    if(type!=='all'&&entry.type!==type)return false;
    const date=normalizeDate(entry.date);
    if((from||to)&&!date)return false;
    if(from&&date<from)return false;
    if(to&&date>to)return false;
    if(search){
      const searchable=[entry.date,entry.type==='inbound'?'ورودی':'خروجی',entry.title,entry.counterparty,entry.description,entry.amount].join(' ').toLocaleLowerCase();
      if(!searchable.includes(search))return false;
    }
    return true;
  });
}
app.get('/api/workbook',auth,admin,(_req,res)=>{
  const data=readData();
  res.set('Cache-Control','no-store');
  res.json({success:true,customers:data.customers,products:data.products,vehicles:data.vehicles,receipts:data.receipts,transactions:data.transactions});
});
app.put('/api/workbook/:dataset',auth,admin,async(req,res)=>{
  const dataset=req.params.dataset;
  const rows=req.body?.rows;
  if(!['customers','products','vehicles','receipts','transactions'].includes(dataset)||!Array.isArray(rows)||rows.length>100000)return res.status(400).json({success:false,message:'جدول یا داده‌های ارسالی معتبر نیستند.'});
  const validText=value=>typeof value==='string'&&value.trim().length>0&&value.length<=500;
  const valid=dataset==='customers'||dataset==='products'
    ?rows.every(validText)
    :dataset==='vehicles'
      ?rows.every(row=>row&&validText(row.plate)&&Number.isFinite(Number(row.tare))&&Number(row.tare)>=0&&typeof (row.driver||'')==='string')
      :dataset==='receipts'
        ?rows.every(row=>row&&Number.isInteger(Number(row.ticketNo))&&Number(row.ticketNo)>0&&typeof (row.date||'')==='string'&&['customer','product','plate','driver','destination','time'].every(key=>typeof (row[key]||'')==='string')&&['tare','gross','net'].every(key=>Number.isFinite(Number(row[key]||0))&&Number(row[key]||0)>=0))
        :rows.every(row=>row&&['inbound','outbound'].includes(row.type)&&validText(row.title)&&validText(row.date)&&Number.isFinite(Number(row.amount))&&Number(row.amount)>0&&typeof (row.counterparty||'')==='string'&&typeof (row.description||'')==='string');
  if(!valid)return res.status(400).json({success:false,message:'یک یا چند ردیف جدول دارای مقدار نامعتبر یا ناقص است.'});
  if(dataset==='receipts'&&new Set(rows.map(row=>Number(row.ticketNo))).size!==rows.length)return res.status(409).json({success:false,message:'شماره قبض تکراری مجاز نیست.'});
  const savedRows=dataset==='receipts'?rows.map(normalizeReceipt):rows;
  await atomicUpdate(DATA_FILE,DEFAULT_DATA,current=>({...DEFAULT_DATA,...current,[dataset==='accounting'?'transactions':dataset]:savedRows,lastUpdated:new Date().toISOString()}));
  res.json({success:true});
});
app.get('/api/exports/:dataset',auth,async(req,res,next)=>{
  try{
    const dataset=req.params.dataset;
    if(dataset==='batching'){
      if(!['admin','batching'].includes(req.user.role))return res.status(403).json({success:false,message:'سطح دسترسی برای خروجی بچینگ کافی نیست.'});
      const data=readBatching();
      if(req.user.role==='admin'){
        const stats=summarizeBatching(data);
        const fillPercent=data.capacityCementKg>0?Math.min(100,Math.max(0,stats.cementStockKg/data.capacityCementKg*100)):null;
        return await sendWorkbook(res,`batching_${new Date().toISOString().slice(0,10)}.xlsx`,book=>{
          addWorkbookSheet(book,'وضعیت بچینگ',[['شاخص','label',26],['مقدار','value',22]],[{label:'درصد پرشدگی مخزن',value:fillPercent},{label:'بتن خروجی کل (m³)',value:stats.concreteOutM3}]);
        });
      }
      return await sendWorkbook(res,`batching_${new Date().toISOString().slice(0,10)}.xlsx`,book=>{
        addWorkbookSheet(book,'گردش بچینگ',workbookColumns('batching'),workbookRows('batching',data.entries));
      });
    }
    if(!['admin','viewer'].includes(req.user.role))return res.status(403).json({success:false,message:'سطح دسترسی برای خروجی کافی نیست.'});
    const data=readData();
    if(dataset==='receipts')return await sendWorkbook(res,`receipts_${new Date().toISOString().slice(0,10)}.xlsx`,book=>addWorkbookSheet(book,'قبض‌ها',workbookColumns('receipts'),workbookRows('receipts',data.receipts)));
    if(dataset==='accounting')return await sendWorkbook(res,`accounting_${new Date().toISOString().slice(0,10)}.xlsx`,book=>addWorkbookSheet(book,'حسابداری',workbookColumns('accounting'),workbookRows('accounting',filterAccountingExport(data.transactions,req.query))));
    if(dataset==='workbook'){
      if(req.user.role!=='admin')return res.status(403).json({success:false,message:'فقط مدیر می‌تواند از دفتر داخلی خروجی بگیرد.'});
      const batching=readBatching();
      const batchingStats=summarizeBatching(batching);
      const fillPercent=batching.capacityCementKg>0?Math.min(100,Math.max(0,batchingStats.cementStockKg/batching.capacityCementKg*100)):null;
      const sheets=[
        ['مشتریان','customers',data.customers],['کالاها','products',data.products],['خودروها','vehicles',data.vehicles],
        ['قبض‌ها','receipts',data.receipts],['حسابداری','accounting',data.transactions]
      ];
      return await sendWorkbook(res,`baskoul_workbook_${new Date().toISOString().slice(0,10)}.xlsx`,book=>{
        sheets.forEach(([name,key,rows])=>addWorkbookSheet(book,name,workbookColumns(key),workbookRows(key,rows)));
        addWorkbookSheet(book,'بچینگ',[['شاخص','label',26],['مقدار','value',22]],[{label:'درصد پرشدگی مخزن',value:fillPercent},{label:'بتن خروجی کل (m³)',value:batchingStats.concreteOutM3}]);
      });
    }
    return res.status(404).json({success:false,message:'بخش خروجی پیدا نشد.'});
  }catch(error){next(error);}
});
app.get('/api/backups/:dataset',auth,(req,res)=>{
  const dataset=req.params.dataset,data=readData();
  let backup,filename;
  if(dataset==='receipts'&&['admin','viewer'].includes(req.user.role)){
    backup={version:'4.0',exportedAt:new Date().toISOString(),receipts:data.receipts};
    filename='receipts';
  }else if(dataset==='definitions'&&req.user.role==='admin'){
    backup={version:'4.0',exportedAt:new Date().toISOString(),customers:data.customers,products:data.products,vehicles:data.vehicles,logo:data.logo};
    filename='definitions';
  }else if(dataset==='accounting'&&['admin','viewer'].includes(req.user.role)){
    backup={version:'4.0',exportedAt:new Date().toISOString(),transactions:data.transactions};
    filename='accounting';
  }else if(dataset==='batching'&&['admin','batching'].includes(req.user.role)){
    const batching=readBatching(),stats=summarizeBatching(batching);
    backup=req.user.role==='batching'
      ?{version:'4.0',exportedAt:new Date().toISOString(),batching}
      :{version:'4.0',exportedAt:new Date().toISOString(),batching:{stats:{cementFillPercent:batching.capacityCementKg>0?Math.min(100,Math.max(0,stats.cementStockKg/batching.capacityCementKg*100)):null,concreteOutM3:stats.concreteOutM3}}};
    filename='batching';
  }else if(dataset==='users'&&req.user.role==='admin'){
    backup={version:'4.0',exportedAt:new Date().toISOString(),users:readJson(USERS_FILE,[]).map(({passwordHash,...user})=>user)};
    filename='users';
  }else{
    const known=['receipts','definitions','accounting','batching','users'].includes(dataset);
    return res.status(known?403:404).json({success:false,message:'برای تهیهٔ این بکاپ مجوز ندارید یا بخش پیدا نشد.'});
  }
  res.set('Cache-Control','no-store');
  res.type('application/json');
  res.attachment(`baskoul_${filename}_${new Date().toISOString().slice(0,10)}.json`);
  res.send(JSON.stringify(backup,null,2));
});
app.post('/api/share-links',auth,admin,async(req,res)=>{const customer=String(req.body?.customer||'').trim();if(!customer)return res.status(400).json({success:false,message:'صاحب کالا را انتخاب کنید.'});const data=readData();if(!data.customers.includes(customer))return res.status(404).json({success:false,message:'مشتری در فهرست تعریف نشده است.'});const token=crypto.randomBytes(24).toString('base64url');const links=readJson(SHARES_FILE,[]);links.push({tokenHash:sha(token),customer,createdAt:new Date().toISOString(),createdBy:req.user.username,active:true});await atomicWrite(SHARES_FILE,links);res.json({success:true,customer,url:`${req.protocol}://${req.get('host')}${APP_BASE_PATH}/share/${token}`});});
app.get('/api/public-receipts/:token',(req,res)=>{const hash=sha(req.params.token);const links=readJson(SHARES_FILE,[]);const link=links.find(x=>x.tokenHash===hash&&x.active);if(!link)return res.status(404).json({success:false,message:'لینک معتبر نیست یا غیرفعال شده است.'});const data=readData();const receipts=data.receipts.filter(r=>String(r.customer||r.customerName||'').trim()===link.customer).map(({ticketNo,date,time,product,plate,driver,net,destination})=>({ticketNo,date,time,product,plate,driver,net,destination}));const transactions=data.transactions.filter(t=>String(t.counterparty||'').trim()===link.customer).map(({id,type,title,amount,date,description})=>({id,type,title,amount,date,description}));res.set('Cache-Control','no-store');res.json({success:true,customer:link.customer,receipts,transactions});});
app.get('/api/public-receipts/:token/export',async(req,res,next)=>{
  try{
    const hash=sha(req.params.token),links=readJson(SHARES_FILE,[]);
    const link=links.find(item=>item.tokenHash===hash&&item.active);
    if(!link)return res.status(404).json({success:false,message:'لینک معتبر نیست یا غیرفعال شده است.'});
    const data=readData(),receipts=data.receipts.filter(r=>String(r.customer||r.customerName||'').trim()===link.customer).map(({ticketNo,date,time,product,plate,driver,net,destination})=>({ticketNo,date,time,product,plate,driver,net,destination,customer:link.customer}));
    const transactions=data.transactions.filter(t=>String(t.counterparty||'').trim()===link.customer).map(({type,title,amount,date,description})=>({type,title,amount,date,description,counterparty:link.customer}));
    await sendWorkbook(res,`customer_statement_${new Date().toISOString().slice(0,10)}.xlsx`,book=>{
      addWorkbookSheet(book,'قبض‌ها',workbookColumns('receipts'),workbookRows('receipts',receipts));
      addWorkbookSheet(book,'گردش مالی',workbookColumns('accounting'),workbookRows('accounting',transactions));
    });
  }catch(error){next(error);}
});
app.get('/share/:token',(_req,res)=>res.type('html').send(SHARE_HTML));
app.get(['/batching','/batching.html'],(_req,res)=>res.set('Cache-Control','no-store').type('html').send(BATCHING_HTML));
app.get('/batching/app.js',(_req,res)=>res.type('application/javascript').sendFile(path.join(BATCHING_DIR,'app.js')));
app.get('/batching/style.css',(_req,res)=>res.type('text/css').sendFile(path.join(BATCHING_DIR,'style.css')));
app.use('/css',express.static(path.join(PROJECT_ROOT,'css'),{index:false}));app.use('/js',express.static(path.join(PROJECT_ROOT,'js'),{index:false}));
app.get(['/','/Index.html'],(_req,res)=>res.type('html').send(INDEX_HTML));
app.use((req,res)=>req.path.startsWith('/api/')?res.status(404).json({success:false,message:'API route not found'}):res.status(404).send('صفحه موردنظر پیدا نشد.'));
app.use((err,_req,res,_next)=>{console.error(err);res.status(err.status||500).json({success:false,message:err.status===413?'حجم درخواست بیش از حد مجاز است.':'خطای داخلی سرور.'});});
ensureFiles();app.listen(PORT,HOST,()=>console.log(`Baskoul v4 running at http://${HOST}:${PORT}`));
