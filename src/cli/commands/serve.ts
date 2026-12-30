import { createModernMcpBridge } from '../../server/modern-mcp-bridge.js';
import { serveCommand } from './serve-stdio.js';

export default serveCommand(createModernMcpBridge);
