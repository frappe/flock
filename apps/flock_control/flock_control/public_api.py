"""Pilot sends every public request to Frappe, so Frappe passes `/v1/` on to the API gateway."""
from urllib.parse import quote

import frappe

PATH_CHARACTERS = "!$&'()*+,;=:@"
REQUEST_HEADERS = ('Authorization', 'Content-Type', 'If-None-Match')
HOP_HEADERS = {'connection', 'keep-alive', 'transfer-encoding', 'date', 'server'}


def forward():
    request = frappe.local.request
    root, version, *segments = request.path.split('/')
    if (root, version) != ('', 'v1') or not segments or {'', '.', '..'}.intersection(segments):
        return
    path = '/v1/' + '/'.join(quote(segment, safe=PATH_CHARACTERS) for segment in segments)
    import requests
    from werkzeug.exceptions import HTTPException
    from werkzeug.wrappers import Response

    port = (frappe.conf.get('flock') or {}).get('SERVER_PORT') or 7880
    query = request.query_string.decode()
    max_body = 256 * 1024
    if request.content_length is not None and request.content_length > max_body:
        raise HTTPException(response=Response('{"code":"invalid_request"}', 413, content_type='application/json'))
    cached = getattr(request, '_cached_data', None)
    if cached is not None:
        body = cached
    else:
        chunks, total = [], 0
        while total <= max_body:
            chunk = request.stream.read(max_body + 1 - total)
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        body = b''.join(chunks)
    if len(body) > max_body:
        raise HTTPException(response=Response('{"code":"invalid_request"}', 413, content_type='application/json'))
    try:
        upstream = requests.request(
            request.method, f'http://127.0.0.1:{port}{path}' + (f'?{query}' if query else ''),
            data=body, headers={'Accept-Encoding': request.headers.get('Accept-Encoding', 'identity'),
                     **{name: request.headers[name] for name in REQUEST_HEADERS if name in request.headers}},
            stream=True, allow_redirects=False, timeout=(2, 30))
    except requests.RequestException:
        raise HTTPException(response=Response('{"code":"control_unavailable"}', 503, content_type='application/json')) from None
    response = Response(upstream.raw.stream(65536, decode_content=False), upstream.status_code,
                        headers=[(name, value) for name, value in upstream.headers.items() if name.lower() not in HOP_HEADERS])
    response.call_on_close(upstream.close)
    raise HTTPException(response=response)
