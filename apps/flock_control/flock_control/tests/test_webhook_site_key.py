from importlib import import_module
import json

import frappe
import pytest
from frappe.utils.password import decrypt, encrypt

from flock_control import hooks


@pytest.mark.parametrize("phase", ["before_install", "before_migrate"])
def test_workers_share_webhook_key_after_site_setup(tmp_path, phase):
    site = "webhook.localhost"
    directory = tmp_path / site
    (directory / "locks").mkdir(parents=True)
    (directory / "site_config.json").write_text("{}")
    (tmp_path / "apps.txt").write_text("frappe\nflock_control\n")

    def load_site():
        frappe.init(site=site, sites_path=str(tmp_path), force=True)

    def setup():
        for hook in getattr(hooks, phase, []):
            module, name = hook.rsplit(".", 1)
            getattr(import_module(module), name)()

    try:
        load_site()
        stale_setup = frappe.local.conf.copy()
        setup()
        load_site()
        second_worker = frappe.local.conf.copy()
        first = encrypt("first webhook secret")
        frappe.local.conf = second_worker
        second = encrypt("second webhook secret")

        frappe.local.conf = stale_setup
        setup()
        load_site()
        assert decrypt(first) == "first webhook secret"
        assert decrypt(second) == "second webhook secret"
        assert "encryption_key" in json.loads((directory / "site_config.json").read_text())
    finally:
        frappe.destroy()
