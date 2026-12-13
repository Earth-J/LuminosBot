import { PermissionFlagsBits as P, SlashCommandBuilder } from 'discord.js';

export function keyCommand() {
  return new SlashCommandBuilder()
    .setName('key')
    .setDescription('Generate and manage Luminos license keys via Key Server')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand(sub => sub
      .setName('gen')
      .setDescription('Generate one or more license keys')
      .addIntegerOption(option => option
        .setName('duration')
        .setDescription('Key duration preset')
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
      .addIntegerOption(option => option
        .setName('count')
        .setDescription('Number of keys to generate (1-100)')
        .setMinValue(1)
        .setMaxValue(100))
      .addIntegerOption(option => option
        .setName('custom_hours')
        .setDescription('Override preset duration with custom hours (1-87600)')
        .setMinValue(1)
        .setMaxValue(87600))
      .addStringOption(option => option
        .setName('plan')
        .setDescription('Plan name shown on the key server (default Standard or Trial)')
        .setMinLength(1)
        .setMaxLength(48))
      .addIntegerOption(option => option
        .setName('max_resets')
        .setDescription('Maximum HWID resets allowed (0-50, default 2)')
        .setMinValue(0)
        .setMaxValue(50))
      .addStringOption(option => option
        .setName('note')
        .setDescription('Customer or batch note')
        .setMinLength(1)
        .setMaxLength(160))
      .addUserOption(option => option
        .setName('send_to')
        .setDescription('DM the generated key directly to this user (count must be 1)')))
    .addSubcommand(sub => sub
      .setName('list')
      .setDescription('List or search keys on the key server')
      .addStringOption(option => option
        .setName('status')
        .setDescription('Filter by key status')
        .addChoices(
          { name: 'Unused', value: 'unused' },
          { name: 'Active', value: 'active' },
          { name: 'Expired', value: 'expired' },
          { name: 'Revoked', value: 'revoked' },
        ))
      .addStringOption(option => option
        .setName('query')
        .setDescription('Search by LUM-XXXX prefix, plan, or note')
        .setMinLength(1)
        .setMaxLength(64)))
    .addSubcommand(sub => sub
      .setName('stats')
      .setDescription('View license key and session statistics'))
    .addSubcommand(sub => sub
      .setName('revoke')
      .setDescription('Revoke a key immediately by numeric key ID')
      .addIntegerOption(option => option.setName('id').setDescription('Numeric key ID').setRequired(true).setMinValue(1))
      .addStringOption(option => option.setName('reason').setDescription('Reason for revocation').setMinLength(1).setMaxLength(200)))
    .addSubcommand(sub => sub
      .setName('unrevoke')
      .setDescription('Restore a revoked key by numeric key ID')
      .addIntegerOption(option => option.setName('id').setDescription('Numeric key ID').setRequired(true).setMinValue(1)))
    .addSubcommand(sub => sub
      .setName('extend')
      .setDescription('Add hours to a key by numeric key ID')
      .addIntegerOption(option => option.setName('id').setDescription('Numeric key ID').setRequired(true).setMinValue(1))
      .addIntegerOption(option => option.setName('hours').setDescription('Hours to add (1-87600)').setRequired(true).setMinValue(1).setMaxValue(87600))
      .addStringOption(option => option.setName('reason').setDescription('Reason for extension').setMinLength(1).setMaxLength(200)))
    .addSubcommand(sub => sub
      .setName('reset-hwid')
      .setDescription('Reset HWID binding for a key by numeric key ID')
      .addIntegerOption(option => option.setName('id').setDescription('Numeric key ID').setRequired(true).setMinValue(1))
      .addStringOption(option => option.setName('reason').setDescription('Reason for HWID reset').setMinLength(1).setMaxLength(200))
      .addBooleanOption(option => option.setName('force').setDescription('Bypass reset limit or trial restriction'))
      .addIntegerOption(option => option.setName('increase_max').setDescription('Increase max HWID resets by this amount (0-20)').setMinValue(0).setMaxValue(20)));
}
