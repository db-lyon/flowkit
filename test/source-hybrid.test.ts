import { expect, it } from 'vitest';
import { rankHybrid } from '../src/source-hybrid.js';

it('prioritizes an exact name over other labels and perfect semantic matches without modifying cosine scores', () => {
  const hits = [
    { item: ['Billing', 'API renewal date'], score: 1 },
    { item: ['APIRenewalDate'], score: -1 },
    { item: ['NextBilling'], score: 1 },
  ];
  const ranked = rankHybrid(hits, 'api_renewal.date', item => item, 2);
  expect(ranked.map(hit => hit.item)).toEqual([hits[1].item, hits[0].item]);
  expect(ranked[0].score).toBe(-1);
  expect(ranked[0].rankScore).toBeGreaterThan(ranked[1].rankScore);
  expect(hits[0].item[0]).toBe('Billing');
});

it('boosts phrases and partial terms while retaining semantic results and stable ties', () => {
  const hits = ['expire', 'date renewed', 'date renewal', 'next renewal date', 'expiration', 'update'].map(
    item => ({ item, score: 0.4 }));
  const ranked = rankHybrid(hits, 'renewal date', item => [item], 6);
  expect(ranked.map(hit => hit.item)).toEqual(['next renewal date', 'date renewal', 'date renewed', 'expire', 'expiration', 'update']);
  expect(ranked[2].rankScore).toBeGreaterThan(0.4);
  expect(ranked[3].rankScore).toBe(0.4);
});

it('uses only cosine scores when no lexical terms remain and rejects invalid scores', () => {
  const hits = [{ item: 'one', score: 0 }, { item: 'two', score: 0.8 }];
  expect(rankHybrid(hits, '', item => [item], 1)).toEqual([{ ...hits[1], rankScore: 0.8 }]);
  expect(rankHybrid(hits, 'two', item => [item], 0)).toEqual([]);
  expect(() => rankHybrid([{ item: 'test', score: NaN }], 'test', item => [item], 1)).toThrow(/cosine/);
});
