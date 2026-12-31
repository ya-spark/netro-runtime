import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { definePlugin, type ModelInfo, PluginFailure, type Scope } from '@netro-runtime/plugin-sdk';
import { aiSdkModels, getJson } from '@netro-runtime/plugin-sdk/ai-sdk';
import { AwsV4Signer } from 'aws4fetch';
import { type LanguageModelMiddleware, simulateStreamingMiddleware, wrapLanguageModel } from 'ai';
import { type Keys, keysInEnvironment, regionInEnvironment } from './environment.js';
import { families, familyOf, withoutPlace } from './families.js';

interface Offered {
  modelId: string;
  modelName: string;
  inferenceTypesSupported?: string[];
  responseStreamingSupported?: boolean;
  modelLifecycle?: { status?: string; startOfLifeTime?: string; endOfLifeTime?: string };
}

/** A way to reach a model through several regions. Newer models have no other. */
interface Route {
  inferenceProfileId: string;
  status: string;
  models: { modelArn?: string }[];
}

export function bedrock(request: typeof fetch = (...args) => fetch(...args)) {
  return definePlugin('models', {
    async start(core) {
      async function connection(scope: Scope) {
        const { region: set, fromEnvironment = false } = ((await core.settings(scope)) ?? {}) as {
          region?: string;
          fromEnvironment?: boolean;
        };
        const usual = (fromEnvironment && regionInEnvironment()) || 'us-east-1';
        const region = set?.trim().toLowerCase() || usual;
        // It becomes part of the address the key is sent to.
        if (!/^[a-z]{2}(-[a-z]+)+-\d+$/.test(region)) {
          throw new PluginFailure(
            'invalid',
            'That is not an AWS region. Use one such as "us-east-1" in settings.',
          );
        }
        if (fromEnvironment) return { region, fromEnvironment, keys: keysInEnvironment() };
        const apiKey = await core.secret(scope, 'apiKey').catch(() => {
          throw new PluginFailure('not_allowed', 'Add your Bedrock API key in settings.');
        });
        const keys: Keys = { apiKey: apiKey.trim() };
        return { region, fromEnvironment, keys };
      }

      return aiSdkModels(core, {
        name: 'AWS Bedrock',
        async list(scope) {
          const { region, fromEnvironment, keys } = await connection(scope);
          const ask: typeof fetch = async (...args) => {
            const response = await request(...args);
            return fromEnvironment ? refused(response, mayNotList) : response;
          };
          const get = async <T>(path: string) => {
            const url = `https://bedrock.${region}.amazonaws.com/${path}`;
            return getJson<T>(ask, url, { headers: await signed(url, region, keys) });
          };
          const [{ modelSummaries }, { inferenceProfileSummaries }] = await Promise.all([
            get<{ modelSummaries: Offered[] }>('foundation-models?byOutputModality=TEXT'),
            get<{ inferenceProfileSummaries: Route[] }>(
              'inference-profiles?type=SYSTEM_DEFINED&maxResults=1000',
            ),
          ]);
          const newest = modelSummaries.sort((a, b) => (started(a) < started(b) ? 1 : -1));
          return families.flatMap((family) =>
            newest
              .filter((model) => family.ids.test(model.modelId))
              .flatMap((model): ModelInfo[] => {
                const id = closest(model, inferenceProfileSummaries);
                if (!id || model.responseStreamingSupported === false) return [];
                const price = family.price(model.modelId, id.startsWith('global.'));
                const level = (['light', 'strong'] as const).find((one) => {
                  const wanted = family.levels?.[one];
                  return wanted && model.modelId.replace(/-\d{8}-v\d+(:\d+)?$/, '') === wanted;
                });
                return [
                  {
                    id,
                    name: nameOf(model),
                    local: false,
                    tools: true,
                    contextTokens: family.contextTokens(model.modelId),
                    ...(price && { price }),
                    ...(model.modelId === family.suggested && { suggested: true }),
                    ...(level && { level }),
                  },
                ];
              }),
          );
        },
        async connect(scope, id) {
          const { region, fromEnvironment, keys } = await connection(scope);
          const family = familyOf(id);
          const model = createAmazonBedrock({
            ...keys,
            region,
            // Given in full, so that a variable on the computer cannot send the key elsewhere.
            baseURL: `https://bedrock-runtime.${region}.amazonaws.com`,
            fetch: async (...args) => {
              const response = await explained(await request(...args));
              return fromEnvironment ? refused(response) : response;
            },
          })(id);
          return {
            model: family?.toolsInOnePiece
              ? wrapLanguageModel({ model, middleware: toolsInOnePiece })
              : model,
            ...(family?.maxTokens && { maxTokens: family.maxTokens }),
            ...(family?.keeps && {
              keepUpTo: { amazonBedrock: { cachePoint: { type: 'default' } } },
            }),
            // These think anyway, and keep it to themselves unless asked.
            ...(family?.thinks?.(withoutPlace(id)) && {
              showThinking: {
                amazonBedrock: { reasoningConfig: { type: 'adaptive', display: 'summarized' } },
              },
            }),
          };
        },
      });
    },
    async stop() {},
  });
}

/** What Amazon needs to know who asks. With an access key, that is a signature of the request. */
async function signed(url: string, region: string, keys: Keys): Promise<Record<string, string>> {
  if ('apiKey' in keys) return { authorization: `Bearer ${keys.apiKey}` };
  const { headers } = await new AwsV4Signer({ url, region, service: 'bedrock', ...keys }).sign();
  return Object.fromEntries(headers);
}

const mayNotList =
  'Your AWS keys may not list the models of Bedrock. Allow bedrock:ListFoundationModels and bedrock:ListInferenceProfiles for them in AWS.';

/** For keys of the environment, as there is nothing to check in settings. */
async function refused(response: Response, notAllowed?: string): Promise<Response> {
  if (response.status !== 401 && response.status !== 403) return response;
  const said = await response.clone().text();
  if (notAllowed && /not authorized to perform/i.test(said))
    throw new PluginFailure('not_allowed', notAllowed);
  throw new PluginFailure(
    'not_allowed',
    'AWS did not accept the keys from the environment variables. They may be wrong, or have expired.',
  );
}

const started = ({ modelLifecycle }: Offered) => modelLifecycle?.startOfLifeTime ?? '';

/** Says when Amazon will stop offering a model, so that nobody is surprised by it. */
function nameOf({ modelName, modelLifecycle }: Offered): string {
  if (modelLifecycle?.status !== 'LEGACY') return modelName;
  const end = modelLifecycle.endOfLifeTime?.slice(0, 10);
  return `${modelName} (${end ? `ends ${end}` : 'ending'})`;
}

/** The id that keeps a chat closest: in the region, then its part of the world, then anywhere. */
function closest(model: Offered, routes: Route[]): string | undefined {
  if (model.inferenceTypesSupported?.includes('ON_DEMAND')) return model.modelId;
  const ids = routes
    .filter(
      ({ status, models }) =>
        status === 'ACTIVE' &&
        models.some(({ modelArn }) => modelArn?.endsWith(`/${model.modelId}`)),
    )
    .map(({ inferenceProfileId }) => inferenceProfileId);
  return ids.find((id) => !id.startsWith('global.')) ?? ids[0];
}

const inOnePiece = simulateStreamingMiddleware();
const toolsInOnePiece: LanguageModelMiddleware = {
  specificationVersion: 'v4',
  wrapStream: (options) =>
    options.params.tools?.length ? inOnePiece.wrapStream!(options) : options.doStream(),
};

/** Refusals that are about the AWS account, not the key, and what to do about each. */
const refusals: [RegExp, string][] = [
  [
    /use case details/i,
    'Amazon wants a short form before you first use Claude. Open a Claude model in the Bedrock console, fill it in, and try again in 15 minutes.',
  ],
  [
    /legacy|end of (its )?life/i,
    'Amazon is ending this model and does not offer it to your account. Choose another one.',
  ],
  [
    /data retention/i,
    'Amazon offers this model only if your AWS account allows data retention for it. Change that in AWS, or choose another model.',
  ],
  [
    /access to the model|not available for this account|not authorized to perform|marketplace/i,
    'Your AWS account or key may not use this model. Allow it in the Bedrock console, or choose another one.',
  ],
];

async function explained(response: Response): Promise<Response> {
  if (response.ok || response.status >= 500 || response.status === 429) return response;
  const said = await response.clone().text();
  const found = refusals.find(([pattern]) => pattern.test(said));
  if (found) throw new PluginFailure('not_allowed', found[1]);
  return response;
}

export default bedrock();
