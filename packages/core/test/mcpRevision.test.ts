// What MCP revision 2026-07-28 requires of /mcp through core.fetch.
import { overFetch } from "./mcpHeaders.suite.ts";
import { mcpRevisionSuite } from "./mcpRevision.suite.ts";

mcpRevisionSuite(overFetch);
