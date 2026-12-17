import { describe, expect, it } from 'vitest';
import { runFuzz } from './bench/fuzz-rrule.js';

/* Differential fuzz against ical.js. ical.js is not a dependency: install it outside the repository and set ICAL_REF, e.g.
 *   mkdir -p /tmp/icalref && cd /tmp/icalref && npm init -y && npm i ical.js@2.2.1
 *   ICAL_REF=/tmp/icalref/node_modules/ical.js npx vitest run test/ical-fuzz.test.ts
 * Without ICAL_REF the suite is skipped. */
const ref = process.env['ICAL_REF'];

describe.skipIf(!ref)('RRULE engine against ical.js (fuzz)', () => {
  const seeds = [1, 2, 3, 4, 5, 6]; // seed 1 is the fixed one used by the CLI too
  for (const seed of seeds) {
    it(`seed ${seed}: 500 recurring events, zero differences`, async () => {
      const rep = await runFuzz({ icalRef: ref!, seeds: [seed], perSeed: 500 });
      expect(rep.failures, rep.failures.join('\n\n')).toEqual([]);
      expect(rep.mismatches).toBe(0);
      expect(rep.oracleErrors).toBe(0);
      expect(rep.events).toBeGreaterThan(400);
      expect(rep.occurrences).toBeGreaterThan(10_000);
    }, 120_000);
  }

  it('covers at least 2500 events over the seeds, with BYSETPOS judged by ical.js too', async () => {
    const rep = await runFuzz({ icalRef: ref!, seeds, perSeed: 500 });
    expect(rep.events).toBeGreaterThanOrEqual(2500);
    expect(rep.setposOracle).toBeGreaterThan(100);
    expect(rep.mismatches).toBe(0);
  }, 300_000);
});
