import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function run(command, ...args) {
  return execFileSync(command, args, { encoding: 'utf8' }).trim();
}

export function needsPublish({ name, version }, exec = run) {
  const versions = JSON.parse(exec('npm', 'view', name, 'versions', '--json'));
  if (!Array.isArray(versions)) throw new Error('Missing npm version list');
  return !versions.includes(version);
}

export function finishRelease({ name, version }, publishedNow, exec = run) {
  const tag = 'v' + version;
  // A later push may be recovering a release from a different commit.
  const commit = publishedNow
    ? exec('git', 'rev-parse', 'HEAD')
    : exec('npm', 'view', name + '@' + version, 'gitHead');
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('Missing published commit for ' + tag);
  if (exec('git', 'tag', '--list', tag)) {
    if (exec('git', 'rev-parse', 'refs/tags/' + tag + '^{commit}') !== commit) {
      throw new Error('Tag does not match published commit for ' + tag);
    }
  } else {
    exec('git', '-c', 'user.name=github-actions[bot]',
      '-c', 'user.email=41898282+github-actions[bot]@users.noreply.github.com',
      'tag', '-a', tag, commit, '-m', tag);
    exec('git', 'push', 'origin', 'refs/tags/' + tag);
  }
  try {
    exec('gh', 'release', 'view', tag, '--json', 'tagName');
  } catch {
    exec('gh', 'release', 'create', tag, '--verify-tag', '--title', tag, '--generate-notes');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  switch (process.argv[2]) {
    case 'check':
      console.log('changed=' + needsPublish(pkg));
      break;
    case 'finish':
      finishRelease(pkg, process.env.PUBLISHED_NOW === 'true');
      break;
    default:
      throw new Error('Expected check or finish');
  }
}
