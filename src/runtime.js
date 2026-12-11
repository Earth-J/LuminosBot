import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import path from 'node:path';

export async function acquireProcessLock(dataDir) {
  const server = createServer();
  const port = 30000 + (createHash('sha256').update(path.resolve(dataDir).toLowerCase()).digest().readUInt16BE() % 20000);
  try {
    await new Promise((resolve,reject) => { server.once('error',reject); server.listen(port,'127.0.0.1',resolve); });
  } catch (error) {
    throw new Error(`เปิดบอทหรือ setup ซ้ำ หรือพอร์ต ${port} ถูกใช้งานอยู่ (${error.code})`);
  }
  return server;
}
