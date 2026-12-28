# BRL.dev — loja com checkout Mercado Pago

Loja completa com catálogo, sacola persistente, frete calculado no servidor e checkout integrado ao **Mercado Pago (Checkout Pro via Orders API)**. Sem framework e sem build: Node.js + Express no backend, HTML/CSS/JS puro no front.

## Requisitos

- Node.js 18 ou superior (usa `fetch` global e `AbortSignal.timeout`).
- Conta no Mercado Pago com credenciais de produção para cobrar de verdade.

## Rodar

```bash
npm install
npm start
```

A loja sobe em `http://localhost:4173` (porta definida em `PORT`). Nesta máquina a porta 3000 já está ocupada por outro serviço, por isso o `.env` usa 4173.

O checkout usa exclusivamente o **Mercado Pago**. Sem `MERCADO_PAGO_ACCESS_TOKEN`, o servidor sobe com aviso e o checkout de pedidos pagos responde indisponível (pedidos de valor zero continuam sendo confirmados).

## Configuração (`.env`)

| Variável | Obrigatória | Descrição |
|---|---|---|
| `PORT` | não | Porta do servidor (padrão `3000`; o `.env` deste projeto usa `4173`). |
| `BASE_URL` | sim | URL pública da loja, sem barra final. Em produção precisa ser **HTTPS**. |
| `TRUST_PROXY` | não | Só defina se houver proxy reverso na frente (`1`, `true`, `loopback, 10.0.0.0/8`). Sem proxy, deixe vazio para o `req.ip` vir do socket. |
| `MERCADO_PAGO_ACCESS_TOKEN` | sim | Access Token de produção (`APP_USR-...`). Fica **somente no servidor**. |
| `MERCADO_PAGO_PUBLIC_KEY` | não | Public Key (`APP_USR-...`); não é usada pelo fluxo atual de redirect, mas fica disponível. |
| `MERCADO_PAGO_SANDBOX` | não | `false` em produção; `true` para credenciais de teste. |
| `MERCADO_PAGO_3DS` | não | `true` (padrão) ativa 3DS com `liability_shift: required`; `false` desativa. |
| `MERCADO_PAGO_WEBHOOK_SECRET` | recomendada | Segredo da assinatura `x-signature` do webhook. Sem ele, a assinatura não é validada. |
| `ADMIN_PASSWORD` | sim (para o painel) | Senha forte do painel `/admin`. Vazio = painel desativado. |

Nunca versione o `.env` (ele já está no `.gitignore`). Em plataformas de deploy, use as variáveis de ambiente do painel.

## Pagamento com Mercado Pago

O checkout cria uma **order** em `POST /v1/orders` e redireciona o comprador para `checkout_url`. O pedido enviado inclui:

- itens e frete recalculados no servidor (o cliente nunca define preço);
- `external_reference` = ID interno do pedido;
- `payer.email`, `first_name`, `last_name` e telefone do cliente;
- `config.statement_descriptor` (configurável em `data/store.json`);
- `config.online.success_url`, `failure_url`, `pending_url` e `auto_return` (quando `BASE_URL` é HTTPS);
- `config.online.transaction_security` com `validation: on_fraud_risk` e `liability_shift: required`;
- `X-Idempotency-Key` para evitar orders duplicadas em retries.

O servidor confere **valor e moeda** da order/pagamento antes de marcar o pedido como pago.

### Webhook

`POST /api/webhook/mercadopago` aceita notificações de **Order** (`type=order`, evento `order.processed`) e também de payment (legado).

1. No painel do Mercado Pago, cadastre a URL `https://SEU-DOMINIO/api/webhook/mercadopago`.
2. Selecione o evento **Order (Mercado Pago)**.
3. Copie o segredo para `MERCADO_PAGO_WEBHOOK_SECRET`.

A assinatura é validada com HMAC SHA-256 de `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`. Ao receber a notificação, o servidor busca `GET /v1/orders/{id}`, confere o valor e confirma o pedido.

### Teste local

O Mercado Pago descarta back URLs que não sejam HTTPS. Em `localhost`, a loja guarda o pedido pendente no navegador e mostra a barra “aguardando confirmação”; ao voltar, o servidor consulta `GET /v1/orders/{id}` e reconcilia. Para testar retorno automático e webhook de verdade, exponha a porta com um túnel HTTPS:

```bash
cloudflared tunnel --url http://localhost:4173
# em outro terminal:
BASE_URL=https://sua-url.trycloudflare.com npm start
```

Pague com um **usuário de teste comprador** e os [cartões de teste](https://www.mercadopago.com.br/developers/pt/docs/checkout-pro/additional-content/test-cards) oficiais (ex.: Mastercard `5031 4332 1540 6351`, CVV `123`, validade futura).

## Painel administrativo

Acesse `/admin` e entre com `ADMIN_PASSWORD`. A sessão dura 12 horas em cookie `HttpOnly`/`SameSite=Strict` (com `Secure` quando `BASE_URL` é HTTPS). Após 5 tentativas erradas, o login fica bloqueado por 15 minutos por IP.

O painel mostra cliente, e-mail, telefone, endereço, itens, subtotal, frete, total, status, datas e dados do Mercado Pago (order, pagamento e método). Inclui estatísticas (pedidos, pagos, pendentes, receita paga, ticket médio), busca, filtros e exportação CSV.

## Estrutura

```
server.js              API + servidor estático
data/store.json        nome, tagline, moeda e statement_descriptor
data/products.json     catálogo (preços em centavos)
data/services.json     serviços exibidos na vitrine (faixas de preço em centavos)
data/orders.json       pedidos persistidos (criado em runtime)
public/index.html      vitrine + serviços + sacola + dados de entrega (nome, telefone, e-mail, endereço)
public/sucesso.html    confirmação do pedido
public/admin.html      painel de pedidos
public/js/store.js     carrinho, render, redirecionamento, pedido pendente
public/js/success.js   status do pedido com polling
public/js/admin.js     login, filtros, estatísticas e CSV do painel
public/css/styles.css  visual da loja
public/css/admin.css   visual do painel
public/img/*.svg       arte dos produtos
```

## API

| Método | Rota | O que faz |
|---|---|---|
| GET | `/api/store` | catálogo, serviços e regra de frete |
| POST | `/api/checkout` | valida itens e dados do cliente (nome, e-mail, telefone, endereço), recalcula preços, cria o pedido e devolve a URL de pagamento |
| GET | `/api/orders/:id` | status do pedido; reconcilia Mercado Pago se estiver pendente |
| POST | `/api/webhook/mercadopago` | confirma orders/pagamentos do Mercado Pago (assinatura opcional) |
| GET | `/api/admin/session` | informa se a sessão do painel está autenticada |
| POST | `/api/admin/login` | valida `ADMIN_PASSWORD` e cria a sessão do painel |
| POST | `/api/admin/logout` | encerra a sessão do painel |
| GET | `/api/admin/orders` | lista completa dos pedidos (exige sessão) |

O servidor nunca confia no preço vindo do cliente: os itens são reconstruídos a partir de `data/products.json`, com quantidade limitada a 10 por item. Frete grátis em todos os pedidos (`shipping` zerado em `server.js`).

Pedidos com total zero (ex.: apenas o Certificado SSL gratuito) são marcados como pagos automaticamente e levam direto à página de confirmação. Em pedidos pagos, itens de preço zero não são enviados ao Mercado Pago, que exige itens com valor positivo.

## Editar a loja

- Produtos: `data/products.json` (`id`, `name`, `description`, `price_cents`, `image`, `tag`; opcionais `price_label` para exibir a faixa no card e `unit` para o período na sacola, ex.: `por mês`). O valor cobrado é `price_cents` (o inicial da faixa).
- Serviços e valores: `data/services.json` (`id`, `name`, `description`, `price_min_cents`, `price_max_cents`).
- Nome, tagline, moeda e `statement_descriptor`: `data/store.json`.
- Frete: constante `shipping` em `server.js` (hoje `free_threshold_cents: 0`, `fee_cents: 0`).
- Cores, tipografia e layout: `public/css/styles.css`.

## Segurança e persistência

- Rate limit em memória por IP em `/api/checkout` (30/15min) e `/api/orders/:id` (120/min).
- Login do painel com bloqueio por IP e verificação de senha em tempo constante.
- `orders.json` é gravado de forma atômica (`tmp` + `rename`); um arquivo inválido é preservado como `.corrupt-<timestamp>` em vez de ser apagado.
- Falhas de escrita retornam 500 sem derrubar o processo; a fila de gravação se recupera.
- Todo pedido passa por conferência de valor/moeda no Mercado Pago antes de ser marcado como pago.

## Antes de produção

- Use credenciais de **produção** e `MERCADO_PAGO_SANDBOX=false`.
- Configure `BASE_URL` com o domínio HTTPS final e `TRUST_PROXY` se houver proxy reverso.
- Cadastre o webhook no painel do Mercado Pago (evento **Order**) e defina `MERCADO_PAGO_WEBHOOK_SECRET`.
- Defina um `ADMIN_PASSWORD` forte.
- Não versione o `.env` e mantenha o Access Token em segredo (rotacione se ele for exposto).
- Troque `data/orders.json` por SQLite/Postgres; o arquivo atende só uso simples e guarda dados pessoais (nome, e-mail, telefone, endereço).
- Adicione estoque real, e-mail de confirmação, impostos e um store compartilhado para o rate limit se rodar em várias instâncias.
