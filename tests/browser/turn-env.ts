/** Set the fixture TURN environment for one test and restore the exact prior
 * values in `finally`. Playwright reuses worker processes across files, so a
 * mutation without a restore leaks into an unrelated later spec. */
export function useTurnEnv(urls = 'turn:127.0.0.1:3478?transport=udp') {
  const previous = {
    TURN_SECRET_FILE: process.env.TURN_SECRET_FILE,
    TURN_URLS: process.env.TURN_URLS,
  };
  process.env.TURN_SECRET_FILE = process.cwd() + '/.dev/data/turn-secret';
  process.env.TURN_URLS = urls;
  return () => {
    for (const [name, value] of Object.entries(previous) as [keyof typeof previous, string | undefined][]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}
