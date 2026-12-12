#!/data/data/com.termux/files/usr/bin/bash

# --- CONFIGURAÇÕES ---
BRANCH="main" # Altere para "master" se o seu repositório usar esse nome
REPO_SSH="git@github.com:seu-usuario/seu-repositorio.git" # Usado apenas se o repo ainda não estiver vinculado
# ---------------------

# 1. Garante que o ssh-agent esteja ativo na sessão
if [ -z "$SSH_AUTH_SOCK" ]; then
    eval "$(ssh-agent -s)" > /dev/null
    ssh-add ~/.ssh/id_ed25519 2>/dev/null
fi

# 2. Inicializa o Git caso a pasta ainda não seja um repositório
if [ ! -d ".git" ]; then
    echo "Inicializando repositório Git..."
    git init
    git branch -M "$BRANCH"
    git remote add origin "$REPO_SSH"
fi

# 3. Verifica se há alterações para enviar
if [ -z "$(git status --porcelain)" ]; then
    echo "Nenhuma alteração detectada para enviar."
    exit 0
fi

# 4. Define a mensagem do commit (usa o argumento digitado ou data/hora automática)
if [ -z "$1" ]; then
    MENSAGEM="Atualização automática: $(date '+%d/%m/%Y %H:%M:%S')"
else
    MENSAGEM="$*"
fi

# 5. Executa o envio
echo "Adicionando arquivos..."
git add .

echo "Criando commit: '$MENSAGEM'..."
git commit -m "$MENSAGEM"

echo "Enviando para o GitHub ($BRANCH)..."
git push -u origin "$BRANCH"

echo "Concluído!"

