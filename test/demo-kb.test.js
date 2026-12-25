const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'api/chat.js'), 'utf8');
const newFaq = require('../kb/demo_canonical_faqs.json').faqs;
const legacyFaq = require('../kb/canonical_faqs.json').faqs;
const env = { OPENAI_API_KEY: 'local-test-placeholder', LLM_PROVIDER: 'openai', SYSTEM_PROMPT_OVERRIDE: 'EMAIL_TEST_OVERRIDE' };

function fixture({ missingDemoFaq = false, overrides = {} } = {}) {
  const captured = { prompts: [], logs: [] };
  const storage = {
    appendChatLog: async (_, log) => captured.logs.push(log),
    loadSessionHistory: async () => [],
    saveSessionHistory: async () => {},
  };
  const mockedFs = { ...fs, readFileSync(p, ...args) {
    if (missingDemoFaq && p.endsWith('/demo_canonical_faqs.json')) {
      throw Object.assign(new Error('Not bundled'), { code: 'ENOENT' });
    }
    return fs.readFileSync(p, ...args);
  } };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, __dirname: path.join(root, 'api'), console: { warn() {} },
    process: { env: { ...env, ...overrides }, cwd: () => root },
    require: (name) => name === './_logStore' ? storage : name === 'fs' ? mockedFs : require(name),
    fetch: async (url, options) => {
      assert.match(url, /\/chat\/completions$/);
      captured.prompts.push(JSON.parse(options.body).messages[0].content);
      return { ok: true, text: async () => JSON.stringify({ choices: [{ message: { content: 'This is a mocked model reply.\n[[KB_COVERED]]' }, finish_reason: 'stop' }] }) };
    },
  });
  let n = 0;
  const ask = async (question, channel) => {
    let data;
    const res = { setHeader() {}, status(code) { assert.equal(code, 200); return this; }, json(value) { data = value; } };
    await module.exports({ method: 'POST', headers: { 'x-forwarded-for': `192.0.2.${++n}`, 'x-qa-test': '1' }, body: { channel, messages: [{ role: 'user', content: question }] } }, res);
    return data;
  };
  return { ask, captured };
}

test('every web FAQ trigger uses the approved answer and routing', async () => {
  const { ask, captured } = fixture();
  for (const faq of newFaq) for (const q of faq.questions) {
    const result = await ask(q);
    assert.equal(result.reply, faq.reply, q);
    assert.equal(result.unhandled, Boolean(faq.unhandled), q);
    assert.equal(captured.logs.at(-1).route, `canonical_faq:${faq.id}`);
  }
  assert.equal(captured.prompts.length, 0);
});

test('four homepage presets and legacy prefixed triggers stay aligned even without bundled FAQ', async () => {
  const homepage = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const presets = [...homepage.matchAll(/data-q="([^"]+)"/g)].map((m) => m[1]);
  const ids = ['profit', 'traffic', 'policy', 'payouts'];
  assert.equal(presets.length, ids.length);
  for (const missingDemoFaq of [false, true]) {
    const { ask, captured } = fixture({ missingDemoFaq });
    for (const [i, id] of ids.entries()) {
      const reply = newFaq.find((f) => f.id === id).reply;
      assert.equal((await ask(presets[i])).reply, reply);
      assert.equal((await ask(`${id} ${presets[i]}`)).reply, reply);
    }
    assert.equal(captured.prompts.length, 0);
  }
});

test('web model uses bundled v4.10; email keeps canonical, override and default prompt', async () => {
  const { ask, captured } = fixture();
  const q = 'do i need kyc on dfans';
  assert.equal((await ask(q, 'email')).reply, legacyFaq.find((f) => f.id === 'kyc_requirement').reply);
  assert.equal((await ask(q)).reply, newFaq.find((f) => f.id === 'kyc_requirement').reply);
  for (const question of ['Is a one-time email code the only way I can sign in?', 'Does identity verification change whether a creator can upload posts or cash out?']) {
    const answer = await ask(question);
    assert.equal(answer.reply, 'This is a mocked model reply.');
    const prompt = captured.prompts.at(-1);
    assert.match(prompt, /System Prompt \(v4\.10\)/);
    assert.match(prompt, /There’s no password or separate two-factor authentication/);
    assert.match(prompt, /It doesn’t control browsing, posting or withdrawals/);
    assert.doesNotMatch(prompt, /EMAIL_TEST_OVERRIDE|Email Reply Channel Context \(HIGHEST PRIORITY/);
  }
  await ask('Could you explain account verification?', 'email');
  assert.match(captured.prompts.at(-1), /^EMAIL_TEST_OVERRIDE\n/);
  assert.match(captured.prompts.at(-1), /Email Reply Channel Context \(HIGHEST PRIORITY/);
  const noOverride = fixture({ overrides: { SYSTEM_PROMPT_OVERRIDE: '' } });
  await noOverride.ask('Could you explain account verification?', 'email');
  const legacy = fs.readFileSync(path.join(root, 'kb/system_prompt_en.md'), 'utf8');
  assert.ok(noOverride.captured.prompts[0].startsWith(legacy));
});
