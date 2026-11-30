/**
 * Demo helper (used by `bun run demo:reset`): an MCP client, the way Claude Code or Codex would connect,
 * proposes a purchase order over the $25,000 cap. Policy denies it before any human sees it. No model calls.
 *
 *   bun scripts/demo-denied.ts            # needs the agent server on :4111
 *
 * Prints the proposal id. The temporary MCP token is revoked afterwards.
 */
import { Client, StreamableHTTPClientTransport, type CallToolResult } from '@modelcontextprotocol/client';

const BASE = process.env.AGENT_URL ?? 'http://localhost:4111';
const ORIGIN = 'http://localhost:3050';
const SKU = 'FLW-BD-35';
const TARGET_TOTAL = 26_000; // just over the $25,000 cap

async function api(path: string, init: RequestInit = {}, bearer?: string) {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN, ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), ...init.headers },
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as Record<string, any> | null, headers: res.headers };
}
const fail = (msg: string): never => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};
function parsed(r: CallToolResult): Record<string, any> {
  const text = (r.content ?? []).map((p) => (p.type === 'text' ? p.text : '')).join('');
  if (r.isError) fail(`MCP tool error: ${text.slice(0, 300)}`);
  return (r.structuredContent ?? JSON.parse(text || '{}')) as Record<string, any>;
}

// An approver mints a propose-only token, as they would for Claude Code.
const signIn = await api('/api/auth/sign-in/email', { method: 'POST', body: JSON.stringify({ email: 'approver@demo.dev', password: 'demo-password' }) });
const session = signIn.headers.get('set-auth-token') ?? fail(`approver sign-in failed (${signIn.status})`);
const created = await api('/api/mcp-tokens', { method: 'POST', body: JSON.stringify({ name: 'Claude Code (demo)', scopes: ['read', 'propose'] }) }, session);
if (created.status !== 201 || !created.body) fail(`POST /api/mcp-tokens → ${created.status}`);
const { token, record } = created.body as { token: string; record: { id: string } };

const client = new Client({ name: 'claude-code-demo', version: '0.1.0' });
await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
try {
  const product = parsed(await client.callTool({ name: 'distru_products_get', arguments: { intent: 'Look up Blue Dream 3.5g for a holiday stock-up', sku: SKU } }));
  const vendor = (product.vendor as { id: string } | null) ?? fail(`${SKU} has no vendor`);
  const locations = await api('/api/locations', {}, session);
  const location = (locations.body?.items as Array<{ id: string; name: string }> | undefined)?.find((l) => l.name === 'Sacramento Hub') ??
    (locations.body?.items as Array<{ id: string }> | undefined)?.[0] ??
    fail('no locations');
  const unitPrice = Number(product.unit_price ?? 14);
  const quantity = Math.ceil(TARGET_TOTAL / unitPrice);
  const proposal = parsed(
    await client.callTool({
      name: 'propose_distru_purchases_upsert',
      arguments: {
        intent: 'Holiday stock-up: a large Blue Dream order for Sacramento',
        vendor_id: vendor.id,
        location_id: location.id,
        lines: [{ product_id: String(product.id), quantity, unit_price: unitPrice }],
        notes: 'Holiday stock-up proposed from Claude Code over MCP',
      },
    }),
  );
  console.log(JSON.stringify({ proposalId: proposal.proposalId, status: proposal.status, outcome: proposal.policy?.outcome }));
} finally {
  await client.close();
  await api(`/api/mcp-tokens/${record.id}`, { method: 'DELETE' }, session);
}
