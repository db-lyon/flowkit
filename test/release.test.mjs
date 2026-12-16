import { describe, expect, it, vi } from 'vitest';
import { finishRelease, needsPublish } from '../scripts/release.mjs';

const pkg = { name: 'example', version: '1.2.3' };
const sha = 'a'.repeat(40);

describe('release recovery', () => {
  it('checks the exact version and propagates registry failures', () => {
    expect(needsPublish(pkg, () => '["1.2.3","1.2.4"]')).toBe(false);
    expect(needsPublish(pkg, () => '["1.2.2"]')).toBe(true);
    expect(() => needsPublish(pkg, () => { throw Error('offline'); })).toThrow('offline');
  });

  it('recovers a missing tag against the published commit', () => {
    const exec = vi.fn((cmd, action) => {
      if (cmd === 'npm') return sha;
      if (cmd === 'gh' && action === 'release') return '{}';
      return '';
    });
    finishRelease(pkg, false, exec);
    expect(exec.mock.calls.find(args => args.includes('-a')).slice(-5))
      .toEqual(['-a', 'v1.2.3', sha, '-m', 'v1.2.3']);
    expect(exec).toHaveBeenCalledWith('git', 'push', 'origin', 'refs/tags/v1.2.3');
  });

  it('only creates the release when the tag is already present', () => {
    const exec = vi.fn((cmd, action, sub) => {
      if (cmd === 'gh' && sub === 'view') throw Error('missing');
      return action === 'tag' ? 'v1.2.3' : sha;
    });
    finishRelease(pkg, false, exec);
    expect(exec.mock.calls.some(args => args.includes('push'))).toBe(false);
    expect(exec).toHaveBeenCalledWith('gh', 'release', 'create', 'v1.2.3',
      '--verify-tag', '--title', 'v1.2.3', '--generate-notes');
  });

  it('leaves a complete release alone', () => {
    const exec = vi.fn(() => sha);
    finishRelease(pkg, true, exec);
    expect(exec.mock.calls.map(args => args.slice(0, 3))).toEqual([
      ['git', 'rev-parse', 'HEAD'],
      ['git', 'tag', '--list'],
      ['git', 'rev-parse', 'refs/tags/v1.2.3^{commit}'],
      ['gh', 'release', 'view'],
    ]);
  });

  it('refuses to release an unrelated commit', () => {
    expect(() => finishRelease(pkg, false, cmd => cmd === 'npm' ? sha : 'b'.repeat(40)))
      .toThrow(/does not match/);
    expect(() => finishRelease(pkg, false, () => '')).toThrow(/Missing published commit/);
  });
});
