#!/usr/bin/env node
// Sprint 1 proof of concept (DI-07, SCRUM-25): fetches the live BMF feed into a
// temporary in-memory database (SCRUM-18), then runs one check through all adapters.
//
//   npm run poc -- ATU12345678          # real VIES
//   npm run poc -- AT100 --test         # VIES test service: 100 = valid, 200 = invalid
//   npm run poc -- ATU12345678 123456a  # with an FN for the Firmenbuch (SCRUM-68)

import { refreshBmfFeed } from '../src/bmf-feed.js';
import { createAdapters, runChecks } from '../src/adapters/index.js';
import { d1, migratedDatabase } from '../test/d1.js';

// DI-04 / SCRUM-88: the source URLs come from .dev.vars (see .dev.vars.example)
// or from the shell environment.
try {
  process.loadEnvFile('.dev.vars');
} catch {
  // No .dev.vars: use the shell environment only.
}

const args = process.argv.slice(2);
const testMode = args.includes('--test');
const [vatArg, fnArg] = args.filter((arg) => !arg.startsWith('--'));
const vat = vatArg ?? (testMode ? 'AT100' : null);
// SCRUM-68: an optional second argument is the FN, e.g. npm run poc -- ATU12345678 123456a
const fn = fnArg ?? null;
if (!vat) {
  console.error('Usage: npm run poc -- <VAT number> [FN] [--test]');
  process.exit(1);
}

const viesUrl = testMode ? process.env.VIES_TEST_URL : process.env.VIES_URL;
const missing = [[testMode ? 'VIES_TEST_URL' : 'VIES_URL', viesUrl], ['BMF_FEED_URL', process.env.BMF_FEED_URL]]
  .filter(([, value]) => !value)
  .map(([name]) => name);
if (missing.length) {
  console.error(`Missing ${missing.join(', ')}. Copy .dev.vars.example to .dev.vars.`);
  process.exit(1);
}

// SCRUM-68 / SCRUM-44: the Firmenbuch and GISA settings are passed too; without them their result is UNAVAILABLE.
const env = {
  DB: d1(migratedDatabase()),
  VIES_URL: viesUrl,
  BMF_FEED_URL: process.env.BMF_FEED_URL,
  FIRMENBUCH_URL: process.env.FIRMENBUCH_URL,
  FIRMENBUCH_API_KEY: process.env.FIRMENBUCH_API_KEY,
  GISA_URL: process.env.GISA_URL,
  GISA_API_KEY: process.env.GISA_API_KEY,
};

console.log('\nBMF fake company list (live feed)\n');
const feed = await refreshBmfFeed(env);
if (feed.status === 'OK') {
  console.log(`  Published  ${feed.feedPublishedAt ?? 'unknown'}`);
  console.log(`  Entries    ${feed.entries}`);
} else {
  console.log(`  Could not read the feed: ${feed.error}`);
}

console.log(`\nCheck for ${vat}${testMode ? ' (VIES test service)' : ''}\n`);
const results = await runChecks(createAdapters(env), { vat, fn });
for (const row of results) {
  const { reason, name, address } = row.details ?? {};
  const info = reason ?? [name, address?.replace(/\s*\n\s*/g, ', ')].filter(Boolean).join(' · ');
  console.log(`  ${row.source.padEnd(10)} ${row.state.padEnd(11)} ${info ?? ''}`);
}
console.log('');
