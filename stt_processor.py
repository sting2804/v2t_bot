import asyncio
import logging
import requests
from pathlib import Path
import tempfile
import os
import ffmpeg

logger = logging.getLogger(__name__)


class STTProcessor:
    def __init__(self, api_key: str = None):
        self.api_key = api_key
        self.base_url = "https://api.groq.com/openai/v1/audio/transcriptions"

    async def process_audio(self, file_path: str) -> str:
        if not self.api_key:
            return "🔑 GROQ_API_KEY не налаштовано у .env"

        try:
            mp3_path = await self._convert_to_mp3(file_path)
            text = await self._try_groq(mp3_path)
            Path(mp3_path).unlink(missing_ok=True)
            return text

        except Exception as e:
            logger.error(f"❌ STT: {e}")
            return "❌ Помилка розпізнавання"

    async def _try_groq(self, mp3_path: str) -> str:
        """Groq API — повертає ЧИСТИЙ ТЕКСТ при response_format=text"""
        with open(mp3_path, "rb") as audio_file:
            files = {"file": (Path(mp3_path).name, audio_file, "audio/mp3")}
            data = {
                "model": "whisper-large-v3",
                "response_format": "text",  # ✅ ТЕКСТ, не JSON!
                "language": "uk"
            }

            response = requests.post(
                self.base_url,
                headers={"Authorization": f"Bearer {self.api_key}"},
                files=files,
                data=data,
                timeout=30
            )

            logger.info(f"Groq status: {response.status_code}")
            logger.info(f"Response preview: {repr(response.text[:100])}")

            if response.status_code == 200:
                text = response.text.strip()  # ✅ ЧИТАЄМО ТЕКСТ!
                logger.info(f"Розпізнано: {repr(text[:50])}...")
                return text if text else "🤐 Не розпізнано"

            logger.error(f"Groq error: {response.text}")
            return f"❌ API: {response.status_code}"

    async def _convert_to_mp3(self, input_path: str) -> str:
        input_path = Path(input_path)
        mp3_path = tempfile.mktemp(suffix=".mp3")

        stream = ffmpeg.input(input_path)
        stream = ffmpeg.output(
            stream, mp3_path,
            acodec='mp3',
            ar=16000,
            ac=1,
            loglevel='quiet'
        )
        ffmpeg.run(stream, overwrite_output=True, quiet=True)
        return mp3_path
