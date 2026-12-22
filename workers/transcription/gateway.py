"""OpenAI-compatible batch transcription over HTTP."""

import io
import json
import sys
import time
import wave
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import uuid4

from protocol import WorkError

BUSY = {408, 429, 500, 502, 503, 504}
REFUSED = {401, 402, 403, 404}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Gateway:
    def __init__(self, url, key_file, model='morph/transcribe', *, waits=(10, 60), timeout=30):
        parsed = urlsplit(url)
        if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.query or parsed.fragment:
            raise ValueError('Invalid STT_URL')
        self.url = f'{parsed.scheme}://{parsed.netloc}{parsed.path.rstrip("/") or "/v1"}/audio/transcriptions'
        self.key_file, self.model, self.waits, self.timeout = Path(key_file), model, waits, timeout
        self.opener = build_opener(NoRedirect())
        self.key()

    def key(self):
        value = self.key_file.read_text().strip()
        if not value or len(value) > 4096 or len(value.splitlines()) > 1:
            raise WorkError('invalid_gateway_key', transient=True)
        return value

    def transcribe(self, pcm, sample_rate):
        audio = io.BytesIO()
        with wave.open(audio, 'wb') as out:
            out.setnchannels(1)
            out.setsampwidth(2)
            out.setframerate(sample_rate)
            out.writeframes(pcm)
        boundary = uuid4().hex
        body = (f'--{boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n{self.model}\r\n'
                f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\n'
                'Content-Type: audio/wav\r\n\r\n').encode() + audio.getvalue() + f'\r\n--{boundary}--\r\n'.encode()
        for wait in (*self.waits, None):
            try:
                request = Request(self.url, body, {'authorization': 'Bearer ' + self.key(),
                                                   'content-type': 'multipart/form-data; boundary=' + boundary})
                with self.opener.open(request, timeout=self.timeout) as response:
                    text = json.loads(response.read(1024 * 1024))['text']
                if not isinstance(text, str):
                    raise WorkError('invalid_model_output')
                return text.strip()
            except HTTPError as error:
                error.close()
                print(f'Transcription gateway answered HTTP {error.code}', file=sys.stderr, flush=True)
                if error.code not in BUSY:
                    raise WorkError('gateway_refused', transient=error.code in REFUSED) from None
            except (URLError, OSError) as error:
                print(f'Transcription gateway unreachable: {type(error).__name__}', file=sys.stderr, flush=True)
            if wait is None:
                raise WorkError('gateway_unavailable', transient=True)
            time.sleep(wait)
