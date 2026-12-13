import { ChannelType, PermissionFlagsBits as P, SlashCommandBuilder } from 'discord.js';

export function claimCommand() {
  return new SlashCommandBuilder()
    .setName('claim')
    .setDescription('Claim your Luminos license key from verified invites or roles');
}

export function rewardCommand() {
  return new SlashCommandBuilder()
    .setName('reward')
    .setDescription('Map verified invite milestones or roles to automatic Luminos license keys')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand(sub => sub
      .setName('add')
      .setDescription('Map a verified invite milestone or role to an automatic license key reward')
      .addStringOption(option => option
        .setName('id')
        .setDescription('Unique lowercase tier ID, for example inv3')
        .setRequired(true)
        .setMinLength(1)
        .setMaxLength(32))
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
        .setDescription('Reward display label, for example Invite 3 -> 1 Hour Key')
        .setRequired(true)
        .setMinLength(1)
        .setMaxLength(80))
      .addIntegerOption(option => option
        .setName('min_invites')
        .setDescription('Minimum verified invites required (1-10000)')
        .setMinValue(1)
        .setMaxValue(10000))
      .addRoleOption(option => option
        .setName('role')
        .setDescription('Optional Discord role required in addition to or instead of invites'))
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
        .setMaxValue(50))
      .addRoleOption(option => option
        .setName('grant_role')
        .setDescription('Optional Discord role granted when claimed'))
      .addIntegerOption(option => option
        .setName('grant_role_hours')
        .setDescription('Hours to keep grant_role (defaults to key duration; 0 = permanent)')
        .setMinValue(0)
        .setMaxValue(87600)))
    .addSubcommand(sub => sub
      .setName('list')
      .setDescription('List all invite reward tiers and claim counts'))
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
