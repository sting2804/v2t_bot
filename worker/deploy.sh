#!/bin/sh
# Деплой бота на Cloudflare Workers. Токени вводяться тут, у вашому терміналі.
set -eu
cd "$(dirname "$0")"

npx wrangler@4 login
npx wrangler@4 deploy

echo "Вставте токен бота від BotFather:"
npx wrangler@4 secret put BOT_TOKEN
printf 'Додати резервний ключ Groq (console.groq.com/keys)? [y/N] '
read -r ADD_GROQ
if [ "$ADD_GROQ" = "y" ]; then
  npx wrangler@4 secret put GROQ_API_KEY
fi

printf 'Вставте адресу воркера з виводу deploy (https://v2t-bot.<...>.workers.dev): '
read -r WORKER_URL
curl -fsS "${WORKER_URL%/}/setup"
echo
echo "Тепер напишіть боту /start, візьміть свій ID з відповіді та виконайте:"
echo "  cd $(pwd) && npx wrangler@4 secret put ALLOWED_USER_IDS"
