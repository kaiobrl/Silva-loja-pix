// language: JavaScript, file: public/js/store.js, runtime: browser
const CART_KEY = 'brldev-cart-v1';
const CUSTOMER_KEY = 'brldev-customer-v1';
const PENDING_KEY = 'brldev-pending-order-v1';
const PENDING_TTL = 24 * 60 * 60 * 1000;
const MAX_QTY = 10;

const refs = {
  grid: document.getElementById('product-grid'),
  template: document.getElementById('product-card'),
  servicesGrid: document.getElementById('services-grid'),
  serviceTemplate: document.getElementById('service-card'),
  count: document.getElementById('cart-count'),
  drawer: document.getElementById('cart-drawer'),
  overlay: document.getElementById('drawer-overlay'),
  items: document.getElementById('cart-items'),
  subtotal: document.getElementById('cart-subtotal'),
  shipping: document.getElementById('cart-shipping'),
  total: document.getElementById('cart-total'),
  shipHint: document.getElementById('ship-hint'),
  checkout: document.getElementById('checkout-button'),
  form: document.getElementById('customer-form'),
  customerName: document.getElementById('customer-name'),
  customerPhone: document.getElementById('customer-phone'),
  customerEmail: document.getElementById('customer-email'),
  customerAddress: document.getElementById('customer-address'),
  pay: document.getElementById('pay-button'),
  back: document.getElementById('back-to-cart'),
  note: document.getElementById('payment-note'),
  toast: document.getElementById('toast'),
  open: document.getElementById('open-cart'),
  close: document.getElementById('close-cart'),
  pendingBar: document.getElementById('pending-bar'),
  pendingText: document.getElementById('pending-text'),
  pendingLink: document.getElementById('pending-link'),
  pendingDismiss: document.getElementById('pending-dismiss'),
};

let store = null;
let cart = loadCart();
let money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
let rangeMoney = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL', maximumFractionDigits: 0 });
let toastTimer = null;

const fmt = (cents) => money.format(cents / 100);
const unitPriceLabel = (product) => {
  if (product.price_cents === 0) return 'Gratuito';
  return product.unit ? `${fmt(product.price_cents)} ${product.unit}` : fmt(product.price_cents);
};

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (char) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]
  ));

function loadCart() {
  try {
    const raw = JSON.parse(localStorage.getItem(CART_KEY) || '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const clean = {};
    for (const [id, qty] of Object.entries(raw)) {
      const count = Math.floor(Number(qty));
      if (Number.isFinite(count) && count > 0) clean[id] = Math.min(MAX_QTY, count);
    }
    return clean;
  } catch {
    return {};
  }
}

function saveCart() {
  try {
    localStorage.setItem(CART_KEY, JSON.stringify(cart));
  } catch {
    // armazenamento indisponível — a sacola segue só em memória
  }
}

function savePendingOrder(orderId) {
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify({ id: orderId, at: Date.now() }));
  } catch {
    // sem armazenamento, o retorno depende do redirecionamento do gateway
  }
}

function readPendingOrder() {
  try {
    const raw = JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
    if (!raw || typeof raw.id !== 'string' || !Number.isFinite(raw.at)) return null;
    if (Date.now() - raw.at > PENDING_TTL) {
      localStorage.removeItem(PENDING_KEY);
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}

function clearPendingOrder() {
  try {
    localStorage.removeItem(PENDING_KEY);
  } catch {
    // nada a limpar
  }
}

function loadCustomer() {
  try {
    const raw = JSON.parse(localStorage.getItem(CUSTOMER_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return null;
    return {
      name: typeof raw.name === 'string' ? raw.name : '',
      email: typeof raw.email === 'string' ? raw.email : '',
      phone: typeof raw.phone === 'string' ? raw.phone : '',
      address: typeof raw.address === 'string' ? raw.address : '',
    };
  } catch {
    return null;
  }
}

function saveCustomer(customer) {
  try {
    localStorage.setItem(CUSTOMER_KEY, JSON.stringify(customer));
  } catch {
    // sem armazenamento — os dados seguem só no pedido
  }
}

function formatPhone(value) {
  const digits = String(value).replace(/\D/g, '').slice(0, 11);
  if (digits.length <= 2) return digits;
  if (digits.length <= 6) return `(${digits.slice(0, 2)}) ${digits.slice(2)}`;
  if (digits.length <= 10) return `(${digits.slice(0, 2)}) ${digits.slice(2, 6)}-${digits.slice(6)}`;
  return `(${digits.slice(0, 2)}) ${digits.slice(2, 7)}-${digits.slice(7)}`;
}

function customerFromForm() {
  return {
    name: refs.customerName.value.trim().replace(/\s+/g, ' '),
    email: refs.customerEmail.value.trim().toLowerCase(),
    phone: refs.customerPhone.value.replace(/\D/g, ''),
    address: refs.customerAddress.value.trim().replace(/\s+/g, ' '),
  };
}

function validateCustomer(customer) {
  if (customer.name.length < 2) return { error: 'Informe seu nome completo.', field: refs.customerName };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(customer.email)) {
    return { error: 'Informe um e-mail válido.', field: refs.customerEmail };
  }
  if (customer.phone.length < 10 || customer.phone.length > 11) {
    return { error: 'Informe o telefone com DDD.', field: refs.customerPhone };
  }
  if (customer.address.length < 5) return { error: 'Informe o endereço de entrega.', field: refs.customerAddress };
  return null;
}

function prefillCustomer() {
  const saved = loadCustomer();
  if (!saved) return;
  if (!refs.customerName.value) refs.customerName.value = saved.name;
  if (!refs.customerEmail.value) refs.customerEmail.value = saved.email;
  if (!refs.customerPhone.value) refs.customerPhone.value = formatPhone(saved.phone);
  if (!refs.customerAddress.value) refs.customerAddress.value = saved.address;
}

function showCustomerForm() {
  if (!cartLines().length) return;
  prefillCustomer();
  refs.form.hidden = false;
  refs.checkout.hidden = true;
  refs.customerName.focus();
}

function hideCustomerForm() {
  refs.form.hidden = true;
  refs.checkout.hidden = false;
  refs.checkout.focus();
}

function productById(id) {
  return store?.products.find((product) => product.id === id) ?? null;
}

function cartLines() {
  return Object.entries(cart)
    .map(([id, qty]) => ({ product: productById(id), qty }))
    .filter((line) => line.product);
}

function totalsFor(lines) {
  const subtotal = lines.reduce((sum, line) => sum + line.product.price_cents * line.qty, 0);
  const shipping =
    subtotal === 0 || subtotal >= store.shipping.free_threshold_cents ? 0 : store.shipping.fee_cents;
  return { subtotal, shipping, total: subtotal + shipping };
}

function renderProducts() {
  const fragment = document.createDocumentFragment();

  for (const product of store.products) {
    const node = refs.template.content.cloneNode(true);
    const image = node.querySelector('.card-media img');
    image.src = product.image;
    image.alt = product.name;

    const tag = node.querySelector('.tag');
    if (product.tag) {
      tag.hidden = false;
      tag.textContent = product.tag;
    } else {
      tag.remove();
    }

    node.querySelector('h3').textContent = product.name;
    node.querySelector('.card-desc').textContent = product.description;
    node.querySelector('.price').textContent = product.price_label || fmt(product.price_cents);

    const addButton = node.querySelector('.add');
    addButton.dataset.id = product.id;
    addButton.setAttribute('aria-label', `Adicionar ${product.name} à sacola`);

    fragment.appendChild(node);
  }

  refs.grid.appendChild(fragment);
}

function renderServices() {
  const services = Array.isArray(store.services) ? store.services : [];
  if (!services.length || !refs.servicesGrid || !refs.serviceTemplate) return;

  const fragment = document.createDocumentFragment();

  services.forEach((service, index) => {
    const node = refs.serviceTemplate.content.cloneNode(true);
    node.querySelector('.service-index').textContent = String(index + 1).padStart(2, '0');
    node.querySelector('h3').textContent = service.name;
    node.querySelector('.service-desc').textContent = service.description;
    node.querySelector('.service-price-range').textContent =
      `${rangeMoney.format(service.price_min_cents / 100)} a ${rangeMoney.format(service.price_max_cents / 100)}`;

    fragment.appendChild(node);
  });

  refs.servicesGrid.appendChild(fragment);
}

function renderCart() {
  const lines = cartLines();
  const count = lines.reduce((sum, line) => sum + line.qty, 0);

  refs.count.textContent = String(count);
  refs.count.hidden = count === 0;

  if (!lines.length) {
    refs.items.innerHTML = '<p class="cart-empty">Sua sacola está vazia.<br />Os serviços estão logo acima.</p>';
  } else {
    refs.items.innerHTML = lines.map(({ product, qty }) => `
      <div class="cart-line" data-id="${product.id}">
        <img src="${product.image}" alt="${escapeHtml(product.name)}" />
        <div>
          <h3>${escapeHtml(product.name)}</h3>
          <p class="unit">${unitPriceLabel(product)}</p>
          <div class="qty">
            <button type="button" data-action="dec" aria-label="Diminuir ${escapeHtml(product.name)}">−</button>
            <span>${qty}</span>
            <button type="button" data-action="inc" aria-label="Aumentar ${escapeHtml(product.name)}">+</button>
          </div>
        </div>
        <div class="line-side">
          <p class="line-total">${fmt(product.price_cents * qty)}</p>
          <button type="button" class="remove" data-action="remove">Remover</button>
        </div>
      </div>`).join('');
  }

  const sums = totalsFor(lines);
  refs.subtotal.textContent = fmt(sums.subtotal);
  refs.shipping.textContent = sums.shipping === 0 ? (lines.length ? 'Grátis' : '—') : fmt(sums.shipping);
  refs.total.textContent = fmt(sums.total);
  refs.checkout.disabled = lines.length === 0;

  if (!lines.length && !refs.form.hidden) {
    refs.form.hidden = true;
    refs.checkout.hidden = false;
  }

  if (!lines.length) {
    refs.shipHint.textContent = '';
    refs.shipHint.classList.remove('free');
  } else if (sums.shipping === 0) {
    refs.shipHint.textContent = 'Frete grátis aplicado.';
    refs.shipHint.classList.add('free');
  } else {
    const missing = store.shipping.free_threshold_cents - sums.subtotal;
    refs.shipHint.textContent = `Faltam ${fmt(missing)} para frete grátis.`;
    refs.shipHint.classList.remove('free');
  }
}

function setQty(id, qty) {
  const next = Math.max(0, Math.min(MAX_QTY, qty));
  if (next === 0) {
    delete cart[id];
  } else {
    cart[id] = next;
  }
  saveCart();
  renderCart();
}

function addToCart(id) {
  const product = productById(id);
  if (!product) return;

  if ((cart[id] || 0) >= MAX_QTY) {
    toast(`Limite de ${MAX_QTY} unidades por item.`);
    return;
  }

  cart[id] = (cart[id] || 0) + 1;
  saveCart();
  renderCart();
  openDrawer();
  toast(`${product.name} na sacola.`);
}

function onCartClick(event) {
  const button = event.target.closest('[data-action]');
  if (!button) return;
  const line = button.closest('.cart-line');
  if (!line) return;

  const id = line.dataset.id;
  const action = button.dataset.action;

  if (action === 'inc') setQty(id, (cart[id] || 0) + 1);
  if (action === 'dec') setQty(id, (cart[id] || 0) - 1);
  if (action === 'remove') setQty(id, 0);
}

function scrollLock(on) {
  document.body.classList.toggle('drawer-open', on);
}

function openDrawer() {
  refs.overlay.hidden = false;
  requestAnimationFrame(() => refs.overlay.classList.add('visible'));
  refs.drawer.inert = false;
  refs.drawer.classList.add('open');
  refs.drawer.setAttribute('aria-hidden', 'false');
  refs.open.setAttribute('aria-expanded', 'true');
  scrollLock(true);
  refs.close.focus();
}

function closeDrawer() {
  refs.drawer.classList.remove('open');
  refs.drawer.setAttribute('aria-hidden', 'true');
  refs.drawer.inert = true;
  refs.open.setAttribute('aria-expanded', 'false');
  refs.overlay.classList.remove('visible');
  scrollLock(false);
  setTimeout(() => {
    if (!refs.drawer.classList.contains('open')) refs.overlay.hidden = true;
  }, 360);
  refs.open.focus();
}

function toast(message) {
  refs.toast.textContent = message;
  refs.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => refs.toast.classList.remove('show'), 3400);
}

async function resolvePendingOrder() {
  const pending = readPendingOrder();
  if (!pending) return;

  let order = null;
  try {
    const response = await fetch(`/api/orders/${encodeURIComponent(pending.id)}`);
    if (response.status === 404) {
      clearPendingOrder();
      return;
    }
    if (response.ok) order = await response.json();
  } catch {
    // sem rede — mantém o aviso para tentar de novo
  }

  if (order?.status === 'paid') {
    clearPendingOrder();
    cart = {};
    saveCart();
    renderCart();
    toast(`Pagamento confirmado — pedido #${pending.id.slice(0, 8).toUpperCase()}.`);
    return;
  }

  refs.pendingText.textContent = `Pedido #${pending.id.slice(0, 8).toUpperCase()} aguardando confirmação de pagamento.`;
  refs.pendingLink.href = `/sucesso.html?order=${encodeURIComponent(pending.id)}`;
  refs.pendingBar.hidden = false;
}

async function startCheckout(event) {
  event.preventDefault();
  if (!cartLines().length) return;

  const customer = customerFromForm();
  const invalid = validateCustomer(customer);
  if (invalid) {
    toast(invalid.error);
    invalid.field.focus();
    return;
  }
  saveCustomer(customer);

  const label = refs.pay.textContent;
  refs.pay.disabled = true;
  refs.pay.textContent = 'Redirecionando…';

  try {
    const response = await fetch('/api/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: Object.entries(cart).map(([id, qty]) => ({ id, qty })),
        customer,
      }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Falha ao iniciar o checkout.');
    if (data.order_id) savePendingOrder(data.order_id);
    window.location.assign(data.url);
  } catch (error) {
    toast(error.message || 'Falha ao iniciar o checkout.');
    refs.pay.disabled = false;
    refs.pay.textContent = label;
  }
}

function bindEvents() {
  refs.grid.addEventListener('click', (event) => {
    const button = event.target.closest('.add');
    if (button) addToCart(button.dataset.id);
  });

  refs.open.addEventListener('click', openDrawer);
  refs.close.addEventListener('click', closeDrawer);
  refs.overlay.addEventListener('click', closeDrawer);
  refs.items.addEventListener('click', onCartClick);
  refs.checkout.addEventListener('click', showCustomerForm);
  refs.form.addEventListener('submit', startCheckout);
  refs.back.addEventListener('click', hideCustomerForm);
  refs.customerPhone.addEventListener('input', () => {
    const formatted = formatPhone(refs.customerPhone.value);
    if (refs.customerPhone.value !== formatted) refs.customerPhone.value = formatted;
  });
  refs.pendingDismiss.addEventListener('click', () => {
    clearPendingOrder();
    refs.pendingBar.hidden = true;
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && refs.drawer.classList.contains('open')) closeDrawer();
  });
}

function pruneCart() {
  let changed = false;
  for (const id of Object.keys(cart)) {
    if (!store.products.some((product) => product.id === id)) {
      delete cart[id];
      changed = true;
    }
  }
  if (changed) saveCart();
}

async function boot() {
  try {
    const response = await fetch('/api/store');
    if (!response.ok) throw new Error('store unavailable');
    store = await response.json();
  } catch {
    refs.grid.innerHTML = '<p class="empty-state">Não foi possível carregar os serviços. Atualize a página.</p>';
    return;
  }

  money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: store.currency || 'BRL' });
  rangeMoney = new Intl.NumberFormat('pt-BR', {
    style: 'currency',
    currency: store.currency || 'BRL',
    maximumFractionDigits: 0,
  });
  pruneCart();
  renderProducts();
  renderServices();
  renderCart();
  bindEvents();

  refs.note.textContent = 'Pagamento seguro via Mercado Pago.';

  if (new URLSearchParams(window.location.search).has('cancelado')) {
    toast('Pagamento cancelado — sua sacola continua aqui.');
  }

  resolvePendingOrder();
}

boot();
