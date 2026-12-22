"""Control's delivery contract for operation topics."""

ENFORCEMENT_TOPICS = (
    'remove_participant', 'ban_subject', 'end_room', 'end_session', 'spotlight', 'close_endpoint',
)

NOTICE_TOPICS = ('role_changed', 'lobby_changed')

NO_DELIVERY_TOPICS = (
    'issue_grant', 'consume_grant', 'admit', 'release_connection', 'ensure_session',
    'ensure_room', 'lobby_decision', 'set_role', 'approve_member',
    'usage_checkpoint', 'usage_revision', 'usage_seal',
)


def requires_delivery(topic):
    if topic in ENFORCEMENT_TOPICS:
        return True
    if topic not in NO_DELIVERY_TOPICS:
        raise ValueError(f'Undeclared Control delivery topic: {topic}')
    return False
