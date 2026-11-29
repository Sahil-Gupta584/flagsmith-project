import * as p from '@clack/prompts';
import pc from 'picocolors';
import {
  DEFAULT_FLAGSMITH_API_URL,
  FlagsmithApiClient,
  normalizeFlagsmithApiUrl,
  pingFlagsmithApi,
  type Project,
} from '@repo/api-client';

export interface PromptConnectionOptions {
  apiKey?: string;
}

export interface FlagsmithConnection {
  client: FlagsmithApiClient;
  apiKey: string;
  apiUrl: string;
  projects: Project[];
}

/**
 * Interactive prompt flow to collect Flagsmith credentials + deployment target (Cloud or Self-Hosted),
 * ping any self-hosted endpoint for reachability, and verify authentication against `/projects/`.
 */
export async function promptFlagsmithConnection(
  options: PromptConnectionOptions = {}
): Promise<FlagsmithConnection> {
  let apiKey = options.apiKey?.trim() || process.env.FLAGSMITH_API_KEY?.trim();
  if (!apiKey) {
    console.log(
      pc.dim(
        '  🔑 Get your Organisation API Key at: https://app.flagsmith.com/organisation/settings?tab=keys\n     (Self-hosted: Organisation Settings -> API Keys — NOT Environment SDK Keys)\n'
      )
    );

    const keyInput = await p.password({
      message: 'Enter your Flagsmith Admin/Master API Key:',
      validate: (value) => {
        if (!value || value.trim().length === 0) return 'API Key is required';
      },
    });
    if (p.isCancel(keyInput)) {
      p.cancel('Setup cancelled.');
      process.exit(0);
    }
    apiKey = (keyInput as string).trim();
  }

  let apiUrl = DEFAULT_FLAGSMITH_API_URL;

  const deploymentType = await p.select({
    message: 'Select Flagsmith deployment:',
    options: [
      {
        value: 'cloud',
        label: 'Flagsmith Cloud (SaaS)',
        hint: 'https://api.flagsmith.com/api/v1',
      },
      {
        value: 'self-hosted',
        label: 'Self-Hosted',
        hint: 'Connect to custom instance',
      },
    ],
  });

  if (p.isCancel(deploymentType)) {
    p.cancel('Setup cancelled.');
    process.exit(0);
  }

  if (deploymentType === 'self-hosted') {
    while (true) {
      const urlInput = await p.text({
        message: 'Enter your self-hosted Flagsmith URL:',
        placeholder: 'http://localhost:8000 or https://flags.mycompany.com',
        validate: (v) => {
          if (!v || !v.trim()) {
            return 'Please enter your Flagsmith URL (e.g. http://localhost:8000)';
          }
          try {
            normalizeFlagsmithApiUrl(v);
            return undefined;
          } catch {
            return 'Please enter a valid HTTP(S) URL (e.g. http://localhost:8000 or https://flags.mycompany.com)';
          }
        },
      });
      if (p.isCancel(urlInput)) {
        p.cancel('Setup cancelled.');
        process.exit(0);
      }

      const candidateUrl = normalizeFlagsmithApiUrl(urlInput as string);
      const pingSpinner = p.spinner();
      pingSpinner.start(`Pinging Flagsmith API at ${candidateUrl}...`);
      const ping = await pingFlagsmithApi(candidateUrl);

      if (ping.ok) {
        apiUrl = ping.url;
        pingSpinner.stop(
          `Connected to Flagsmith API (${apiUrl}${ping.version ? `, v${ping.version}` : ''}).`
        );
        break;
      }

      pingSpinner.stop(pc.red(`Could not verify Flagsmith API at ${candidateUrl}.`));
      p.log.error(pc.red(ping.reason || 'Endpoint is unreachable or not a Flagsmith instance.'));
    }
  }

  const s = p.spinner();
  s.start('Connecting to Flagsmith API and fetching projects...');

  try {
    const client = new FlagsmithApiClient({ apiKey, baseUrl: apiUrl });
    const projects = await client.getProjects();
    s.stop(`Successfully authenticated with Flagsmith. Found ${projects.length} project(s).`);
    return { client, apiKey, apiUrl, projects };
  } catch (err: any) {
    s.stop(pc.red('Authentication failed.'));
    p.log.error(pc.red(`Error: ${err.message}`));
    process.exit(1);
  }
}
