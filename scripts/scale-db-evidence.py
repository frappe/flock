import json
import os
from pathlib import Path
import frappe
root=Path.cwd()
os.chdir(root/".dev/control-bench/sites")
frappe.init(site='control.localhost',sites_path=str(root/'.dev/control-bench/sites'))
frappe.connect()
try:
    print('CONTROL_DB_LOCK_COUNTERS',json.dumps(frappe.db.sql("show global status where Variable_name like 'Innodb_row_lock_%'")))
finally:
    frappe.destroy()
