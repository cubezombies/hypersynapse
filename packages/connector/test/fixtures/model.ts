import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** A model that first uses the given commands, one by one, and then says that it is done. It speaks as Anthropic's and as OpenAI's do. */
export async function scriptedModel(commands: string[]) {
  const asked: any[] = [];
  const server = createServer((req, res) => {
    let body = '';
    const json = (x: object) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(x));
    const stream = (events: object[], named: boolean) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const e of events) res.write(`${named ? `event: ${(e as any).type}\n` : ''}data: ${JSON.stringify(e)}\n\n`);
      res.end(named ? '' : 'data: [DONE]\n\n');
    };
    /** The next command, for the tool that runs them; undefined at the end, and for requests without tools, such as one for a title. */
    const next = (ask: any, names: string[], done: number) => {
      const shell = names.find((n) => /^(bash|powershell|shell)$/i.test(n));
      if (shell) asked.push(ask);
      return { shell, command: shell && commands[done] };
    };
    // No model answers at once, and what a tool does aside needs that moment.
    req.on('data', (d) => { body += d; }).on('end', () => setTimeout(() => {
      if (req.url?.startsWith('/v1/messages') && !req.url.includes('count_tokens')) {
        const ask = JSON.parse(body);
        const done = ask.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).filter((c: any) => c.type === 'tool_result').length;
        const { shell, command } = next(ask, (ask.tools ?? []).map((t: any) => t.name), done);
        const message = { id: `msg_${done}`, type: 'message', role: 'assistant', model: ask.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } };
        if (!ask.stream) return void json({ ...message, content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn' });
        return stream([
          { type: 'message_start', message },
          { type: 'content_block_start', index: 0, content_block: command ? { type: 'tool_use', id: `toolu_${done}`, name: shell, input: {} } : { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: command ? { type: 'input_json_delta', partial_json: JSON.stringify({ command, description: 'try' }) } : { type: 'text_delta', text: 'Done.' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: command ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
          { type: 'message_stop' }
        ], true);
      }
      if (req.url?.endsWith('/chat/completions')) {
        const ask = JSON.parse(body);
        const done = ask.messages.filter((m: any) => m.role === 'tool').length;
        const { shell, command } = next(ask, (ask.tools ?? []).map((t: any) => t.function.name), done);
        const part = (delta: object, finish_reason: string | null = null) => ({ id: 'x', object: 'chat.completion.chunk', created: 1, model: ask.model, choices: [{ index: 0, delta, finish_reason }] });
        return stream(command
          ? [part({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${done}`, type: 'function', function: { name: shell, arguments: JSON.stringify({ command, description: 'try' }) } }] }), part({}, 'tool_calls')]
          : [part({ role: 'assistant', content: 'Done.' }), part({}, 'stop')], false);
      }
      json({ input_tokens: 1, data: [] });
    }, 1000));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked, close: () => server.close() };
}
