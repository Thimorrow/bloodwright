// In Bloodwright the JS facade owns dispatch as well as the client API.
// The JS heap can measure those objects, not the native Blood process.
import { _scopeClasses } from '../client/index.js';
import { Request, Response, setMaxDispatchersForTest } from '../client/network.js';
import { WorkerChannel as Worker } from '../client/workers.js';

export const server = {
  ..._scopeClasses, Worker, Request, Response,
  RequestDispatcher:Request, ResponseDispatcher:Response, WorkerDispatcher:Worker,
  setMaxDispatchersForTest,
};
