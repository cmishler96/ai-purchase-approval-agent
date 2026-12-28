// Runs the approval web app code in Node with small stand-ins for Google's services.
// Run: node test/approval-links.test.js
const vm = require('vm'), fs = require('fs'), path = require('path'), crypto = require('crypto'), assert = require('assert');

function world({ visitor = '', props = {}, second = true } = {}) {
  const w = { visitor, mails: [], tabs: {}, locks: 0 };
  const P = { HMAC_SECRET: 'test', SHEET_ID: 's', WEBAPP_URL: 'https://example.test/exec', ...props };
  const sheet = (rows) => ({
    rows,
    getLastRow: () => rows.length,
    getDataRange: () => ({ getValues: () => rows.map((r) => r.slice()) }),
    getRange: (r, c) => ({ getValue: () => rows[r - 1][c - 1], setValue: (v) => { rows[r - 1][c - 1] = v; } }),
  });
  const g = {
    console: { log() {}, warn() {}, error() {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: (k) => P[k] ?? null }) },
    LockService: { getScriptLock: () => ({ waitLock: () => w.locks++, releaseLock: () => w.locks-- }) },
    Session: { getActiveUser: () => ({ getEmail: () => w.visitor }), getEffectiveUser: () => ({ getEmail: () => 'owner@example.com' }), getScriptTimeZone: () => 'UTC' },
    ScriptApp: { getProjectTriggers: () => [{ getUniqueId: () => '777' }] },
    MailApp: { sendEmail: (m) => w.mails.push(m) },
    SpreadsheetApp: { openById: () => ({ getSheetByName: (n) => w.tabs[n] }) },
    Utilities: {
      computeHmacSha256Signature: (v, k) => crypto.createHmac('sha256', k).update(v).digest(),
      base64EncodeWebSafe: (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_'),
      formatDate: (d) => d.toISOString(),
    },
    HtmlService: { createHtmlOutput: (html) => ({ html, setTitle() { return this; }, addMetaTag() { return this; } }) },
  };
  vm.createContext(g);
  const code = ['Code.gs', 'Setup.gs', 'SampleData.gs'].map((f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).join('\n');
  vm.runInContext(code + '\n;globalThis.HEAD = REQ_HEADERS;', g);
  const values = { 'Request ID': 'PR-0001', Requester: 'Sam <b>T</b>', Email: 'owner+sam@example.com', Description: 'Stage & sound', Vendor: 'Co',
    Amount: 6000, 'Budget Line': 'Events', Status: 'Pending Approval', 'Approver 1': 'owner+director@example.com',
    'Approver 2': second ? 'owner+finance@example.com' : '' };
  w.tabs.Requests = sheet([[...g.HEAD], g.HEAD.map((h) => values[h] ?? '')]);
  w.tabs.Budget = sheet([['Budget Line', 'Annual Amount', 'Spent (approved)', 'Remaining'], ['Events', 9000, 0, 9000]]);
  w.g = g;
  w.get = (h) => w.tabs.Requests.rows[1][g.HEAD.indexOf(h)];
  w.set = (h, v) => { w.tabs.Requests.rows[1][g.HEAD.indexOf(h)] = v; };
  w.link = (step, action) => ({ id: 'PR-0001', step: String(step), action, token: g.makeToken_('PR-0001', values['Approver ' + step] || 'x', step, action) });
  w.open = (p) => g.doGet({ parameter: p }).html;
  w.confirm = (p) => g.doPost({ parameter: p }).html;
  w.snapshot = () => JSON.stringify([w.tabs.Requests.rows, w.tabs.Budget.rows, w.mails]);
  return w;
}

const tests = {
  'opening a link records nothing and asks to confirm'() {
    for (const action of ['approve', 'reject']) {
      const w = world(), before = w.snapshot(), html = w.open(w.link(1, action));
      assert.equal(w.snapshot(), before);
      assert.match(html, /<form method="post" action="https:\/\/example\.test\/exec" target="_top">/);
      assert.match(html, new RegExp(`name="action" value="${action}"`));
      assert.match(html, /Stage &amp; sound/);
      assert.match(html, /Sam &lt;b&gt;/);
    }
  },
  'the form on the page carries everything the confirm step needs'() {
    const w = world(), html = w.open(w.link(1, 'approve'));
    const fields = Object.fromEntries([...html.matchAll(/name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    assert.match(w.confirm(fields), /Approved — sent to step 2/);
  },
  'two approvals complete the request and charge the budget once'() {
    const w = world();
    w.confirm(w.link(1, 'approve'));
    assert.equal(w.get('Status'), 'Pending Approval');
    assert.equal(w.tabs.Budget.rows[1][2], 0);
    assert.match(w.confirm(w.link(2, 'approve')), /fully approved/);
    assert.equal(w.get('Status'), 'Approved');
    assert.match(w.confirm(w.link(2, 'approve')), /Already decided/);
    assert.equal(w.tabs.Budget.rows[1][2], 6000);
    assert.equal(w.locks, 0);
  },
  'one approval is enough when there is no second approver'() {
    const w = world({ second: false });
    assert.match(w.confirm(w.link(1, 'approve')), /fully approved/);
  },
  'reject ends the request'() {
    const w = world();
    assert.match(w.confirm(w.link(1, 'reject')), /has been rejected/);
    assert.equal(w.get('Status'), 'Rejected');
    assert.match(w.confirm(w.link(1, 'approve')), /already rejected/);
  },
  'bad links change nothing, opened or confirmed'() {
    const w = world(), ok = w.link(1, 'approve'), before = w.snapshot();
    const bad = [{}, { ...ok, token: '' }, { ...ok, token: 'x' }, { ...ok, action: 'reject' }, { ...ok, action: 'Approve' },
      { ...ok, step: '3' }, { ...ok, id: 'PR-9' }, w.link(2, 'approve')];
    for (const p of bad) for (const go of [w.open, w.confirm]) assert.doesNotMatch(go(p), /<form|has been rejected|has been routed|fully/);
    assert.equal(w.snapshot(), before);
  },
  'changing the approver cancels the old link'() {
    const w = world(), p = w.link(1, 'approve');
    w.set('Approver 1', 'owner+backup@example.com');
    assert.match(w.confirm(p), /Link not valid/);
  },
  'with REQUIRE_APPROVER_LOGIN on, only the approver can decide'() {
    for (const [visitor, allowed] of [['', false], ['other@example.com', false], ['Owner+Director@example.com', true]]) {
      const w = world({ visitor, props: { REQUIRE_APPROVER_LOGIN: 'true' } });
      assert.equal(/<form/.test(w.open(w.link(1, 'approve'))), allowed);
      assert.equal(/sent to step 2/.test(w.confirm(w.link(1, 'approve'))), allowed);
    }
  },
  'public functions refuse everyone but the owner and real triggers'() {
    const names = ['setup', 'handleSubmission', 'sendReminders', 'seedSampleData', 'seedResubmission', 'simulateStaleRequests', 'resetDemo'];
    for (const visitor of ['', 'other@example.com']) {
      const w = world({ visitor });
      for (const n of names) for (const arg of [undefined, {}, { triggerUid: 'guess', namedValues: {} }]) assert.throws(() => w.g[n](arg), /Not allowed/, n);
    }
    const w = world({ visitor: '' });
    w.g.sendReminders({ triggerUid: 777 });
    world({ visitor: 'owner@example.com' }).g.sendReminders();
    // Every public function must be on the list above or be a web app entry point.
    const src = ['Code.gs', 'Setup.gs', 'SampleData.gs', 'Claude.gs', 'Deployment.gs'].map((f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8')).join('\n');
    const pub = [...src.matchAll(/^function (\w+)\(/gm)].map((m) => m[1]).filter((n) => !n.endsWith('_'));
    assert.deepEqual(pub.sort(), [...names, 'doGet', 'doPost'].sort());
  },
  'the email tells the truth about the links'() {
    const w = world();
    w.g.emailApprover_('PR-0001', 1, false);
    assert.match(w.mails[0].htmlBody, /opens a page where you confirm\. Please don't forward this email: the links work for anyone/);
    assert.doesNotMatch(w.mails[0].htmlBody, /only for you/);
  },
};
let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log('PASS', name); } catch (e) { failed++; console.log('FAIL', name, '\n ', e.stack.split('\n').slice(0, 4).join('\n  ')); }
}
process.exit(failed ? 1 : 0);
