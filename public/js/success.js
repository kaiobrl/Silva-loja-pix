// language: JavaScript, file: public/js/success.js, runtime: browser
const CART_KEY = 'brldev-cart-v1';
const PENDING_KEY = 'brldev-pending-order-v1';
const params = new URLSearchParams(window.location.search);
const orderId = params.get('order');
const paymentId = params.get('payment_id');
const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const fmt = (cents) => money.format(cents / 100);

const els = {
  icon: document.getElementById('status-icon'),
  mark: document.getElementById('status-mark'),
  label: document.getElementById('status-label'),
  title: document.getElementById('success-title'),
  text: document.getElementById('success-text'),
  meta: document.getElementById('order-meta'),
  items: document.getElementById('summary-items'),
  totals: document.getElementById('summary-totals'),
  actions: document.getElementById('success-actions'),
};

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (char) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]
  ));

let tries = 0;

init();

async function init() {
  if (!orderId) {
    fail('Pedido não informado.');
    return;
  }

  const order = await fetchOrder();
  if (!order) {
    fail('Pedido não encontrado.');
    return;
  }

  render(order);
  if (order.status === 'paid') return;

  const timer = setInterval(async () => {
    tries += 1;
    const latest = await fetchOrder();
    if (latest) render(latest);

    if ((latest && latest.status === 'paid') || tries >= 10) {
      clearInterval(timer);
      if (!latest || latest.status !== 'paid') slowPending();
    }
  }, 2500);
}

async function fetchOrder() {
  try {
    const query = paymentId ? `?payment_id=${encodeURIComponent(paymentId)}` : '';
    const response = await fetch(`/api/orders/${encodeURIComponent(orderId)}${query}`);
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function render(order) {
  els.actions.innerHTML = '';

  if (order.status === 'paid') {
    els.icon.classList.remove('pending', 'failed');
    els.mark.setAttribute('d', 'M14.5 24.5l6.5 6.5 12.5-14');
    els.label.textContent = 'Pedido confirmado';
    els.title.textContent = 'Pagamento aprovado.';
    els.text.textContent = 'Obrigado. Seu pedido entrou na fila de atendimento — guarde o número abaixo.';
    try {
      localStorage.removeItem(CART_KEY);
      localStorage.removeItem(PENDING_KEY);
    } catch {
      // sem armazenamento local, nada a limpar
    }

    const link = document.createElement('a');
    link.className = 'checkout back-store';
    link.href = '/';
    link.textContent = 'Voltar para a loja';
    els.actions.appendChild(link);
  } else {
    els.icon.classList.remove('failed');
    els.icon.classList.add('pending');
    els.mark.setAttribute('d', 'M15 24h18');
    els.label.textContent = 'Processando';
    els.title.textContent = 'Confirmando pagamento…';
    els.text.textContent = 'Isso costuma levar alguns segundos. Não feche esta página.';
  }

  els.meta.hidden = false;
  els.meta.innerHTML = `
    <span>Pedido <strong>#${order.id.slice(0, 8).toUpperCase()}</strong></span>
    <span>${new Date(order.created_at).toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', year: 'numeric' })}</span>`;

  els.items.innerHTML = order.items.map((item) => `
    <div class="summary-line">
      <img src="${item.image}" alt="" />
      <div>
        <h3>${escapeHtml(item.name)}</h3>
        <p>${item.qty} × ${fmt(item.price_cents)}</p>
      </div>
      <span class="line-price">${fmt(item.price_cents * item.qty)}</span>
    </div>`).join('');

  els.totals.innerHTML = `
    <div class="row"><span>Subtotal</span><span>${fmt(order.subtotal_cents)}</span></div>
    <div class="row"><span>Frete</span><span>${order.shipping_cents === 0 ? 'Grátis' : fmt(order.shipping_cents)}</span></div>
    <div class="row total"><span>Total</span><strong>${fmt(order.total_cents)}</strong></div>`;
}

function slowPending() {
  els.title.textContent = 'Ainda processando.';
  els.text.textContent = 'O pagamento pode levar alguns minutos para confirmar. Atualize esta página em instantes.';
}

function fail(message) {
  els.icon.classList.remove('pending');
  els.icon.classList.add('failed');
  els.mark.setAttribute('d', 'M16 16l16 16M32 16L16 32');
  els.label.textContent = 'Pedido';
  els.title.textContent = message;
  els.text.textContent = 'Confira o link ou volte para a loja e tente novamente.';
  els.meta.hidden = true;
  els.items.innerHTML = '';
  els.totals.innerHTML = '';
  els.actions.innerHTML = '<a class="checkout back-store" href="/">Voltar para a loja</a>';
}
