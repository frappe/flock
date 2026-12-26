import hashlib
import hmac
import json
import os
from pathlib import Path
from flock_control.authority.operations import ControlError


def authenticate_bearer(authorization, filename, prefix, error_code):
    try:
        saved = json.loads(Path(os.environ['FLOCK_DATA_DIR'], filename).read_text())
    except FileNotFoundError:
        raise ControlError(error_code) from None
    scheme, _, token = (authorization if isinstance(authorization, str) else '').partition(' ')
    if scheme != 'Bearer' or not token.startswith(prefix):
        raise ControlError(error_code)
    fleet = Path(os.environ['FLOCK_DATA_DIR'], 'fleet-secret').read_text().strip()
    if hmac.compare_digest(token.encode(), fleet.encode()):
        raise ControlError(error_code)
    hashed = hashlib.sha256(token.encode()).hexdigest().encode()
    for identity, value in saved.items():
        if identity and isinstance(value, str) and hmac.compare_digest(hashed, value.encode()):
            return identity
    raise ControlError(error_code)
