// Prepare a release request locally. Never commit, push or deploy from this script.
const { execFileSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { resolve } = require('node:path');
const root = resolve(__dirname, '..');
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const sha = process.argv[2];
if (!/^[a-f0-9]{40}$/.test(sha || '')) throw Error('Pass the full tested commit SHA');
git('merge-base', '--is-ancestor', sha, 'origin/main');
if (git('status', '--porcelain')) throw Error('Commit changes first');
if (git('rev-parse', 'HEAD') !== git('rev-parse', 'origin/main')) throw Error('Start on updated main');
const read = name => execFileSync('git', ['show', sha + ':kb/shared/' + name], {
  cwd: root, encoding: 'utf8', maxBuffer: 262145,
});
for (const name of ['system_prompt.md', 'knowledge.md', 'guidelines.md']) {
  const text = read(name);
  if (!text.trim() || Buffer.byteLength(text) > 131072 || /\[\[KB_|\{\{accountLanguage\}\}/i.test(text)) throw Error(name);
}
const faq = read('canonical_faqs.json');
const { faqs } = JSON.parse(faq);
if (Buffer.byteLength(faq) > 262144 || !Array.isArray(faqs) || !faqs.length) throw Error('Invalid FAQ');
const seen = new Map();
const ids = new Set();
for (const row of faqs) {
  if (typeof row.id !== 'string' || !row.id.trim() || ids.has(row.id)) throw Error('Invalid or duplicate FAQ id');
  ids.add(row.id);
  if (!Array.isArray(row.questions) || !row.questions.length || typeof row.reply !== 'string' ||
      !row.reply.trim() || /\[\[KB_|\{\{accountLanguage\}\}/i.test(row.reply) || ('unhandled' in row && typeof row.unhandled !== 'boolean')) throw Error(row.id);
  for (const q of row.questions) {
    const key = q.toLowerCase().replace(/['’`]/g, '').replace(/[^\p{L}\p{M}\p{N}]+/gu,' ').trim();
    const value = JSON.stringify([row.reply, !!row.unhandled]);
    if (!key || (seen.has(key) && seen.get(key) !== value)) throw Error('Invalid or ambiguous FAQ: '+q);
    seen.set(key, value);
  }
}
const marker = { schemaVersion: 1, commitId: sha };
writeFileSync(resolve(root, 'deploy/production.json'), JSON.stringify(marker, null, 2)+'\n');
console.log('Prepared production request for', sha, 'with', faqs.length, 'FAQs');
