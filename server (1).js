'use strict';
/* ShopKart Platform Server — zero dependency Node.js (>=18) */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
function loadDotEnv() {
  try {
    const fs2 = require('fs');
    const path2 = require('path');
    const f = path2.join(__dirname, '.env');
    if (!fs2.existsSync(f)) return;
    fs2.readFileSync(f, 'utf8').split(/\r?\n/).forEach((line) => {
      const t = line.trim();
      if (!t || t.startsWith('#')) return;
      const i = t.indexOf('=');
      if (i < 1) return;
      const k = t.slice(0, i).trim();
      const v = t.slice(i + 1).trim().replace(/^["']|["']$/g, '');
      if (k && process.env[k] === undefined) process.env[k] = v;
    });
  } catch (e) { }
}
loadDotEnv();

const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PORT = process.env.PORT || 8080;
/* Optional: keep all data in a Firebase Realtime Database instead of the local file.
   Set FIREBASE_DB_URL (e.g. https://your-project-default-rtdb.firebaseio.com).
   FIREBASE_DB_SECRET is only needed if your RTDB rules are not open. */
const FB_URL = (process.env.FIREBASE_DB_URL || 'https://shopkart-8f516-default-rtdb.asia-southeast1.firebasedatabase.app').replace(/\/+$/, '');
const FB_SECRET = process.env.FIREBASE_DB_SECRET || '';
const FB_PATH = process.env.FIREBASE_DB_PATH || 'shopkartv2';
function fbUrl() {
  return FB_URL + '/' + FB_PATH + '.json' + (FB_SECRET ? '?auth=' + encodeURIComponent(FB_SECRET) : '');
}
async function fbLoad() {
  if (!FB_URL) return null;
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(fbUrl(), { method: 'GET', signal: ctl.signal });
    clearTimeout(to);
    if (!r.ok) { console.error('[firebase] load HTTP ' + r.status); return null; }
    return await r.json();
  } catch (e) { clearTimeout(to); console.error('[firebase] load failed: ' + e.message); return null; }
}
async function fbSave() {
  if (!FB_URL) return;
  const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(fbUrl(), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(db), signal: ctl.signal });
    clearTimeout(to);
    if (!r.ok) console.error('[firebase] save HTTP ' + r.status);
  } catch (e) { clearTimeout(to); console.error('[firebase] save failed: ' + e.message); }
}
const SECRET = process.env.SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SECRET) console.warn('[SECURITY] SECRET env set nahi hai — har restart par naya secret (sab logout ho jayenge). Production me SECRET set karein.');
const RZP_KEY = process.env.RAZORPAY_KEY_ID || 'rzp_live_U8T2rsq5MRvLKz';
const RZP_SECRET = process.env.RAZORPAY_KEY_SECRET || '';
const RZP_HOOK = process.env.RAZORPAY_WEBHOOK_SECRET || '';

/* ---------------- storage ---------------- */
let db = null;
let saveTimer = null;
function loadDB() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(DB_FILE)) {
    try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch (e) { db = null; }
  }
  if (!db) { db = seed(); saveDB(); }
  migrate();
}
function saveDB() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const tmp = DB_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
      fs.renameSync(tmp, DB_FILE);
    } catch (e) { console.error('[store] local write failed: ' + e.message); }
    if (FB_URL) fbSave();
  }, 150);
}
const uid = (p) => p + '_' + crypto.randomBytes(6).toString('hex');
function migrate() {
  if (!db.wallets) db.wallets = {};
  if (!Array.isArray(db.refunds)) db.refunds = [];
  if (!Array.isArray(db.walletTx)) db.walletTx = [];
  if (!Array.isArray(db.tickets)) db.tickets = [];
  if (!Array.isArray(db.notifs)) db.notifs = [];
  if (!Array.isArray(db.services)) db.services = [];
  if (!Array.isArray(db.serviceRequests)) db.serviceRequests = [];
  if (!db.otps) db.otps = {};
  if (!db.tg) db.tg = {};
  if (!db.nextInvoice) db.nextInvoice = 1001;
  if (db.settings.platformFee === undefined) db.settings.platformFee = 9;
  if (db.settings.gstPercent === undefined) db.settings.gstPercent = 18;
  if (db.settings.referralCredit === undefined) db.settings.referralCredit = 20;
  db.users.forEach((u) => {
    if (u.role === 'customer' && !u.referralCode) u.referralCode = 'SK' + u.id.slice(-4).toUpperCase();
  });
  db.orders.forEach((o) => { if (!o.invoiceNo) o.invoiceNo = 'INV-' + (db.nextInvoice++); });
}
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TG_ADMIN = process.env.TELEGRAM_ADMIN_CHAT || '';

async function tgSend(chatId, text) {
  if (!TG_TOKEN || !chatId) return false;
  try {
    const r = await fetch('https://api.telegram.org/bot' + TG_TOKEN + '/sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: String(text).slice(0, 4000), parse_mode: 'HTML' })
    });
    return r.ok;
  } catch (e) { return false; }
}

function tgCustomer(userId) {
  return (db.tg && db.tg[userId]) || '';
}

async function tgNotifyPayment(order) {
  try {
    const amt = '\u20b9' + Number(order.total || 0).toLocaleString('en-IN');
    const cust = tgCustomer(order.userId);
    if (cust) {
      await tgSend(cust, '<b>Payment mil gaya</b>\nOrder: ' + order.id + '\nAmount: ' + amt + '\nMethod: ' + String(order.paymentMethod || '').toUpperCase() + '\nStatus: PAID');
    }
    if (TG_ADMIN) {
      await tgSend(TG_ADMIN, '<b>Naya paid order</b>\n' + order.id + ' \u2014 ' + amt + '\nCustomer: ' + (order.userName || '') + (order.userEmail ? ' (' + order.userEmail + ')' : '') + '\nMethod: ' + String(order.paymentMethod || '').toUpperCase());
    }
  } catch (e) { }
}

function walletOf(userId) {
  if (!db.wallets[userId]) db.wallets[userId] = { balance: 0 };
  return db.wallets[userId];
}
function walletAdd(userId, amount, reason, meta) {
  const w = walletOf(userId);
  w.balance = Math.round((w.balance + Number(amount)) * 100) / 100;
  db.walletTx.unshift({ id: uid('wtx'), userId, amount: Number(amount), reason, balance: w.balance, at: new Date().toISOString(), ...(meta || {}) });
  if (db.walletTx.length > 3000) db.walletTx.length = 3000;
  return w.balance;
}
function notify(userId, title, body, kind) {
  db.notifs.unshift({ id: uid('ntf'), userId, title, body, kind: kind || 'info', read: false, at: new Date().toISOString() });
  if (db.notifs.length > 3000) db.notifs.length = 3000;
}

/* ---------------- auth helpers ---------------- */
function hashPwd(pwd, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const h = crypto.scryptSync(pwd, salt, 64).toString('hex');
  return { salt, hash: h };
}
function checkPwd(pwd, user) {
  const h = crypto.scryptSync(pwd, user.salt, 64).toString('hex');
  try { return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(user.hash)); } catch (e) { return false; }
}
function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return body + '.' + sig;
}
function verify(token) {
  if (!token) return null;
  const parts = String(token).split('.');
  if (parts.length !== 2) return null;
  const exp = crypto.createHmac('sha256', SECRET).update(parts[0]).digest('base64url');
  if (exp !== parts[1]) return null;
  try {
    const pl = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    if (!pl.exp || pl.exp < Date.now()) return null;
    const u = db.users.find((x) => x.id === pl.uid);
    if (!u || u.active === false) return null;
    return u;
  } catch (e) { return null; }
}
function userOf(req) {
  const h = req.headers.authorization || '';
  return verify(h.replace(/^Bearer\s+/i, ''));
}
const publicUser = (u) => ({ id: u.id, name: u.name, email: u.email, phone: u.phone, role: u.role, permissions: u.permissions || [], active: u.active !== false, createdAt: u.createdAt, referralCode: u.referralCode || '' });

/* ---------------- permissions ---------------- */
const ALL_PERMISSIONS = [
  { key: 'products.view', label: 'View products' },
  { key: 'products.edit', label: 'Add / edit / delete products' },
  { key: 'orders.view', label: 'View orders' },
  { key: 'orders.update', label: 'Update order status' },
  { key: 'customers.view', label: 'View customers' },
  { key: 'customers.edit', label: 'Block / unblock customers' },
  { key: 'coupons.manage', label: 'Manage coupons' },
  { key: 'catalog.manage', label: 'Manage categories & banners' },
  { key: 'reports.view', label: 'View dashboard & reports' },
  { key: 'operators.manage', label: 'Manage operators' },
  { key: 'settings.manage', label: 'Change store settings' },
  { key: 'refunds.manage', label: 'Issue refunds' },
  { key: 'wallet.manage', label: 'Adjust customer wallet' },
  { key: 'support.manage', label: 'Handle helpdesk tickets' },
  { key: 'broadcast.manage', label: 'Send notifications' },
  { key: 'exports.view', label: 'Download finance exports' }
];

/* 5 predefined staff roles (enterprise RBAC) */
const ROLES = [
  { key: 'super_admin', label: 'Super Admin', perms: ALL_PERMISSIONS.map((p) => p.key) },
  { key: 'ops_manager', label: 'Operations Manager', perms: ['products.view', 'orders.view', 'orders.update', 'customers.view', 'customers.edit', 'support.manage', 'broadcast.manage', 'reports.view'] },
  { key: 'support_agent', label: 'Support Agent', perms: ['orders.view', 'customers.view', 'support.manage'] },
  { key: 'finance_manager', label: 'Finance Manager', perms: ['orders.view', 'reports.view', 'refunds.manage', 'wallet.manage', 'exports.view'] },
  { key: 'catalog_manager', label: 'Catalog Manager', perms: ['products.view', 'products.edit', 'catalog.manage', 'coupons.manage'] }
];

function can(u, perm) {
  if (!u) return false;
  if (u.role === 'admin') return true;
  if (u.role !== 'operator') return false;
  return (u.permissions || []).includes(perm);
}

/* ---------------- http helpers ---------------- */
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function text(res, code, body, type) {
  res.writeHead(code, { 'Content-Type': type || 'text/plain; charset=utf-8' });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 2e6) req.destroy(); });
    req.on('end', () => {
      req.rawBody = raw || '';
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { resolve({}); }
    });
  });
}
function audit(actor, action, target, meta, ip) {
  db.audit.unshift({ id: uid('log'), actorId: actor ? actor.id : null, actorName: actor ? actor.name : 'system', actorRole: actor ? actor.role : 'system', action, target: target || '', meta: meta || '', ip: ip || '', at: new Date().toISOString() });
  if (db.audit.length > 800) db.audit.length = 800;
  saveDB();
}

/* ---------------- seed ---------------- */
function seed() {
  const now = new Date().toISOString();
  const adminPlain = process.env.ADMIN_PASSWORD || crypto.randomBytes(12).toString('base64url');
  const adminP = hashPwd(adminPlain);
  if (!process.env.ADMIN_PASSWORD) console.warn('[SECURITY] ADMIN_PASSWORD set nahi hai — ek baar ka admin password: ' + adminPlain);
  const cats = [
    ['Mobiles', '📱'], ['Electronics', '💻'], ['Fashion', '👕'], ['Home & Kitchen', '🛋️'],
    ['Appliances', '🔌'], ['Beauty', '💄'], ['Grocery', '🛒'], ['Sports & Fitness', '🏏'],
    ['Toys & Baby', '🧸'], ['Books', '📚'], ['Footwear', '👟'], ['Watches', '⌚']
  ].map(([name, icon]) => ({ id: uid('cat'), name, icon, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-') }));

  const P = [
    ['Redmi Note 13 5G (8GB/256GB)', 'Redmi', 'Mobiles', 17999, 22999, 42, 4.4, '📱', '#e8f0ff'],
    ['Samsung Galaxy S24 FE 5G', 'Samsung', 'Mobiles', 54999, 65999, 18, 4.6, '📱', '#e6f4ff'],
    ['Apple iPhone 15 (128GB)', 'Apple', 'Mobiles', 69900, 79900, 12, 4.7, '📱', '#f1f1f5'],
    ['Realme Narzo 70 Pro 5G', 'Realme', 'Mobiles', 18999, 23999, 35, 4.3, '📱', '#fff0e8'],
    ['POCO X6 Pro 5G', 'POCO', 'Mobiles', 21999, 27999, 25, 4.5, '📱', '#fdf2e0'],
    ['OnePlus Nord CE 4 Lite', 'OnePlus', 'Mobiles', 19999, 22999, 30, 4.2, '📱', '#eaf7f0'],
    ['HP Pavilion 14 Intel i5 12th Gen', 'HP', 'Electronics', 58990, 72990, 9, 4.4, '💻', '#eef1f8'],
    ['boAt Airdopes 141 TWS Earbuds', 'boAt', 'Electronics', 1299, 2999, 120, 4.1, '🎧', '#fff4e6'],
    ['Sony WH-CH520 Wireless Headphones', 'Sony', 'Electronics', 3490, 4990, 40, 4.5, '🎧', '#f0f0f2'],
    ['Mi 108 cm (43 inch) 4K Smart TV', 'Xiaomi', 'Electronics', 24999, 34999, 15, 4.3, '📺', '#eaf2ff'],
    ['Canon EOS 1500D DSLR Camera', 'Canon', 'Electronics', 32990, 38990, 7, 4.6, '📷', '#f5f1ea'],
    ['Noise ColorFit Pro 5 Smartwatch', 'Noise', 'Electronics', 3499, 5999, 60, 4.0, '⌚', '#eef6f2'],
    ['Allen Solly Men Slim Fit Shirt', 'Allen Solly', 'Fashion', 1299, 2499, 55, 4.2, '👔', '#eef3fb'],
    ['Levis 511 Slim Fit Jeans', 'Levis', 'Fashion', 2399, 3999, 48, 4.4, '👖', '#e9eef7'],
    ['Libas Women Kurta Set', 'Libas', 'Fashion', 899, 1999, 70, 4.1, '👗', '#fdeef3'],
    ['Puma Men Running T-Shirt', 'Puma', 'Fashion', 799, 1499, 90, 4.3, '👕', '#eef4ec'],
    ['Biba Women Cotton Saree', 'Biba', 'Fashion', 1899, 3499, 33, 4.0, '🥻', '#fdf1e6'],
    ['Prestige Svachh 5L Pressure Cooker', 'Prestige', 'Home & Kitchen', 1699, 2495, 44, 4.5, '🍲', '#f2f4f7'],
    ['Cello Opalware Dinner Set (18 pcs)', 'Cello', 'Home & Kitchen', 1099, 1999, 38, 4.2, '🍽️', '#eef7f9'],
    ['Milton Thermosteel Flask 1L', 'Milton', 'Home & Kitchen', 899, 1299, 80, 4.4, '🍶', '#eef2f8'],
    ['Solimo Microfibre Bedsheet Set', 'Solimo', 'Home & Kitchen', 599, 1499, 100, 4.0, '🛏️', '#f6f1fb'],
    ['LG 1.5 Ton 5 Star Split AC', 'LG', 'Appliances', 34990, 44990, 11, 4.5, '❄️', '#e8f6ff'],
    ['Whirlpool 265L Frost Free Fridge', 'Whirlpool', 'Appliances', 26490, 31990, 8, 4.3, '🧊', '#eaf4ff'],
    ['Philips Mixer Grinder 750W', 'Philips', 'Appliances', 2799, 3999, 36, 4.2, '🌀', '#f1f4f8'],
    ['Havells Instanio Water Heater 3L', 'Havells', 'Appliances', 3499, 4999, 22, 4.1, '🚿', '#f3f0fb'],
    ['Lakme Absolute Matte Lipstick', 'Lakme', 'Beauty', 349, 499, 150, 4.3, '💄', '#fdeef2'],
    ['Mamaearth Vitamin C Face Wash', 'Mamaearth', 'Beauty', 249, 399, 200, 4.1, '🧴', '#eef8ef'],
    ['Nivea Soft Moisturising Cream 200ml', 'Nivea', 'Beauty', 399, 499, 110, 4.4, '🧴', '#eef3fb'],
    ['Tata Salt 1kg (Pack of 2)', 'Tata', 'Grocery', 52, 60, 500, 4.6, '🧂', '#eef4fb'],
    ['Aashirvaad Atta 5kg', 'Aashirvaad', 'Grocery', 245, 285, 300, 4.5, '🌾', '#fdf6e8'],
    ['Fortune Sunflower Oil 1L', 'Fortune', 'Grocery', 139, 160, 400, 4.4, '🫙', '#fdf8e6'],
    ['Nescafe Classic Coffee 100g', 'Nescafe', 'Grocery', 299, 340, 260, 4.5, '☕', '#f7efe6'],
    ['Yonex Badminton Racket Set', 'Yonex', 'Sports & Fitness', 1499, 2499, 45, 4.3, '🏸', '#eef6f1'],
    ['Cosco Cricket Bat Kashmir Willow', 'Cosco', 'Sports & Fitness', 1199, 1899, 52, 4.2, '🏏', '#fdf3e6'],
    ['Boldfit Yoga Mat 6mm', 'Boldfit', 'Sports & Fitness', 599, 1299, 130, 4.1, '🧘', '#f2eefb'],
    ['LEGO Classic Bricks Set', 'LEGO', 'Toys & Baby', 2199, 2999, 40, 4.7, '🧱', '#fdf0e6'],
    ['Funskool Board Game Family Pack', 'Funskool', 'Toys & Baby', 699, 999, 65, 4.2, '🎲', '#eef7f6'],
    ['Pampers Baby Diapers (M, 76 pcs)', 'Pampers', 'Toys & Baby', 899, 1199, 140, 4.4, '🍼', '#eef4fb'],
    ['Atomic Habits by James Clear', 'Penguin', 'Books', 449, 799, 90, 4.8, '📘', '#eef2f8'],
    ['Ikigai by Hector Garcia', 'Penguin', 'Books', 299, 499, 120, 4.5, '📗', '#f0f7ef'],
    ['Wings of Fire by A.P.J. Abdul Kalam', 'Universities Press', 'Books', 245, 350, 100, 4.7, '📕', '#fdeeee'],
    ['Nike Revolution 7 Running Shoes', 'Nike', 'Footwear', 3495, 4995, 38, 4.4, '👟', '#f0f2f6'],
    ['Bata Men Formal Derby Shoes', 'Bata', 'Footwear', 1499, 2199, 55, 4.1, '👞', '#eef1f6'],
    ['Campus Women Running Shoes', 'Campus', 'Footwear', 1099, 1999, 62, 4.2, '👟', '#fdeef4'],
    ['Fastrack Analog Men Watch', 'Fastrack', 'Watches', 1495, 2495, 70, 4.2, '⌚', '#eef2f7'],
    ['Titan Neo Analog Women Watch', 'Titan', 'Watches', 3495, 4995, 40, 4.5, '⌚', '#f6f0fb']
  ];
  const products = P.map((r, i) => ({
    id: uid('prd'), title: r[0], brand: r[1],
    categoryId: (cats.find((c) => c.name === r[2]) || cats[0]).id,
    category: r[2], price: r[3], mrp: r[4], stock: r[5], rating: r[6],
    emoji: r[7], tint: r[8], sku: 'SKU' + String(1000 + i),
    description: r[0] + ' — genuine product with brand warranty. Quality checked and shipped from our warehouse. Easy 7-day replacement available.',
    highlights: ['Genuine brand product', '7-day replacement', 'Fast delivery', 'Secure payment'],
    images: [], active: true, createdAt: now
  }));

  return {
    version: 1,
    settings: {
      storeName: 'ShopKart', currency: '₹', supportEmail: 'support@shopkart.in', supportPhone: '+91 90000 00000',
      freeShippingAbove: 499, shippingFee: 49, tagline: 'Everything you need, delivered',
      platformFee: 9, gstPercent: 18, referralCredit: 20, upiVpa: ''
    },
    users: [
      { id: uid('usr'), name: 'Store Admin', email: 'admin@shopkart.in', phone: '9000000001', ...adminP, role: 'admin', permissions: ALL_PERMISSIONS.map((p) => p.key), active: true, createdAt: now },
    ],
    categories: cats, products,
    banners: [
      { id: uid('bnr'), title: 'Mega Shopping Festival', subtitle: 'Up to 70% off on top brands', color: '#1f6feb', link: '', active: true },
      { id: uid('bnr'), title: 'Latest 5G Smartphones', subtitle: 'Starting ₹12,999 only', color: '#0f9d58', link: '', active: true },
      { id: uid('bnr'), title: 'Home Essentials Sale', subtitle: 'Free delivery above ₹499', color: '#d93025', link: '', active: true }
    ],
    coupons: [
      { id: uid('cpn'), code: 'WELCOME10', type: 'percent', value: 10, minOrder: 999, maxDiscount: 300, active: true, expiry: '' },
      { id: uid('cpn'), code: 'FLAT200', type: 'flat', value: 200, minOrder: 1499, maxDiscount: 200, active: true, expiry: '' },
      { id: uid('cpn'), code: 'SAVE15', type: 'percent', value: 15, minOrder: 2999, maxDiscount: 750, active: true, expiry: '' }
    ],
    carts: {}, wishlists: {}, addresses: {}, orders: [], reviews: [], audit: [],
    wallets: {}, walletTx: [], tickets: [], notifs: [], nextInvoice: 1001
  };
}

/* ---------------- catalogue helpers ---------------- */
function productView(p) {
  const cat = db.categories.find((c) => c.id === p.categoryId);
  const reviews = db.reviews.filter((r) => r.productId === p.id);
  return { ...p, categoryName: cat ? cat.name : p.category, reviewList: reviews.slice(0, 8), reviewsCount: reviews.length || p.reviewsCount || 0 };
}
function cartOf(userId) { return db.carts[userId] || []; }
function cartDetails(userId) {
  const items = cartOf(userId).map((it) => {
    const p = db.products.find((x) => x.id === it.productId);
    if (!p) return null;
    return { productId: p.id, title: p.title, brand: p.brand, price: p.price, mrp: p.mrp, qty: it.qty, emoji: p.emoji, tint: p.tint, stock: p.stock, category: p.category };
  }).filter(Boolean);
  const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
  const mrpTotal = items.reduce((s, i) => s + i.mrp * i.qty, 0);
  const s = db.settings;
  const shipping = items.length === 0 || subtotal >= s.freeShippingAbove ? 0 : s.shippingFee;
  return { items, subtotal, mrpTotal, saved: mrpTotal - subtotal, shipping, total: subtotal + shipping };
}
function applyCoupon(code, subtotal) {
  if (!code) return { discount: 0, coupon: null, error: null };
  const c = db.coupons.find((x) => x.code.toUpperCase() === String(code).toUpperCase());
  if (!c || !c.active) return { discount: 0, coupon: null, error: 'Invalid coupon code' };
  if (c.expiry && new Date(c.expiry) < new Date()) return { discount: 0, coupon: null, error: 'Coupon expired' };
  if (subtotal < c.minOrder) return { discount: 0, coupon: null, error: 'Minimum order ' + c.minOrder + ' required' };
  let d = c.type === 'percent' ? Math.round(subtotal * c.value / 100) : c.value;
  if (c.maxDiscount) d = Math.min(d, c.maxDiscount);
  return { discount: d, coupon: c, error: null };
}

/* ---------------- API ---------------- */
async function api(req, res, u) {
  const p = u.pathname.replace(/\/+$/, '');
  const m = req.method;
  const q = u.searchParams;
  const body = m === 'POST' || m === 'PATCH' || m === 'PUT' || m === 'DELETE' ? await readBody(req) : {};
  const me = userOf(req);

  /* health + meta */
  if (p === '/api/health') return json(res, 200, { ok: true, app: 'ShopKart', version: '1.0.0', time: new Date().toISOString() });
  if (p === '/api/meta' && m === 'GET') {
    return json(res, 200, {
      settings: db.settings,
      categories: db.categories,
      banners: db.banners.filter((b) => b.active !== false),
      brands: [...new Set(db.products.map((x) => x.brand))].sort(),
      permissions: ALL_PERMISSIONS
    });
  }

  /* ---------- auth ---------- */
  if (p === '/api/auth/register' && m === 'POST') {
    const { name, email, password, phone } = body;
    if (!name || !email || !password) return json(res, 400, { error: 'Name, email and password are required' });
    if (String(password).length < 4) return json(res, 400, { error: 'Password must be at least 4 characters' });
    if (db.users.some((x) => x.email.toLowerCase() === String(email).toLowerCase())) return json(res, 409, { error: 'This email is already registered' });
    const p2 = hashPwd(password);
    const newId = uid('usr');
    const user = { id: newId, name, email: String(email).toLowerCase(), phone: phone || '', ...p2, role: 'customer', permissions: [], active: true, createdAt: new Date().toISOString(), referralCode: 'SK' + newId.slice(-4).toUpperCase() };
    db.users.push(user); saveDB();
    return json(res, 201, { token: sign({ uid: user.id, exp: Date.now() + 30 * 864e5 }), user: publicUser(user) });
  }
  if (p === '/api/auth/login' && m === 'POST') {
    const { email, password } = body;
    const user = db.users.find((x) => x.email.toLowerCase() === String(email || '').toLowerCase());
    if (!user || !checkPwd(String(password || ''), user)) return json(res, 401, { error: 'Wrong email or password' });
    if (user.active === false) return json(res, 403, { error: 'This account is blocked. Contact the store admin.' });
    return json(res, 200, { token: sign({ uid: user.id, exp: Date.now() + 30 * 864e5 }), user: publicUser(user) });
  }
  if (p === '/api/auth/me' && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Not logged in' });
    return json(res, 200, { user: publicUser(me) });
  }
  if (p === '/api/auth/profile' && m === 'PATCH') {
    if (!me) return json(res, 401, { error: 'Not logged in' });
    ['name', 'phone'].forEach((k) => { if (body[k] !== undefined) me[k] = body[k]; });
    if (body.password) { const h = hashPwd(body.password); me.salt = h.salt; me.hash = h.hash; }
    saveDB();
    return json(res, 200, { user: publicUser(me) });
  }

  /* ---------- catalogue (public) ---------- */
  if (p === '/api/products' && m === 'GET') {
    let list = db.products.filter((x) => x.active !== false);
    const term = (q.get('q') || '').trim().toLowerCase();
    if (term) list = list.filter((x) => (x.title + ' ' + x.brand + ' ' + x.category).toLowerCase().includes(term));
    if (q.get('category')) list = list.filter((x) => x.categoryId === q.get('category') || x.category === q.get('category'));
    if (q.get('brand')) list = list.filter((x) => x.brand === q.get('brand'));
    if (q.get('min')) list = list.filter((x) => x.price >= Number(q.get('min')));
    if (q.get('max')) list = list.filter((x) => x.price <= Number(q.get('max')));
    if (q.get('inStock') === '1') list = list.filter((x) => x.stock > 0);
    const sort = q.get('sort') || 'popular';
    if (sort === 'price_asc') list.sort((a, b) => a.price - b.price);
    else if (sort === 'price_desc') list.sort((a, b) => b.price - a.price);
    else if (sort === 'rating') list.sort((a, b) => b.rating - a.rating);
    else if (sort === 'newest') list.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    else if (sort === 'discount') list.sort((a, b) => (1 - b.price / b.mrp) - (1 - a.price / a.mrp));
    else list.sort((a, b) => b.rating - a.rating);
    const page = Math.max(1, Number(q.get('page') || 1));
    const limit = Math.min(60, Number(q.get('limit') || 20));
    const total = list.length;
    list = list.slice((page - 1) * limit, page * limit);
    return json(res, 200, { total, page, limit, pages: Math.ceil(total / limit), products: list });
  }
  if (p === '/api/products/deals' && m === 'GET') {
    const list = db.products.filter((x) => x.active !== false).map((x) => ({ ...x, off: Math.round((1 - x.price / x.mrp) * 100) })).sort((a, b) => b.off - a.off).slice(0, 10);
    return json(res, 200, { products: list });
  }
  let mm = p.match(/^\/api\/products\/([\w-]+)$/);
  if (mm && m === 'GET') {
    const pr = db.products.find((x) => x.id === mm[1]);
    if (!pr) return json(res, 404, { error: 'Product not found' });
    const rel = db.products.filter((x) => x.categoryId === pr.categoryId && x.id !== pr.id).slice(0, 6);
    return json(res, 200, { product: productView(pr), related: rel });
  }
  mm = p.match(/^\/api\/products\/([\w-]+)\/reviews$/);
  if (mm && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Please login to review' });
    const pr = db.products.find((x) => x.id === mm[1]);
    if (!pr) return json(res, 404, { error: 'Product not found' });
    const rating = Math.max(1, Math.min(5, Number(body.rating || 5)));
    const rv = { id: uid('rev'), productId: pr.id, userId: me.id, name: me.name, rating, comment: String(body.comment || '').slice(0, 500), createdAt: new Date().toISOString() };
    db.reviews.unshift(rv);
    const all = db.reviews.filter((r) => r.productId === pr.id);
    pr.rating = Math.round((all.reduce((s, r) => s + r.rating, 0) / all.length) * 10) / 10;
    pr.reviewsCount = all.length;
    saveDB();
    return json(res, 201, { review: rv });
  }

  /* ---------- cart ---------- */
  if (p === '/api/cart' && m === 'GET') {
    if (!me) return json(res, 200, { items: [], subtotal: 0, shipping: 0, total: 0, mrpTotal: 0, saved: 0 });
    return json(res, 200, cartDetails(me.id));
  }
  if (p === '/api/cart' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    const pr = db.products.find((x) => x.id === body.productId);
    if (!pr) return json(res, 404, { error: 'Product not found' });
    const cart = db.carts[me.id] = db.carts[me.id] || [];
    const line = cart.find((x) => x.productId === pr.id);
    const add = Math.max(1, Number(body.qty || 1));
    if (line) line.qty = Math.min(pr.stock, line.qty + add);
    else cart.push({ productId: pr.id, qty: Math.min(pr.stock, add) });
    saveDB();
    return json(res, 200, cartDetails(me.id));
  }
  if (p === '/api/cart' && m === 'PATCH') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    const cart = db.carts[me.id] || [];
    const line = cart.find((x) => x.productId === body.productId);
    if (line) {
      const pr = db.products.find((x) => x.id === body.productId);
      line.qty = Math.max(1, Math.min(pr ? pr.stock : 99, Number(body.qty || 1)));
    }
    saveDB();
    return json(res, 200, cartDetails(me.id));
  }
  if (p === '/api/cart' && m === 'DELETE') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    db.carts[me.id] = (db.carts[me.id] || []).filter((x) => x.productId !== body.productId);
    saveDB();
    return json(res, 200, cartDetails(me.id));
  }

  /* ---------- wishlist ---------- */
  if (p === '/api/wishlist' && m === 'GET') {
    const ids = me ? (db.wishlists[me.id] || []) : [];
    return json(res, 200, { products: ids.map((id) => db.products.find((x) => x.id === id)).filter(Boolean) });
  }
  if (p === '/api/wishlist' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    const list = db.wishlists[me.id] = db.wishlists[me.id] || [];
    const i = list.indexOf(body.productId);
    if (i >= 0) list.splice(i, 1); else list.push(body.productId);
    saveDB();
    return json(res, 200, { wishlist: list });
  }

  /* ---------- addresses ---------- */
  if (p === '/api/addresses' && m === 'GET') {
    if (!me) return json(res, 200, { addresses: [] });
    return json(res, 200, { addresses: db.addresses[me.id] || [] });
  }
  if (p === '/api/addresses' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    const a = { id: uid('adr'), name: body.name || me.name, phone: body.phone || '', line1: body.line1 || '', line2: body.line2 || '', city: body.city || '', state: body.state || '', pincode: body.pincode || '', type: body.type || 'Home' };
    const list = db.addresses[me.id] = db.addresses[me.id] || [];
    if (body.isDefault || list.length === 0) { list.forEach((x) => (x.isDefault = false)); a.isDefault = true; }
    list.push(a); saveDB();
    return json(res, 201, { address: a, addresses: list });
  }
  if (p === '/api/addresses' && m === 'DELETE') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    db.addresses[me.id] = (db.addresses[me.id] || []).filter((x) => x.id !== body.id);
    saveDB();
    return json(res, 200, { addresses: db.addresses[me.id] || [] });
  }

  /* ---------- coupon check ---------- */
  if (p === '/api/coupons/validate' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    const cd = cartDetails(me.id);
    const r = applyCoupon(body.code, cd.subtotal);
    if (r.error) return json(res, 400, { error: r.error });
    return json(res, 200, { code: r.coupon.code, discount: r.discount, total: cd.subtotal + cd.shipping - r.discount });
  }
  /* ---- Digital services ---- */
  if (p === '/api/services' && m === 'GET') {
    return json(res, 200, { services: db.services.filter((x) => x.active !== false) });
  }
  if (p === '/api/admin/services' && m === 'GET') {
    if (!me || me.role !== 'admin') return json(res, 403, { error: 'Admin only' });
    return json(res, 200, { services: db.services });
  }
  if (p === '/api/admin/services' && m === 'POST') {
    if (!me || me.role !== 'admin') return json(res, 403, { error: 'Admin only' });
    if (!body.name) return json(res, 400, { error: 'Service name daalo' });
    const sv = { id: uid('svc'), name: body.name, desc: body.desc || '', fee: Number(body.fee || 0), docs: body.docs || '', active: body.active !== false, createdAt: new Date().toISOString() };
    db.services.push(sv); save();
    audit(me, 'service.create', sv.id, sv.name);
    return json(res, 201, { service: sv });
  }
  if (p.startsWith('/api/admin/services/') && m === 'PATCH') {
    if (!me || me.role !== 'admin') return json(res, 403, { error: 'Admin only' });
    const id = p.split('/').pop();
    const sv = db.services.find((x) => x.id === id);
    if (!sv) return json(res, 404, { error: 'Service nahi mili' });
    ['name', 'desc', 'docs'].forEach((k) => { if (body[k] !== undefined) sv[k] = body[k]; });
    if (body.fee !== undefined) sv.fee = Number(body.fee);
    if (body.active !== undefined) sv.active = !!body.active;
    save();
    return json(res, 200, { service: sv });
  }
  if (p.startsWith('/api/admin/services/') && m === 'DELETE') {
    if (!me || me.role !== 'admin') return json(res, 403, { error: 'Admin only' });
    const id = p.split('/').pop();
    db.services = db.services.filter((x) => x.id !== id); save();
    return json(res, 200, { ok: true });
  }

  /* ---- Service requests ---- */
  if (p === '/api/service-requests' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Login required' });
    const sv = db.services.find((x) => x.id === body.serviceId);
    if (!sv) return json(res, 404, { error: 'Service nahi mili' });
    const rq = { id: 'REQ' + String(Date.now()).slice(-8), serviceId: sv.id, serviceName: sv.name, fee: sv.fee || 0,
      name: body.name || me.name, phone: body.phone || me.phone || '', note: body.note || '', doc: body.doc || '',
      status: 'pending', userId: me.id, createdAt: new Date().toISOString() };
    db.serviceRequests.push(rq); save();
    pushNotif(me.id, 'Request bheja gaya', rq.serviceName + ' — status yahin dikhega', 'service');
    return json(res, 201, { request: rq });
  }
  if (p === '/api/service-requests' && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Login required' });
    return json(res, 200, { requests: db.serviceRequests.filter((r) => r.userId === me.id) });
  }
  if (p === '/api/admin/service-requests' && m === 'GET') {
    if (!me || me.role !== 'admin') return json(res, 403, { error: 'Admin only' });
    return json(res, 200, { requests: db.serviceRequests.slice().reverse() });
  }
  if (p.startsWith('/api/admin/service-requests/') && m === 'PATCH') {
    if (!me || me.role !== 'admin') return json(res, 403, { error: 'Admin only' });
    const id = p.split('/').pop();
    const rq = db.serviceRequests.find((x) => x.id === id);
    if (!rq) return json(res, 404, { error: 'Request nahi mili' });
    if (body.status) rq.status = body.status;
    if (body.result !== undefined) rq.result = body.result;
    rq.updatedAt = new Date().toISOString();
    save();
    pushNotif(rq.userId, 'Request update', rq.serviceName + ' — ' + rq.status, 'service');
    return json(res, 200, { request: rq });
  }

  /* ---- OTP ---- */
  /* ---- Telegram bot webhook ---- */
  if (p === '/api/telegram/webhook' && m === 'POST') {
    try {
      const msg = body && (body.message || body.edited_message);
      if (msg && msg.chat && msg.text) {
        const chatId = msg.chat.id;
        const text = String(msg.text || '').trim();
        const from = (msg.from && msg.from.first_name) || 'Customer';
        const mStart = text.match(/^\/start(?:\s+(\S+))?/);
        if (mStart) {
          const uid = mStart[1] || '';
          if (uid) {
            db.tg[uid] = chatId; save();
            await tgSend(chatId, 'Namaste ' + from + '! Aapka Telegram jud gaya. OTP aur payment update yahin aayega.');
          } else {
            await tgSend(chatId, 'ShopKart bot. App me "Connect Telegram" dabao.');
          }
          return json(res, 200, { ok: true });
        }
        if (text.startsWith('/orders')) {
          if (String(chatId) !== String(TG_ADMIN)) return json(res, 200, { ok: true });
          const today = new Date().toISOString().slice(0, 10);
          const list = db.orders.filter((o) => String(o.createdAt || '').slice(0, 10) === today && o.paymentStatus === 'paid').slice(-15);
          const out = list.length ? list.map((o) => o.id + ' \u2014 \u20b9' + o.total + ' \u2014 ' + (o.userName || '')).join('\n') : 'Aaj koi paid order nahi';
          await tgSend(chatId, '<b>Aaj ke paid orders</b>\n' + out);
          return json(res, 200, { ok: true });
        }
        if (text.startsWith('/pending')) {
          if (String(chatId) !== String(TG_ADMIN)) return json(res, 200, { ok: true });
          const list = db.orders.filter((o) => o.paymentStatus !== 'paid' && o.paymentStatus !== 'refunded').slice(-15);
          const out = list.length ? list.map((o) => o.id + ' \u2014 \u20b9' + o.total + ' \u2014 ' + o.paymentStatus + ' \u2014 ' + (o.userName || '')).join('\n') : 'Koi pending payment nahi';
          await tgSend(chatId, '<b>Pending payments</b>\n' + out);
          return json(res, 200, { ok: true });
        }
        if (text.startsWith('/refund')) {
          if (String(chatId) !== String(TG_ADMIN)) return json(res, 200, { ok: true });
          const parts = text.split(/\s+/);
          const oid = parts[1] || '';
          const amt = Number(parts[2] || 0);
          const o = db.orders.find((x) => x.id === oid);
          if (!o) { await tgSend(chatId, 'Order nahi mila: ' + oid); return json(res, 200, { ok: true }); }
          if (!amt) { await tgSend(chatId, 'Use: /refund SK123 500'); return json(res, 200, { ok: true }); }
          const left = Math.round((Number(o.total || 0) - Number(o.refunded || 0)) * 100) / 100;
          if (amt > left) { await tgSend(chatId, 'Max refund \u20b9' + left + ' hai'); return json(res, 200, { ok: true }); }
          o.refunded = Math.round((Number(o.refunded || 0) + amt) * 100) / 100;
          o.paymentStatus = o.refunded >= Number(o.total || 0) ? 'refunded' : 'partially_refunded';
          walletAdd(o.userId, amt, 'Refund (Telegram) ' + o.id, { orderId: o.id });
          pushNotif(o.userId, 'Refund issued', '\u20b9' + amt + ' refunded for ' + o.id, 'refund');
          save();
          await tgSend(chatId, '\u20b9' + amt + ' refund ho gaya \u2014 ' + o.id + ' (wallet me add)');
          const c = tgCustomer(o.userId);
          if (c) await tgSend(c, '<b>Refund mil gaya</b>\nOrder: ' + o.id + '\nAmount: \u20b9' + amt + '\nWallet me add ho gaya.');
          return json(res, 200, { ok: true });
        }
        await tgSend(chatId, 'Commands: /start <userId>, /orders, /pending, /refund SK123 500');
      }
    } catch (e) { }
    return json(res, 200, { ok: true });
  }

  if (p === '/api/otp/send' && m === 'POST') {
    const ph = String(body.phone || '').replace(/[^0-9]/g, '').slice(-10);
    if (ph.length < 10) return json(res, 400, { error: 'Sahi 10 digit phone daalo' });
    const code = String(Math.floor(100000 + Math.random() * 900000));
    db.otps[ph] = { code, phone: ph, at: Date.now(), exp: Date.now() + 5 * 60 * 1000 };
    save();
    return json(res, 200, { ok: true, code, expiresIn: 300 });
  }
  if (p === '/api/otp/verify' && m === 'POST') {
    const ph = String(body.phone || '').replace(/[^0-9]/g, '').slice(-10);
    const rec = db.otps[ph];
    if (!rec) return json(res, 400, { error: 'OTP bheja nahi gaya' });
    if (Date.now() > rec.exp) return json(res, 400, { error: 'OTP ki samay seema khatam' });
    if (String(rec.code) !== String(body.code || '').trim()) return json(res, 400, { error: 'OTP galat hai' });
    delete db.otps[ph]; save();
    if (me) { me.phone = ph; me.phoneVerified = true; save(); }
    return json(res, 200, { ok: true });
  }

  if (p === '/api/coupons/active' && m === 'GET') {
    return json(res, 200, { coupons: db.coupons.filter((c) => c.active) });
  }

  /* ---------- orders ---------- */
  if (p === '/api/orders' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    const cd = cartDetails(me.id);
    if (!cd.items.length) return json(res, 400, { error: 'Your cart is empty' });
    for (const it of cd.items) {
      const pr = db.products.find((x) => x.id === it.productId);
      if (pr.stock < it.qty) return json(res, 400, { error: 'Only ' + pr.stock + ' left of ' + pr.title });
    }
    const st = db.settings;
    const cp = applyCoupon(body.couponCode, cd.subtotal);
    const discount = cp.error ? 0 : cp.discount;
    const platformFee = cd.items.length ? Number(st.platformFee || 0) : 0;
    const taxable = Math.max(0, cd.subtotal + platformFee - discount);
    const gst = Math.round(taxable * Number(st.gstPercent || 0)) / 100;
    const total = Math.round((Math.max(0, cd.subtotal + platformFee + gst + cd.shipping - discount)) * 100) / 100;

    const methods = ['razorpay', 'upi', 'card', 'netbanking', 'wallet', 'emi', 'cod'];
    const method = methods.includes(body.paymentMethod) ? body.paymentMethod : 'upi';
    if (method === 'razorpay') {
      const verified = db.verifiedPayments && db.verifiedPayments[String(body.paymentRef || '')];
      if (!verified || verified.userId !== me.id) return json(res, 400, { error: 'Razorpay payment verify nahi hua. Please retry payment.' });
    }
    if (method === 'wallet') {
      const bal = walletOf(me.id).balance;
      if (bal < total) return json(res, 400, { error: 'Wallet balance is ' + bal + ', order total is ' + total });
    }

    const order = {
      id: 'SK' + Date.now().toString().slice(-9),
      invoiceNo: 'INV-' + (db.nextInvoice++),
      userId: me.id, userName: me.name, userEmail: me.email,
      items: cd.items.map((i) => ({ productId: i.productId, title: i.title, price: i.price, qty: i.qty, emoji: i.emoji, category: i.category })),
      subtotal: cd.subtotal, platformFee, gst, shipping: cd.shipping, discount, total,
      couponCode: discount ? cp.coupon.code : '',
      paymentMethod: method,
      paymentStatus: method === 'cod' ? 'cod' : 'paid',
      paymentRef: body.paymentRef || (method === 'cod' ? 'COD' : 'PAY-' + crypto.randomBytes(4).toString('hex').toUpperCase()),
      status: 'PLACED', refunded: 0,
      address: body.address || {},
      timeline: [{ status: 'PLACED', at: new Date().toISOString(), note: 'Order placed and payment received' }],
      createdAt: new Date().toISOString()
    };

    if (method === 'wallet') walletAdd(me.id, -total, 'Order payment ' + order.id, { orderId: order.id });
    if (order.paymentStatus === 'paid') { tgNotifyPayment(order); }

    // referral credit on first successful order
    if (me.referredBy && !me.referralPaid) {
      const credit = Number(st.referralCredit || 20);
      const friend = db.users.find((x) => x.id === me.referredBy);
      walletAdd(me.id, credit, 'Referral welcome credit', { orderId: order.id });
      if (friend) walletAdd(friend.id, credit, 'Referral reward — ' + me.name + ' joined', { orderId: order.id });
      me.referralPaid = true;
      order.referralCredit = credit;
    }

    order.items.forEach((i) => { const pr = db.products.find((x) => x.id === i.productId); if (pr) pr.stock -= i.qty; });
    db.orders.unshift(order);
    db.carts[me.id] = [];
    notify(me.id, 'Order placed', order.id + ' confirmed. We will notify you when it ships.', 'order');
    saveDB();
    return json(res, 201, { order });
  }
  /* ---- Razorpay: order create (secret sirf server par) ---- */
  if (p === '/api/payments/razorpay/order' && m === 'POST') {
    if (!RZP_SECRET) return json(res, 500, { error: 'RAZORPAY_KEY_SECRET set nahi hai' });
    try {
      const amt = Math.round(Number(body.amount || 0) * 100);
      if (!amt || amt < 100) return json(res, 400, { error: 'Amount kam se kam Rs 1 hona chahiye' });
      const auth = 'Basic ' + Buffer.from(RZP_KEY + ':' + RZP_SECRET).toString('base64');
      const r = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: auth },
        body: JSON.stringify({ amount: amt, currency: 'INR', receipt: body.ref || '', notes: { ref: body.ref || '' } })
      });
      const j = await r.json();
      return json(res, r.ok ? 200 : 400, j);
    } catch (e) { return json(res, 500, { error: e.message }); }
  }

  /* ---- Razorpay: signature verify (payment confirm) ---- */
  if (p === '/api/payments/razorpay/verify' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Login required' });
    if (!RZP_SECRET) return json(res, 500, { error: 'RAZORPAY_KEY_SECRET set nahi hai' });
    const oid = String(body.razorpay_order_id || '');
    const pid = String(body.razorpay_payment_id || '');
    const sig = String(body.razorpay_signature || '');
    if (!oid || !pid || !sig) return json(res, 400, { error: 'Payment details adhoore hain' });
    const expected = crypto.createHmac('sha256', RZP_SECRET).update(oid + '|' + pid).digest('hex');
    if (expected !== sig) return json(res, 400, { error: 'Payment signature galat hai' });
    db.verifiedPayments = db.verifiedPayments || {};
    db.verifiedPayments[pid] = { userId: me.id, orderId: oid, at: new Date().toISOString() };
    save();
    audit(me, 'payment.verified', pid, oid, 'razorpay');
    return json(res, 200, { ok: true, paymentId: pid });
  }

  /* ---- Razorpay refund (admin) ---- */
  if (p === '/api/payments/razorpay/refund' && m === 'POST') {
    if (!me || me.role !== 'admin') return json(res, 403, { error: 'Admin only' });
    if (!RZP_SECRET) return json(res, 500, { error: 'RAZORPAY_KEY_SECRET set nahi hai' });
    const o = db.orders.find((x) => x.id === body.orderId);
    if (!o) return json(res, 404, { error: 'Order nahi mila' });
    if (!o.paymentId) return json(res, 400, { error: 'Is order ka Razorpay payment id nahi hai' });
    const amt = Math.round(Number(body.amount || o.total) * 100);
    try {
      const auth = 'Basic ' + Buffer.from(RZP_KEY + ':' + RZP_SECRET).toString('base64');
      const r = await fetch('https://api.razorpay.com/v1/payments/' + o.paymentId + '/refund', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: auth },
        body: JSON.stringify({ amount: amt, notes: { orderId: o.id } })
      });
      const j = await r.json();
      if (r.ok) {
        o.refunded = Math.round(((o.refunded || 0) + amt / 100) * 100) / 100;
        o.paymentStatus = o.refunded >= o.total ? 'refunded' : 'partially_refunded';
        o.timeline.push({ status: o.status, at: new Date().toISOString(), note: 'Refund to source: ' + (j.id || '') });
        saveDB();
        audit(me, 'payment.refund', o.id, String(amt), '');
      }
      return json(res, r.ok ? 200 : 400, j);
    } catch (e) { return json(res, 500, { error: e.message }); }
  }

  /* ---- Razorpay webhook: auto payment verification ---- */
  if (p === '/api/payments/razorpay/webhook' && m === 'POST') {
    if (!RZP_HOOK) return json(res, 500, { error: 'RAZORPAY_WEBHOOK_SECRET set nahi hai' });
    const sig = String(req.headers['x-razorpay-signature'] || '');
    const expected = crypto.createHmac('sha256', RZP_HOOK).update(req.rawBody || '').digest('hex');
    if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
      return json(res, 400, { error: 'signature mismatch' });
    }
    const ev = body.event || '';
    const pay = (body.payload && body.payload.payment && body.payload.payment.entity) || {};
    const notes = pay.notes || {};
    const ref = notes.ref || pay.receipt || '';
    const paid = ev === 'payment.captured' || ev === 'order.paid';
    if (paid && ref) {
      const o = db.orders.find((x) => x.paymentRef === ref);
      if (o) {
        o.paymentStatus = 'paid';
        o.paidAt = new Date().toISOString();
        o.paymentId = pay.id || '';
        o.timeline.push({ status: o.status, at: o.paidAt, note: 'Payment verified (Razorpay)' });
        if (o.userId) notify(o.userId, 'Payment received', 'Order ' + o.id + ' ka payment mil gaya.', 'order');
        saveDB();
      } else {
        db.pendingPayments = db.pendingPayments || {};
        db.pendingPayments[ref] = { paymentId: pay.id || '', amount: pay.amount || 0, at: new Date().toISOString() };
        saveDB();
      }
      audit(null, 'payment.verified', ref, ev, 'razorpay');
    }
    return json(res, 200, { ok: true });
  }

  if (p === '/api/orders' && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    return json(res, 200, { orders: db.orders.filter((o) => o.userId === me.id) });
  }
  mm = p.match(/^\/api\/orders\/([\w-]+)$/);
  if (mm && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    const o = db.orders.find((x) => x.id === mm[1] && x.userId === me.id);
    if (!o) return json(res, 404, { error: 'Order not found' });
    return json(res, 200, { order: o });
  }
  mm = p.match(/^\/api\/orders\/([\w-]+)\/cancel$/);
  if (mm && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    const o = db.orders.find((x) => x.id === mm[1] && x.userId === me.id);
    if (!o) return json(res, 404, { error: 'Order not found' });
    if (['SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED'].includes(o.status)) return json(res, 400, { error: 'This order can no longer be cancelled' });
    o.status = 'CANCELLED';
    o.paymentStatus = 'refund_initiated';
    o.timeline.push({ status: 'CANCELLED', at: new Date().toISOString(), note: 'Cancelled by customer' });
    o.items.forEach((i) => { const pr = db.products.find((x) => x.id === i.productId); if (pr) pr.stock += i.qty; });
    saveDB();
    return json(res, 200, { order: o });
  }

  /* ---------- wallet ---------- */
  if (p === '/api/wallet' && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    const tx = db.walletTx.filter((t) => t.userId === me.id).slice(0, 50);
    return json(res, 200, { balance: walletOf(me.id).balance, transactions: tx });
  }
  if (p === '/api/wallet/topup' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    const amt = Math.round(Number(body.amount || 0));
    if (!amt || amt < 10 || amt > 50000) return json(res, 400, { error: 'Enter an amount between 10 and 50000' });
    const pid = String(body.paymentId || '').trim();
    const bal = walletAdd(me.id, amt, 'Wallet top-up', pid ? { paymentId: pid } : {});
    notify(me.id, 'Wallet topped up', '\u20b9' + amt + ' added to your wallet.', 'wallet');
    saveDB();
    return json(res, 200, { balance: bal });
  }

  /* ---------- referral ---------- */
  if (p === '/api/referral' && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    const invited = db.users.filter((u) => u.referredBy === me.id).length;
    return json(res, 200, { code: me.referralCode, invited, credit: Number(db.settings.referralCredit || 20), referredBy: me.referredBy || '', used: !!me.referralPaid });
  }
  if (p === '/api/referral/apply' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    if (me.referralPaid) return json(res, 400, { error: 'Referral already used on this account' });
    const code = String(body.code || '').trim().toUpperCase();
    const owner = db.users.find((u) => (u.referralCode || '') === code);
    if (!owner) return json(res, 404, { error: 'Invalid referral code' });
    if (owner.id === me.id) return json(res, 400, { error: 'You cannot use your own code' });
    me.referredBy = owner.id;
    saveDB();
    return json(res, 200, { ok: true, credit: Number(db.settings.referralCredit || 20) });
  }

  /* ---------- notifications ---------- */
  if (p === '/api/notifications' && m === 'GET') {
    if (!me) return json(res, 200, { notifications: [], unread: 0 });
    const list = db.notifs.filter((n) => n.userId === me.id).slice(0, 60);
    return json(res, 200, { notifications: list, unread: list.filter((n) => !n.read).length });
  }
  if (p === '/api/notifications/read' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    db.notifs.forEach((n) => { if (n.userId === me.id) n.read = true; });
    saveDB();
    return json(res, 200, { ok: true });
  }

  /* ---------- helpdesk ---------- */
  if (p === '/api/tickets' && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    return json(res, 200, { tickets: db.tickets.filter((t) => t.userId === me.id) });
  }
  if (p === '/api/tickets' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    const subject = String(body.subject || '').trim();
    const message = String(body.message || '').trim();
    if (!subject || !message) return json(res, 400, { error: 'Subject and message are required' });
    const t = { id: 'TKT' + Date.now().toString().slice(-7), userId: me.id, userName: me.name, userEmail: me.email, orderId: body.orderId || '', subject, message, status: 'open', replies: [], createdAt: new Date().toISOString() };
    db.tickets.unshift(t);
    saveDB();
    return json(res, 201, { ticket: t });
  }
  mm = p.match(/^\/api\/tickets\/([\w-]+)\/reply$/);
  if (mm && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    const t = db.tickets.find((x) => x.id === mm[1] && x.userId === me.id);
    if (!t) return json(res, 404, { error: 'Ticket not found' });
    const txt = String(body.message || '').trim();
    if (!txt) return json(res, 400, { error: 'Message is required' });
    t.replies.push({ by: me.name, role: 'customer', text: txt, at: new Date().toISOString() });
    t.status = 'open';
    saveDB();
    return json(res, 200, { ticket: t });
  }

  /* ---------- refunds (customer) ---------- */
  if (p === '/api/refunds' && m === 'GET') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    return json(res, 200, { refunds: (db.refunds || []).filter((r) => r.userId === me.id) });
  }
  if (p === '/api/refunds' && m === 'POST') {
    if (!me) return json(res, 401, { error: 'Please login first' });
    const o = db.orders.find((x) => x.id === body.orderId && x.userId === me.id);
    if (!o) return json(res, 404, { error: 'Order not found' });
    const amount = Math.round(((o.total || 0) - (o.refunded || 0)) * 100) / 100;
    if (amount <= 0) return json(res, 400, { error: 'Is order ka refund pehle hi ho chuka hai' });
    const rf = { id: 'RF' + Date.now().toString().slice(-7), orderId: o.id, userId: me.id, userName: me.name, amount, reason: body.reason || '', status: 'pending', createdAt: new Date().toISOString() };
    if (!db.refunds) db.refunds = [];
    db.refunds.unshift(rf);
    saveDB();
    return json(res, 201, { refund: rf });
  }

  /* ================= ADMIN / OPERATOR ================= */
  if (p.startsWith('/api/admin')) {
    if (!me) return json(res, 401, { error: 'Please login' });
    if (me.role !== 'admin' && me.role !== 'operator') return json(res, 403, { error: 'Staff access only' });

    if (p === '/api/admin/session') return json(res, 200, { user: publicUser(me), permissions: ALL_PERMISSIONS, settings: db.settings });

    if (p === '/api/admin/stats') {
      if (!can(me, 'reports.view')) return json(res, 403, { error: 'No permission: reports.view' });
      const live = db.orders.filter((o) => o.status !== 'CANCELLED');
      const revenue = live.reduce((s, o) => s + o.total, 0);
      const today = new Date().toISOString().slice(0, 10);
      const todayOrders = live.filter((o) => (o.createdAt || '').slice(0, 10) === today);
      const byStatus = {};
      db.orders.forEach((o) => { byStatus[o.status] = (byStatus[o.status] || 0) + 1; });
      const units = {};
      live.forEach((o) => o.items.forEach((i) => { units[i.productId] = (units[i.productId] || 0) + i.qty; }));
      const top = Object.entries(units).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([id, qty]) => {
        const pr = db.products.find((x) => x.id === id);
        return { title: pr ? pr.title : id, qty, revenue: pr ? pr.price * qty : 0 };
      });
      const days = [];
      for (let i = 6; i >= 0; i--) {
        const d = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10);
        const os = live.filter((o) => (o.createdAt || '').slice(0, 10) === d);
        days.push({ day: d, orders: os.length, revenue: os.reduce((s, o) => s + o.total, 0) });
      }
      return json(res, 200, {
        revenue, orders: db.orders.length, customers: db.users.filter((u) => u.role === 'customer').length,
        products: db.products.length, lowStock: db.products.filter((x) => x.stock <= 10).length,
        todayOrders: todayOrders.length, todayRevenue: todayOrders.reduce((s, o) => s + o.total, 0),
        byStatus, top, days, recent: db.orders.slice(0, 6)
      });
    }

    /* products */
    if (p === '/api/admin/products' && m === 'GET') {
      if (!can(me, 'products.view')) return json(res, 403, { error: 'No permission: products.view' });
      const term = (q.get('q') || '').toLowerCase();
      let list = db.products.slice();
      if (term) list = list.filter((x) => (x.title + x.brand + x.sku).toLowerCase().includes(term));
      return json(res, 200, { products: list, categories: db.categories });
    }
    if (p === '/api/admin/products' && m === 'POST') {
      if (!can(me, 'products.edit')) return json(res, 403, { error: 'No permission: products.edit' });
      const cat = db.categories.find((c) => c.id === body.categoryId);
      const pr = {
        id: uid('prd'), title: body.title || 'Untitled', brand: body.brand || 'Generic',
        categoryId: body.categoryId || db.categories[0].id, category: cat ? cat.name : '',
        price: Number(body.price || 0), mrp: Number(body.mrp || body.price || 0),
        stock: Number(body.stock || 0), rating: Number(body.rating || 4.2),
        emoji: body.emoji || '📦', tint: body.tint || '#eef2f8', sku: body.sku || 'SKU' + Math.floor(Math.random() * 9000 + 1000),
        description: body.description || '', highlights: body.highlights || [], images: [], active: body.active !== false,
        createdAt: new Date().toISOString()
      };
      db.products.unshift(pr);
      audit(me, 'product.create', pr.title, 'SKU ' + pr.sku);
      return json(res, 201, { product: pr });
    }
    mm = p.match(/^\/api\/admin\/products\/([\w-]+)$/);
    if (mm && m === 'PATCH') {
      if (!can(me, 'products.edit')) return json(res, 403, { error: 'No permission: products.edit' });
      const pr = db.products.find((x) => x.id === mm[1]);
      if (!pr) return json(res, 404, { error: 'Product not found' });
      ['title', 'brand', 'categoryId', 'emoji', 'tint', 'sku', 'description', 'active'].forEach((k) => { if (body[k] !== undefined) pr[k] = body[k]; });
      ['price', 'mrp', 'stock', 'rating'].forEach((k) => { if (body[k] !== undefined) pr[k] = Number(body[k]); });
      if (body.categoryId) { const c = db.categories.find((x) => x.id === body.categoryId); if (c) pr.category = c.name; }
      audit(me, 'product.update', pr.title, JSON.stringify(Object.keys(body)));
      return json(res, 200, { product: pr });
    }
    if (mm && m === 'DELETE') {
      if (!can(me, 'products.edit')) return json(res, 403, { error: 'No permission: products.edit' });
      const i = db.products.findIndex((x) => x.id === mm[1]);
      if (i < 0) return json(res, 404, { error: 'Product not found' });
      const [removed] = db.products.splice(i, 1);
      audit(me, 'product.delete', removed.title, 'SKU ' + removed.sku);
      return json(res, 200, { ok: true });
    }

    /* orders */
    if (p === '/api/admin/orders' && m === 'GET') {
      if (!can(me, 'orders.view')) return json(res, 403, { error: 'No permission: orders.view' });
      let list = db.orders.slice();
      if (q.get('status')) list = list.filter((o) => o.status === q.get('status'));
      if (q.get('q')) { const t = q.get('q').toLowerCase(); list = list.filter((o) => (o.id + o.userName + o.userEmail).toLowerCase().includes(t)); }
      return json(res, 200, { orders: list });
    }
    mm = p.match(/^\/api\/admin\/orders\/([\w-]+)$/);
    if (mm && m === 'PATCH') {
      if (!can(me, 'orders.update')) return json(res, 403, { error: 'No permission: orders.update' });
      const o = db.orders.find((x) => x.id === mm[1]);
      if (!o) return json(res, 404, { error: 'Order not found' });
      const allowed = ['PLACED', 'PACKED', 'SHIPPED', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED', 'RETURNED'];
      if (body.paymentStatus) o.paymentStatus = String(body.paymentStatus);
      if (body.status && allowed.includes(body.status)) {
        if (body.status === 'CANCELLED' && o.status !== 'CANCELLED') o.items.forEach((i) => { const pr = db.products.find((x) => x.id === i.productId); if (pr) pr.stock += i.qty; });
        o.status = body.status;
        o.timeline.push({ status: body.status, at: new Date().toISOString(), note: body.note || 'Updated by ' + me.name });
      }
      audit(me, 'order.update', o.id, body.status || '');
      return json(res, 200, { order: o });
    }

    /* customers */
    if (p === '/api/admin/users' && m === 'GET') {
      if (!can(me, 'customers.view')) return json(res, 403, { error: 'No permission: customers.view' });
      const list = db.users.filter((u) => u.role === 'customer').map((u) => ({
        ...publicUser(u), orders: db.orders.filter((o) => o.userId === u.id).length,
        spent: db.orders.filter((o) => o.userId === u.id && o.status !== 'CANCELLED').reduce((s, o) => s + o.total, 0)
      }));
      return json(res, 200, { users: list });
    }
    mm = p.match(/^\/api\/admin\/users\/([\w-]+)$/);
    if (mm && m === 'PATCH') {
      if (!can(me, 'customers.edit')) return json(res, 403, { error: 'No permission: customers.edit' });
      const u2 = db.users.find((x) => x.id === mm[1]);
      if (!u2) return json(res, 404, { error: 'User not found' });
      if (u2.role === 'admin' && me.role !== 'admin') return json(res, 403, { error: 'Only admin can modify an admin account' });
      if (body.active !== undefined) u2.active = !!body.active;
      audit(me, 'user.update', u2.email, 'active=' + u2.active);
      return json(res, 200, { user: publicUser(u2) });
    }

    /* operators */
    if (p === '/api/admin/operators' && m === 'GET') {
      if (!can(me, 'operators.manage')) return json(res, 403, { error: 'No permission: operators.manage' });
      return json(res, 200, { operators: db.users.filter((u) => u.role === 'operator' || u.role === 'admin').map(publicUser), permissions: ALL_PERMISSIONS });
    }
    if (p === '/api/admin/operators' && m === 'POST') {
      if (!can(me, 'operators.manage')) return json(res, 403, { error: 'No permission: operators.manage' });
      const { name, email, password, permissions } = body;
      if (!name || !email || !password) return json(res, 400, { error: 'Name, email and password are required' });
      if (String(password).length < 4) return json(res, 400, { error: 'Password must be at least 4 characters' });
      if (db.users.some((x) => x.email.toLowerCase() === String(email).toLowerCase())) return json(res, 409, { error: 'Email already in use' });
      const hp = hashPwd(password);
      const op = { id: uid('usr'), name, email: String(email).toLowerCase(), phone: body.phone || '', ...hp, role: 'operator', permissions: Array.isArray(permissions) ? permissions.filter((x) => ALL_PERMISSIONS.some((p3) => p3.key === x)) : [], active: true, createdAt: new Date().toISOString() };
      db.users.push(op);
      audit(me, 'operator.create', op.email, (op.permissions || []).join(','));
      return json(res, 201, { operator: publicUser(op) });
    }
    mm = p.match(/^\/api\/admin\/operators\/([\w-]+)$/);
    if (mm && m === 'PATCH') {
      if (!can(me, 'operators.manage')) return json(res, 403, { error: 'No permission: operators.manage' });
      const op = db.users.find((x) => x.id === mm[1]);
      if (!op) return json(res, 404, { error: 'Operator not found' });
      if (op.role === 'admin' && me.role !== 'admin') return json(res, 403, { error: 'Only an admin can change an admin account' });
      if (Array.isArray(body.permissions)) op.permissions = body.permissions.filter((x) => ALL_PERMISSIONS.some((p3) => p3.key === x));
      if (body.name) op.name = body.name;
      if (body.active !== undefined) op.active = !!body.active;
      if (body.password) { const h = hashPwd(body.password); op.salt = h.salt; op.hash = h.hash; }
      audit(me, 'operator.update', op.email, 'active=' + op.active + ' perms=' + (op.permissions || []).length);
      return json(res, 200, { operator: publicUser(op) });
    }
    if (mm && m === 'DELETE') {
      if (!can(me, 'operators.manage')) return json(res, 403, { error: 'No permission: operators.manage' });
      const op = db.users.find((x) => x.id === mm[1]);
      if (!op || op.role === 'admin') return json(res, 400, { error: 'Cannot delete this account' });
      db.users = db.users.filter((x) => x.id !== op.id);
      audit(me, 'operator.delete', op.email, '');
      return json(res, 200, { ok: true });
    }

    /* coupons */
    if (p === '/api/admin/coupons' && m === 'GET') {
      if (!can(me, 'coupons.manage')) return json(res, 403, { error: 'No permission: coupons.manage' });
      return json(res, 200, { coupons: db.coupons });
    }
    if (p === '/api/admin/coupons' && m === 'POST') {
      if (!can(me, 'coupons.manage')) return json(res, 403, { error: 'No permission: coupons.manage' });
      const c = { id: uid('cpn'), code: String(body.code || '').toUpperCase(), type: body.type === 'flat' ? 'flat' : 'percent', value: Number(body.value || 0), minOrder: Number(body.minOrder || 0), maxDiscount: Number(body.maxDiscount || 0), active: body.active !== false, expiry: body.expiry || '' };
      if (!c.code) return json(res, 400, { error: 'Coupon code required' });
      db.coupons.push(c);
      audit(me, 'coupon.create', c.code, c.type + ' ' + c.value);
      return json(res, 201, { coupon: c });
    }
    mm = p.match(/^\/api\/admin\/coupons\/([\w-]+)$/);
    if (mm && m === 'PATCH') {
      if (!can(me, 'coupons.manage')) return json(res, 403, { error: 'No permission: coupons.manage' });
      const c = db.coupons.find((x) => x.id === mm[1]);
      if (!c) return json(res, 404, { error: 'Coupon not found' });
      Object.assign(c, { code: body.code ? String(body.code).toUpperCase() : c.code, type: body.type || c.type, value: body.value !== undefined ? Number(body.value) : c.value, minOrder: body.minOrder !== undefined ? Number(body.minOrder) : c.minOrder, maxDiscount: body.maxDiscount !== undefined ? Number(body.maxDiscount) : c.maxDiscount, active: body.active !== undefined ? !!body.active : c.active, expiry: body.expiry !== undefined ? body.expiry : c.expiry });
      audit(me, 'coupon.update', c.code, 'active=' + c.active);
      return json(res, 200, { coupon: c });
    }
    if (mm && m === 'DELETE') {
      if (!can(me, 'coupons.manage')) return json(res, 403, { error: 'No permission: coupons.manage' });
      db.coupons = db.coupons.filter((x) => x.id !== mm[1]);
      audit(me, 'coupon.delete', mm[1], '');
      return json(res, 200, { ok: true });
    }

    /* categories + banners */
    if (p === '/api/admin/catalog' && m === 'GET') {
      return json(res, 200, { categories: db.categories, banners: db.banners });
    }
    if (p === '/api/admin/categories' && m === 'POST') {
      if (!can(me, 'catalog.manage')) return json(res, 403, { error: 'No permission: catalog.manage' });
      const c = { id: uid('cat'), name: body.name || 'New category', icon: body.icon || '📦', slug: String(body.name || 'cat').toLowerCase().replace(/[^a-z0-9]+/g, '-') };
      db.categories.push(c);
      audit(me, 'category.create', c.name, '');
      return json(res, 201, { category: c });
    }
    mm = p.match(/^\/api\/admin\/categories\/([\w-]+)$/);
    if (mm && m === 'DELETE') {
      if (!can(me, 'catalog.manage')) return json(res, 403, { error: 'No permission: catalog.manage' });
      db.categories = db.categories.filter((x) => x.id !== mm[1]);
      audit(me, 'category.delete', mm[1], '');
      return json(res, 200, { ok: true });
    }
    if (p === '/api/admin/banners' && m === 'POST') {
      if (!can(me, 'catalog.manage')) return json(res, 403, { error: 'No permission: catalog.manage' });
      const b = { id: uid('bnr'), title: body.title || '', subtitle: body.subtitle || '', color: body.color || '#1f6feb', link: body.link || '', active: body.active !== false };
      db.banners.push(b);
      audit(me, 'banner.create', b.title, '');
      return json(res, 201, { banner: b });
    }
    mm = p.match(/^\/api\/admin\/banners\/([\w-]+)$/);
    if (mm && m === 'DELETE') {
      if (!can(me, 'catalog.manage')) return json(res, 403, { error: 'No permission: catalog.manage' });
      db.banners = db.banners.filter((x) => x.id !== mm[1]);
      audit(me, 'banner.delete', mm[1], '');
      return json(res, 200, { ok: true });
    }

    /* settings */
    if (p === '/api/admin/settings' && m === 'PATCH') {
      if (!can(me, 'settings.manage')) return json(res, 403, { error: 'No permission: settings.manage' });
      ['storeName', 'supportEmail', 'supportPhone', 'tagline', 'currency'].forEach((k) => { if (body[k] !== undefined) db.settings[k] = body[k]; });
      ['freeShippingAbove', 'shippingFee', 'platformFee', 'gstPercent', 'referralCredit'].forEach((k) => { if (body[k] !== undefined) db.settings[k] = Number(body[k]); });
      if (body.upiVpa !== undefined) db.settings.upiVpa = String(body.upiVpa || '').trim().slice(0, 60);
      audit(me, 'settings.update', 'store', JSON.stringify(Object.keys(body)));
      return json(res, 200, { settings: db.settings });
    }

    /* roles */
    if (p === '/api/admin/roles' && m === 'GET') {
      return json(res, 200, { roles: ROLES });
    }

    /* refunds */
    mm = p.match(/^\/api\/admin\/orders\/([\w-]+)\/refund$/);
    if (mm && m === 'POST') {
      if (!can(me, 'refunds.manage')) return json(res, 403, { error: 'No permission: refunds.manage' });
      const o = db.orders.find((x) => x.id === mm[1]);
      if (!o) return json(res, 404, { error: 'Order not found' });
      const amount = Math.round(Number(body.amount || 0) * 100) / 100;
      if (!amount || amount <= 0) return json(res, 400, { error: 'Enter a refund amount' });
      if (amount > o.total - (o.refunded || 0)) return json(res, 400, { error: 'Refund is more than the remaining amount' });
      o.refunded = Math.round(((o.refunded || 0) + amount) * 100) / 100;
      o.paymentStatus = o.refunded >= o.total ? 'refunded' : 'partially_refunded';
      o.timeline.push({ status: o.status, at: new Date().toISOString(), note: 'Refund of \u20b9' + amount + ' issued by ' + me.name });
      if (body.to === 'source') {
        notify(o.userId, 'Refund processed', '\u20b9' + amount + ' refunded to your original payment method for ' + o.id, 'refund');
      } else {
        walletAdd(o.userId, amount, 'Refund for order ' + o.id, { orderId: o.id });
        notify(o.userId, 'Refund credited to wallet', '\u20b9' + amount + ' added to your wallet for ' + o.id, 'refund');
      }
      audit(me, 'order.refund', o.id, '\u20b9' + amount + ' to ' + (body.to || 'wallet') + (body.reason ? ' — ' + body.reason : ''));
      saveDB();
      return json(res, 200, { order: o });
    }

    /* wallet adjustment */
    mm = p.match(/^\/api\/admin\/users\/([\w-]+)\/wallet$/);
    if (mm && m === 'POST') {
      if (!can(me, 'wallet.manage')) return json(res, 403, { error: 'No permission: wallet.manage' });
      const u2 = db.users.find((x) => x.id === mm[1]);
      if (!u2) return json(res, 404, { error: 'User not found' });
      const amount = Math.round(Number(body.amount || 0) * 100) / 100;
      const reason = String(body.reason || '').trim();
      if (!amount) return json(res, 400, { error: 'Enter an amount' });
      if (!reason) return json(res, 400, { error: 'A reason is required for wallet adjustments' });
      const bal = walletAdd(u2.id, amount, reason + ' (by ' + me.name + ')', {});
      notify(u2.id, 'Wallet updated', (amount > 0 ? '\u20b9' + amount + ' credited' : '\u20b9' + Math.abs(amount) + ' debited') + ' — ' + reason, 'wallet');
      audit(me, 'wallet.adjust', u2.email, (amount > 0 ? '+' : '') + amount + ' — ' + reason);
      saveDB();
      return json(res, 200, { balance: bal });
    }

    /* finance export */
    if (p === '/api/admin/export/orders.csv' && m === 'GET') {
      if (!can(me, 'exports.view')) return json(res, 403, { error: 'No permission: exports.view' });
      const rows = [['Order ID', 'Invoice', 'Date', 'Customer', 'Email', 'Items', 'Subtotal', 'Platform Fee', 'GST', 'Delivery', 'Discount', 'Total', 'Refunded', 'Payment', 'Payment Status', 'Status']];
      db.orders.forEach((o) => {
        rows.push([o.id, o.invoiceNo || '', (o.createdAt || '').slice(0, 10), o.userName, o.userEmail, o.items.length,
          o.subtotal, o.platformFee || 0, o.gst || 0, o.shipping || 0, o.discount || 0, o.total, o.refunded || 0,
          o.paymentMethod, o.paymentStatus, o.status]);
      });
      const csv = rows.map((r) => r.map((c) => '"' + String(c == null ? '' : c).replace(/"/g, '""') + '"').join(',')).join('\n');
      audit(me, 'export.orders', 'orders.csv', rows.length - 1 + ' rows');
      return text(res, 200, csv, 'text/csv; charset=utf-8');
    }

    /* refunds */
    if (p === '/api/admin/refunds' && m === 'GET') {
      if (!can(me, 'refunds.manage')) return json(res, 403, { error: 'No permission: refunds.manage' });
      return json(res, 200, { refunds: db.refunds || [] });
    }
    mm = p.match(/^\/api\/admin\/refunds\/([\w-]+)$/);
    if (mm && m === 'PATCH') {
      if (!can(me, 'refunds.manage')) return json(res, 403, { error: 'No permission: refunds.manage' });
      const rf = (db.refunds || []).find((x) => x.id === mm[1]);
      if (!rf) return json(res, 404, { error: 'Refund request not found' });
      rf.status = body.status === 'approved' ? 'approved' : 'rejected';
      rf.decidedAt = new Date().toISOString();
      rf.decidedBy = me.name;
      if (rf.status === 'approved') {
        const o = db.orders.find((x) => x.id === rf.orderId);
        const already = (o && o.refunded) || 0;
        const give = Math.max(0, Math.min(rf.amount, ((o && o.total) || 0) - already));
        walletAdd(rf.userId, give, 'Refund approved for ' + rf.orderId, { orderId: rf.orderId });
        if (o) { o.refunded = Math.round((already + give) * 100) / 100; o.paymentStatus = o.refunded >= o.total ? 'refunded' : 'partially_refunded'; }
        notify(rf.userId, 'Refund approved', '\u20b9' + give + ' wallet me aa gaye (' + rf.orderId + ')', 'refund');
      } else {
        notify(rf.userId, 'Refund request rejected', 'Order ' + rf.orderId + (body.note ? ' — ' + body.note : ''), 'refund');
      }
      audit(me, 'refund.' + rf.status, rf.id, '');
      saveDB();
      return json(res, 200, { ok: true });
    }

    /* broadcast */
    if (p === '/api/admin/broadcast' && m === 'POST') {
      if (!can(me, 'broadcast.manage')) return json(res, 403, { error: 'No permission: broadcast.manage' });
      const title = String(body.title || '').trim();
      const msg = String(body.body || '').trim();
      if (!title || !msg) return json(res, 400, { error: 'Title and message are required' });
      const targets = db.users.filter((u) => u.role === 'customer' && u.active !== false);
      targets.forEach((u) => notify(u.id, title, msg, 'broadcast'));
      audit(me, 'broadcast.send', title, targets.length + ' customers');
      saveDB();
      return json(res, 200, { sent: targets.length });
    }

    /* helpdesk desk */
    if (p === '/api/admin/tickets' && m === 'GET') {
      if (!can(me, 'support.manage') && me.role !== 'admin') return json(res, 403, { error: 'No permission: support.manage' });
      return json(res, 200, { tickets: db.tickets });
    }
    mm = p.match(/^\/api\/admin\/tickets\/([\w-]+)$/);
    if (mm && m === 'PATCH') {
      if (!can(me, 'support.manage') && me.role !== 'admin') return json(res, 403, { error: 'No permission: support.manage' });
      const t = db.tickets.find((x) => x.id === mm[1]);
      if (!t) return json(res, 404, { error: 'Ticket not found' });
      if (body.reply) {
        t.replies.push({ by: me.name, role: 'staff', text: String(body.reply), at: new Date().toISOString() });
        notify(t.userId, 'Support replied to ' + t.id, String(body.reply).slice(0, 120), 'support');
        t.status = 'answered';
      }
      if (body.status) t.status = body.status;
      audit(me, 'ticket.update', t.id, body.status || 'reply');
      saveDB();
      return json(res, 200, { ticket: t });
    }

    /* audit log */
    if (p === '/api/admin/audit' && m === 'GET') {
      if (me.role !== 'admin' && !can(me, 'operators.manage')) return json(res, 403, { error: 'No permission' });
      return json(res, 200, { log: db.audit.slice(0, 200) });
    }
  }

  return json(res, 404, { error: 'Not found' });
}

/* ---------------- static ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
function serveStatic(req, res, p) {
  if (p === '/' || p === '') { res.writeHead(302, { Location: '/store/' }); return res.end(); }
  if (!p.startsWith('/')) p = '/' + p;
  if (p.endsWith('/')) p += 'index.html';
  const file = path.join(PUBLIC, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end('Forbidden'); }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}

/* ---------------- boot ---------------- */
(async function bootServer() {
loadDB();
if (FB_URL) {
  const remote = await fbLoad();
  if (remote && Array.isArray(remote.users) && remote.users.length) {
    db = remote;
    migrate();
    console.log('[firebase] loaded ' + db.users.length + ' users, ' + db.products.length + ' products, ' + db.orders.length + ' orders from ' + FB_URL);
  } else {
    console.log('[firebase] no data yet at ' + FB_URL + ' — seeding and pushing');
    saveDB();
  }
}
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, PUT, DELETE, OPTIONS');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (u.pathname.startsWith('/api/')) {
    api(req, res, u).catch((e) => { console.error(e); json(res, 500, { error: 'Server error' }); });
  } else {
    serveStatic(req, res, u.pathname);
  }
}).listen(PORT, () => {
  console.log('ShopKart server running on http://localhost:' + PORT);
  console.log('  Data store : ' + (FB_URL ? 'Firebase RTDB (' + FB_URL + '/' + FB_PATH + ')' : 'local file ' + DB_FILE));
  console.log('  Storefront : http://localhost:' + PORT + '/store/');
  console.log('  Admin      : http://localhost:' + PORT + '/admin/');
  if (process.env.ADMIN_PASSWORD) console.log('  Admin login: admin@shopkart.in (password from ADMIN_PASSWORD)');
  else console.log('  Admin: pehla account app se banao (first signup = admin)');
});
})();
