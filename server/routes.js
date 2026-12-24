import express from 'express';
import { sf, query, isId, soqlString, soqlContains, SalesforceError } from './salesforce.js';
import { getMeta } from './meta.js';
import { EDITABLE_FIELDS, REQUEST_RECORD_TYPE, LOOKUPS, HANDLER_FIELD } from './fields.js';
import { requireUser, requireAdmin, requireManager, sameOrigin, adminEmails } from './auth.js';
import {
  searchAccess, accessSummary,
  audit, auditFor, searchAudit, listUsers, findUser, upsertUser, deleteUser, usersByContact,
  listGroups, saveGroup, ROLES,
} from './db.js';
import { canSeeAll, caseFilter, visibleGroups, groupOfOwner, ensureContacts } from './access.js';
import { parsePeople, isEmail } from './csv.js';
import { rememberCase, RETENTION_DAYS } from './accesslog.js';
import { tokens } from './tokens.js';

export const api = express.Router();
api.use(express.json({ limit: '2mb' }));
api.use(sameOrigin);
api.use(requireUser);
api.use('/me/tokens', tokens); // personal API tokens

const PAGE_SIZE = 50;
const LIST_FIELDS = [
  'Id', 'CaseNumber', 'request_name__c', 'Status', 'request_date__c', 'LastModifiedDate',
  'request_org_name__r.Name', 'metapel_bakasha__r.Name', 'OwnerId', 'Owner.Name', 'asmahta_gov_number__c',
];
// Sortable list columns → SOQL field.
const SORTS = {
  number: 'CaseNumber', name: 'request_name__c', org: 'request_org_name__r.Name', status: 'Status',
  handler: 'metapel_bakasha__r.Name', owner: 'Owner.Name', submitted: 'request_date__c', updated: 'LastModifiedDate',
};
// Column filters: query parameter → the lookup field it matches, by Id.
const FACETS = { org: 'request_org_name__c', handler: 'metapel_bakasha__c', owner: 'OwnerId' };
const relName = (f) => f.replace(/__c$/, '__r');
const LOOKUP_NAMES = Object.keys(LOOKUPS).map((f) => `${relName(f)}.Name`);
const ROLE_LABELS = { student: 'סטודנט', employee: 'עובד', manager: 'מנהל', admin: 'אדמין' };

// Every query on Case goes through this: request record type, plus the boards the user may see
// (optionally narrowed to one board).
async function scope(user, boardId = null) {
  const parts = [`RecordType.DeveloperName = '${REQUEST_RECORD_TYPE}'`];
  const filter = await caseFilter(user, boardId);
  if (filter) parts.push(filter);
  return parts.join(' AND ');
}

// The Case if this user may access it, else null. Also used by the activity feed (activity.js).
export async function loadCase(user, id) {
  if (!isId(id)) return null;
  const fields = ['Id', 'CaseNumber', 'OwnerId', 'Owner.Name', 'CreatedDate', 'LastModifiedDate', 'ClosedDate', ...EDITABLE_FIELDS, ...LOOKUP_NAMES];
  const r = await query(`SELECT ${[...new Set(fields)].join(', ')} FROM Case WHERE Id = '${id}' AND ${await scope(user)} LIMIT 1`);
  if (r.records[0]) rememberCase(r.records[0].Id, r.records[0].CaseNumber);
  else logHidden(user, id);
  return r.records[0] || null;
}

// The user sees the same "not found" either way (so it never reveals that a Case exists); the server
// log says why, for support: the Case does not exist, is not a request, or is outside the user's boards.
async function logHidden(user, id) {
  try {
    const r = await query(`SELECT Id, CaseNumber, OwnerId, RecordType.DeveloperName FROM Case WHERE Id = '${id}' LIMIT 1`);
    const c = r.records[0];
    const groups = await listGroups();
    const mine = groups.find((g) => g.id === user.groupId);
    let reason;
    if (!c) reason = 'no such case (deleted, merged or wrong id)';
    else if (c.RecordType?.DeveloperName !== REQUEST_RECORD_TYPE) reason = `not a request (record type ${c.RecordType?.DeveloperName || 'none'})`;
    else if (!mine && !canSeeAll(user)) reason = `user has no group (groupId ${user.groupId ?? 'none'})`;
    else reason = `outside user's board: case owner ${c.OwnerId} is on "${groupOfOwner(c.OwnerId, groups)?.name || '?'}", user is in "${mine?.name || '?'}"`;
    console.warn(`[access] hidden case ${id}${c ? ` (#${c.CaseNumber})` : ''} for ${user.email} (${user.role}): ${reason}`);
  } catch (e) {
    console.error('[access] hidden-case check', id, e.message);
  }
}

export const groupInfo = (g) => (g ? { id: g.id, name: g.name, kind: g.kind } : null);

// Turns form input into Salesforce values, accepting only portal fields and valid values.
export function cleanInput(meta, input, mode) {
  const out = {};
  const errors = [];
  for (const [name, raw] of Object.entries(input || {})) {
    const f = meta.fields[name];
    if (!f || !(mode === 'create' ? f.createable : f.updateable)) continue;
    let v = raw;
    if (v === '' || v === undefined) v = null;
    if (v !== null) {
      switch (f.type) {
        case 'boolean': v = v === true || v === 'true'; break;
        case 'double': case 'currency': case 'percent': case 'int':
          v = Number(v); if (!Number.isFinite(v)) errors.push(`${f.label}: מספר לא תקין`); break;
        case 'date': if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) errors.push(`${f.label}: תאריך לא תקין`); break;
        case 'datetime': if (Number.isNaN(Date.parse(v))) errors.push(`${f.label}: תאריך ושעה לא תקינים`); else v = new Date(v).toISOString(); break;
        case 'reference': if (!isId(v)) errors.push(`${f.label}: ערך לא תקין`); break;
        case 'picklist': if (!f.options.some((o) => o.value === v)) errors.push(`${f.label}: ערך לא ברשימה`); break;
        case 'multipicklist': {
          const list = Array.isArray(v) ? v : String(v).split(';');
          if (list.some((x) => !f.options.some((o) => o.value === x))) errors.push(`${f.label}: ערך לא ברשימה`);
          v = list.length ? list.join(';') : null;
          break;
        }
        default: v = String(v); if (f.length && v.length > f.length) errors.push(`${f.label}: ארוך מדי`);
      }
    }
    out[name] = v;
  }
  return { out, errors };
}

// The handler must be a portal user with a Contact; students and employees may only pick
// members of the request's group, managers and admins any portal user.
export async function checkHandler(user, contactId, group) {
  if (!contactId) return null;
  const [member] = await usersByContact([contactId]);
  if (!member) return 'המטפל/ת בבקשה חייב/ת להיות משתמש/ת רשום/ה בפורטל';
  if (!canSeeAll(user) && member.group_id !== group?.id) return 'המטפל/ת בבקשה חייב/ת להיות מהקבוצה של הבקשה';
  return null;
}

// Adds labels and readable values to { field: { from, to } } for the log.
export async function describeChanges(meta, changes, before = {}) {
  const refIds = Object.entries(changes).filter(([k, c]) => meta.fields[k]?.type === 'reference' && c.to).map(([, c]) => c.to);
  const names = new Map();
  for (const object of ['Contact', 'Account']) {
    const ids = refIds.filter((id) => id.startsWith(object === 'Contact' ? '003' : '001'));
    if (!ids.length) continue;
    const r = await query(`SELECT Id, Name FROM ${object} WHERE Id IN (${ids.map((id) => `'${id}'`).join(', ')})`);
    for (const x of r.records) names.set(x.Id, x.Name);
  }
  const text = (f, v) => {
    if (v === null || v === undefined) return null;
    if (f.options) return String(v).split(';').map((x) => f.options.find((o) => o.value === x)?.label || x).join('; ');
    if (f.type === 'boolean') return v ? 'כן' : 'לא';
    return null;
  };
  const out = {};
  for (const [k, c] of Object.entries(changes)) {
    const f = meta.fields[k] || { label: k };
    const entry = { label: f.label, from: c.from ?? null, to: c.to ?? null };
    if (f.type === 'reference') {
      if (c.from) entry.fromText = before[relName(k)]?.Name || c.from;
      if (c.to) entry.toText = names.get(c.to) || c.to;
    } else {
      const ft = text(f, c.from); const tt = text(f, c.to);
      if (ft !== null) entry.fromText = ft;
      if (tt !== null) entry.toText = tt;
    }
    out[k] = entry;
  }
  return out;
}

export function sfMessage(e) {
  if (e.message?.startsWith('Salesforce token failed')) return 'החיבור לסיילספורס נכשל: פרטי ה-API (SF_CLIENT_ID / SF_CLIENT_SECRET) חסרים או שגויים';
  if (e.status === 400 && e.expose) return e.message;
  if (!(e instanceof SalesforceError)) return 'שגיאה פנימית';
  return (Array.isArray(e.errors) ? e.errors : [e.errors]).map((x) => x?.message).filter(Boolean).join('; ') || e.message;
}

export const bad = (message) => Object.assign(new Error(message), { status: 400, expose: true });

const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error('[api]', req.method, req.path, e.message);
  res.status((e instanceof SalesforceError || e.expose) && e.status < 500 ? 400 : 500).json({ error: sfMessage(e) });
});

api.get('/me', wrap(async (req, res) => {
  const { email, name, role, groupId } = req.user;
  const group = (await listGroups()).find((g) => g.id === groupId);
  res.json({ email, name, role, roleLabel: ROLE_LABELS[role], group: groupInfo(group), seesAll: canSeeAll(req.user) });
}));

api.get('/meta', wrap(async (req, res) => {
  res.json(await getMeta());
}));

// The boards (groups) this user may open, with who new requests this user creates there are owned by
// (null on the staff board when the user has no Salesforce user mapped yet).
api.get('/boards', wrap(async (req, res) => {
  const groups = await visibleGroups(req.user);
  res.json({
    boards: groups.map((g) => ({ ...groupInfo(g), newOwnerName: g.kind === 'staff' ? req.user.sfUserName : g.default_owner_name || null })),
  });
}));

// The list's WHERE parts from the query string; `skip` leaves out one column filter (for its own facet).
async function listWhere(req, skip = null) {
  const boardId = parseInt(req.query.board, 10) || null;
  const where = [await scope(req.user, boardId)];
  const q = String(req.query.q || '').trim().slice(0, 80);
  if (q) {
    const like = soqlContains(q);
    where.push(`(CaseNumber LIKE ${like} OR request_name__c LIKE ${like} OR asmahta_gov_number__c LIKE ${like}`
      + ` OR metapel_bakasha__r.Name LIKE ${like} OR request_org_name__r.Name LIKE ${like})`);
  }
  if (skip !== 'status') {
    const status = String(req.query.status || 'open');
    if (status === 'open') where.push("Status != 'Closed'");
    else if (status !== 'all') where.push(`Status = ${soqlString(status)}`);
  }
  for (const [key, field] of Object.entries(FACETS)) {
    if (key === skip || req.query[key] === undefined || req.query[key] === '') continue;
    const v = String(req.query[key]);
    if (v === 'none') where.push(`${field} = null`);
    else if (isId(v)) where.push(`${field} = ${soqlString(v)}`);
  }
  return where;
}

// "Mine": requests I handle, requests I opened in the portal, and (staff) requests I own.
async function mineCondition(user) {
  const parts = [];
  if (isId(user.contactId)) parts.push(`${HANDLER_FIELD} = ${soqlString(user.contactId)}`);
  if (isId(user.sfUserId)) parts.push(`OwnerId = ${soqlString(user.sfUserId)}`);
  const created = (await searchAudit({ email: user.email, action: 'create', pageSize: 200 })).entries.map((a) => a.case_id).filter(isId);
  if (created.length) parts.push(`Id IN (${created.map(soqlString).join(', ')})`);
  return parts.length ? `(${parts.join(' OR ')})` : null;
}

// One page of the list, my requests first, each part in the chosen column order.
api.get('/requests', wrap(async (req, res) => {
  const where = await listWhere(req);
  const sortField = SORTS[req.query.sort] || 'LastModifiedDate';
  const dir = req.query.dir === 'asc' ? 'ASC' : 'DESC';
  const order = `ORDER BY ${sortField} ${dir} NULLS LAST, Id ${dir}`;
  const page = Math.max(0, Math.min(39, parseInt(req.query.page, 10) || 0));
  const start = page * PAGE_SIZE;
  const want = PAGE_SIZE + 1;
  const select = (cond, offset, limit) => query(`SELECT ${LIST_FIELDS.join(', ')} FROM Case WHERE ${[...where, cond].filter(Boolean).join(' AND ')} ${order} LIMIT ${limit} OFFSET ${offset}`).then((r) => r.records);
  const mine = await mineCondition(req.user);
  let rows;
  if (!mine) rows = await select(null, start, want);
  else {
    const mineCount = (await query(`SELECT COUNT() FROM Case WHERE ${[...where, mine].join(' AND ')}`)).totalSize;
    const mineRows = start < mineCount ? (await select(mine, start, want)).map((x) => ({ ...x, mine: true })) : [];
    const rest = want - mineRows.length;
    rows = rest > 0 ? [...mineRows, ...await select(`(NOT ${mine})`, Math.max(0, start - mineCount), rest)] : mineRows;
  }
  const groups = await listGroups();
  const records = rows.slice(0, PAGE_SIZE).map((x) => ({ ...x, board: groupOfOwner(x.OwnerId, groups)?.name || null }));
  res.json({ records, page, hasMore: rows.length > PAGE_SIZE });
}));

// The values each column filter can take in the current list (other filters applied), with counts.
api.get('/requests/facets', wrap(async (req, res) => {
  const facet = async (key, field, nameField = null) => {
    const where = await listWhere(req, key);
    const cols = nameField ? `${field}, ${nameField}` : field;
    const r = await query(`SELECT ${field} v${nameField ? `, ${nameField} label` : ''}, COUNT(Id) n FROM Case WHERE ${where.join(' AND ')} GROUP BY ${cols} ORDER BY COUNT(Id) DESC LIMIT 300`);
    return r.records.map((x) => ({ value: x.v ?? 'none', label: nameField ? x.label ?? null : x.v, n: x.n }));
  };
  const [status, org, handler, owner] = await Promise.all([
    facet('status', 'Status'),
    facet('org', 'request_org_name__c', 'request_org_name__r.Name'),
    facet('handler', 'metapel_bakasha__c', 'metapel_bakasha__r.Name'),
    canSeeAll(req.user) ? facet('owner', 'OwnerId', 'Owner.Name') : [],
  ]);
  res.json({ status, org, handler, owner });
}));

api.get('/requests/:id', wrap(async (req, res) => {
  const record = await loadCase(req.user, req.params.id);
  if (!record) return res.status(404).json({ error: 'הבקשה לא נמצאה' });
  const group = groupOfOwner(record.OwnerId, await listGroups());
  res.json({ record, group: groupInfo(group), history: await auditFor(record.Id) });
}));

api.patch('/requests/:id', wrap(async (req, res) => {
  const meta = await getMeta();
  const before = await loadCase(req.user, req.params.id);
  if (!before) return res.status(404).json({ error: 'הבקשה לא נמצאה' });
  // The page sends the LastModifiedDate it was opened with, so a save never silently overwrites
  // someone else's newer change (in the portal or in Salesforce).
  const seen = req.body?.lastModified;
  if (seen && Date.parse(seen) !== Date.parse(before.LastModifiedDate)) {
    return res.status(409).json({ error: 'הבקשה עודכנה בינתיים על ידי מישהו אחר. טענו את העמוד מחדש כדי לראות את השינויים, ואז שמרו שוב.' });
  }
  const { out, errors } = cleanInput(meta, req.body?.fields, 'update');
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });
  const changes = {};
  for (const [k, v] of Object.entries(out)) {
    if ((before[k] ?? null) !== v) changes[k] = { from: before[k] ?? null, to: v };
  }
  if (!Object.keys(changes).length) return res.json({ ok: true, changed: 0 });
  const missing = Object.keys(changes).filter((k) => meta.fields[k].required && changes[k].to === null);
  if (missing.length) return res.status(400).json({ error: `שדות חובה: ${missing.map((k) => meta.fields[k].label).join(', ')}` });
  const group = groupOfOwner(before.OwnerId, await listGroups());
  if (changes[HANDLER_FIELD]) {
    const err = await checkHandler(req.user, changes[HANDLER_FIELD].to, group);
    if (err) return res.status(400).json({ error: err });
  }
  await sf(`/sobjects/Case/${before.Id}`, { method: 'PATCH', body: Object.fromEntries(Object.entries(changes).map(([k, c]) => [k, c.to])) });
  await audit({
    email: req.user.email, action: 'update', case_id: before.Id, case_number: before.CaseNumber,
    changes: await describeChanges(meta, changes, before), group_name: group?.name,
  });
  res.json({ ok: true, changed: Object.keys(changes).length });
}));

// Who owns a new request on this board: on a clinic board the clinic's Salesforce user (every
// member creates under it); on the staff board the creator's own Salesforce user, mapped in #/admin.
export function newCaseOwner(user, board, groups) {
  if (board.kind === 'clinic') {
    const ids = board.sf_owner_ids || [];
    const id = ids.includes(board.default_owner_id) ? board.default_owner_id : ids[0];
    if (!isId(id)) throw bad(`לא הוגדר משתמש סיילספורס ל${board.name}`);
    return id;
  }
  const clinicOwners = new Set(groups.filter((g) => g.kind === 'clinic').flatMap((g) => g.sf_owner_ids || []));
  if (!isId(user.sfUserId) || clinicOwners.has(user.sfUserId)) {
    throw bad('לא שויך לך משתמש סיילספורס, ולכן אי אפשר לפתוח בקשה בלוח עובדי התנועה. יש לפנות לאדמין המערכת כדי שישייך אותך למשתמש שלך בסיילספורס.');
  }
  return user.sfUserId;
}

api.post('/requests', wrap(async (req, res) => {
  const meta = await getMeta();
  const groups = await listGroups();
  const boardId = canSeeAll(req.user) ? parseInt(req.body?.boardId, 10) : req.user.groupId;
  const board = groups.find((g) => g.id === boardId);
  if (!board) return res.status(canSeeAll(req.user) ? 400 : 403).json({ error: canSeeAll(req.user) ? 'יש לבחור לוח' : 'לא הוגדרה לך קבוצה' });
  const { out, errors } = cleanInput(meta, req.body?.fields, 'create');
  const missing = Object.values(meta.fields).filter((f) => f.required && (out[f.name] ?? null) === null).map((f) => f.label);
  if (missing.length) errors.unshift(`שדות חובה: ${missing.join(', ')}`);
  if (errors.length) return res.status(400).json({ error: errors.join('; ') });
  const ownerId = newCaseOwner(req.user, board, groups);
  const handlerError = await checkHandler(req.user, out[HANDLER_FIELD], board);
  if (handlerError) return res.status(400).json({ error: handlerError });
  const body = { ...out, RecordTypeId: meta.recordTypeId, ...(ownerId ? { OwnerId: ownerId } : {}) };
  const created = await sf('/sobjects/Case', { method: 'POST', body });
  const r = await query(`SELECT CaseNumber, Owner.Name FROM Case WHERE Id = '${created.id}'`);
  const caseNumber = r.records[0]?.CaseNumber;
  const changes = await describeChanges(meta, Object.fromEntries(Object.entries(out).filter(([, v]) => v !== null).map(([k, v]) => [k, { from: null, to: v }])));
  changes.OwnerId = { label: 'בעלים', from: null, to: ownerId, toText: r.records[0]?.Owner?.Name || ownerId };
  await audit({ email: req.user.email, action: 'create', case_id: created.id, case_number: caseNumber, changes, group_name: board.name });
  res.status(201).json({ id: created.id, caseNumber });
}));

// Handler options: portal users with a Contact. Students and employees get their own group only;
// managers and admins get every group, the request's own group first.
api.get('/lookup/handler', wrap(async (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase().slice(0, 60);
  const groups = await listGroups();
  const preferred = canSeeAll(req.user) ? parseInt(req.query.group, 10) || null : req.user.groupId;
  const users = (await listUsers()).filter((u) => isId(u.sf_contact_id)
    && (canSeeAll(req.user) || u.group_id === req.user.groupId)
    && (!q || `${u.name || ''} ${u.email}`.toLowerCase().includes(q)));
  users.sort((a, b) => (b.group_id === preferred) - (a.group_id === preferred) || String(a.name || a.email).localeCompare(String(b.name || b.email), 'he'));
  res.json({
    records: users.slice(0, 50).map((u) => ({
      id: u.sf_contact_id,
      name: u.name || u.email,
      sub: canSeeAll(req.user) ? groups.find((g) => g.id === u.group_id)?.name : null,
    })),
  });
}));

// Search for Contacts / Accounts to fill the other lookup fields. Contacts of portal users in
// other groups are left out for students and employees.
api.get('/lookup/:object', wrap(async (req, res) => {
  const object = req.params.object;
  if (!['Contact', 'Account'].includes(object)) return res.status(400).json({ error: 'bad object' });
  const q = String(req.query.q || '').trim().slice(0, 60);
  if (q.length < 2) return res.json({ records: [] });
  const all = canSeeAll(req.user);
  // Filtered here rather than as a SOQL NOT IN, which would grow with the number of portal users.
  const hidden = object === 'Contact' && !all
    ? new Set((await listUsers()).filter((u) => isId(u.sf_contact_id) && u.group_id !== req.user.groupId).map((u) => u.sf_contact_id))
    : new Set();
  const extra = object === 'Contact' ? `, Account.Name${all ? ', Email' : ''}` : ''; // emails only for managers/admins
  const r = await query(`SELECT Id, Name${extra} FROM ${object} WHERE Name LIKE ${soqlContains(q)} ORDER BY Name LIMIT 60`);
  const records = r.records.filter((x) => !hidden.has(x.Id)).slice(0, 20);
  res.json({ records: records.map((x) => ({ id: x.Id, name: x.Name, sub: [x.Account?.Name, x.Email].filter(Boolean).join(' · ') })) });
}));

// ---- admin ----

api.get('/admin/owners', requireAdmin, wrap(async (req, res) => {
  const r = await query("SELECT Id, Name, Email FROM User WHERE IsActive = true AND UserType = 'Standard' AND (NOT Name LIKE '%Integration%') ORDER BY Name");
  res.json({ records: r.records.map((u) => ({ id: u.Id, name: u.Name, email: u.Email })) });
}));

// ---- admin: groups ----

api.get('/admin/groups', requireAdmin, wrap(async (req, res) => {
  const [groups, users] = await Promise.all([listGroups(), listUsers()]);
  res.json({ groups: groups.map((g) => ({ ...g, members: users.filter((u) => u.group_id === g.id).length })) });
}));

async function sfUserNames(ids) {
  if (!ids.length) return new Map();
  const r = await query(`SELECT Id, Name FROM User WHERE Id IN (${ids.map((id) => `'${id}'`).join(', ')})`);
  return new Map(r.records.map((u) => [u.Id, u.Name]));
}

async function writeGroup(req, res, current) {
  const groups = await listGroups();
  const name = String(req.body?.name || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!name) throw bad('יש לתת שם לקבוצה');
  if (groups.some((g) => g.name === name && g.id !== current?.id)) throw bad('כבר יש קבוצה בשם הזה');
  const kind = current?.kind || 'clinic';
  const ownerIds = kind === 'clinic' ? [...new Set((req.body?.sf_owner_ids || []).filter(isId))] : [];
  // The staff board has no default owner: each staff user creates under their own Salesforce user.
  const defaultOwnerId = kind === 'clinic' && isId(req.body?.default_owner_id) ? req.body.default_owner_id : null;
  if (kind === 'clinic' && !ownerIds.length) throw bad('יש לבחור לפחות משתמש סיילספורס אחד שהבקשות שלו שייכות לקליניקה');
  const otherClinicOwners = new Set(groups.filter((g) => g.kind === 'clinic' && g.id !== current?.id).flatMap((g) => g.sf_owner_ids || []));
  if (ownerIds.some((id) => otherClinicOwners.has(id))) throw bad('משתמש סיילספורס יכול להשתייך לקליניקה אחת בלבד');
  const effectiveDefault = kind === 'clinic' ? (ownerIds.includes(defaultOwnerId) ? defaultOwnerId : ownerIds[0]) : null;
  const names = await sfUserNames([...new Set([...ownerIds, effectiveDefault].filter(Boolean))]);
  const missing = [...ownerIds, effectiveDefault].filter((id) => id && !names.has(id));
  if (missing.length) throw bad('משתמש סיילספורס לא נמצא');
  const sort = Number.isFinite(Number(req.body?.sort)) ? Number(req.body.sort) : current?.sort ?? groups.length;
  const saved = await saveGroup({
    id: current?.id, name, kind, sf_owner_ids: ownerIds, sort,
    default_owner_id: effectiveDefault, default_owner_name: effectiveDefault ? names.get(effectiveDefault) : null,
  });
  const ownersText = (ids) => (ids || []).map((id) => names.get(id) || id).join(', ') || null;
  const changes = {};
  const diff = (key, label, from, to) => { if (String(from ?? '') !== String(to ?? '')) changes[key] = { label, from: from ?? null, to: to ?? null }; };
  diff('name', 'שם', current?.name, saved.name);
  diff('sf_owner_ids', 'משתמשי סיילספורס', ownersText(current?.sf_owner_ids), ownersText(saved.sf_owner_ids));
  diff('default_owner', 'בעלים לבקשות חדשות', current?.default_owner_name, saved.default_owner_name);
  diff('sort', 'סדר', current?.sort, saved.sort);
  if (Object.keys(changes).length) {
    await audit({ email: req.user.email, action: current ? 'group_update' : 'group_create', target: saved.name, group_name: saved.name, changes });
  }
  res.json({ group: saved });
}

api.post('/admin/groups', requireAdmin, wrap(async (req, res) => writeGroup(req, res, null)));

api.patch('/admin/groups/:id', requireAdmin, wrap(async (req, res) => {
  const current = (await listGroups()).find((g) => g.id === parseInt(req.params.id, 10));
  if (!current) return res.status(404).json({ error: 'הקבוצה לא נמצאה' });
  return writeGroup(req, res, current);
}));

// ---- admin: users ----

api.get('/admin/users', requireAdmin, wrap(async (req, res) => {
  res.json({ users: await listUsers(), envAdmins: [...adminEmails], roles: ROLES.map((r) => ({ value: r, label: ROLE_LABELS[r] })) });
}));

const userDiff = (before, after, groups) => {
  const gname = (id) => groups.find((g) => g.id === id)?.name ?? null;
  const changes = {};
  const diff = (key, label, from, to) => { if ((from ?? null) !== (to ?? null)) changes[key] = { label, from: from ?? null, to: to ?? null }; };
  diff('name', 'שם', before?.name, after.name);
  diff('role', 'תפקיד', ROLE_LABELS[before?.role], ROLE_LABELS[after.role]);
  diff('group', 'קבוצה', gname(before?.group_id), gname(after.group_id));
  diff('sf_contact_id', 'איש קשר בסיילספורס', before?.sf_contact_id, after.sf_contact_id);
  diff('sf_user', 'משתמש סיילספורס (בעלים של בקשות חדשות)', before?.sf_user_name, after.sf_user_name);
  return changes;
};

// Saves users and links clinic users to a Salesforce Contact (found by email or created) if not linked
// yet. Staff users are mapped to their own Salesforce user instead and get no Contact.
async function saveUsers(actor, people, groups) {
  const current = new Map((await listUsers()).map((u) => [u.email, u]));
  const groupOf = (p) => groups.find((g) => g.id === (p.group_id ?? current.get(p.email)?.group_id));
  const needContact = people.filter((p) => groupOf(p)?.kind === 'clinic' && !isId(p.sf_contact_id ?? current.get(p.email)?.sf_contact_id));
  let contacts = new Map();
  if (needContact.length) {
    try {
      contacts = await ensureContacts(needContact.map((p) => ({
        email: p.email,
        name: p.name ?? current.get(p.email)?.name,
        type: (p.role ?? current.get(p.email)?.role) === 'student' ? 'סטודנט/ת' : 'אחר',
        ownerId: groupOf(p).sf_owner_ids?.[0],
      })));
    } catch (e) {
      const error = sfMessage(e);
      contacts = new Map(needContact.map((p) => [p.email, { error }]));
    }
  }
  const results = [];
  for (const p of people) {
    const before = current.get(p.email) || null;
    const c = contacts.get(p.email);
    const row = {
      email: p.email,
      name: p.name ?? before?.name ?? null,
      role: p.role ?? before?.role,
      group_id: p.group_id ?? before?.group_id ?? null,
      sf_contact_id: c?.id || before?.sf_contact_id || null,
      contact_error: groupOf(p)?.kind === 'clinic' ? c?.error || (c?.id || before?.sf_contact_id ? null : before?.contact_error) || null : null,
      sf_user_id: p.sf_user_id !== undefined ? p.sf_user_id : before?.sf_user_id ?? null,
      sf_user_name: p.sf_user_id !== undefined ? p.sf_user_name : before?.sf_user_name ?? null,
      created_by: before?.created_by || actor,
    };
    await upsertUser(row);
    results.push({ before, after: row, changes: userDiff(before, row, groups), contact: c || null });
  }
  return results;
}

api.post('/admin/users', requireAdmin, wrap(async (req, res) => {
  const groups = await listGroups();
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!isEmail(email)) throw bad('כתובת מייל לא תקינה');
  const before = await findUser(email);
  const role = req.body?.role ?? before?.role;
  if (!ROLES.includes(role)) throw bad('יש לבחור תפקיד');
  const groupId = parseInt(req.body?.groupId, 10);
  if (!groups.some((g) => g.id === groupId)) throw bad('יש לבחור קבוצה');
  const name = req.body?.name === undefined ? before?.name : String(req.body.name).replace(/\s+/g, ' ').trim().slice(0, 100) || null;
  const group = groups.find((g) => g.id === groupId);
  const person = { email, name, role, group_id: groupId };
  // Staff users are mapped to their own Salesforce user; clinic users create under the clinic's.
  if (group.kind !== 'staff') {
    if (before?.sf_user_id) Object.assign(person, { sf_user_id: null, sf_user_name: null });
  } else if (req.body?.sfUserId !== undefined) {
    const id = req.body.sfUserId || null;
    if (id) {
      if (!isId(id)) throw bad('משתמש סיילספורס לא תקין');
      if (groups.some((g) => g.kind === 'clinic' && (g.sf_owner_ids || []).includes(id))) throw bad('זה משתמש הסיילספורס של קליניקה; לעובד/ת התנועה יש לבחור את המשתמש האישי שלו/ה');
      const r = await query(`SELECT Id, Name FROM User WHERE Id = '${id}' AND IsActive = true AND UserType = 'Standard'`);
      if (!r.records[0]) throw bad('משתמש הסיילספורס לא נמצא או אינו פעיל');
      Object.assign(person, { sf_user_id: id, sf_user_name: r.records[0].Name });
    } else Object.assign(person, { sf_user_id: null, sf_user_name: null });
  }
  const [r] = await saveUsers(req.user.email, [person], groups);
  if (Object.keys(r.changes).length) {
    await audit({ email: req.user.email, action: before ? 'user_update' : 'user_create', target: email, group_name: groups.find((g) => g.id === groupId)?.name, changes: r.changes });
  }
  res.json({ ok: true, user: r.after, contactError: r.after.contact_error });
}));

// Retries finding / creating the Contact for a user whose first attempt failed.
api.post('/admin/users/:email/contact', requireAdmin, wrap(async (req, res) => {
  const user = await findUser(String(req.params.email).toLowerCase());
  if (!user) return res.status(404).json({ error: 'המשתמש לא נמצא' });
  const [r] = await saveUsers(req.user.email, [{ email: user.email }], await listGroups());
  if (Object.keys(r.changes).length) await audit({ email: req.user.email, action: 'user_update', target: user.email, changes: r.changes });
  res.json({ ok: !r.after.contact_error, user: r.after, contactError: r.after.contact_error });
}));

api.delete('/admin/users/:email', requireAdmin, wrap(async (req, res) => {
  const email = String(req.params.email).toLowerCase();
  const before = await findUser(email);
  if (!before) return res.status(404).json({ error: 'המשתמש לא נמצא' });
  await deleteUser(email);
  const group = (await listGroups()).find((g) => g.id === before.group_id);
  await audit({ email: req.user.email, action: 'user_delete', target: email, group_name: group?.name, changes: { email, name: before.name, role: ROLE_LABELS[before.role] } });
  res.json({ ok: true });
}));

// ---- admin: CSV import ----

// `team` (a manager's import): group and role are fixed to the manager's group and students, and
// existing users of another group or role are left alone ('blocked'), since only admins move them.
async function importPlan(req, team = null) {
  const groups = await listGroups();
  const group = groups.find((g) => g.id === (team ? team.id : parseInt(req.body?.groupId, 10)));
  if (!group) throw bad('יש לבחור קבוצה');
  const role = team ? 'student' : ['student', 'employee'].includes(req.body?.role) ? req.body.role : 'student';
  const { rows, header } = parsePeople(req.body?.text);
  if (!rows.length) throw bad('הקובץ ריק');
  if (rows.length > 2000) throw bad('אפשר לייבא עד 2,000 שורות בכל פעם');
  const current = new Map((await listUsers()).map((u) => [u.email, u]));
  const gname = (id) => groups.find((g) => g.id === id)?.name || '—';
  for (const r of rows) {
    if (r.error) { r.status = 'invalid'; continue; }
    const u = current.get(r.email);
    if (!u) { r.status = 'new'; continue; }
    if (team && (u.group_id !== group.id || u.role !== 'student' || adminEmails.has(u.email))) {
      r.status = 'blocked';
      r.note = u.group_id !== group.id ? `רשום/ה ב${gname(u.group_id)}; רק אדמין יכול להעביר` : `רשום/ה כ${ROLE_LABELS[u.role]}; רק אדמין יכול לשנות`;
      continue;
    }
    const notes = [];
    if (u.group_id !== group.id) notes.push(`מעבר מ${gname(u.group_id)}`);
    if (u.name !== r.name) notes.push(`שם: ${u.name || '—'} ← ${r.name}`);
    r.status = notes.length ? 'update' : 'same';
    r.note = notes.join(' · ') || 'קיים, ללא שינוי';
    r.role = ROLE_LABELS[u.role];
  }
  return { groups, group, role, rows, header };
}

async function importPreview(req, res, team = null) {
  const { group, role, rows, header } = await importPlan(req, team);
  const count = (s) => rows.filter((r) => r.status === s).length;
  res.json({ group: groupInfo(group), role, header, rows, counts: { new: count('new'), update: count('update'), same: count('same'), invalid: count('invalid'), blocked: count('blocked') } });
}

async function importRun(req, res, team = null) {
  const { groups, group, role, rows } = await importPlan(req, team);
  const todo = rows.filter((r) => r.status === 'new' || r.status === 'update');
  const results = await saveUsers(req.user.email, todo.map((r) => ({
    email: r.email, name: r.name, group_id: group.id, ...(r.status === 'new' ? { role } : {}),
    ...(group.kind !== 'staff' ? { sf_user_id: null, sf_user_name: null } : {}),
  })), groups);
  const contactErrors = results.filter((r) => r.after.contact_error).map((r) => ({ email: r.after.email, error: r.after.contact_error }));
  const summary = {
    added: results.filter((r) => !r.before).map((r) => r.after.email),
    updated: results.filter((r) => r.before).map((r) => r.after.email),
    invalid: rows.filter((r) => r.status === 'invalid').map((r) => ({ line: r.line, email: r.email, error: r.error })),
    contactErrors,
    role: ROLE_LABELS[role],
  };
  await audit({ email: req.user.email, action: 'import', target: `${summary.added.length + summary.updated.length} משתמשים`, group_name: group.name, changes: summary });
  res.json({ ok: true, added: summary.added.length, updated: summary.updated.length, invalid: summary.invalid.length, contactErrors });
}

api.post('/admin/import/preview', requireAdmin, wrap((req, res) => importPreview(req, res)));
api.post('/admin/import', requireAdmin, wrap((req, res) => importRun(req, res)));

// ---- team: a manager's students (own group only; admins pick the group) ----

// The group this request may manage students in, or answers 400/403 and returns null.
async function teamGroup(req, res) {
  const groups = await listGroups();
  const asked = parseInt(req.query.groupId ?? req.body?.groupId, 10);
  if (req.user.role === 'admin') {
    const g = groups.find((x) => x.id === asked);
    if (!g) { res.status(400).json({ error: 'יש לבחור קבוצה' }); return null; }
    return g;
  }
  const own = groups.find((x) => x.id === req.user.groupId);
  if (!own) { res.status(400).json({ error: 'לא הוגדרה לך קבוצה; פנו לאדמין' }); return null; }
  if (Number.isFinite(asked) && asked !== own.id) {
    res.locals.denyReason = 'other_group';
    res.status(403).json({ error: 'אפשר לנהל רק את הסטודנטים של הקבוצה שלך' });
    return null;
  }
  return own;
}

// A student of this group that a manager may change, else answers and returns null.
async function teamStudent(req, res, group) {
  const u = await findUser(String(req.params.email || '').toLowerCase());
  if (!u) { res.status(404).json({ error: 'המשתמש לא נמצא' }); return null; }
  if (u.group_id !== group.id || u.role !== 'student' || adminEmails.has(u.email)) {
    res.locals.denyReason = 'other_group';
    res.status(403).json({ error: 'אפשר לשנות רק סטודנטים של הקבוצה שלך' });
    return null;
  }
  return u;
}

api.get('/team/students', requireManager, wrap(async (req, res) => {
  const group = await teamGroup(req, res);
  if (!group) return;
  const students = (await listUsers()).filter((u) => u.group_id === group.id && u.role === 'student')
    .map(({ email, name, sf_contact_id, contact_error, created_at }) => ({ email, name, linked: !!sf_contact_id, contact_error, created_at }));
  res.json({ group: groupInfo(group), students });
}));

api.post('/team/students', requireManager, wrap(async (req, res) => {
  const group = await teamGroup(req, res);
  if (!group) return;
  const email = String(req.body?.email || '').trim().toLowerCase();
  if (!isEmail(email)) throw bad('כתובת מייל לא תקינה');
  const name = String(req.body?.name || '').replace(/\s+/g, ' ').trim().slice(0, 100) || null;
  const before = await findUser(email);
  if (before && (before.group_id !== group.id || before.role !== 'student' || adminEmails.has(email))) {
    res.locals.denyReason = 'other_group';
    return res.status(403).json({ error: 'הכתובת כבר רשומה בקבוצה אחרת או בתפקיד אחר; רק אדמין יכול לשנות אותה' });
  }
  const groups = await listGroups();
  const [r] = await saveUsers(req.user.email, [{ email, name: name ?? before?.name ?? null, role: 'student', group_id: group.id, sf_user_id: null, sf_user_name: null }], groups);
  if (Object.keys(r.changes).length) {
    await audit({ email: req.user.email, action: before ? 'user_update' : 'user_create', target: email, group_name: group.name, changes: r.changes });
  }
  res.json({ ok: true, contactError: r.after.contact_error });
}));

api.delete('/team/students/:email', requireManager, wrap(async (req, res) => {
  const group = await teamGroup(req, res);
  if (!group) return;
  const u = await teamStudent(req, res, group);
  if (!u) return;
  await deleteUser(u.email);
  await audit({ email: req.user.email, action: 'user_delete', target: u.email, group_name: group.name, changes: { email: u.email, name: u.name, role: ROLE_LABELS[u.role] } });
  res.json({ ok: true });
}));

api.post('/team/import/preview', requireManager, wrap(async (req, res) => {
  const group = await teamGroup(req, res);
  if (group) await importPreview(req, res, group);
}));

api.post('/team/import', requireManager, wrap(async (req, res) => {
  const group = await teamGroup(req, res);
  if (group) await importRun(req, res, group);
}));

// ---- admin: log ----

api.get('/admin/audit', requireAdmin, wrap(async (req, res) => {
  const date = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : null);
  const page = Math.max(0, parseInt(req.query.page, 10) || 0);
  const result = await searchAudit({
    email: String(req.query.email || '').trim().toLowerCase() || null,
    caseNumber: /^\d{1,12}$/.test(req.query.case || '') ? req.query.case : null,
    action: String(req.query.action || '').slice(0, 40) || null,
    from: date(req.query.from),
    to: date(req.query.to),
    page,
    pageSize: 50,
  });
  res.json({ ...result, page, pageSize: 50 });
}));

// ---- admin: access log (who signed in, when, and what they opened or did) ----

const ACCESS_KINDS = ['session', 'read', 'write', 'denied', 'error'];

function accessFilters(q) {
  const date = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : null);
  return {
    email: String(q.email || '').trim().toLowerCase() || null,
    kind: ACCESS_KINDS.includes(q.kind) ? q.kind : null,
    caseNumber: /^\d{1,12}$/.test(q.case || '') ? q.case : null,
    from: date(q.from),
    to: date(q.to),
    denied: q.denied === '1',
  };
}

// One row per person: portal users (even if never seen) plus anyone who appears in the log,
// such as Google accounts that were refused.
api.get('/admin/access/summary', requireAdmin, wrap(async (req, res) => {
  const f = accessFilters(req.query);
  const [stats, users, groups] = await Promise.all([accessSummary(f), listUsers(), listGroups()]);
  const byEmail = new Map(stats.map((s) => [s.email, s]));
  const known = new Map(users.map((u) => [u.email, u]));
  for (const e of adminEmails) if (!known.has(e)) known.set(e, { email: e, role: 'admin' });
  const rows = [...new Set([...known.keys(), ...byEmail.keys()])].filter(Boolean).map((email) => {
    const u = known.get(email);
    const s = byEmail.get(email) || {};
    return {
      email, name: u?.name || null,
      role: adminEmails.has(email) ? ROLE_LABELS.admin : u ? ROLE_LABELS[u.role] : null,
      group: groups.find((g) => g.id === u?.group_id)?.name || null,
      portalUser: !!u,
      last_seen: s.last_seen || null, sessions: s.sessions || 0, actions: s.actions || 0, denied: s.denied || 0,
    };
  });
  rows.sort((a, b) => (+new Date(b.last_seen || 0)) - (+new Date(a.last_seen || 0)) || a.email.localeCompare(b.email));
  res.json({ users: rows, retentionDays: RETENTION_DAYS });
}));

api.get('/admin/access', requireAdmin, wrap(async (req, res) => {
  const page = Math.max(0, parseInt(req.query.page, 10) || 0);
  const result = await searchAccess(accessFilters(req.query), { page, pageSize: 50 });
  res.json({ ...result, page, pageSize: 50 });
}));

// CSV of the filtered timeline (UTF-8 with BOM so Excel shows Hebrew), at most 50,000 rows.
const csvCell = (v) => {
  let s = v === null || v === undefined ? '' : v instanceof Date ? v.toISOString() : String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // keep spreadsheet formulas from running
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

api.get('/admin/access.csv', requireAdmin, wrap(async (req, res) => {
  const { entries } = await searchAccess(accessFilters(req.query), { page: 0, pageSize: 50000 });
  const cols = ['at', 'email', 'kind', 'action', 'method', 'route', 'status', 'reason', 'case_number', 'case_id', 'target', 'ip', 'user_agent', 'session_id'];
  const lines = [cols.join(','), ...entries.map((e) => cols.map((c) => csvCell(e[c])).join(','))];
  res.set({
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="access-log-${new Date().toISOString().slice(0, 10)}.csv"`,
    'Cache-Control': 'no-store',
  });
  res.send(`\uFEFF${lines.join('\r\n')}\r\n`);
}));
