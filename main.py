import asyncio
import logging
from pathlib import Path

from aiogram import Bot, Dispatcher, F
from aiogram.filters import Command
from aiogram.types import Message, Voice, Audio

from config import BOT_TOKEN, GROQ_API_KEY
from stt_processor import STTProcessor

# Налаштування логування
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

bot = Bot(token=BOT_TOKEN)
dp = Dispatcher()

# Ініціалізуємо Whisper з ключем з config
stt = STTProcessor(GROQ_API_KEY)

@dp.message(Command("start"))
async def start_handler(message: Message):
    await message.answer(
        "🎤 Привіт! Надсилай голосові або аудіо — перетворю у текст.\n\n"
        f"✅ STT: {'Groq Whisper' if GROQ_API_KEY else '❌ Не налаштовано'}"
    )

@dp.message(F.voice)
async def voice_handler(message: Voice):
    """Обробка голосових повідомлень"""
    await message.answer("🔄 Перетворюю голос у текст...")

    try:
        # Завантажуємо файл
        file = await bot.get_file(message.voice.file_id)
        file_path = f"/tmp/{message.voice.file_id}.ogg"

        await bot.download_file(file.file_path, file_path)

        # Перетворюємо
        text = await stt.process_audio(file_path)

        await message.reply(f"📝 <b>{text}</b>", parse_mode="HTML")
        Path(file_path).unlink(missing_ok=True)  # чистимо
    except Exception as e:
        logger.error(f"Помилка обробки voice: {e}")
        await message.reply("❌ Помилка обробки. Спробуй ще раз.")


@dp.message(F.audio)
async def audio_handler(message: Audio):
    """Обробка аудіофайлів"""
    await message.answer("🔄 Перетворюю аудіо у текст...")

    try:
        file = await bot.get_file(message.audio.file_id)
        file_path = f"/tmp/{message.audio.file_id}.{message.audio.mime_type.split('/')[-1]}"

        await bot.download_file(file.file_path, file_path)
        text = await stt.process_audio(file_path)

        await message.reply(f"📝 <b>{text}</b>", parse_mode="HTML")
        Path(file_path).unlink(missing_ok=True)
    except Exception as e:
        logger.error(f"Помилка обробки audio: {e}")
        await message.reply("❌ Помилка обробки. Спробуй ще раз.")

@dp.message(Command("test"))
async def test_handler(message: Message):
    await message.reply(f"🔑 API ключ: {'Є' if stt.api_key else 'НІ'}")

async def main():
    """Запуск бота"""
    logger.info("🚀 Стартуємо бота...")
    await dp.start_polling(bot)


if __name__ == "__main__":
    asyncio.run(main())
