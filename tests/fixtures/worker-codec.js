/* tests/fixtures/worker-codec.js: reports what it received of each value */
import { getEnvironmentData, workerData } from 'node:worker_threads';
import { Point } from './worker-point.js';

self.onmessage = async ({ data: { point, map, blob, url, regexp } }) => {
  postMessage({
    point: new Point(point.x + 1),
    seen: [point instanceof Point, workerData.p instanceof Point, getEnvironmentData('point') instanceof Point, map.get('self') === map, await blob.text(), url.href, String(regexp), workerData.p.x, getEnvironmentData('point').x],
  });
};
