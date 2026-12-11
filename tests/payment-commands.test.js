import assert from 'node:assert/strict';
import test from 'node:test';
import { ApplicationCommandOptionType, PermissionFlagsBits as P, SlashCommandBuilder } from 'discord.js';
import { paymentCommand } from '../src/payment-commands.js';

test('payment command serializes valid staff-only receiving account controls', () => {
  const builder = paymentCommand();
  assert.ok(builder instanceof SlashCommandBuilder);
  const command = builder.toJSON();
  assert.equal(command.name, 'payment');
  assert.equal(command.default_member_permissions, String(P.ManageGuild));
  assert.deepEqual(command.options.map(option => option.name),
    ['bank', 'promptpay', 'wallet', 'paypal', 'add', 'edit', 'remove', 'refresh', 'list']);
  for (const subcommand of command.options) {
    assert.equal(subcommand.type, ApplicationCommandOptionType.Subcommand);
    assert.ok(subcommand.description.length <= 100);
    const optionalIndex = subcommand.options?.findIndex(option => !option.required) ?? -1;
    if (optionalIndex >= 0) assert.ok(subcommand.options.slice(optionalIndex).every(option => !option.required),
      'Discord requires mandatory options before optional options');
    for (const option of subcommand.options || []) {
      assert.equal(option.type, ApplicationCommandOptionType.String, 'account numbers must preserve leading zeros');
      assert.equal(option.min_length, 1);
      assert.ok(option.max_length <= 800);
      assert.ok(option.description.length <= 100);
    }
  }
});

test('bank and built-in receiving methods require the fields needed to enable payment', () => {
  const commands = Object.fromEntries(paymentCommand().toJSON().options.map(command => [command.name, command]));
  const required = name => commands[name].options.filter(option => option.required).map(option => option.name);
  assert.deepEqual(required('bank'), ['bank', 'account', 'name']);
  assert.deepEqual(required('promptpay'), ['id']);
  assert.deepEqual(required('wallet'), ['phone']);
  assert.deepEqual(required('paypal'), ['url']);
  const limits = Object.fromEntries(commands.bank.options.map(option => [option.name, option.max_length]));
  assert.deepEqual(limits, { bank:100, account:40, name:100 });
  assert.equal(commands.promptpay.options.find(option => option.name === 'id').max_length, 20);
  assert.equal(commands.wallet.options.find(option => option.name === 'phone').max_length, 20);
  assert.equal(commands.paypal.options[0].max_length, 512);
});

test('custom methods support bounded instructions, sparse edits and method autocomplete', () => {
  const commands = Object.fromEntries(paymentCommand().toJSON().options.map(command => [command.name, command]));
  assert.deepEqual(commands.add.options.filter(option => option.required).map(option => option.name), ['id','label','details']);
  assert.equal(commands.add.options.find(option => option.name === 'id').max_length, 32);
  for (const name of ['add','edit']) {
    const options = Object.fromEntries(commands[name].options.map(option => [option.name, option]));
    assert.equal(options.label.max_length, 60);
    assert.equal(options.details.max_length, 800);
    assert.equal(options.url.max_length, 512);
    assert.equal(options.description.max_length, 100);
  }
  assert.deepEqual(commands.edit.options.filter(option => option.required).map(option => option.name), ['method']);
  for (const name of ['edit','remove']) {
    assert.equal(commands[name].options[0].name, 'method');
    assert.equal(commands[name].options[0].autocomplete, true);
    assert.equal(commands[name].options[0].max_length, 32);
  }
  assert.match(commands.edit.options.find(option => option.name === 'url').description, /- to remove/);
  assert.equal(commands.refresh.options?.length ?? 0, 0);
  assert.match(commands.refresh.description, /saved settings/);
  assert.equal(commands.list.options?.length ?? 0, 0);
});
