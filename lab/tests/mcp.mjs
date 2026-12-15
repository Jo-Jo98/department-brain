// Minimal MCP client helper for the lab. Talks to the local server as a named caller.
// Where the code is: DEPT_BRAIN_REPO if set, else the folder above this lab when the lab
// sits inside the code repository, else ~/code/department-brain.
import { existsSync } from 'node:fs';
const ABOVE = decodeURIComponent(new URL('../..', import.meta.url).pathname).replace(/\/$/, '');
export const REPO = process.env.DEPT_BRAIN_REPO
  ?? (existsSync(`${ABOVE}/packages/en-quire/package.json`) ? ABOVE : `${process.env.HOME}/code/department-brain`);
const SDK = `${REPO}/node_modules/@modelcontextprotocol/sdk/dist/esm`;
const { Client } = await import(`${SDK}/client/index.js`);
const { StreamableHTTPClientTransport } = await import(`${SDK}/client/streamableHttp.js`);

export const URL_MCP = 'http://127.0.0.1:3199/mcp';

export const KEYS = {
  rep: 'sk-lab-rep-0000000000000000000000000000000001',
  manager: 'sk-lab-manager-0000000000000000000000000000002',
  hr: 'sk-lab-hr-00000000000000000000000000000000003',
  outsider: 'sk-lab-outsider-000000000000000000000000000004',
  owner: 'sk-lab-owner-000000000000000000000000000000005',
};

export async function connect(caller) {
  const transport = new StreamableHTTPClientTransport(new URL(URL_MCP), {
    requestInit: { headers: { Authorization: `Bearer ${KEYS[caller]}` } },
  });
  const client = new Client({ name: `lab-${caller}`, version: '0.0.1' });
  await client.connect(transport);
  return client;
}

// Connect with any Authorization value, for example a token from the stand-in sign-in service.
export async function connectWith(token, name = 'lab-token') {
  const transport = new StreamableHTTPClientTransport(new URL(URL_MCP), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name, version: '0.0.1' });
  await client.connect(transport);
  return client;
}

// Call a tool and return { isError, text, json }. It never throws on a tool error.
export async function call(client, name, args = {}) {
  try {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content ?? []).map((c) => c.text ?? '').join('\n');
    let json = null;
    try { json = JSON.parse(text); } catch { /* plain text */ }
    return { isError: !!res.isError, text, json };
  } catch (err) {
    return { isError: true, text: `PROTOCOL ERROR: ${err?.message ?? err}`, json: null };
  }
}
