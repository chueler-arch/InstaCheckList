const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const core = require('../public/core/checklist-core.js');
const source = fs.readFileSync('public/app.js', 'utf8');
const create = source.slice(source.indexOf('async function createSpreadsheet()'), source.indexOf('const sheetsUrl ='));
const load = source.slice(source.indexOf('async function loadWorkbook()'), source.indexOf('async function ensureLogSheet'));
const writes = [], requests = [];
const state = { folderId: 'folder' };
const ctx = { state, CHECKLIST_CORE: core, TEMPLATE_HEADERS: core.TEMPLATE_HEADERS, LOG_SHEET: core.SHEETS.log,
  $: (id) => id === 'newProjectName' ? { value: '案件A' } : ({}), dom: { selectSheetBtn: {}, setup: {}, scanner: {} },
  setupStatus: () => {}, authorize: async () => {}, localStorage: { setItem() {} },
  api: async (url, options) => url.includes('drive/v3') ? (assert.equal(JSON.parse(options.body).name, '案件A'), { id: 'new' }) : { sheets: [
    { properties: { title: '記入例' } }, { properties: { title: '作業用' } }] },
  sheetsUrl: (p) => p, valuesUpdate: async (range, values) => writes.push({ range, values }),
  batchUpdate: async (r) => requests.push(...r), loadUser: async () => {},
  loadWorkbook: async () => {}, updateFolderUi: () => {}, toast: () => {}, startCamera: () => {},
  ensureLogSheet: async () => {}, loadItems: async () => {}, window: {}, console };
vm.createContext(ctx);
vm.runInContext(create + '\n' + load, ctx);
(async () => {
  await ctx.createSpreadsheet();
  assert.equal(requests[0].addSheet.properties.title, '記入例');
  assert.equal(writes.find((w) => w.range === '_InstaCheckList_Settings!A2:I2').values[0][6], '案件A');
  const example = writes.find((w) => w.range === '記入例!A1:C12');
  assert.ok(example);
  assert.equal(example.values.length, 12);
  assert.match(example.values[0][0], /作業対象ではありません/);
  assert.equal(core.parseItemRows(example.values, () => 'id').items.length, 0);
  await ctx.loadWorkbook();
  assert.equal(state.sheetTitle, '作業用');
  console.log('create example tests passed');
})().catch((error) => { console.error(error); process.exitCode = 1; });
