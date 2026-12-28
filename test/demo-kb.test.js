const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'api/chat.js'), 'utf8');
const newFaq = require('../kb/shared/canonical_faqs.json').faqs;
const legacyFaq = require('../kb/canonical_faqs.json').faqs;
const env = { OPENAI_API_KEY: 'local-test-placeholder', LLM_PROVIDER: 'openai', SYSTEM_PROMPT_OVERRIDE: 'EMAIL_TEST_OVERRIDE' };

function fixture({ overrides = {} } = {}) {
  const captured = { requests: [], prompts: [], logs: [] };
  const storage = {
    appendChatLog: async (_, log) => captured.logs.push(log),
    loadSessionHistory: async () => [],
    saveSessionHistory: async () => {},
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, __dirname: path.join(root, 'api'), console: { warn() {} },
    process: { env: { ...env, ...overrides }, cwd: () => root },
    require: (name) => name === './_logStore' ? storage : require(name),
    fetch: async (url, options) => {
      assert.match(url, /\/chat\/completions$/);
      captured.requests.push({ ...JSON.parse(options.body), auth: options.headers.Authorization });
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
  return { ask, captured, handler: module.exports };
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

test('four homepage presets and legacy prefixed triggers use shared FAQ', async () => {
  const homepage = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  const presets = [...homepage.matchAll(/data-q="([^"]+)"/g)].map((m) => m[1]);
  const ids = ['profit', 'traffic', 'policy', 'payouts'];
  assert.equal(presets.length, ids.length);
  const { ask, captured } = fixture();
  for (const [i, id] of ids.entries()) {
    const reply = newFaq.find((f) => f.id === id).reply;
    assert.equal((await ask(presets[i])).reply, reply);
    assert.equal((await ask(`${id} ${presets[i]}`)).reply, reply);
  }
  assert.equal(captured.prompts.length, 0);
});

test('web model uses bundled shared content; email keeps canonical, override and default prompt', async () => {
  const { ask, captured } = fixture();
  const q = 'do i need kyc on dfans';
  assert.equal((await ask(q, 'email')).reply, legacyFaq.find((f) => f.id === 'kyc_requirement').reply);
  assert.equal((await ask(q)).reply, newFaq.find((f) => f.id === 'kyc_requirement').reply);
  for (const question of ['Is a one-time email code the only way I can sign in?', 'Does identity verification change whether a creator can upload posts or cash out?']) {
    const answer = await ask(question);
    assert.equal(answer.reply, 'This is a mocked model reply.');
    const prompt = captured.prompts.at(-1);
    assert.match(prompt, /System Prompt/);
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


test('web Carbon preview does not change email parameters or credentials', async () => {
  const { ask, captured } = fixture({ overrides: { WEB_OPENROUTER_API_KEY: "web-test" } });
  await ask("How do I get paid? 請用中文回答");
  await ask("How can you help?", "email");
  const [web, email] = captured.requests;
  assert.equal(web.model, "google/gemini-4-carbon");
  assert.equal(web.reasoning.effort, "low");
  assert.equal(web.max_tokens, 4096);
  assert.equal(web.temperature, undefined);
  assert.equal(web.auth, "Bearer web-test");
  assert.equal(email.auth, "Bearer local-test-placeholder");
  assert.equal(email.model, "gpt-4o-mini");
  assert.equal(email.reasoning, undefined);
  assert.match(captured.prompts[0], /browser language/);
  assert.doesNotMatch(captured.prompts[0], /English-only web demo/);
});

test('preview status distinguishes a release request from production activation', async () => {
  const { handler } = fixture({ overrides: { VERCEL_GIT_COMMIT_SHA: 'a'.repeat(40), WEB_OPENROUTER_API_KEY: 'demo' } });
  const marker = JSON.parse(fs.readFileSync(path.join(root, 'deploy/production.json'), 'utf8'));
  assert.equal(marker.schemaVersion, 1);
  if (marker.commitId !== null) assert.match(marker.commitId, /^[a-f0-9]{40}$/);
  let status;
  await handler({ method: 'GET', headers: {}, query: { health: '1' } }, {
    setHeader() {}, status(code) { assert.equal(code, 200); return this; }, json(body) { status = body; },
  });
  assert.equal(status.preview, 'a'.repeat(12));
  assert.equal(status.release, marker.commitId?.slice(0, 12));
  assert.equal(status.model, 'google/gemini-4-carbon');
  assert.equal(status.active, undefined);
});

test('card eligibility, crypto-only checkout and KYC are distinct from creator withdrawals', async () => {
  const { ask, captured } = fixture();
  const card = await ask('Can subscribers pay via their cRd or bamm not througj crypto ?');
  assert.match(card.reply, /^Yes.*card.*checkout/i);
  assert.match(card.reply, /non-adult/);
  assert.doesNotMatch(card.reply, /bank transfer/i);
  const crypto = await ask('They said they can only see the crypto payment screen.  How can I direct my subscriber and show him he can pay through fiat');
  assert.match(crypto.reply, /may not meet/i);
  assert.match(crypto.reply, /top up.*balance.*crypto.*balance/i);
  assert.equal((await ask('Why can my subscriber only pay with crypto?')).reply, crypto.reply);
  assert.match((await ask('How do I accept fiat payments?')).reply, /KYC.*doesn’t guarantee/i);
  assert.match((await ask('Do fans need KYC?')).reply, /Fans don’t need it/);
  assert.equal((await ask('How do I withdraw my earnings and what are the processing times?')).reply, newFaq.find(f => f.id === 'payouts').reply);
  assert.equal(captured.requests.length, 0);
});

test('non-adult content is required across dFans, independent of checkout or AI labels', async () => {
  const { ask, captured } = fixture();
  for (const q of ['Is NSFW content allowed on dFans?', 'Can I sell adult content if my fans pay with crypto?', 'Can I post AI-generated adult content?', 'Can adult content creators accept credit card payments?']) {
    const { reply } = await ask(q);
    assert.match(reply, /^No\. dFans only supports creators who publish non-adult content/);
    assert.doesNotMatch(reply, /top up/i);
  }
  assert.match((await ask('Can I monetize AI-generated images or videos?')).reply, /non-adult/);
  assert.match((await ask('Can my subscribers pay by credit card?')).reply, /if.*checkout/i);
  assert.equal(captured.requests.length, 0);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'kb/shared/knowledge.md'), 'utf8'), /eligible for explicit content|Non-explicit accounts/i);
});
