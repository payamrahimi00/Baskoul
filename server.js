'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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

loadEnvFile(path.join(__dirname, '.env'));

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'Recovery.json');
const SHARES_FILE = path.join(DATA_DIR, 'share-links.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const BATCHING_FILE = path.join(DATA_DIR, 'batching.json');
const TRANSACTION_TYPES = new Set(['inbound','outbound']);
const BATCHING_ENTRY_TYPES = new Set(['concrete-in','concrete-out','cement-in']);
const SESSION_TTL = 12 * 60 * 60 * 1000;
const sessions = new Map();
const loginAttempts = new Map();
if (process.env.NODE_ENV === 'production' && (!process.env.ADMIN_PASSWORD || !process.env.VIEWER_PASSWORD)) {
  throw new Error('Production deployment requires ADMIN_PASSWORD and VIEWER_PASSWORD environment variables.');
}
const DEFAULT_DATA = { version: '4.0', customers: ['شرکت نمونه', 'فولاد مبارکه'], products: ['سنگ آهن', 'قراضه', 'میلگرد'], vehicles: [], receipts: [], transactions: [], logo: '' };
const DEFAULT_BATCHING = { openingCementKg: 0, grades: [], entries: [] };
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({ limit: process.env.MAX_BODY_SIZE || '15mb' }));
function ensureFiles(){ fs.mkdirSync(DATA_DIR,{recursive:true}); if(!fs.existsSync(DATA_FILE)) fs.writeFileSync(DATA_FILE,JSON.stringify(DEFAULT_DATA,null,2)); if(!fs.existsSync(SHARES_FILE)) fs.writeFileSync(SHARES_FILE,'[]'); if(!fs.existsSync(USERS_FILE)) fs.writeFileSync(USERS_FILE,'[]'); if(!fs.existsSync(BATCHING_FILE)) fs.writeFileSync(BATCHING_FILE,JSON.stringify(DEFAULT_BATCHING,null,2)); }
function readJson(file,fallback){ ensureFiles(); try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch(e){console.error('Read error:',file,e.message);return fallback;} }
function readData(){ const d=readJson(DATA_FILE,DEFAULT_DATA); return {...DEFAULT_DATA,...d,customers:Array.isArray(d.customers)?d.customers:[],products:Array.isArray(d.products)?d.products:[],vehicles:Array.isArray(d.vehicles)?d.vehicles:[],receipts:Array.isArray(d.receipts)?d.receipts:[],transactions:Array.isArray(d.transactions)?d.transactions:[],logo:typeof d.logo==='string'?d.logo:''}; }
function normalizeBatching(data){const source=data&&typeof data==='object'&&!Array.isArray(data)?data:DEFAULT_BATCHING;return {...DEFAULT_BATCHING,...source,grades:Array.isArray(source.grades)?source.grades:[],entries:Array.isArray(source.entries)?source.entries:[],openingCementKg:Number.isFinite(Number(source.openingCementKg))?Number(source.openingCementKg):0};}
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
app.post('/api/save-recovery',auth,admin,async(req,res)=>{const b=req.body;if(!b||typeof b!=='object'||Array.isArray(b)||!Array.isArray(b.customers)||!Array.isArray(b.products)||!Array.isArray(b.vehicles)||!Array.isArray(b.receipts)||typeof b.logo!=='string')return res.status(400).json({success:false,message:'ساختار اطلاعات ناقص یا نامعتبر است.'});const clean={version:'4.0',lastUpdated:new Date().toISOString(),customers:b.customers,products:b.products,vehicles:b.vehicles,receipts:b.receipts,transactions:Array.isArray(b.transactions)?b.transactions:readData().transactions,logo:b.logo};try{await atomicWrite(DATA_FILE,clean);res.json({success:true,message:'اطلاعات ذخیره شد.'});}catch(e){console.error(e);res.status(500).json({success:false,message:'خطا در ذخیره اطلاعات.'});}});
app.get('/api/users',auth,admin,(_req,res)=>{let users=readJson(USERS_FILE,[]);if(!users.length)users=[{id:'env-admin',username:process.env.ADMIN_USERNAME||'admin',role:'admin',active:true},{id:'env-viewer',username:process.env.VIEWER_USERNAME||'viewer',role:'viewer',active:true}];res.json({success:true,users:users.map(({passwordHash,...u})=>u)});});
app.post('/api/users',auth,admin,async(req,res)=>{const username=String(req.body?.username||'').trim();const password=String(req.body?.password||'');const role=String(req.body?.role||'');if(!['admin','viewer','batching'].includes(role))return res.status(400).json({success:false,message:'نقش کاربری معتبر نیست.'});if(!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)||password.length<10)return res.status(400).json({success:false,message:'نام کاربری باید ۳ تا ۳۲ نویسه و رمز عبور حداقل ۱۰ نویسه باشد.'});const item={id:crypto.randomUUID(),username,role,active:true,createdAt:new Date().toISOString(),passwordHash:await makePasswordHash(password)};let created=false;await atomicUpdate(USERS_FILE,[],async current=>{const users=Array.isArray(current)?current:[];if(!users.length){users.push({id:'env-admin',username:process.env.ADMIN_USERNAME||'admin',role:'admin',active:true,createdAt:new Date().toISOString(),passwordHash:await makePasswordHash(process.env.ADMIN_PASSWORD||'ChangeMe_Admin_2026!')},{id:'env-viewer',username:process.env.VIEWER_USERNAME||'viewer',role:'viewer',active:true,createdAt:new Date().toISOString(),passwordHash:await makePasswordHash(process.env.VIEWER_PASSWORD||'ChangeMe_Viewer_2026!')});}if(users.some(u=>u.username.toLowerCase()===username.toLowerCase()))return users;users.push(item);created=true;return users;});if(!created)return res.status(409).json({success:false,message:'این نام کاربری قبلاً وجود دارد.'});res.status(201).json({success:true,user:{id:item.id,username,role,active:true}});});
app.patch('/api/users/:id',auth,admin,async(req,res)=>{let found=false,invalidSelf=false;await atomicUpdate(USERS_FILE,[],async users=>{const item=users.find(u=>u.id===req.params.id);if(!item)return users;found=true;if(item.id===req.user.id&&req.body?.active===false){invalidSelf=true;return users;}if(typeof req.body?.active==='boolean')item.active=req.body.active;if(typeof req.body?.password==='string'&&req.body.password.length>=10)item.passwordHash=await makePasswordHash(req.body.password);return users;});if(!found)return res.status(404).json({success:false,message:'کاربر پیدا نشد.'});if(invalidSelf)return res.status(400).json({success:false,message:'امکان غیرفعال‌کردن حساب جاری وجود ندارد.'});res.json({success:true});});
app.get('/api/accounting',auth,allowRoles('admin','viewer'),(req,res)=>{const data=readData();res.set('Cache-Control','no-store');res.json({success:true,transactions:data.transactions});});
app.post('/api/accounting',auth,admin,async(req,res)=>{const b=req.body||{};const type=String(b.type||'');const amount=Number(b.amount);const title=String(b.title||'').trim();const date=String(b.date||'').trim();if(!TRANSACTION_TYPES.has(type)||!title||!date||!Number.isFinite(amount)||amount<=0)return res.status(400).json({success:false,message:'نوع عملیات، شرح، تاریخ و مبلغ معتبر الزامی است.'});const item={id:crypto.randomUUID(),type,title,amount,counterparty:String(b.counterparty||'').trim(),date,description:String(b.description||'').trim(),createdAt:new Date().toISOString(),createdBy:req.user.username};await atomicUpdate(DATA_FILE,DEFAULT_DATA,current=>({...DEFAULT_DATA,...current,transactions:[item,...(Array.isArray(current.transactions)?current.transactions:[])],version:'4.0',lastUpdated:new Date().toISOString()}));res.status(201).json({success:true,transaction:item});});
app.delete('/api/accounting/:id',auth,admin,async(req,res)=>{let removed=false;await atomicUpdate(DATA_FILE,DEFAULT_DATA,current=>{const transactions=Array.isArray(current.transactions)?current.transactions:[];const next=transactions.filter(t=>t.id!==req.params.id);removed=next.length!==transactions.length;return {...DEFAULT_DATA,...current,transactions:next,lastUpdated:new Date().toISOString()};});if(!removed)return res.status(404).json({success:false,message:'سند پیدا نشد.'});res.json({success:true});});
app.get('/api/batching',auth,allowRoles('admin','batching'),(_req,res)=>{const data=readBatching();res.set('Cache-Control','no-store');res.json({success:true,...data,stats:summarizeBatching(data)});});
app.post('/api/batching/grades',auth,admin,async(req,res)=>{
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
app.patch('/api/batching/opening-stock',auth,admin,async(req,res)=>{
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
  res.status(201).json({success:true,entry});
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
  if(!validGrades||!validEntries||data.openingCementKg<0||summarizeBatching(data).cementStockKg<0)return res.status(400).json({success:false,message:'ساختار یا موجودی بچینگ در فایل پشتیبان معتبر نیست.'});
  await atomicWrite(BATCHING_FILE,data);
  res.json({success:true});
});
app.delete('/api/batching',auth,admin,async(_req,res)=>{
  await atomicWrite(BATCHING_FILE,DEFAULT_BATCHING);
  res.json({success:true});
});
app.post('/api/share-links',auth,admin,async(req,res)=>{const customer=String(req.body?.customer||'').trim();if(!customer)return res.status(400).json({success:false,message:'صاحب کالا را انتخاب کنید.'});const data=readData();if(!data.customers.includes(customer))return res.status(404).json({success:false,message:'مشتری در فهرست تعریف نشده است.'});const token=crypto.randomBytes(24).toString('base64url');const links=readJson(SHARES_FILE,[]);links.push({tokenHash:sha(token),customer,createdAt:new Date().toISOString(),createdBy:req.user.username,active:true});await atomicWrite(SHARES_FILE,links);res.json({success:true,customer,url:`${req.protocol}://${req.get('host')}/share/${token}`});});
app.get('/api/public-receipts/:token',(req,res)=>{const hash=sha(req.params.token);const links=readJson(SHARES_FILE,[]);const link=links.find(x=>x.tokenHash===hash&&x.active);if(!link)return res.status(404).json({success:false,message:'لینک معتبر نیست یا غیرفعال شده است.'});const data=readData();const receipts=data.receipts.filter(r=>String(r.customer||r.customerName||'').trim()===link.customer);res.set('Cache-Control','no-store');res.json({success:true,customer:link.customer,receipts});});
app.get('/share/:token',(_req,res)=>res.sendFile(path.join(__dirname,'share.html')));
app.use('/css',express.static(path.join(__dirname,'css'),{index:false}));app.use('/js',express.static(path.join(__dirname,'js'),{index:false}));
app.get(['/','/Index.html'],(_req,res)=>res.sendFile(path.join(__dirname,'Index.html')));
app.use((req,res)=>req.path.startsWith('/api/')?res.status(404).json({success:false,message:'API route not found'}):res.status(404).send('صفحه موردنظر پیدا نشد.'));
app.use((err,_req,res,_next)=>{console.error(err);res.status(err.status||500).json({success:false,message:err.status===413?'حجم درخواست بیش از حد مجاز است.':'خطای داخلی سرور.'});});
ensureFiles();app.listen(PORT,HOST,()=>console.log(`Baskoul v4 running at http://${HOST}:${PORT}`));
