import base from './playwright.config';
import {defineConfig} from '@playwright/test';
export default defineConfig({
 ...base,
 testMatch: /(?:live-captions|camera-publish|platform-hooks|guests-lobby|daily-features|group-calls|group-screen|group-join|group-speaker|small-session|authority-wire|lease-fanout|sharded-media|worker-failure|audio-startup|audio-selection|video-demand|layer-continuity|health-signaling|receive-stats|inventory-race|repair-authority|decode-stall|inventory-faults|video-health|video-receive-health|diagnostics|receive-health|media-health|activation|lifecycle|readiness|publication|recovery|recovery-crash|lost-join-reply|opid-resume|renewal)\.spec\.ts/,
 use: {
  ...base.use,
  browserName: process.env.FAULT_BROWSER === 'firefox' ? 'firefox' : 'chromium',
  launchOptions: process.env.FAULT_BROWSER === 'firefox' ? {
   firefoxUserPrefs: {'media.navigator.streams.fake':true,'media.navigator.permission.disabled':true,'media.autoplay.default':0,'media.autoplay.block-webaudio':false,'media.peerconnection.ice.loopback':true},
  } : base.use?.launchOptions,
 },
});
