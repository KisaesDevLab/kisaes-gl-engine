// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Every Practice, Trial Balance and payroll import route is mapped to a tool
// or to a written exclusion (practice-coverage.ts). Runs without a database
// (like openapi.test.ts).

import { describe, it, expect, beforeAll } from 'vitest';
import { loadEngineSpec } from '../openapi/engine-spec.js';
import { ALLOW_PENDING, PRACTICE_COVERAGE, type CoveredRoute } from './practice-coverage.js';
import { getTool, listTools, type CompanyTool } from './registry.js';
import './tools.js';

const COVERED_AREAS = /^\/api\/v1\/(practice|tb|admin\/tb|payroll-import)(\/|$)/;

/** 'METHOD /path' -> the permission resources its guard chain names. */
const routes = new Map<string, string[]>();

beforeAll(async () => {
  const { collection } = await loadEngineSpec();
  for (const r of collection.routes) {
    if (!COVERED_AREAS.test(r.path)) continue;
    const tagged = r.chain as unknown as Array<{ resourceGuard?: string; permission?: { resource: string } }>;
    const resources = tagged.map((h) => h.resourceGuard ?? h.permission?.resource).filter((x): x is string => !!x);
    routes.set(`${r.method.toUpperCase()} ${r.path}`, resources);
  }
}, 240_000);

const covered = Object.entries(PRACTICE_COVERAGE).filter((e): e is [string, CoveredRoute] => typeof e[1] === 'object' && 'tools' in e[1]);

describe('Practice route coverage', () => {
  it('lists every route, and no route that is gone', () => {
    expect(routes.size).toBeGreaterThan(200);
    const listed = Object.keys(PRACTICE_COVERAGE);
    expect([...routes.keys()].filter((r) => !(r in PRACTICE_COVERAGE)), 'not decided: add to practice-coverage.ts').toEqual([]);
    expect(listed.filter((r) => !routes.has(r)), 'no such route any more').toEqual([]);
  });

  it('has nothing pending, once the coordinator closes the list', () => {
    const pending = Object.entries(PRACTICE_COVERAGE).filter(([, v]) => v === 'pending').map(([k]) => k);
    if (!ALLOW_PENDING) expect(pending).toEqual([]);
  });

  it('gives a real reason for every exclusion', () => {
    const thin = Object.entries(PRACTICE_COVERAGE)
      .filter(([, v]) => typeof v === 'object' && 'excluded' in v && v.excluded.trim().length < 15).map(([k]) => k);
    expect(thin).toEqual([]);
  });

  it('every mapped tool demands at least what its route demands', () => {
    const problems: string[] = [];
    for (const [route, { tools, guards }] of covered) {
      if (tools.length === 0) problems.push(`${route}: no tool named`);
      const actual = routes.get(route) ?? [];
      if (actual.length > 0 && !actual.includes(guards.resource)) problems.push(`${route}: the route is gated on ${actual.join(', ')}, not ${guards.resource}`);
      for (const name of tools) {
        const tool = getTool(name);
        if (!tool || tool.kind !== 'company' || !tool.guards) {
          problems.push(`${route}: ${name} is not a Practice tool`);
          continue;
        }
        if (!tool.access.resources.includes(guards.resource)) problems.push(`${route}: ${name} does not check ${guards.resource}`);
        // A change on a route that asks only view: allowed for viewIsEnough tools, and those only for such routes.
        const changes = !route.startsWith('GET ') && tool.access.action !== 'read';
        if (changes && (guards.action === 'read') !== (tool.access.viewIsEnough === true)) problems.push(`${route}: ${name} and the route differ on whether view access is enough`);
        if (guards.action !== 'read' && tool.access.action === 'read') problems.push(`${route}: ${name} needs only view access`);
        for (const flag of guards.flags) if (!tool.guards.flags.includes(flag)) problems.push(`${route}: ${name} does not check ${flag}`);
        if (guards.roles && (!tool.guards.roles || tool.guards.roles.allow.some((r) => !guards.roles!.includes(r)))) problems.push(`${route}: ${name} allows other roles`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('every Practice tool mirrors a listed route', () => {
    const mapped = new Set(covered.flatMap(([, v]) => v.tools));
    const unmapped = listTools().filter((t): t is CompanyTool => t.kind === 'company' && !!t.guards).map((t) => t.name).filter((n) => !mapped.has(n));
    expect(unmapped).toEqual([]);
  });
});
