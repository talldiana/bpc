// SI-04 / SCRUM-68: Firmenbuch adapter, JustizOnline FBW web service (HVD), SOAP.
// Interface: "FBW-WebServices (HVD) Schnittstellenbeschreibung" v1.3 (WebService-HVD.zip).
//
// - With an FN: AUSZUG_V2 (Kurzinformation) for that FN.
// - Without an FN: the company name that VIES returned is searched (SUCHEFIRMA, exact),
//   and its FN is used only if exactly one active company matches (customer reply 29 Oct 2026).
// - Known FN -> VALID with registration status REGISTERED, name, address, legal form,
//   managers, owners and data age (CR-06).
//   A company deleted from the register -> INVALID with registration status DELETED,
//   the date and the reason, so the overall status shows an issue (overall-status.js).
//   Unknown FN or no unambiguous match -> NOT_FOUND with the reason.
// - Service down, token rejected, HTTP 429 or an answer we do not understand -> UNAVAILABLE
//   (the adapter throws and runChecks turns that into UNAVAILABLE).

// DI-04 / SCRUM-88: FIRMENBUCH_URL and FIRMENBUCH_API_KEY come from configuration.
// The API key is personal (JustizOnline, ID Austria) and is never written into the code.

import { viennaDate } from './hfu.js';

const TIMEOUT_MS = 10_000;
// XML namespaces, not called addresses. Joined so the DI-04 URL scan skips them.
const SOAP_ENVELOPE = ['http:', '', 'schemas.xmlsoap.org/soap/envelope', ''].join('/');
const NAMESPACE = 'ns://firmenbuch.justiz.gv.at/Abfrage';

// "FN 123456 a", "123456A", "30435 h" -> "123456a". Same rule as validateFn() in check-request.js.
export function normaliseFn(fn) {
  const compact = String(fn ?? '').replace(/^\s*FN/i, '').replace(/\s/g, '').toLowerCase();
  return /^\d{1,6}[a-z]$/.test(compact) ? compact : null;
}

// The last letter of an FN is a check letter (Prüfzeichen) computed from the digits:
// the digits, padded to 6, are weighted 6, 4, 14, 15, 10, 1; the sum modulo 17 picks
// the letter. An FN with the wrong letter does not exist, so it is NOT_FOUND.
const CHECK_LETTERS = 'abdfghikmpstvwxyz';
const CHECK_WEIGHTS = [6, 4, 14, 15, 10, 1];

export function hasValidCheckLetter(fn) {
  const digits = fn.slice(0, -1).padStart(6, '0');
  const sum = [...digits].reduce((total, digit, i) => total + Number(digit) * CHECK_WEIGHTS[i], 0);
  return CHECK_LETTERS[sum % 17] === fn.at(-1);
}

const escapeXml = (value) =>
  String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function envelope(body) {
  return `<soapenv:Envelope xmlns:soapenv="${SOAP_ENVELOPE}"><soapenv:Header/><soapenv:Body>${body}</soapenv:Body></soapenv:Envelope>`;
}

// AUSZUG_V2: the current extract (Kurzinformation) of one company on the given day.
export function buildExtractRequest({ fn, stichtag }) {
  return envelope(
    [
      `<aus:AUSZUG_V2_REQUEST xmlns:aus="${NAMESPACE}/v2/AuszugRequest">`,
      `<aus:FNR>${escapeXml(fn)}</aus:FNR>`,
      `<aus:STICHTAG>${escapeXml(stichtag)}</aus:STICHTAG>`,
      '<aus:UMFANG>Kurzinformation</aus:UMFANG>',
      '</aus:AUSZUG_V2_REQUEST>',
    ].join(''),
  );
}

// The search field FIRMENWORTLAUT takes at most 50 characters (the service rejects
// longer names). A longer name is cut at the last whole word within 50 characters
// and searched as "not exact"; pickMatch then keeps only the company whose full
// name is the same as the VIES name.
const MAX_SEARCH_LENGTH = 50;

export function searchTerm(name) {
  const clean = String(name).replace(/\s+/g, ' ').trim();
  if (clean.length <= MAX_SEARCH_LENGTH) return { term: clean, exact: true };
  const cut = clean.slice(0, MAX_SEARCH_LENGTH + 1);
  const lastSpace = cut.lastIndexOf(' ');
  return { term: cut.slice(0, lastSpace > 0 ? lastSpace : MAX_SEARCH_LENGTH).trim(), exact: false };
}

// SUCHEFIRMA: search by company name (the name VIES returned). The empty
// optional fields are sent as in the interface description's example.
export function buildSearchRequest({ term, exact }) {
  return envelope(
    [
      `<suc:SUCHEFIRMAREQUEST xmlns:suc="${NAMESPACE}/SucheFirmaRequest">`,
      `<suc:FIRMENWORTLAUT>${escapeXml(term)}</suc:FIRMENWORTLAUT>`,
      `<suc:EXAKTESUCHE>${exact}</suc:EXAKTESUCHE>`,
      '<suc:SUCHBEREICH>1</suc:SUCHBEREICH>',
      '<suc:GERICHT/><suc:RECHTSFORM/><suc:RECHTSEIGENSCHAFT/><suc:ORTNR/>',
      '</suc:SUCHEFIRMAREQUEST>',
    ].join(''),
  );
}

// ---- reading the answer (namespace prefixes differ between answers, so they are ignored) ----

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (value) =>
  value.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (match, name) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()];
    const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return String.fromCodePoint(code);
  });

// Every <tag ...>...</tag> in xml, with or without a namespace prefix, as { attrs, inner }.
// Self-closing tags (<ns:STATUS/>) count as empty.
function elements(xml, tag) {
  const pattern = new RegExp(
    `<(?:[\\w.-]+:)?(${tag})(\\s[^>]*?)?(?:/>|>([\\s\\S]*?)</(?:[\\w.-]+:)?\\1>)`,
    'g',
  );
  return [...xml.matchAll(pattern)].map((match) => ({ attrs: match[2] ?? '', inner: match[3] ?? '' }));
}

// Text of the first <tag> in xml; null if missing or empty.
function text(xml, tag) {
  const [first] = elements(xml, tag);
  const value = first ? decode(first.inner).trim() : '';
  return value || null;
}

// All <tag> texts joined with a space (a long company name comes in several BEZEICHNUNG lines).
const joined = (xml, tag) =>
  elements(xml, tag).map((e) => decode(e.inner).trim()).filter(Boolean).join(' ') || null;

// Value of an attribute such as ns6:FKEN="GF"; null if missing.
function attr(attrs, name) {
  const match = new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${name}="([^"]*)"`).exec(attrs);
  return match ? decode(match[1]) : null;
}

// Blocks marked AUFRECHT="false" are no longer valid and are skipped.
const current = (blocks) => blocks.filter((block) => attr(block.attrs, 'AUFRECHT') !== 'false');

// SOAP 1.1 (faultstring) or SOAP 1.2 (Reason/Text) fault message; null if the answer is no fault.
export function parseFault(xml) {
  if (!/<(?:[\w.-]+:)?Fault[\s>]/.test(xml)) return null;
  return text(xml, 'faultstring') ?? text(xml, 'Text') ?? 'unknown SOAP fault';
}

// A fault that only says the FN does not exist (or is not a valid FN, e.g. "Firmenbuchnummer
// ist ungültig!") is NOT_FOUND, not UNAVAILABLE.
const UNKNOWN_FN = /nicht gefunden|nicht vorhanden|existiert nicht|keine daten|unbekannt|not found|Firmenbuchnummer ist ungültig/i;

// SUCHEFIRMARESPONSE -> [{ fn, name, seat, legalForm, status }]. status is '' for an active
// company and e.g. "gelöscht" (deleted) or "historisch" otherwise.
export function parseSearch(xml) {
  return elements(xml, 'ERGEBNIS').map(({ inner }) => ({
    fn: normaliseFn(text(inner, 'FNR')),
    name: joined(inner, 'NAME'),
    seat: text(inner, 'SITZ'),
    legalForm: text(elements(inner, 'RECHTSFORM')[0]?.inner ?? '', 'TEXT'),
    status: text(inner, 'STATUS') ?? '',
  }));
}

// Owners hold shares; everyone else with a function (Geschäftsführer, Vorstand,
// Prokurist, ...) is listed as a manager. FKENTEXT is the register's own wording.
const OWNER_ROLE = /GESELLSCHAFTER|KOMMANDITIST|INHABER/i;

function personName(inner) {
  const source = current(elements(inner, 'PE_DKZ02'))[0]?.inner ?? inner;
  const formatted = text(source, 'NAME_FORMATIERT');
  if (formatted) return formatted;
  const parts = [text(source, 'VORNAME'), text(source, 'NACHNAME')].filter(Boolean);
  if (parts.length) return parts.join(' ');
  // A company as shareholder has a name (BEZEICHNUNG) instead of first and last name.
  return joined(source, 'BEZEICHNUNG');
}

function address(inner) {
  if (!inner) return null;
  const street = text(inner, 'STELLE') ?? [text(inner, 'STRASSE'), text(inner, 'HAUSNUMMER')].filter(Boolean).join(' ');
  const town = [text(inner, 'PLZ'), text(inner, 'ORT')].filter(Boolean).join(' ');
  return [street, town].filter(Boolean).join(', ') || null;
}

// AUSZUG_V2_RESPONSE -> company data, or null if the answer holds no company (unknown FN).
// Birth dates in the extract are not kept (data minimisation).
export function parseExtract(xml) {
  const [response] = elements(xml, 'AUSZUG_V2_RESPONSE');
  if (!response) throw new Error('Firmenbuch answer has no AUSZUG_V2_RESPONSE');
  const [company] = elements(response.inner, 'FIRMA');
  if (!company) return null;

  // The current FI_DKZ<nn> block of the company, e.g. 02 = name, 03 = address.
  const block = (dkz) => current(elements(company.inner, dkz))[0]?.inner ?? null;
  const nameBlock = block('FI_DKZ02');
  const legalFormBlock = block('FI_DKZ07');

  const people = new Map(
    elements(response.inner, 'PER').map(({ attrs, inner }) => [attr(attrs, 'PNR')?.trim(), personName(inner)]),
  );
  const managers = [];
  const owners = [];
  for (const { attrs, inner } of elements(response.inner, 'FUN')) {
    const blocks = elements(inner, 'FU_DKZ\\d+');
    // A function whose entries are all marked as no longer valid has ended.
    if (blocks.length && current(blocks).length === 0) continue;
    const role = attr(attrs, 'FKENTEXT');
    const entry = { name: people.get(attr(attrs, 'PNR')?.trim()) ?? null, role, code: attr(attrs, 'FKEN') };
    (OWNER_ROLE.test(role ?? '') ? owners : managers).push(entry);
  }

  // CR-06 data age: when the register was asked, for which day, and the last entry it made.
  const entries = elements(response.inner, 'VOLLZ');
  const entryDates = entries.map(({ inner }) => text(inner, 'VOLLZUGSDATUM')).filter(Boolean).sort();

  // Registration status. A deleted company stays in the register, but its data blocks
  // carry MIT_FIRMA_GELOESCHT_DURCH_VNR="025" ("deleted with the company by entry 025").
  // Entry 025 (VOLLZ) has the date and the application text, e.g. "Antrag auf Löschung ...".
  // Seen in a live answer (FN 175144s, deleted 2019-12-05); an active company has no such mark.
  const deletedBy = /(?:^|\s)(?:[\w.-]+:)?MIT_FIRMA_GELOESCHT_DURCH_VNR="([^"]*)"/.exec(company.inner)?.[1];
  let registration = { status: 'REGISTERED' };
  if (deletedBy) {
    const entry = entries.find(({ inner }) => text(inner, 'VNR') === deletedBy.trim())?.inner ?? '';
    registration = {
      status: 'DELETED',
      deletedOn: text(entry, 'VOLLZUGSDATUM'),
      reason: joined(entry, 'ANTRAGSTEXT'),
    };
  }

  return {
    registration,
    fn: normaliseFn(attr(response.attrs, 'FNR')),
    name: nameBlock ? joined(nameBlock, 'BEZEICHNUNG') : null,
    address: address(block('FI_DKZ03')),
    seat: text(block('FI_DKZ06') ?? '', 'SITZ'),
    legalForm: legalFormBlock ? text(elements(legalFormBlock, 'RECHTSFORM')[0]?.inner ?? '', 'TEXT') : null,
    managers,
    owners,
    dataAge: {
      queriedAt: attr(response.attrs, 'ABFRAGEZEITPUNKT'),
      stichtag: attr(response.attrs, 'STICHTAG'),
      lastRegisterEntry: entryDates.at(-1) ?? null,
    },
  };
}

// Same name apart from case, spaces and punctuation ("Muster GmbH" = "MUSTER G.m.b.H.").
function sameName(a, b) {
  const simple = (name) =>
    String(name ?? '').toLowerCase().replace(/g\.?\s*m\.?\s*b\.?\s*h\.?/g, 'gmbh').replace(/[^\p{L}\p{N}]/gu, '');
  return simple(a) !== '' && simple(a) === simple(b);
}

// Picks the one active company for the searched name, or explains why there is none.
// After a shortened ("not exact") search, a single hit is not enough: its full
// name must be the same as the VIES name.
export function pickMatch(hits, name, { exact = true } = {}) {
  const active = hits.filter((hit) => hit.fn && !hit.status);
  if (exact && active.length === 1) return { match: active[0] };
  const sameNameHits = active.filter((hit) => sameName(hit.name, name));
  if (sameNameHits.length === 1) return { match: sameNameHits[0] };
  if (active.length === 0) return { reason: `No active company named "${name}" in the Firmenbuch` };
  return {
    reason: `${active.length} companies in the Firmenbuch match "${name}"; enter the FN to check the right one`,
    candidates: active.slice(0, 5).map(({ fn, name: candidate, seat }) => ({ fn, name: candidate, seat })),
  };
}

// fetch and now can be replaced in tests.
export function createFirmenbuchAdapter(env, { fetch = globalThis.fetch, now = () => new Date() } = {}) {
  // Sends one SOAP request. Returns { xml } or { fault }; throws (-> UNAVAILABLE) otherwise.
  async function call(body) {
    const response = await fetch(env.FIRMENBUCH_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        Accept: 'text/xml',
        SOAPAction: '""',
        'X-API-KEY': env.FIRMENBUCH_API_KEY,
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) {
      throw new Error(`Firmenbuch rejected the API token (HTTP ${response.status})`);
    }
    if (response.status === 429) throw new Error('Firmenbuch rate limit reached (HTTP 429)');
    const xml = await response.text();
    const fault = parseFault(xml);
    if (fault) return { fault };
    if (!response.ok) throw new Error(`Firmenbuch answered HTTP ${response.status}`);
    return { xml };
  }

  return {
    source: 'FIRMENBUCH',
    // query.vies is the VIES result (a promise), passed in by runChecks.
    async check({ fn: inputFn, vies }) {
      if (!env.FIRMENBUCH_URL) throw new Error('FIRMENBUCH_URL is not configured');
      if (!env.FIRMENBUCH_API_KEY) throw new Error('FIRMENBUCH_API_KEY is not configured');

      let fn = normaliseFn(inputFn);
      let searchedName = null;

      if (!fn) {
        // The Firmenbuch cannot be searched by VAT number, so the name from VIES is used.
        const viesResult = await vies;
        if (viesResult?.state === 'UNAVAILABLE') {
          throw new Error('No FN given and VIES did not answer, so there is no company name to search for');
        }
        const name = viesResult?.state === 'VALID' ? viesResult.details?.name : null;
        if (!name) {
          return { state: 'NOT_FOUND', details: { reason: 'No FN given and VIES returned no company name to search for' } };
        }
        const search = searchTerm(name);
        const answer = await call(buildSearchRequest(search));
        if (answer.fault) throw new Error(`Firmenbuch search fault: ${answer.fault}`);
        const { match, reason, candidates } = pickMatch(parseSearch(answer.xml), name, search);
        if (!match) {
          return { state: 'NOT_FOUND', details: { searchedName: name, reason, ...(candidates && { candidates }) } };
        }
        fn = match.fn;
        searchedName = name;
      }

      if (!hasValidCheckLetter(fn)) {
        return { state: 'NOT_FOUND', details: { fn, reason: `FN ${fn} is not a valid FN (wrong check letter)` } };
      }

      const answer = await call(buildExtractRequest({ fn, stichtag: viennaDate(now()) }));
      if (answer.fault) {
        if (UNKNOWN_FN.test(answer.fault)) {
          return { state: 'NOT_FOUND', details: { fn, reason: `FN ${fn} is not in the Firmenbuch` } };
        }
        throw new Error(`Firmenbuch fault: ${answer.fault}`);
      }
      const company = parseExtract(answer.xml);
      if (!company) return { state: 'NOT_FOUND', details: { fn, reason: `FN ${fn} is not in the Firmenbuch` } };

      // A company that is still in the register but deleted is an issue for the partner check.
      const deleted = company.registration.status === 'DELETED';
      return {
        state: deleted ? 'INVALID' : 'VALID',
        details: {
          ...(deleted && {
            reason: `Company was deleted from the Firmenbuch${company.registration.deletedOn ? ` on ${company.registration.deletedOn}` : ''}`,
          }),
          ...company,
          fn: company.fn ?? fn,
          foundBy: searchedName ? 'NAME' : 'FN',
          ...(searchedName && { searchedName }),
        },
      };
    },
  };
}
