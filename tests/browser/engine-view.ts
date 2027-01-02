import type {Page} from '@playwright/test';

export async function exposeEngine(page: Page) {
  await page.evaluate(() => {
    const w = window as any, {call} = w, {engine, room} = call;
    w.finch = {
      subscribe: call.subscribe,
      inboundStats: () => engine.inboundStats(),
      getPublications: () => engine.getPublications(),
      getSnapshot: () => ({
        error: call.snapshot.error,
        participants: call.snapshot.participants.map((person: any) => ({connection: person.id, subject: person.userId})),
        publications: engine.getPublications(),
        localTracks: engine.localTracks(),
        remoteTracks: [...room.tracks].map(([id, track]: [string, MediaStreamTrack]) => ({id, track})),
      }),
    };
  });
}
