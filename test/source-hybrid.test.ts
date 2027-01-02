import { expect, it } from 'vitest';
import { rankHybrid, retrievalText } from '../src/source-hybrid.js';

it('formats EmbeddingGemma retrieval prompts only for the named model', () => {
  for (const name of ['embeddinggemma', 'EmbeddingGemma:latest', 'EMBEDDINGGEMMA:300m']) {
    const text = retrievalText(name);
    expect(text.query('renewal')).toBe('task: search result | query: renewal');
    expect(text.document('Date', 'details')).toBe('title: Date | text: details');
    expect(text.document('', 'details')).toBe('title: none | text: details');
  }
  const other = retrievalText('embeddinggemma-custom');
  expect(other.query('renewal')).toBe('renewal');
  expect(other.document('Date', 'details')).toBe('Date\ndetails');
  expect(other.document('', 'details')).toBe('details');
  expect(other.document('Date', '')).toBe('Date');
});

it('keeps weak word overlap below a stronger semantic match', () => {
  const hits = [{ item: 'date', score: 0.3 }, { item: 'expiry', score: 0.5 }, { item: 'date of renewal', score: 0.2 }];
  const ranked = rankHybrid(hits, 'renewal date', item => [item], 3);
  expect(ranked.map(hit => hit.item)).toEqual(['date of renewal', 'expiry', 'date']);
  expect(ranked.map(hit => hit.rankScore)).toEqual([0.7, 0.5, 0.425]);
});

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
