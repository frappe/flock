"""Unit tests for ControlError HTTP status mapping in flock_control.api."""

import pytest

from flock_control.api import _error_status


@pytest.mark.parametrize(
    ('code', 'expected'),
    [
        ('not_found', '404 Not Found'),
        ('e2ee_unsupported', '422 Unprocessable Entity'),
        ('project_room_limit', '429 Too Many Requests'),
        ('project_connection_limit', '429 Too Many Requests'),
        ('project_turn_limit', '429 Too Many Requests'),
        ('project_budget_exceeded', '429 Too Many Requests'),
        ('project_recording_limit', '429 Too Many Requests'),
        ('project_speech_limit', '429 Too Many Requests'),
        ('control_unavailable', '503 Service Unavailable'),
        ('recording_capacity', '503 Service Unavailable'),
        ('recording_storage_limit', '503 Service Unavailable'),
        ('capture_busy', '503 Service Unavailable'),
        ('capture_capacity', '503 Service Unavailable'),
        ('capture_storage_limit', '503 Service Unavailable'),
        ('processing_busy', '503 Service Unavailable'),
        ('processing_capacity', '503 Service Unavailable'),
        ('replacement_unavailable', '503 Service Unavailable'),
        ('invalid_credentials', '403 Forbidden'),
        ('invalid_fleet_credentials', '403 Forbidden'),
        ('action_denied', '403 Forbidden'),
        ('provisioning_busy', '403 Forbidden'),
        ('scope_mismatch', '403 Forbidden'),
        ('invalid_request', '403 Forbidden'),
        ('project_suspended', '403 Forbidden'),
        ('credential_conflict', '403 Forbidden'),
        ('identity_confirmation_required', '403 Forbidden'),
        ('mapping_not_found', '403 Forbidden'),
        ('project_archived', '403 Forbidden'),
        ('project_inactive', '403 Forbidden'),
    ],
)
def test_error_status_mapping(code, expected):
    assert _error_status(code) == expected
