'use strict';
const path = require('path');
const fs = require('fs');
const express = require('express');

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
// مسار سري للوحة التحكم (مثال: ADMIN_PATH=panel-x7k29qd) — بدونه تبقى اللوحة معطّلة تمامًا
const ADMIN_PATH = (process.env.ADMIN_PATH || '').replace(/^\/+|\/+$/g, '');
const ADMIN_PATH_OK = /^[A-Za-z0-9_-]{8,64}$/.test(ADMIN_PATH);
if (ADMIN_PATH && !ADMIN_PATH_OK) console.warn('ADMIN_PATH غير صالح (8-64 حرفًا: حروف وأرقام و - _ فقط). اللوحة معطّلة.');

/* ---------- التخزين: PostgreSQL على Render، وملف JSON محليًا ---------- */
let store;

if (DATABASE_URL) {
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: DATABASE_URL,
    ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : false,
  });
  // تطبيق قرار المسؤول على أرقام مكررة داخل معاملة قائمة
  async function pgResolveDups(client, importId, ids, action) {
    if (!ids.length) return { updated: 0, ignored: 0 };
    if (action === 'update') {
      // التقط القيم الحالية قبل الاستبدال ليتمكن التراجع من إعادتها
      await client.query(
        `UPDATE import_dups d SET old_name = c.name, old_role = c.role FROM contacts c
         WHERE d.id = ANY($1::int[]) AND d.import_id = $2 AND d.action = 'pending' AND c.id = d.contact_id`,
        [ids, importId]
      );
      const u = await client.query(
        `UPDATE contacts c SET name = d.new_name, role = CASE WHEN d.new_role <> '' THEN d.new_role ELSE c.role END
         FROM import_dups d
         WHERE d.id = ANY($1::int[]) AND d.import_id = $2 AND d.action = 'pending' AND d.contact_id = c.id
         RETURNING d.id`,
        [ids, importId]
      );
      const done = u.rows.map((x) => x.id);
      if (done.length) await client.query("UPDATE import_dups SET action = 'updated' WHERE id = ANY($1::int[])", [done]);
      const ig = await client.query("UPDATE import_dups SET action = 'ignored' WHERE id = ANY($1::int[]) AND import_id = $2 AND action = 'pending'", [ids, importId]);
      return { updated: done.length, ignored: ig.rowCount };
    }
    const ig = await client.query("UPDATE import_dups SET action = 'ignored' WHERE id = ANY($1::int[]) AND import_id = $2 AND action = 'pending'", [ids, importId]);
    return { updated: 0, ignored: ig.rowCount };
  }
  store = {
    async init() {
      await pool.query(`CREATE TABLE IF NOT EXISTS contacts (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT NOT NULL,
        phone TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await pool.query('ALTER TABLE contacts ADD COLUMN IF NOT EXISTS hidden BOOLEAN NOT NULL DEFAULT FALSE');
      // كل عملية استيراد تُسجَّل كدفعة مستقلة (pending → approved / rejected / reverted)
      await pool.query(`CREATE TABLE IF NOT EXISTS imports (
        id SERIAL PRIMARY KEY,
        source TEXT NOT NULL DEFAULT 'public',
        file_name TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        added INTEGER NOT NULL DEFAULT 0,
        duplicates INTEGER NOT NULL DEFAULT 0,
        invalid INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        decided_at TIMESTAMPTZ
      )`);
      await pool.query('ALTER TABLE contacts ADD COLUMN IF NOT EXISTS import_id INTEGER');
      await pool.query('CREATE INDEX IF NOT EXISTS contacts_import_id_idx ON contacts (import_id)');
      // أرقام مكررة صادفها الاستيراد: بانتظار قرار المسؤول (pending) أو updated / ignored
      await pool.query(`CREATE TABLE IF NOT EXISTS import_dups (
        id SERIAL PRIMARY KEY,
        import_id INTEGER NOT NULL,
        contact_id INTEGER,
        phone TEXT NOT NULL,
        new_name TEXT NOT NULL,
        new_role TEXT NOT NULL DEFAULT '',
        old_name TEXT NOT NULL DEFAULT '',
        old_role TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL DEFAULT 'pending'
      )`);
      await pool.query('CREATE INDEX IF NOT EXISTS import_dups_import_id_idx ON import_dups (import_id)');
      // نسخ احتياطية لقطات من الأسماء (آخر 20 نسخة)
      await pool.query(`CREATE TABLE IF NOT EXISTS backups (
        id SERIAL PRIMARY KEY,
        kind TEXT NOT NULL DEFAULT 'auto',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        count INTEGER NOT NULL DEFAULT 0,
        data JSONB NOT NULL
      )`);
    },
    // الزوار يرون فقط: غير المخفي، وإما بلا دفعة استيراد (قديم/يدوي) أو من دفعة موافَق عليها
    async list(all = false) {
      const r = await pool.query(
        all
          ? `SELECT c.id, c.name, c.role, c.phone, c.hidden, c.import_id, (i.status = 'pending') AS pending
             FROM contacts c LEFT JOIN imports i ON i.id = c.import_id
             ORDER BY c.id DESC LIMIT 10000`
          : `SELECT c.id, c.name, c.role, c.phone
             FROM contacts c LEFT JOIN imports i ON i.id = c.import_id
             WHERE c.hidden = FALSE AND (c.import_id IS NULL OR i.status = 'approved')
             ORDER BY c.id DESC LIMIT 10000`
      );
      return all ? r.rows.map((x) => ({ ...x, pending: !!x.pending })) : r.rows;
    },
    // dups: [{ contactId, phone, newName, newRole, oldName, oldRole }]؛ applyUpdates يطبّق التحديث فورًا
    async addImport(meta, list, dups = [], applyUpdates = false) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const ir = await client.query(
          `INSERT INTO imports (source, file_name, status, added, duplicates, invalid, decided_at)
           VALUES ($1,$2,$3,$4,$5,$6, CASE WHEN $3 = 'pending' THEN NULL ELSE NOW() END) RETURNING *`,
          [meta.source, meta.fileName, meta.status, list.length, meta.duplicates, meta.invalid]
        );
        const importId = ir.rows[0].id;
        if (list.length) {
          await client.query(
            'INSERT INTO contacts (name, role, phone, import_id) SELECT t.n, t.r, t.p, $4::int FROM unnest($1::text[], $2::text[], $3::text[]) AS t(n, r, p)',
            [list.map((c) => c.name), list.map((c) => c.role), list.map((c) => c.phone), importId]
          );
        }
        if (dups.length) {
          const ins = await client.query(
            `INSERT INTO import_dups (import_id, contact_id, phone, new_name, new_role, old_name, old_role, action)
             SELECT $1::int, t.cid, t.ph, t.nn, t.nr, t.onm, t.orl, 'pending'
             FROM unnest($2::int[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[]) AS t(cid, ph, nn, nr, onm, orl)
             RETURNING id`,
            [importId, dups.map((d) => d.contactId), dups.map((d) => d.phone), dups.map((d) => d.newName), dups.map((d) => d.newRole), dups.map((d) => d.oldName), dups.map((d) => d.oldRole)]
          );
          if (applyUpdates) await pgResolveDups(client, importId, ins.rows.map((x) => x.id), 'update');
        }
        await client.query('COMMIT');
        return ir.rows[0];
      } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
      finally { client.release(); }
    },
    async listImports() {
      const r = await pool.query(
        `SELECT i.id, i.source, i.file_name, i.status, i.added, i.duplicates, i.invalid, i.created_at, i.decided_at,
                (SELECT COUNT(*)::int FROM contacts c WHERE c.import_id = i.id) AS remaining,
                (SELECT COUNT(*)::int FROM import_dups d WHERE d.import_id = i.id AND d.action = 'pending') AS conflicts,
                (SELECT COUNT(*)::int FROM import_dups d WHERE d.import_id = i.id AND d.action = 'updated') AS updated
         FROM imports i ORDER BY i.id DESC LIMIT 200`
      );
      return r.rows;
    },
    async listDups(importId) {
      const r = await pool.query(
        `SELECT d.id, d.phone, d.new_name, d.new_role, d.old_name, d.old_role, d.action, c.name AS cur_name, c.role AS cur_role
         FROM import_dups d LEFT JOIN contacts c ON c.id = d.contact_id
         WHERE d.import_id = $1 ORDER BY d.id LIMIT 2000`,
        [importId]
      );
      return r.rows;
    },
    // قرار المسؤول: action = 'update' (استبدال الاسم/المنصب بالجديد) أو 'ignore'
    async resolveDups(importId, ids, action) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const s = await client.query('SELECT status FROM imports WHERE id = $1 FOR UPDATE', [importId]);
        if (!s.rowCount || !['pending', 'approved'].includes(s.rows[0].status)) { await client.query('ROLLBACK'); return null; }
        const r = await pgResolveDups(client, importId, ids, action);
        // استيراد معلّق لا يحوي أسماء ولا مكررات معلّقة: يُغلق كمعتمد
        await client.query(
          `UPDATE imports SET status = 'approved', decided_at = NOW()
           WHERE id = $1 AND status = 'pending'
             AND NOT EXISTS (SELECT 1 FROM contacts WHERE import_id = $1)
             AND NOT EXISTS (SELECT 1 FROM import_dups WHERE import_id = $1 AND action = 'pending')`,
          [importId]
        );
        await client.query('COMMIT');
        return r;
      } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
      finally { client.release(); }
    },
    async createBackup(kind) {
      const r = await pool.query(
        `SELECT c.name, c.role, c.phone, c.hidden FROM contacts c LEFT JOIN imports i ON i.id = c.import_id
         WHERE c.import_id IS NULL OR i.status = 'approved' ORDER BY c.id`
      );
      if (!r.rows.length && kind === 'auto') return null;   // لا نسخة تلقائية فارغة (لا تُزاحم النسخ السليمة)
      const ins = await pool.query(
        'INSERT INTO backups (kind, count, data) VALUES ($1, $2, $3::jsonb) RETURNING id, kind, created_at, count',
        [kind, r.rows.length, JSON.stringify(r.rows)]
      );
      await pool.query('DELETE FROM backups WHERE id NOT IN (SELECT id FROM backups ORDER BY id DESC LIMIT 20)');
      return ins.rows[0];
    },
    async listBackups() {
      return (await pool.query('SELECT id, kind, created_at, count FROM backups ORDER BY id DESC LIMIT 50')).rows;
    },
    async getBackup(id) {
      const r = await pool.query('SELECT id, kind, created_at, count, data FROM backups WHERE id = $1', [id]);
      return r.rows[0] || null;
    },
    async lastBackupAt() {
      const r = await pool.query('SELECT MAX(created_at) AS t FROM backups');
      return r.rows[0].t;
    },
    async importContacts(id) {
      const r = await pool.query('SELECT id, name, role, phone FROM contacts WHERE import_id = $1 ORDER BY id LIMIT 2000', [id]);
      return r.rows;
    },
    async getImport(id) {
      const r = await pool.query('SELECT id, status FROM imports WHERE id = $1', [id]);
      return r.rows[0] || null;
    },
    // حذف أسماء محددة من دفعة (معلّقة أو معتمدة). إذا فرغت الدفعة تُغلق (rejected / reverted)
    async deleteImportContacts(id, ids) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const s = await client.query('SELECT status FROM imports WHERE id = $1 FOR UPDATE', [id]);
        if (!s.rowCount || !['pending', 'approved'].includes(s.rows[0].status)) { await client.query('ROLLBACK'); return null; }
        const d = await client.query('DELETE FROM contacts WHERE import_id = $1 AND id = ANY($2::int[])', [id, ids]);
        const left = (await client.query('SELECT COUNT(*)::int AS n FROM contacts WHERE import_id = $1', [id])).rows[0].n;
        const dupsLeft = (await client.query("SELECT COUNT(*)::int AS n FROM import_dups WHERE import_id = $1 AND action IN ('pending','updated')", [id])).rows[0].n;
        if (left === 0 && dupsLeft === 0) {
          await client.query("UPDATE imports SET status = CASE status WHEN 'pending' THEN 'rejected' ELSE 'reverted' END, decided_at = NOW() WHERE id = $1", [id]);
        }
        await client.query('COMMIT');
        return { removed: d.rowCount, remaining: left };
      } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
      finally { client.release(); }
    },
    // موافقة على جزء من دفعة معلّقة: تنتقل الأسماء المحددة إلى دفعة جديدة معتمدة وتبقى البقية معلّقة
    async approvePart(id, ids) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const s = await client.query('SELECT * FROM imports WHERE id = $1 FOR UPDATE', [id]);
        if (!s.rowCount || s.rows[0].status !== 'pending') { await client.query('ROLLBACK'); return null; }
        const pick = (await client.query('SELECT id FROM contacts WHERE import_id = $1 AND id = ANY($2::int[])', [id, ids])).rows.map((x) => x.id);
        if (!pick.length) { await client.query('ROLLBACK'); return { moved: 0, remaining: 0 }; }
        const total = (await client.query('SELECT COUNT(*)::int AS n FROM contacts WHERE import_id = $1', [id])).rows[0].n;
        if (pick.length === total) {
          await client.query("UPDATE imports SET status='approved', decided_at=NOW() WHERE id=$1", [id]);
          await client.query('COMMIT');
          return { moved: pick.length, remaining: 0, whole: true };
        }
        const o = s.rows[0];
        const ni = await client.query(
          "INSERT INTO imports (source, file_name, status, added, decided_at) VALUES ($1,$2,'approved',$3,NOW()) RETURNING id",
          [o.source, (o.file_name ? o.file_name + ' ' : '') + '(جزء معتمد)', pick.length]
        );
        await client.query('UPDATE contacts SET import_id = $1 WHERE id = ANY($2::int[])', [ni.rows[0].id, pick]);
        await client.query('UPDATE imports SET added = GREATEST(added - $2, 0) WHERE id = $1', [id, pick.length]);
        await client.query('COMMIT');
        return { moved: pick.length, remaining: total - pick.length, newId: ni.rows[0].id };
      } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
      finally { client.release(); }
    },
    // انتقال حالة الدفعة؛ يُرجع null إذا لم تكن بالحالة المطلوبة (حماية من النقر المزدوج)
    async approveImport(id) {
      const r = await pool.query("UPDATE imports SET status='approved', decided_at=NOW() WHERE id=$1 AND status='pending' RETURNING id", [id]);
      return r.rowCount > 0;
    },
    async approveAllImports() {
      const r = await pool.query("UPDATE imports SET status='approved', decided_at=NOW() WHERE status='pending'");
      return r.rowCount;
    },
    // حذف أسماء الدفعة وتغيير حالتها (rejected عند رفض طلب معلّق، reverted عند التراجع عن دفعة معتمدة)
    async undoImport(id, from, to) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const u = await client.query('UPDATE imports SET status=$3, decided_at=NOW() WHERE id=$1 AND status=$2 RETURNING id', [id, from, to]);
        if (!u.rowCount) { await client.query('ROLLBACK'); return null; }
        // أعد الأسماء/المناصب التي حدّثها هذا الاستيراد إلى قيمها القديمة
        await client.query("UPDATE contacts c SET name = d.old_name, role = d.old_role FROM import_dups d WHERE d.import_id = $1 AND d.action = 'updated' AND d.contact_id = c.id", [id]);
        await client.query('DELETE FROM import_dups WHERE import_id = $1', [id]);
        const d = await client.query('DELETE FROM contacts WHERE import_id = $1', [id]);
        await client.query('COMMIT');
        return d.rowCount;
      } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
      finally { client.release(); }
    },
    async setHidden(id, hidden) {
      const r = await pool.query('UPDATE contacts SET hidden = $1 WHERE id = $2', [!!hidden, id]);
      return r.rowCount > 0;
    },
    async add(c) {
      const r = await pool.query(
        'INSERT INTO contacts (name, role, phone) VALUES ($1,$2,$3) RETURNING id, name, role, phone, hidden',
        [c.name, c.role, c.phone]
      );
      return r.rows[0];
    },
    async update(id, c) {
      const r = await pool.query(
        'UPDATE contacts SET name=$1, role=$2, phone=$3 WHERE id=$4 RETURNING id, name, role, phone, hidden',
        [c.name, c.role, c.phone, id]
      );
      return r.rows[0] || null;
    },
    async remove(id) {
      const r = await pool.query('DELETE FROM contacts WHERE id = $1', [id]);
      return r.rowCount > 0;
    },
  };
} else {
  const dir = path.join(__dirname, 'data');
  const file = path.join(dir, 'contacts.json');
  const impFile = path.join(dir, 'imports.json');
  const dupFile = path.join(dir, 'dups.json');
  const bakFile = path.join(dir, 'backups.json');
  let rows = [];
  let imports = [];
  let dupRows = [];
  let backups = [];
  let nextId = 1;
  let nextImportId = 1;
  let nextDupId = 1;
  let nextBackupId = 1;
  const save = () => fs.writeFileSync(file, JSON.stringify(rows, null, 2));
  const saveImports = () => fs.writeFileSync(impFile, JSON.stringify(imports, null, 2));
  const saveDups = () => fs.writeFileSync(dupFile, JSON.stringify(dupRows, null, 2));
  const saveBackups = () => fs.writeFileSync(bakFile, JSON.stringify(backups));
  const impStatus = (id) => { const i = imports.find((x) => x.id === id); return i ? i.status : null; };
  // تطبيق قرار المسؤول على أرقام مكررة (action: 'update' | 'ignore')
  const fsResolveDups = (importId, ids, action) => {
    const set = new Set(ids);
    let updated = 0, ignored = 0;
    dupRows.forEach((d) => {
      if (d.import_id !== importId || !set.has(d.id) || d.action !== 'pending') return;
      const c = action === 'update' ? rows.find((x) => x.id === d.contact_id) : null;
      if (c) {
        d.old_name = c.name; d.old_role = c.role;
        c.name = d.new_name; if (d.new_role) c.role = d.new_role;
        d.action = 'updated'; updated++;
      } else { d.action = 'ignored'; ignored++; }
    });
    return { updated, ignored };
  };
  store = {
    async init() {
      fs.mkdirSync(dir, { recursive: true });
      if (fs.existsSync(file)) rows = JSON.parse(fs.readFileSync(file, 'utf8') || '[]');
      if (fs.existsSync(impFile)) imports = JSON.parse(fs.readFileSync(impFile, 'utf8') || '[]');
      if (fs.existsSync(dupFile)) dupRows = JSON.parse(fs.readFileSync(dupFile, 'utf8') || '[]');
      if (fs.existsSync(bakFile)) backups = JSON.parse(fs.readFileSync(bakFile, 'utf8') || '[]');
      nextId = rows.reduce((m, r) => Math.max(m, r.id), 0) + 1;
      nextImportId = imports.reduce((m, r) => Math.max(m, r.id), 0) + 1;
      nextDupId = dupRows.reduce((m, r) => Math.max(m, r.id), 0) + 1;
      nextBackupId = backups.reduce((m, r) => Math.max(m, r.id), 0) + 1;
      console.log('تنبيه: DATABASE_URL غير موجود، يتم الحفظ في data/contacts.json (للتجربة المحلية فقط)');
    },
    async list(all = false) {
      const out = rows.slice().reverse();
      if (all) return out.map((r) => ({ ...r, hidden: !!r.hidden, pending: r.import_id != null && impStatus(r.import_id) === 'pending' }));
      return out
        .filter((r) => !r.hidden && (r.import_id == null || impStatus(r.import_id) === 'approved'))
        .map(({ hidden, import_id, ...x }) => x);
    },
    async addImport(meta, list, dups = [], applyUpdates = false) {
      const imp = {
        id: nextImportId++, source: meta.source, file_name: meta.fileName, status: meta.status,
        added: list.length, duplicates: meta.duplicates, invalid: meta.invalid,
        created_at: new Date().toISOString(), decided_at: meta.status === 'pending' ? null : new Date().toISOString(),
      };
      imports.push(imp);
      list.forEach((c) => rows.push({ id: nextId++, ...c, hidden: false, import_id: imp.id }));
      const mine = dups.map((d) => ({
        id: nextDupId++, import_id: imp.id, contact_id: d.contactId, phone: d.phone, new_name: d.newName, new_role: d.newRole,
        old_name: d.oldName, old_role: d.oldRole, action: 'pending',
      }));
      dupRows.push(...mine);
      if (applyUpdates && mine.length) fsResolveDups(imp.id, mine.map((d) => d.id), 'update');
      save(); saveImports(); if (mine.length) { saveDups(); }
      return imp;
    },
    async listImports() {
      return imports.slice().reverse().slice(0, 200).map((i) => ({
        ...i,
        remaining: rows.filter((r) => r.import_id === i.id).length,
        conflicts: dupRows.filter((d) => d.import_id === i.id && d.action === 'pending').length,
        updated: dupRows.filter((d) => d.import_id === i.id && d.action === 'updated').length,
      }));
    },
    async listDups(importId) {
      return dupRows.filter((d) => d.import_id === importId).slice(0, 2000).map((d) => {
        const c = rows.find((x) => x.id === d.contact_id);
        return { id: d.id, phone: d.phone, new_name: d.new_name, new_role: d.new_role, old_name: d.old_name, old_role: d.old_role, action: d.action, cur_name: c ? c.name : null, cur_role: c ? c.role : null };
      });
    },
    async resolveDups(importId, ids, action) {
      const i = imports.find((x) => x.id === importId);
      if (!i || !['pending', 'approved'].includes(i.status)) return null;
      const r = fsResolveDups(importId, ids, action);
      // استيراد معلّق لا يحوي أسماء ولا مكررات معلّقة: يُغلق كمعتمد
      if (i.status === 'pending' && !rows.some((x) => x.import_id === importId) && !dupRows.some((d) => d.import_id === importId && d.action === 'pending')) {
        i.status = 'approved'; i.decided_at = new Date().toISOString(); saveImports();
      }
      saveDups(); save();
      return r;
    },
    async createBackup(kind) {
      const data = rows
        .filter((r) => r.import_id == null || impStatus(r.import_id) === 'approved')
        .map((r) => ({ name: r.name, role: r.role, phone: r.phone, hidden: !!r.hidden }));
      if (!data.length && kind === 'auto') return null;
      const b = { id: nextBackupId++, kind, created_at: new Date().toISOString(), count: data.length, data };
      backups.push(b);
      backups = backups.slice(-20);
      saveBackups();
      return { id: b.id, kind: b.kind, created_at: b.created_at, count: b.count };
    },
    async listBackups() { return backups.slice().reverse().map(({ id, kind, created_at, count }) => ({ id, kind, created_at, count })); },
    async getBackup(id) { return backups.find((b) => b.id === id) || null; },
    async lastBackupAt() { return backups.length ? backups[backups.length - 1].created_at : null; },
    async importContacts(id) {
      return rows.filter((r) => r.import_id === id).slice(0, 2000).map(({ id, name, role, phone }) => ({ id, name, role, phone }));
    },
    async getImport(id) { const i = imports.find((x) => x.id === id); return i ? { id: i.id, status: i.status } : null; },
    async deleteImportContacts(id, ids) {
      const i = imports.find((x) => x.id === id);
      if (!i || !['pending', 'approved'].includes(i.status)) return null;
      const set = new Set(ids);
      const before = rows.length;
      rows = rows.filter((r) => !(r.import_id === id && set.has(r.id)));
      const left = rows.filter((r) => r.import_id === id).length;
      const dupsLeft = dupRows.filter((d) => d.import_id === id && (d.action === 'pending' || d.action === 'updated')).length;
      if (left === 0 && dupsLeft === 0) { i.status = i.status === 'pending' ? 'rejected' : 'reverted'; i.decided_at = new Date().toISOString(); }
      save(); saveImports();
      return { removed: before - rows.length, remaining: left };
    },
    async approvePart(id, ids) {
      const i = imports.find((x) => x.id === id);
      if (!i || i.status !== 'pending') return null;
      const set = new Set(ids);
      const pick = rows.filter((r) => r.import_id === id && set.has(r.id));
      if (!pick.length) return { moved: 0, remaining: 0 };
      const total = rows.filter((r) => r.import_id === id).length;
      if (pick.length === total) { i.status = 'approved'; i.decided_at = new Date().toISOString(); saveImports(); return { moved: pick.length, remaining: 0, whole: true }; }
      const ni = {
        id: nextImportId++, source: i.source, file_name: (i.file_name ? i.file_name + ' ' : '') + '(جزء معتمد)', status: 'approved',
        added: pick.length, duplicates: 0, invalid: 0, created_at: new Date().toISOString(), decided_at: new Date().toISOString(),
      };
      imports.push(ni);
      pick.forEach((r) => { r.import_id = ni.id; });
      i.added = Math.max(i.added - pick.length, 0);
      save(); saveImports();
      return { moved: pick.length, remaining: total - pick.length, newId: ni.id };
    },
    async approveImport(id) {
      const i = imports.find((x) => x.id === id);
      if (!i || i.status !== 'pending') return false;
      i.status = 'approved'; i.decided_at = new Date().toISOString(); saveImports();
      return true;
    },
    async approveAllImports() {
      let n = 0;
      imports.forEach((i) => { if (i.status === 'pending') { i.status = 'approved'; i.decided_at = new Date().toISOString(); n++; } });
      if (n) saveImports();
      return n;
    },
    async undoImport(id, from, to) {
      const i = imports.find((x) => x.id === id);
      if (!i || i.status !== from) return null;
      // أعد الأسماء/المناصب التي حدّثها هذا الاستيراد إلى قيمها القديمة
      dupRows.filter((d) => d.import_id === id && d.action === 'updated').forEach((d) => {
        const c = rows.find((x) => x.id === d.contact_id);
        if (c) { c.name = d.old_name; c.role = d.old_role; }
      });
      dupRows = dupRows.filter((d) => d.import_id !== id);
      const before = rows.length;
      rows = rows.filter((r) => r.import_id !== id);
      i.status = to; i.decided_at = new Date().toISOString();
      save(); saveImports(); saveDups();
      return before - rows.length;
    },
    async setHidden(id, hidden) {
      const r = rows.find((x) => x.id === id);
      if (!r) return false;
      r.hidden = !!hidden;
      save();
      return true;
    },
    async add(c) { const r = { id: nextId++, ...c, hidden: false }; rows.push(r); save(); return r; },
    async update(id, c) {
      const r = rows.find((x) => x.id === id);
      if (!r) return null;
      Object.assign(r, c);
      save();
      return r;
    },
    async remove(id) {
      const n = rows.length;
      rows = rows.filter((r) => r.id !== id);
      save();
      return rows.length < n;
    },
  };
}

/* ---------- حماية بسيطة من الإساءة (حد للطلبات لكل IP) ---------- */
function limiter(max, windowMs) {
  const hits = new Map(); // عدّاد مستقل لكل مسار
  setInterval(() => {
    const now = Date.now();
    for (const [ip, r] of hits) if (now - r.t > windowMs) hits.delete(ip);
  }, 600000).unref();
  return (req, res, next) => {
    const now = Date.now();
    const rec = hits.get(req.ip) || { n: 0, t: now };
    if (now - rec.t > windowMs) { rec.n = 0; rec.t = now; }
    rec.n++;
    hits.set(req.ip, rec);
    if (rec.n > max) return res.status(429).json({ error: 'طلبات كثيرة، حاول لاحقًا' });
    next();
  };
}

// توحيد النص العربي للمقارنة فقط (همزات، تشكيل، مسافات)
function arNorm(s) {
  return String(s == null ? '' : s).toLowerCase()
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ').trim();
}

// توحيد رقم الهاتف إلى الصيغة الدولية: +9647501234567 (الافتراضي العراق +964)
function normalizePhone(raw) {
  let t = String(raw == null ? '' : raw)
    .replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 1632)
    .replace(/[۰-۹]/g, (d) => d.charCodeAt(0) - 1776)
    .replace(/[\s\-().]/g, '');
  if (t.startsWith('00')) t = '+' + t.slice(2);
  else if (t.startsWith('0')) t = '+964' + t.replace(/^0+/, '');
  else if (!t.startsWith('+')) t = t.startsWith('964') ? '+' + t : '+964' + t;
  return /^\+[1-9]\d{7,14}$/.test(t) ? t : '';
}

/* ---------- التطبيق ---------- */
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
const smallJson = express.json({ limit: '10kb' });
const bigJson = express.json({ limit: '2mb' });
// مسارات الاستيراد وحذف/اعتماد أسماء محددة تستقبل قوائم كبيرة فتستخدم المحلّل الكبير
const BIG_BODY = /\/import$|\/contacts\/(delete|approve)$|\/dups\/resolve$/;
app.use((req, res, next) => (BIG_BODY.test(req.path) ? next() : smallJson(req, res, next)));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

app.get('/healthz', (req, res) => res.send('ok'));

/* ---------- التزامن الفوري (Server-Sent Events) ---------- */
const sseClients = new Set();
function broadcast() {
  for (const r of sseClients) { try { r.write('event: change\ndata: 1\n\n'); } catch (e) { sseClients.delete(r); } }
}
setInterval(() => { for (const r of sseClients) { try { r.write(': ping\n\n'); } catch (e) { sseClients.delete(r); } } }, 25000).unref();
app.get('/api/events', (req, res) => {
  if (sseClients.size >= 3000) return res.status(503).end();
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

app.get('/api/contacts', async (req, res) => {
  try { res.json(await store.list()); }
  catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

app.post('/api/contacts', limiter(20, 60 * 60 * 1000), async (req, res) => {
  const clean = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
  const name = clean(req.body.name, 80);
  const role = clean(req.body.role, 80);
  if (!name || !role || !clean(req.body.phone, 30)) return res.status(400).json({ error: 'جميع الحقول مطلوبة' });
  const phone = normalizePhone(clean(req.body.phone, 30));
  if (!phone) return res.status(400).json({ error: 'رقم الهاتف غير صالح' });
  try { const c = await store.add({ name, role, phone }); broadcast(); res.status(201).json(c); }
  catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

/* ---------- لوحة التحكم (للمسؤول فقط عبر ADMIN_KEY) ---------- */
const crypto = require('crypto');
function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}
const authFails = new Map();
setInterval(() => { const now = Date.now(); for (const [ip, f] of authFails) if (now - f.t > 900000) authFails.delete(ip); }, 600000).unref();
function adminAuth(req, res, next) {
  if (!ADMIN_KEY) return res.status(503).json({ error: 'لم يتم ضبط ADMIN_KEY على الخادم' });
  const now = Date.now();
  let f = authFails.get(req.ip);
  if (f && now - f.t > 900000) f = null;
  if (f && f.n >= 10) return res.status(429).json({ error: 'محاولات كثيرة، حاول بعد 15 دقيقة' });
  if (!safeEqual(req.get('x-admin-key') || '', ADMIN_KEY)) {
    f = f || { n: 0, t: now };
    f.n++;
    authFails.set(req.ip, f);
    return res.status(403).json({ error: 'مفتاح المسؤول غير صحيح' });
  }
  next();
}
const cleanField = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
function validContact(body) {
  const name = cleanField(body.name, 80), role = cleanField(body.role, 80), rawPhone = cleanField(body.phone, 30);
  if (!name || !rawPhone) return { error: 'الاسم والرقم مطلوبان' };
  const phone = normalizePhone(rawPhone);
  if (!phone) return { error: 'رقم الهاتف غير صالح' };
  return { c: { name, role, phone } };
}
const idOf = (req) => { const n = parseInt(req.params.id, 10); return Number.isInteger(n) ? n : null; };

// لا يوجد أي رابط عام للوحة: تُفتح فقط عبر المسار السري، وأي مسار آخر (مثل /admin) يعطي 404
if (ADMIN_PATH_OK) {
  app.get('/' + ADMIN_PATH, (req, res) => {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    res.setHeader('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, 'views', 'admin.html'));
  });
}

app.get('/api/admin/check', adminAuth, (req, res) => res.json({ ok: true }));

// كل الأسماء بما فيها المخفية (للمسؤول فقط)
app.get('/api/admin/contacts', adminAuth, async (req, res) => {
  try { res.json(await store.list(true)); }
  catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

// إخفاء/إظهار جهة اتصال عن الزوار
app.patch('/api/admin/contacts/:id/hidden', adminAuth, async (req, res) => {
  const id = idOf(req);
  if (id === null) return res.status(400).json({ error: 'معرّف غير صالح' });
  if (typeof req.body.hidden !== 'boolean') return res.status(400).json({ error: 'قيمة غير صالحة' });
  try {
    const ok = await store.setHidden(id, req.body.hidden);
    if (!ok) return res.status(404).json({ error: 'غير موجود' });
    broadcast();
    res.json({ id, hidden: req.body.hidden });
  } catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

app.post('/api/admin/contacts', adminAuth, async (req, res) => {
  const v = validContact(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  try { const c = await store.add(v.c); broadcast(); res.status(201).json(c); }
  catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

app.put('/api/admin/contacts/:id', adminAuth, async (req, res) => {
  const id = idOf(req);
  if (id === null) return res.status(400).json({ error: 'معرّف غير صالح' });
  const v = validContact(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  try {
    const r = await store.update(id, v.c);
    if (!r) return res.status(404).json({ error: 'غير موجود' });
    broadcast();
    res.json(r);
  } catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

app.delete('/api/admin/contacts/:id', adminAuth, async (req, res) => {
  const id = idOf(req);
  if (id === null) return res.status(400).json({ error: 'معرّف غير صالح' });
  try { const deleted = await store.remove(id); broadcast(); res.json({ deleted }); }
  catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

// توافق مع المسار القديم للحذف
app.delete('/api/contacts/:id', adminAuth, async (req, res) => {
  const id = idOf(req);
  if (id === null) return res.status(400).json({ error: 'معرّف غير صالح' });
  try { const deleted = await store.remove(id); broadcast(); res.json({ deleted }); }
  catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

/* ---------- استيراد جهات الاتصال (ملف Excel / CSV / VCF يُحلَّل في المتصفح ثم يُرسل هنا) ---------- */
// source = 'public': الدفعة تنتظر موافقة المسؤول ولا تظهر للجميع قبلها
// source = 'admin' : تُعتمد فورًا (المسؤول هو المراجع) ويمكنه التراجع عنها من سجل الاستيرادات
function makeImport(max, source) {
  return async (req, res) => {
    const list = req.body && req.body.contacts;
    const fileName = cleanField(req.body && req.body.fileName, 120);
    if (!Array.isArray(list) || !list.length) return res.status(400).json({ error: 'لا توجد جهات اتصال للاستيراد' });
    if (list.length > max) return res.status(413).json({ error: 'الحد الأقصى ' + max + ' جهة اتصال في المرة الواحدة' });
    try {
      // الأرقام الموجودة (كل جهة تُحسب مرة): تُستعمل لاكتشاف المكرر ومقارنة الاسم
      const byPhone = new Map();
      for (const c of await store.list(true)) { const k = normalizePhone(c.phone) || c.phone; if (!byPhone.has(k)) byPhone.set(k, c); }
      const seenInFile = new Set();
      let duplicates = 0, invalid = 0;
      const fresh = [], dups = [];
      for (const it of list) {
        const name = cleanField(it && it.name, 80);
        const role = cleanField(it && it.role, 80);
        const phone = normalizePhone(cleanField(it && it.phone, 30));
        if (!name || !phone) { invalid++; continue; }
        if (seenInFile.has(phone)) { duplicates++; continue; }   // مكرر داخل الملف نفسه
        seenInFile.add(phone);
        const ex = byPhone.get(phone);
        if (ex) {
          duplicates++;
          // رقم موجود باسم/منصب مختلف: يُسجَّل للمراجعة (تحديث أو تجاهل). ما بانتظار الموافقة يُعدّ مكررًا فقط
          if (!ex.pending && (arNorm(ex.name) !== arNorm(name) || (role && arNorm(ex.role) !== arNorm(role)))) {
            dups.push({ contactId: ex.id, phone, newName: name, newRole: role, oldName: ex.name, oldRole: ex.role || '' });
          }
          continue;
        }
        fresh.push({ name, role, phone });
      }
      const status = source === 'admin' ? 'approved' : 'pending';
      // الزائر لا يستطيع تعديل أسماء موجودة: التحديث التلقائي للمسؤول فقط وبطلب صريح
      const applyUpdates = source === 'admin' && !!(req.body && req.body.updateExisting) && dups.length > 0;
      let importId = null;
      if (fresh.length || dups.length) {
        const imp = await store.addImport({ source, fileName, status, duplicates, invalid }, fresh, dups, applyUpdates);
        importId = imp.id;
        broadcast();
      }
      res.json({
        added: fresh.length, duplicates, invalid, importId,
        conflicts: applyUpdates ? 0 : dups.length, updated: applyUpdates ? dups.length : 0,
        pending: fresh.length > 0 && status === 'pending',
      });
    } catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
  };
}
// للزوار: حد 5 عمليات استيراد في الساعة و1000 جهة في كل مرة — وتنتظر موافقة المسؤول
app.post('/api/contacts/import', limiter(5, 60 * 60 * 1000), bigJson, makeImport(1000, 'public'));
// للمسؤول: حتى 10000 جهة، تُعتمد فورًا
app.post('/api/admin/contacts/import', adminAuth, bigJson, makeImport(10000, 'admin'));

/* ---------- مراجعة عمليات الاستيراد (للمسؤول) ---------- */
const importView = (i) => ({
  id: i.id, source: i.source, fileName: i.file_name, status: i.status,
  added: i.added, duplicates: i.duplicates, invalid: i.invalid, remaining: i.remaining,
  conflicts: i.conflicts || 0, updated: i.updated || 0,
  createdAt: i.created_at, decidedAt: i.decided_at,
});

app.get('/api/admin/imports', adminAuth, async (req, res) => {
  try { res.json((await store.listImports()).map(importView)); }
  catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

app.get('/api/admin/imports/:id/contacts', adminAuth, async (req, res) => {
  const id = idOf(req);
  if (id === null) return res.status(400).json({ error: 'معرّف غير صالح' });
  try { res.json(await store.importContacts(id)); }
  catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

const idList = (v) => (Array.isArray(v) ? [...new Set(v.map((x) => parseInt(x, 10)).filter(Number.isInteger))] : []);

// حذف أسماء محددة من داخل عملية استيراد
app.post('/api/admin/imports/:id/contacts/delete', adminAuth, bigJson, async (req, res) => {
  const id = idOf(req), ids = idList(req.body && req.body.ids);
  if (id === null) return res.status(400).json({ error: 'معرّف غير صالح' });
  if (!ids.length) return res.status(400).json({ error: 'لم يتم تحديد أي اسم' });
  try {
    const r = await store.deleteImportContacts(id, ids);
    if (r === null) return res.status(409).json({ error: 'لا يمكن تعديل هذه العملية' });
    if (r.removed) broadcast();
    res.json(r);
  } catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

// موافقة على أسماء محددة فقط (تبقى بقية الأسماء بانتظار الموافقة)
app.post('/api/admin/imports/:id/contacts/approve', adminAuth, bigJson, async (req, res) => {
  const id = idOf(req), ids = idList(req.body && req.body.ids);
  if (id === null) return res.status(400).json({ error: 'معرّف غير صالح' });
  if (!ids.length) return res.status(400).json({ error: 'لم يتم تحديد أي اسم' });
  try {
    const r = await store.approvePart(id, ids);
    if (r === null) return res.status(409).json({ error: 'هذه العملية ليست بانتظار الموافقة' });
    if (r.moved) broadcast();
    res.json(r);
  } catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

// الموافقة على الكل (يجب تعريفه قبل مسار :id)
app.post('/api/admin/imports/approve-all', adminAuth, async (req, res) => {
  try { const n = await store.approveAllImports(); if (n) broadcast(); res.json({ approved: n }); }
  catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

// عملية جماعية على عدة استيرادات: { action: 'approve' | 'reject' | 'revert', ids: [..] }
app.post('/api/admin/imports/bulk', adminAuth, async (req, res) => {
  const { action } = req.body || {};
  const ids = Array.isArray(req.body && req.body.ids)
    ? [...new Set(req.body.ids.map((x) => parseInt(x, 10)).filter(Number.isInteger))]
    : [];
  if (!['approve', 'reject', 'revert'].includes(action)) return res.status(400).json({ error: 'إجراء غير صالح' });
  if (!ids.length) return res.status(400).json({ error: 'لم يتم تحديد أي عملية' });
  if (ids.length > 200) return res.status(413).json({ error: 'الحد الأقصى 200 عملية في المرة' });
  try {
    let done = 0, skipped = 0, removed = 0;
    for (const id of ids) {
      if (action === 'approve') { (await store.approveImport(id)) ? done++ : skipped++; continue; }
      const n = action === 'reject' ? await store.undoImport(id, 'pending', 'rejected') : await store.undoImport(id, 'approved', 'reverted');
      if (n === null) skipped++; else { done++; removed += n; }
    }
    if (done) broadcast();
    res.json({ action, done, skipped, removed });
  } catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

app.post('/api/admin/imports/:id/approve', adminAuth, async (req, res) => {
  const id = idOf(req);
  if (id === null) return res.status(400).json({ error: 'معرّف غير صالح' });
  try {
    if (!(await store.getImport(id))) return res.status(404).json({ error: 'عملية الاستيراد غير موجودة' });
    if (!(await store.approveImport(id))) return res.status(409).json({ error: 'هذه العملية ليست بانتظار الموافقة' });
    broadcast();
    res.json({ id, status: 'approved' });
  } catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

// رفض طلب معلّق: تُحذف أسماؤه ولا تظهر لأحد
app.post('/api/admin/imports/:id/reject', adminAuth, async (req, res) => {
  const id = idOf(req);
  if (id === null) return res.status(400).json({ error: 'معرّف غير صالح' });
  try {
    if (!(await store.getImport(id))) return res.status(404).json({ error: 'عملية الاستيراد غير موجودة' });
    const removed = await store.undoImport(id, 'pending', 'rejected');
    if (removed === null) return res.status(409).json({ error: 'هذه العملية ليست بانتظار الموافقة' });
    broadcast();
    res.json({ id, status: 'rejected', removed });
  } catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

// التراجع عن استيراد معتمد: تُحذف الأسماء التي أضافها فقط
app.post('/api/admin/imports/:id/revert', adminAuth, async (req, res) => {
  const id = idOf(req);
  if (id === null) return res.status(400).json({ error: 'معرّف غير صالح' });
  try {
    if (!(await store.getImport(id))) return res.status(404).json({ error: 'عملية الاستيراد غير موجودة' });
    const removed = await store.undoImport(id, 'approved', 'reverted');
    if (removed === null) return res.status(409).json({ error: 'لا يمكن التراجع عن هذه العملية' });
    broadcast();
    res.json({ id, status: 'reverted', removed });
  } catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

/* ---------- الأرقام المكررة: مراجعة وقرار (تحديث الاسم والمنصب أو تجاهل) ---------- */
app.get('/api/admin/imports/:id/dups', adminAuth, async (req, res) => {
  const id = idOf(req);
  if (id === null) return res.status(400).json({ error: 'معرّف غير صالح' });
  try { res.json(await store.listDups(id)); }
  catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

// body: { action: 'update' | 'ignore', ids: [..] } أو { action, all: true } لكل المعلّق
app.post('/api/admin/imports/:id/dups/resolve', adminAuth, bigJson, async (req, res) => {
  const id = idOf(req), action = req.body && req.body.action;
  if (id === null) return res.status(400).json({ error: 'معرّف غير صالح' });
  if (!['update', 'ignore'].includes(action)) return res.status(400).json({ error: 'إجراء غير صالح' });
  try {
    const imp = await store.getImport(id);
    if (!imp) return res.status(404).json({ error: 'عملية الاستيراد غير موجودة' });
    if (!['pending', 'approved'].includes(imp.status)) return res.status(409).json({ error: 'لا يمكن تعديل هذه العملية' });
    let ids = idList(req.body.ids);
    if (req.body.all) ids = (await store.listDups(id)).filter((d) => d.action === 'pending').map((d) => d.id);
    if (!ids.length) return res.status(400).json({ error: 'لا توجد أرقام للمعالجة' });
    const r = await store.resolveDups(id, ids, action);
    if (r === null) return res.status(409).json({ error: 'لا يمكن تعديل هذه العملية' });
    if (r.updated) broadcast();
    res.json(r);
  } catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

/* ---------- النسخ الاحتياطي ---------- */
// نسخة تلقائية كل 24 ساعة (آخر 20 نسخة محفوظة) + نسخة يدوية من اللوحة
async function autoBackup() {
  try {
    const t = await store.lastBackupAt();
    if (t && Date.now() - new Date(t).getTime() < 23 * 3600 * 1000) return;
    const b = await store.createBackup('auto');
    if (b) console.log('نسخة احتياطية تلقائية: ' + b.count + ' جهة');
  } catch (e) { console.error('فشل النسخ الاحتياطي:', e.message); }
}

app.get('/api/admin/backups', adminAuth, async (req, res) => {
  try { res.json(await store.listBackups()); }
  catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

app.post('/api/admin/backups', adminAuth, limiter(30, 60 * 60 * 1000), async (req, res) => {
  try { res.status(201).json(await store.createBackup('manual')); }
  catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

// تنزيل النسخة كملف CSV يفتح في Excel بالعربية
const csvCell = (v) => {
  let s = String(v == null ? '' : v);
  if (/^[=+\-@\t\r]/.test(s)) s = (/^\+\d+$/.test(s) ? '\t' : "'") + s;   // الأرقام الدولية نصًّا، وغيرها يُحمى من حقن الصيغ
  return '"' + s.replace(/"/g, '""') + '"';
};
app.get('/api/admin/backups/:id/download', adminAuth, async (req, res) => {
  const id = idOf(req);
  if (id === null) return res.status(400).json({ error: 'معرّف غير صالح' });
  try {
    const b = await store.getBackup(id);
    if (!b) return res.status(404).json({ error: 'النسخة غير موجودة' });
    const lines = ['الاسم,المنصب,الرقم,مخفي'].concat(
      (b.data || []).map((c) => [csvCell(c.name), csvCell(c.role), csvCell(c.phone), csvCell(c.hidden ? 'نعم' : 'لا')].join(','))
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="backup-' + id + '.csv"');
    res.send('﻿' + lines.join('\r\n'));
  } catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

// استعادة الأسماء المفقودة فقط: تُضاف الأرقام غير الموجودة حاليًا كعملية استيراد معتمدة (قابلة للتراجع)
app.post('/api/admin/backups/:id/restore', adminAuth, limiter(10, 60 * 60 * 1000), async (req, res) => {
  const id = idOf(req);
  if (id === null) return res.status(400).json({ error: 'معرّف غير صالح' });
  try {
    const b = await store.getBackup(id);
    if (!b) return res.status(404).json({ error: 'النسخة غير موجودة' });
    const have = new Set((await store.list(true)).map((c) => normalizePhone(c.phone) || c.phone));
    const missing = [];
    for (const c of b.data || []) {
      const phone = normalizePhone(c.phone);
      if (!phone || have.has(phone)) continue;
      have.add(phone);
      missing.push({ name: cleanField(c.name, 80), role: cleanField(c.role, 80), phone });
    }
    if (!missing.length) return res.json({ restored: 0, existing: (b.data || []).length });
    const imp = await store.addImport(
      { source: 'restore', fileName: 'استعادة من نسخة #' + id, status: 'approved', duplicates: (b.data || []).length - missing.length, invalid: 0 },
      missing
    );
    broadcast();
    res.json({ restored: missing.length, existing: (b.data || []).length - missing.length, importId: imp.id });
  } catch (e) { console.error(e); res.status(500).json({ error: 'خطأ في الخادم' }); }
});

app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'حجم البيانات كبير جدًا' });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'طلب غير صالح' });
  console.error(err);
  res.status(500).json({ error: 'خطأ في الخادم' });
});

store.init()
  .then(() => app.listen(PORT, () => {
    console.log('يعمل على المنفذ ' + PORT);
    setTimeout(autoBackup, 20000).unref();              // بعد الإقلاع بقليل
    setInterval(autoBackup, 3600 * 1000).unref();       // ثم فحص كل ساعة
  }))
  .catch((e) => { console.error('فشل التهيئة:', e); process.exit(1); });
