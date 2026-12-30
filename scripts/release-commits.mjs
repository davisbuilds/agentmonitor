import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

// WHY: follow the published grammar so tag validation matches Release Please: https://semver.org/#backusnaur-form-grammar-for-valid-semver-versions
const numeric = '(?:0|[1-9][0-9]*)';
const prerelease = `(?:${numeric}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`;
const build = '[0-9A-Za-z-]+';
const semver = new RegExp(
  String.raw`^${numeric}\.${numeric}\.${numeric}` +
  String.raw`(?:-${prerelease}(?:\.${prerelease})*)?` +
  String.raw`(?:\+${build}(?:\.${build})*)?(?![\s\S])`,
);

// WHY: full commit history is preserved, so each non-merge commit needs a category.
const conventional = /^(feat|fix|perf|docs|test|chore|build|ci|style|refactor|revert)(\([^\r\n()]+\))?!?: \S.*$/;

export function invalidCommits(commits) {
  return commits.filter(({ commit, parents }) => {
    if (parents.length > 1) return false;
    const subject = commit.message.split(/\r?\n/, 1)[0];
    return !conventional.test(subject);
  });
}

function readReleaseRange(cwd, after) {
  const git = (...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  }).trim();
  const manifest = JSON.parse(fs.readFileSync(path.join(cwd, '.release-please-manifest.json'), 'utf8'));
  const configuration = JSON.parse(fs.readFileSync(path.join(cwd, 'release-please-config.json'), 'utf8'));
  const version = manifest['.'];
  if (typeof version !== 'string' || !semver.test(version)) {
    throw new Error('Invalid release manifest version.');
  }
  const tag = `refs/tags/v${version}`;
  const exists = spawnSync('git', ['show-ref', '--verify', '--quiet', tag], { cwd });
  if (exists.error || ![0, 1].includes(exists.status)) throw new Error('Could not inspect release tag.');
  const baseline = exists.status === 0
    ? git('rev-parse', '--verify', `${tag}^{commit}`)
    : configuration['bootstrap-sha'];
  if (!/^[0-9a-f]{40}$/.test(baseline) || /^0+$/.test(baseline)) {
    throw new Error('A real release tag or configured bootstrap commit is required.');
  }
  git('merge-base', '--is-ancestor', baseline, after);
  // WHY: a later push must still detect invalid commits from an earlier failed run.
  const records = git('log', '--format=%H%x00%P%x00%s%x00', `${baseline}..${after}`);
  if (!records) return [];
  const fields = records.split('\0');
  if (fields.pop() !== '' || fields.length % 3) throw new Error('Incomplete release history.');
  const commits = [];
  for (let i = 0; i < fields.length; i += 3) {
    commits.push({
      sha: fields[i].trim(),
      parents: fields[i + 1].split(' ').filter(Boolean),
      commit: { message: fields[i + 2] },
    });
  }
  return commits;
}

export async function commitsForEvent(context, github, cwd = process.cwd()) {
  if (context.eventName === 'pull_request') {
    if (context.payload.pull_request.commits > 250) {
      throw new Error('Commit category check supports up to 250 PR commits; split this PR.');
    }
    return github.paginate(github.rest.pulls.listCommits, {
      ...context.repo, pull_number: context.issue.number, per_page: 100,
    });
  }
  if (context.eventName === 'workflow_dispatch') {
    const head = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return readReleaseRange(cwd, head);
  }
  if (context.eventName !== 'push') throw new Error('Unsupported commit event.');
  const { before, after, deleted } = context.payload;
  if (deleted || !/^[0-9a-f]{40}$/.test(before) || !/^[0-9a-f]{40}$/.test(after) || /^0+$/.test(before)) {
    throw new Error('Push needs an existing base and head; preserve main history.');
  }
  execFileSync('git', ['merge-base', '--is-ancestor', before, after], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  return readReleaseRange(cwd, after);
}
