// Reuse the WebSocket implementation bundled with the pinned test server.
import utils from '../bench/node_modules/playwright-core/lib/utilsBundle.js';
export const {ws: WebSocket, wsServer: WebSocketServer} = utils;
export default WebSocket;
