import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {Consumer} from 'mediasoup/types';
import {forwardedLayers} from '../packages/server/src/demand.js';

const consumer = (type: Consumer['type'], scalabilityMode?: string) => ({type, rtpParameters: {codecs: [], encodings: [{scalabilityMode}]}});
const layers = (spatialLayer: number, temporalLayer: number) => ({producerId: 'p', spatialLayer, temporalLayer});

test('only the smallest size of a layered camera loses its top frame rate', () => {
  const camera = consumer('svc', 'L3T3_KEY');
  assert.deepEqual(forwardedLayers(camera, layers(0, 2)), layers(0, 1));
  assert.deepEqual(forwardedLayers(camera, layers(0, 0)), layers(0, 0));
  assert.deepEqual(forwardedLayers(camera, layers(1, 2)), layers(1, 2));
  assert.deepEqual(forwardedLayers(consumer('svc', 'L1T3'), layers(0, 2)), layers(0, 2));
  assert.deepEqual(forwardedLayers(consumer('simulcast', 'L1T3'), layers(0, 2)), layers(0, 2));
});
