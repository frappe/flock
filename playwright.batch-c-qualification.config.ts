import fault from './playwright.fault.config';
import {defineConfig} from '@playwright/test';
// Isolated feature qualification only; it does not replace the normal stack gate.
export default defineConfig({
 ...fault,
 testMatch:/(?:daily-features|central-local|metering)\.spec\.ts/,
});
