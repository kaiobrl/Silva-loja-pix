# MARÉ — loja com checkout integrado

Loja completa com catálogo, sacola persistente, frete calculado no servidor e checkout pronto para Mercado Pago. Sem framework e sem build: Node.js + Express no backend, HTML/CSS/JS puro no front.

## Rodar

```bash
npm install
npm start
```

A loja sobe em `http://localhost:4173` — a `.env` local aponta para 4173 porque a porta 3000 já está ocupada nesta máquina. Para outra porta, edite `PORT` e `BASE_URL` na `.env`.

O gateway é escolhido pelas credenciais presentes na `.env`: **Mercado Pago** quando `MERCADO_PAGO_ACCESS_TOKEN` estiver definido; caso contrário, **demo**. No modo demo, o checkout é uma página local que simula a aprovação do cartão (`4242 4242 4242 4242`, qualquer validade futura e CVV). Nenhum valor é cobrado.

## Mercado Pago (padrão)

1. Na `.env`:

   ```env
   BASE_URL=http://localhost:4173
   MERCADO_PAGO_ACCESS_TOKEN=APP_USR-...
   MERCADO_PAGO_PUBLIC_KEY=APP_USR-...
   MERCADO_PAGO_SANDBOX=true
   MERCADO_PAGO_WEBHOOK_SECRET=
   ```

   As credenciais ficam em [Suas integrações](https://www.mercadopago.com.br/developers/panel/app). O access token só existe no servidor; a public key pode ir ao navegador.

2. Reinicie com `npm start`. O checkout cria uma preferência de **Checkout Pro** com os itens recalculados no servidor, frete como item adicional, `external_reference` igual ao pedido e redireciona para o checkout hospedado (sandbox quando `MERCADO_PAGO_SANDBOX=true`).

3. **Teste local:** o Mercado Pago só aceita `back_urls` públicas em HTTPS. Em `localhost` ele descarta os retornos, então a loja guarda o pedido pendente no navegador e mostra a barra “aguardando confirmação” na vitrine; ao voltar, o servidor consulta `/v1/payments/search` pelo `external_reference` e confirma o pedido. Para testar o retorno automático e o webhook de verdade, exponha a porta com um túnel HTTPS e use essa URL como `BASE_URL`:

   ```bash
   cloudflared tunnel --url http://localhost:4173
   # em outro terminal:
   BASE_URL=https://sua-url.trycloudflare.com npm start
   ```

   Pague no checkout sandbox com um **usuário de teste comprador** e os [cartões de teste](https://www.mercadopago.com.br/developers/pt/docs/checkout-pro/additional-content/test-cards) oficiais (ex.: Mastercard `5031 4332 1540 6351`, CVV `123`, validade futura). Credenciais `APP_USR` de usuário de teste servem para o Checkout Pro; a API de Payments recusa esse token com “Unauthorized use of live credentials” — o fluxo válido é o checkout hospedado.

4. **Webhook:** `POST /api/webhook/mercadopago` recebe as notificações de pagamento, busca o pagamento na API e marca o pedido como pago. Se definir `MERCADO_PAGO_WEBHOOK_SECRET`, a assinatura `x-signature` passa a ser validada (HMAC SHA-256 de `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`). Com a URL local, o webhook não chega — a página de sucesso e a vitrine reconciliam por consulta direta.

## Painel administrativo

Acesse `http://localhost:4173/admin` e entre com a senha definida em `ADMIN_PASSWORD` na `.env`. A sessão dura 12 horas em cookie `HttpOnly`/`SameSite=Strict` (com `Secure` quando `BASE_URL` é HTTPS). Após 5 tentativas erradas, o login fica bloqueado por 15 minutos por IP.

O painel mostra todos os pedidos com cliente, telefone, endereço, itens, subtotal, frete, total, status, datas e dados do Mercado Pago (preferência, pagamento e método). Inclui estatísticas (pedidos, pagos, pendentes, receita paga, ticket médio), busca, filtro por status/meio de pagamento e exportação CSV.

## Estrutura

```
server.js              API + servidor estático
data/store.json        nome, tagline, moeda
data/products.json     catálogo (preços em centavos)
data/orders.json       pedidos persistidos (criado em runtime)
public/index.html      vitrine + sacola
public/checkout.html   checkout demo
public/sucesso.html    confirmação do pedido
public/admin.html      painel de pedidos
public/js/store.js     carrinho, render, redirecionamento, pedido pendente
public/js/checkout.js  validação de cartão e pagamento demo
public/js/success.js   status do pedido com polling
public/js/admin.js     login, filtros, estatísticas e CSV do painel
public/css/styles.css  visual da loja
public/css/admin.css   visual do painel
public/img/*.svg       arte dos produtos
```

## API

| Método | Rota | O que faz |
|---|---|---|
| GET | `/api/store` | catálogo, regra de frete e modo de pagamento |
| POST | `/api/checkout` | valida itens e dados do cliente (nome, telefone, endereço), recalcula preços, cria o pedido e devolve a URL de pagamento |
| GET | `/api/orders/:id` | status do pedido; reconcilia Mercado Pago se estiver pendente |
| POST | `/api/webhook/mercadopago` | confirma pagamentos do Mercado Pago (assinatura opcional) |
| POST | `/api/demo/pay` | confirma o pagamento simulado (só no modo demo) |
| GET | `/api/admin/session` | informa se a sessão do painel está autenticada |
| POST | `/api/admin/login` | valida `ADMIN_PASSWORD` e cria a sessão do painel |
| POST | `/api/admin/logout` | encerra a sessão do painel |
| GET | `/api/admin/orders` | lista completa dos pedidos (exige sessão) |

O servidor nunca confia no preço vindo do cliente: os itens são reconstruídos a partir de `data/products.json`, com quantidade limitada a 10 por item. Frete grátis em todos os pedidos (`shipping` zerado em `server.js`).

## Editar a loja

- Produtos: `data/products.json` (`id`, `name`, `description`, `price_cents`, `image`, `tag`).
- Nome, tagline e moeda: `data/store.json`.
- Frete: constante `shipping` em `server.js` (hoje `free_threshold_cents: 0`, `fee_cents: 0`).
- Cores, tipografia e layout: `public/css/styles.css`.

## Antes de produção

- Use as credenciais de produção da conta real e defina `MERCADO_PAGO_SANDBOX=false`.
- Configure `BASE_URL` com o domínio HTTPS final e cadastre o webhook no painel do Mercado Pago (ou defina `MERCADO_PAGO_WEBHOOK_SECRET`).
- Defina um `ADMIN_PASSWORD` forte e mantenha o painel em HTTPS — o cookie de sessão passa a usar `Secure` automaticamente.
- Troque `data/orders.json` por SQLite/Postgres; o arquivo atende só demonstração e agora guarda dados pessoais (nome, telefone, endereço).
- Adicione rate limit em `/api/checkout`, estoque real, e-mail de confirmação e impostos.
- Remova o modo demo mantendo um gateway configurado.
# Silva-loja-pix
# Silva-loja-pix
