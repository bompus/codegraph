/**
 * What the MCP server costs an agent before it answers anything: the
 * instructions and the always-loaded tool definitions go out with every
 * request, so their size is a budget, not a style preference.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  SERVER_INSTRUCTIONS,
  SERVER_INSTRUCTIONS_NO_ROOT_INDEX,
  SERVER_INSTRUCTIONS_SOURCE_MODE,
  SERVER_INSTRUCTIONS_UNINDEXED_WORKTREE,
  withSourceModeExplore,
} from '../src/mcp/server-instructions';
import { getStaticTools } from '../src/mcp/tools';

// The suite runs explore in source mode (vitest.config.mts); this is the shipped default.
vi.stubEnv('CODEGRAPH_EXPLORE_MODE', 'map');
afterAll(() => vi.unstubAllEnvs());

const tools = getStaticTools();
const alwaysLoaded = tools.filter((t) => t._meta?.['anthropic/alwaysLoad']);

describe('MCP context cost', () => {
  it('keeps the instructions and always-loaded tools within 2,800 characters', () => {
    expect(alwaysLoaded.map((t) => t.name).sort()).toEqual(['codegraph_explore', 'codegraph_node']);
    const chars = SERVER_INSTRUCTIONS.length + JSON.stringify(alwaysLoaded).length;
    expect(chars).toBeLessThanOrEqual(2_800);
  });

  it('does not advertise the source mode beside codegraph_node, where agents pick it over the map', () => {
    expect(SERVER_INSTRUCTIONS).not.toMatch(/mode: *"source"/);
    const explore = tools.find((t) => t.name === 'codegraph_explore')!;
    expect(explore.inputSchema.properties).not.toHaveProperty('mode');
  });

  it('lists the mode where codegraph_node is absent, since explore then names it as the way to a body', () => {
    vi.stubEnv('CODEGRAPH_MCP_TOOLS', 'explore');
    const [explore] = getStaticTools();
    vi.stubEnv('CODEGRAPH_MCP_TOOLS', '');
    expect(explore!.inputSchema.properties).toHaveProperty('mode');
  });

  it('tells a source-mode session about source, and names no tool it does not list', () => {
    expect(SERVER_INSTRUCTIONS_SOURCE_MODE).toContain('line-numbered source');
    expect(SERVER_INSTRUCTIONS_SOURCE_MODE).not.toMatch(/compact map|codegraph_node/);
  });

  it('promises a map, not source, to a session with no default project', () => {
    for (const text of [SERVER_INSTRUCTIONS_NO_ROOT_INDEX, SERVER_INSTRUCTIONS_UNINDEXED_WORKTREE('')]) {
      expect(text).toContain('compact map');
      expect(text).not.toContain('verbatim');
      // And source, not a map, where the environment sets source mode.
      expect(withSourceModeExplore(text)).toContain('line-numbered');
      expect(withSourceModeExplore(text)).not.toContain('compact map');
    }
  });
});
