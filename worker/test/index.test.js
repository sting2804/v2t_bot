import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker, { splitText, webhookSecret } from "../src/index.js";

let env;
let calls;
let aiCalls;
let aiFails;
let groqStatus;
let connection;
let guestOk;
let aiText;

beforeEach(() => {
  calls = [];
  aiCalls = [];
  aiFails = false;
  groqStatus = 200;
  guestOk = true;
  aiText = " Привіт від Workers AI ";
  connection = { id: "bc", user: { id: 1 }, user_chat_id: 1, is_enabled: true };
  env = {
    BOT_TOKEN: "test-token",
    GROQ_API_KEY: "test-key",
    ALLOWED_USER_IDS: "1, 2",
    AI: {
      run: async (model, input) => {
        aiCalls.push({ model, input });
        if (aiFails) throw new Error("quota exceeded");
        return { text: aiText };
      },
    },
  };
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/getFile")) return Response.json({ ok: true, result: { file_path: "voice/file_1.oga" } });
    if (url.endsWith("/getBusinessConnection")) return Response.json({ ok: true, result: connection });
    if (url.endsWith("/answerGuestQuery")) return Response.json({ ok: guestOk, description: "nope" });
    if (url.includes("/file/bot")) return new Response(new Uint8Array([1, 2, 3]));
    if (url.includes("groq.com")) return Response.json({ text: " Привет, як справи? " }, { status: groqStatus });
    return Response.json({ ok: true });
  };
});

const send = (message, secret) => sendUpdate({ message }, secret);

async function sendUpdate(update, secret) {
  const request = new Request("https://bot.example/webhook", {
    method: "POST",
    headers: { "X-Telegram-Bot-Api-Secret-Token": secret ?? (await webhookSecret(env)) },
    body: JSON.stringify(update),
  });
  return worker.fetch(request, env);
}

const base = { message_id: 10, chat: { id: 5, type: "private" }, from: { id: 1 } };
const sent = () => calls.filter((c) => c.url.endsWith("/sendMessage")).map((c) => JSON.parse(c.init.body).text);

const groqCall = () => calls.find((c) => c.url.includes("groq.com"));
const voice = { ...base, voice: { file_id: "f", file_size: 100 } };

test("голосове розпізнає Workers AI, Groq не викликається", async () => {
  const response = await send(voice);
  assert.equal(response.status, 200);
  assert.deepEqual(sent(), ["Привіт від Workers AI"]);
  assert.equal(aiCalls[0].model, "@cf/openai/whisper-large-v3-turbo");
  const { initial_prompt: prompt, ...input } = aiCalls[0].input;
  assert.deepEqual(input, { audio: "AQID", task: "transcribe" });
  assert.match(prompt, /Привет.*Добрий день/);
  assert.equal(groqCall(), undefined);
});

test("якщо Workers AI падає, працює Groq без примусової мови", async () => {
  aiFails = true;
  await send(voice);
  assert.deepEqual(sent(), ["Привет, як справи?"]);
  const form = groqCall().init.body;
  assert.equal(form.get("file").name, "audio.ogg");
  assert.equal(form.get("file").size, 3);
  assert.equal(form.get("language"), null);
  assert.equal(form.get("prompt"), aiCalls[0].input.initial_prompt);
});

test("без ключа Groq збій Workers AI дає повідомлення про помилку", async () => {
  aiFails = true;
  delete env.GROQ_API_KEY;
  const response = await send(voice);
  assert.equal(response.status, 200);
  assert.match(sent()[0], /Помилка/);
  assert.equal(groqCall(), undefined);
});

test("запит без правильного секрету відхиляється", async () => {
  const response = await send({ ...base, voice: { file_id: "f" } }, "wrong");
  assert.equal(response.status, 403);
  assert.equal(calls.length, 0);
});

test("сторонній користувач отримує свій ID, а Groq не викликається", async () => {
  await send({ ...base, from: { id: 99 }, voice: { file_id: "f" } });
  assert.match(sent()[0], /99/);
  assert.equal(aiCalls.length, 0);
  assert.equal(groqCall(), undefined);
});

test("завеликий файл не завантажується", async () => {
  await send({ ...base, audio: { file_id: "f", file_size: 21 * 1024 * 1024 } });
  assert.match(sent()[0], /20 МБ/);
  assert.ok(!calls.some((c) => c.url.endsWith("/getFile")));
});

test("збій обох сервісів дає зрозумілу відповідь і статус 200", async () => {
  aiFails = true;
  groqStatus = 500;
  const response = await send({ ...base, voice: { file_id: "f" } });
  assert.equal(response.status, 200);
  assert.match(sent()[0], /Помилка/);
});

test("/setup реєструє webhook із секретом", async () => {
  const response = await worker.fetch(new Request("https://bot.example/setup"), env);
  assert.equal(response.status, 200);
  const body = JSON.parse(calls[0].init.body);
  assert.ok(calls[1].url.endsWith("/getWebhookInfo"));
  assert.equal(body.url, "https://bot.example/webhook");
  assert.equal(body.secret_token, await webhookSecret(env));
  assert.deepEqual(body.allowed_updates, ["message", "business_connection", "business_message", "guest_message"]);
});

test("довгий текст ділиться на частини без втрати слів", () => {
  const text = "слово ".repeat(2000).trim();
  const parts = splitText(text);
  assert.ok(parts.every((p) => p.length <= 4000));
  assert.equal(parts.join(" "), text);
});

const incoming = {
  business_connection_id: "bc",
  message_id: 20,
  chat: { id: 77, type: "private", first_name: "Ірина" },
  from: { id: 77, first_name: "Ірина", username: "iryna" },
  voice: { file_id: "f", file_size: 100 },
};
const payloads = () => calls.filter((c) => c.url.endsWith("/sendMessage")).map((c) => JSON.parse(c.init.body));

test("секретар: текст чужого голосового бачить лише власник", async () => {
  await sendUpdate({ business_message: incoming });
  assert.deepEqual(payloads(), [{ chat_id: 1, text: "🎤 Голосове від Ірина (@iryna):\n\nПривіт від Workers AI" }]);
  assert.ok(!calls.some((c) => c.url.endsWith("/sendChatAction")));
});

test("секретар: помилка теж іде лише власнику", async () => {
  aiFails = true;
  groqStatus = 500;
  await sendUpdate({ business_message: incoming });
  assert.equal(payloads().length, 1);
  assert.equal(payloads()[0].chat_id, 1);
  assert.equal(payloads()[0].business_connection_id, undefined);
  assert.match(payloads()[0].text, /Помилка/);
});

test("секретар: чужий акаунт і вимкнене підключення ігноруються", async () => {
  connection.user = { id: 99 };
  await sendUpdate({ business_message: incoming });
  connection = { ...connection, user: { id: 1 }, is_enabled: false };
  await sendUpdate({ business_message: incoming });
  assert.deepEqual(payloads(), []);
  assert.equal(aiCalls.length, 0);
});

test("секретар: власні голосові та текст не обробляються", async () => {
  await sendUpdate({ business_message: { ...incoming, from: { id: 1 } } });
  calls = [];
  await sendUpdate({ business_message: { ...incoming, voice: undefined, text: "привіт" } });
  assert.deepEqual(calls, []);
  assert.equal(aiCalls.length, 0);
});

test("секретар: підключення підтверджується лише дозволеному власнику", async () => {
  await sendUpdate({ business_connection: { ...connection, user: { id: 99 }, user_chat_id: 99 } });
  assert.deepEqual(payloads(), []);
  await sendUpdate({ business_connection: connection });
  assert.equal(payloads()[0].chat_id, 1);
  assert.match(payloads()[0].text, /увімкнено/);
});

const guest = {
  guest_query_id: "q1",
  message_id: 30,
  chat: { id: 77, type: "private" },
  from: { id: 1 },
  text: "@v2t_grq_bot",
  reply_to_message: { message_id: 29, voice: { file_id: "f", file_size: 100 } },
};
const guestAnswers = () => calls.filter((c) => c.url.endsWith("/answerGuestQuery")).map((c) => JSON.parse(c.init.body));

test("гість: текст голосового з відповіді йде в чат", async () => {
  await sendUpdate({ guest_message: guest });
  const [answer] = guestAnswers();
  assert.equal(answer.guest_query_id, "q1");
  assert.equal(answer.result.input_message_content.message_text, "Привіт від Workers AI");
  assert.deepEqual(payloads(), []);
});

test("гість: чужий виклик мовчки ігнорується", async () => {
  await sendUpdate({ guest_message: { ...guest, from: { id: 99 } } });
  assert.deepEqual(calls, []);
  assert.equal(aiCalls.length, 0);
});

test("гість: підказка й помилка йдуть лише власнику", async () => {
  await sendUpdate({ guest_message: { ...guest, reply_to_message: undefined } });
  aiFails = true;
  groqStatus = 500;
  await sendUpdate({ guest_message: guest });
  assert.deepEqual(guestAnswers(), []);
  assert.deepEqual(payloads().map((p) => p.chat_id), [1, 1]);
});

test("гість: продовження довгого тексту надсилається власнику", async () => {
  aiText = "слово ".repeat(1500).trim();
  await sendUpdate({ guest_message: guest });
  const shown = guestAnswers()[0].result.input_message_content.message_text;
  assert.ok(shown.length <= 4096);
  assert.match(shown, /продовження/);
  assert.equal(payloads().length, 2);
  assert.ok(payloads().every((p) => p.chat_id === 1));
});

test("гість: якщо відповісти в чат не вдалося, весь текст отримує власник", async () => {
  guestOk = false;
  await sendUpdate({ guest_message: guest });
  assert.equal(payloads().at(-1).text, "Привіт від Workers AI");
});
