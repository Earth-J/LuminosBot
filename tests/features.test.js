import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ApplicationCommandOptionType,
  ComponentType,
  MessageFlags,
  SlashCommandBuilder,
} from 'discord.js';
import { featuresCommand } from '../src/features-commands.js';
import {
  FEATURE_CATALOG,
  FEATURES_SELECT_EPHEMERAL_ID,
  FEATURES_SELECT_PUBLIC_ID,
  featuresPanel,
  featuresUpdatePayload,
  normalizeFeatureLang,
} from '../src/features-ui.js';
import { FeaturesService } from '../src/features-service.js';
import { TicketService } from '../src/service.js';
import { Store } from '../src/store.js';

const GUILD_ID = '111111111111111111';
const ADMIN_ID = '222222222222222222';
const USER_A = '333333333333333333';
const USER_B = '444444444444444444';
const PANEL_CHANNEL_ID = '555555555555555555';

const serialize = (payload) => JSON.parse(JSON.stringify(payload));
const flatten = (components) => components.flatMap((c) => [c, ...flatten(c.components ?? [])]);

function validateV2Message(payload, { expectEphemeral }) {
  const data = serialize(payload);
  assert.ok(data.flags & MessageFlags.IsComponentsV2, 'must have IsComponentsV2 flag');
  if (expectEphemeral) {
    assert.ok(data.flags & MessageFlags.Ephemeral, 'must have Ephemeral flag');
  } else {
    assert.equal(data.flags & MessageFlags.Ephemeral, 0, 'must NOT have Ephemeral flag');
  }
  assert.equal(data.content, undefined);
  assert.equal(data.embeds, undefined);
  assert.deepEqual(data.allowedMentions, { parse: [], repliedUser: false });
  assert.equal(data.components.length, 1);
  assert.equal(data.components[0].type, ComponentType.Container);

  const components = flatten(data.components);
  assert.ok(components.length <= 40, `component count ${components.length} exceeds 40`);

  const textLength = components
    .filter((c) => c.type === ComponentType.TextDisplay)
    .reduce((sum, c) => sum + c.content.length, 0);
  assert.ok(textLength <= 4000, `TextDisplay total length ${textLength} exceeds 4000`);

  for (const component of components) {
    assert.equal(component.accent_color, undefined, 'cards must not have colored accent bars');
  }

  return { data, components, textLength };
}

test('featuresCommand serializes cleanly within Discord limits', () => {
  const cmd = featuresCommand();
  assert.ok(cmd instanceof SlashCommandBuilder);
  const json = cmd.toJSON();
  assert.equal(json.name, 'features');
  assert.equal(json.default_member_permissions, undefined);
  assert.deepEqual(json.options.map((o) => o.name), ['panel', 'refresh', 'view']);
  for (const sub of json.options) {
    assert.equal(sub.type, ApplicationCommandOptionType.Subcommand);
    assert.ok(sub.description.length <= 100);
    for (const opt of sub.options || []) {
      assert.ok(opt.description.length <= 100);
    }
  }
});

test('FEATURE_CATALOG contains all 11 sections and 78 items in both English and Thai', () => {
  assert.equal(FEATURE_CATALOG.en.sections.length, 11);
  assert.equal(FEATURE_CATALOG.th.sections.length, 11);

  const enCount = FEATURE_CATALOG.en.sections.reduce((n, s) => n + s.items.length, 0);
  const thCount = FEATURE_CATALOG.th.sections.reduce((n, s) => n + s.items.length, 0);
  assert.equal(enCount, 78);
  assert.equal(thCount, 78);

  for (let i = 0; i < 11; i++) {
    assert.equal(
      FEATURE_CATALOG.en.sections[i].items.length,
      FEATURE_CATALOG.th.sections[i].items.length,
      `Section ${i} item count mismatch`,
    );
  }
});

test('featuresPanel & featuresUpdatePayload build valid Components V2 cards for EN and TH within Discord limits', () => {
  const config = { shopName: 'Luminos' };

  const pubEn = validateV2Message(featuresPanel({ lang: 'en', config, ephemeral: false, mode: 'public' }), { expectEphemeral: false });
  const pubTh = validateV2Message(featuresPanel({ lang: 'th', config, ephemeral: false, mode: 'public' }), { expectEphemeral: false });
  const ephEn = validateV2Message(featuresPanel({ lang: 'en', config, ephemeral: true, mode: 'ephemeral' }), { expectEphemeral: true });
  const ephTh = validateV2Message(featuresPanel({ lang: 'th', config, ephemeral: true, mode: 'ephemeral' }), { expectEphemeral: true });
  const updTh = validateV2Message(featuresUpdatePayload({ lang: 'th', config }), { expectEphemeral: false });
  const updEn = validateV2Message(featuresUpdatePayload({ lang: 'en', config }), { expectEphemeral: false });

  // Every English section & item appears in the rendered English panel
  const pubEnText = pubEn.components.filter((c) => c.type === ComponentType.TextDisplay).map((c) => c.content).join('\n');
  for (const section of FEATURE_CATALOG.en.sections) {
    assert.ok(pubEnText.includes(section.title), `Missing EN section: ${section.title}`);
    for (const item of section.items) {
      assert.ok(pubEnText.includes(`• ${item}`), `Missing EN item: ${item}`);
    }
  }

  // Every Thai section & item appears in the rendered Thai panel
  const ephThText = ephTh.components.filter((c) => c.type === ComponentType.TextDisplay).map((c) => c.content).join('\n');
  for (const section of FEATURE_CATALOG.th.sections) {
    assert.ok(ephThText.includes(section.title), `Missing TH section: ${section.title}`);
    for (const item of section.items) {
      assert.ok(ephThText.includes(`• ${item}`), `Missing TH item: ${item}`);
    }
  }

  // Dropdown validation
  const pubSelect = pubEn.components.find((c) => c.type === ComponentType.StringSelect);
  assert.equal(pubSelect.custom_id, FEATURES_SELECT_PUBLIC_ID);
  assert.deepEqual(pubSelect.options.map((o) => [o.value, o.label, o.emoji?.name, o.default]), [
    ['en', 'English', '🇬🇧', undefined],
    ['th', 'ภาษาไทย', '🇹🇭', undefined],
  ]);

  const pubThSelect = pubTh.components.find((c) => c.type === ComponentType.StringSelect);
  assert.equal(pubThSelect.custom_id, FEATURES_SELECT_PUBLIC_ID);
  assert.equal(pubThSelect.options.some((o) => o.default), false);

  const ephEnSelect = ephEn.components.find((c) => c.type === ComponentType.StringSelect);
  assert.equal(ephEnSelect.custom_id, FEATURES_SELECT_EPHEMERAL_ID);
  assert.deepEqual(ephEnSelect.options.map((o) => [o.value, o.default]), [['en', true], ['th', false]]);

  const ephThSelect = ephTh.components.find((c) => c.type === ComponentType.StringSelect);
  assert.equal(ephThSelect.custom_id, FEATURES_SELECT_EPHEMERAL_ID);
  assert.deepEqual(ephThSelect.options.map((o) => [o.value, o.default]), [['en', false], ['th', true]]);

  const updThSelect = updTh.components.find((c) => c.type === ComponentType.StringSelect);
  assert.equal(updThSelect.custom_id, FEATURES_SELECT_EPHEMERAL_ID);
  assert.deepEqual(updThSelect.options.map((o) => [o.value, o.default]), [['en', false], ['th', true]]);

  const updEnSelect = updEn.components.find((c) => c.type === ComponentType.StringSelect);
  assert.equal(updEnSelect.custom_id, FEATURES_SELECT_EPHEMERAL_ID);
  assert.deepEqual(updEnSelect.options.map((o) => [o.value, o.default]), [['en', true], ['th', false]]);

  assert.equal(normalizeFeatureLang('th'), 'th');
  assert.equal(normalizeFeatureLang('TH'), 'th');
  assert.equal(normalizeFeatureLang('en'), 'en');
  assert.equal(normalizeFeatureLang('other'), 'en');
});

async function fixture(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'features-service-'));
  const store = new Store(dir);
  const postedMessages = [];
  const editedMessages = [];
  let deletedPanel = false;

  const panelChannel = {
    id: PANEL_CHANNEL_ID,
    guildId: GUILD_ID,
    isTextBased: () => true,
    send: async (payload) => {
      const msg = {
        id: `msg-${postedMessages.length + 1}`,
        payload,
        edit: async (next) => {
          msg.payload = next;
          editedMessages.push(next);
          return msg;
        },
      };
      postedMessages.push(msg);
      return msg;
    },
    messages: {
      fetch: async (id) => {
        if (deletedPanel) {
          const err = new Error('Unknown Message');
          err.code = 10008;
          throw err;
        }
        return postedMessages.find((m) => m.id === id) || null;
      },
    },
  };

  const client = {
    channels: {
      fetch: async (id) => (id === PANEL_CHANNEL_ID ? panelChannel : null),
    },
  };
  const config = {
    guildId: GUILD_ID,
    adminUserIds: [ADMIN_ID],
    adminRoleIds: [],
    shopName: 'Luminos',
  };
  const featuresService = new FeaturesService({ client, config, store });
  const ticketService = new TicketService({ client, config, store, featuresService });

  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  return {
    store,
    config,
    panelChannel,
    postedMessages,
    editedMessages,
    featuresService,
    ticketService,
    setDeletedPanel: (val) => { deletedPanel = val; },
  };
}

function makeCommandInteraction({ subcommand, userId = ADMIN_ID, channel = null, language = null } = {}) {
  const replies = [];
  const edits = [];
  const interaction = {
    guildId: GUILD_ID,
    channelId: PANEL_CHANNEL_ID,
    channel,
    user: { id: userId },
    member: { roles: [] },
    commandName: 'features',
    deferred: false,
    replied: false,
    inGuild: () => true,
    isChatInputCommand: () => true,
    isButton: () => false,
    isStringSelectMenu: () => false,
    isModalSubmit: () => false,
    isAutocomplete: () => false,
    options: {
      getSubcommand: () => subcommand,
      getChannel: (name) => (name === 'channel' ? channel : null),
      getString: (name) => (name === 'language' ? language : null),
    },
    deferReply: async (opts) => {
      interaction.deferred = true;
      interaction.deferOpts = opts;
    },
    reply: async (payload) => {
      interaction.replied = true;
      replies.push(payload);
      return payload;
    },
    editReply: async (payload) => {
      edits.push(payload);
      return payload;
    },
  };
  return { interaction, replies, edits };
}

function makeSelectInteraction({ customId, value, userId }) {
  const replies = [];
  const updates = [];
  const interaction = {
    guildId: GUILD_ID,
    channelId: PANEL_CHANNEL_ID,
    user: { id: userId },
    member: { roles: [] },
    customId,
    values: [value],
    deferred: false,
    replied: false,
    inGuild: () => true,
    isChatInputCommand: () => false,
    isButton: () => false,
    isStringSelectMenu: () => true,
    isModalSubmit: () => false,
    isAutocomplete: () => false,
    reply: async (payload) => {
      interaction.replied = true;
      replies.push(payload);
      return payload;
    },
    update: async (payload) => {
      interaction.replied = true;
      updates.push(payload);
      return payload;
    },
    editReply: async (payload) => {
      replies.push(payload);
      return payload;
    },
  };
  return { interaction, replies, updates };
}

test('admin posts public panel, non-admin is rejected, and multiple users get isolated ephemeral language views', async (t) => {
  const f = await fixture(t);

  // Non-admin cannot post /features panel
  const nonAdmin = makeCommandInteraction({ subcommand: 'panel', userId: USER_A, channel: f.panelChannel });
  await f.ticketService.onInteraction(nonAdmin.interaction);
  assert.equal(f.postedMessages.length, 0);
  assert.equal(nonAdmin.replies.length, 1);
  assert.ok(nonAdmin.replies[0].flags & MessageFlags.Ephemeral);
  assert.match(JSON.stringify(nonAdmin.replies[0]), /แอดมิน|staff/i);

  // Admin posts public panel (defaults to English)
  const adminPanel = makeCommandInteraction({ subcommand: 'panel', userId: ADMIN_ID, channel: f.panelChannel });
  await f.ticketService.onInteraction(adminPanel.interaction);
  assert.equal(f.postedMessages.length, 1);
  assert.equal(f.editedMessages.length, 0);
  const publicData = validateV2Message(f.postedMessages[0].payload, { expectEphemeral: false });
  assert.match(JSON.stringify(publicData), /Enable ESP/);
  assert.deepEqual(f.store.getSetting('featuresPanel'), {
    channelId: PANEL_CHANNEL_ID,
    messageId: 'msg-1',
    lang: 'en',
  });
  assert.ok(adminPanel.edits.length === 1);

  // Customer A selects Thai on public dropdown -> gets Ephemeral Thai V2 card; public message untouched
  const pickThA = makeSelectInteraction({ customId: FEATURES_SELECT_PUBLIC_ID, value: 'th', userId: USER_A });
  // Customer B selects English on public dropdown concurrently -> gets Ephemeral English V2 card
  const pickEnB = makeSelectInteraction({ customId: FEATURES_SELECT_PUBLIC_ID, value: 'en', userId: USER_B });
  await Promise.all([
    f.ticketService.onInteraction(pickThA.interaction),
    f.ticketService.onInteraction(pickEnB.interaction),
  ]);

  assert.equal(f.editedMessages.length, 0, 'public message must never be edited by customer language picks');
  assert.equal(pickThA.replies.length, 1);
  assert.equal(pickThA.updates.length, 0);
  const thCard = validateV2Message(pickThA.replies[0], { expectEphemeral: true });
  assert.match(JSON.stringify(thCard), /การมองเห็น \(VISUALS\)/);
  assert.match(JSON.stringify(thCard), /ระบบเฝ้าระวังผู้เล่น/);

  assert.equal(pickEnB.replies.length, 1);
  assert.equal(pickEnB.updates.length, 0);
  const enCard = validateV2Message(pickEnB.replies[0], { expectEphemeral: true });
  assert.match(JSON.stringify(enCard), /Player Safety Guard/);

  // Customer A switches from Thai back to English inside their ephemeral card -> uses update() without Ephemeral flag
  const switchEnA = makeSelectInteraction({ customId: FEATURES_SELECT_EPHEMERAL_ID, value: 'en', userId: USER_A });
  await f.ticketService.onInteraction(switchEnA.interaction);
  assert.equal(switchEnA.updates.length, 1);
  assert.equal(switchEnA.replies.length, 0);
  const updatedEnCard = validateV2Message(switchEnA.updates[0], { expectEphemeral: false });
  const updatedSelect = updatedEnCard.components.find((c) => c.type === ComponentType.StringSelect);
  assert.deepEqual(updatedSelect.options.map((o) => [o.value, o.default]), [['en', true], ['th', false]]);
  assert.match(JSON.stringify(updatedEnCard), /One-Click Stop All Auto/);
});

test('/features view returns ephemeral V2 card and /features refresh edits public panel or handles deleted panel', async (t) => {
  const f = await fixture(t);

  // /features refresh before posting returns clean UserError
  const refreshEarly = makeCommandInteraction({ subcommand: 'refresh', userId: ADMIN_ID });
  await f.ticketService.onInteraction(refreshEarly.interaction);
  assert.match(JSON.stringify(refreshEarly.edits[0]), /\/features panel/);

  // Regular user can run /features view in Thai
  const viewTh = makeCommandInteraction({ subcommand: 'view', userId: USER_A, language: 'th' });
  await f.ticketService.onInteraction(viewTh.interaction);
  assert.equal(viewTh.replies.length, 1);
  const viewData = validateV2Message(viewTh.replies[0], { expectEphemeral: true });
  assert.match(JSON.stringify(viewData), /ตกปลาอัตโนมัติ \(FISHING\)/);

  // Admin posts panel then refreshes it in place
  const postCmd = makeCommandInteraction({ subcommand: 'panel', userId: ADMIN_ID, channel: f.panelChannel, language: 'en' });
  await f.ticketService.onInteraction(postCmd.interaction);
  assert.equal(f.postedMessages.length, 1);

  const refreshCmd = makeCommandInteraction({ subcommand: 'refresh', userId: ADMIN_ID, language: 'th' });
  await f.ticketService.onInteraction(refreshCmd.interaction);
  assert.equal(f.editedMessages.length, 1);
  const refreshedData = validateV2Message(f.editedMessages[0], { expectEphemeral: false });
  assert.match(JSON.stringify(refreshedData), /การมองเห็น \(VISUALS\)/);
  assert.deepEqual(f.store.getSetting('featuresPanel'), {
    channelId: PANEL_CHANNEL_ID,
    messageId: 'msg-1',
    lang: 'th',
  });

  // If the public message was deleted (10008), /features refresh returns a clean notice
  f.setDeletedPanel(true);
  const refreshMissing = makeCommandInteraction({ subcommand: 'refresh', userId: ADMIN_ID });
  await f.ticketService.onInteraction(refreshMissing.interaction);
  assert.match(JSON.stringify(refreshMissing.edits[0]), /\/features panel/);
});
