import { expect } from 'chai';
import { toIso } from '../../src/modules/shared/mappers.js';

describe('shared mappers', () => {
  it('formats Date, string, and numeric SQLite timestamps as ISO strings', () => {
    expect(toIso(new Date('2026-05-11T18:10:02.000Z'))).to.equal('2026-05-11T18:10:02.000Z');
    expect(toIso('2026-05-11T18:10:02.000Z')).to.equal('2026-05-11T18:10:02.000Z');
    expect(toIso(1781201399000)).to.equal('2026-06-11T18:09:59.000Z');
    expect(toIso('1781201399000')).to.equal('2026-06-11T18:09:59.000Z');
  });
});
