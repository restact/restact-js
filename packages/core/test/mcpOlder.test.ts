// The recorded answers to the older MCP revisions through core.fetch.
import { overFetch } from "./mcpHeaders.suite.ts";
import { mcpOlderSuite } from "./mcpOlder.suite.ts";

mcpOlderSuite(overFetch);
