import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RUNNING_REFRESH_MS, FOCUS_REFRESH_MIN_MS, shouldAutoRefreshQueue } from '../src/components/campaign/queue-refresh.ts';

test('automatic refresh never reads a hidden tab or overlaps a read', () => {
  const stale = { lastRequestAt: 0, inFlight: false };
  for (const visibility of ['hidden', 'prerender']) {
    assert.equal(shouldAutoRefreshQueue(visibility, stale, 300_000), false);
  }
  assert.equal(shouldAutoRefreshQueue('visible', { ...stale, inFlight: true }, 300_000), false);
});
test('visible focus is throttled and running polling is at least two minutes', () => {
  const request = { lastRequestAt: 200_000, inFlight: false };
  assert.equal(shouldAutoRefreshQueue('visible', request, 200_000 + FOCUS_REFRESH_MIN_MS - 1), false);
  assert.equal(shouldAutoRefreshQueue('visible', request, 200_000 + FOCUS_REFRESH_MIN_MS), true);
  assert.equal(RUNNING_REFRESH_MS, 120_000);
  assert.equal(shouldAutoRefreshQueue('visible', request, 200_000 + RUNNING_REFRESH_MS), true);
  // A focus event immediately followed by visibilitychange does not duplicate a read.
  request.lastRequestAt = 400_000;
  assert.equal(shouldAutoRefreshQueue('visible', request, 400_001), false);
});
