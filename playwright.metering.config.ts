import fault from './playwright.fault.config';
import {defineConfig} from '@playwright/test';
export default defineConfig({...fault,testMatch:/metering\.spec\.ts/});
