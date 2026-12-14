import { ChannelType, SlashCommandBuilder } from 'discord.js';

const languageOption = (description) => (option) => option
  .setName('language')
  .setDescription(description)
  .addChoices(
    { name: 'English (Default)', value: 'en' },
    { name: 'ภาษาไทย (Thai)', value: 'th' },
  );

export function featuresCommand() {
  return new SlashCommandBuilder()
    .setName('features')
    .setDescription('View or post the Luminos features showcase with language selector')
    .addSubcommand((sub) => sub
      .setName('panel')
      .setDescription('Post the public Components V2 features showcase panel (Admin only)')
      .addChannelOption((option) => option
        .setName('channel')
        .setDescription('Target text channel (defaults to current channel)')
        .addChannelTypes(ChannelType.GuildText))
      .addStringOption(languageOption('Default language displayed on the public panel')))
    .addSubcommand((sub) => sub
      .setName('refresh')
      .setDescription('Refresh the last posted features showcase panel in place (Admin only)')
      .addStringOption(languageOption('Optional language to update the public panel to')))
    .addSubcommand((sub) => sub
      .setName('view')
      .setDescription('View the full features list privately in English or Thai')
      .addStringOption(languageOption('Language to display')));
}
