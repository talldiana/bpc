// SCRUM-68 / SI-04: Firmenbuch check through the JustizOnline FBW web service (HVD).
// Known FN -> VALID with managers, owners and data age; unknown FN or no unambiguous
// name match -> NOT_FOUND with the reason; service down, token rejected, 429 -> UNAVAILABLE.
//
// The answers copy the format of the FBW web service (interface description v1.3).
// Names, FNs and people are made up.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildExtractRequest,
  buildSearchRequest,
  createFirmenbuchAdapter,
  hasValidCheckLetter,
  normaliseFn,
  parseExtract,
  parseSearch,
  pickMatch,
  searchTerm,
} from '../src/adapters/firmenbuch.js';
import { runChecks } from '../src/adapters/index.js';

// DI-04: the real endpoint and key are configuration, so the tests use made-up ones.
const env = { FIRMENBUCH_URL: 'https://firmenbuch.test/ws', FIRMENBUCH_API_KEY: 'test-key' };
const NOW = () => new Date('2026-11-30T12:00:00Z');

const EXTRACT = `<?xml version='1.0' encoding='UTF-8'?>
<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Header/><SOAP-ENV:Body>
<ns6:AUSZUG_V2_RESPONSE xmlns:ns6="ns://firmenbuch.justiz.gv.at/Abfrage/v2/AuszugResponse" ns6:ABFRAGEZEITPUNKT="2026-11-30T13:00:01.123+01:00" ns6:FNR="123456 d" ns6:STICHTAG="2026-11-30" ns6:UMFANG="Kurzinformation">
<ns6:FIRMA>
<ns6:FI_DKZ02 ns6:AUFRECHT="false" ns6:VNR="001"><ns6:BEZEICHNUNG>Old Name GmbH</ns6:BEZEICHNUNG></ns6:FI_DKZ02>
<ns6:FI_DKZ02 ns6:AUFRECHT="true" ns6:VNR="004"><ns6:BEZEICHNUNG>Muster Bau &amp; Söhne</ns6:BEZEICHNUNG><ns6:BEZEICHNUNG>GmbH</ns6:BEZEICHNUNG></ns6:FI_DKZ02>
<ns6:FI_DKZ03 ns6:AUFRECHT="true" ns6:VNR="002"><ns6:STRASSE>Rathausplatz</ns6:STRASSE><ns6:HAUSNUMMER>7</ns6:HAUSNUMMER><ns6:STAAT>AUT</ns6:STAAT><ns6:PLZ>3100</ns6:PLZ><ns6:ORT>St. Pölten</ns6:ORT></ns6:FI_DKZ03>
<ns6:FI_DKZ06 ns6:AUFRECHT="true" ns6:VNR="001"><ns6:SITZ>St. Pölten</ns6:SITZ></ns6:FI_DKZ06>
<ns6:FI_DKZ07 ns6:AUFRECHT="true" ns6:VNR="001"><ns6:RECHTSFORM><ns6:CODE>GES</ns6:CODE><ns6:TEXT>Gesellschaft mit beschränkter Haftung</ns6:TEXT></ns6:RECHTSFORM></ns6:FI_DKZ07>
</ns6:FIRMA>
<ns6:FUN ns6:FKEN="GF" ns6:FKENTEXT="GESCHÄFTSFÜHRER/IN (handelsrechtlich)" ns6:PNR="  A"><ns6:FU_DKZ10 ns6:AUFRECHT="true" ns6:VNR="003"><ns6:DATVON>20230101</ns6:DATVON></ns6:FU_DKZ10></ns6:FUN>
<ns6:FUN ns6:FKEN="GS" ns6:FKENTEXT="GESELLSCHAFTER/IN" ns6:PNR="  B"><ns6:FU_DKZ12 ns6:AUFRECHT="true" ns6:VNR="001"><ns6:TEXT>Stammeinlage EUR 35.000</ns6:TEXT></ns6:FU_DKZ12></ns6:FUN>
<ns6:FUN ns6:FKEN="GS" ns6:FKENTEXT="GESELLSCHAFTER/IN" ns6:PNR="  C"></ns6:FUN>
<ns6:FUN ns6:FKEN="PR" ns6:FKENTEXT="PROKURIST/IN" ns6:PNR="  D"><ns6:FU_DKZ10 ns6:AUFRECHT="false" ns6:VNR="002"></ns6:FU_DKZ10></ns6:FUN>
<ns6:PER ns6:PNR="  A"><ns6:PE_DKZ02 ns6:AUFRECHT="true" ns6:VNR="003"><ns6:VORNAME>Erika</ns6:VORNAME><ns6:NACHNAME>Musterfrau</ns6:NACHNAME><ns6:NAME_FORMATIERT>Erika Musterfrau</ns6:NAME_FORMATIERT><ns6:GEBURTSDATUM>19850615</ns6:GEBURTSDATUM></ns6:PE_DKZ02></ns6:PER>
<ns6:PER ns6:PNR="  B"><ns6:PE_DKZ02 ns6:AUFRECHT="true" ns6:VNR="001"><ns6:VORNAME>Max</ns6:VORNAME><ns6:NACHNAME>Mustermann</ns6:NACHNAME></ns6:PE_DKZ02></ns6:PER>
<ns6:PER ns6:PNR="  C"><ns6:PE_DKZ02 ns6:AUFRECHT="true" ns6:VNR="001"><ns6:BEZEICHNUNG>Muster Holding AG</ns6:BEZEICHNUNG></ns6:PE_DKZ02></ns6:PER>
<ns6:PER ns6:PNR="  D"><ns6:PE_DKZ02 ns6:AUFRECHT="true" ns6:VNR="002"><ns6:NAME_FORMATIERT>Former Prokurist</ns6:NAME_FORMATIERT></ns6:PE_DKZ02></ns6:PER>
<ns6:VOLLZ><ns6:VNR>001</ns6:VNR><ns6:VOLLZUGSDATUM>1993-04-23</ns6:VOLLZUGSDATUM></ns6:VOLLZ>
<ns6:VOLLZ><ns6:VNR>004</ns6:VNR><ns6:VOLLZUGSDATUM>2025-03-12</ns6:VOLLZUGSDATUM></ns6:VOLLZ>
<ns6:VOLLZ><ns6:VNR>003</ns6:VNR><ns6:VOLLZUGSDATUM>2023-01-03</ns6:VOLLZUGSDATUM></ns6:VOLLZ>
</ns6:AUSZUG_V2_RESPONSE></SOAP-ENV:Body></SOAP-ENV:Envelope>`;

// A real answer for a deleted company (FN 175144s, deleted 2019-12-05), shortened to
// the namespaces it uses. Register data about companies is public.
const DELETED_EXTRACT = `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Header/><SOAP-ENV:Body>
<ns6:AUSZUG_V2_RESPONSE xmlns:ns6="ns://firmenbuch.justiz.gv.at/Abfrage/v2/AuszugResponse" ns6:ABFRAGEZEITPUNKT="2026-11-30T17:22:59.274+01:00" ns6:FNR="175144 s" ns6:PRUEFSUMME="A2F43DEF30A6EF9D5316DD84F0E53E9D" ns6:STICHTAG="2026-11-30" ns6:UMFANG="Kurzinformation">
<ns6:FIRMA><ns6:FI_DKZ02 ns6:AUFRECHT="true" ns6:MIT_FIRMA_GELOESCHT_DURCH_VNR="025" ns6:VNR="025"><ns6:BEZEICHNUNG>DAILY SERVICE Tiefkühllogistik</ns6:BEZEICHNUNG><ns6:BEZEICHNUNG>Gesellschaft m.b.H. &amp; Co.KG</ns6:BEZEICHNUNG></ns6:FI_DKZ02>
<ns6:FI_DKZ06 ns6:AUFRECHT="true" ns6:MIT_FIRMA_GELOESCHT_DURCH_VNR="025" ns6:VNR="025"><ns6:ORTNR><ns6:CODE>41003</ns6:CODE><ns6:TEXT>Asten</ns6:TEXT></ns6:ORTNR><ns6:SITZ>Asten</ns6:SITZ></ns6:FI_DKZ06></ns6:FIRMA>
<ns6:VOLLZ><ns6:VNR>001</ns6:VNR><ns6:VOLLZUGSDATUM>1998-11-19</ns6:VOLLZUGSDATUM><ns6:HG><ns6:CODE>499</ns6:CODE><ns6:TEXT>Landesgericht Steyr</ns6:TEXT></ns6:HG><ns6:AZ>499 021 Fr 2025/98 s</ns6:AZ><ns6:ANTRAGSTEXT>Antrag auf Neueintragung einer Firma eingelangt am 30.09.1998</ns6:ANTRAGSTEXT><ns6:EINGELANGTAM>1998-09-30</ns6:EINGELANGTAM></ns6:VOLLZ>
<ns6:VOLLZ><ns6:VNR>025</ns6:VNR><ns6:VOLLZUGSDATUM>2019-12-05</ns6:VOLLZUGSDATUM><ns6:HG><ns6:CODE>499</ns6:CODE><ns6:TEXT>Landesgericht Steyr</ns6:TEXT></ns6:HG><ns6:AZ>499 021 Fr 4282/19 m</ns6:AZ><ns6:ANTRAGSTEXT>Antrag auf Löschung infolge Vermögensübernahme § 142 UGB</ns6:ANTRAGSTEXT><ns6:ANTRAGSTEXT>eingelangt am 03.12.2019</ns6:ANTRAGSTEXT><ns6:EINGELANGTAM>2019-12-03</ns6:EINGELANGTAM></ns6:VOLLZ>
</ns6:AUSZUG_V2_RESPONSE></SOAP-ENV:Body></SOAP-ENV:Envelope>`;

const EMPTY_EXTRACT = `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Body>
<ns6:AUSZUG_V2_RESPONSE xmlns:ns6="ns://firmenbuch.justiz.gv.at/Abfrage/v2/AuszugResponse" ns6:FNR="999999 z" ns6:STICHTAG="2026-11-30"/>
</SOAP-ENV:Body></SOAP-ENV:Envelope>`;

function searchAnswer(hits) {
  const rows = hits
    .map(
      ({ fn, name, seat = 'Wien', status = '' }) =>
        `<ns14:ERGEBNIS><ns14:FNR>${fn}</ns14:FNR>${status ? `<ns14:STATUS>${status}</ns14:STATUS>` : '<ns14:STATUS/>'}` +
        `<ns14:NAME>${name}</ns14:NAME><ns14:SITZ>${seat}</ns14:SITZ>` +
        '<ns14:RECHTSFORM><ns14:CODE>GES</ns14:CODE><ns14:TEXT>Gesellschaft mit beschränkter Haftung</ns14:TEXT></ns14:RECHTSFORM></ns14:ERGEBNIS>',
    )
    .join('');
  return `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Body>
<ns14:SUCHEFIRMARESPONSE xmlns:ns14="ns://firmenbuch.justiz.gv.at/Abfrage/SucheFirmaResponse">${rows}</ns14:SUCHEFIRMARESPONSE>
</SOAP-ENV:Body></SOAP-ENV:Envelope>`;
}

const fault = (message) => `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Body>
<SOAP-ENV:Fault><faultcode>SOAP-ENV:Client</faultcode><faultstring xml:lang="de">${message}</faultstring></SOAP-ENV:Fault>
</SOAP-ENV:Body></SOAP-ENV:Envelope>`;

// A fetch that answers each request with the next of `answers` ({ body, status }) and records the requests.
function fakeFirmenbuch(...answers) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const { body = '', status = 200 } = answers[calls.length - 1] ?? {};
    return new Response(body, { status, headers: { 'Content-Type': 'text/xml' } });
  };
  return { fetch, calls, now: NOW };
}

const vies = (state, details = {}) => Promise.resolve({ state, details });

test('normaliseFn accepts the usual ways of writing an FN', () => {
  assert.equal(normaliseFn('123456d'), '123456d');
  assert.equal(normaliseFn('FN 123456 D'), '123456d');
  assert.equal(normaliseFn('30435 h'), '30435h');
  assert.equal(normaliseFn('1234567a'), null);
  assert.equal(normaliseFn('123456'), null);
  assert.equal(normaliseFn(null), null);
});

test('the extract request asks for the Kurzinformation of the FN for today', () => {
  const xml = buildExtractRequest({ fn: '123456d', stichtag: '2026-11-30' });
  assert.match(xml, /<aus:AUSZUG_V2_REQUEST xmlns:aus="ns:\/\/firmenbuch\.justiz\.gv\.at\/Abfrage\/v2\/AuszugRequest">/);
  assert.match(xml, /<aus:FNR>123456d<\/aus:FNR><aus:STICHTAG>2026-11-30<\/aus:STICHTAG><aus:UMFANG>Kurzinformation<\/aus:UMFANG>/);
});

test('the search request is an exact search and escapes the name', () => {
  const xml = buildSearchRequest(searchTerm('Muster Bau & Söhne <GmbH>'));
  assert.match(xml, /<suc:FIRMENWORTLAUT>Muster Bau &amp; Söhne &lt;GmbH&gt;<\/suc:FIRMENWORTLAUT>/);
  assert.match(xml, /<suc:EXAKTESUCHE>true<\/suc:EXAKTESUCHE>/);
});

// Found with a real call: the service rejects FIRMENWORTLAUT longer than 50 characters
// ("Das Feld FIRMENWORTLAUT darf nicht leer sein, und nicht länger als 50 Zeichen lang.").
test('a name longer than 50 characters is cut at a whole word and searched as not exact', () => {
  const long = 'Muster Prüfung Audit GmbH Wirtschaftsprüfungsgesellschaft'; // 57 characters
  assert.deepEqual(searchTerm(long), { term: 'Muster Prüfung Audit GmbH', exact: false });
  assert.ok(searchTerm('x'.repeat(60)).term.length <= 50, 'a name without spaces is cut at 50');
  assert.match(buildSearchRequest(searchTerm(long)), /<suc:EXAKTESUCHE>false<\/suc:EXAKTESUCHE>/);
});

test('after a not-exact search only the company with the same full name is used', async () => {
  const long = 'Muster Prüfung Audit GmbH Wirtschaftsprüfungsgesellschaft';
  const hits = parseSearch(
    searchAnswer([
      { fn: '111111a', name: 'Muster Prüfung Audit GmbH Wirtschaftsprüfungsgesellschaft' },
      { fn: '111112b', name: 'Muster Prüfung Audit GmbH Steuerberatung' },
    ]),
  );
  assert.equal(pickMatch(hits, long, { exact: false }).match.fn, '111111a');
  // One hit with a different name is not enough after a shortened search.
  assert.equal(pickMatch(hits.slice(1), long, { exact: false }).match, undefined);

  const fake = fakeFirmenbuch({ body: searchAnswer([{ fn: '123456d', name: long }]) }, { body: EXTRACT });
  const result = await createFirmenbuchAdapter(env, fake).check({ fn: null, vies: vies('VALID', { name: long }) });
  assert.equal(result.state, 'VALID');
  assert.match(fake.calls[0].init.body, /<suc:FIRMENWORTLAUT>Muster Prüfung Audit GmbH<\/suc:FIRMENWORTLAUT>/);
});

test('the extract gives name, address, legal form, current managers and owners, and data age', () => {
  const company = parseExtract(EXTRACT);
  assert.deepEqual(company, {
    registration: { status: 'REGISTERED' },
    fn: '123456d',
    name: 'Muster Bau & Söhne GmbH',
    address: 'Rathausplatz 7, 3100 St. Pölten',
    seat: 'St. Pölten',
    legalForm: 'Gesellschaft mit beschränkter Haftung',
    managers: [{ name: 'Erika Musterfrau', role: 'GESCHÄFTSFÜHRER/IN (handelsrechtlich)', code: 'GF' }],
    owners: [
      { name: 'Max Mustermann', role: 'GESELLSCHAFTER/IN', code: 'GS' },
      { name: 'Muster Holding AG', role: 'GESELLSCHAFTER/IN', code: 'GS' },
    ],
    dataAge: { queriedAt: '2026-11-30T13:00:01.123+01:00', stichtag: '2026-11-30', lastRegisterEntry: '2025-03-12' },
  });
  assert.doesNotMatch(JSON.stringify(company), /19850615/, 'birth dates are not kept');
});

test('a deleted company is INVALID with registration status DELETED, date and reason', async () => {
  const company = parseExtract(DELETED_EXTRACT);
  assert.deepEqual(company.registration, {
    status: 'DELETED',
    deletedOn: '2019-12-05',
    reason: 'Antrag auf Löschung infolge Vermögensübernahme § 142 UGB eingelangt am 03.12.2019',
  });
  assert.equal(company.name, 'DAILY SERVICE Tiefkühllogistik Gesellschaft m.b.H. & Co.KG');

  const result = await createFirmenbuchAdapter(env, fakeFirmenbuch({ body: DELETED_EXTRACT })).check({ fn: '175144s' });
  assert.equal(result.state, 'INVALID');
  assert.equal(result.details.reason, 'Company was deleted from the Firmenbuch on 2019-12-05');
  assert.equal(result.details.registration.status, 'DELETED');
});

test('a known FN of an active company is VALID with registration status REGISTERED', async () => {
  const result = await createFirmenbuchAdapter(env, fakeFirmenbuch({ body: EXTRACT })).check({ fn: '123456d' });
  assert.equal(result.state, 'VALID');
  assert.deepEqual(result.details.registration, { status: 'REGISTERED' });
  assert.equal(result.details.reason, undefined);
});

test('a known FN is VALID; the API key goes in the X-API-KEY header', async () => {
  const fake = fakeFirmenbuch({ body: EXTRACT });
  const result = await createFirmenbuchAdapter(env, fake).check({ vat: 'ATU12345678', fn: '123456d' });

  assert.equal(result.state, 'VALID');
  assert.equal(result.details.name, 'Muster Bau & Söhne GmbH');
  assert.equal(result.details.foundBy, 'FN');
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].url, env.FIRMENBUCH_URL);
  assert.equal(fake.calls[0].init.headers['X-API-KEY'], 'test-key');
  assert.match(fake.calls[0].init.body, /<aus:FNR>123456d<\/aus:FNR><aus:STICHTAG>2026-11-30</);
});

test('an unknown FN is NOT_FOUND, whether the answer is empty or a "not found" fault', async () => {
  const answers = [
    { body: EMPTY_EXTRACT },
    { body: fault('Firmenbuchnummer nicht gefunden'), status: 500 },
    // Real fault text, seen with a live call.
    { body: fault('Firmenbuchnummer ist ungültig! (max. 6 Ziffern plus Prüfzeichen)'), status: 500 },
  ];
  for (const answer of answers) {
    // 999999m has a valid check letter but is not a real company.
    const result = await createFirmenbuchAdapter(env, fakeFirmenbuch(answer)).check({ fn: '999999m' });
    assert.equal(result.state, 'NOT_FOUND');
    assert.equal(result.details.reason, 'FN 999999m is not in the Firmenbuch');
  }
});

// Found with a real call: the service calls an FN with a wrong check letter "ungültig".
test('the check letter is verified: real FNs pass, a wrong letter is NOT_FOUND without calling the service', async () => {
  for (const fn of ['71563s', '55722w', '233171z', '469168d', '140514p', '30435h', '433826f', '123456d']) {
    assert.ok(hasValidCheckLetter(fn), fn);
  }
  assert.equal(hasValidCheckLetter('999999z'), false);

  const fake = fakeFirmenbuch();
  const result = await createFirmenbuchAdapter(env, fake).check({ fn: '999999z' });
  assert.deepEqual(result, {
    state: 'NOT_FOUND',
    details: { fn: '999999z', reason: 'FN 999999z is not a valid FN (wrong check letter)' },
  });
  assert.equal(fake.calls.length, 0);
});

test('without an FN, the VIES name is searched and an unambiguous match is used', async () => {
  const fake = fakeFirmenbuch(
    {
      body: searchAnswer([
        { fn: '123456 d', name: 'Muster Bau &amp; Söhne GmbH' },
        { fn: '222222 a', name: 'Muster Bau &amp; Söhne GmbH', status: 'gelöscht' },
      ]),
    },
    { body: EXTRACT },
  );
  const result = await createFirmenbuchAdapter(env, fake).check({
    vat: 'ATU12345678',
    fn: null,
    vies: vies('VALID', { name: 'Muster Bau & Söhne GmbH' }),
  });

  assert.equal(result.state, 'VALID');
  assert.equal(result.details.foundBy, 'NAME');
  assert.equal(result.details.searchedName, 'Muster Bau & Söhne GmbH');
  assert.match(fake.calls[0].init.body, /SUCHEFIRMAREQUEST/);
  assert.match(fake.calls[1].init.body, /<aus:FNR>123456d<\/aus:FNR>/);
});

test('several active matches for the name are NOT_FOUND with the candidates, unless one name is the same', () => {
  const hits = parseSearch(
    searchAnswer([
      { fn: '111111a', name: 'Muster GmbH', seat: 'Wien' },
      { fn: '111112b', name: 'Muster Bau GmbH', seat: 'Graz' },
    ]),
  );
  const ambiguous = pickMatch(hits, 'Muster Handel GmbH');
  assert.equal(ambiguous.match, undefined);
  assert.match(ambiguous.reason, /^2 companies in the Firmenbuch match "Muster Handel GmbH"; enter the FN/);
  assert.deepEqual(ambiguous.candidates, [
    { fn: '111111a', name: 'Muster GmbH', seat: 'Wien' },
    { fn: '111112b', name: 'Muster Bau GmbH', seat: 'Graz' },
  ]);

  assert.equal(pickMatch(hits, 'MUSTER  G.m.b.H.').match.fn, '111111a');
});

test('no name match is NOT_FOUND, with one request only', async () => {
  const fake = fakeFirmenbuch({ body: searchAnswer([]) });
  const result = await createFirmenbuchAdapter(env, fake).check({ fn: null, vies: vies('VALID', { name: 'Nobody GmbH' }) });
  assert.deepEqual(result, {
    state: 'NOT_FOUND',
    details: { searchedName: 'Nobody GmbH', reason: 'No active company named "Nobody GmbH" in the Firmenbuch' },
  });
  assert.equal(fake.calls.length, 1);
});

test('without an FN and without a name from VIES there is nothing to search', async () => {
  const fake = fakeFirmenbuch();
  const result = await createFirmenbuchAdapter(env, fake).check({ fn: null, vies: vies('INVALID') });
  assert.equal(result.state, 'NOT_FOUND');
  assert.equal(fake.calls.length, 0);

  await assert.rejects(
    createFirmenbuchAdapter(env, fake).check({ fn: null, vies: vies('UNAVAILABLE') }),
    /VIES did not answer/,
  );
});

test('rejected token, rate limit, other faults and missing configuration throw (-> UNAVAILABLE)', async () => {
  const check = (answer, config = env) => createFirmenbuchAdapter(config, fakeFirmenbuch(answer)).check({ fn: '123456d' });
  await assert.rejects(check({ status: 401 }), /rejected the API token \(HTTP 401\)/);
  await assert.rejects(check({ status: 403 }), /rejected the API token \(HTTP 403\)/);
  await assert.rejects(check({ status: 429 }), /rate limit/);
  await assert.rejects(check({ status: 502, body: 'Bad Gateway' }), /HTTP 502/);
  await assert.rejects(check({ status: 500, body: fault('Validation error') }), /Firmenbuch fault: Validation error/);
  await assert.rejects(check({ body: EXTRACT }, { ...env, FIRMENBUCH_API_KEY: '' }), /FIRMENBUCH_API_KEY is not configured/);
  await assert.rejects(check({ body: EXTRACT }, { ...env, FIRMENBUCH_URL: undefined }), /FIRMENBUCH_URL is not configured/);
});

test('runChecks hands the VIES result to the Firmenbuch check and calls VIES only once', async () => {
  let viesCalls = 0;
  const viesAdapter = {
    source: 'VIES',
    async check() {
      viesCalls += 1;
      return { state: 'VALID', details: { name: 'Muster Bau & Söhne GmbH' } };
    },
  };
  const fake = fakeFirmenbuch({ body: searchAnswer([{ fn: '123456d', name: 'Muster Bau &amp; Söhne GmbH' }]) }, { body: EXTRACT });
  const rows = await runChecks([viesAdapter, createFirmenbuchAdapter(env, fake)], { vat: 'ATU12345678', fn: null });

  assert.equal(viesCalls, 1);
  assert.deepEqual(rows.map((row) => [row.source, row.state]), [['VIES', 'VALID'], ['FIRMENBUCH', 'VALID']]);
  assert.equal(rows[1].details.foundBy, 'NAME');
});

test('runChecks reports UNAVAILABLE when the token is rejected', async () => {
  const fake = fakeFirmenbuch({ status: 401 });
  const [row] = await runChecks([createFirmenbuchAdapter(env, fake)], { vat: 'ATU12345678', fn: '123456d' });
  assert.equal(row.state, 'UNAVAILABLE');
  assert.match(row.details.reason, /rejected the API token/);
});
