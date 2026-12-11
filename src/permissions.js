import { OverwriteType, PermissionFlagsBits as P } from 'discord.js';

export function isAdmin(interaction, config) {
  if (!interaction.inGuild() || interaction.guildId !== config.guildId) return false;
  if (interaction.user.id === interaction.guild?.ownerId || config.adminUserIds.includes(interaction.user.id)) return true;
  const roles = interaction.member?.roles;
  return config.adminRoleIds.some(id => Array.isArray(roles) ? roles.includes(id) : roles?.cache?.has(id));
}

export function privateOverwrites(guild, config, customerId = null) {
  const allow = [P.ViewChannel,P.SendMessages,P.ReadMessageHistory,P.AttachFiles,P.EmbedLinks];
  const result = [
    { id: guild.id, type: OverwriteType.Role, deny: [P.ViewChannel,P.CreatePublicThreads,P.CreatePrivateThreads,P.SendMessagesInThreads] },
    { id: guild.client.user.id, type: OverwriteType.Member, allow: [...allow,P.ManageChannels,P.ManageMessages] },
    ...config.adminRoleIds.map(id => ({ id, type: OverwriteType.Role, allow })),
    ...config.adminUserIds.map(id => ({ id, type: OverwriteType.Member, allow })),
  ];
  if (customerId && !result.some(entry => entry.id === customerId)) result.push({ id: customerId, type: OverwriteType.Member, allow });
  return result;
}

export function publicOverwrites(guild, config, readOnly = false) {
  return [
    { id: guild.id, type: OverwriteType.Role, allow: [P.ViewChannel,P.ReadMessageHistory],
      deny: readOnly ? [P.SendMessages,P.AddReactions,P.CreatePublicThreads,P.CreatePrivateThreads,P.SendMessagesInThreads] : [P.CreatePublicThreads,P.CreatePrivateThreads] },
    { id: guild.client.user.id, type: OverwriteType.Member,
      allow: [P.ViewChannel,P.SendMessages,P.ReadMessageHistory,P.AttachFiles,P.EmbedLinks,P.ManageMessages,P.ManageChannels] },
    ...config.adminRoleIds.map(id => ({ id, type: OverwriteType.Role, allow: [P.ViewChannel,P.SendMessages,P.ReadMessageHistory] })),
    ...config.adminUserIds.map(id => ({ id, type: OverwriteType.Member, allow: [P.ViewChannel,P.SendMessages,P.ReadMessageHistory] })),
  ];
}
