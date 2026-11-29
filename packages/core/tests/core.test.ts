import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computePlan,
  generateManifestFromRemote,
  getTemplateFlags,
  mergeEnvContent,
  parseYamlContent,
  serializeFlagsManifest,
  type FlagsManifest,
} from '../src/index.js';
import {
  FlagsmithApiClient,
  normalizeFlagsmithApiUrl,
  pingFlagsmithApi,
  type Environment,
  type Feature,
  type FeatureState,
} from '@repo/api-client';

test('YAML Parser - validates correct manifest', () => {
  const yaml = `
version: 1
project:
  id: 100
  name: "Test App"
flags:
  - key: test_feature
    description: "Sample flag"
    default_enabled: false
    environments:
      - name: dev
        enabled: true
`;
  const res = parseYamlContent(yaml);
  assert.equal(res.success, true);
  assert.equal(res.data?.flags.length, 1);
  assert.equal(res.data?.flags[0].key, 'test_feature');
  assert.equal(res.data?.flags[0].environments[0].name, 'dev');
  assert.equal(res.data?.flags[0].environments[0].enabled, true);
});

test('YAML Parser - catches duplicate environment overrides', () => {
  const yaml = `
version: 1
project:
  id: 100
flags:
  - key: test_feature
    environments:
      - name: production
        enabled: true
      - name: production
        enabled: false
`;
  const res = parseYamlContent(yaml);
  assert.equal(res.success, false);
  assert.ok(res.errors?.some((e) => e.includes("duplicate environment override for 'production'")));
});

test('YAML Parser - catches duplicate keys', () => {
  const yaml = `
version: 1
project:
  id: 100
flags:
  - key: dup_key
  - key: dup_key
`;
  const res = parseYamlContent(yaml);
  assert.equal(res.success, false);
  assert.ok(res.errors?.some((e) => e.includes("Duplicate flag key found: 'dup_key'")));
});

test('YAML Parser - accepts multivariate allocation below 100% for control remainder', () => {
  const yaml = `
version: 1
project:
  id: 100
flags:
  - key: cta_experiment
    type: MULTIVARIATE
    value: "Control"
    variants:
      - value: "A"
        percentage: 30
      - value: "B"
        percentage: 30
`;
  const res = parseYamlContent(yaml);
  assert.equal(res.success, true);
  assert.equal(res.data?.flags[0].value, 'Control');
  assert.equal(res.data?.flags[0].variants.length, 2);
});

test('YAML Parser - catches multivariate allocation over 100%', () => {
  const yaml = `
version: 1
project:
  id: 100
flags:
  - key: cta_experiment
    type: MULTIVARIATE
    value: "Control"
    variants:
      - value: "A"
        percentage: 60
      - value: "B"
        percentage: 60
`;
  const res = parseYamlContent(yaml);
  assert.equal(res.success, false);
  assert.ok(res.errors?.some((e) => e.includes('must not exceed 100%')));
});

test('YAML Parser - rejects a variant that duplicates the control value', () => {
  const yaml = `
version: 1
project:
  id: 100
flags:
  - key: cta_experiment
    type: MULTIVARIATE
    value: "Control"
    variants:
      - value: "Control"
        percentage: 50
`;
  const res = parseYamlContent(yaml);
  assert.equal(res.success, false);
  assert.ok(res.errors?.some((e) => e.includes('duplicates the control value')));
});

test('YAML Parser - rejects a MULTIVARIATE flag without challengers', () => {
  const yaml = `
version: 1
project:
  id: 100
flags:
  - key: empty_experiment
    type: MULTIVARIATE
    value: "Control"
`;
  const res = parseYamlContent(yaml);
  assert.equal(res.success, false);
  assert.ok(res.errors?.some((e) => e.includes('has no variants')));
});

test('YAML Parser - rejects variants on a STANDARD flag', () => {
  const yaml = `
version: 1
project:
  id: 100
flags:
  - key: simple_flag
    variants:
      - value: "A"
        percentage: 50
`;
  const res = parseYamlContent(yaml);
  assert.equal(res.success, false);
  assert.ok(res.errors?.some((e) => e.includes('set type: MULTIVARIATE')));
});

test('YAML Parser - parses and validates target_metric for experiments', () => {
  const yaml = `
version: 1
project:
  id: 100
flags:
  - key: search_v2
    type: MULTIVARIATE
    target_metric:
      name: search_clickthrough_rate
      description: "User clicked top-3 results"
      aggregation: occurrence
      direction: up
    variants:
      - value: "bm25"
        percentage: 40
      - value: "vector"
        percentage: 40
`;
  const res = parseYamlContent(yaml);
  assert.equal(res.success, true);
  assert.equal(res.data?.flags[0].target_metric?.name, 'search_clickthrough_rate');
  assert.equal(res.data?.flags[0].target_metric?.aggregation, 'occurrence');
  assert.equal(res.data?.flags[0].target_metric?.direction, 'up');
});

test('YAML Serializer - includes schema directive for IDE autocomplete', () => {
  const manifest: FlagsManifest = {
    version: 1,
    project: { id: 100 },
    flags: [],
  };
  const yaml = serializeFlagsManifest(manifest);
  assert.match(yaml, /^# yaml-language-server: \$schema=https:\/\/cdn\.jsdelivr\.net\//);
  assert.match(yaml, /# Run "fm diff" to preview/);
});

test('Templates - multivariate flags use challenger-only variants', () => {
  const environments: Environment[] = [
    { id: 1, name: 'Production', api_key: 'prod_key', project: 100 },
    { id: 2, name: 'Development', api_key: 'dev_key', project: 100 },
  ];

  for (const template of ['ai', 'saas', 'ecommerce'] as const) {
    const flags = getTemplateFlags(template, environments);
    const multivariateFlags = flags.filter((flag) => flag.type === 'MULTIVARIATE');

    assert.ok(multivariateFlags.length > 0, `${template} should include an experiment`);
    for (const flag of multivariateFlags) {
      assert.ok(flag.variants.length > 0, `${flag.key} should have a challenger`);
      assert.ok(
        flag.variants.reduce((sum, variant) => sum + variant.percentage, 0) <= 100,
        `${flag.key} allocations should leave room for the control`
      );
      assert.ok(
        flag.variants.every((variant) => variant.value !== flag.value),
        `${flag.key} should not repeat the control in variants`
      );
    }
  }
});

test('Templates - SaaS uses generic flags and a single challenger headline', () => {
  const environments: Environment[] = [
    { id: 1, name: 'Production', api_key: 'prod_key', project: 100 },
    { id: 2, name: 'Development', api_key: 'dev_key', project: 100 },
  ];
  const flags = getTemplateFlags('saas', environments);
  const keys = flags.map((flag) => flag.key);

  assert.ok(keys.includes('hero_headline'));
  assert.ok(keys.includes('email_verification_required'));
  assert.ok(keys.includes('team_invites_enabled'));
  assert.ok(!keys.includes('new_billing_portal'));
  assert.ok(!keys.includes('navigation_redesign'));

  const hero = flags.find((flag) => flag.key === 'hero_headline');
  assert.ok(hero);
  assert.equal(hero.value, 'Ship features faster');
  assert.deepEqual(hero.variants, [
    { value: 'Launch with confidence', percentage: 50 },
  ]);
  assert.equal(
    hero.environments.find((env) => env.name === 'Production')?.value,
    undefined
  );
});

test('Reconciler - detects new feature to create', () => {
  const manifest: FlagsManifest = {
    version: 1,
    project: { id: 100 },
    flags: [
      {
        key: 'new_flag',
        description: 'New feature',
        type: 'STANDARD',
        default_enabled: true,
        value: null,
        variants: [],
        environments: [],
        archived: false,
      },
    ],
  };

  const remoteFeatures: Feature[] = [];
  const remoteEnvs: Environment[] = [{ id: 1, name: 'production', api_key: 'prod_key', project: 100 }];
  const remoteStates = new Map<string, FeatureState[]>();

  const plan = computePlan(manifest, remoteFeatures, remoteEnvs, remoteStates);
  assert.equal(plan.creates.length, 1);
  assert.equal(plan.creates[0].key, 'new_flag');
  assert.equal(plan.summary.createCount, 1);
  assert.equal(plan.summary.totalChanges, 1);
});

test('Reconciler - creates multivariate feature with control and challenger options', () => {
  const manifest: FlagsManifest = {
    version: 1,
    project: { id: 100 },
    flags: [
      {
        key: 'hero_headline',
        description: '',
        type: 'MULTIVARIATE',
        default_enabled: true,
        value: 'Ship features faster',
        variants: [
          { value: 'Launch with confidence', percentage: 30 },
        ],
        environments: [],
        archived: false,
      },
    ],
  };

  const plan = computePlan(
    manifest,
    [],
    [{ id: 1, name: 'production', api_key: 'prod_key', project: 100 }],
    new Map()
  );

  assert.equal(plan.creates.length, 1);
  assert.equal(plan.creates[0].payload.initial_value, 'Ship features faster');
  assert.deepEqual(plan.creates[0].payload.multivariate_options, [
    {
      type: 'unicode',
      string_value: 'Launch with confidence',
      integer_value: null,
      boolean_value: null,
      default_percentage_allocation: 30,
    },
  ]);
});

test('Reconciler - detects environment override changes', () => {
  const manifest: FlagsManifest = {
    version: 1,
    project: { id: 100 },
    flags: [
      {
        key: 'existing_flag',
        description: '',
        type: 'STANDARD',
        default_enabled: false,
        value: null,
        variants: [],
        environments: [
          {
            name: 'production',
            enabled: true,
            value: 'v2',
          },
        ],
        archived: false,
      },
    ],
  };

  const remoteFeatures: Feature[] = [
    {
      id: 42,
      name: 'existing_flag',
      type: 'STANDARD',
      default_enabled: false,
      initial_value: null,
      description: '',
    },
  ];

  const remoteEnvs: Environment[] = [
    { id: 1, name: 'production', api_key: 'prod_key', project: 100 },
  ];

  const remoteStates = new Map<string, FeatureState[]>([
    [
      'production',
      [
        {
          id: 501,
          feature: 42,
          environment: 1,
          enabled: false, // live is disabled, YAML wants enabled: true
          feature_state_value: 'v1', // live is v1, YAML wants v2
        },
      ],
    ],
  ]);

  const plan = computePlan(manifest, remoteFeatures, remoteEnvs, remoteStates);
  assert.equal(plan.creates.length, 0);
  assert.equal(plan.envStateUpdates.length, 1);
  assert.equal(plan.envStateUpdates[0].flagKey, 'existing_flag');
  assert.equal(plan.envStateUpdates[0].environmentName, 'production');
  assert.equal(plan.envStateUpdates[0].payload.enabled, true);
  assert.equal(plan.envStateUpdates[0].payload.feature_state_value, 'v2');
});

test('Reconciler - pull produces named environments and challenger variants', () => {
  const remoteFeatures: Feature[] = [
    {
      id: 42,
      name: 'hero_headline',
      type: 'MULTIVARIATE',
      default_enabled: true,
      initial_value: 'Ship features faster',
      description: '',
      multivariate_options: [
        {
          type: 'unicode',
          string_value: 'Launch with confidence',
          integer_value: null,
          boolean_value: null,
          default_percentage_allocation: 30,
        },
      ],
    },
  ];
  const remoteEnvs: Environment[] = [
    { id: 1, name: 'Production', api_key: 'prod_key', project: 100 },
    { id: 2, name: 'Development', api_key: 'dev_key', project: 100 },
  ];
  const remoteStates = new Map<string, FeatureState[]>([
    [
      'Production',
      [
        {
          id: 501,
          feature: 42,
          environment: 1,
          enabled: true,
          feature_state_value: 'Ship features faster',
        },
      ],
    ],
    [
      'Development',
      [
        {
          id: 502,
          feature: 42,
          environment: 2,
          enabled: true,
          feature_state_value: 'Ship features faster (dev)',
        },
      ],
    ],
  ]);

  const manifest = generateManifestFromRemote(
    100,
    'Demo',
    remoteFeatures,
    remoteEnvs,
    remoteStates
  );

  assert.deepEqual(manifest.flags[0].environments, [
    { name: 'Production', enabled: true, value: 'Ship features faster' },
    { name: 'Development', enabled: true, value: 'Ship features faster (dev)' },
  ]);
  assert.deepEqual(manifest.flags[0].variants, [
    { value: 'Launch with confidence', percentage: 30 },
  ]);
});

test('Reconciler - environment value inherits flag value when omitted', () => {
  const manifest: FlagsManifest = {
    version: 1,
    project: { id: 100 },
    flags: [
      {
        key: 'hero_headline',
        description: '',
        type: 'STANDARD',
        default_enabled: true,
        value: 'Ship features faster',
        variants: [],
        environments: [
          {
            name: 'production',
            enabled: true,
          },
        ],
        archived: false,
      },
    ],
  };

  const remoteFeatures: Feature[] = [
    {
      id: 42,
      name: 'hero_headline',
      type: 'STANDARD',
      default_enabled: true,
      initial_value: 'Ship features faster',
      description: '',
    },
  ];
  const remoteEnvs: Environment[] = [
    { id: 1, name: 'production', api_key: 'prod_key', project: 100 },
  ];
  const remoteStates = new Map<string, FeatureState[]>([
    [
      'production',
      [
        {
          id: 501,
          feature: 42,
          environment: 1,
          enabled: true,
          feature_state_value: 'Old headline',
        },
      ],
    ],
  ]);

  const plan = computePlan(manifest, remoteFeatures, remoteEnvs, remoteStates);
  assert.equal(plan.envStateUpdates.length, 1);
  assert.equal(
    plan.envStateUpdates[0].payload.feature_state_value,
    'Ship features faster'
  );
});

  test('Reconciler - marks absent remote flags for deletion by default (1-to-1 mirror)', () => {
    const manifest: FlagsManifest = {
      version: 1,
      project: { id: 100 },
      flags: [],
    };

    const remoteFeatures: Feature[] = [
      {
        id: 88,
        name: 'stale_flag',
        type: 'STANDARD',
        default_enabled: true,
        initial_value: null,
        description: '',
      },
    ];

    // Default: 1-to-1 mirror marks absent remote flags for deletion
    const plan = computePlan(manifest, remoteFeatures, [], new Map());
    assert.equal(plan.deletions.length, 1);
    assert.equal(plan.deletions[0].key, 'stale_flag');
    assert.equal(plan.untracked.length, 0);

    // With prune: false (explicitly preserve untracked flags)
    const noPrunePlan = computePlan(manifest, remoteFeatures, [], new Map(), { prune: false });
    assert.equal(noPrunePlan.deletions.length, 0);
    assert.equal(noPrunePlan.untracked.length, 1);
    assert.equal(noPrunePlan.untracked[0].key, 'stale_flag');
  });

test('Reconciler - detects multivariate variant split change on existing feature', () => {
  const manifest: FlagsManifest = {
    version: 1,
    project: { id: 100 },
    flags: [
      {
        key: 'hero_headline',
        description: 'Landing test',
        type: 'MULTIVARIATE',
        default_enabled: true,
        value: 'Control',
        variants: [
          { value: 'Challenger A', percentage: 30 },
        ],
        environments: [],
        archived: false,
      },
    ],
  };

  const remoteFeatures: Feature[] = [
    {
      id: 42,
      name: 'hero_headline',
      type: 'MULTIVARIATE',
      default_enabled: true,
      initial_value: 'Control',
      description: 'Landing test',
      is_archived: false,
      multivariate_options: [
        {
          id: 901,
          type: 'unicode',
          string_value: 'Challenger A',
          integer_value: null,
          boolean_value: null,
          default_percentage_allocation: 50,
        },
      ],
    },
  ];

  const plan = computePlan(manifest, remoteFeatures, [], new Map());
  assert.equal(plan.updates.length, 1);
  assert.equal(plan.updates[0].key, 'hero_headline');
  const mvChange = plan.updates[0].changes.find((c) => c.property === 'multivariate_options');
  assert.ok(mvChange, 'Should record multivariate_options change');
  assert.equal(plan.updates[0].payload.multivariate_options?.[0].default_percentage_allocation, 30);
  assert.equal(plan.updates[0].payload.multivariate_options?.[0].id, 901, 'Should preserve existing option ID');
});

test('Reconciler - detects challenger variant added to existing multivariate feature', () => {
  const manifest: FlagsManifest = {
    version: 1,
    project: { id: 100 },
    flags: [
      {
        key: 'hero_headline',
        description: 'Landing test',
        type: 'MULTIVARIATE',
        default_enabled: true,
        value: 'Control',
        variants: [
          { value: 'Challenger A', percentage: 25 },
          { value: 'Challenger B', percentage: 25 },
        ],
        environments: [],
        archived: false,
      },
    ],
  };

  const remoteFeatures: Feature[] = [
    {
      id: 42,
      name: 'hero_headline',
      type: 'MULTIVARIATE',
      default_enabled: true,
      initial_value: 'Control',
      description: 'Landing test',
      is_archived: false,
      multivariate_options: [
        {
          id: 901,
          type: 'unicode',
          string_value: 'Challenger A',
          integer_value: null,
          boolean_value: null,
          default_percentage_allocation: 25,
        },
      ],
    },
  ];

  const plan = computePlan(manifest, remoteFeatures, [], new Map());
  assert.equal(plan.updates.length, 1);
  assert.equal(plan.updates[0].payload.multivariate_options?.length, 2);
  const newOpt = plan.updates[0].payload.multivariate_options?.find((o) => o.string_value === 'Challenger B');
  assert.ok(newOpt, 'New challenger should be in payload');
  assert.equal(newOpt?.id, undefined, 'New option should not have an existing id');
});

test('Reconciler - detects archived status change on existing feature', () => {
  const manifest: FlagsManifest = {
    version: 1,
    project: { id: 100 },
    flags: [
      {
        key: 'deprecated_flag',
        description: '',
        type: 'STANDARD',
        default_enabled: false,
        value: null,
        variants: [],
        environments: [],
        archived: true,
      },
    ],
  };

  const remoteFeatures: Feature[] = [
    {
      id: 77,
      name: 'deprecated_flag',
      type: 'STANDARD',
      default_enabled: false,
      initial_value: null,
      description: '',
      is_archived: false,
    },
  ];

  const plan = computePlan(manifest, remoteFeatures, [], new Map());
  assert.equal(plan.updates.length, 1);
  assert.equal(plan.updates[0].payload.is_archived, true);
  const archiveChange = plan.updates[0].changes.find((c) => c.property === 'is_archived');
  assert.deepEqual(archiveChange, { property: 'is_archived', from: false, to: true });
});

test('Reconciler - detects experiment metric creation and update across environments', () => {
  const manifest: FlagsManifest = {
    version: 1,
    project: { id: 100 },
    flags: [
      {
        key: 'pricing_experiment',
        description: 'A/B test pricing',
        type: 'MULTIVARIATE',
        default_enabled: true,
        value: 'control',
        target_metric: {
          name: 'signup_completed',
          description: 'Visitor completed signup',
          aggregation: 'occurrence',
          direction: 'up',
        },
        variants: [
          { value: 'variant_b', percentage: 50 },
        ],
        environments: [],
        archived: false,
      },
    ],
  };

  const remoteEnvs: Environment[] = [
    { id: 1, name: 'Production', api_key: 'prod_key', project: 100 },
    { id: 2, name: 'Development', api_key: 'dev_key', project: 100 },
  ];

  // Production has existing metric with outdated direction 'down'
  // Development has NO metrics yet
  const remoteMetrics = new Map([
    [
      'Production',
      [
        {
          id: 801,
          name: 'signup_completed',
          description: 'Visitor completed signup',
          aggregation: 'occurrence' as const,
          direction: 'down' as const,
          definition: { version: 1, event: 'signup_completed' },
        },
      ],
    ],
    ['Development', []],
  ]);

  const plan = computePlan(manifest, [], remoteEnvs, new Map(), {
    remoteMetricsByEnv: remoteMetrics,
  });

  // Development needs creation
  assert.equal(plan.metricCreates.length, 1);
  assert.equal(plan.metricCreates[0].environmentName, 'Development');
  assert.equal(plan.metricCreates[0].metric.name, 'signup_completed');

  // Production needs update (direction changed from down to up)
  assert.equal(plan.metricUpdates.length, 1);
  assert.equal(plan.metricUpdates[0].environmentName, 'Production');
  assert.equal(plan.metricUpdates[0].metricId, 801);
  assert.deepEqual(plan.metricUpdates[0].changes[0], {
    property: 'direction',
    from: 'down',
    to: 'up',
  });
});

test('API Client - normalizeFlagsmithApiUrl sanitizes domains, localhost, and /api/v1 suffixes', () => {
  assert.equal(normalizeFlagsmithApiUrl(), 'https://api.flagsmith.com/api/v1');
  assert.equal(normalizeFlagsmithApiUrl('   '), 'https://api.flagsmith.com/api/v1');
  assert.equal(normalizeFlagsmithApiUrl('http://localhost:8000'), 'http://localhost:8000/api/v1');
  assert.equal(normalizeFlagsmithApiUrl('http://localhost:8000/'), 'http://localhost:8000/api/v1');
  assert.equal(normalizeFlagsmithApiUrl('localhost:8000'), 'http://localhost:8000/api/v1');
  assert.equal(normalizeFlagsmithApiUrl('127.0.0.1:8000/api'), 'http://127.0.0.1:8000/api/v1');
  assert.equal(normalizeFlagsmithApiUrl('flags.mycompany.com'), 'https://flags.mycompany.com/api/v1');
  assert.equal(normalizeFlagsmithApiUrl('https://flags.mycompany.com/api/v1/'), 'https://flags.mycompany.com/api/v1');
  assert.equal(normalizeFlagsmithApiUrl('https://flags.mycompany.com/subpath/'), 'https://flags.mycompany.com/subpath/api/v1');
  assert.equal(normalizeFlagsmithApiUrl('https://flags.mycompany.com/subpath/api/v1'), 'https://flags.mycompany.com/subpath/api/v1');

  assert.throws(() => normalizeFlagsmithApiUrl('ftp://flags.mycompany.com'));
  assert.throws(() => normalizeFlagsmithApiUrl('not a url'));
  assert.throws(() => normalizeFlagsmithApiUrl('abc'));
});

test('API Client - pingFlagsmithApi verifies Flagsmith headers/JSON and rejects non-Flagsmith endpoints', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ detail: 'Authentication credentials were not provided.' }), {
        status: 401,
        headers: {
          'content-type': 'application/json',
          'flagsmith-version': '2.295.2',
        },
      });
    const okRes = await pingFlagsmithApi('http://localhost:8000');
    assert.equal(okRes.ok, true);
    assert.equal(okRes.url, 'http://localhost:8000/api/v1');
    assert.equal(okRes.version, '2.295.2');

    globalThis.fetch = async () =>
      new Response('<html>Not Found</html>', {
        status: 404,
        headers: { 'content-type': 'text/html' },
      });
    const htmlRes = await pingFlagsmithApi('https://example.com');
    assert.equal(htmlRes.ok, false);
    assert.match(htmlRes.reason || '', /404/);

    globalThis.fetch = async () => {
      throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    };
    const netRes = await pingFlagsmithApi('http://localhost:9999');
    assert.equal(netRes.ok, false);
    assert.match(netRes.reason || '', /ECONNREFUSED/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Env Helper - mergeEnvContent preserves unrelated vars and updates/appends Flagsmith keys', () => {
  const existing = [
    '# App config',
    'DATABASE_URL=postgres://localhost/app',
    'FLAGSMITH_API_KEY=old_key',
    'STRIPE_SECRET=sk_test_123',
    '',
  ].join('\n');

  const merged = mergeEnvContent(existing, {
    FLAGSMITH_API_KEY: 'new_key',
    FLAGSMITH_API_URL: 'http://localhost:8000/api/v1',
    FLAGSMITH_PROJECT_ID: '1',
  });

  assert.equal(
    merged,
    [
      '# App config',
      'DATABASE_URL=postgres://localhost/app',
      'FLAGSMITH_API_KEY=new_key',
      'STRIPE_SECRET=sk_test_123',
      'FLAGSMITH_API_URL=http://localhost:8000/api/v1',
      'FLAGSMITH_PROJECT_ID=1',
      '',
    ].join('\n')
  );

  // Fresh file
  assert.equal(
    mergeEnvContent('', { FLAGSMITH_API_KEY: 'abc', FLAGSMITH_PROJECT_ID: '2' }),
    'FLAGSMITH_API_KEY=abc\nFLAGSMITH_PROJECT_ID=2\n'
  );
});

test('API Client - FlagsmithApiClient retries transient socket errors and falls back to 127.0.0.1 for localhost', async () => {
  const originalFetch = globalThis.fetch;
  const seenUrls: string[] = [];
  try {
    globalThis.fetch = async (input: any) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('localhost')) {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } });
      }
      return new Response(JSON.stringify([{ id: 1, name: 'cli' }]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    const client = new FlagsmithApiClient({
      apiKey: '8980bacaae337f66b38a06c65572d9f9273507a9',
      baseUrl: 'http://localhost:8000',
    });
    const projects = await client.getProjects();
    assert.equal(projects.length, 1);
    assert.equal(projects[0].name, 'cli');
    assert.ok(seenUrls.some((u) => u.startsWith('http://127.0.0.1:8000/api/v1/projects/')));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
