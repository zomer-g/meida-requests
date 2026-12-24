// "טוקן API" (#/tokens): each user creates and revokes their own API tokens, with a short API guide
// for their role. Keep the guide in line with server/routes.js, activity.js and tokens.js.

const table = (h, caption, heads, rows) => h('div', { class: 'table-wrap' }, h('table', { class: 'plain' },
  h('caption', { class: 'sr-only' }, caption),
  h('thead', {}, h('tr', {}, heads.map((t) => h('th', { scope: 'col' }, t)))),
  h('tbody', {}, rows)));

// [method, path, what it does, body]. seesAll: managers and admins, who must name the board.
const callsFor = (seesAll) => [
  ['GET', '/api/me', 'מי אני: תפקיד וקבוצה'],
  ['GET', '/api/meta', 'השדות של בקשה, הסוג של כל שדה והערכים המותרים'],
  ['GET', '/api/boards', 'הלוחות שפתוחים לך'],
  ['GET', '/api/requests?status=open&q=&page=0', 'רשימת בקשות, 50 בעמוד. ברירת המחדל: רק פתוחות. לכל הבקשות: status=all'],
  ['GET', '/api/requests/{id}', 'בקשה אחת עם היסטוריית השינויים'],
  ['POST', '/api/requests', seesAll ? 'פתיחת בקשה. מספר הלוח מגיע מ-/api/boards' : 'פתיחת בקשה', seesAll ? '{"boardId": 2, "fields": {...}}' : '{"fields": {...}}'],
  ['PATCH', '/api/requests/{id}', 'עדכון בקשה', '{"fields": {...}, "lastModified": "..."}'],
  ['GET', '/api/requests/{id}/activity', 'עדכוני הפעילות והקבצים של בקשה'],
  ['POST', '/api/requests/{id}/activity', 'הוספת עדכון (multipart/form-data): text ו-files'],
  ['GET', '/api/requests/{id}/activity/files/{fileId}', 'הורדת קובץ'],
  ['GET', '/api/lookup/handler?q=', 'חיפוש מטפל/ת, לשדה metapel_bakasha__c'],
  ['GET', '/api/lookup/Account?q=', 'חיפוש גוף מבוקש'],
  ['GET', '/api/lookup/Contact?q=', 'חיפוש איש קשר'],
];
const teamCalls = (isAdmin) => [
  ['GET', `/api/team/students${isAdmin ? '?groupId=2' : ''}`, isAdmin ? 'הסטודנטים של קבוצה' : 'הסטודנטים של הקבוצה שלך'],
  ['POST', '/api/team/students', 'הוספה או עדכון שם', isAdmin ? '{"groupId": 2, "email": "...", "name": "..."}' : '{"email": "...", "name": "..."}'],
  ['DELETE', `/api/team/students/{email}${isAdmin ? '?groupId=2' : ''}`, 'הסרת סטודנט/ית'],
];
const ADMIN_CALLS = [
  ['GET', '/api/admin/users', 'כל המשתמשים'],
  ['GET', '/api/admin/groups', 'כל הקבוצות'],
  ['GET', '/api/admin/audit', 'יומן העריכות'],
  ['GET', '/api/admin/access', 'יומן הגישה'],
];

export async function renderTokens(view, { h, api, toast, me, fmtDate, fmtDateTime, showErrors, clearErrors }) {
  const data = await api('/me/tokens');
  const isManager = ['manager', 'admin'].includes(me.role);
  const expired = (t) => new Date(t.expires_at) <= new Date();

  // ---- create ----
  const name = h('input', { type: 'text', id: 't_name', maxlength: 60, autocomplete: 'off', required: true, 'aria-describedby': 't_name_help' });
  const days = h('select', { id: 't_days' }, data.lifetimes.map((d) => h('option', { value: d, selected: d === 90 }, d === 365 ? 'שנה' : `${d} ימים`)));
  const submit = h('button', { class: 'button is-primary', type: 'submit' }, 'יצירת טוקן');
  const created = h('div');

  const create = async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    if (!name.value.trim()) return showErrors(form, [{ id: 't_name', label: 'שם', message: 'שדה חובה' }]);
    clearErrors(form);
    submit.disabled = true;
    try {
      const r = await api('/me/tokens', { method: 'POST', body: { name: name.value, days: Number(days.value) } });
      const value = h('input', { type: 'text', id: 't_value', readonly: true, dir: 'ltr', value: r.token, onfocus: () => value.select() });
      const copy = h('button', { class: 'button is-primary', type: 'button', onclick: async () => {
        try { await navigator.clipboard.writeText(r.token); toast('הטוקן הועתק'); } catch { value.focus(); toast('ההעתקה נכשלה. סמנו את הטוקן והעתיקו ידנית.', true); }
      } }, 'העתקה');
      created.replaceChildren(h('section', { class: 'card', 'aria-labelledby': 't_created' },
        h('h2', { id: 't_created', tabindex: '-1' }, `הטוקן "${r.info.name}" נוצר`),
        h('p', { class: 'notice' }, 'העתיקו אותו עכשיו ושמרו במקום בטוח. הוא מוצג פעם אחת בלבד, ואי אפשר לראות אותו שוב.'),
        h('div', { class: 'field mt' }, h('label', { for: 't_value' }, 'הטוקן'), value),
        h('div', { class: 'mt' }, copy)));
      name.value = '';
      document.getElementById('t_created').focus();
      await loadList();
    } catch (err) {
      if (err.message !== 'redirect') showErrors(form, [{ message: err.message }]);
    } finally { submit.disabled = false; }
  };

  // ---- list ----
  const list = h('div');
  const revoke = async (t) => {
    if (!confirm(`לבטל את הטוקן "${t.name}"? כל מה שמשתמש בו יפסיק לעבוד מיד.`)) return;
    try { await api(`/me/tokens/${t.id}`, { method: 'DELETE' }); toast('הטוקן בוטל'); created.replaceChildren(); await loadList(); heading.focus(); } catch (err) { toast(err.message, true); }
  };
  const drawList = (tokens) => list.replaceChildren(tokens.length
    ? table(h, 'הטוקנים שלי', ['שם', 'נוצר', 'בתוקף עד', 'שימוש אחרון', 'פעולות'], tokens.map((t) => h('tr', {},
      h('td', {}, t.name),
      h('td', { class: 'num' }, fmtDate(t.created_at)),
      h('td', { class: 'num' }, fmtDate(t.expires_at), expired(t) ? [' ', h('span', { class: 'pill refused' }, 'פג תוקף')] : null),
      h('td', { class: 'num' }, t.last_used_at ? fmtDateTime(t.last_used_at) : 'עוד לא היה בשימוש'),
      h('td', {}, h('button', { class: 'button is-small is-danger', type: 'button', onclick: () => revoke(t), 'aria-label': `${expired(t) ? 'מחיקת' : 'ביטול'} הטוקן ${t.name}` }, expired(t) ? 'מחיקה' : 'ביטול')))))
    : h('p', { class: 'muted' }, 'עוד לא יצרת טוקנים.'));
  const loadList = async () => drawList((await api('/me/tokens')).tokens);
  const heading = h('h2', { tabindex: '-1' }, 'הטוקנים שלי');
  drawList(data.tokens);

  // ---- guide ----
  const code = (label, text) => h('pre', { class: 'help-example', dir: 'ltr', tabindex: '0', 'aria-label': label }, text);
  const calls = [...callsFor(me.seesAll), ...(isManager ? teamCalls(me.role === 'admin') : []), ...(me.role === 'admin' ? ADMIN_CALLS : [])];

  view.replaceChildren(
    h('h1', {}, 'טוקן API'),
    h('p', { class: 'muted' }, `טוקן מאפשר לסקריפט או לתוכנה לעבוד מול המערכת בשמך, עם אותן הרשאות שיש לך: ${[me.roleLabel, me.seesAll ? null : me.group?.name].filter(Boolean).join(', ')}. אם ההרשאות שלך ישתנו, גם של הטוקן ישתנו מיד.`),
    h('p', { class: 'notice' }, 'מי שמחזיק בטוקן יכול לפעול בשמך. אל תשתפו אותו ואל תשמרו אותו בקוד או במסמך משותף. אם הוא דלף, בטלו אותו כאן.'),
    h('form', { class: 'card mt', onsubmit: create, novalidate: true, 'aria-labelledby': 't_new' },
      h('h2', { id: 't_new' }, 'יצירת טוקן'),
      h('div', { class: 'form-grid' },
        h('div', { class: 'field' }, h('label', { for: 't_name' }, 'שם', h('span', { class: 'req', 'aria-hidden': 'true' }, '*')), name,
          h('span', { class: 'help', id: 't_name_help' }, 'כדי לזהות אחר כך למה הוא משמש, למשל "סקריפט דוח שבועי".')),
        h('div', { class: 'field' }, h('label', { for: 't_days' }, 'תוקף'), days)),
      h('div', { class: 'mt' }, submit)),
    created,
    h('section', { class: 'card' }, heading, list),
    h('section', { class: 'card help', 'aria-labelledby': 't_guide' },
      h('h2', { id: 't_guide' }, 'איך משתמשים'),
      h('p', {}, 'שולחים את הטוקן בכותרת Authorization של כל קריאה:'),
      code('דוגמה: רשימת בקשות', `curl -H "Authorization: Bearer YOUR_TOKEN" "${location.origin}/api/requests?status=open"`),
      h('p', {}, 'עדכון סטטוס של בקשה:'),
      code('דוגמה: עדכון בקשה', `curl -X PATCH -H "Authorization: Bearer YOUR_TOKEN" -H "Content-Type: application/json" \\\n  -d '{"fields": {"Status": "Closed"}}' "${location.origin}/api/requests/REQUEST_ID"`),
      h('h3', {}, 'הקריאות שפתוחות לך'),
      table(h, 'קריאות API', ['שיטה', 'כתובת', 'מה זה עושה'], calls.map(([m, p, d, body]) => h('tr', {},
        h('td', { dir: 'ltr' }, m), h('td', { dir: 'ltr' }, h('code', {}, p)), h('td', {}, d, body ? h('code', { class: 'block', dir: 'ltr' }, body) : null)))),
      h('ul', { class: 'mt' },
        h('li', {}, 'התשובות והשגיאות ב-JSON. ‏401: הטוקן לא תקין, בוטל או פג. ‏403: אין לך הרשאה. ‏404: הבקשה לא קיימת או שאינה בלוח שלך. ‏429: יותר מדי קריאות; הכותרת Retry-After אומרת כמה שניות לחכות.'),
        h('li', {}, 'מגבלת הקריאות משותפת לטוקנים ולשימוש שלך באתר.'),
        h('li', {}, 'בעדכון, כדאי לשלוח ב-lastModified את ה-LastModifiedDate שקיבלת, כדי לא לדרוס שינוי של מישהו אחר.'),
        h('li', {}, 'פעולות עם טוקן נרשמות ביומנים על שמך. יצירה וביטול של טוקנים אפשריים רק מהעמוד הזה, לא דרך ה-API.'),
        h('li', {}, 'הטוקן האישי לא עובד בכתובות ‎/api/v1, שמיועדות למערכות חיצוניות עם טוקן משותף: ', h('a', { href: '/api-docs' }, 'תיעוד ה-API'), '.'))));
}
