// language: JavaScript, file: public/js/checkout.js, runtime: browser
const CART_KEY = 'mare-cart-v1';
const orderId = new URLSearchParams(window.location.search).get('order');
const money = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const fmt = (cents) => money.format(cents / 100);

const els = {
  items: document.getElementById('summary-items'),
  totals: document.getElementById('summary-totals'),
  form: document.getElementById('pay-form'),
  error: document.getElementById('pay-error'),
  button: document.getElementById('pay-button'),
};

let order = null;

const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (char) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]
  ));

init();

async function init() {
  if (!orderId) {
    showError('Pedido não informado.');
    return;
  }

  let response;
  try {
    response = await fetch(`/api/orders/${encodeURIComponent(orderId)}`);
  } catch {
    showError('Não foi possível carregar o pedido.');
    return;
  }

  if (!response.ok) {
    showError('Pedido não encontrado.');
    return;
  }

  order = await response.json();

  if (order.status === 'paid' || order.mode !== 'demo') {
    window.location.replace(`/sucesso.html?order=${encodeURIComponent(orderId)}`);
    return;
  }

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

  els.button.disabled = false;
  els.button.textContent = `Pagar ${fmt(order.total_cents)}`;

  bindForm();
  maskInputs();
}

function bindForm() {
  els.form.addEventListener('submit', async (event) => {
    event.preventDefault();
    hideError();

    const cardName = els.form.elements.namedItem('cardName').value.trim();
    const number = els.form.elements.namedItem('cardNumber').value.replace(/\D/g, '');
    const expiry = els.form.elements.namedItem('expiry').value.trim();
    const cvv = els.form.elements.namedItem('cvv').value.trim();

    if (cardName.length < 2) return showFormError('Informe o nome impresso no cartão.');
    if (!luhn(number)) return showFormError('Número de cartão inválido. Use 4242 4242 4242 4242.');
    if (!validExpiry(expiry)) return showFormError('Validade inválida. Use MM/AA.');
    if (!/^\d{3,4}$/.test(cvv)) return showFormError('CVV inválido.');

    els.button.disabled = true;
    els.button.textContent = 'Processando…';

    try {
      const response = await fetch('/api/demo/pay', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order: orderId }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error || 'Pagamento recusado.');

      try {
        localStorage.removeItem(CART_KEY);
      } catch {
        // sem armazenamento local, nada a limpar
      }
      window.location.assign(`/sucesso.html?order=${encodeURIComponent(orderId)}`);
    } catch (error) {
      showFormError(error.message || 'Pagamento recusado.');
      els.button.disabled = false;
      els.button.textContent = `Pagar ${fmt(order.total_cents)}`;
    }
  });
}

function maskInputs() {
  const number = els.form.elements.namedItem('cardNumber');
  const expiry = els.form.elements.namedItem('expiry');
  const cvv = els.form.elements.namedItem('cvv');

  number.addEventListener('input', () => {
    const digits = number.value.replace(/\D/g, '').slice(0, 16);
    number.value = digits.replace(/(\d{4})(?=\d)/g, '$1 ');
  });

  expiry.addEventListener('input', () => {
    const digits = expiry.value.replace(/\D/g, '').slice(0, 4);
    expiry.value = digits.length > 2 ? `${digits.slice(0, 2)}/${digits.slice(2)}` : digits;
  });

  cvv.addEventListener('input', () => {
    cvv.value = cvv.value.replace(/\D/g, '').slice(0, 4);
  });
}

function luhn(digits) {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let value = Number(digits[index]);
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum % 10 === 0;
}

function validExpiry(value) {
  const match = value.match(/^(\d{2})\/(\d{2})$/);
  if (!match) return false;

  const month = Number(match[1]);
  const year = 2000 + Number(match[2]);
  if (month < 1 || month > 12) return false;

  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1;

  return year > currentYear || (year === currentYear && month >= currentMonth);
}

function showFormError(message) {
  els.error.textContent = message;
  els.error.hidden = false;
}

function hideError() {
  els.error.hidden = true;
  els.error.textContent = '';
}

function showError(message) {
  els.button.disabled = true;
  els.button.textContent = 'Indisponível';
  showFormError(message);
}
