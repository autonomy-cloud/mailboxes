const STALWART_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz792013';

export function telemetryAccountId(value: unknown): string {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) {
      throw new Error('Telemetry event has an invalid accountId');
    }
    return encodeStalwartId(value);
  }
  if (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 256 &&
    /^[a-z792013]+$/u.test(value)
  ) {
    return value;
  }
  throw new Error('Telemetry event is missing accountId');
}

function encodeStalwartId(value: number): string {
  if (value === 0) return STALWART_ID_ALPHABET[0]!;
  let id = value;
  let encoded = '';
  while (id > 0) {
    encoded = STALWART_ID_ALPHABET[id % 32]! + encoded;
    id = Math.floor(id / 32);
  }
  return encoded;
}

/** The result of one ingest event, as `StalwartClient.forwardInboundMailEvent` answers it. */
type IngestResult = 'forwarded' | 'notified' | 'dead_lettered' | 'ignored' | 'duplicate';

export type IngestSummary = {
  accepted: number;
  forwarded: number;
  notified: number;
  dead_lettered: number;
  ignored: number;
  duplicates: number;
  /** Events that failed for now (a 5xx, timeout or network error); the mail server redelivers them. */
  retry: number;
};

/**
 * Hand every ingest event on, one at a time, whatever happened to the ones
 * before it. A failure of one event (Cast forwarding or a product notice that
 * failed for now) is logged and counted in `retry`; the caller answers 503
 * when `retry` is not zero, so the mail server redelivers the batch, and the
 * events already done are answered as duplicates then.
 */
export async function ingestMailEvents<T>(
  events: readonly T[],
  forward: (event: T) => Promise<IngestResult>,
  log: (entry: Record<string, unknown>) => void = (entry) => console.error(JSON.stringify(entry)),
): Promise<IngestSummary> {
  const summary: IngestSummary = {
    accepted: 0, forwarded: 0, notified: 0, dead_lettered: 0, ignored: 0, duplicates: 0, retry: 0,
  };
  for (const event of events) {
    let result: IngestResult;
    try {
      result = await forward(event);
    } catch (error) {
      summary.retry += 1;
      log({
        level: 'error',
        event: 'mail_events.ingest_event_failed',
        message: error instanceof Error ? error.message : 'unknown error',
      });
      continue;
    }
    summary.accepted += 1;
    if (result === 'duplicate') summary.duplicates += 1;
    else summary[result] += 1;
  }
  return summary;
}
