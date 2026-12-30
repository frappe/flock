export function acceptsGzip(header: string | string[] | null | undefined): boolean {
  let any = false;
  for (const part of String(header ?? '').toLowerCase().split(',')) {
    const [coding, ...parameters] = part.split(';').map(value => value.trim());
    const quality = parameters.find(value => value.startsWith('q='));
    const willing = quality === undefined || Number(quality.slice(2)) > 0;
    if (coding === 'gzip') return willing;
    if (coding === '*') any = willing;
  }
  return any;
}
