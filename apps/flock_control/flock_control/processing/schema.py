"""Additive, processing-owned tables. Each transition commits with its audit entry."""
import frappe


def migrate():
    for statement in (
        """create table if not exists jb_processing_pool (
            name varchar(64) primary key
        ) engine=InnoDB""",
        """create table if not exists jb_processing_run (
            id char(32) primary key, kind varchar(32) not null, project varchar(140) not null,
            session varchar(140) not null, pool varchar(64) not null, gateway char(32) not null,
            configuration text not null, output_refs text not null, state varchar(16) not null,
            active_scope char(64) unique, owner_until bigint not null,
            attempt char(32), attempt_count int not null default 0, retry_at bigint not null default 0,
            index pool_state (pool,state,owner_until)
        ) engine=InnoDB""",
        """create index if not exists processing_project on jb_processing_run (project)""",
        """create index if not exists processing_finished on jb_processing_run (kind,state,retry_at)""",
        """create table if not exists jb_processing_attempt (
            id char(32) primary key, run char(32) not null, ordinal int not null,
            state varchar(16) not null, credential_hash char(64) not null,
            lease_until bigint not null, unique (run,ordinal)
        ) engine=InnoDB""",
        """create table if not exists jb_processing_audit (
            sequence bigint primary key auto_increment, run char(32) not null,
            attempt char(32), event varchar(32) not null, at_ms bigint not null,
            index run_events (run,sequence)
        ) engine=InnoDB""",
    ):
        frappe.db.sql(statement)
    for statement in (
        """create table if not exists jb_capture (
            id char(32) primary key, job char(32) not null unique, project varchar(140) not null,
            room varchar(140) not null, started bigint not null, ended bigint,
            title varchar(160) not null, names text not null, gaps mediumtext not null,
            bytes bigint not null default 0, allowance bigint not null, last_seen bigint not null,
            outcome varchar(16), artifact longtext, acknowledged tinyint not null default 0,
            index project_capture (project,ended), index cleanup (outcome,acknowledged,ended)
        ) engine=InnoDB""",
        """create table if not exists jb_capture_source (
            capture char(32) not null, id char(32) not null, speaker_id varchar(256) not null,
            speaker_name varchar(200) not null, start_ms int not null, end_ms int not null,
            digest char(64) not null, size int not null, pcm mediumblob not null,
            transcript text, primary key (capture,id)
        ) engine=InnoDB""",
        """create table if not exists jb_transcription_usage (
            source char(32) primary key, payload text not null
        ) engine=InnoDB""",
        """create table if not exists jb_capture_source_binding (
            capture char(32) not null, source char(32) not null, connection varchar(140) not null,
            generation varchar(140) not null, observed bigint not null, primary key (capture,source)
        ) engine=InnoDB""",
        """create table if not exists jb_transcription_worker (
            id char(32) primary key, seen bigint not null
        ) engine=InnoDB""",
        """create table if not exists jb_transcription_rate (
            minute bigint primary key, samples bigint not null
        ) engine=InnoDB""",
        """create table if not exists jb_transcription_project (
            project varchar(140) primary key, last_claim bigint not null
        ) engine=InnoDB""",
    ):
        frappe.db.sql(statement)

    for statement in (
        """alter table jb_capture
            add column if not exists video tinyint not null default 0,
            add column if not exists transcribe tinyint not null default 1,
            add column if not exists audio_interrupted tinyint not null default 0,
            add column if not exists stop_reason varchar(32)""",
        """create table if not exists jb_recording (
            capture char(32) primary key, run char(32) not null unique,
            allowance bigint not null, retained bigint not null default 0, source_bytes bigint not null default 0,
            connection varchar(140), generation varchar(140), began bigint,
            captured_at bigint,
            outcome varchar(16), artifact text, acknowledged bigint,
            cleaned tinyint not null default 0, attempt_gc tinyint not null default 0,
            gc_failures int not null default 0, gc_next_at bigint not null default 0,
            deleted tinyint not null default 0,
            attached tinyint not null default 0, realm char(64) not null
        ) engine=InnoDB""",
        """alter table jb_capture_source add column if not exists codec varchar(8) not null default 'pcm'""",
        """alter table jb_capture_source add column if not exists opus_digest char(64)""",
        """alter table jb_recording add column if not exists realm char(64) not null,
            add column if not exists source_bytes bigint not null default 0,
            add column if not exists attempt_gc tinyint not null default 0,
            add column if not exists gc_failures int not null default 0,
            add column if not exists gc_next_at bigint not null default 0,
            add column if not exists captured_at bigint""",
        """create index if not exists recording_attempt_gc on jb_recording (realm, cleaned, attempt_gc, gc_failures, run)""",
        """create index if not exists recording_cleanup on jb_recording (realm, cleaned, deleted, gc_failures, run)""",
        """create table if not exists jb_recording_worker (
            id char(32) primary key, seen bigint not null, realm char(64) not null
        ) engine=InnoDB""",
        """alter table jb_recording_worker add column if not exists realm char(64) not null""",
        """create table if not exists jb_recording_usage (
            source char(32) primary key, payload text not null, realm char(64) not null
        ) engine=InnoDB""",
        """alter table jb_recording_usage add column if not exists realm char(64) not null""",
    ):
        frappe.db.sql(statement)
