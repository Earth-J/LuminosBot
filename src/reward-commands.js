import { ChannelType, PermissionFlagsBits as P, SlashCommandBuilder } from 'discord.js';

export function claimCommand() {
  return new SlashCommandBuilder()
    .setName('claim')
    .setDescription('Claim your Luminos license key from an Invite Tracker reward role');
}

export function rewardCommand() {
  return new SlashCommandBuilder()
    .setName('reward')
    .setDescription('Map Invite Tracker reward roles to automatic Luminos license keys')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand(sub => sub
      .setName('add')
      .setDescription('Map an Invite Tracker role to an automatic license key reward')
      .addStringOption(option => option
        .setName('id')
        .setDescription('Unique lowercase tier ID, for example inv5')
        .setRequired(true)
        .setMinLength(1)
        .setMaxLength(32))
      .addRoleOption(option => option
        .setName('role')
        .setDescription('Role assigned by Invite Tracker when target invites are reached')
        .setRequired(true))
      .addIntegerOption(option => option
        .setName('duration')
        .setDescription('License key duration preset')
        .setRequired(true)
        .addChoices(
          { name: '1 Hour (Trial 1h)', value: 1 },
          { name: '1 Day (24h)', value: 24 },
          { name: '7 Days (168h)', value: 168 },
          { name: '30 Days (720h)', value: 720 },
          { name: '90 Days (2160h)', value: 2160 },
          { name: '365 Days (8760h)', value: 8760 },
          { name: 'Lifetime (10 Years)', value: 87600 },
        ))
      .addStringOption(option => option
        .setName('label')
        .setDescription('Reward display label, for example Invite 5 -> 1 Day Key')
        .setRequired(true)
        .setMinLength(1)
        .setMaxLength(80))
      .addIntegerOption(option => option
        .setName('custom_hours')
        .setDescription('Override preset duration with custom hours (1-87600)')
        .setMinValue(1)
        .setMaxValue(87600))
      .addStringOption(option => option
        .setName('plan')
        .setDescription('Plan name sent to Key Server (default Standard or Trial)')
        .setMinLength(1)
        .setMaxLength(48))
      .addIntegerOption(option => option
        .setName('max_resets')
        .setDescription('Maximum HWID resets allowed (0-50, default 2)')
        .setMinValue(0)
        .setMaxValue(50)))
    .addSubcommand(sub => sub
      .setName('list')
      .setDescription('List all Invite Tracker reward tiers and claim counts'))
    .addSubcommand(sub => sub
      .setName('remove')
      .setDescription('Remove an invite reward tier by ID')
      .addStringOption(option => option
        .setName('id')
        .setDescription('Reward tier ID to remove')
        .setRequired(true)
        .setMinLength(1)
        .setMaxLength(32)))
    .addSubcommand(sub => sub
      .setName('panel')
      .setDescription('Post a Claim Reward Key button panel for members')
      .addChannelOption(option => option
        .setName('channel')
        .setDescription('Target text channel (defaults to current channel)')
        .addChannelTypes(ChannelType.GuildText)))
    .addSubcommand(sub => sub
      .setName('claims')
      .setDescription('View recent reward key claims')
      .addUserOption(option => option
        .setName('user')
        .setDescription('Filter claims by member')))
    .addSubcommand(sub => sub
      .setName('reset-claim')
      .setDescription('Allow a member to claim a reward tier again')
      .addUserOption(option => option
        .setName('user')
        .setDescription('Target member')
        .setRequired(true))
      .addStringOption(option => option
        .setName('id')
        .setDescription('Reward tier ID')
        .setRequired(true)
        .setMinLength(1)
        .setMaxLength(32)));
}
