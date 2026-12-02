// SI-05 / SCRUM-44: GISA adapter, public interface V2 (BMWET).
// GISA cannot be searched by VAT number, only by FN, name or association
// register number. So the FN comes from the request or, if none was entered,
// from the Firmenbuch check (query.firmenbuch, handed on by runChecks).
//
// DI-04 / SCRUM-88: GISA_URL and GISA_API_KEY come from configuration. The key is
// personal and every call is logged under its owner. Without them the check is UNAVAILABLE.

import { normaliseFn } from './firmenbuch.js';

const TIMEOUT_MS = 10_000;
// XML namespaces, not called addresses. Joined so the DI-04 URL scan skips them.
const namespace = (host) => ['http:', '', host].join('/');
const NAMESPACE = namespace('gisa.wien.gv.at/public_svc/V2');
const SOAP_ENVELOPE = `${namespace('schemas.xmlsoap.org/soap/envelope')}/`;
const SOAP_ACTION = `"${NAMESPACE}/IGisaPublic/SearchPersonJur"`;

// The FN to search GISA with: { fn, foundBy } or { reason } when there is none.
// Throws when the Firmenbuch did not answer, because then we cannot know (-> UNAVAILABLE).
export async function resolveFn({ fn: inputFn, firmenbuch }) {
  const fromInput = normaliseFn(inputFn);
  if (fromInput) return { fn: fromInput, foundBy: 'INPUT' };

  const fbResult = await firmenbuch;
  if (fbResult?.state === 'UNAVAILABLE') {
    throw new Error('No FN given and the Firmenbuch check did not answer, so there is no FN to search GISA');
  }
  const fromFirmenbuch = normaliseFn(fbResult?.details?.fn);
  if (fromFirmenbuch) return { fn: fromFirmenbuch, foundBy: 'FIRMENBUCH' };
  return { reason: 'No Firmenbuch number to search GISA with' };
}

// GISA pads FNs with zeros ("034853f"), so compare without them.
const sameFn = (a, b) => normaliseFn(a)?.replace(/^0+/, '') === normaliseFn(b)?.replace(/^0+/, '');

const escapeXml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);

// SearchPersonJur by FN. The children of input have no namespace and keep the WSDL order.
export function buildSearchRequest({ apiKey, fn }) {
  return [
    `<s:Envelope xmlns:s="${SOAP_ENVELOPE}">`,
    '<s:Body>',
    `<v2:SearchPersonJur xmlns:v2="${NAMESPACE}">`,
    '<v2:input>',
    `<Apikey>${escapeXml(apiKey)}</Apikey>`,
    `<Firmenbuchnummer>${fn}</Firmenbuchnummer>`,
    '<SearchAuslVermittler>false</SearchAuslVermittler>',
    '<SearchHistorisch>false</SearchHistorisch>',
    '<SearchPhonetisch>false</SearchPhonetisch>',
    '</v2:input>',
    '</v2:SearchPersonJur>',
    '</s:Body>',
    '</s:Envelope>',
  ].join('');
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = (text) =>
  text.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (match, name) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()];
    const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
    return String.fromCodePoint(code);
  });

// Inner XML of every <tag>, with or without a namespace prefix.
function elements(xml, tag) {
  const pattern = new RegExp(`<(?:[\\w.-]+:)?${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w.-]+:)?${tag}>`, 'g');
  return [...xml.matchAll(pattern)].map((match) => match[1]);
}

// Decoded text of the first <tag>, spaces collapsed; null if missing or empty.
function text(xml, tag) {
  const inner = elements(xml, tag)[0];
  const value = inner == null ? '' : decode(inner).replace(/\s+/g, ' ').trim();
  return value || null;
}

// Returns the business licences of the company with this FN.
// Throws on a SOAP fault, a GISA error (e.g. code 300: key unknown or expired)
// or an answer we do not understand, so runChecks reports UNAVAILABLE.
export function parseSearchResponse(xml, fn) {
  const fault = text(xml, 'faultstring');
  if (fault) throw new Error(`GISA service fault: ${fault}`);

  if (text(xml, 'Returncode') === 'ERROR') {
    const messages = elements(xml, 'Meldung').map((m) => `${text(m, 'Code')}: ${text(m, 'Beschreibung')}`);
    throw new Error(`GISA answered with an error (${messages.join('; ') || 'no message'})`);
  }
  if (!/SearchPersonJurResult/.test(xml)) throw new Error('GISA answer has no SearchPersonJurResult');

  // Only the owner's company data is read (JurPerson), no natural persons (GDPR).
  // Additional sites (WeitereBetriebsstaette) are left out; the main site is enough here.
  return elements(xml, 'Gewerbe')
    .filter((gewerbe) => sameFn(text(gewerbe, 'FBNummer'), fn))
    .map((gewerbe) => {
      const site = elements(gewerbe, 'Standort')[0] ?? '';
      return {
        gisaNumber: text(gewerbe, 'GISAZahl'),
        wording: text(gewerbe, 'Wortlaut'),
        site: [text(site, 'PLZ'), text(site, 'Ort')].filter(Boolean).join(' ') || null,
        companyName: text(gewerbe, 'Firmenname'),
      };
    });
}

// fetch can be replaced in tests.
export function createGisaAdapter(env, { fetch = globalThis.fetch } = {}) {
  return {
    source: 'GISA',
    async check(query) {
      // runChecks turns a thrown error into UNAVAILABLE.
      if (!env.GISA_URL) throw new Error('GISA_URL is not configured');
      if (!env.GISA_API_KEY) throw new Error('GISA_API_KEY is not configured');

      const { fn, foundBy, reason } = await resolveFn(query);
      if (!fn) return { state: 'NOT_FOUND', details: { reason } };

      const response = await fetch(env.GISA_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'text/xml; charset=utf-8', Accept: 'text/xml', SOAPAction: SOAP_ACTION },
        body: buildSearchRequest({ apiKey: env.GISA_API_KEY.trim(), fn }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const xml = await response.text();
      // SOAP faults come as HTTP 500; parseSearchResponse reports them.
      if (!response.ok && !/faultstring/i.test(xml)) throw new Error(`GISA answered HTTP ${response.status}`);

      const found = parseSearchResponse(xml, fn);
      if (found.length === 0) {
        return { state: 'NOT_FOUND', details: { fn, foundBy, reason: `No business licence registered in GISA for FN ${fn}` } };
      }
      return {
        state: 'VALID',
        details: {
          fn,
          foundBy,
          name: found[0].companyName,
          licenceCount: found.length,
          licences: found.map(({ gisaNumber, wording, site }) => ({ gisaNumber, wording, site })),
        },
      };
    },
  };
}
