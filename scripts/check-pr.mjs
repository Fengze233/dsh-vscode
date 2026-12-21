// PR 使用 GitHub 生成的合并提交。对照目标分支提交，避免基线变化引起误报。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const { pull_request: pr } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const release = pr.base.ref === 'main' && pr.head.ref === 'Next' && pr.head.repo.full_name === pr.base.repo.full_name;
assert.ok(release || pr.base.ref === 'Next', '普通 PR 请提交至 Next');
if (!release) {
  const previous = JSON.parse(execFileSync('git', ['show', pr.base.sha + ':package.json'], { encoding: 'utf8' }));
  const current = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(current.version, previous.version, '普通 PR 请勿修改版本号');
}
