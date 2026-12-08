import { describe, expect, it } from 'vitest';

import { ConfirmStore } from './confirm.js';

describe('ConfirmStore', () => {
  it('accepts a token once, for the same token/tool/args', () => {
    const store = new ConfirmStore();
    const ct = store.issue('tok', 'synapse_trash_page', { pageId: 'p1' });
    expect(ct.startsWith('ct_')).toBe(true);
    expect(store.consume(ct, 'tok', 'synapse_trash_page', { pageId: 'p1' })).toBe('ok');
    expect(store.consume(ct, 'tok', 'synapse_trash_page', { pageId: 'p1' })).toBe('unknown');
  });

  it('ignores argument key order but not argument values', () => {
    const store = new ConfirmStore();
    const a = store.issue('tok', 't', { x: 1, y: { b: 2, a: 1 } });
    expect(store.consume(a, 'tok', 't', { y: { a: 1, b: 2 }, x: 1 })).toBe('ok');
    const b = store.issue('tok', 't', { x: 1 });
    expect(store.consume(b, 'tok', 't', { x: 2 })).toBe('mismatch');
  });

  it('is bound to the API token and the tool', () => {
    const store = new ConfirmStore();
    const a = store.issue('tok', 't', {});
    expect(store.consume(a, 'other', 't', {})).toBe('mismatch');
    const b = store.issue('tok', 't', {});
    expect(store.consume(b, 'tok', 'other_tool', {})).toBe('mismatch');
  });

  it('burns the token even on a mismatch', () => {
    const store = new ConfirmStore();
    const ct = store.issue('tok', 't', { x: 1 });
    expect(store.consume(ct, 'tok', 't', { x: 2 })).toBe('mismatch');
    expect(store.consume(ct, 'tok', 't', { x: 1 })).toBe('unknown');
  });

  it('expires after its TTL', () => {
    const store = new ConfirmStore(60_000);
    const ct = store.issue('tok', 't', {}, 1_000);
    expect(store.consume(ct, 'tok', 't', {}, 61_000)).toBe('expired');
  });
});
