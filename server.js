// language: JavaScript, file: server.js, runtime: Node 18+
// MARÉ — catálogo, sacola e checkout integrado.
// Pagamento: Mercado Pago Checkout Pro ou demo local.
import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 3000);
const baseUrl = (process.env.BASE_URL || `http://localhost:${port}`).replace(/\/$/, '');

// trust proxy só quando houver um proxy real na frente; caso contrário req.ip
// pode ser falsificado via X-Forwarded-For e burlar os limites por IP.
function resolveTrustProxy(value) {
  const raw = String(value ?? '').trim();
  if (!raw || raw === 'false') return false;
  if (raw === 'true') return true;
  const hops = Number(raw);
  if (Number.isInteger(hops) && hops >= 0) return hops;
  return raw; // ex.: "loopback, 10.0.0.0/8"
}
const trustProxy = resolveTrustProxy(process.env.TRUST_PROXY);

const mpAccessToken = process.env.MERCADO_PAGO_ACCESS_TOKEN?.trim() || '';
const mpPublicKey = process.env.MERCADO_PAGO_PUBLIC_KEY?.trim() || '';
const mpWebhookSecret = process.env.MERCADO_PAGO_WEBHOOK_SECRET?.trim() || '';
const mpSandbox = process.env.MERCADO_PAGO_SANDBOX !== 'false';
const mp3ds = process.env.MERCADO_PAGO_3DS !== 'false';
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
    const parsed = JSON.parse(await readFile(ordersFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('formato inesperado');
    }
    orders = parsed;
  } catch (error) {
    // Não apaga pedidos: preserva o arquivo inválido para inspeção manual.
    const backup = `${ordersFile}.corrupt-${Date.now()}`;
    try {
      await rename(ordersFile, backup);
      console.error(`[pedidos] ${ordersFile} inválido (${error.message}); movido para ${backup}`);
    } catch (renameError) {
      console.error(`[pedidos] ${ordersFile} inválido (${error.message}); não foi possível mover: ${renameError.message}`);
    }
    orders = {};
  }
}

// A fila nunca fica "presa" num erro: um catch() libera o próximo save.
// A gravação é atômica (tmp + rename) para não truncar orders.json se o
// processo cair no meio da escrita.
let writeQueue = Promise.resolve();
function saveOrders() {
  const snapshot = JSON.stringify(orders, null, 2);
  const task = writeQueue.then(async () => {
    const temp = `${ordersFile}.${process.pid}.tmp`;
    try {
      await writeFile(temp, snapshot);
      await rename(temp, ordersFile);
    } catch (error) {
      await unlink(temp).catch(() => {});
      throw error;
    }
  });
  writeQueue = task.catch(() => {});
  return task;
}

// Rotas async do Express 4 não capturam rejeições — sem isto, um erro de I/O
// vira unhandled rejection e derruba o processo.
const asyncRoute = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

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
  const email = String(raw?.email ?? '').trim().toLowerCase().slice(0, 254);
  const phone = String(raw?.phone ?? '').replace(/\D/g, '').slice(0, 11);
  const address = String(raw?.address ?? '').trim().replace(/\s+/g, ' ').slice(0, 300);

  if (name.length < 2) return { error: 'Informe seu nome completo.' };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { error: 'Informe um e-mail válido.' };
  if (phone.length < 10 || phone.length > 11) return { error: 'Informe um telefone válido com DDD.' };
  if (address.length < 5) return { error: 'Informe o endereço de entrega.' };

  return { customer: { name, email, phone, address } };
}

function mpPayer(customer) {
  const [firstName, ...rest] = customer.name.split(' ');
  return {
    email: customer.email,
    first_name: firstName,
    ...(rest.length ? { last_name: rest.join(' ') } : {}),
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

async function mpRequest(endpoint, options = {}, attempt = 1) {
  const { idempotencyKey, headers: extraHeaders, ...fetchOptions } = options;
  let response;
  try {
    response = await fetch(`${mpApi}${endpoint}`, {
      ...fetchOptions,
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: `Bearer ${mpAccessToken}`,
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {}),
        ...extraHeaders,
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

  // 5xx do MP também é instável; repetir com a mesma idempotency key é seguro.
  if (response.status >= 500 && attempt < 3) {
    await sleep(attempt * 400);
    return mpRequest(endpoint, options, attempt + 1);
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const detail = data.message || data.error || `Mercado Pago HTTP ${response.status}`;
    const cause = Array.isArray(data.cause) && data.cause.length
      ? ` (${data.cause.map((item) => item.description || item.code).filter(Boolean).join('; ')})`
      : '';
    throw new Error(`${detail}${cause}`);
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

  // O valor pago precisa bater com o total recalculado no servidor. Sem isto,
  // um pagamento de valor divergente confirmaria o pedido.
  const paidCents = Math.round(Number(payment.transaction_amount) * 100);
  const currencyOk = payment.currency_id === store.currency;
  if (!Number.isFinite(paidCents) || paidCents !== order.total_cents || !currencyOk) {
    console.warn(
      `[mercadopago] pagamento ${payment.id} não confere com o pedido ${order.id}: ` +
      `esperado ${order.total_cents} ${store.currency}, recebido ${payment.transaction_amount} ${payment.currency_id}`,
    );
    return false;
  }

  order.mp_payment_id = payment.id;
  order.mp_payment_status = payment.status;
  order.mp_payment_status_detail = payment.status_detail ?? null;
  order.mp_payment_method = payment.payment_method_id ?? null;

  const changed = markPaid(order);
  await saveOrders();
  return changed;
}

// Checkout Pro via Orders API (/v1/orders). Status de Order e de Payment
// confirmados aparecem como "processed" (status_detail "accredited").
const MP_PAID_STATUSES = new Set(['processed', 'approved', 'paid']);

async function fetchMpOrder(orderId) {
  return mpRequest(`/v1/orders/${encodeURIComponent(orderId)}`);
}

function mpPaidPayment(mpOrder) {
  const payments = mpOrder?.transactions?.payments ?? [];
  return payments.find((payment) => MP_PAID_STATUSES.has(payment.status) && payment.status_detail === 'accredited')
    || payments.find((payment) => MP_PAID_STATUSES.has(payment.status))
    || null;
}

async function settleMpOrder(mpOrder) {
  const payment = mpPaidPayment(mpOrder);
  if (!payment || !MP_PAID_STATUSES.has(mpOrder.status)) return false;

  const order = orders[mpOrder.external_reference];
  if (!order || order.mode !== 'mercadopago') return false;

  const totalCents = Math.round(Number(mpOrder.total_amount) * 100);
  const paidCents = Math.round(Number(payment.paid_amount ?? payment.amount) * 100);
  const orderCurrency = mpOrder.currency_id || mpOrder.currency;
  const currencyOk = !orderCurrency || orderCurrency === store.currency;
  if (!Number.isFinite(totalCents) || totalCents !== order.total_cents
    || !Number.isFinite(paidCents) || paidCents !== order.total_cents || !currencyOk) {
    console.warn(
      `[mercadopago] order ${mpOrder.id} não confere com o pedido ${order.id}: ` +
      `esperado ${order.total_cents} ${store.currency}, ` +
      `order ${mpOrder.total_amount} ${mpOrder.currency_id}, pago ${payment.paid_amount ?? payment.amount}`,
    );
    return false;
  }

  order.mp_order_id = mpOrder.id;
  order.mp_payment_id = payment.id;
  order.mp_payment_status = payment.status;
  order.mp_payment_status_detail = payment.status_detail ?? null;
  order.mp_payment_method = payment.payment_method?.id ?? null;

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

// ---------- Rate limit (em memória, por IP) ----------

function createRateLimiter({ windowMs, max, message }) {
  const hits = new Map();

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) {
      if (entry.resetAt <= now) hits.delete(key);
    }
  }, windowMs);
  cleanup.unref();

  return (req, res, next) => {
    const key = req.ip || req.socket?.remoteAddress || 'desconhecido';
    const now = Date.now();
    let entry = hits.get(key);

    if (!entry || entry.resetAt <= now) {
      // Teto de memória: descarta as entradas mais antigas se houver abuso.
      if (!entry && hits.size >= 20000) {
        for (const oldest of hits.keys()) {
          hits.delete(oldest);
          if (hits.size < 20000) break;
        }
      }
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }

    entry.count += 1;
    if (entry.count > max) {
      const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({ error: message });
    }
    return next();
  };
}

const checkoutLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Muitas tentativas de checkout. Aguarde alguns minutos.',
});
const ordersLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 120,
  message: 'Muitas consultas de pedido. Aguarde um instante.',
});
const demoPayLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 30,
  message: 'Muitas tentativas de pagamento. Aguarde alguns minutos.',
});

// ---------- App ----------

const app = express();
if (trustProxy !== false) app.set('trust proxy', trustProxy);

app.use(express.json({ limit: '32kb' }));

app.post('/api/webhook/mercadopago', async (req, res) => {
  if (!mpAccessToken) return res.status(503).json({ error: 'Mercado Pago não configurado.' });
  if (!verifyMpSignature(req)) return res.status(401).json({ error: 'Assinatura inválida.' });

  const type = req.query.type || req.query.topic || req.body?.type;
  const resourceId = req.query['data.id'] || req.query.id || req.body?.data?.id;

  if (!resourceId) return res.json({ received: true });

  try {
    if (type === 'order') {
      const mpOrder = await fetchMpOrder(resourceId);
      await settleMpOrder(mpOrder);
    } else if (!type || type === 'payment') {
      const payment = await fetchMpPayment(resourceId);
      await settleMpPayment(payment);
    }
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
      mp_order_id: order.mp_order_id ?? null,
      mp_preference_id: order.mp_preference_id ?? null,
      mp_payment_id: order.mp_payment_id ?? null,
      mp_payment_status: order.mp_payment_status ?? null,
      mp_payment_status_detail: order.mp_payment_status_detail ?? null,
      mp_payment_method: order.mp_payment_method ?? null,
    }));

  res.json({ orders: list });
});

app.post('/api/checkout', checkoutLimiter, asyncRoute(async (req, res) => {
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
        title: item.name,
        quantity: item.qty,
        unit_price: (item.price_cents / 100).toFixed(2),
      }));

      if (order.shipping_cents > 0) {
        mpItems.push({
          title: 'Frete padrão',
          quantity: 1,
          unit_price: (order.shipping_cents / 100).toFixed(2),
        });
      }

      const mpOrder = await mpRequest('/v1/orders', {
        method: 'POST',
        idempotencyKey: order.id,
        body: JSON.stringify({
          type: 'online',
          processing_mode: 'manual',
          total_amount: (order.total_cents / 100).toFixed(2),
          external_reference: order.id,
          payer: mpPayer(customer),
          items: mpItems,
          config: {
            statement_descriptor: String(store.statement_descriptor || store.name || 'MARE').slice(0, 50),
            online: {
              success_url: `${baseUrl}/sucesso.html?order=${order.id}`,
              failure_url: `${baseUrl}/?cancelado=1`,
              pending_url: `${baseUrl}/sucesso.html?order=${order.id}`,
              ...(baseUrl.startsWith('https://') ? { auto_return: 'approved' } : {}),
              ...(mp3ds
                ? { transaction_security: { validation: 'on_fraud_risk', liability_shift: 'required' } }
                : {}),
            },
          },
        }),
      });

      order.mp_order_id = mpOrder.id;
      await saveOrders();

      const checkoutUrl = mpOrder.checkout_url;
      if (!checkoutUrl) throw new Error('order sem URL de checkout');

      return res.json({ url: checkoutUrl, order_id: order.id });
    } catch (error) {
      console.error('[mercadopago]', error.message);
      return res.status(502).json({ error: 'Não foi possível iniciar o pagamento. Tente novamente.' });
    }
  }

  return res.status(500).json({ error: 'Gateway de pagamento não configurado.' });
}));

app.get('/api/orders/:id', ordersLimiter, asyncRoute(async (req, res) => {
  const order = orders[req.params.id];
  if (!order) return res.status(404).json({ error: 'Pedido não encontrado.' });

  if (order.mode === 'mercadopago' && order.status === 'pending' && mpAccessToken) {
    try {
      if (order.mp_order_id) {
        const mpOrder = await fetchMpOrder(order.mp_order_id);
        await settleMpOrder(mpOrder);
      } else {
        // Pedidos antigos (Preferences API) — reconciliação legada.
        const paymentId = typeof req.query.payment_id === 'string' ? req.query.payment_id : '';
        const payment = paymentId ? await fetchMpPayment(paymentId) : await findApprovedMpPayment(order.id);
        if (payment && payment.external_reference === order.id) {
          await settleMpPayment(payment);
        }
      }
    } catch {
      // o webhook ainda pode confirmar
    }
  }

  res.json(publicOrder(order));
}));

// Pagamento simulado do modo demo — inativo quando há gateway configurado.
app.post('/api/demo/pay', demoPayLimiter, asyncRoute(async (req, res) => {
  const order = orders[String(req.body?.order ?? '')];
  if (!order || order.mode !== 'demo') return res.status(404).json({ error: 'Pedido não encontrado.' });

  if (order.status !== 'paid') {
    await new Promise((resolve) => setTimeout(resolve, 700));
    markPaid(order);
    await saveOrders();
  }

  res.json({ ok: true });
}));

app.use((req, res) => res.status(404).json({ error: 'Rota não encontrada.' }));

// Tratador de erros: garante resposta JSON e mantém o processo vivo.
app.use((error, req, res, next) => {
  console.error('[server]', error);
  if (res.headersSent) return next(error);
  return res.status(500).json({ error: 'Erro interno.' });
});

// Checklist de produção — não bloqueia o boot, mas avisa o que está faltando.
function productionWarnings() {
  const warnings = [];
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(baseUrl);

  if (gateway === 'demo') {
    warnings.push('Nenhum MERCADO_PAGO_ACCESS_TOKEN definido — rodando em modo demo (nada é cobrado).');
  } else {
    if (!baseUrl.startsWith('https://')) {
      warnings.push('BASE_URL não é HTTPS — o Mercado Pago descarta back_urls e o cookie do painel não usará Secure.');
    }
    if (isLocal) {
      warnings.push('BASE_URL aponta para localhost — em produção use o domínio público HTTPS.');
    }
    if (mpSandbox) {
      warnings.push('MERCADO_PAGO_SANDBOX=true — use false com credenciais de produção.');
    }
    if (!mpWebhookSecret) {
      warnings.push('MERCADO_PAGO_WEBHOOK_SECRET vazio — o webhook aceitará notificações sem validar a assinatura.');
    }
  }
  if (!adminPassword) {
    warnings.push('ADMIN_PASSWORD vazio — o painel /admin está desativado.');
  }
  if (trustProxy === false && !isLocal) {
    warnings.push('TRUST_PROXY desligado — se houver proxy reverso (Nginx, Cloudflare), defina TRUST_PROXY para o rate limit por IP funcionar.');
  }

  return warnings;
}

app.listen(port, () => {
  const label = {
    mercadopago: mpSandbox ? 'Mercado Pago (sandbox)' : 'Mercado Pago (produção)',
    demo: 'demo (sem gateway configurado)',
  }[gateway];
  console.log(`${store.name} no ar em ${baseUrl} — pagamento: ${label}`);
  for (const warning of productionWarnings()) console.warn(`[config] ${warning}`);
});
