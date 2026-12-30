import { PluginFailure } from '@netro-runtime/plugin-sdk';

/** A key of Bedrock itself, or an access key of AWS. The last part is for those that expire. */
export type Keys =
  { apiKey: string } | { accessKeyId: string; secretAccessKey: string; sessionToken?: string };

const variable = (name: string) => process.env[name]?.trim() || undefined;

export const regionInEnvironment = () => variable('AWS_REGION') ?? variable('AWS_DEFAULT_REGION');

/** Read each time and never kept, because these keys often change. */
export function keysInEnvironment(): Keys {
  // Amazon's own programs prefer this one for Bedrock too.
  const apiKey = variable('AWS_BEARER_TOKEN_BEDROCK');
  if (apiKey) return { apiKey };
  const accessKeyId = variable('AWS_ACCESS_KEY_ID');
  const secretAccessKey = variable('AWS_SECRET_ACCESS_KEY');
  const sessionToken = variable('AWS_SESSION_TOKEN');
  if (accessKeyId && secretAccessKey)
    return { accessKeyId, secretAccessKey, ...(sessionToken && { sessionToken }) };
  throw new PluginFailure(
    'not_allowed',
    'There are no AWS keys in the environment variables. Set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY where this program is started, and start it again.',
  );
}
