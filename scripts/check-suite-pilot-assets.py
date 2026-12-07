"""Check the unauthenticated pilot login's actual stylesheet/script responses."""
import json
import sys
from pathlib import Path
from html.parser import HTMLParser
from urllib.parse import urljoin
from urllib.request import urlopen

class Assets(HTMLParser):
    def __init__(self):
        super().__init__(); self.urls = {}

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == 'link' and attrs.get('rel') == 'stylesheet':
            self.urls[attrs['href']] = 'text/css'
        if tag == 'script' and attrs.get('src'):
            self.urls[attrs['src']] = 'javascript'

def check_sdk():
    root = Path(__file__).resolve().parents[1]
    assets = root / '.dev/suite-pilot/source/suite/public/frontend/assets'
    expected = root / 'packages/core/dist/index.js'
    if not expected.is_file():
        raise SystemExit('Build the current SDK before checking pilot assets: yarn build')
    embedded = []
    for path in assets.glob('*.js.map'):
        source_map = json.loads(path.read_text())
        for name, content in zip(source_map.get('sources', []), source_map.get('sourcesContent', []), strict=False):
            if name.endswith('@finch/core/dist/index.js'):
                embedded.append(content)
    if not embedded or any(content != expected.read_text() for content in embedded):
        raise SystemExit('Pilot SDK bundle is stale or unverifiable. Rebuild the owned pilot frontend with the current SDK; see the pilot setup instructions in README.md.')
    print('Pilot SDK bundle PASS: matches current built SDK')


def main():
    check_sdk()
    if '--sdk-only' in sys.argv:
        return
    base = 'http://127.0.0.1:18082/login'
    page = Assets(); page.feed(urlopen(base, timeout=10).read().decode())
    assert page.urls, 'Login has no stylesheet/script references'
    errors = []
    for path, content_type in page.urls.items():
        try:
            with urlopen(urljoin(base, path), timeout=10) as response:
                assert content_type in response.headers.get('Content-Type', ''), 'Wrong content type'
                assert response.read(), 'Empty asset'
        except Exception as error:
            errors.append(path + ': ' + str(error))
    if errors:
        raise SystemExit('\n'.join(errors))
    print('Login assets PASS:', len(page.urls), 'stylesheets/scripts')

if __name__ == '__main__': main()
