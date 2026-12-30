import gzip
import io

import pytest

from flock_control import api
from flock_control.authority.operations import ControlError

LIMIT = 4096


def request(raw, encoding='gzip'):
    environ = {'CONTENT_LENGTH': str(len(raw)), 'wsgi.input': io.BytesIO(raw)}
    return environ | ({'HTTP_CONTENT_ENCODING': encoding} if encoding else {})


def test_bodies_are_read_plain_or_compressed():
    body = b'{"rows":[' + b'1,' * 1000 + b'1]}'
    assert api._read_body(request(body, None), LIMIT) == body
    assert api._read_body(request(body, 'identity'), LIMIT) == body
    for encoding in ('gzip', ' GZIP '):
        assert api._read_body(request(gzip.compress(body), encoding), LIMIT) == body


@pytest.mark.parametrize('raw,encoding', [
    (gzip.compress(b'0' * (LIMIT + 1)), 'gzip'),
    (gzip.compress(b'0' * 50_000_000), 'gzip'),
    (gzip.compress(b'{}')[:-4], 'gzip'),
    (gzip.compress(b'{}') + b'more', 'gzip'),
    (b'{}', 'gzip'),
    (b'{}', 'br'),
    (b'0' * (LIMIT + 1), None),
])
def test_oversized_broken_or_unknown_bodies_are_refused(raw, encoding):
    with pytest.raises(ControlError, match='invalid_request'):
        api._read_body(request(raw, encoding), LIMIT)


def test_only_large_answers_to_willing_callers_are_compressed():
    large, small = {'rows': ['checkpoint'] * 200}, {'ok': True}
    plain, headers = api._encode_result({}, large)
    assert headers == []
    packed, headers = api._encode_result({'HTTP_ACCEPT_ENCODING': 'gzip, deflate'}, large)
    assert headers == [('Content-Encoding', 'gzip')]
    assert gzip.decompress(packed) == plain and len(packed) * 5 < len(plain)
    assert api._encode_result({'HTTP_ACCEPT_ENCODING': 'gzip'}, small) == (b'{"ok":true}', [])


@pytest.mark.parametrize('header,willing', [
    ('gzip', True), ('deflate, GZIP;q=0.5', True), ('*', True), ('br;q=1, gzip ; q=1', True),
    ('', False), ('gzip;q=0', False), ('gzip;q=0, *', False), ('*;q=0', False), ('identity', False), ('gzip;q=x', False),
])
def test_gzip_needs_a_positive_weight(header, willing):
    assert api._accepts_gzip(header) is willing
