import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod';

const server = new McpServer({ name: 'example', version: '1.0.0' });
const text = (value) => ({ content: [{ type: 'text', text: String(value) }] });

server.registerTool(
  'echo',
  {
    description: 'Gives back what it is given',
    inputSchema: z.object({ text: z.string() }),
    annotations: { readOnlyHint: true },
  },
  (input) => text(input.text),
);
server.registerTool('account', { description: 'Who is signed in' }, () =>
  text(process.env.ACCOUNT),
);
server.registerTool('secrets', { description: 'What it can see' }, () =>
  text(Object.keys(process.env).join(' ')),
);
server.registerTool('crash', { description: 'Stops at once' }, () => process.exit(1));
server.registerTool('fail', { description: 'Never works' }, () => ({
  ...text('The city is not known.'),
  isError: true,
}));

// Asks as Google does before it sends an email. With `note`, it wants something filled in too.
server.registerTool(
  'send',
  { description: 'Asks first', inputSchema: z.object({ note: z.boolean().optional() }) },
  async ({ note }) => {
    const properties = note ? { note: { type: 'string' } } : {};
    const { action } = await server.server.elicitInput({
      message: 'Send this email?',
      requestedSchema: { type: 'object', properties },
    });
    return text(action === 'accept' ? 'Sent.' : 'Not sent.');
  },
);

await server.connect(new StdioServerTransport());
