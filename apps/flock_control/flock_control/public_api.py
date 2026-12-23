"""Pilot sends every public request to Frappe, so Frappe passes `/v1/` on to the API gateway."""
import re

import frappe

PUBLIC_PATH = re.compile(r'/v1(?:/[A-Za-z0-9_-]+)+')
REQUEST_HEADERS = ('Authorization', 'Content-Type', 'If-None-Match')
HOP_HEADERS = {'connection', 'keep-alive', 'transfer-encoding', 'date', 'server'}


def forward():
    request = frappe.local.request
    if not PUBLIC_PATH.fullmatch(request.path):
        return
    import requests
    from werkzeug.exceptions import HTTPException
    from werkzeug.wrappers import Response

    port = (frappe.conf.get('flock') or {}).get('SERVER_PORT') or 7880
    query = request.query_string.decode()
    try:
        upstream = requests.request(
            request.method, f'http://127.0.0.1:{port}{request.path}' + (f'?{query}' if query else ''),
            data=request.get_data(), headers={name: request.headers[name] for name in REQUEST_HEADERS if name in request.headers},
            stream=True, allow_redirects=False, timeout=(2, 30))
    except requests.RequestException:
        raise HTTPException(response=Response('{"code":"control_unavailable"}', 503, content_type='application/json')) from None
    response = Response(upstream.raw.stream(65536, decode_content=False), upstream.status_code,
                        headers=[(name, value) for name, value in upstream.headers.items() if name.lower() not in HOP_HEADERS])
    response.call_on_close(upstream.close)
    raise HTTPException(response=response)
