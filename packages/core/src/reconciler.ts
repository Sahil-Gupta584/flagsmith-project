import type {
  CreateFeaturePayload,
  Environment,
  ExperimentMetricEntity,
  Feature,
  FeatureState,
  MultivariateOption,
  UpdateFeaturePayload,
  UpdateFeatureStatePayload,
} from '@repo/api-client';
import type { ExperimentMetric, FlagDefinition, FlagsManifest } from './schema.js';

export interface FeatureCreateAction {
  payload: CreateFeaturePayload;
  key: string;
  flagDef: FlagDefinition;
}

export interface FeatureUpdateAction {
  featureId: number;
  key: string;
  payload: UpdateFeaturePayload;
  changes: {
    property: string;
    from: any;
    to: any;
  }[];
}

export interface EnvironmentStateUpdateAction {
  featureStateId: number;
  featureId: number;
  flagKey: string;
  environmentName: string;
  environmentApiKey: string;
  payload: UpdateFeatureStatePayload;
  changes: {
    property: string;
    from: any;
    to: any;
  }[];
}

export interface FeatureDeleteAction {
  featureId: number;
  key: string;
}

export interface UntrackedFeature {
  featureId: number;
  key: string;
}

export interface MetricCreateAction {
  environmentName: string;
  environmentApiKey: string;
  metric: ExperimentMetric;
}

export interface MetricUpdateAction {
  metricId: number;
  environmentName: string;
  environmentApiKey: string;
  metric: ExperimentMetric;
  changes: {
    property: string;
    from: any;
    to: any;
  }[];
}

export interface ReconciliationPlan {
  projectId: number;
  creates: FeatureCreateAction[];
  updates: FeatureUpdateAction[];
  envStateUpdates: EnvironmentStateUpdateAction[];
  deletions: FeatureDeleteAction[];
  untracked: UntrackedFeature[];
  metricCreates: MetricCreateAction[];
  metricUpdates: MetricUpdateAction[];
  summary: {
    totalChanges: number;
    createCount: number;
    updateCount: number;
    envUpdateCount: number;
    deleteCount: number;
    untrackedCount: number;
    metricCreateCount: number;
    metricUpdateCount: number;
  };
}

function getOptionValue(opt: MultivariateOption): string | number | boolean | null {
  if (opt.string_value !== null && opt.string_value !== undefined) return opt.string_value;
  if (opt.integer_value !== null && opt.integer_value !== undefined) return opt.integer_value;
  if (opt.boolean_value !== null && opt.boolean_value !== undefined) return opt.boolean_value;
  return null;
}

function buildOptionPayload(
  v: { value: string | number | boolean | null; percentage: number },
  existingId?: number
): MultivariateOption {
  return {
    ...(existingId ? { id: existingId } : {}),
    type: typeof v.value === 'number' ? 'int' : typeof v.value === 'boolean' ? 'bool' : 'unicode',
    string_value: typeof v.value === 'string' ? v.value : null,
    integer_value: typeof v.value === 'number' ? v.value : null,
    boolean_value: typeof v.value === 'boolean' ? v.value : null,
    default_percentage_allocation: v.percentage,
  };
}

export function computePlan(
  manifest: FlagsManifest,
  remoteFeatures: Feature[],
  remoteEnvironments: Environment[],
  remoteStatesByEnv: Map<string, FeatureState[]>,
  options: {
    prune?: boolean;
    remoteMetricsByEnv?: Map<string, ExperimentMetricEntity[]>;
  } = {}
): ReconciliationPlan {
  const creates: FeatureCreateAction[] = [];
  const updates: FeatureUpdateAction[] = [];
  const envStateUpdates: EnvironmentStateUpdateAction[] = [];
  const deletions: FeatureDeleteAction[] = [];
  const untracked: UntrackedFeature[] = [];

  const remoteFeatureMap = new Map<string, Feature>();
  for (const f of remoteFeatures) {
    remoteFeatureMap.set(f.name, f);
  }

  const yamlFeatureMap = new Map<string, FlagDefinition>();
  for (const f of manifest.flags) {
    yamlFeatureMap.set(f.key, f);
  }

  // 1. Determine Creates and Feature Updates
  for (const flagDef of manifest.flags) {
    const remote = remoteFeatureMap.get(flagDef.key);

    if (!remote) {
      // Must CREATE this feature
      const multivariate_options: MultivariateOption[] =
        flagDef.type === 'MULTIVARIATE' && flagDef.variants
          ? flagDef.variants.map((v) => ({
            type: typeof v.value === 'number' ? 'int' : typeof v.value === 'boolean' ? 'bool' : 'unicode',
            string_value: typeof v.value === 'string' ? v.value : null,
            integer_value: typeof v.value === 'number' ? v.value : null,
            boolean_value: typeof v.value === 'boolean' ? v.value : null,
            default_percentage_allocation: v.percentage,
          }))
          : [];

      creates.push({
        key: flagDef.key,
        flagDef,
        payload: {
          name: flagDef.key,
          description: flagDef.description || '',
          type: flagDef.type || 'STANDARD',
          default_enabled: flagDef.default_enabled ?? false,
          initial_value: flagDef.value ?? null,
          multivariate_options,
        },
      });
    } else {
      // Check for updates to the feature base definition
      const changes: { property: string; from: any; to: any }[] = [];
      const payload: UpdateFeaturePayload = {};

      if (flagDef.description !== undefined && flagDef.description !== remote.description) {
        changes.push({
          property: 'description',
          from: remote.description,
          to: flagDef.description,
        });
        payload.description = flagDef.description;
      }

      if (
        flagDef.default_enabled !== undefined &&
        flagDef.default_enabled !== remote.default_enabled
      ) {
        changes.push({
          property: 'default_enabled',
          from: remote.default_enabled,
          to: flagDef.default_enabled,
        });
        payload.default_enabled = flagDef.default_enabled;
      }

      // Check is_archived / archived
      const desiredArchived = Boolean(flagDef.archived);
      const remoteArchived = Boolean(remote.is_archived);
      if (flagDef.archived !== undefined && desiredArchived !== remoteArchived) {
        changes.push({
          property: 'is_archived',
          from: remoteArchived,
          to: desiredArchived,
        });
        payload.is_archived = desiredArchived;
      }

      // Check initial_value / control value
      if (flagDef.value !== undefined && flagDef.value !== remote.initial_value) {
        changes.push({
          property: 'initial_value',
          from: remote.initial_value,
          to: flagDef.value,
        });
        payload.initial_value = flagDef.value;
      }

      // Check multivariate_options (variants and allocation splits)
      if (flagDef.type === 'MULTIVARIATE') {
        const remoteOptions = remote.multivariate_options || [];
        const desiredVariants = flagDef.variants || [];

        let optionsChanged = remoteOptions.length !== desiredVariants.length;
        if (!optionsChanged) {
          for (const v of desiredVariants) {
            const match = remoteOptions.find((o) => getOptionValue(o) === v.value);
            if (!match || Math.abs(match.default_percentage_allocation - v.percentage) > 0.001) {
              optionsChanged = true;
              break;
            }
          }
        }

        if (optionsChanged) {
          const newMultivariateOptions: MultivariateOption[] = desiredVariants.map((v) => {
            const match = remoteOptions.find((o) => getOptionValue(o) === v.value);
            return buildOptionPayload(v, match?.id);
          });

          changes.push({
            property: 'multivariate_options',
            from: remoteOptions.map((o) => ({
              value: getOptionValue(o),
              percentage: o.default_percentage_allocation,
            })),
            to: desiredVariants.map((v) => ({
              value: v.value,
              percentage: v.percentage,
            })),
          });
          payload.multivariate_options = newMultivariateOptions;
        }
      }

      if (changes.length > 0) {
        updates.push({
          featureId: remote.id,
          key: flagDef.key,
          payload,
          changes,
        });
      }

      // Check environment overrides for this existing feature
      for (const env of remoteEnvironments) {
        const envOverride = flagDef.environments.find((item) => item.name === env.name);
        if (!envOverride) continue;

        const liveStates = remoteStatesByEnv.get(env.name) || [];
        const liveState = liveStates.find((s) => s.feature === remote.id);

        if (liveState) {
          const envChanges: { property: string; from: any; to: any }[] = [];
          const statePayload: UpdateFeatureStatePayload = {};

          if (liveState.enabled !== envOverride.enabled) {
            envChanges.push({
              property: 'enabled',
              from: liveState.enabled,
              to: envOverride.enabled,
            });
            statePayload.enabled = envOverride.enabled;
          }

          const desiredValue =
            envOverride.value !== undefined ? envOverride.value : (flagDef.value ?? null);

          if (liveState.feature_state_value !== desiredValue) {
            envChanges.push({
              property: 'value',
              from: liveState.feature_state_value,
              to: desiredValue,
            });
            statePayload.feature_state_value = desiredValue;
          }

          if (envChanges.length > 0) {
            envStateUpdates.push({
              featureStateId: liveState.id,
              featureId: remote.id,
              flagKey: flagDef.key,
              environmentName: env.name,
              environmentApiKey: env.api_key,
              payload: statePayload,
              changes: envChanges,
            });
          }
        }
      }
    }
  }

  // 2. Identify Remote Features to Delete (Default 1-to-1 Mirror, or Untracked if prune: false)
  const shouldPrune = options.prune !== false;
  for (const remote of remoteFeatures) {
    if (!yamlFeatureMap.has(remote.name)) {
      if (shouldPrune) {
        deletions.push({
          featureId: remote.id,
          key: remote.name,
        });
      } else {
        untracked.push({
          featureId: remote.id,
          key: remote.name,
        });
      }
    }
  }

  // 3. Reconcile Experiment Metrics across environments
  const metricCreates: MetricCreateAction[] = [];
  const metricUpdates: MetricUpdateAction[] = [];

  const desiredMetrics = new Map<string, ExperimentMetric>();
  for (const f of manifest.flags) {
    if (f.target_metric) {
      desiredMetrics.set(f.target_metric.name, f.target_metric);
    }
  }

  if (desiredMetrics.size > 0 && options.remoteMetricsByEnv) {
    for (const env of remoteEnvironments) {
      const liveMetrics = options.remoteMetricsByEnv.get(env.name) || [];
      const liveMetricMap = new Map<string, ExperimentMetricEntity>();
      for (const m of liveMetrics) {
        liveMetricMap.set(m.name, m);
      }

      for (const [metricName, metricDef] of desiredMetrics) {
        const live = liveMetricMap.get(metricName);
        if (!live) {
          metricCreates.push({
            environmentName: env.name,
            environmentApiKey: env.api_key,
            metric: metricDef,
          });
        } else {
          const metricChanges: { property: string; from: any; to: any }[] = [];
          if (metricDef.description && metricDef.description !== (live.description || '')) {
            metricChanges.push({
              property: 'description',
              from: live.description,
              to: metricDef.description,
            });
          }
          if (metricDef.aggregation && metricDef.aggregation !== live.aggregation) {
            metricChanges.push({
              property: 'aggregation',
              from: live.aggregation,
              to: metricDef.aggregation,
            });
          }
          if (metricDef.direction && metricDef.direction !== live.direction) {
            metricChanges.push({
              property: 'direction',
              from: live.direction,
              to: metricDef.direction,
            });
          }

          if (metricChanges.length > 0) {
            metricUpdates.push({
              metricId: live.id,
              environmentName: env.name,
              environmentApiKey: env.api_key,
              metric: metricDef,
              changes: metricChanges,
            });
          }
        }
      }
    }
  }

  const totalChanges =
    creates.length +
    updates.length +
    envStateUpdates.length +
    deletions.length +
    metricCreates.length +
    metricUpdates.length;

  return {
    projectId: manifest.project.id,
    creates,
    updates,
    envStateUpdates,
    deletions,
    untracked,
    metricCreates,
    metricUpdates,
    summary: {
      totalChanges,
      createCount: creates.length,
      updateCount: updates.length,
      envUpdateCount: envStateUpdates.length,
      deleteCount: deletions.length,
      untrackedCount: untracked.length,
      metricCreateCount: metricCreates.length,
      metricUpdateCount: metricUpdates.length,
    },
  };
}

export function generateManifestFromRemote(
  projectId: number,
  projectName: string,
  remoteFeatures: Feature[],
  remoteEnvironments: Environment[],
  remoteStatesByEnv: Map<string, FeatureState[]>,
  remoteMetricsByEnv?: Map<string, ExperimentMetricEntity[]>
): FlagsManifest {
  const allMetrics = new Map<string, ExperimentMetricEntity>();
  if (remoteMetricsByEnv) {
    for (const metrics of remoteMetricsByEnv.values()) {
      for (const m of metrics) {
        if (!allMetrics.has(m.name)) {
          allMetrics.set(m.name, m);
        }
      }
    }
  }

  const flags: FlagDefinition[] = remoteFeatures.map((f) => {
    const environments: FlagDefinition['environments'] = [];

    for (const env of remoteEnvironments) {
      const states = remoteStatesByEnv.get(env.name) || [];
      const st = states.find((s) => s.feature === f.id);
      if (st) {
        environments.push({
          name: env.name,
          enabled: st.enabled,
          value: st.feature_state_value ?? null,
        });
      }
    }

    let target_metric: FlagDefinition['target_metric'] = undefined;
    if (f.type === 'MULTIVARIATE' && allMetrics.size > 0) {
      const matchedMetric =
        allMetrics.get(f.name) ||
        Array.from(allMetrics.values()).find((m) => m.definition?.event === f.name) ||
        (allMetrics.size === 1 ? Array.from(allMetrics.values())[0] : undefined);

      if (matchedMetric) {
        target_metric = {
          name: matchedMetric.name,
          description: matchedMetric.description || undefined,
          aggregation: matchedMetric.aggregation,
          direction: matchedMetric.direction,
        };
      }
    }

    return {
      key: f.name,
      description: f.description || '',
      type: f.type || 'STANDARD',
      default_enabled: f.default_enabled,
      value: f.initial_value ?? null,
      target_metric,
      variants: (f.multivariate_options ?? []).map((option) => ({
        value: option.string_value ?? option.integer_value ?? option.boolean_value ?? null,
        percentage: option.default_percentage_allocation,
      })),
      environments,
      archived: f.is_archived || false,
    };
  });

  return {
    version: 1,
    project: {
      id: projectId,
      name: projectName,
    },
    flags,
  };
}

