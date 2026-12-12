// language: JavaScript, file: public/js/admin.js, runtime: browser
const refs = {
  loginView: document.getElementById('login-view'),
  dashView: document.getElementById('dash-view'),
  loginForm: document.getElementById('login-form'),
  password: document.getElementById('password'),
  loginError: document.getElementById('login-error'),
  loginNote: document.getElementById('login-note'),
  logout: document.getElementById('logout'),
  refresh: document.getElementById('refresh'),
  exportButton: document.getElementById('export'),
  search: document.getElementById('search'),
  statusFilter: document.getElementById('status-filter'),
  modeFilter: document.getElementById('mode-filter'),
  orders: document.getElementById('orders'),
  empty: document.getElementById('empty'),
  updated: document.getElementById('updated'),
  statOrders: document.getElementById('stat-orders'),
  statPaid: document.getElementById('stat-paid'),
  statPending: document.getElementById('stat-pending'),
  statRevenue: document.getElementById('stat-revenue'),
  statAvg: document.getElementById('stat-avg'),
};

const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const fmt = (cents) => money.format((Number(cents) || 0) / 100);
let orders = [];

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function formatDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

function formatPhone(value) {
  const digits = String(value || '').replace(/\D/g, '');
  if (digits.length === 11) return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
  if (digits.length === 10) return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  return value || '—';
}

function shortId(value) {
  return String(value || '').slice(0, 8).toUpperCase();
}

function statusLabel(status) {
  return { paid: 'Pago', pending: 'Pendente' }[status] || status || '—';
}

function modeLabel(mode) {
  return { mercadopago: 'Mercado Pago', demo: 'Demo' }[mode] || mode || '—';
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `Erro ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function showLogin(configured) {
  refs.loginView.hidden = false;
  refs.dashView.hidden = true;
  refs.logout.hidden = true;
  refs.loginError.hidden = true;

  if (!configured) {
    refs.loginForm.hidden = true;
    refs.loginNote.hidden = false;
    refs.loginNote.textContent = 'Painel não configurado. Defina ADMIN_PASSWORD na .env e reinicie o servidor.';
  } else {
    refs.loginForm.hidden = false;
    refs.loginNote.hidden = true;
    refs.password.focus();
  }
}

function showDashboard() {
  refs.loginView.hidden = true;
  refs.dashView.hidden = false;
  refs.logout.hidden = false;
  loadOrders();
}

async function loadOrders(silent = false) {
  if (!silent) refs.updated.textContent = 'Carregando…';

  try {
    const data = await api('/api/admin/orders');
    orders = Array.isArray(data.orders) ? data.orders : [];
    renderStats();
    renderOrders();
    refs.updated.textContent = `Atualizado às ${new Date().toLocaleTimeString('pt-BR')}`;
  } catch (error) {
    if (error.status === 401) {
      showLogin(true);
      return;
    }
    refs.updated.textContent = `Falha ao carregar: ${error.message}`;
  }
}

function renderStats() {
  const paid = orders.filter((order) => order.status === 'paid');
  const pending = orders.filter((order) => order.status === 'pending');
  const revenue = paid.reduce((sum, order) => sum + (Number(order.total_cents) || 0), 0);

  refs.statOrders.textContent = String(orders.length);
  refs.statPaid.textContent = String(paid.length);
  refs.statPending.textContent = String(pending.length);
  refs.statRevenue.textContent = fmt(revenue);
  refs.statAvg.textContent = fmt(paid.length ? revenue / paid.length : 0);
}

function filteredOrders() {
  const query = refs.search.value.trim().toLowerCase();
  const queryDigits = query.replace(/\D/g, '');
  const status = refs.statusFilter.value;
  const mode = refs.modeFilter.value;

  return orders.filter((order) => {
    if (status !== 'all' && order.status !== status) return false;
    if (mode !== 'all' && order.mode !== mode) return false;
    if (!query) return true;

    const customer = order.customer || {};
    const haystack = [
      order.id,
      customer.name,
      customer.email,
      customer.phone,
      customer.address,
      ...(order.items || []).map((item) => item.name),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    if (haystack.includes(query)) return true;
    return queryDigits.length > 0 && String(customer.phone || '').includes(queryDigits);
  });
}

function renderOrders() {
  const list = filteredOrders();
  refs.orders.replaceChildren();
  refs.empty.hidden = list.length > 0;

  const fragment = document.createDocumentFragment();
  for (const order of list) fragment.appendChild(orderCard(order));
  refs.orders.appendChild(fragment);
}

function orderCard(order) {
  const article = node('article', 'order');

  const head = node('header', 'order-head');
  const identity = node('div');
  const id = node('span', 'order-id', `#${shortId(order.id)}`);
  id.title = order.id;
  identity.append(id, node('time', 'order-date', formatDate(order.created_at)));
  head.append(identity, node('span', `badge ${order.status}`, statusLabel(order.status)));

  const grid = node('div', 'order-grid');

  const customerBlock = node('section', 'order-block');
  customerBlock.appendChild(node('h3', null, 'Cliente'));
  const customer = order.customer;
  if (customer) {
    customerBlock.appendChild(node('p', 'order-name', customer.name || '—'));
    if (customer.email) customerBlock.appendChild(node('p', 'order-email', customer.email));
    customerBlock.append(
      node('p', 'order-phone', formatPhone(customer.phone)),
      node('p', 'order-address', customer.address || '—'),
    );
  } else {
    customerBlock.appendChild(node('p', 'order-address', 'Não informado'));
  }

  const itemsBlock = node('section', 'order-block');
  itemsBlock.appendChild(node('h3', null, 'Itens'));
  const itemsList = node('ul', 'order-items');
  for (const item of order.items || []) {
    const line = node('li');
    line.append(
      node('span', null, `${item.qty}× ${item.name}`),
      node('span', 'qty', fmt(item.price_cents * item.qty)),
    );
    itemsList.appendChild(line);
  }
  itemsBlock.appendChild(itemsList);

  const totals = node('div', 'order-totals');
  totals.append(
    totalRow('Subtotal', fmt(order.subtotal_cents)),
    totalRow('Frete', Number(order.shipping_cents) ? fmt(order.shipping_cents) : 'Grátis'),
    totalRow('Total', fmt(order.total_cents), 'total'),
  );
  itemsBlock.appendChild(totals);

  const paymentBlock = node('section', 'order-block');
  paymentBlock.appendChild(node('h3', null, 'Pagamento'));
  const meta = node('dl', 'order-meta');
  meta.append(
    metaRow('Meio', modeLabel(order.mode)),
    metaRow('Pedido MP', order.mp_order_id || order.mp_preference_id || '—', true),
    metaRow('Pagamento', order.mp_payment_id || '—', true),
    metaRow('Status MP', order.mp_payment_status_detail || order.mp_payment_status || '—'),
    metaRow('Método', order.mp_payment_method || '—'),
    metaRow('Pago em', order.paid_at ? formatDate(order.paid_at) : '—'),
  );
  paymentBlock.appendChild(meta);

  grid.append(customerBlock, itemsBlock, paymentBlock);
  article.append(head, grid);
  return article;
}

function totalRow(label, value, className = '') {
  const row = node('div', className);
  row.append(node('span', null, label), node('span', null, value));
  return row;
}

function metaRow(label, value, mono = false) {
  const row = node('div');
  row.append(node('dt', null, label), node('dd', mono ? 'mono' : '', value));
  return row;
}

function exportCsv() {
  const list = filteredOrders();
  if (!list.length) {
    refs.updated.textContent = 'Nenhum pedido para exportar.';
    return;
  }

  const header = [
    'Pedido', 'Criado em', 'Status', 'Meio', 'Cliente', 'E-mail', 'Telefone', 'Endereço',
    'Itens', 'Subtotal', 'Frete', 'Total', 'Pago em', 'Pedido MP', 'Preferência MP', 'Pagamento MP', 'Status MP', 'Método MP',
  ];

  const moneyCsv = (cents) => ((Number(cents) || 0) / 100).toFixed(2).replace('.', ',');

  const rows = list.map((order) => {
    const customer = order.customer || {};
    return [
      order.id,
      formatDate(order.created_at),
      statusLabel(order.status),
      modeLabel(order.mode),
      customer.name || '',
      customer.email || '',
      formatPhone(customer.phone),
      customer.address || '',
      (order.items || []).map((item) => `${item.qty}x ${item.name}`).join(' | '),
      moneyCsv(order.subtotal_cents),
      moneyCsv(order.shipping_cents),
      moneyCsv(order.total_cents),
      order.paid_at ? formatDate(order.paid_at) : '',
      order.mp_order_id || '',
      order.mp_preference_id || '',
      order.mp_payment_id || '',
      order.mp_payment_status_detail || order.mp_payment_status || '',
      order.mp_payment_method || '',
    ];
  });

  const escape = (value) => `"${String(value ?? '').replace(/"/g, '""')}"`;
  const csv = '\uFEFF' + [header, ...rows].map((row) => row.map(escape).join(';')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `mare-pedidos-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  refs.updated.textContent = `${list.length} pedido(s) exportado(s).`;
}

async function boot() {
  try {
    const session = await api('/api/admin/session');
    if (session.authenticated) {
      showDashboard();
    } else {
      showLogin(session.configured);
    }
  } catch {
    showLogin(false);
  }
}

refs.loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  refs.loginError.hidden = true;

  const button = refs.loginForm.querySelector('button[type="submit"]');
  button.disabled = true;
  button.textContent = 'Entrando…';

  try {
    await api('/api/admin/login', {
      method: 'POST',
      body: JSON.stringify({ password: refs.password.value }),
    });
    refs.password.value = '';
    showDashboard();
  } catch (error) {
    refs.loginError.textContent = error.message;
    refs.loginError.hidden = false;
    refs.password.focus();
    refs.password.select();
  } finally {
    button.disabled = false;
    button.textContent = 'Entrar';
  }
});

refs.logout.addEventListener('click', async () => {
  try {
    await api('/api/admin/logout', { method: 'POST' });
  } finally {
    window.location.reload();
  }
});

refs.refresh.addEventListener('click', () => loadOrders());
refs.exportButton.addEventListener('click', exportCsv);
refs.search.addEventListener('input', renderOrders);
refs.statusFilter.addEventListener('change', renderOrders);
refs.modeFilter.addEventListener('change', renderOrders);

setInterval(() => {
  if (!refs.dashView.hidden && !document.hidden) loadOrders(true);
}, 30000);

boot();
