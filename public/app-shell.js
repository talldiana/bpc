// SCRUM-32 / UI-05: shared by the pages under /app/ – language, the header with
// the menu, logout, and simple tables for the lists and details.
// The Worker decides which pages a role may open (src/pages.js) and refuses the
// others; the menu only shows the list /api/me sends and protects nothing itself.
// Needs /i18n.js (texts) and /clerk.js (for logout) to be loaded first.
(function () {
  // The texts in EN or DE come from /i18n.js (SCRUM-31), loaded before this file.
  const { lang, t } = window.i18n;

  // The browser tab title in the chosen language, e.g. /app/users.html -> 'BizPartnerCheck – Benutzer'.
  const pageName = location.pathname.replace(/^\/app\/?/, '').replace(/\.html$/, '');
  if (t.pages[pageName]) document.title = `${t.appName} – ${t.pages[pageName]}`;
  const clerkReady = typeof loadClerk === 'function' ? loadClerk() : null;

  // Builds elements with textContent only, never innerHTML, so data from the
  // server (e.g. a VAT number someone typed) cannot inject HTML.
  function el(tag, props = {}, children = []) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }

  function text(value) {
    if (value == null) return '';
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
  }

  // SCRUM-31: a field name from the API as a heading, e.g. overallStatus -> 'Overall status'.
  const label = (key) => t.fields[key] ?? key;

  // SCRUM-31: codes as words in the chosen language, e.g. NOT_FOUND -> 'Not found'.
  const WORDS = { state: t.states, overallStatus: t.overallStatuses, status: t.statuses, role: t.roles };
  const show = (key, value) => WORDS[key]?.[value] ?? text(value);

  // Fills <header id="app-header"> and returns { user, pages } from /api/me.
  async function start() {
    const response = await fetch('/api/me');
    if (response.status === 401) {
      location.replace('/login');
      return new Promise(() => { }); // the page is going away
    }
    const body = await response.json().catch(() => ({}));
    const user = body.user ?? null;
    const pages = body.pages ?? [];
    renderHeader(user, pages);
    return { user, pages };
  }

  function renderHeader(user, pages) {
    const header = document.getElementById('app-header');
    if (!header) return;
    const nav = el('nav', {}, [el('a', { href: '/app/', textContent: t.appName })]);
    for (const page of pages) nav.append(' | ', el('a', { href: page.path, textContent: t.pages[page.name] ?? page.name }));
    const who = el('p', { textContent: user ? t.who(user, t.roles[user.role] ?? user.role) : t.notRegistered });
    const logout = el('button', { type: 'button', textContent: t.logout });
    logout.addEventListener('click', async () => {
      const clerk = await clerkReady;
      await clerk.signOut({ redirectUrl: '/login' });
    });
    header.replaceChildren(nav, who, logout);
  }

  // A table with one column per field of the first row; linkFor(row) adds a details link.
  function table(rows, linkFor) {
    if (!rows.length) return el('p', { textContent: t.empty });
    const columns = Object.keys(rows[0]);
    const head = el('tr', {}, columns.map((c) => el('th', { textContent: label(c) })));
    if (linkFor) head.append(el('th'));
    const body = rows.map((row) => {
      const tr = el('tr', {}, columns.map((c) => el('td', { textContent: show(c, row[c]) })));
      if (linkFor) tr.append(el('td', {}, [el('a', { href: linkFor(row), textContent: t.details })]));
      return tr;
    });
    return el('table', {}, [el('thead', {}, [head]), el('tbody', {}, body)]);
  }

  // One item as name/value pairs; a list of objects inside it (e.g. the check
  // results of a request) becomes its own table.
  function details(item) {
    const list = el('dl');
    for (const [key, value] of Object.entries(item)) {
      const isRows = Array.isArray(value) && value.length > 0 && typeof value[0] === 'object';
      list.append(el('dt', { textContent: label(key) }), el('dd', {}, [isRows ? table(value) : show(key, value)]));
    }
    return list;
  }

  async function load(url) {
    try {
      const response = await fetch(url);
      const body = await response.json().catch(() => ({}));
      return { ok: response.ok, status: response.status, body };
    } catch {
      return { ok: false, status: 0, body: {} };
    }
  }

  // GET url -> { [key]: [...] } shown as a table in container.
  async function showList(container, url, key, linkFor) {
    container.replaceChildren(t.loading);
    const { ok, body } = await load(url);
    container.replaceChildren(ok ? table(body[key] ?? [], linkFor) : el('p', { textContent: t.error }));
  }

  // GET url -> { [key]: {...} } shown as details in container.
  async function showItem(container, url, key) {
    container.replaceChildren(t.loading);
    const { ok, status, body } = await load(url);
    if (ok && body[key]) container.replaceChildren(details(body[key]));
    else container.replaceChildren(el('p', { textContent: status === 404 ? t.notFound : t.error }));
  }

  window.appShell = { lang, t, el, label, show, start, table, details, showList, showItem };
})();
