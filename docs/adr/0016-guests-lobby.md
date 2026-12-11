# Resolve durable roles and lobby admission before media

Control owns Room policy, roles and revision-fenced waiting decisions, rechecking authoritative admission, bans, endpoint closure and the active Session under the Room lock before grant consumption or media allocation. Trusted backends assert initial roles, retained signed-in decisions are subject-scoped, and guest decisions remain scoped to Session, Subject and endpoint, with durable denial and no authority from adapter projections. Negotiate waiting with lobby protocol 1 and notify hosts of list invalidation over signaling while authoritative snapshots carry the named entries.

`remove_participant` revokes any retained `approved` restricted-room entry for that Subject alongside closing endpoints so stale application projections cannot silently readmit the participant. In `lobby.decide()`, active room ban checks run before `stale_lobby` revision/expiry validation so `subject_banned` takes precedence even on expired or terminal lobby entries. Waiting in the lobby precedes media admission and is excluded from the 3-second join admission budget.

A grant issued for an already bound Subject cannot re-assert a role: only the durable role authorizes `meeting_type` and backend pre-approval, so a retained guest or member can never open a restricted room or approve itself by asking the backend for a different role.
