import { pluginChecks } from '@netro-runtime/plugin-sdk/testing';
import { describe, test } from 'vitest';
import { strands } from './index.js';

describe('every framework must', () => {
  for (const { name, run } of pluginChecks('framework', { plugin: strands })) {
    test(name, run);
  }
});
