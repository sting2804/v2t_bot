// Telegram voice-to-text бот на Cloudflare Workers: webhook -> Whisper -> відповідь.
// Основне розпізнавання — Workers AI; Groq — резерв, якщо задано GROQ_API_KEY.

import { Buffer } from "node:buffer";

const WORKERS_AI_MODEL = "@cf/openai/whisper-large-v3-turbo";
const GROQ_URL = "https://api.groq.com/openai/v1/audio/transcriptions";
const MAX_FILE_BYTES = 20 * 1024 * 1024; // ліміт getFile у Telegram Bot API
const MAX_MESSAGE_CHARS = 4000; // ліміт Telegram — 4096
const ALLOWED_UPDATES = ["message", "business_connection", "business_message", "guest_message"];
const TOO_BIG = "📦 Файл більший за 20 МБ — Telegram не дає ботам його завантажити.";
const NO_SPEECH = "🤐 Не вдалося розпізнати мовлення.";
// Whisper наслідує стиль підказки: з нею він охочіше ставить розділові знаки та великі
// літери. Обидві мови в тексті, щоб підказка не тягнула розпізнавання в одну з них.
const STYLE_PROMPT = "Привет! Как дела? Всё хорошо, спасибо. Добрий день! Як ваші справи? Усе гаразд, дякую.";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // Реєструє webhook на власну адресу. Повторний виклик нічого не ламає,
    // а всі значення беруться з секретів воркера, тому авторизація не потрібна.
    if (request.method === "GET" && url.pathname === "/setup") {
      const result = await telegram(env, "setWebhook", {
        url: `${url.origin}/webhook`,
        secret_token: await webhookSecret(env),
        allowed_updates: ALLOWED_UPDATES,
      });
      const info = await telegram(env, "getWebhookInfo", {});
      return Response.json(
        { ok: result.ok, description: result.description, allowed_updates: info.result?.allowed_updates },
        { status: result.ok ? 200 : 502 },
      );
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      const header = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (header !== (await webhookSecret(env))) {
        return new Response("forbidden", { status: 403 });
      }
      const update = await request.json();
      // У логи йдуть лише типи та назви полів, без тексту повідомлень та ID.
      console.log("update:", Object.keys(update).filter((key) => key !== "update_id").join(","));
      try {
        if (update.message) await handleMessage(env, update.message);
        if (update.business_connection) await handleBusinessConnection(env, update.business_connection);
        if (update.business_message) await handleBusinessMessage(env, update.business_message);
        if (update.guest_message) await handleGuestMessage(env, update.guest_message);
      } catch (error) {
        console.error("update failed:", error.message);
        if (update.message) {
          await reply(env, update.message, "❌ Помилка обробки. Спробуй ще раз.");
        }
      }
      // Завжди 200, інакше Telegram надсилатиме те саме оновлення повторно.
      return new Response("ok");
    }

    return new Response("v2t bot");
  },
};

function isAllowed(env, userId) {
  const allowed = (env.ALLOWED_USER_IDS || "").split(",").map((id) => id.trim()).filter(Boolean);
  return allowed.includes(String(userId));
}

async function handleMessage(env, message) {
  const userId = message.from?.id;
  if (!isAllowed(env, userId)) {
    if (message.chat.type === "private") {
      await reply(env, message, `🔒 Доступ закритий. Твій Telegram ID: ${userId}`);
    }
    return;
  }

  const media = pickMedia(message);
  if (!media) {
    if (message.chat.type === "private") {
      await reply(env, message, "🎤 Перешли мені голосове, кружечок або аудіофайл — поверну текст.");
    }
    return;
  }
  if (media.file_size > MAX_FILE_BYTES) {
    await reply(env, message, TOO_BIG);
    return;
  }

  await telegram(env, "sendChatAction", { chat_id: message.chat.id, action: "typing" });
  const text = await transcribe(env, media.file_id);
  for (const part of splitText(text || NO_SPEECH)) {
    await reply(env, message, part);
  }
}

// Режим секретаря: бот підключений до акаунта власника й бачить вибрані особисті чати.
// Усе, що він надсилає, іде лише у власний чат власника з ботом: business_connection_id
// навмисно не передається в жодне повідомлення, тож співрозмовник нічого не бачить.
async function handleBusinessConnection(env, connection) {
  if (!isAllowed(env, connection.user.id)) return;
  await send(
    env,
    connection.user_chat_id,
    connection.is_enabled
      ? "✅ Режим секретаря увімкнено. Текст чужих голосових із вибраних чатів надходитиме сюди."
      : "⏹ Режим секретаря вимкнено.",
  );
}

async function handleBusinessMessage(env, message) {
  const media = message.voice || message.video_note;
  if (!media) return;

  const info = await telegram(env, "getBusinessConnection", {
    business_connection_id: message.business_connection_id,
  });
  if (!info.ok) throw new Error(`getBusinessConnection: ${info.description}`);
  const connection = info.result;
  // Чужий акаунт, який підключив цього бота, не має витрачати наші ліміти.
  if (!connection.is_enabled || !isAllowed(env, connection.user.id)) return;
  if (message.from?.id === connection.user.id) return; // власні голосові не транскрибуємо

  const sender = message.from ?? message.chat;
  const name = [sender.first_name, sender.last_name].filter(Boolean).join(" ") || "невідомого";
  const username = sender.username ? ` (@${sender.username})` : "";
  const title = `${message.video_note ? "⭕ Кружечок" : "🎤 Голосове"} від ${name}${username}`;

  let body;
  try {
    body = media.file_size > MAX_FILE_BYTES ? TOO_BIG : (await transcribe(env, media.file_id)) || NO_SPEECH;
  } catch (error) {
    console.error("business message failed:", error.message);
    body = "❌ Помилка обробки.";
  }
  for (const part of splitText(`${title}:\n\n${body}`)) {
    await send(env, connection.user_chat_id, part);
  }
}

// Guest Mode: власник згадує бота у відповідь на голосове в будь-якому чаті. Відповідь
// на виклик лише одна і видима в тому чаті, тому туди йде тільки готовий текст, а
// підказки, помилки та продовження довгих записів — у власний чат власника з ботом.
async function handleGuestMessage(env, message) {
  const ownerId = message.from?.id;
  const replied = message.reply_to_message;
  console.log("guest fields:", Object.keys(message).join(","), "| reply fields:", Object.keys(replied ?? {}).join(","));
  if (!isAllowed(env, ownerId)) {
    console.log("guest call ignored: caller is not allowed");
    return;
  }

  const media = (replied && pickMedia(replied)) || pickMedia(message);
  if (!media) {
    console.log("guest call without media");
    await send(env, ownerId, "🎤 Щоб отримати текст, дай відповідь на голосове й згадай мене.");
    return;
  }
  if (media.file_size > MAX_FILE_BYTES) {
    await send(env, ownerId, TOO_BIG);
    return;
  }

  let text;
  try {
    text = (await transcribe(env, media.file_id)) || NO_SPEECH;
  } catch (error) {
    console.error("guest message failed:", error.message);
    await send(env, ownerId, "❌ Не вдалося обробити голосове з гостьового виклику.");
    return;
  }

  const [first, ...rest] = splitText(text);
  const answer = rest.length ? `${first}\n\n… (продовження — у чаті з ботом)` : first;
  const result = await telegram(env, "answerGuestQuery", {
    guest_query_id: message.guest_query_id,
    result: {
      type: "article",
      id: "transcript",
      title: "Транскрипція",
      input_message_content: { message_text: answer },
    },
  });
  if (!result.ok) {
    console.error("answerGuestQuery failed:", result.description);
    await send(env, ownerId, "⚠️ Не вдалося відповісти в тому чаті, тому надсилаю текст сюди.");
  }
  console.log("answerGuestQuery ok:", result.ok);
  for (const part of result.ok ? rest : [first, ...rest]) {
    await send(env, ownerId, part);
  }
}

function pickMedia(message) {
  if (message.voice) return message.voice;
  if (message.video_note) return message.video_note;
  if (message.audio) return message.audio;
  if (message.document?.mime_type?.startsWith("audio/")) return message.document;
  return null;
}

async function transcribe(env, fileId) {
  const info = await telegram(env, "getFile", { file_id: fileId });
  if (!info.ok) throw new Error(`getFile: ${info.description}`);

  const path = info.result.file_path;
  const download = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${path}`);
  if (!download.ok) throw new Error(`download: ${download.status}`);

  const audio = await download.arrayBuffer();

  try {
    return await transcribeWithWorkersAI(env, audio);
  } catch (error) {
    console.error("workers ai failed:", error.message);
    if (!env.GROQ_API_KEY) throw error;
    return transcribeWithGroq(env, audio, path);
  }
}

// Мову ніде не задаємо: Whisper визначає її сам (російська, українська тощо).
async function transcribeWithWorkersAI(env, audio) {
  const result = await env.AI.run(WORKERS_AI_MODEL, {
    audio: Buffer.from(audio).toString("base64"),
    task: "transcribe",
    initial_prompt: STYLE_PROMPT,
  });
  return result.text.trim();
}

async function transcribeWithGroq(env, audio, path) {
  // Telegram віддає голосові як .oga, а Groq знає лише .ogg.
  const extension = path.split(".").pop().toLowerCase().replace("oga", "ogg");
  const form = new FormData();
  form.append("file", new Blob([audio]), `audio.${extension}`);
  form.append("model", "whisper-large-v3");
  form.append("response_format", "json");
  form.append("temperature", "0");
  form.append("prompt", STYLE_PROMPT);

  const response = await fetch(GROQ_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.GROQ_API_KEY}` },
    body: form,
  });
  if (response.status === 429) return "⏳ Вичерпано безкоштовні ліміти розпізнавання. Спробуй пізніше.";
  if (!response.ok) throw new Error(`groq: ${response.status}`);
  return (await response.json()).text.trim();
}

export function splitText(text, limit = MAX_MESSAGE_CHARS) {
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = rest.lastIndexOf(" ", limit);
    if (cut <= 0) cut = limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  parts.push(rest);
  return parts;
}

function send(env, chatId, text) {
  return telegram(env, "sendMessage", { chat_id: chatId, text });
}

function reply(env, message, text) {
  return telegram(env, "sendMessage", {
    chat_id: message.chat.id,
    text,
    reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
  });
}

async function telegram(env, method, payload) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return response.json();
}

export async function webhookSecret(env) {
  const bytes = new TextEncoder().encode(`webhook:${env.BOT_TOKEN}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
