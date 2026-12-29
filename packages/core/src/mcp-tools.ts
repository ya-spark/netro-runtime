import {
  type Ask,
  connect,
  type Connection,
  type FailureCode,
  GatewayFailure,
  type ToolFacts,
} from '@netro-gateway/core';
import { type Json, type Manifest, type Plugin, PluginFailure } from '@netro-runtime/contracts';
import type { Questions } from './services/questions.js';

type Server = Exclude<Manifest['entry'], string>['mcp'];

export interface McpOptions {
  /** What messages call it. */
  name?: string;
  /** Offers only these. Without it, everything the server has. */
  only?: Record<string, ToolFacts>;
  /** Where a command runs. */
  folder: string;
  /**
   * This copy's own sign-in, given to a command as environment variables, and to a server on the
   * web as headers. It is asked again for each request, because a sign-in can run out. With
   * `renew`, the last one was refused.
   */
  environment?: (renew: boolean) => Promise<Record<string, string>>;
  onCrash?: () => void;
  /** Shows what the service asks to a person. Without it, such a question gets a no. */
  ask?: Questions['ask'];
}

/** A failed call is never tried again by itself, because it may have done something. */
export const asPluginFailure = (error: unknown): unknown =>
  error instanceof GatewayFailure
    ? new PluginFailure(error.code, error.message, { retry: false, cause: error.cause })
    : error;

const shorter = (text: string) => (text.length > 300 ? `${text.slice(0, 300)}…` : text);

/**
 * Makes any MCP server look like a tool plugin. What the server says about its own tools, such
 * as "read only", is only a claim. So tools have no `effect` here, and each one asks a person
 * until the owner decides otherwise.
 */
export function mcpTools(
  server: Server,
  {
    name = 'The tool server',
    only,
    folder,
    environment = async () => ({}),
    onCrash,
    ask: show,
  }: McpOptions,
): Plugin<'tools'> {
  let connecting: AbortController | undefined;
  let connection: Connection | undefined;

  return {
    async start(core) {
      const giveUp = (connecting = new AbortController());
      const work = async <T>(doing: Promise<T>): Promise<T> => {
        try {
          return await doing;
        } catch (error) {
          throw asPluginFailure(error);
        }
      };
      const service = {
        id: 'server',
        name,
        description: name,
        server,
        ...(only && { tools: only, onlyThese: true }),
      };
      const started = await work(
        connect(service, {
          client: { name: 'netro', version: '0.0.0' },
          questions: true,
          folder,
          signal: giveUp.signal,
          log: (message) => core.log('info', message),
          credentials: async (renew) => {
            try {
              return await environment(renew);
            } catch (error) {
              // So that the person reads the reason, and not that it cannot be reached.
              if (!(error instanceof PluginFailure)) throw error;
              throw new GatewayFailure(codeOf(error), error.message);
            }
          },
          ...(onCrash && { onClose: onCrash }),
        }),
      );
      if (giveUp.signal.aborted) {
        await started.close();
        throw new PluginFailure('unavailable', `${name} is off.`);
      }
      connection = started;

      return {
        async health() {
          await work(started.check());
          return { ok: true };
        },
        features: async () => [],
        list: () => work(started.tools()),
        async call(scope, { tool, input, approved = false }) {
          let mayAnswer = approved;
          let refused: { message: string; because: string } | undefined;
          // The person has just seen this call, so a plain "Are you sure?" is answered for them,
          // once. They have not seen anything else that the service may ask, so that is shown.
          const ask: Ask = async ({ message, fields }, signal) => {
            const { properties = {} } = fields as { properties?: object };
            const isPlain = Object.keys(properties).length === 0;
            if (isPlain && mayAnswer) {
              mayAnswer = false;
              return {};
            }
            const about = { service: name, tool, input: input as Json, message, fields };
            const values = await show?.(scope, about, signal);
            if (values) return values;
            refused ??= {
              message,
              because: show
                ? 'the person said no, or did not answer in time'
                : isPlain
                  ? 'only a person who was asked about this very call can say yes'
                  : 'it wants something filled in, which is not possible here',
            };
            return undefined;
          };
          const done = await started.call(tool, input, { ask }).then(
            (result) => ({ result }),
            (error: unknown) => ({ error }),
          );
          if (refused) {
            const then = 'error' in done ? String(done.error) : JSON.stringify(done.result);
            // What it did with the no is there too, because it may have done something.
            throw new PluginFailure(
              'failed',
              `${name} asked "${shorter(refused.message)}". The answer was no, because ${refused.because}. It then said: ${shorter(then)}`,
            );
          }
          if ('error' in done) throw asPluginFailure(done.error);
          return done.result;
        },
      };
    },
    async stop() {
      connecting?.abort(new PluginFailure('unavailable', `${name} is off.`));
      await connection?.close();
    },
  };
}

const codes: readonly string[] = ['invalid', 'not_found', 'not_allowed', 'unavailable'];
const codeOf = ({ code }: PluginFailure): FailureCode =>
  codes.includes(code) ? (code as FailureCode) : 'failed';
