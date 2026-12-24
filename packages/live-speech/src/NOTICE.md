Speech detector implementation adapted from Suite's
`suite/meet/sfu-server/src/stt/SpeechDetector.ts`, read from the local reference
checkout on 2026-11-17. Suite distributes that implementation under GNU AGPL v3,
the same license as Flock (see the repository `LICENSE`). The model has its
independent MIT license and pinned source manifest in
`packages/server/assets/silero-vad/`.

The decoder installer downloads imageio-ffmpeg 0.6.0's Linux x64 wheel, verifies
its SHA-256 and extracts FFmpeg 7.0.2 into ignored local development state. It
executes no Python package code. The wheel and binary hashes are pinned in the
installer. No decoder binary is distributed in this repository. Control
and the recorder use it; caption workers do not. Deployments must supply and
qualify their own `FFMPEG_PATH`.

Caption workers decode Opus with `opus-decoder` (MIT), which contains libopus
(BSD 3-Clause) compiled to WebAssembly.

The optional local speech server uses NVIDIA's `parakeet-tdt-0.6b-v2` model, converted to ONNX by the
sherpa-onnx project and licensed under CC BY 4.0. The installer downloads it; it is not part of this repository.
