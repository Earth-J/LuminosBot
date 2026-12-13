import { Client, Events, GatewayIntentBits, Partials } from 'discord.js';
import { loadConfig } from './config.js';
import { Store } from './store.js';
import { TicketService } from './service.js';
import { KeyServerClient } from './key-server.js';
import { KeyService } from './key-service.js';
import { RewardService } from './reward-service.js';
import { registerCommands } from './setup.js';
import { acquireProcessLock } from './runtime.js';
import { ensureApplicationEmojis } from './emojis.js';

const config = loadConfig();
// One bot process per data folder: prevent overlapping database/network transactions.
const lock = await acquireProcessLock(config.dataDir);
const store = new Store(config.dataDir);
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel],
  allowedMentions: { parse: [], repliedUser: false },
});
const keyClient = new KeyServerClient({
  baseUrl: config.keyServer.url,
  username: config.keyServer.username,
  password: config.keyServer.password,
  product: config.keyServer.product,
});
const keyService = new KeyService({ client, config, store, keyClient });
const rewardService = new RewardService({ client, config, store, keyClient });
const service = new TicketService({ client, config, store, keyService, rewardService });

client.on(Events.InteractionCreate, interaction => { void service.onInteraction(interaction); });
client.on(Events.GuildMemberUpdate, (oldMember, newMember) => {
  void rewardService.onMemberUpdate(oldMember, newMember).catch(error => console.error('GuildMemberUpdate reward error:', error.message));
});
client.on(Events.Error, error => console.error('Discord client error:', error.message));
client.once(Events.ClientReady, async () => {
  try {
    const guild = await client.guilds.fetch(config.guildId);
    await ensureApplicationEmojis(client, store, config);
    await registerCommands(guild);
    await service.recover();
    await service.refreshActivePanels();
    console.log(`พร้อมใช้งาน: ${client.user.tag} · ใช้ /setup เพื่อติดตั้งหน้าร้าน`);
  } catch (error) { console.error('Startup failed:', error); shutdown(1); }
});
let stopping = false;
function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  client.destroy();
  // Database operations are synchronous; committed checkpoints survive an interrupted upload.
  store.close();
  lock.close();
  process.exitCode = code;
}
process.once('SIGINT',() => shutdown());
process.once('SIGTERM',() => shutdown());
await client.login(config.token).catch(error => { console.error('Login failed:',error.message); shutdown(1); });
