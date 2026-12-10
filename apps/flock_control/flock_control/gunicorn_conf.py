def post_worker_init(worker):
    from flock_control.api import warm_worker
    warm_worker()
