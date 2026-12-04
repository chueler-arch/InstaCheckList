const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const core = require('../public/core/checklist-core.js');
const app = fs.readFileSync('public/app.js', 'utf8');
const fn = app.slice(app.indexOf('function exampleRows()'), app.indexOf('async function createProject('));
const load = app.slice(app.indexOf('async function loadWorkbook()'), app.indexOf('async function ensureLogSheet'));
const requests = [];
let initialized = false;
const context = {
  CHECKLIST_CORE: core, TEMPLATE_HEADERS: core.TEMPLATE_HEADERS, LOG_SHEET: core.SHEETS.log,
  state: { serial: '' }, window: {}, sheetsUrl: (p) => p,
  api: async (url, options) => {
    if (url.endsWith(':batchUpdate')) {
      requests.push(...JSON.parse(options.body).requests);
      initialized = true;
      return {};
    }
    return { sheets: [
      { properties: { title: '作業用', sheetId: 1 } },
      ...(initialized ? [
        { properties: { title: '記入例', sheetId: 2 } },
        { properties: { title: core.SHEETS.settings, sheetId: 3, hidden: true } },
      ] : []),
    ] };
  },
  ensureLogSheet: async () => {},
  loadItems: async () => {},
};
vm.createContext(context);
vm.runInContext(fn + '\n' + load, context);
(async () => {
  await context.initializeNewSpreadsheet('new', '案件A');
  const example = requests.find(r => r.addSheet?.properties.title === '記入例').addSheet.properties.sheetId;
  const settings = requests.find(r => r.addSheet?.properties.title === core.SHEETS.settings).addSheet.properties.sheetId;
  assert.equal(requests.find(r => r.updateCells?.start.sheetId === settings).updateCells.rows[0].values[6].userEnteredValue.stringValue, '案件A');
  const rows = requests.find(r => r.updateCells?.start.sheetId === example).updateCells.rows
    .map(x => x.values.map(v => v.userEnteredValue.stringValue));
  assert.equal(rows.length, 12);
  assert.match(rows[0][0], /作業対象ではありません/);
  assert.equal(core.parseItemRows(rows, () => 'id').items.length, 0);
  assert.deepEqual(requests[0].updateCells.rows[0].values.map(v => v.userEnteredValue.stringValue), core.TEMPLATE_HEADERS);
  const firstBatchSize = requests.length;
  await context.initializeNewSpreadsheet('new', '案件A');
  assert.equal(requests.length, firstBatchSize, 'retry after completed atomic initialization does not append or rewrite');
  await context.loadWorkbook();
  assert.equal(context.state.sheetTitle, '作業用');
  console.log('create example tests passed');
})().catch((error) => { console.error(error); process.exitCode = 1; });
