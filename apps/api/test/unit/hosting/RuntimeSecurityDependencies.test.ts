import { createRequire } from 'node:module';
import { expect } from 'chai';
import type * as IpAddress from 'ip-address';
import type * as Yaml from 'js-yaml';
import type moment from 'moment';

const require = createRequire(import.meta.url);

describe('Runtime security dependency compatibility', () => {
  it('preserves IP classification while rejecting cross-family subnet membership', () => {
    const limiterRequire = createRequire(require.resolve('express-rate-limit'));
    const { Address4, Address6 } = limiterRequire('ip-address') as typeof IpAddress;
    expect(new Address4('192.0.2.1').isInSubnet(new Address4('192.0.2.0/24'))).to.equal(true);
    expect(new Address6('fe80::1').isLinkLocal()).to.equal(true);
    expect(new Address6('febf::1').isLinkLocal()).to.equal(true);
    expect(new Address6('::1').isInSubnet(new Address4('127.0.0.0/8'))).to.equal(false);
    expect(Address6.isValid('%'.repeat(512) + '\n')).to.equal(false);
  });

  it('preserves ordinary brace expansion and leaves excessive rewrites literal', () => {
    const { expand } = require('brace-expansion') as { expand: (pattern: string) => string[] };
    expect(expand('{a,b}{1..2}')).to.deep.equal(['a1', 'a2', 'b1', 'b2']);
    const excessiveRewrites = '{a}' + '}'.repeat(2000) + ',z}';
    expect(expand(excessiveRewrites)).to.deep.equal([excessiveRewrites]);
  });

  it('preserves YAML configuration values and rejects excessive merge sources', () => {
    const configurationRequire = createRequire(require.resolve('@billing/config'));
    const yaml = configurationRequire('js-yaml') as typeof Yaml;
    expect(yaml.load('fixture: true\ncount: 8\n')).to.deep.equal({ fixture: true, count: 8 });
    expect(() => yaml.load('empty: &empty {}\nmerged:\n  <<: [*empty, *empty]\n', {
      schema: yaml.YAML11_SCHEMA, maxTotalMergeKeys: 1
    })).to.throw();
  });

  it('preserves the UTC date formatting used by log rotation', () => {
    const rotationRequire = createRequire(require.resolve('file-stream-rotator'));
    const installedMoment = rotationRequire('moment') as typeof moment;
    expect(installedMoment.utc('2026-10-24T12:34:56Z').format('YYYY-MM-DD-HH')).to.equal('2026-10-24-12');
  });
});
