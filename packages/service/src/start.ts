import { createServer } from './server.js';

const app = await createServer({ logger: true, dbPath: ':memory:', enableAuth: false });
await app.listen({ port: 7432, host: '127.0.0.1' });
app.syncEngine.start();
