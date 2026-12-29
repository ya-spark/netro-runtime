import { definePlugin } from '@netro-runtime/plugin-sdk';

export default definePlugin('automation', {
  start: () => new Promise(() => {}),
  stop: async () => {},
});
