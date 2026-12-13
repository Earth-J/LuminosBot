import { ChannelType, PermissionFlagsBits as P, SlashCommandBuilder } from 'discord.js';

export function invitesCommand() {
  return new SlashCommandBuilder()
    .setName('invites')
    .setDescription('Check verified invite count and invite link breakdown')
    .addUserOption(option => option
      .setName('user')
      .setDescription('Member to check (defaults to you)')
      .setRequired(false));
}

export function inviteLeaderboardCommand() {
  return new SlashCommandBuilder()
    .setName('invite-leaderboard')
    .setDescription('View top inviters ranked by verified real invites')
    .addIntegerOption(option => option
      .setName('limit')
      .setDescription('Number of inviters to display (5–25)')
      .setMinValue(5)
      .setMaxValue(25)
      .setRequired(false));
}

export function inviteAdminCommand() {
  return new SlashCommandBuilder()
    .setName('invite-admin')
    .setDescription('Manage invite anti-alt security, rules, and flagged members')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand(sub => sub
      .setName('inspect')
      .setDescription('Inspect invite attribution, risk score, and collisions for a user')
      .addUserOption(option => option.setName('user').setDescription('Target member').setRequired(true)))
    .addSubcommand(sub => sub
      .setName('flagged')
      .setDescription('List members flagged for anti-alt or suspicious invite activity'))
    .addSubcommand(sub => sub
      .setName('approve')
      .setDescription('Manually verify a pending or flagged invite join')
      .addUserOption(option => option.setName('user').setDescription('Member to approve').setRequired(true))
      .addStringOption(option => option.setName('reason').setDescription('Optional approval note').setMinLength(1).setMaxLength(200).setRequired(false)))
    .addSubcommand(sub => sub
      .setName('reject')
      .setDescription('Reject a member invite as alt, bot, or farm account')
      .addUserOption(option => option.setName('user').setDescription('Member to reject').setRequired(true))
      .addStringOption(option => option.setName('reason').setDescription('Optional rejection reason').setMinLength(1).setMaxLength(200).setRequired(false)))
    .addSubcommand(sub => sub
      .setName('blacklist-inviter')
      .setDescription('Block or unblock an inviter from earning invite credit')
      .addUserOption(option => option.setName('user').setDescription('Inviter account').setRequired(true))
      .addStringOption(option => option
        .setName('action')
        .setDescription('Add or remove blacklist')
        .setRequired(true)
        .addChoices(
          { name: 'Add to blacklist', value: 'add' },
          { name: 'Remove from blacklist', value: 'remove' },
        ))
      .addStringOption(option => option.setName('reason').setDescription('Reason for blacklist update').setMinLength(1).setMaxLength(200).setRequired(false)))
    .addSubcommand(sub => sub
      .setName('config')
      .setDescription('View or update anti-alt invite policy thresholds')
      .addIntegerOption(option => option.setName('min_account_days').setDescription('Minimum Discord account age in days (0-3650)').setMinValue(0).setMaxValue(3650))
      .addIntegerOption(option => option.setName('min_stay_hours').setDescription('Minimum server stay in hours before counting (0-720)').setMinValue(0).setMaxValue(720))
      .addIntegerOption(option => option.setName('min_messages').setDescription('Minimum real messages required (0-100)').setMinValue(0).setMaxValue(100))
      .addBooleanOption(option => option.setName('require_verify').setDescription('Require humanity verification before counting'))
      .addBooleanOption(option => option.setName('block_vpn').setDescription('Reject VPN/Proxy connections when IP intel is active'))
      .addBooleanOption(option => option.setName('block_duplicate_ip').setDescription('Reject duplicate IP addresses across members'))
      .addBooleanOption(option => option.setName('block_duplicate_device').setDescription('Reject duplicate device fingerprints across members'))
      .addChannelOption(option => option.setName('log_channel').setDescription('Channel for anti-alt security alerts').addChannelTypes(ChannelType.GuildText))
      .addRoleOption(option => option.setName('verify_role').setDescription('Role granted when a member passes verification')))
    .addSubcommand(sub => sub
      .setName('panel')
      .setDescription('Post a member verification button panel in this or a chosen channel')
      .addChannelOption(option => option.setName('channel').setDescription('Target text channel').addChannelTypes(ChannelType.GuildText)))
    .addSubcommand(sub => sub
      .setName('sync')
      .setDescription('Refresh Discord invite cache and evaluate pending members now'));
}
