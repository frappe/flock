# 0051: Match bundled gallery subscriptions to visible camera slots

React and Vue Meeting grids own camera demand by default. Keep slots mounted when tracks stop so scrolling can bring a camera back. Preserve explicit control for custom layouts and opt-outs. Screen shares and audio retain existing policies.

Use CSS bounds of 360×240 and 720×480 to group thumbnails and medium tiles around the 180p and 360p layers with layout headroom. A 24 px band limits switching near a boundary. Coalesce resize and intersection events for 150 ms to avoid signaling every layout pass. These are initial heuristics. Respect the negotiated camera limit, stage priority and pins.

Rejoin with the last acknowledged demand, including an empty selection, to avoid a burst of unwanted video. When a controller stops after issuing demand, continue tracking publications at default quality until leave or explicit takeover. The server has no command to return to unconfigured demand.
