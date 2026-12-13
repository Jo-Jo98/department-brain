// Print every tool the server offers, with its argument names (required ones marked *).
import { connect } from './mcp.mjs';

const client = await connect('rep');
const { tools } = await client.listTools();
for (const t of tools) {
  const props = t.inputSchema?.properties ?? {};
  const req = new Set(t.inputSchema?.required ?? []);
  const args = Object.entries(props)
    .map(([k, v]) => `${k}${req.has(k) ? '*' : ''}:${v.type ?? (v.enum ? 'enum' : v.anyOf ? 'any' : '?')}${v.enum ? `(${v.enum.join('|')})` : ''}`)
    .join(', ');
  console.log(`${t.name}(${args})`);
}
console.log(`\n${tools.length} tools`);
await client.close();
