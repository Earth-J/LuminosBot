import { Client, Events, GatewayIntentBits, Partials } from 'discord.js';
import { loadConfig } from './config.js';
import { Store } from './store.js';
import { TicketService } from './service.js';
import { InviteService } from './invite-service.js';
import { LocalIpBlocklist } from './ip-blocklist.js';
import { KeyServerClient } from './key-server.js';
import { KeyService } from './key-service.js';
import { RewardService } from './reward-service.js';
import { FeaturesService } from './features-service.js';
import { createVerifyServer } from './verify-server.js';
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
    GatewayIntentBits.GuildInvites,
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
const featuresService = new FeaturesService({ client, config, store });
const ipBlocklist = new LocalIpBlocklist({ dataDir: config.dataDir, enabled: config.verify.localBlocklistEnabled });
const inviteService = new InviteService({
  client,
  config,
  store,
  blocklist: ipBlocklist,
  onInviterVerified: (guildId, inviterId) => rewardService.checkInviterUnlocked(guildId, inviterId),
});
const service = new TicketService({ client, config, store, inviteService, keyService, rewardService, featuresService });
let verifyServer = null;

client.on(Events.InteractionCreate, interaction => { void service.onInteraction(interaction); });
client.on(Events.GuildMemberAdd, member => { void inviteService.onMemberAdd(member).catch(error => console.error('GuildMemberAdd invite error:', error.message)); });
client.on(Events.GuildMemberRemove, member => { void inviteService.onMemberRemove(member).catch(error => console.error('GuildMemberRemove invite error:', error.message)); });
client.on(Events.GuildMemberUpdate, (oldMember, newMember) => {
  void rewardService.onMemberUpdate(oldMember, newMember).catch(error => console.error('GuildMemberUpdate reward error:', error.message));
});
client.on(Events.InviteCreate, invite => { inviteService.onInviteCreate(invite); });
client.on(Events.InviteDelete, invite => { inviteService.onInviteDelete(invite); });
client.on(Events.MessageCreate, message => { void inviteService.onMessageCreate(message).catch(error => console.error('MessageCreate invite error:', error.message)); });
client.on(Events.Error, error => console.error('Discord client error:', error.message));
client.once(Events.ClientReady, async () => {
  try {
    const guild = await client.guilds.fetch(config.guildId);
    await ensureApplicationEmojis(client, store, config);
    await registerCommands(guild);
    await ipBlocklist.init();
    await inviteService.init(guild);
    rewardService.start();
    await service.recover();
    await service.refreshActivePanels();
    if (config.verify.port > 0) {
      verifyServer = createVerifyServer({ config, store, inviteService });
      await new Promise((resolve, reject) => {
        verifyServer.once('error', reject);
        verifyServer.listen(config.verify.port, config.verify.host, () => {
          verifyServer.off('error', reject);
          console.log(`Verification portal listening on http://${config.verify.host}:${config.verify.port}`);
          resolve();
        });
      });
    }
    console.log(`พร้อมใช้งาน: ${client.user.tag} · ใช้ /setup เพื่อติดตั้งหน้าร้าน`);
  } catch (error) { console.error('Startup failed:', error); shutdown(1); }
});
let stopping = false;
function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  inviteService.stop();
  rewardService.stop();
  verifyServer?.close();
  client.destroy();
  // Database operations are synchronous; committed checkpoints survive an interrupted upload.
  store.close();
  lock.close();
  process.exitCode = code;
}
process.once('SIGINT', () => shutdown());
process.once('SIGTERM', () => shutdown());
await client.login(config.token).catch(error => { console.error('Login failed:', error.message); shutdown(1); });
