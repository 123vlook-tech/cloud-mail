// Queue status can scan a large draft. Do not poll an idle or hidden page.
export const RUNNING_REFRESH_MS = 120_000;
export const FOCUS_REFRESH_MIN_MS = 60_000;

export function shouldAutoRefreshQueue(
  visibility: DocumentVisibilityState,
  request: { lastRequestAt: number; inFlight: boolean },
  now = Date.now(),
): boolean {
  return visibility === 'visible' && !request.inFlight &&
    now - request.lastRequestAt >= FOCUS_REFRESH_MIN_MS;
}
