import { SlashCommandBuilder, PermissionFlagsBits as P } from 'discord.js';

const textOption = (name, description, maxLength, required = false, autocomplete = false) => option => {
  option.setName(name).setDescription(description).setMinLength(1).setMaxLength(maxLength).setRequired(required);
  if (autocomplete) option.setAutocomplete(true);
  return option;
};

export function paymentCommand() {
  return new SlashCommandBuilder()
    .setName('payment')
    .setDescription('Manage receiving accounts and payment methods instantly')
    .setDefaultMemberPermissions(P.ManageGuild)
    .addSubcommand(command => command.setName('bank').setDescription('Set the receiving bank account')
      .addStringOption(textOption('bank', 'Bank name', 100, true))
      .addStringOption(textOption('account', 'Bank account number', 40, true))
      .addStringOption(textOption('name', 'Account holder name', 100, true)))
    .addSubcommand(command => command.setName('promptpay').setDescription('Set the PromptPay recipient and regenerate active QR codes')
      .addStringOption(textOption('id', 'PromptPay mobile number or 13-digit ID', 20, true))
      .addStringOption(textOption('name', 'Recipient name', 100)))
    .addSubcommand(command => command.setName('wallet').setDescription('Set the TrueMoney Wallet recipient')
      .addStringOption(textOption('phone', 'TrueMoney Wallet mobile number', 20, true))
      .addStringOption(textOption('name', 'Recipient name', 100)))
    .addSubcommand(command => command.setName('paypal').setDescription('Set the receiving PayPal page')
      .addStringOption(textOption('url', 'HTTPS payment URL on paypal.com or paypal.me', 512, true)))
    .addSubcommand(command => command.setName('add').setDescription('Add a payment option to customer menus immediately')
      .addStringOption(textOption('id', 'Unique lowercase ID, for example bank_two', 32, true))
      .addStringOption(textOption('label', 'English label displayed in buttons and menus', 60, true))
      .addStringOption(textOption('details', 'Receiving account details or payment instructions', 800, true))
      .addStringOption(textOption('url', 'Optional HTTPS payment URL', 512))
      .addStringOption(textOption('description', 'Short English menu description', 100)))
    .addSubcommand(command => command.setName('edit').setDescription('Edit an additional payment option immediately')
      .addStringOption(textOption('method', 'Choose an additional payment method', 32, true, true))
      .addStringOption(textOption('label', 'English label displayed in buttons and menus', 60))
      .addStringOption(textOption('details', 'Receiving account details or payment instructions', 800))
      .addStringOption(textOption('url', 'HTTPS URL, or - to remove the link', 512))
      .addStringOption(textOption('description', 'Short English menu description', 100)))
    .addSubcommand(command => command.setName('remove').setDescription('Remove a payment option from customer menus')
      .addStringOption(textOption('method', 'Choose a payment method to remove', 32, true, true)))
    .addSubcommand(command => command.setName('refresh').setDescription('Retry updating payment cards and menus using saved settings'))
    .addSubcommand(command => command.setName('list').setDescription('View current receiving accounts and payment methods privately'));
}
