export function scheduleOnce(callback: () => void, delay: number) {
  let fired = false;
  return setTimeout(() => {
    if (fired) return;
    fired = true;
    callback();
  }, delay);
}
