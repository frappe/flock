export type Caption = Readonly<{
  id: string;
  text: string;
  final: boolean;
  producerId: string;
  connection: string;
  subject: string;
  displayName: string;
}>;
export type CaptionStatus = 'connecting' | 'ready' | 'unavailable' | 'capacity' | 'overloaded' | 'expired' | 'closed';
export type CaptionEvent =
  | Readonly<{type: 'subscription'; enabled: boolean}>
  | Readonly<{type: 'status'; producerId: string; status: CaptionStatus}>
  | Readonly<{type: 'text'; caption: Caption}>;
export type CaptionsState = Readonly<{
  enabled: boolean;
  items: readonly Caption[];
  sources: Readonly<Record<string, CaptionStatus>>;
}>;

export const CAPTIONS_OFF: CaptionsState = Object.freeze({
  enabled: false,
  items: Object.freeze([]),
  sources: Object.freeze({}),
});

export function applyCaptionEvent(state: CaptionsState, event: CaptionEvent): CaptionsState {
  if (event.type === 'subscription') return event.enabled ? Object.freeze({...state, enabled: true}) : CAPTIONS_OFF;
  if (!state.enabled) return state;
  if (event.type === 'text') {
    const items = state.items.filter(c => c.id !== event.caption.id);
    return Object.freeze({...state, items: Object.freeze([...items, Object.freeze({...event.caption})].slice(-32))});
  }
  if (event.producerId === '__proto__' || event.producerId === 'constructor' || event.producerId === 'prototype') return state;
  const sources = {...state.sources};
  if (event.status === 'closed') {
    delete sources[event.producerId];
  } else {
    if (!Object.hasOwn(sources, event.producerId)) {
      const keys = Object.keys(sources);
      const oldest = keys.at(0);
      if (keys.length >= 256 && oldest !== undefined) delete sources[oldest];
    }
    sources[event.producerId] = event.status;
  }
  const interrupted = event.status !== 'connecting' && event.status !== 'ready';
  const items = interrupted ? Object.freeze(state.items.filter(c => c.producerId !== event.producerId || c.final)) : state.items;
  return Object.freeze({...state, items, sources: Object.freeze(sources)});
}
