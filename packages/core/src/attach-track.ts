import {hasSuccessor,succeedIn} from './successors.js';
const playbackDocuments = new WeakMap<Document, { add: (resume: (interaction: boolean) => void) => () => void }>();
function ownPlaybackEvents(document: Document, resume: (interaction: boolean) => void) {
  let owner = playbackDocuments.get(document);
  if (!owner) {
    const attachments = new Set<(interaction: boolean) => void>();
    const interaction = (event: Event) => {
      if (event.isTrusted) for (const run of attachments) run(true);
    };
    const lifecycle = () => {
      if (document.visibilityState === 'visible') for (const run of attachments) run(false);
    };
    const window = document.defaultView;
    const listen = (remove: boolean) => {
      const method = remove ? 'removeEventListener' : 'addEventListener';
      document[method]('pointerdown', interaction, true);
      document[method]('keydown', interaction, true);
      document[method]('visibilitychange', lifecycle);
      document[method]('resume', lifecycle);
      window?.[method]('pageshow', lifecycle);
    };
    listen(false);
    owner = { add(run) {
      attachments.add(run);
      return () => {
        attachments.delete(run);
        if (!attachments.size) { listen(true); playbackDocuments.delete(document); }
      };
    } };
    playbackDocuments.set(document, owner);
  }
  return owner.add(resume);
}
const playbackOwners = new WeakMap<HTMLMediaElement, () => void>();
export function attachTrack(
  element: HTMLMediaElement,
  track: MediaStreamTrack,
  onError: (error: unknown) => void,
  onBlocked?: (blocked: boolean) => void,
): () => void {
  playbackOwners.get(element)?.();
  const kept = succeedIn(element, track), stream = kept ?? new MediaStream([track]);
  let detached = false, pending = false, blocked = false;
  const current = () => !detached && element.srcObject === stream && track.readyState !== 'ended';
  const play = async () => {
    if (!current() || pending) return;
    pending = true;
    try {
      await element.play();
      if (current()) { blocked = false; onBlocked?.(false); }
    } catch (error) {
      if (current()) {
        blocked = typeof error === 'object' && error !== null && 'name' in error && error.name === 'NotAllowedError';
        onBlocked?.(blocked);
        onError(error);
      }
    } finally { pending = false; }
  };
  const release = element.ownerDocument ? ownPlaybackEvents(element.ownerDocument, interaction => {
    if (blocked || (!interaction && element.paused)) void play();
  }) : () => {};
  const detach = () => {
    if (detached) return;
    detached = true;
    release();
    track.removeEventListener?.('ended', detach);
    if (playbackOwners.get(element) !== detach) return;
    playbackOwners.delete(element);
    const clear = () => { if (element.srcObject === stream && !playbackOwners.has(element)) { element.pause(); element.srcObject = null; } };
    if (hasSuccessor(track)) queueMicrotask(clear); else clear();
  };
  if (!kept) element.srcObject = stream;
  playbackOwners.set(element, detach);
  track.addEventListener?.('ended', detach, {once:true});
  onBlocked?.(false);
  void play();
  return detach;
}
