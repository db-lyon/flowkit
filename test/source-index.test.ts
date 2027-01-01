import { describe, expect, it, vi } from 'vitest';
import { SourceIndex, dependentKeys, searchSources } from '../src/index.js';

describe('incremental source snapshots', () => {
  it('parses only changed paths, drops removed items and preserves snapshot order', () => {
    const index = new SourceIndex<string>();
    const parse = vi.fn((path: string, text: string) => text.split(',').map(item => path + item));
    index.update(new Map([['a', '1,2'], ['b', '3'], ['c', '4']]), parse);
    expect(index.values()).toEqual(['a1', 'a2', 'b3', 'c4']);
    parse.mockClear();
    index.update(new Map([['c', '4'], ['a', '5'], ['d', '4']]), parse);
    expect(parse.mock.calls).toEqual([['a', '5'], ['d', '4']]);
    expect(index.values()).toEqual(['c4', 'a5', 'd4']);
    index.update(new Map(), parse);
    expect(index.values()).toEqual([]);
  });

  it('publishes no partial changes when a parser fails', () => {
    const index = new SourceIndex<string>();
    index.update(new Map([['a', 'old']]), (_, text) => [text]);
    expect(() => index.update(new Map([['a', 'new'], ['b', 'bad']]), (_, text) => {
      if (text === 'bad') throw new Error('bad input');
      return [text];
    })).toThrow('bad input');
    expect(index.values()).toEqual(['old']);
  });
});

describe('source search', () => {
  const fields = (word: string) => [word];
  it('ranks whole fields, tokens, prefixes, substrings and typos, keeping only top matches', () => {
    const items = ['remindr', 'prereminder', 'reminders', 'sendReminder', 'Reminder'];
    const index = new SourceIndex<string>();
    index.update(new Map([['a', '']]), () => items);
    expect(index.search('reminder', fields, 5)).toEqual([...items].reverse());
    expect(searchSources(items, 'reminder', fields, 2)).toEqual(['Reminder', 'sendReminder']);
    expect(items[0]).toBe('remindr');
  });

  it('handles acronyms, camel case, separators, case and terms split across fields', () => {
    const values = [{ name: 'XMLParser', path: 'café/menu_item' }, { name: 'Parser', path: 'menu' }];
    const select = (item: typeof values[number]) => [item.name, item.path];
    expect(searchSources(values, 'XML parser CAFÉ item', select, 3)).toEqual([values[0]]);
    expect(searchSources(values, 'xmlparser', select, 3)).toEqual([values[0]]);
    expect(searchSources(values, 'parser missing', select, 3)).toEqual([]);
  });

  it('accepts single edits for longer terms and keeps ties in source order', () => {
    const variants = ['reminder', 'remindr', 'remander', 'remidner', 'remindeqr', 'unrelated'];
    expect(searchSources(variants, 'reminder', fields, 4)).toEqual(variants.slice(0, 4));
    expect(searchSources(variants, 'reminder', fields, 7)).toEqual(variants.slice(0, 5));
    expect(searchSources(['car'], 'cat', fields, 1)).toEqual([]);
  });

  it('returns no matches for invalid limits or empty queries', () => {
    for (const limit of [0, -1, 0.5, Infinity, NaN]) expect(searchSources(['a'], 'a', fields, limit)).toEqual([]);
    expect(searchSources(['a'], '   ', fields, 1)).toEqual([]);
  });
});

describe('dependent keys', () => {
  const edges = new Map([
    ['a', ['target', 'target']], ['b', ['target']], ['c', ['a', 'b']],
    ['target', ['c', 'target', 'external']], ['d', ['c']],
  ]);

  it('follows only incoming edges by distance and deduplicates cycles and diamonds', () => {
    expect(dependentKeys('target', edges, 1)).toEqual(['a', 'b']);
    expect(dependentKeys('target', edges, 2)).toEqual(['a', 'b', 'c']);
    expect(dependentKeys('target', edges, 100)).toEqual(['a', 'b', 'c', 'd']);
    expect(dependentKeys('external', edges, 1)).toEqual(['target']);
    expect(dependentKeys('target', edges, 0)).toEqual([]);
    expect(dependentKeys('missing', edges, 1)).toEqual([]);
  });
});
