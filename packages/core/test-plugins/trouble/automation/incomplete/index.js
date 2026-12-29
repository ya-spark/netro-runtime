import { definePlugin, healthy } from '@netro-runtime/plugin-sdk';

export default definePlugin('automation', {
  start: async () => ({ ...healthy, list: async () => [] }),
  stop: async () => {},
});
