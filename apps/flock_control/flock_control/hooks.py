app_name = "flock_control"
app_title = "Flock Control"
app_publisher = "Flock"
app_description = "Standalone realtime control plane"
app_email = "dev@example.invalid"
app_license = "MIT"
app_logo_url = "/assets/flock_control/images/logo.svg"
app_home = "/desk/project"
add_to_apps_screen = [
    {
        "name": "flock_control",
        "logo": app_logo_url,
        "title": "Flock",
        "route": app_home,
        "has_permission": "flock_control.permissions.has_app_permission",
    }
]
before_install = ["flock_control.bootstrap.ensure_site_encryption_key"]
before_migrate = ["flock_control.bootstrap.ensure_site_encryption_key"]
after_install = "flock_control.schema.after_migrate"
after_migrate = "flock_control.schema.after_migrate"
before_request = ["flock_control.public_api.forward"]
scheduler_events = {
    "hourly": ["flock_control.metering.retention.run"],
    "cron": {"* * * * *": ["flock_control.telemetry.publish"]},
}
