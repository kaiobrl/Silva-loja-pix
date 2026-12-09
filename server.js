// language: JavaScript, file: server.js, runtime: Node 18+
// MARÉ — catálogo, sacola e checkout integrado.
// Pagamento: Mercado Pago Checkout Pro ou demo local.
import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3000);
const baseUrl = (process.env.BASE_URL || `http://localhost:${port}`).replace(/\/$/, '');

const mpAccessToken = process.env.MERCADO_PAGO_ACCESS_TOKEN?.trim() || '';
const mpPublicKey = process.env.MERCADO_PAGO_PUBLIC_KEY?.trim() || '';
const mpWebhookSecret = process.env.MERCADO_PAGO_WEBHOOK_SECRET?.trim() || '';
const mpSandbox = process.env.MERCADO_PAGO_SANDBOX !== 'false';
const mpApi = 'https://api.mercadopago.com';

const gateway = mpAccessToken ? 'mercadopago' : 'demo';

const adminPassword = process.env.ADMIN_PASSWORD?.trim() || '';
const ADMIN_COOKIE = 'mare_admin';
const ADMIN_SESSION_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;

const store = JSON.parse(await readFile(path.join(root, 'data/store.json'), 'utf8'));
const products = JSON.parse(await readFile(path.join(root, 'data/products.json'), 'utf8'));
const catalog = new Map(products.map((product) => [product.id, product]));
const shipping = { free_threshold_cents: 0, fee_cents: 0 };
const ordersFile = path.join(root, 'data/orders.json');

let orders = {};
if (existsSync(ordersFile)) {
  try {
    orders = JSON.parse(await readFile(ordersFile, 'utf8'));
  } catch {
    orders = {};
  }
}

let writeQueue = Promise.resolve();
function saveOrders() {
  const snapshot = JSON.stringify(orders, null, 2);
  writeQueue = writeQueue.then(() => writeFile(ordersFile, snapshot));
  return writeQueue;
}

function normalizeItems(raw) {
  if (!Array.isArray(raw)) return [];
  const merged = new Map();
  for (const entry of raw.slice(0, 50)) {
    const id = String(entry?.id ?? '');
    const qty = Math.floor(Number(entry?.qty));
    if (!catalog.has(id) || !Number.isFinite(qty) || qty < 1) continue;
    merged.set(id, Math.min(10, (merged.get(id) || 0) + qty));
  }
  return [...merged].map(([id, qty]) => {
    const product = catalog.get(id);
    return {
      id: product.id,
      name: product.name,
      price_cents: product.price_cents,
      image: product.image,
      qty,
    };
  });
}

function normalizeCustomer(raw) {
  const name = String(raw?.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
  const phone = String(raw?.phone ?? '').replace(/\D/g, '').slice(0, 11);
  const address = String(raw?.address ?? '').trim().replace(/\s+/g, ' ').slice(0, 300);

  if (name.length < 2) return { error: 'Informe seu nome completo.' };
  if (phone.length < 10 || phone.length > 11) return { error: 'Informe um telefone válido com DDD.' };
  if (address.length < 5) return { error: 'Informe o endereço de entrega.' };

  return { customer: { name, phone, address } };
}

function mpPayer(customer) {
  const [firstName, ...rest] = customer.name.split(' ');
  return {
    name: firstName,
    ...(rest.length ? { surname: rest.join(' ') } : {}),
    phone: {
      area_code: customer.phone.slice(0, 2),
      number: customer.phone.slice(2),
    },
  };
}

function totals(items) {
  const subtotal_cents = items.reduce((sum, item) => sum + item.price_cents * item.qty, 0);
  const shipping_cents =
    subtotal_cents === 0 || subtotal_cents >= shipping.free_threshold_cents ? 0 : shipping.fee_cents;
  return { subtotal_cents, shipping_cents, total_cents: subtotal_cents + shipping_cents };
}

function publicOrder(order) {
  return {
    id: order.id,
    status: order.status,
    mode: order.mode,
    items: order.items,
    subtotal_cents: order.subtotal_cents,
    shipping_cents: order.shipping_cents,
    total_cents: order.total_cents,
    created_at: order.created_at,
    paid_at: order.paid_at ?? null,
  };
}

function markPaid(order) {
  if (order.status === 'paid') return false;
  order.status = 'paid';
  order.paid_at = new Date().toISOString();
  return true;
}

// ---------- Mercado Pago ----------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Falha de rede/DNS na API do MP é intermitente — tenta de novo antes de derrubar o checkout.
async function mpRequest(endpoint, options = {}, attempt = 1) {
  let response;
  try {
    response = await fetch(`${mpApi}${endpoint}`, {
      ...options,
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: `Bearer ${mpAccessToken}`,
        'Content-Type': 'application/json',
        ...options.headers,
      },
    });
  } catch (error) {
    if (attempt < 3) {
      await sleep(attempt * 400);
      return mpRequest(endpoint, options, attempt + 1);
    }
    const cause = error.cause?.code || error.cause?.message || error.name || 'sem detalhe';
    throw new Error(`Mercado Pago indisponível (${cause})`);
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.message || data.error || `Mercado Pago HTTP ${response.status}`);
  }
  return data;
}

async function fetchMpPayment(paymentId) {
  return mpRequest(`/v1/payments/${encodeURIComponent(paymentId)}`);
}

async function findApprovedMpPayment(orderId) {
  const query = new URLSearchParams({
    external_reference: orderId,
    sort: 'date_created',
    criteria: 'desc',
    limit: '10',
  });
  const result = await mpRequest(`/v1/payments/search?${query}`);
  return (result.results || []).find((payment) => payment.status === 'approved') || null;
}

async function settleMpPayment(payment) {
  if (payment?.status !== 'approved') return false;
  const order = orders[payment.external_reference];
  if (!order || order.mode !== 'mercadopago') return false;

  order.mp_payment_id = payment.id;
  order.mp_payment_status = payment.status;
  order.mp_payment_status_detail = payment.status_detail ?? null;
  order.mp_payment_method = payment.payment_method_id ?? null;

  const changed = markPaid(order);
  await saveOrders();
  return changed;
}

// Assinatura opcional do webhook: só valida se MP_WEBHOOK_SECRET existir.
function verifyMpSignature(req) {
  if (!mpWebhookSecret) return true;

  const signature = req.headers['x-signature'];
  const requestId = req.headers['x-request-id'];
  const dataId = req.query['data.id'] || req.body?.data?.id;
  if (!signature || !requestId || !dataId) return false;

  const parts = String(signature).split(',').map((part) => part.trim());
  const ts = parts.find((part) => part.startsWith('ts='))?.slice(3);
  const v1 = parts.find((part) => part.startsWith('v1='))?.slice(3);
  if (!ts || !v1) return false;

  const manifest = `id:${dataId};request-id:${requestId};ts:${ts};`;
  const expected = createHmac('sha256', mpWebhookSecret).update(manifest).digest('hex');
  const received = Buffer.from(v1, 'hex');
  const computed = Buffer.from(expected, 'hex');

  return received.length === computed.length && timingSafeEqual(received, computed);
}

// ---------- Admin ----------

const loginAttempts = new Map();

function parseCookies(req) {
  const header = req.headers.cookie;
  if (!header) return {};
  const cookies = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      cookies[key] = part.slice(index + 1).trim();
    }
  }
  return cookies;
}

function adminSignature(expiresAt) {
  return createHmac('sha256', adminPassword).update(`mare-admin:${expiresAt}`).digest('hex');
}

function adminCookie(expiresAt) {
  const secure = baseUrl.startsWith('https://') ? '; Secure' : '';
  const maxAge = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000));
  return `${ADMIN_COOKIE}=${expiresAt}.${adminSignature(expiresAt)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}

function isAdmin(req) {
  if (!adminPassword) return false;
  const raw = parseCookies(req)[ADMIN_COOKIE];
  if (!raw) return false;

  const [expiresRaw, signature] = raw.split('.');
  const expiresAt = Number(expiresRaw);
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return false;

  const expected = Buffer.from(adminSignature(expiresAt), 'hex');
  const received = Buffer.from(String(signature || ''), 'hex');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

function passwordMatches(candidate) {
  if (!adminPassword) return false;
  const salt = 'mare-admin-password';
  const expected = createHmac('sha256', salt).update(adminPassword).digest();
  const received = createHmac('sha256', salt).update(String(candidate ?? '')).digest();
  return timingSafeEqual(received, expected);
}

function loginBlocked(ip) {
  const entry = loginAttempts.get(ip);
  return Boolean(entry && entry.resetAt > Date.now() && entry.count >= LOGIN_MAX_ATTEMPTS);
}

function registerLoginFailure(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

// ---------- App ----------

const app = express();
app.set('trust proxy', 1);

app.use(express.json({ limit: '32kb' }));

app.post('/api/webhook/mercadopago', async (req, res) => {
  if (!mpAccessToken) return res.status(503).json({ error: 'Mercado Pago não configurado.' });
  if (!verifyMpSignature(req)) return res.status(401).json({ error: 'Assinatura inválida.' });

  const type = req.query.type || req.query.topic || req.body?.type;
  const paymentId = req.query['data.id'] || req.query.id || req.body?.data?.id;

  if (!paymentId || (type && type !== 'payment')) return res.json({ received: true });

  try {
    const payment = await fetchMpPayment(paymentId);
    await settleMpPayment(payment);
    res.json({ received: true });
  } catch (error) {
    console.error('[mercadopago webhook]', error.message);
    res.status(500).json({ error: 'Falha ao consultar o pagamento.' });
  }
});

app.use(express.static(path.join(root, 'public')));

app.get('/api/store', (req, res) => {
  res.json({
    name: store.name,
    tagline: store.tagline,
    currency: store.currency,
    shipping,
    payment_mode: gateway,
    ...(mpAccessToken && { public_key: mpPublicKey }),
    products,
  });
});

app.get(['/admin', '/admin/'], (req, res) => {
  res.set('X-Robots-Tag', 'noindex, nofollow');
  res.sendFile(path.join(root, 'public/admin.html'));
});

app.get('/api/admin/session', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
  res.json({ authenticated: isAdmin(req), configured: Boolean(adminPassword) });
});

app.post('/api/admin/login', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });

  if (!adminPassword) {
    return res.status(503).json({ error: 'Painel não configurado. Defina ADMIN_PASSWORD na .env.' });
  }

  const ip = req.ip || 'desconhecido';
  if (loginBlocked(ip)) {
    return res.status(429).json({ error: 'Muitas tentativas. Tente novamente em 15 minutos.' });
  }

  if (!passwordMatches(req.body?.password)) {
    registerLoginFailure(ip);
    return res.status(401).json({ error: 'Senha incorreta.' });
  }

  loginAttempts.delete(ip);
  const expiresAt = Date.now() + ADMIN_SESSION_MS;
  res.setHeader('Set-Cookie', adminCookie(expiresAt));
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  const secure = baseUrl.startsWith('https://') ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${ADMIN_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`);
  res.json({ ok: true });
});

app.get('/api/admin/orders', (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
  if (!isAdmin(req)) return res.status(401).json({ error: 'Não autenticado.' });

  const list = Object.values(orders)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
    .map((order) => ({
      id: order.id,
      created_at: order.created_at,
      status: order.status,
      mode: order.mode,
      customer: order.customer ?? null,
      items: order.items,
      subtotal_cents: order.subtotal_cents,
      shipping_cents: order.shipping_cents,
      total_cents: order.total_cents,
      paid_at: order.paid_at ?? null,
      mp_preference_id: order.mp_preference_id ?? null,
      mp_payment_id: order.mp_payment_id ?? null,
      mp_payment_status: order.mp_payment_status ?? null,
      mp_payment_status_detail: order.mp_payment_status_detail ?? null,
      mp_payment_method: order.mp_payment_method ?? null,
    }));

  res.json({ orders: list });
});

app.post('/api/checkout', async (req, res) => {
  const items = normalizeItems(req.body?.items);
  if (!items.length) return res.status(400).json({ error: 'Seu carrinho está vazio.' });

  const customerResult = normalizeCustomer(req.body?.customer);
  if (customerResult.error) return res.status(400).json({ error: customerResult.error });
  const customer = customerResult.customer;

  const order = {
    id: randomUUID(),
    created_at: new Date().toISOString(),
    status: 'pending',
    mode: gateway,
    customer,
    items,
    ...totals(items),
  };
  orders[order.id] = order;
  await saveOrders();

  if (gateway === 'demo') {
    return res.json({ url: `/checkout.html?order=${order.id}`, order_id: order.id });
  }

  if (gateway === 'mercadopago') {
    try {
      const mpItems = order.items.map((item) => ({
        id: item.id,
        title: item.name,
        quantity: item.qty,
        unit_price: Math.round(item.price_cents) / 100,
        currency_id: store.currency,
      }));

      if (order.shipping_cents > 0) {
        mpItems.push({
          id: 'frete-padrao',
          title: 'Frete padrão',
          quantity: 1,
          unit_price: Math.round(order.shipping_cents) / 100,
          currency_id: store.currency,
        });
      }

      const preference = await mpRequest('/checkout/preferences', {
        method: 'POST',
        body: JSON.stringify({
          items: mpItems,
          external_reference: order.id,
          payer: mpPayer(customer),
          metadata: {
            customer_name: customer.name.slice(0, 200),
            customer_phone: customer.phone,
            customer_address: customer.address.slice(0, 250),
          },
          notification_url: `${baseUrl}/api/webhook/mercadopago`,
          statement_descriptor: 'MARE',
          back_urls: {
            success: `${baseUrl}/sucesso.html?order=${order.id}`,
            failure: `${baseUrl}/?cancelado=1`,
            pending: `${baseUrl}/sucesso.html?order=${order.id}`,
          },
          ...(baseUrl.startsWith('https://') ? { auto_return: 'approved' } : {}),
        }),
      });

      order.mp_preference_id = preference.id;
      await saveOrders();

      // Checkout Pro: sandbox_init_point está depreciado e cai em "Tivemos um problema".
      // Com credenciais de teste, o próprio init_point redireciona para o sandbox.
      const checkoutUrl = preference.init_point;
      if (!checkoutUrl) throw new Error('preferência sem URL de checkout');

      return res.json({ url: checkoutUrl, order_id: order.id });
    } catch (error) {
      console.error('[mercadopago]', error.message);
      return res.status(502).json({ error: 'Não foi possível iniciar o pagamento. Tente novamente.' });
    }
  }

  return res.status(500).json({ error: 'Gateway de pagamento não configurado.' });
});

app.get('/api/orders/:id', async (req, res) => {
  const order = orders[req.params.id];
  if (!order) return res.status(404).json({ error: 'Pedido não encontrado.' });

  if (order.mode === 'mercadopago' && order.status === 'pending' && mpAccessToken) {
    try {
      const paymentId = typeof req.query.payment_id === 'string' ? req.query.payment_id : '';
      const payment = paymentId ? await fetchMpPayment(paymentId) : await findApprovedMpPayment(order.id);
      if (payment && payment.external_reference === order.id) {
        await settleMpPayment(payment);
      }
    } catch {
      // o webhook ainda pode confirmar
    }
  }

  res.json(publicOrder(order));
});

// Pagamento simulado do modo demo — inativo quando há gateway configurado.
app.post('/api/demo/pay', async (req, res) => {
  const order = orders[String(req.body?.order ?? '')];
  if (!order || order.mode !== 'demo') return res.status(404).json({ error: 'Pedido não encontrado.' });

  if (order.status !== 'paid') {
    await new Promise((resolve) => setTimeout(resolve, 700));
    markPaid(order);
    await saveOrders();
  }

  res.json({ ok: true });
});

app.use((req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));

app.listen(port, () => {
  const label = {
    mercadopago: mpSandbox ? 'Mercado Pago (sandbox)' : 'Mercado Pago (produção)',
    demo: 'demo (sem gateway configurado)',
  }[gateway];
  console.log(`${store.name} no ar em ${baseUrl} — pagamento: ${label}`);
});
