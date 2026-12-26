app_name = "flock_control"
app_title = "Flock Control"
app_publisher = "Flock"
app_description = "Standalone realtime control plane"
app_email = "dev@example.invalid"
app_license = "MIT"
before_install = ["flock_control.bootstrap.ensure_site_encryption_key"]
before_migrate = ["flock_control.bootstrap.ensure_site_encryption_key"]
after_install = "flock_control.schema.after_migrate"
after_migrate = "flock_control.schema.after_migrate"
before_request = ["flock_control.public_api.forward"]
scheduler_events = {
    "hourly": ["flock_control.metering.retention.run"],
    "cron": {"* * * * *": ["flock_control.telemetry.publish"]},
}
