#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Some metering and stack reporter fixtures create temporary directories here.
mkdir -p .dev

# The full test suite also exercises the running control and media services.
exec tsx --test --test-reporter=tap \
  tests/async-spool.test.ts \
  tests/auth.test.ts \
  tests/authority-fencing.test.ts \
  tests/authority-supervisor.test.ts \
  tests/caption-config.test.ts \
  tests/caption-connection.test.ts \
  tests/caption-phrases.test.ts \
  tests/caption-processor.test.ts \
  tests/caption-room.test.ts \
  tests/caption-speech-limit.test.ts \
  tests/caption-vad.test.ts \
  tests/caption-warm-socket.test.ts \
  tests/connection-diagnostics.test.ts \
  tests/control-health.test.ts \
  tests/datum-agent.test.ts \
  tests/datum-role.test.ts \
  tests/execution-pool-sim.test.ts \
  tests/framework-ssr.test.ts \
  tests/framework.test.ts \
  tests/health-feed.test.ts \
  tests/initial-sdk-demand.test.ts \
  tests/join-budget-joined.test.ts \
  tests/joins.test.ts \
  tests/journal.test.ts \
  tests/known-intermittent.test.ts \
  tests/input-ownership.test.ts \
  tests/media-codecs-transport.test.ts \
  tests/media-health.test.ts \
  tests/mediasoup-install.test.ts \
  tests/metering-coalescing.test.ts \
  tests/metering-quarantine-cli.test.ts \
  tests/metering-retirement.test.ts \
  tests/metering-spool.test.ts \
  tests/pilot-usage-readback.test.ts \
  tests/opus.test.ts \
  tests/playback.test.ts \
  tests/port-plan.test.ts \
  tests/problem-report.test.ts \
  tests/recording-capture.test.ts \
  tests/recording-finalize.test.ts \
  tests/recording-layers.test.ts \
  tests/recording-receiver.test.ts \
  tests/relay-outage-sdk.test.ts \
  tests/renewal-continuity.test.ts \
  tests/renewal-sequence.test.ts \
  tests/room-data.test.ts \
  tests/roster-gap-pagination.test.ts \
  tests/roster-resync-storm.test.ts \
  tests/screen-rate.test.ts \
  tests/screen-replacement.test.ts \
  tests/sdk-media-controls.test.ts \
  tests/sdk-resilience.test.ts \
  tests/selection-levels.test.ts \
  tests/server-sdk.test.ts \
  tests/session.test.ts \
  tests/sfu-hotpaths.test.ts \
  tests/shared-stage-sdk.test.ts \
  tests/publish-transport-replacement.test.ts \
  tests/subscription-race.test.ts \
  tests/signaling-continuity.test.ts \
  tests/stack-health.test.ts \
  tests/signal-compression.test.ts \
  tests/stack-reporter.test.ts \
  tests/stall-trace.test.ts \
  tests/thumbnail-layers.test.ts \
  tests/transcription-capture.test.ts \
  tests/transcription-captioned.test.ts \
  tests/transport-lifecycle.test.ts \
  tests/turn.test.ts \
  tests/uplink-probe.test.ts \
  tests/video-layer-recovery.test.ts \
  tests/video-start-floor.test.ts \
  tests/webhooks.test.ts
