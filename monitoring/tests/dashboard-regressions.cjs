// Offline: NODE_PATH=<temporary npm prefix>/node_modules node --test monitoring/tests/dashboard-regressions.cjs
// Validation dependencies: @grafana/data@11.3.0, jsdom@25 (no application services).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');
const window = new JSDOM('').window;
Object.assign(global, { window, document: window.document, HTMLElement: window.HTMLElement });
const { toDataFrame, transformDataFrame, getFieldDisplayName, standardTransformers, standardTransformersRegistry } = require('@grafana/data');
for (const transformation of new Set(Object.values(standardTransformers))) {
  standardTransformersRegistry.register({ id: transformation.id, name: transformation.name, transformation });
}
const { firstValueFrom } = require('rxjs');
const panel = (name, id) => JSON.parse(readFileSync(join(__dirname, '../grafana/provisioning/dashboards', `mem0-${name}.json`))).panels.find(p => p.id === id);

test('mem0-memory-operations panel 6 matches operation labels without zero filling', () => {
  const p = panel('memory-operations', 6);
  assert.equal(p.targets[0].expr, 'sum by (operation) (rate(memory_operation_errors_total[$__rate_interval])) / sum by (operation) (rate(memory_operations_total[$__rate_interval]))');
  assert.equal(p.fieldConfig.defaults.unit, 'percentunit');
});

test('mem0-decay panel 7 uses a numeric age dimension independent of dashboard time', () => {
  const p = panel('decay', 7);
  assert.equal(p.type, 'xychart');
  assert.equal(p.targets[0].format, 'table');
  assert.equal(p.options.seriesMapping, 'auto');
  assert.deepEqual(p.options.dims, { frame: 0, x: 'age_days' });
  assert.match(p.targets[0].rawSql, /SELECT d AS age_days, 0\.5\^\(d\/4\.0\).*0\.5\^\(d\/7\.0\).*0\.5\^\(d\/30\.0\)/);
  assert.match(p.targets[0].rawSql, /generate_series\(0,90\)/);
  assert.equal(p.fieldConfig.defaults.custom.show, 'lines');
});

test('mem0-hot-memories panel 8 executes Grafana 11.3 transforms on synthetic Loki/SQL frames', async () => {
  const p = panel('hot-memories', 8);
  const hit = (id, value) => toDataFrame({ refId: 'A', fields: [
    { name: 'Time', type: 'time', values: [1000] },
    { name: 'Value', type: 'number', labels: { memory_id: id }, config: { displayNameFromDS: id }, values: [value] },
  ] });
  const sql = toDataFrame({ refId: 'B', fields: [
    { name: 'memory_id', type: 'string', values: ['synthetic-low', 'synthetic-high', 'synthetic-cold'] },
    { name: 'memory', type: 'string', values: ['fixture low', 'fixture high', 'fixture cold'] },
  ] });
  const result = await firstValueFrom(transformDataFrame(p.transformations, [hit('synthetic-low', 5), hit('synthetic-high', 8), hit('synthetic-deleted', 6), sql]));
  assert.equal(result.length, 1);
  const frame = result[0];
  assert.equal(frame.length, 3, 'retain hit rows, including deleted; drop SQL-only cold row');
  assert.deepEqual(frame.fields.map(f => getFieldDisplayName(f, frame)), ['memory_id', 'memory', 'Hits']);
  assert.deepEqual(frame.fields[0].values, ['synthetic-high', 'synthetic-deleted', 'synthetic-low']);
  assert.deepEqual(frame.fields[2].values, [8, 6, 5]);
  assert.equal(frame.fields[1].values[0], 'fixture high');
  assert.ok(frame.fields[1].values[1] == null, 'deleted memory keeps hits without text');
});
