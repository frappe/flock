import frappe


def has_app_permission():
    return bool(frappe.has_permission("Project", "read"))
