import 'dotenv/config';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import { FlagsmithApiClient } from '@repo/api-client';
import { upsertEnvFile } from '@repo/core';
import { promptFlagsmithConnection } from './auth-prompt.js';

export interface ClientCliOptions {
  apiKey?: string;
  apiUrl?: string;
  nonInteractive?: boolean;
}

/**
 * Resolves an authenticated FlagsmithApiClient from CLI options / environment variables.
 * When credentials are absent in an interactive terminal, guides the user through connecting
 * (including Cloud vs Self-Hosted URL selection) and optionally saves them to `.env`.
 */
export async function getApiClient(options: ClientCliOptions = {}): Promise<FlagsmithApiClient> {
  const apiKey = options.apiKey || process.env.FLAGSMITH_API_KEY;
  const baseUrl = options.apiUrl || process.env.FLAGSMITH_API_URL;

  if (apiKey) {
    return new FlagsmithApiClient({
      apiKey,
      baseUrl,
    });
  }

  if (options.nonInteractive || !process.stdin.isTTY) {
    throw new Error(
      'Missing Flagsmith credentials in non-interactive mode. Provide --api-key / --api-url or set FLAGSMITH_API_KEY / FLAGSMITH_API_URL.'
    );
  }

  p.log.info(pc.cyan('No Flagsmith credentials found in .env or CLI flags — let\'s connect first.'));
  const conn = await promptFlagsmithConnection();

  const saveEnv = await p.confirm({
    message: 'Save credentials to local .env file for future runs?',
    initialValue: true,
  });

  if (!p.isCancel(saveEnv) && saveEnv) {
    await upsertEnvFile('.env', {
      FLAGSMITH_API_KEY: conn.apiKey,
      FLAGSMITH_API_URL: conn.apiUrl,
    });
    p.log.success(pc.green('Updated .env file (ensure .env is in your .gitignore)'));
  }

  return conn.client;
}
