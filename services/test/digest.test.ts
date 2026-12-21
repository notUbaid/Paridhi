import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MemoryCameraStore } from '../src/cameraStore.js';
import { ALL } from '../src/store.js';
import { buildPropertyHealthDigest, renderDigestEmail, runDigestTick } from '../src/workers/digestWorker.js';
import { FIXED_NOW, sampleStore } from './helpers.js';

describe('Property health digest (Piece 3)', () => {
  it('separates routine logs from immediate alerts and deduplicates scheduled outbox emails', async () => {
    const store = sampleStore();
    const cameraStore = new MemoryCameraStore();

    const props = await store.listProperties(ALL);
    assert.ok(props.length > 0);
    const prop = props[0];
    prop.activity.unshift({
      id: 'act-test-cow',
      at: new Date(FIXED_NOW.getTime() - 60_000).toISOString(),
      category: 'CAMERA',
      severity: 'INFO',
      title: 'Livestock detected on plot',
      description: 'Cow grazed across central plot; no threat.'
    });

    const digest = await buildPropertyHealthDigest({
      property: prop,
      cameras: [],
      usages: [],
      incidents: [],
      documentCount: 1,
      cadence: 'daily',
      now: FIXED_NOW
    });
    assert.equal(digest.cadence, 'daily');
    assert.equal(digest.summarySource, 'template');
    assert.ok(digest.routineLogs.camera >= 1);
    assert.equal(digest.immediateAlerts.open, 0);

    const rendered = renderDigestEmail(digest, 'http://localhost:4000');
    assert.match(rendered.subject, /Daily Report/);
    assert.match(rendered.bodyText, /Routine logs:/);
    assert.match(rendered.bodyHtml, /Immediate attention alerts/);

    const first = await runDigestTick({ store, cameraStore, appBaseUrl: 'http://localhost:4000', now: () => FIXED_NOW });
    const second = await runDigestTick({ store, cameraStore, appBaseUrl: 'http://localhost:4000', now: () => FIXED_NOW });
    assert.equal(first.digestsQueued, props.length);
    assert.equal(second.digestsQueued, 0);
  });
});
