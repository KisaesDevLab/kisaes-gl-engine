// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Safe delete plan (U-05 E5b, tenant-delete-v1): the plan comes from the
// catalog, so every table with a tenant_id column, every child table and
// every column pointing at a tenant is covered (this test fails when a new
// one is not), children go before parents under any tie order (MT18), and
// the plan fails closed on a cycle.

import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../db/index.js';
import { buildPortabilityPlan, CHILD_TABLES, CROSS_TENANT_COLUMNS, type PortabilityPlan } from './plan.js';
import { withArchiveConnection } from './session.js';
import { _deleteTestHooks, deletePlanFor, tenantIdTables, type DeletePlan } from './tenant-delete.service.js';

let plan: PortabilityPlan;
let tables: string[];

beforeAll(async () => {
  plan = await buildPortabilityPlan(db);
  tables = await withArchiveConnection((c) => tenantIdTables(c));
}, 60_000);

afterEach(() => {
  delete _deleteTestHooks.shuffleTies;
});

function deletedTables(dp: DeletePlan): string[] {
  return dp.steps.filter((s) => s.kind === 'delete').map((s) => s.table);
}

/** Every (child, parent) edge the order must respect: FKs (not deferred), CHILD_TABLES, delete side effects. */
function orderEdges(dp: DeletePlan): Array<{ child: string; parent: string }> {
  const members = new Set(deletedTables(dp));
  const deferred = new Set(dp.steps.filter((s) => s.kind === 'null-deferred').map((s) => `${s.table}:${s.kind === 'null-deferred' ? s.columns.join(',') : ''}`));
  const out: Array<{ child: string; parent: string }> = [];
  for (const f of plan.live.fks) {
    if (!members.has(f.table) || !members.has(f.refTable) || f.table === f.refTable) continue;
    if (deferred.has(`${f.table}:${f.columns.join(',')}`)) continue;
    out.push({ child: f.table, parent: f.refTable });
  }
  for (const [t, v] of Object.entries(CHILD_TABLES)) if (members.has(t) && members.has(v.parent)) out.push({ child: t, parent: v.parent });
  for (const e of plan.sideEffectEdges) if (members.has(e.source) && members.has(e.target)) out.push({ child: e.source, parent: e.target });
  return out;
}

describe('safe delete plan (tenant-delete-v1)', () => {
  it('covers every table with a tenant_id column, from the catalog', () => {
    const dp = deletePlanFor(plan, tables);
    const covered = new Set<string>([...deletedTables(dp), ...dp.crossTenant.map((c) => c.table), 'user_tenant_access']);
    // users: never deleted (a user homed in the company refuses the delete: USERS_HOMED_IN_TENANT).
    const uncovered = tables.filter((t) => !covered.has(t) && CROSS_TENANT_COLUMNS[`${t}.tenant_id`] !== 'keep');
    expect(uncovered).toEqual(['users']);
    // The list is the catalog's: a table the portability plan has never heard of is still deleted.
    expect(deletedTables(deletePlanFor(plan, [...tables, 'zz_new_tenant_table']))).toContain('zz_new_tenant_table');
  });

  it('covers every child table and every column that points at a tenant', () => {
    const dp = deletePlanFor(plan, tables);
    const del = new Set(deletedTables(dp));
    for (const t of Object.keys(CHILD_TABLES)) if (plan.live.tables.has(t)) expect(del.has(t), t).toBe(true);
    const cross = new Set(Object.keys(CROSS_TENANT_COLUMNS));
    const missing: string[] = [];
    for (const f of plan.live.fks.filter((x) => x.refTable === 'tenants')) {
      for (const c of f.columns) {
        const k = `${f.table}.${c}`;
        if (f.table === 'users') continue;
        if (c === 'tenant_id' && (del.has(f.table) || f.table === 'user_tenant_access' || cross.has(k))) continue;
        if (cross.has(k)) continue;
        missing.push(k);
      }
    }
    // Columns named *tenant_id* that are not FKs are classified by the plan (UNCLASSIFIED_CROSS_TENANT); check them too.
    for (const [t, lt] of plan.live.tables) {
      for (const c of lt.columns) {
        if (!/tenant_id$/.test(c.name) || c.name === 'tenant_id' || c.type.endsWith('[]')) continue;
        if (!cross.has(`${t}.${c.name}`)) missing.push(`${t}.${c.name}`);
      }
    }
    expect([...new Set(missing)].sort()).toEqual([]);
  });

  it('deletes children before parents under any tie order (MT18), side-effect targets after their sources', () => {
    const check = (dp: DeletePlan) => {
      const order = deletedTables(dp);
      const at = new Map(order.map((t, i) => [t, i]));
      for (const e of orderEdges(dp)) expect(at.get(e.child)! < at.get(e.parent)!, `${e.child} before ${e.parent}`).toBe(true);
      if (at.has('gl_version_stamps') && at.has('journal_lines')) expect(at.get('journal_lines')! < at.get('gl_version_stamps')!).toBe(true);
    };
    check(deletePlanFor(plan, tables));
    for (let i = 0; i < 20; i++) {
      _deleteTestHooks.shuffleTies = (ready) => {
        for (let j = ready.length - 1; j > 0; j--) {
          const k = Math.floor(Math.random() * (j + 1));
          [ready[j], ready[k]] = [ready[k]!, ready[j]!];
        }
        return ready;
      };
      check(deletePlanFor(plan, tables));
    }
    // The alphabetical tie order that put gl_version_stamps first in Rev. 2.
    _deleteTestHooks.shuffleTies = (ready) => ready.sort();
    check(deletePlanFor(plan, tables));
  });

  it('locks every table it writes, in name order, never users or tenants', () => {
    const dp = deletePlanFor(plan, tables);
    expect(dp.lockTables).toEqual([...dp.lockTables].sort());
    expect(dp.lockTables).not.toContain('users');
    expect(dp.lockTables).not.toContain('tenants');
    for (const t of [...deletedTables(dp), ...dp.crossTenant.map((c) => c.table), 'user_tenant_access']) expect(dp.lockTables).toContain(t);
  });

  it('fails closed on a dependency cycle', () => {
    const cyclic: PortabilityPlan = {
      ...plan,
      deferredFks: [],
      live: {
        ...plan.live,
        fks: [...plan.live.fks,
          { name: 'x1', table: 'zz_a', columns: ['b_id'], refTable: 'zz_b', refColumns: ['id'], onDelete: 'NO ACTION', deferrable: false },
          { name: 'x2', table: 'zz_b', columns: ['a_id'], refTable: 'zz_a', refColumns: ['id'], onDelete: 'NO ACTION', deferrable: false }],
      },
    };
    expect(() => deletePlanFor(cyclic, [...tables, 'zz_a', 'zz_b'])).toThrow(/dependency cycle|could not be deleted/);
  });
});
