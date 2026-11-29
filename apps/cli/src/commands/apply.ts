import pc from 'picocolors';
import {
  computePlan,
  readFlagsManifest,
} from '@repo/core';
import { formatPlan } from '../ui/diff-formatter.js';
import { promptApplyConfirmation } from '../ui/prompts.js';
import { ensureProjectLinked } from '../utils/ensure-project.js';
import { getApiClient, type ClientCliOptions } from '../utils/get-client.js';

export interface ApplyCommandOptions extends ClientCliOptions {
  file?: string;
  dryRun?: boolean;
  force?: boolean;
  yes?: boolean;
  prune?: boolean;
}

export async function applyCommand(options: ApplyCommandOptions = {}): Promise<void> {
  const filePath = options.file || 'flagsmith.yaml';

  const manifestResult = await readFlagsManifest(filePath);
  if (!manifestResult.success || !manifestResult.data) {
    console.error(pc.red(`\n✖ Invalid manifest in '${filePath}':`));
    for (const err of manifestResult.errors || []) {
      console.error(pc.red(`  • ${err}`));
    }
    process.exit(1);
  }

  const manifest = manifestResult.data;
  const client = await getApiClient({
    ...options,
    nonInteractive: Boolean(options.force || options.yes),
  });

  const projectId = await ensureProjectLinked(manifest, filePath, client);

  console.log(pc.dim(`Fetching remote state for project ${projectId}...`));
  const environments = await client.getEnvironments(projectId);
  const features = await client.getFeatures(projectId);

  const statesByEnv = new Map<string, any[]>();
  const metricsByEnv = new Map<string, any[]>();
  for (const env of environments) {
    const states = await client.getFeatureStates(env.api_key);
    statesByEnv.set(env.name, states);
    try {
      const metrics = await client.getExperimentMetrics(env.api_key);
      metricsByEnv.set(env.name, metrics);
    } catch {
      // Metrics optional / permission check
    }
  }

  // 1. Compute Plan (Directly compares flagsmith.yaml vs live Flagsmith state)
  const plan = computePlan(manifest, features, environments, statesByEnv, {
    prune: options.prune,
    remoteMetricsByEnv: metricsByEnv,
  });

  formatPlan(plan);

  if (plan.summary.totalChanges === 0) {
    return;
  }

  if (options.dryRun) {
    console.log(pc.cyan('Dry-run complete. No changes were applied.'));
    return;
  }

  // 2. Confirmation prompt (skipped if --force or --yes)
  const skipPrompt = options.force || options.yes;
  if (!skipPrompt) {
    const confirmed = await promptApplyConfirmation();
    if (!confirmed) {
      console.log(pc.dim('\nApply aborted. No changes were made.'));
      return;
    }
  }

  // 3. Execute Mutations
  console.log(pc.bold('Applying changes to Flagsmith...'));

  // (a) Create new features
  for (const createAction of plan.creates) {
    console.log(pc.dim(`  Creating feature '${createAction.key}'...`));
    const createdFeature = await client.createFeature(plan.projectId, createAction.payload);

    // If the YAML also defines environment overrides for this new feature, apply them now
    for (const env of environments) {
      const override = createAction.flagDef.environments.find((item) => item.name === env.name);
      if (override) {
        await client.updateEnvironmentFeature(env.api_key, createdFeature.id, {
          enabled: override.enabled,
          value: override.value !== undefined ? override.value : (createAction.flagDef.value ?? null),
        });
      }
    }
  }

  // (b) Update existing feature metadata
  for (const updateAction of plan.updates) {
    console.log(pc.dim(`  Updating feature '${updateAction.key}'...`));
    await client.updateFeature(plan.projectId, updateAction.featureId, updateAction.payload);
  }

  // (c) Update environment state overrides
  for (const envAction of plan.envStateUpdates) {
    console.log(
      pc.dim(`  Updating state for '${envAction.flagKey}' in [${envAction.environmentName}]...`)
    );
    await client.updateEnvironmentFeature(
      envAction.environmentApiKey,
      envAction.featureId,
      {
        enabled: envAction.payload.enabled,
        value: envAction.payload.feature_state_value,
      }
    );
  }

  // (d) Deletions (if prune mode)
  for (const delAction of plan.deletions) {
    console.log(pc.dim(`  Deleting feature '${delAction.key}'...`));
    await client.deleteFeature(plan.projectId, delAction.featureId);
  }

  // (e) Create experiment metrics
  for (const mCreate of plan.metricCreates) {
    console.log(
      pc.dim(`  Creating metric '${mCreate.metric.name}' in [${mCreate.environmentName}]...`)
    );
    try {
      await client.createExperimentMetric(mCreate.environmentApiKey, {
        name: mCreate.metric.name,
        description: mCreate.metric.description,
        aggregation: mCreate.metric.aggregation,
        direction: mCreate.metric.direction,
        definition: {
          version: 1,
          event: mCreate.metric.name,
        },
      });
    } catch (err: any) {
      console.warn(
        pc.yellow(`  ⚠ Could not sync experiment metric '${mCreate.metric.name}' in [${mCreate.environmentName}]: ${err.message}`)
      );
    }
  }

  // (f) Update experiment metrics
  for (const mUpdate of plan.metricUpdates) {
    console.log(
      pc.dim(`  Updating metric '${mUpdate.metric.name}' in [${mUpdate.environmentName}]...`)
    );
    try {
      await client.updateExperimentMetric(mUpdate.environmentApiKey, mUpdate.metricId, {
        name: mUpdate.metric.name,
        description: mUpdate.metric.description,
        aggregation: mUpdate.metric.aggregation,
        direction: mUpdate.metric.direction,
        definition: {
          version: 1,
          event: mUpdate.metric.name,
        },
      });
    } catch (err: any) {
      console.warn(
        pc.yellow(`  ⚠ Could not update experiment metric '${mUpdate.metric.name}' in [${mUpdate.environmentName}]: ${err.message}`)
      );
    }
  }

  console.log(pc.green('\n✔ Reconciled successfully! Remote Flagsmith is now in sync with flagsmith.yaml'));
}
